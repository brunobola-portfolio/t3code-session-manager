// T3 Code closing (RpcClosed) or not answering (RpcTimeout) in the middle of an import wave, at every wave boundary.
// After each: the journal is complete and parseable, every file time t3sm moved is back, no other file changed, the
// run ends as "T3 Code lost" (apply: exit 3; sync: t3-down), and a second run finishes the work with no duplicate.
//
// The wave's boundaries without a T3 Code call of their own (before bump, after bump, after park, before and during the
// restore) show the loss only at the next call: scanSessions, or the verifying listThreads. They are injected there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyPlan, type ApplyDeps } from "../../src/apply/apply.ts";
import { errorParts } from "../../src/cli/errors.ts";
import { Journal, parseJournal, pendingMtimePaths } from "../../src/core/journal.ts";
import type { JournalEntry, Plan, PlanItem } from "../../src/core/types.ts";
import { describeError } from "../../src/ops/errorCodes.ts";
import { runSyncCycle, type SyncCycleDeps } from "../../src/ops/sync.ts";
import type { SourceAdapter } from "../../src/sources/types.ts";
import type { T3Api } from "../../src/t3/api.ts";
import { RpcClosed, RpcTimeout } from "../../src/t3/errors.ts";
import { DAY, fakeT3, transcript, type FakeT3 } from "../apply/fake-t3.ts";
import { snapshot } from "../ops/helpers.ts";
import { assertSameFiles, t3Link, withScratch, type Closing, type Snap } from "./helpers.ts";

const ROOT = "C:/work/demo";
const VERSION = "0.1.9-nightly.20261110.4465";

const LOSSES: { name: string; error: () => Error; cls: new (...a: never[]) => Error }[] = [
  { name: "RpcClosed", error: () => new RpcClosed(), cls: RpcClosed },
  { name: "RpcTimeout", error: () => new RpcTimeout("orchestration.call", 60_000), cls: RpcTimeout },
];

function mkPlan(items: PlanItem[]): Plan {
  return {
    version: 1, runId: "20261111-120000-abcd", createdAt: new Date().toISOString(), t3Version: VERSION,
    instancesToCreate: [], projectsToCreate: [{ root: ROOT, title: "demo", defaultInstanceId: "claudeAgent" }],
    projectAccounts: [], projectDefaults: [{ root: ROOT, instanceId: "claudeAgent" }], mirrorCopies: [], items, warnings: [],
  };
}

const threadOf = (i: PlanItem): string => (i.action.kind === "skip" ? "" : i.action.expectedThreadId);

/**
 * A home with three transcripts of one project and a file of the user's own. One session per wave: a (60 days old),
 * then b (40 days), then c (5 days: inside T3 Code's window, so it is PARKED in the future while a and b import).
 */
function world(dir: string) {
  const claude = join(dir, ".claude");
  const projects = join(claude, "projects", "C--work-demo");
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(claude, "settings.json"), "{\"theme\":\"dark\"}\n");
  const f = fakeT3();
  const now = Date.now();
  const items = [transcript(f, projects, ROOT, now - 60 * DAY), transcript(f, projects, ROOT, now - 40 * DAY), transcript(f, projects, ROOT, now - 5 * DAY)];
  const state = join(dir, "state");
  const journalFile = join(state, "journal.jsonl");
  const entries = (): Promise<JournalEntry[]> => new Journal(journalFile).readAll();
  const files = (): Snap => snapshot(claude);
  return { claude, state, journalFile, f, items, entries, files, home: dir };
}

type World = ReturnType<typeof world>;

/** The journal on disk: every line parses, the file ends with a newline, every run that started has ended. */
async function assertJournalComplete(w: World): Promise<JournalEntry[]> {
  const p = parseJournal(readFileSync(w.journalFile, "utf8"));
  assert.equal(p.corrupt, 0, "every journal line parses");
  assert.ok(p.endsWithNewline, "no torn last line");
  const started = p.entries.filter((e) => e.t === "run-start").map((e) => e.runId);
  const ended = new Set(p.entries.filter((e) => e.t === "run-end").map((e) => e.runId));
  for (const id of started) assert.ok(ended.has(id), `run ${id} has its run-end`);
  return p.entries;
}

function runEnd(es: JournalEntry[], runId: string): string | undefined {
  return (es.find((e) => e.t === "run-end" && e.runId === runId) as Extract<JournalEntry, { t: "run-end" }> | undefined)?.status;
}

/** Each session journaled `imported` at most once (exactly once when `all`). */
function assertImportedOnce(es: JournalEntry[], items: PlanItem[], all: boolean): void {
  for (const i of items) {
    const n = es.filter((e) => e.t === "imported" && e.nativeId === i.session.nativeId).length;
    assert.ok(all ? n === 1 : n <= 1, `${i.session.nativeId}: imported ${n} times`);
  }
}

/** The second run (T3 Code back, same plan, same folders) finishes the work: no duplicate, no bump of a thread already in T3. */
async function assertSecondRunFinishes(w: World, run: () => Promise<void>): Promise<void> {
  const inT3Before = new Set(w.f.threads.keys());
  const n = (await w.entries()).length;
  await run();
  const es = await assertJournalComplete(w);
  for (const i of w.items) assert.ok(w.f.threads.has(threadOf(i)), `${i.session.nativeId} is in T3 Code`);
  // The fake keys threads by their deterministic id, so a second import of one session would overwrite, not add: the
  // exact set of ids (no stray thread) is checked here and "imported once" in the journal below.
  assert.deepEqual([...w.f.threads.keys()].sort(), w.items.map(threadOf).sort(), "one thread per session, and no other");
  assertImportedOnce(es, w.items, true);
  const bumpedNow = es.slice(n).flatMap((e) => (e.t === "mtime-bump" ? e.files.map((x) => x.path) : []));
  for (const i of w.items) {
    if (inT3Before.has(threadOf(i))) assert.ok(!bumpedNow.includes(i.session.file.path), `${i.session.nativeId} was in T3 already: never bumped again`);
  }
  assert.deepEqual(pendingMtimePaths(es), [], "nothing left pending");
}

interface Boundary {
  name: string;
  /** Where T3 Code goes away (nth counted per method over the whole run). */
  when?: Closing;
  /** T3 Code goes away right before the first wave (applyPlan's onImportStart). */
  beforeWaves?: boolean;
  /** What applyPlan does: throws the loss, or returns this status. */
  outcome: "throws" | "partial" | "ok";
  /** Sessions journaled imported by the first run (a, b, c in order). */
  imported: number;
  /** Sessions T3 Code holds after the first run (imported, or applied with the answer lost). */
  inT3: number;
}

// Wave 1 imports a (c parked), wave 2 imports b (c parked), wave 3 imports c. The losses are in wave 2, so wave 1's work
// must survive them.
const BOUNDARIES: Boundary[] = [
  { name: "before bump (before the first wave)", beforeWaves: true, outcome: "throws", imported: 0, inT3: 0 },
  { name: "after bump and park (the scan never reaches T3 Code)", when: { method: "scanSessions", nth: 2, at: "call" }, outcome: "throws", imported: 1, inT3: 1 },
  { name: "during scan (T3 Code scanned, the answer is lost)", when: { method: "scanSessions", nth: 2, at: "return" }, outcome: "throws", imported: 1, inT3: 1 },
  { name: "during import (the call never reaches T3 Code)", when: { method: "importSessions", nth: 2, at: "call" }, outcome: "throws", imported: 1, inT3: 1 },
  { name: "during import (T3 Code imported, the answer is lost)", when: { method: "importSessions", nth: 2, at: "return" }, outcome: "throws", imported: 1, inT3: 2 },
  { name: "before and during restore (gone after the import; verify finds no T3 Code)", when: { method: "importSessions", nth: 2, at: "after" }, outcome: "partial", imported: 1, inT3: 2 },
  { name: "during verify (one read lost, the retry answers)", when: { method: "importSessions", nth: 2, at: "after", blip: true }, outcome: "ok", imported: 3, inT3: 3 },
];

for (const loss of LOSSES) {
  for (const b of BOUNDARIES) {
    test(`apply: T3 Code lost ${b.name}, ${loss.name}: journal complete, times back, nothing else changed, exit 3; a second apply finishes`, () => withScratch(async (dir) => {
      const w = world(dir);
      const link = t3Link(w.f.api, loss.error, b.when);
      const plan = mkPlan(w.items);
      const deps = (over: Partial<ApplyDeps> = {}): ApplyDeps => ({
        stateDir: w.state, home: w.home, now: Date.now, connect: async () => link.api, signals: { on() {}, off() {} },
        batch: { filesPerProject: 1, projectsPerWave: 1 }, ...over,
      });
      const before = w.files();

      let caught: unknown = null;
      let status: string | null = null;
      try {
        status = (await applyPlan(plan, deps(b.beforeWaves ? { onImportStart: () => link.down() } : {}))).status;
      } catch (e) {
        caught = e;
      }
      if (b.outcome === "throws") {
        assert.ok(caught instanceof loss.cls, `the loss itself comes out: ${String(caught)}`);
        assert.equal(describeError(caught).code, 3, "apply exits 3, like T3 Code not running");
        assert.match(describeError(caught).message, /^Lost contact with T3 Code/);
        assert.equal(errorParts(caught).title, "error.t3Lost.title");
      } else {
        assert.equal(caught, null, `no exception: ${String(caught)}`);
        assert.equal(status, b.outcome);
      }
      const es = await assertJournalComplete(w);
      const runId = (es.find((e) => e.t === "run-start") as Extract<JournalEntry, { t: "run-start" }>).runId;
      assert.equal(runEnd(es, runId), b.outcome === "throws" ? "aborted" : b.outcome);
      assert.deepEqual(pendingMtimePaths(es), [], "every bumped and parked file time is back, and journaled so");
      assert.ok(es.some((e) => e.t === "mtime-bump") === !b.beforeWaves, "file times were moved only once a wave started");
      assertSameFiles(before, w.files());
      assertImportedOnce(es, w.items, false);
      assert.equal(es.filter((e) => e.t === "imported").length, b.imported);
      assert.equal(w.f.threads.size, b.inT3);
      assert.ok(!existsSync(join(w.state, "lock")), "lock released");

      link.up(); // T3 Code restarted, same data
      await assertSecondRunFinishes(w, async () => {
        const r = await applyPlan(plan, deps());
        assert.equal(r.status, "ok");
        assert.equal(r.imported + r.alreadyInT3, w.items.length);
      });
      assertSameFiles(before, w.files());
    }));
  }
}

// ---------- the same losses in an unattended sync cycle: an outcome, never an exception ----------

function adapterOf(items: PlanItem[]): SourceAdapter {
  return { id: "claude", mode: "native", isAvailable: async () => true, async *discover() { for (const i of items) yield i.session; } };
}

/** getConfig reporting claudeAgent's home, so the planner maps the temp account onto it (as test/ops/sync.test.ts). */
function withHome(f: FakeT3, home: string): T3Api {
  return { ...f.api, getConfig: async () => ({ settings: { providerInstances: { claudeAgent: { driver: "claudeAgent", config: { homePath: home } } } }, providers: [] }) } as T3Api;
}

// One wave (the default batch). `first`: the first cycle's outcome; `next`: the second's (noop: T3 Code holds everything
// already, and that cycle only records the imports T3 Code applied without confirming them).
const SYNC_BOUNDARIES: { name: string; when: Closing; inT3: number; first: "t3-down" | "partial"; next: "ok" | "noop" }[] = [
  { name: "during scan", when: { method: "scanSessions", nth: 1, at: "return" }, inT3: 0, first: "t3-down", next: "ok" },
  { name: "during import", when: { method: "importSessions", nth: 1, at: "call" }, inT3: 0, first: "t3-down", next: "ok" },
  { name: "during import, answer lost", when: { method: "importSessions", nth: 1, at: "return" }, inT3: 3, first: "t3-down", next: "noop" },
  { name: "after the import, verify finds no T3 Code", when: { method: "importSessions", nth: 1, at: "after" }, inT3: 3, first: "partial", next: "noop" },
];

for (const loss of LOSSES) {
  for (const b of SYNC_BOUNDARIES) {
    test(`sync: T3 Code lost ${b.name}, ${loss.name}: the cycle ends ${b.first} with its run id; the next cycle finishes`, () => withScratch(async (dir) => {
      const w = world(dir);
      const link = t3Link(withHome(w.f, w.claude), loss.error, b.when);
      const deps = (): SyncCycleDeps => ({
        home: w.home, stateDir: w.state, env: { T3SM_HOME: w.state, LANG: "en_US.UTF-8" }, now: Date.now,
        adapters: [adapterOf(w.items)], existsDir: async () => true, isT3Running: async () => true,
        connect: async () => link.api, signals: { on() {}, off() {} },
      });
      const before = w.files();
      const o = await runSyncCycle(deps());
      assert.equal(o.kind, b.first, JSON.stringify(o));
      const runId = o.kind === "t3-down" || o.kind === "partial" ? o.runId : undefined;
      assert.ok(runId, "the log points at the run");
      const es = await assertJournalComplete(w);
      assert.equal(runEnd(es, runId), b.first === "t3-down" ? "aborted" : "partial");
      if (o.kind === "partial") assert.equal(o.counts.unverified, 3);
      assert.deepEqual(pendingMtimePaths(es), []);
      assertSameFiles(before, w.files());
      assert.equal(w.f.threads.size, b.inT3);

      link.up();
      await assertSecondRunFinishes(w, async () => {
        const o2 = await runSyncCycle(deps());
        assert.equal(o2.kind, b.next, JSON.stringify(o2));
      });
      assertSameFiles(before, w.files());
    }));
  }
}
