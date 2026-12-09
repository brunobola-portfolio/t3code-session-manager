// A full disk (ENOSPC) and a read-only or denied folder (EROFS, EACCES) under every write t3sm makes: (a) the journal's
// appends, (b) atomicWrite of plan.json, config.json, sync-status.json, t3-sessions.json and the discovery cache, (c) a
// converted transcript, (d) sync.log. Each case says what must hold afterwards: nothing changed that t3sm did not
// write, no half-written file under a final name, no temp file left (or exactly why one is), the old file intact, the
// run going on or stopping as the code decides, and the words the user reads (in the catalogues, no home folder, no
// token). The faults are Node's own fs/promises failing (withFsFaults), plus the seams that exist (AtomicWriteDeps,
// MaterializeFs). Synthetic data, temp folders only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { link, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { applyPlan, type ApplyDeps } from "../../src/apply/apply.ts";
import { materializeConversions, type MaterializeFs } from "../../src/apply/materialize.ts";
import { toClaudeJsonl } from "../../src/apply/claudeWriter.ts";
import { latestPlan } from "../../src/cli/commands/apply.ts";
import { writeFreshPlan } from "../../src/cli/commands/plan.ts";
import { syncCommand } from "../../src/cli/commands/sync.ts";
import { describeError, errorParts } from "../../src/cli/errors.ts";
import { failureWords } from "../../src/cli/failures.ts";
import type { Io } from "../../src/cli/main.ts";
import { defaultConfig, saveConfig } from "../../src/core/config.ts";
import { WRITE_TEMP_RE, atomicWrite, RENAME_RETRIES } from "../../src/core/fsutil.ts";
import { Journal, parseJournal, pendingMtimePaths } from "../../src/core/journal.ts";
import { acquireLock } from "../../src/core/lock.ts";
import { encodeClaudeProjectDir } from "../../src/core/paths.ts";
import { SESSIONS_FILE } from "../../src/core/t3Sessions.ts";
import type { AccountConfig, CanonicalTranscript, HarnessId, JournalEntry, Plan, PlanItem } from "../../src/core/types.ts";
import { uuidV5 } from "../../src/core/uuid.ts";
import { cliT, type CliKey } from "../../src/i18n/cli.ts";
import { JournalWriteError } from "../../src/ops/quarantine.ts";
import { StateWriteError } from "../../src/core/config.ts";
import { logLine, runSyncCycle, type SyncCycleDeps } from "../../src/ops/sync.ts";
import { heldThreads } from "../../src/ops/threadSessions.ts";
import { createClaudeAdapter } from "../../src/sources/claude.ts";
import type { SourceAdapter } from "../../src/sources/types.ts";
import type { T3Api } from "../../src/t3/api.ts";
import { redact } from "../../src/t3/errors.ts";
import { DAY, fakeT3, inst, transcript, type FakeT3 } from "../apply/fake-t3.ts";
import { snapshot } from "../ops/helpers.ts";
import { assertSameFiles, errno, faultyFs, withFsFaults, withScratch, type Fault, type Snap } from "./helpers.ts";

const ROOT = "C:/work/demo";
const NATIVE_ROOT = process.platform === "win32" ? "C:\\work\\demo" : ROOT;
const VERSION = "0.1.9-nightly.20261110.4465";
const CODES = ["ENOSPC", "EROFS", "EACCES"] as const;
type Code = (typeof CODES)[number];
/** atomicWrite's temp name: `<file>.<pid>.<12 hex>.tmp` (src/core/fsutil.ts). */
const ATOMIC_TEMP_RE = /\.\d+\.[0-9a-f]{12}\.tmp$/;

/** A full disk fails the write itself (half of it lands); a read-only or denied folder fails where the file is created. */
function faultAt(code: Code, path: RegExp, created: string, o: { data?: RegExp } = {}): Fault {
  if (code === "ENOSPC") return { op: "write", path, ...o, partial: true, error: errno(code, { syscall: "write" }) };
  // With `data`, one entry of a file opened for every append: the folder turned read-only between two appends.
  if (o.data) return { op: "write", path, data: o.data, error: errno(code, { syscall: "write" }) };
  return { op: "open", path, error: errno(code, { syscall: "open", path: created }) };
}

/** Text a user reads: no home folder, nothing redact() would hide (a token). */
function assertShown(text: string, what: string): void {
  assert.ok(text.trim() !== "", `${what}: not empty`);
  const home = homedir();
  for (const h of new Set([home, home.replace(/\\/g, "/")])) assert.ok(!text.includes(h), `${what}: no home folder: ${text}`);
  assert.equal(redact(text), text, `${what}: no token`);
}

/** A catalogue key with words in English and Portuguese. */
function assertInCatalogues(key: CliKey): void {
  for (const lang of ["en", "pt"] as const) {
    const s = cliT(lang, key);
    assert.ok(s.trim() !== "" && s !== key, `${key} in the ${lang} catalogue`);
  }
}

/** The stop a journal that cannot be written causes: JournalWriteError, exit 1, the journal's words, the code kept. */
function assertJournalStop(err: unknown, code: Code): void {
  assert.ok(err instanceof JournalWriteError, `JournalWriteError, not ${String(err)}`);
  assert.equal((err as NodeJS.ErrnoException).code, code);
  const d = describeError(err);
  assert.equal(d.code, 1);
  assertShown(d.message, "the message");
  const p = errorParts(err);
  assert.equal(p.title, "error.journal.title");
  assertInCatalogues(p.title);
  assertInCatalogues(p.todo);
  if (p.detail !== null) assertShown(p.detail, "the panel's detail");
}

/** The stop a state folder that cannot be written causes: StateWriteError, exit 1, the state folder's words, the code kept. */
function assertStateStop(err: unknown, code: string): void {
  assert.ok(err instanceof StateWriteError, `StateWriteError, not ${String(err)}`);
  assert.equal((err as NodeJS.ErrnoException).code, code);
  assert.equal((err as Error).cause !== undefined, true, "the system error is kept as its cause");
  const d = describeError(err);
  assert.equal(d.code, 1);
  assert.match(d.message, new RegExp(`\\(${code}\\)`));
  assertShown(d.message, "the message");
  const p = errorParts(err);
  assert.equal(p.title, "error.state.title");
  assertInCatalogues(p.title);
  assertInCatalogues(p.todo);
  if (p.detail !== null) assertShown(p.detail, "the panel's detail");
}

const temps = (dir: string, re: RegExp): string[] => (existsSync(dir) ? readdirSync(dir).filter((n) => re.test(n)) : []);

function mkPlan(items: PlanItem[]): Plan {
  return {
    version: 1, runId: "20261111-120000-abcd", createdAt: new Date().toISOString(), t3Version: VERSION,
    instancesToCreate: [], projectsToCreate: [{ root: ROOT, title: "demo", defaultInstanceId: "claudeAgent" }],
    projectAccounts: [], projectDefaults: [{ root: ROOT, instanceId: "claudeAgent" }], mirrorCopies: [], items, warnings: [],
  };
}

/** A home with three transcripts of one project (60, 40 and 5 days old) and a file of the user's own; an earlier run in the journal. */
function world(dir: string) {
  const claude = join(dir, ".claude");
  const projects = join(claude, "projects", encodeClaudeProjectDir(ROOT));
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(claude, "settings.json"), "{\"theme\":\"dark\"}\n");
  const f = fakeT3();
  const now = Date.now();
  const items = [transcript(f, projects, ROOT, now - 60 * DAY), transcript(f, projects, ROOT, now - 40 * DAY), transcript(f, projects, ROOT, now - 5 * DAY)];
  const state = join(dir, "state");
  mkdirSync(state, { recursive: true });
  const journalFile = join(state, "journal.jsonl");
  const old = "20261101-080000-aaaa";
  writeFileSync(journalFile, [
    { t: "run-start", runId: old, at: "2026-11-01T08:00:00.000Z", command: `apply ${old}` },
    { t: "run-end", runId: old, at: "2026-11-01T08:00:01.000Z", status: "ok" },
  ].map((e) => JSON.stringify(e) + "\n").join(""));
  const deps = (over: Partial<ApplyDeps> = {}): ApplyDeps => ({
    stateDir: state, home: dir, now: Date.now, connect: async () => f.api, signals: { on() {}, off() {} }, ...over,
  });
  return { dir, claude, projects, state, journalFile, f, items, deps, files: (): Snap => snapshot(claude) };
}

type World = ReturnType<typeof world>;

const t3Writes = (f: FakeT3): string[] => f.calls.filter((c) => c !== "close");
/** A path under the home's .claude folder as snapshot() names it. */
const rel = (w: World, p: string): string => p.slice(w.claude.length + 1).replace(/\\/g, "/");

/** The run's journal is whole again once the disk has room: every line but `torn` parses, nothing is left pending. */
function journalAfter(w: World, torn: number): JournalEntry[] {
  const p = parseJournal(readFileSync(w.journalFile, "utf8"));
  assert.equal(p.corrupt, torn, "only a line the full disk cut in half is unreadable, on a line of its own");
  assert.deepEqual(pendingMtimePaths(p.entries), [], "no file time left moved");
  return p.entries;
}

// ---------- (a) the journal ----------

for (const code of CODES) {
  test(`apply: the journal cannot be written at all (${code}): it stops before anything is changed, with the journal's words; the next apply finishes`, () => withScratch(async (dir) => {
    const w = world(dir);
    const old = readFileSync(w.journalFile);
    const before = w.files();
    let err: unknown = null;
    await withFsFaults(dir, [faultAt(code, /journal\.jsonl$/, w.journalFile)], async () => {
      try { await applyPlan(mkPlan(w.items), w.deps()); } catch (e) { err = e; }
    });
    assertJournalStop(err, code);
    assertSameFiles(before, w.files());
    assert.deepEqual(t3Writes(w.f).filter((c) => !c.startsWith("list")), [], "nothing asked of T3 Code");
    assert.ok(!existsSync(join(w.state, "lock")), "lock released");
    const now = readFileSync(w.journalFile);
    assert.ok(now.subarray(0, old.length).equals(old), "the journal's earlier entries are intact");
    if (code !== "ENOSPC") assert.ok(now.equals(old), "nothing added");
    else assert.ok(!now.toString().endsWith("\n"), "half of the run-start line landed: a torn tail every reader skips");
    assert.equal(parseJournal(now.toString()).corrupt, 0);

    // The disk has room again.
    const r = await applyPlan(mkPlan(w.items), w.deps());
    assert.equal(r.status, "ok");
    assert.equal(r.imported, 3);
    journalAfter(w, code === "ENOSPC" ? 1 : 0);
    assertSameFiles(before, w.files());
  }));

  test(`apply: the journal fails at the wave's file-time entry (${code}): no file time moves, T3 Code is never asked to scan; the run is ended aborted; the next apply finishes`, () => withScratch(async (dir) => {
    const w = world(dir);
    const before = w.files();
    let err: unknown = null;
    await withFsFaults(dir, [faultAt(code, /journal\.jsonl$/, w.journalFile, { data: /"t":"mtime-bump"/ })], async () => {
      try { await applyPlan(mkPlan(w.items), w.deps()); } catch (e) { err = e; }
    });
    assertJournalStop(err, code);
    assertSameFiles(before, w.files());
    assert.ok(!w.f.calls.includes("scan") && !w.f.calls.some((c) => c.startsWith("import:")), "never scanned, never imported");
    const es = journalAfter(w, code === "ENOSPC" ? 1 : 0);
    const run = es.find((e) => e.t === "run-start" && e.runId !== "20261101-080000-aaaa")!.runId;
    assert.ok(es.some((e) => e.t === "project-created" && e.runId === run), "the project made before is journaled (a rollback removes it)");
    assert.equal((es.find((e) => e.t === "run-end" && e.runId === run) as Extract<JournalEntry, { t: "run-end" }>).status, "aborted");
    assert.ok(!existsSync(join(w.state, "lock")), "lock released");

    const r = await applyPlan(mkPlan(w.items), w.deps());
    assert.equal(r.status, "ok");
    assert.equal(r.imported, 3);
    assert.equal(w.f.threads.size, 3);
    journalAfter(w, code === "ENOSPC" ? 1 : 0);
    assertSameFiles(before, w.files());
  }));
}

function adapterOf(items: PlanItem[]): SourceAdapter {
  return { id: "claude", mode: "native", isAvailable: async () => true, async *discover() { for (const i of items) yield i.session; } };
}

/** getConfig reporting claudeAgent's home, so the planner maps the temp account onto it (as test/ops/sync.test.ts). */
function withHome(f: FakeT3, home: string): T3Api {
  return { ...f.api, getConfig: async () => ({ settings: { providerInstances: { claudeAgent: { driver: "claudeAgent", config: { homePath: home } } } }, providers: [] }) } as T3Api;
}

function cycleDeps(w: World, over: Partial<SyncCycleDeps> = {}): SyncCycleDeps {
  return {
    home: w.dir, stateDir: w.state, env: { T3SM_HOME: w.state, LANG: "en_US.UTF-8" }, now: Date.now,
    adapters: [adapterOf(w.items)], existsDir: async () => true, isT3Running: async () => true,
    connect: async () => withHome(w.f, w.claude), signals: { on() {}, off() {} }, ...over,
  };
}

test("sync: the journal fails at the wave's file-time entry: the cycle ends as an error (exit 1) and sync.log names the class and errno only", () => withScratch(async (dir) => {
  for (const code of CODES) {
    const w = world(join(dir, code));
    const before = w.files();
    const o = await withFsFaults(dir, [faultAt(code, /journal\.jsonl$/, w.journalFile, { data: /"t":"mtime-bump"/ })], () => runSyncCycle(cycleDeps(w)));
    assert.equal(o.kind, "error", JSON.stringify(o));
    if (o.kind !== "error") continue;
    assert.equal(o.exitCode, 1);
    assertJournalStop(o.error, code);
    const line = logLine(o, Date.UTC(2026, 11, 6, 12, 0, 0));
    assert.equal(line, `2026-12-06T12:00:00.000Z error exit=1 JournalWriteError errno=${code}`);
    assertSameFiles(before, w.files());
    assert.ok(!w.f.calls.includes("scan"));
    journalAfter(w, code === "ENOSPC" ? 1 : 0);
  }
}));

test("--dry-run: apply and sync with a journal that cannot be written report as usual and write nothing", () => withScratch(async (dir) => {
  for (const code of CODES) {
    const w = world(join(dir, code));
    const old = readFileSync(w.journalFile);
    const before = w.files();
    const hits = { n: 0 };
    const faults: Fault[] = [{ ...faultAt(code, /journal\.jsonl$/, w.journalFile), hits }, { op: "appendFile", path: /journal\.jsonl$/, error: errno(code), hits }];
    const r = await withFsFaults(dir, faults, () => applyPlan(mkPlan(w.items), w.deps({ dryRun: true })));
    assert.equal(r.status, "dry-run");
    assert.equal(r.dryRun?.plan.items.length, 3);
    const o = await withFsFaults(dir, faults, () => runSyncCycle(cycleDeps(w, { dryRun: true })));
    assert.equal(o.kind, "dry-run", JSON.stringify(o));
    if (o.kind === "dry-run") assert.equal(o.counts.wouldImport, 3);
    assert.ok(readFileSync(w.journalFile).equals(old));
    assert.equal(hits.n, 0, "a dry run never tries to write the journal");
    assertSameFiles(before, w.files());
    assert.deepEqual(t3Writes(w.f).filter((c) => !c.startsWith("list")), []);
  }
}));

test("apply --dry-run with a read-only state folder or a full disk stops at the lock (it takes the lock to read a consistent state) with the state folder's words, not an unexpected error; sync --dry-run takes none and reports", () => withScratch(async (dir) => {
  for (const code of ["EROFS", "EACCES", "ENOSPC"] as const) {
    const w = world(join(dir, code));
    const before = w.files();
    const stateRe = new RegExp(`/${code}/state/`);
    // Nothing can be created in the state folder; what is there still reads. A full disk fails the lock's own write
    // (half of it lands in the lock's temp file, which tryCreate removes).
    const faults: Fault[] = code === "ENOSPC"
      ? [faultAt(code, new RegExp(`/${code}/state/lock\\.tmp-[0-9a-f]+$`), "lock")]
      : ["open", "writeFile", "appendFile", "link", "rename"].map((op) => ({ op, path: stateRe, error: errno(code, { syscall: op }) }));
    let err: unknown = null;
    await withFsFaults(dir, faults, async () => {
      try { await applyPlan(mkPlan(w.items), w.deps({ dryRun: true })); } catch (e) { err = e; }
    });
    assertStateStop(err, code);
    assert.deepEqual(w.f.calls, [], "before T3 Code is contacted");
    const o = await withFsFaults(dir, faults, () => runSyncCycle(cycleDeps(w, { dryRun: true })));
    assert.equal(o.kind, "dry-run", JSON.stringify(o));
    assertSameFiles(before, w.files());
  }
}));

// ---------- (b) atomicWrite and the state files written with it ----------

/** atomicWrite over an existing file, with the faults: it throws `code`; no temp is left; the old file is whole. */
async function assertAtomicFails(dir: string, code: Code, faults: Fault[], deps = {}): Promise<void> {
  const target = join(dir, "state", "config.json");
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(target, "{\"old\":true}\n");
  await withFsFaults(dir, faults, () => assert.rejects(atomicWrite(target, `{"new":"${"x".repeat(4096)}"}\n`, deps), (e: NodeJS.ErrnoException) => e.code === code));
  assert.equal(readFileSync(target, "utf8"), "{\"old\":true}\n", "the old file is intact");
  assert.deepEqual(temps(join(dir, "state"), ATOMIC_TEMP_RE), [], "no temp file left");
}

test("atomicWrite: a full disk (the write half done, or the fsync), a read-only or denied folder (the temp file, the rename): it throws, no temp is left, the old file is whole", () => withScratch(async (dir) => {
  const tmp = /config\.json\.\d+\.[0-9a-f]{12}\.tmp$/;
  await assertAtomicFails(join(dir, "1"), "ENOSPC", [{ op: "write", path: tmp, partial: true, error: errno("ENOSPC", { syscall: "write" }) }]);
  await assertAtomicFails(join(dir, "2"), "ENOSPC", [{ op: "sync", path: tmp, error: errno("ENOSPC", { syscall: "fsync" }) }]);
  for (const code of ["EROFS", "EACCES"] as const) {
    await assertAtomicFails(join(dir, `3${code}`), code, [{ op: "open", path: tmp, error: errno(code, { syscall: "open" }) }]);
  }
  await assertAtomicFails(join(dir, "4"), "EROFS", [{ op: "rename", path: tmp, error: errno("EROFS", { syscall: "rename" }) }]);
}));

test("atomicWrite: a denied rename (EACCES) is retried like a file another program holds open, then thrown; the temp is removed", () => withScratch(async (dir) => {
  const waits: number[] = [];
  const r = faultyFs({ rename: (a: string, b: string) => rename(a, b) }, [{ op: "rename", error: errno("EACCES", { syscall: "rename" }) }]);
  await assertAtomicFails(dir, "EACCES", [], { rename: r.rename, sleep: async (ms: number) => void waits.push(ms) });
  assert.equal(waits.length, RENAME_RETRIES, "every retry waited (injected, no real sleep)");
}));

test("atomicWrite: the one case a temp file stays: the disk filled up and the clean-up was refused too; it is named <file>.<pid>.<hex>.tmp (Task 9's doctor check)", () => withScratch(async (dir) => {
  const state = join(dir, "state");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "config.json"), "{\"old\":true}\n");
  const tmp = /config\.json\.\d+\.[0-9a-f]{12}\.tmp$/;
  await withFsFaults(dir, [
    { op: "write", path: tmp, partial: true, error: errno("ENOSPC", { syscall: "write" }) },
    { op: "rm", path: tmp, error: errno("EACCES", { syscall: "unlink" }) },
  ], () => assert.rejects(atomicWrite(join(state, "config.json"), "{\"new\":true}\n"), { code: "ENOSPC" }));
  assert.equal(readFileSync(join(state, "config.json"), "utf8"), "{\"old\":true}\n");
  const left = temps(state, ATOMIC_TEMP_RE);
  assert.equal(left.length, 1);
  assert.match(left[0]!, new RegExp(`^config\\.json\\.${process.pid}\\.[0-9a-f]{12}\\.tmp$`));
  assert.ok(!WRITE_TEMP_RE.test(left[0]!), "not the account folders' temp pattern: a doctor check needs both");
}));

function planIo(state: string): Io {
  return { stdout: () => {}, stderr: () => {}, isTTY: false, prompt: async () => "", env: { T3SM_HOME: state, LANG: "en_US.UTF-8" } };
}

for (const code of CODES) {
  test(`t3sm plan: plan.json cannot be written (${code}): exit 1 with the state folder's words, saying no new plan was saved and apply keeps the previous one; plan.md stays alone in its run folder; no temp is left`, () => withScratch(async (dir) => {
    const w = world(dir);
    await saveConfig(w.state, defaultConfig([{ id: "claudeAgent", home: w.claude, displayName: "Personal", accentColor: null }]), w.dir);
    const older = join(w.state, "runs", "20261101-080000-aaaa");
    mkdirSync(older, { recursive: true });
    writeFileSync(join(older, "plan.json"), "{\"older\":true}\n");
    const runsBefore = snapshot(join(w.state, "runs"));
    const plan = join(w.state, "runs", "x", "plan.json").replace(/\\/g, "/");
    let err: unknown = null;
    await withFsFaults(dir, [faultAt(code, /runs\/[^/]+\/plan\.json\.\d+\.[0-9a-f]{12}\.tmp$/, plan)], async () => {
      try {
        await writeFreshPlan(planIo(w.state), { home: w.dir, now: Date.now, connect: async () => withHome(w.f, w.claude), adapters: [adapterOf(w.items)], existsDir: async () => true }, false);
      } catch (e) { err = e; }
    });
    assertStateStop(err, code);
    // Loud: apply keeps taking the newest complete plan (a sync cycle's run folder holds plan.md only, so a folder
    // without plan.json is normal), and the error says so.
    assert.match(describeError(err).message, /No new plan was saved/);
    assert.match(describeError(err).message, /t3sm apply` still uses the previous plan/);
    const runs = readdirSync(join(w.state, "runs")).filter((n) => n !== "20261101-080000-aaaa");
    assert.equal(runs.length, 1);
    const fresh = join(w.state, "runs", runs[0]!);
    assert.deepEqual(readdirSync(fresh).sort(), ["plan.md"], "plan.md written first; no plan.json, no temp");
    assert.equal(await latestPlan(w.state), join(older, "plan.json"), "apply skips the incomplete run folder, as the error said");
    assertSameFiles(runsBefore, snapshot(join(w.state, "runs")), [`${runs[0]}/plan.md`]);
  }));
}

test("t3sm plan on a first run: config.json cannot be written: it stops before any run folder; the error is the system's", () => withScratch(async (dir) => {
  for (const code of CODES) {
    const w = world(join(dir, code));
    const cfg = join(w.state, "config.json").replace(/\\/g, "/");
    let err: unknown = null;
    await withFsFaults(dir, [faultAt(code, /state\/config\.json\.\d+\.[0-9a-f]{12}\.tmp$/, cfg)], async () => {
      try {
        await writeFreshPlan(planIo(w.state), { home: w.dir, now: Date.now, connect: async () => withHome(w.f, w.claude), adapters: [adapterOf(w.items)], existsDir: async () => true }, false);
      } catch (e) { err = e; }
    });
    assert.equal((err as NodeJS.ErrnoException | null)?.code, code);
    assert.equal(describeError(err).code, 1);
    assertShown(describeError(err).message, "the message");
    assert.ok(!existsSync(join(w.state, "config.json")));
    assert.ok(!existsSync(join(w.state, "runs")), "no run folder");
    assert.deepEqual(temps(w.state, ATOMIC_TEMP_RE), []);
  }
}));

test("config.json cannot be rewritten: saveConfig throws the system error; the old config.json is whole and no temp is left", () => withScratch(async (dir) => {
  for (const code of CODES) {
    const w = world(join(dir, code));
    const accounts: AccountConfig[] = [{ id: "claudeAgent", home: w.claude, displayName: "Personal", accentColor: null }];
    await saveConfig(w.state, defaultConfig(accounts), w.dir);
    const old = readFileSync(join(w.state, "config.json"));
    const cfg = join(w.state, "config.json").replace(/\\/g, "/");
    await withFsFaults(dir, [faultAt(code, /config\.json\.\d+\.[0-9a-f]{12}\.tmp$/, cfg)],
      () => assert.rejects(saveConfig(w.state, { ...defaultConfig(accounts), language: "pt" }, w.dir), { code }));
    assert.ok(readFileSync(join(w.state, "config.json")).equals(old));
    assert.deepEqual(temps(w.state, ATOMIC_TEMP_RE), []);
  }
}));

test("sync-status.json cannot be written: the cycle's outcome is the same, no notification is raised, the old status is whole", () => withScratch(async (dir) => {
  for (const code of CODES) {
    const w = world(join(dir, code));
    assert.equal((await runSyncCycle(cycleDeps(w))).kind, "ok", "a first cycle imports and writes its status");
    const status = join(w.state, "sync-status.json");
    const old = readFileSync(status);
    const sent: string[] = [];
    const notifier = { notify: async (title: string) => { sent.push(title); return true; } };
    const path = status.replace(/\\/g, "/");
    const hits = { n: 0 };
    const o = await withFsFaults(dir, [{ ...faultAt(code, /sync-status\.json\.\d+\.[0-9a-f]{12}\.tmp$/, path), hits }],
      () => runSyncCycle(cycleDeps(w, { notifier })));
    assert.ok(hits.n > 0, "the status write was tried and failed");
    assert.equal(o.kind, "noop", JSON.stringify(o));
    assert.ok(readFileSync(status).equals(old));
    assert.deepEqual(temps(w.state, ATOMIC_TEMP_RE), []);
    assert.deepEqual(sent, []);
  }
}));

test("t3-sessions.json cannot be written: reading the threads goes on (the save is skipped), its lock is released, the old memory is whole", () => withScratch(async (dir) => {
  for (const code of CODES) {
    const state = join(dir, code);
    const f = fakeT3();
    const thr = (changedAt: string) => ({ id: "t1", projectId: "p1", instanceId: "claudeAgent", archived: false, title: "t", changedAt });
    let tick = 1000;
    const o = { dir: state, now: () => tick++, claudeInstances: new Set(["claudeAgent"]), save: true };
    await heldThreads(f.api, [thr("2026-01-01T00:00:00.000Z")], { ...o, listedAt: 0 });
    const file = join(state, SESSIONS_FILE);
    const old = readFileSync(file);
    const path = file.replace(/\\/g, "/");
    const hits = { n: 0 };
    const r = await withFsFaults(dir, [{ ...faultAt(code, /t3-sessions\.json\.\d+\.[0-9a-f]{12}\.tmp$/, path), hits }],
      () => heldThreads(f.api, [thr("2026-01-02T00:00:00.000Z")], { ...o, listedAt: tick }));
    assert.ok(hits.n > 0, "the save was tried and failed");
    assert.equal(r.read, 1, "the changed thread was read");
    assert.ok(readFileSync(file).equals(old));
    assert.deepEqual(temps(state, ATOMIC_TEMP_RE), []);
    const lock = await acquireLock(join(state, "t3-sessions.lock.d"));
    assert.ok(lock, "the memory's lock is released");
    await lock.release();
  }
}));

test("the discovery cache cannot be written: discovery goes on and reports it in lastErrors; the old cache is whole", () => withScratch(async (dir) => {
  for (const code of CODES) {
    const w = world(join(dir, code));
    const env = {
      home: w.dir, platform: process.platform, now: Date.now, stateDir: w.state,
      config: defaultConfig([{ id: "claudeAgent", home: w.claude, displayName: "Personal", accentColor: null }]),
    };
    const first = createClaudeAdapter();
    const all: string[] = [];
    for await (const s of first.discover(env)) all.push(s.nativeId);
    assert.equal(all.length, 3);
    const cacheDir = join(w.state, "cache");
    const cache = readdirSync(cacheDir).find((n) => n.endsWith(".json"))!;
    const old = readFileSync(join(cacheDir, cache));
    transcript(null, w.projects, ROOT, Date.now() - 30 * DAY); // a new file: the cache must be rewritten
    const a = createClaudeAdapter();
    const again: string[] = [];
    const path = join(cacheDir, cache).replace(/\\/g, "/");
    await withFsFaults(dir, [faultAt(code, /cache\/[^/]+\.json\.\d+\.[0-9a-f]{12}\.tmp$/, path)], async () => {
      for await (const s of a.discover(env)) again.push(s.nativeId);
    });
    assert.equal(again.length, 4, "every session is still discovered");
    assert.ok(a.lastErrors.some((e) => e.error.startsWith("cache write failed: ") && e.error.includes(code)), JSON.stringify(a.lastErrors));
    assert.ok(readFileSync(join(cacheDir, cache)).equals(old));
    assert.deepEqual(temps(cacheDir, ATOMIC_TEMP_RE), []);
  }
}));

// ---------- (c) a converted transcript ----------

function conversions(w: World) {
  const mk = (nativeId: string) => {
    const uuid = uuidV5(`opencode:${nativeId}`);
    const target = join(w.projects, `${uuid}.jsonl`);
    const t: CanonicalTranscript = {
      harness: "opencode", nativeId, cwd: ROOT, title: "demo", startedAt: "2026-01-01T00:00:00Z",
      messages: [{ role: "user", text: `hello ${"x".repeat(2048)}`, timestamp: "2026-01-01T00:00:01Z" }, { role: "assistant", text: "hi", timestamp: "2026-01-01T00:00:02Z" }],
    };
    const updated = Date.now() - 3 * DAY;
    const item: PlanItem = {
      session: {
        harness: "opencode", accountId: null, nativeId, cwd: ROOT, startedAt: t.startedAt, updatedAt: new Date(updated).toISOString(), messageCount: 2, corruptLines: 0,
        file: { path: join(w.dir, "opencode.db"), size: 4096, mtimeMs: updated, atimeMs: updated }, flags: [], cwdOffsetBytes: 0,
      },
      action: { kind: "convert-import", projectRoot: ROOT, instanceId: "claudeAgent", expectedThreadId: `import:claudeAgent:${uuid}`, uuid, targetFile: target },
      notes: [],
    };
    w.f.files.push({ path: target, root: ROOT, threadId: `import:claudeAgent:${uuid}` }); // what T3 Code imports once it is written
    return { nativeId, uuid, target, t, item, text: toClaudeJsonl(t, { uuid, cwd: NATIVE_ROOT }).text };
  };
  const a = mk("ses_first");
  const b = mk("ses_second");
  const byId = new Map([a, b].map((c) => [c.nativeId, c.t]));
  const adapter: SourceAdapter = {
    id: "opencode", mode: "convert", isAvailable: async () => true, discover: async function* () { /* unused */ },
    read: async (s) => structuredClone(byId.get(s.nativeId)!),
  };
  const adapters = new Map<HarnessId, SourceAdapter>([["opencode", adapter]]);
  const accounts: AccountConfig[] = [{ id: "claudeAgent", home: w.claude, displayName: "Personal", accentColor: null }];
  const run = (j: Journal, fs?: MaterializeFs) => materializeConversions([a.item, b.item], adapters, accounts, j, "run-disk", { fs });
  return { a, b, adapter, run };
}

const realFs = (): MaterializeFs => ({ link, unlink, rename, beforePublish: async () => {} });

/** The first conversion failed `write-failed`, nothing under its name, no temp; the second is written whole. */
function assertFirstFailed(w: World, c: ReturnType<typeof conversions>, r: Awaited<ReturnType<ReturnType<typeof conversions>["run"]>>, code: Code): void {
  assert.deepEqual(r.failed.map((x) => x.item.session.nativeId), [c.a.nativeId]);
  assert.ok(r.failed[0]!.reason.startsWith(`write-failed: ${code}`), r.failed[0]!.reason);
  assert.equal(failureWords(r.failed[0]!.reason).why, "fail.why.writeFailed", "the user reads words, never the reason code");
  assertInCatalogues("fail.why.writeFailed");
  assertInCatalogues("fail.todo.writeFailed");
  assert.ok(!existsSync(c.a.target), "no file under the final name");
  assert.deepEqual(r.written, [c.b.target], "the rest of the run goes on");
  assert.equal(readFileSync(c.b.target, "utf8"), c.b.text);
  assert.deepEqual(temps(w.projects, WRITE_TEMP_RE), [], "no temp left");
}

for (const code of CODES) {
  test(`materialize: a converted transcript cannot be written (${code}): that session fails, nothing under its name, no temp; the next is written`, () => withScratch(async (dir) => {
    const w = world(dir);
    const c = conversions(w);
    const before = w.files();
    const tmp = new RegExp(`/\\.${c.a.uuid}\\.\\d+\\.[0-9a-f]{12}\\.tmp$`);
    const fault: Fault = code === "ENOSPC"
      ? { op: "writeFile", path: tmp, partial: true, error: errno(code, { syscall: "write" }) }
      : { op: "writeFile", path: tmp, error: errno(code, { syscall: "open", path: `${w.projects}/.${c.a.uuid}.tmp` }) };
    const j = new Journal(w.journalFile);
    const r = await withFsFaults(dir, [fault], () => c.run(j));
    assertFirstFailed(w, c, r, code);
    const es = await j.readAll();
    assert.ok(!es.some((e) => e.t === "file-written" && e.path === c.a.target), "never journaled: it was never published");
    assertSameFiles(before, w.files(), [rel(w, c.b.target)]);
  }));

  test(`materialize: the publish (link) fails (${code}): that session fails, its write is cancelled in the journal, nothing under its name, no temp`, () => withScratch(async (dir) => {
    const w = world(dir);
    const c = conversions(w);
    const j = new Journal(w.journalFile);
    const fs = faultyFs(realFs(), [{ op: "link", path: new RegExp(`${c.a.uuid}\\.\\d+\\.[0-9a-f]{12}\\.tmp$`), error: errno(code, { syscall: "link" }) }]);
    const r = await c.run(j, fs);
    assertFirstFailed(w, c, r, code);
    const es = (await j.readAll()).filter((e) => "path" in e && e.path === c.a.target);
    assert.deepEqual(es.map((e) => e.t), ["file-written", "file-write-aborted"], "journaled, then cancelled: the journal never ends with a write that did not happen");
  }));

  test(`materialize: the journal cannot take a conversion's file-written entry (${code}): that session fails before anything is published; the next is written`, () => withScratch(async (dir) => {
    const w = world(dir);
    const c = conversions(w);
    const j = new Journal(w.journalFile);
    const r = await withFsFaults(dir, [faultAt(code, /journal\.jsonl$/, w.journalFile, { data: new RegExp(`"t":"file-written".*${c.a.uuid}`) })], () => c.run(j));
    assertFirstFailed(w, c, r, code);
  }));
}

test("apply: a conversion whose transcript cannot be written is reported failed (import-failed journaled, the catalogue's words), the others import; status partial", () => withScratch(async (dir) => {
  for (const code of CODES) {
    const w = world(join(dir, code));
    const c = conversions(w);
    const before = w.files();
    const tmp = new RegExp(`/\\.${c.a.uuid}\\.\\d+\\.[0-9a-f]{12}\\.tmp$`);
    const fault: Fault = code === "ENOSPC"
      ? { op: "writeFile", path: tmp, partial: true, error: errno(code, { syscall: "write" }) }
      : { op: "writeFile", path: tmp, error: errno(code, { syscall: "open" }) };
    w.f.opts.instances = [inst("claudeAgent", w.claude)];
    const r = await withFsFaults(dir, [fault], () => applyPlan(mkPlan([...w.items, c.a.item, c.b.item]), w.deps({
      adapters: [c.adapter], accountHomes: () => ({ claudeAgent: w.claude }),
    })));
    assert.equal(r.status, "partial");
    assert.equal(r.failed, 1);
    assert.equal(r.imported, 4, "the three transcripts and the second conversion");
    assert.equal(failureWords(r.failures[0]!.reason).why, "fail.why.writeFailed");
    const es = journalAfter(w, 0);
    assert.ok(es.some((e) => e.t === "import-failed" && e.nativeId === c.a.nativeId && e.reason.startsWith(`convert: write-failed: ${code}`)));
    assert.ok(!existsSync(c.a.target));
    assert.deepEqual(temps(w.projects, WRITE_TEMP_RE), []);
    assertSameFiles(before, w.files(), [rel(w, c.b.target)]);
  }
}));

test("apply: a full disk fails one conversion's transcript, then its import-failed entry: the session fails, then the run stops there with the journal's words; no file time moved", () => withScratch(async (dir) => {
  const w = world(dir);
  const c = conversions(w);
  const before = w.files();
  const tmp = new RegExp(`/\\.${c.a.uuid}\\.\\d+\\.[0-9a-f]{12}\\.tmp$`);
  w.f.opts.instances = [inst("claudeAgent", w.claude)];
  let err: unknown = null;
  await withFsFaults(dir, [
    { op: "writeFile", path: tmp, partial: true, error: errno("ENOSPC", { syscall: "write" }) },
    { op: "write", path: /journal\.jsonl$/, data: /"t":"import-failed"/, partial: true, error: errno("ENOSPC", { syscall: "write" }) },
  ], async () => {
    try {
      await applyPlan(mkPlan([...w.items, c.a.item, c.b.item]), w.deps({ adapters: [c.adapter], accountHomes: () => ({ claudeAgent: w.claude }) }));
    } catch (e) { err = e; }
  });
  assertJournalStop(err, "ENOSPC");
  assert.ok(!w.f.calls.includes("scan"), "no wave started");
  assert.ok(!existsSync(c.a.target));
  assert.deepEqual(temps(w.projects, WRITE_TEMP_RE), []);
  const es = journalAfter(w, 1);
  assert.ok(es.some((e) => e.t === "file-written" && e.path === c.b.target), "the second conversion is journaled (a rollback removes it)");
  assertSameFiles(before, w.files(), [rel(w, c.b.target)]);
}));

// ---------- (d) sync.log ----------

test("sync.log cannot be written (full disk, read-only or denied logs folder): the cycle's exit code and screen are the same; the old log is whole", () => withScratch(async (dir) => {
  for (const code of CODES) {
    const w = world(join(dir, code));
    mkdirSync(join(w.state, "logs"), { recursive: true });
    const logFile = join(w.state, "logs", "sync.log");
    writeFileSync(logFile, "2026-11-01T08:00:00.000Z noop\n");
    const out: string[] = [];
    const io: Io = { stdout: (s) => void out.push(s), stderr: () => {}, isTTY: false, prompt: async () => "", env: { T3SM_HOME: w.state, LANG: "en_US.UTF-8" } };
    const fault: Fault = code === "ENOSPC"
      ? { op: "appendFile", path: /logs\/sync\.log$/, partial: true, error: errno(code, { syscall: "write" }) }
      : { op: "appendFile", path: /logs\/sync\.log$/, error: errno(code, { syscall: "open", path: logFile }) };
    const hits = { n: 0 };
    const exit = await withFsFaults(dir, [{ ...fault, hits }], () => syncCommand([], io, {
      home: w.dir, now: Date.now, isT3Running: async () => true, connect: async () => withHome(w.f, w.claude), existsDir: async () => true,
      adapters: [adapterOf(w.items)], signals: { on() {}, off() {} },
    }));
    assert.equal(exit, 0, "the cycle imported: exit 0 as without the fault");
    assert.ok(hits.n > 0, "the log line was tried and failed");
    assert.match(out.join(""), /Imported 3 conversations/, "the screen says what the cycle did");
    const log = readFileSync(logFile, "utf8");
    assert.ok(log.startsWith("2026-11-01T08:00:00.000Z noop\n"), "the old lines are whole");
    if (code !== "ENOSPC") assert.equal(log, "2026-11-01T08:00:00.000Z noop\n");
    assert.equal(w.f.threads.size, 3);
  }
}));
