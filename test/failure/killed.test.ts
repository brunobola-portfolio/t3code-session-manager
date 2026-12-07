// The process killed at the worst moments of an import (invariants 1, 2, 3, 5 and 6 of AGENTS.md). A Crash thrown
// from an injected hook stands for the kill; every hook of that "process" then refuses to touch the disk, so its
// `finally` blocks do nothing a killed process could not do. The next writing command takes the lock the dead run left
// (stale), recovers with a fresh Journal, and the tests check what is on disk: file times restored or untouched,
// nothing the user wrote overwritten, no half-written file under a final name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { link, rename, stat, unlink, utimes } from "node:fs/promises";
import { createHash } from "node:crypto";
import { uptime } from "node:os";
import { join } from "node:path";
import { applyPlan } from "../../src/apply/apply.ts";
import { runWaves, type WaveCtx } from "../../src/apply/importer.ts";
import { materializeConversions, type MaterializeFs } from "../../src/apply/materialize.ts";
import { buildWaves } from "../../src/apply/waves.ts";
import { toClaudeJsonl } from "../../src/apply/claudeWriter.ts";
import { WRITE_TEMP_RE, sweepWriteTemps } from "../../src/core/fsutil.ts";
import { Journal, parseJournal, pendingMtimePaths, recoverPendingMtimes, type RecoverResult } from "../../src/core/journal.ts";
import { acquireLock } from "../../src/core/lock.ts";
import { encodeClaudeProjectDir } from "../../src/core/paths.ts";
import type { AccountConfig, CanonicalTranscript, HarnessId, JournalEntry, Plan, PlanItem } from "../../src/core/types.ts";
import { uuidV5 } from "../../src/core/uuid.ts";
import type { SourceAdapter } from "../../src/sources/types.ts";
import { DAY, fakeT3, transcript } from "../apply/fake-t3.ts";
import { snapshot } from "../ops/helpers.ts";
import { Crash, MortalJournal, assertSameFiles, die, faultyFs, life, withScratch, type Fault, type Life } from "./helpers.ts";

const ROOT = "C:/work/demo";
const NATIVE_ROOT = process.platform === "win32" ? "C:\\work\\demo" : ROOT;
const BATCH = { filesPerProject: 1, projectsPerWave: 1 };
const near = (a: number, b: number): boolean => Math.abs(a - b) <= 2;
const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

/**
 * The lock a run holds when it is killed: left behind. It records an uptime above the machine's, i.e. its owner did
 * not survive (the lock's own judgement of a dead owner; this test's pid is alive, so the pid rule cannot say so).
 */
async function deadRunsLock(state: string): Promise<void> {
  assert.ok(await acquireLock(state, { uptime: () => uptime() + 86_400 }), "the run that dies holds the lock");
}

/** The next writing command: takes the lock the dead run left (stale), then recovers with a fresh Journal (invariant 3). */
async function nextCommandRecovers(state: string): Promise<RecoverResult> {
  const lock = await acquireLock(state);
  assert.ok(lock, "the dead run's lock does not block the next command");
  try {
    return await recoverPendingMtimes(new Journal(join(state, "journal.jsonl")));
  } finally {
    await lock.release();
  }
}

/** A home with two transcripts of one project (a: 60 days old; c: 5 days, parked while a imports) and a user file. */
function world(dir: string) {
  const claude = join(dir, ".claude");
  const projects = join(claude, "projects", encodeClaudeProjectDir(ROOT));
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(claude, "settings.json"), "{\"theme\":\"dark\"}\n");
  const f = fakeT3();
  f.projects.push({ id: "p-1", title: "demo", workspaceRoot: ROOT, defaultModelSelection: null, archived: false, deleted: false, pinned: false, createdAt: null });
  const now = Date.now();
  const a = transcript(f, projects, ROOT, now - 60 * DAY);
  const c = transcript(f, projects, ROOT, now - 5 * DAY);
  const state = join(dir, "state");
  const journalFile = join(state, "journal.jsonl");
  const rel = (p: string): string => p.slice(claude.length + 1).replace(/\\/g, "/");
  return { dir, claude, projects, state, journalFile, f, a, c, rel, files: () => snapshot(claude) };
}

type World = ReturnType<typeof world>;

/** The importer's context for one simulated process: its file-time calls, its journal, both mortal with `l`. */
function waveCtx(w: World, l: Life, faults: Fault[] = [], crashOn?: ConstructorParameters<typeof MortalJournal>[2], runId = "run-dead"): WaveCtx {
  const io = faultyFs({ utimes: (p: string, at: number, mt: number) => utimes(p, at, mt), stat: (p: string) => stat(p) }, faults, l);
  return {
    api: w.f.api, journal: new MortalJournal(w.journalFile, l, crashOn), runId, projectIds: new Map([[ROOT, "p-1"]]), now: Date.now,
    onProgress() {}, batch: BATCH, busyRetryMs: [], utimes: io.utimes, stat: io.stat,
  };
}

const waves = (items: PlanItem[]) => buildWaves(items, BATCH, (i) => i.session.cwdOffsetBytes);
const entries = (w: World): Promise<JournalEntry[]> => new Journal(w.journalFile).readAll();
const mtimeOf = (p: string): number => statSync(p).mtimeMs;
const bumpOf = (es: JournalEntry[]) => es.find((e) => e.t === "mtime-bump") as Extract<JournalEntry, { t: "mtime-bump" }>;

/** Runs the importer in a process that dies; returns where it died. */
async function killedRun(ctx: WaveCtx, l: Life, items: PlanItem[]): Promise<string> {
  await assert.rejects(runWaves(ctx, waves(items)), Crash);
  assert.ok(l.dead && l.where, "the process died");
  return l.where;
}

test("killed between the journal's file-time entry and the first utimes: the entry is on disk, no time moved; recovery touches nothing", () => withScratch(async (dir) => {
  const w = world(dir);
  const before = w.files();
  await deadRunsLock(w.state);
  const l = life();
  await killedRun(waveCtx(w, l, [{ op: "utimes", error: new Crash("first utimes") }]), l, [w.a, w.c]);
  // What the kill left: the bump journaled (invariant 1: before any utimes), nothing moved, nothing restored.
  const es = await entries(w);
  assert.deepEqual(bumpOf(es).files.map((x) => x.path).sort(), [w.a, w.c].map((i) => i.session.file.path).sort());
  assert.ok(!es.some((e) => e.t === "mtime-restore"));
  assert.deepEqual(pendingMtimePaths(es).sort(), [w.a, w.c].map((i) => i.session.file.path).sort());
  assertSameFiles(before, w.files());

  const rec = await nextCommandRecovers(w.state);
  assert.deepEqual(rec.restored.sort(), [w.a, w.c].map((i) => i.session.file.path).sort(), "already at their originals: marked restored");
  assert.deepEqual([rec.failed, rec.skippedModified, rec.missing], [[], [], []]);
  assert.deepEqual(pendingMtimePaths(await entries(w)), []);
  assertSameFiles(before, w.files());
}));

test("killed in the middle of the bump list (a bumped, c not parked yet): recovery puts a back and leaves c alone", () => withScratch(async (dir) => {
  const w = world(dir);
  const before = w.files();
  await deadRunsLock(w.state);
  const l = life();
  await killedRun(waveCtx(w, l, [{ op: "utimes", after: 1, error: new Crash("second utimes") }]), l, [w.a, w.c]);
  const target = bumpOf(await entries(w)).files.find((x) => x.path === w.a.session.file.path)!.targetMtimeMs;
  assert.ok(near(mtimeOf(w.a.session.file.path), target), "a sits at its bump target");
  assert.ok(near(mtimeOf(w.c.session.file.path), w.c.session.file.mtimeMs), "c was never parked");

  const rec = await nextCommandRecovers(w.state);
  assert.deepEqual(rec.restored.sort(), [w.a, w.c].map((i) => i.session.file.path).sort());
  assertSameFiles(before, w.files());
  assert.deepEqual(pendingMtimePaths(await entries(w)), []);
}));

test("killed between the utimes and the restore (T3 Code scanning): recovery restores the parked file; a file the user wrote since keeps its bytes and time", () => withScratch(async (dir) => {
  const w = world(dir);
  const before = w.files();
  await deadRunsLock(w.state);
  const l = life();
  w.f.opts.onScan = () => die(l, "scan");
  await killedRun(waveCtx(w, l), l, [w.a, w.c]);
  const bump = bumpOf(await entries(w));
  const at = (p: string): number => bump.files.find((x) => x.path === p)!.targetMtimeMs;
  assert.ok(near(mtimeOf(w.a.session.file.path), at(w.a.session.file.path)), "a still bumped");
  assert.ok(near(mtimeOf(w.c.session.file.path), at(w.c.session.file.path)) && at(w.c.session.file.path) > Date.now(), "c still parked, in the future");

  // The user resumes a in the terminal before the next t3sm command.
  appendFileSync(w.a.session.file.path, "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"more\"}}\n");
  const written = Date.now() - 1000;
  utimesSync(w.a.session.file.path, written / 1000, written / 1000);
  const userA = readFileSync(w.a.session.file.path);

  const rec = await nextCommandRecovers(w.state);
  assert.deepEqual(rec.skippedModified, [w.a.session.file.path], "invariant 5: never moved back once written");
  assert.deepEqual(rec.restored, [w.c.session.file.path]);
  assert.ok(near(mtimeOf(w.a.session.file.path), written));
  assert.ok(readFileSync(w.a.session.file.path).equals(userA), "the user's write is intact");
  assertSameFiles(before, w.files(), [w.rel(w.a.session.file.path)]);
  assert.deepEqual(pendingMtimePaths(await entries(w)), []);
}));

test("killed at the first restore utimes (T3 Code imported a): recovery restores both; the next import finds a in T3 and never bumps it again", () => withScratch(async (dir) => {
  const w = world(dir);
  const before = w.files();
  await deadRunsLock(w.state);
  const l = life();
  await killedRun(waveCtx(w, l, [{ op: "utimes", after: 2, error: new Crash("restore") }]), l, [w.a, w.c]);
  const threadA = w.a.action.kind === "import" ? w.a.action.expectedThreadId : "";
  assert.ok(w.f.threads.has(threadA), "T3 Code has a's thread");
  const es = await entries(w);
  assert.ok(!es.some((e) => e.t === "imported"), "never verified");
  assert.ok(es.some((e) => e.t === "import-attempt" && e.items.some((x) => x.threadId === threadA)), "the attempt names a's thread (rollback finds it)");
  for (const x of bumpOf(es).files) assert.ok(near(mtimeOf(x.path), x.targetMtimeMs), "both still at their bump and park targets");

  const rec = await nextCommandRecovers(w.state);
  assert.deepEqual(rec.restored.sort(), [w.a, w.c].map((i) => i.session.file.path).sort());
  assertSameFiles(before, w.files());

  // The next run of the importer (alive) completes the work.
  const n = (await entries(w)).length;
  const r = await runWaves(waveCtx(w, life(), [], undefined, "run-next"), waves([w.a, w.c]));
  assert.deepEqual(r.imported.map((i) => i.session.nativeId).sort(), [w.a, w.c].map((i) => i.session.nativeId).sort());
  const later = (await entries(w)).slice(n);
  assert.ok(!later.some((e) => e.t === "mtime-bump" && e.files.some((x) => x.path === w.a.session.file.path)), "a is not bumped again");
  assert.equal(later.filter((e) => e.t === "imported" && e.nativeId === w.a.session.nativeId).length, 1);
  assert.equal(w.f.threads.size, 2);
  assertSameFiles(before, w.files());
}));

test("killed between the restore utimes and its journal entry: the files are back; recovery marks them restored without moving them", () => withScratch(async (dir) => {
  const w = world(dir);
  const before = w.files();
  await deadRunsLock(w.state);
  const l = life();
  await killedRun(waveCtx(w, l, [], (e) => (e.t === "mtime-restore" ? "before" : null)), l, [w.a, w.c]);
  const es = await entries(w);
  assert.ok(!es.some((e) => e.t === "mtime-restore"));
  assert.deepEqual(pendingMtimePaths(es).sort(), [w.a, w.c].map((i) => i.session.file.path).sort());
  assertSameFiles(before, w.files());

  const rec = await nextCommandRecovers(w.state);
  assert.deepEqual(rec.restored.sort(), [w.a, w.c].map((i) => i.session.file.path).sort());
  assertSameFiles(before, w.files());
  assert.deepEqual(pendingMtimePaths(await entries(w)), []);
}));

test("killed in the middle of writing the file-time entry (a torn last line): no time moved; the journal still reads; the next run imports", () => withScratch(async (dir) => {
  const w = world(dir);
  const before = w.files();
  await deadRunsLock(w.state);
  const l = life();
  await killedRun(waveCtx(w, l, [], (e) => (e.t === "mtime-bump" ? "torn" : null)), l, [w.a, w.c]);
  assert.ok(!readFileSync(w.journalFile, "utf8").endsWith("\n"), "the last line is torn");
  assert.ok(!w.f.calls.includes("scan"));
  assertSameFiles(before, w.files());

  const j = new Journal(w.journalFile);
  assert.deepEqual(await j.readAll(), [], "the torn entry is skipped, nothing else lost");
  assert.equal(j.lastReadCorruptLines, 0, "a torn tail is not reported as corruption");
  const rec = await nextCommandRecovers(w.state);
  assert.deepEqual([rec.restored, rec.failed], [[], []]);

  const r = await runWaves(waveCtx(w, life(), [], undefined, "run-next"), waves([w.a, w.c]));
  assert.equal(r.imported.length, 2);
  const p = parseJournal(readFileSync(w.journalFile, "utf8"));
  assert.equal(p.corrupt, 1, "only the torn line, kept on a line of its own (never glued to the next entry)");
  assert.ok(p.endsWithNewline);
  assert.deepEqual(pendingMtimePaths(p.entries), []);
  assertSameFiles(before, w.files());
}));

test("killed, then the next apply: it takes the stale lock and recovers BEFORE it contacts T3 Code", () => withScratch(async (dir) => {
  const w = world(dir);
  const before = w.files();
  await deadRunsLock(w.state);
  const l = life();
  w.f.opts.onScan = () => die(l, "scan");
  await killedRun(waveCtx(w, l), l, [w.a, w.c]);
  assert.equal(pendingMtimePaths(await entries(w)).length, 2);
  w.f.opts.onScan = undefined;

  const plan: Plan = {
    version: 1, runId: "20261111-120000-abcd", createdAt: new Date().toISOString(), t3Version: w.f.api.version,
    instancesToCreate: [], projectsToCreate: [], projectAccounts: [], projectDefaults: [], mirrorCopies: [], items: [w.a, w.c], warnings: [],
  };
  let checked = false;
  const r = await applyPlan(plan, {
    stateDir: w.state, home: w.dir, now: Date.now, signals: { on() {}, off() {} }, batch: BATCH,
    connect: async () => {
      assert.deepEqual(pendingMtimePaths(await entries(w)), [], "recovered before connecting");
      assertSameFiles(before, w.files());
      checked = true;
      return w.f.api;
    },
  });
  assert.ok(checked);
  assert.equal(r.status, "ok");
  assert.deepEqual(r.recovered?.restored.sort(), [w.a, w.c].map((i) => i.session.file.path).sort());
  assert.equal(r.imported, 2);
  assertSameFiles(before, w.files());
}));

// ---------- a converted transcript killed on its way to its final name (invariant 6) ----------

function conversion(w: World) {
  const nativeId = "ses_demo";
  const uuid = uuidV5(`opencode:${nativeId}`);
  const target = join(w.projects, `${uuid}.jsonl`);
  const t: CanonicalTranscript = {
    harness: "opencode", nativeId, cwd: ROOT, title: "demo", startedAt: "2026-01-01T00:00:00Z",
    messages: [{ role: "user", text: "hello", timestamp: "2026-01-01T00:00:01Z" }, { role: "assistant", text: "hi ✅", timestamp: "2026-01-01T00:00:02Z" }],
  };
  const adapter: SourceAdapter = { id: "opencode", mode: "convert", isAvailable: async () => true, discover: async function* () { /* unused */ }, read: async () => structuredClone(t) };
  const adapters = new Map<HarnessId, SourceAdapter>([["opencode", adapter]]);
  const accounts: AccountConfig[] = [{ id: "claudeAgent", home: w.claude, displayName: "Personal", accentColor: null }];
  const updated = Date.now() - 3 * DAY;
  const item: PlanItem = {
    session: {
      harness: "opencode", accountId: null, nativeId, cwd: ROOT, startedAt: t.startedAt, updatedAt: new Date(updated).toISOString(), messageCount: 2, corruptLines: 0,
      file: { path: join(w.dir, "opencode.db"), size: 4096, mtimeMs: updated, atimeMs: updated }, flags: [], cwdOffsetBytes: 0,
    },
    action: { kind: "convert-import", projectRoot: ROOT, instanceId: "claudeAgent", expectedThreadId: `import:claudeAgent:${uuid}`, uuid, targetFile: target },
    notes: [],
  };
  const text = toClaudeJsonl(t, { uuid, cwd: NATIVE_ROOT }).text;
  const run = (j: Journal, runId: string, fs?: MaterializeFs) => materializeConversions([item], adapters, accounts, j, runId, { fs });
  const temps = (): string[] => readdirSync(w.projects).filter((n) => WRITE_TEMP_RE.test(n));
  return { target, text, run, temps };
}

const realFs = (): MaterializeFs => ({ link, unlink, rename, beforePublish: async () => {} });

test("killed between the file-written entry and the publish: nothing under the final name; the dead run's temp is swept; the next run writes it whole", () => withScratch(async (dir) => {
  const w = world(dir);
  const c = conversion(w);
  const before = w.files();
  await deadRunsLock(w.state);
  const l = life();
  await c.run(new MortalJournal(w.journalFile, l), "run-dead", faultyFs(realFs(), [{ op: "beforePublish", error: new Crash("before publish") }], l));
  assert.ok(l.dead);
  const es = await entries(w);
  assert.ok(es.some((e) => e.t === "file-written" && e.path === c.target), "journaled before the publish");
  assert.ok(!es.some((e) => e.t === "file-write-aborted"), "a killed run cannot cancel it");
  assert.ok(!existsSync(c.target), "no file under the final name");
  assert.equal(c.temps().length, 1, "the dead run's temp is left (not *.jsonl: no scanner reads it)");

  await nextCommandRecovers(w.state);
  assert.equal((await sweepWriteTemps(w.projects, () => false)).length, 1, "its process is gone: swept");
  const r = await c.run(new Journal(w.journalFile), "run-next");
  assert.deepEqual(r.written, [c.target]);
  assert.equal(readFileSync(c.target, "utf8"), c.text);
  assert.deepEqual(c.temps(), []);
  assertSameFiles(before, w.files(), [w.rel(c.target)]);
}));

test("killed before the publish, then the user puts a file at that name: the next run refuses it (target-exists) and leaves it as it is", () => withScratch(async (dir) => {
  const w = world(dir);
  const c = conversion(w);
  await deadRunsLock(w.state);
  const l = life();
  await c.run(new MortalJournal(w.journalFile, l), "run-dead", faultyFs(realFs(), [{ op: "beforePublish", error: new Crash("before publish") }], l));
  const mine = "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"the user's own\"}}\n";
  writeFileSync(c.target, mine);
  const leftover = c.temps().map((n) => w.rel(join(w.projects, n)));
  const before = w.files();

  await nextCommandRecovers(w.state);
  await sweepWriteTemps(w.projects, () => false);
  const r = await c.run(new Journal(w.journalFile), "run-next");
  assert.deepEqual(r.failed.map((x) => x.reason), ["target-exists"]);
  assert.equal(sha(readFileSync(c.target)), sha(mine), "the user's file is untouched");
  assertSameFiles(before, w.files(), leftover); // the dead run's temp, swept
}));

test("killed inside publishNoClobber right after the link: the final name holds the whole file; the next run keeps it and the temp name is swept", () => withScratch(async (dir) => {
  const w = world(dir);
  const c = conversion(w);
  const before = w.files();
  await deadRunsLock(w.state);
  const l = life();
  await c.run(new MortalJournal(w.journalFile, l), "run-dead", faultyFs(realFs(), [{ op: "link", phase: "after", error: new Crash("after link") }], l));
  assert.ok(l.dead);
  const es = await entries(w);
  const fw = es.find((e) => e.t === "file-written" && e.path === c.target) as Extract<JournalEntry, { t: "file-written" }>;
  assert.ok(fw && !es.some((e) => e.t === "file-write-aborted"));
  assert.equal(sha(readFileSync(c.target)), fw.sha256, "the final name holds the complete file the journal names");
  assert.equal(c.temps().length, 1, "both names left");

  await nextCommandRecovers(w.state);
  assert.equal((await sweepWriteTemps(w.projects, () => false)).length, 1);
  const r = await c.run(new Journal(w.journalFile), "run-next");
  assert.deepEqual(r.unchanged, [c.target], "identical: kept, not rewritten");
  assert.deepEqual(r.written, []);
  assert.equal(readFileSync(c.target, "utf8"), c.text);
  assert.deepEqual(c.temps(), []);
  assertSameFiles(before, w.files(), [w.rel(c.target)]);
}));
