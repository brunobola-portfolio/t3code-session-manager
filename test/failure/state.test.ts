// t3sm's own state folder under stress: (a) two writing commands at once (a real second process holds the lock), (b) a
// lock a dead run left behind (its pid gone, or taken before a reboot) and a lock file that cannot be parsed, (c) state
// files that are corrupt: config.json, journal.jsonl, t3-sessions.json, cache/*, sync-status.json, update.json and
// watcher.token. Each case runs the command that really reads the file, through its real code path, and says what holds
// afterwards: the exit code, the class of message (the catalogue's title, never "Unexpected error", never a stack
// trace, never the home folder), and that the corrupt file is not overwritten unless that is the file's documented
// repair. Synthetic content, temp folders only; the second process is test/core/lock-worker.ts, started and ended here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, hostname, uptime } from "node:os";
import { join } from "node:path";
import { accountsCommand } from "../../src/cli/commands/accounts.ts";
import { journalCommand } from "../../src/cli/commands/journal.ts";
import { quarantineCommand } from "../../src/cli/commands/quarantine.ts";
import { rollbackCommand, runsCommand } from "../../src/cli/commands/rollback.ts";
import { statusCommand, NEEDS_YOU_EXIT, type StatusDeps } from "../../src/cli/commands/status.ts";
import { syncCommand, type SyncCommandDeps } from "../../src/cli/commands/sync.ts";
import { planCommand } from "../../src/cli/commands/plan.ts";
import { describeError, errorParts, renderError } from "../../src/cli/errors.ts";
import { LOCK_BUSY_LINE } from "../../src/cli/locked.ts";
import type { Io } from "../../src/cli/main.ts";
import { cliUi } from "../../src/cli/ui.ts";
import { defaultConfig, saveConfig } from "../../src/core/config.ts";
import { Journal, parseJournal, pendingMtimePaths } from "../../src/core/journal.ts";
import { encodeClaudeProjectDir } from "../../src/core/paths.ts";
import { SESSIONS_FILE } from "../../src/core/t3Sessions.ts";
import type { JournalEntry, Plan } from "../../src/core/types.ts";
import { cliT, type CliKey } from "../../src/i18n/cli.ts";
import { stopWatcher } from "../../src/ops/watcherControl.ts";
import { acquireWatcherSingleton, watcherTokenPath, type SingletonNet } from "../../src/ops/watch.ts";
import { createClaudeAdapter } from "../../src/sources/claude.ts";
import type { T3Api } from "../../src/t3/api.ts";
import { T3NotRunning, redact } from "../../src/t3/errors.ts";
import { DAY, fakeT3, inst, type FakeT3 } from "../apply/fake-t3.ts";
import { put, snapshot } from "../ops/helpers.ts";
import { withScratch } from "./helpers.ts";

/** A pid no process can have (test/core/lock.test.ts): process.kill(pid, 0) answers ESRCH, as for a dead process. */
const NO_PROCESS_PID = 2 ** 31 - 2;
const ROOT = "C:/work/demo";
const uid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const down = async (): Promise<never> => { throw new T3NotRunning(); };

/** A home with one Claude account, t3sm's state folder inside it, and a fake T3 Code whose claudeAgent reads it. */
async function world(dir: string) {
  const home = join(dir, "home");
  const claude = join(home, ".claude");
  const projects = join(claude, "projects", encodeClaudeProjectDir(ROOT));
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(claude, "settings.json"), "{\"theme\":\"dark\"}\n");
  const state = join(home, "t3sm-state");
  mkdirSync(state, { recursive: true });
  await saveConfig(state, defaultConfig([{ id: "claudeAgent", home: claude, displayName: "Personal", accentColor: null }]), home);
  const f = fakeT3();
  f.opts.instances = [inst("claudeAgent", claude)];
  const journalFile = join(state, "journal.jsonl");
  return { dir, home, claude, projects, state, journalFile, f };
}
type World = Awaited<ReturnType<typeof world>>;

/** An Io that keeps what a command printed. */
function fakeIo(w: World, over: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), isTTY: false, prompt: async () => "", env: { T3SM_HOME: w.state, LANG: "en_US.UTF-8" }, ...over };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

/**
 * Runs a command as `main` does: what it returns, or for what it throws, the error panel on stderr and describeError's
 * code. `title`: the panel's catalogue key when it threw.
 */
async function run(w: World, cmd: (io: Io) => Promise<number>, over: Partial<Io> = {}): Promise<{ code: number; out: string; err: string; title: CliKey | null; error: unknown }> {
  const f = fakeIo(w, over);
  try {
    const code = await cmd(f.io);
    return { code, out: f.out(), err: f.err(), title: null, error: null };
  } catch (e) {
    f.io.stderr(renderError(e, cliUi(f.io)).join("\n") + "\n");
    return { code: describeError(e).code, out: f.out(), err: f.err(), title: errorParts(e).title, error: e };
  }
}

/** A panel's text without its borders and without any white space: a long path the panel wrapped reads whole again. */
const squash = (text: string): string => text.split("\n").map((l) => l.replace(/^[|│]/, "").replace(/[|│]$/, "")).join("").replace(/\s+/g, "");

/** Text a user reads: no stack trace, not the "unexpected error" panel, no home folder, nothing redact() would hide. */
function assertShown(text: string, what: string): void {
  assert.ok(!/\n\s+at \S.*:\d+:\d+\)?\s*(\n|$)/.test(text), `${what}: no stack trace: ${text}`);
  assert.ok(!text.includes(cliT("en", "error.unexpected.title")), `${what}: not an unexpected error: ${text}`);
  const home = homedir().replace(/\s+/g, "");
  for (const h of new Set([home, home.replace(/\\/g, "/")])) assert.ok(!squash(text).includes(h), `${what}: no home folder: ${text}`);
  assert.equal(redact(text), text, `${what}: no token`);
}

const bytes = (p: string): Buffer => readFileSync(p);

/**
 * A transcript a dead run bumped and never restored: its journal entry says it was at `original` and was moved to
 * `target` (where it sits now). Recovery puts it back.
 */
function pendingBump(w: World, n: number): { path: string; original: number } {
  const path = join(w.projects, `${uid(n)}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: "user", cwd: ROOT, sessionId: uid(n), message: { role: "user", content: "synthetic" } }) + "\n");
  const original = Date.now() - 40 * DAY;
  const target = Date.now() - 2 * DAY;
  const runId = `20261101-08000${n}-dead`;
  const lines: JournalEntry[] = [
    { t: "run-start", runId, at: "2026-11-01T08:00:00.000Z", command: `apply ${runId}` },
    { t: "mtime-bump", runId, files: [{ path, atimeMs: original, mtimeMs: original, targetMtimeMs: target }] },
  ];
  writeFileSync(w.journalFile, (existsSync(w.journalFile) ? readFileSync(w.journalFile, "utf8") : "") + lines.map((e) => JSON.stringify(e) + "\n").join(""));
  utimesSync(path, target / 1000, target / 1000);
  return { path, original };
}

const pending = async (w: World): Promise<string[]> => pendingMtimePaths(await new Journal(w.journalFile).readAll());
const lockFiles = (w: World): string[] => readdirSync(w.state).filter((n) => n === "lock" || n.startsWith("lock."));

/** sync's deps against the scratch home: T3 Code as `t3` says, never discovering in a real home. */
function syncDeps(w: World, o: { running?: () => Promise<boolean>; connect?: () => Promise<T3Api> } = {}): SyncCommandDeps {
  return {
    home: w.home, now: Date.now, adapters: [createClaudeAdapter()], existsDir: async () => true, signals: { on() {}, off() {} },
    isT3Running: o.running ?? (async () => true),
    connect: o.connect ?? (async () => withHome(w.f, w.claude)),
  };
}

/** getConfig reporting claudeAgent's home, so the planner maps the scratch account onto it. */
function withHome(f: FakeT3, home: string): T3Api {
  return { ...f.api, getConfig: async () => ({ settings: { providerInstances: { claudeAgent: { driver: "claudeAgent", config: { homePath: home } } } }, providers: [] }) } as T3Api;
}

// ---------- (a) two writing commands at once ----------

/**
 * A second t3sm process that holds the state lock (test/core/lock-worker.ts: it prints WIN once it holds it, and lets go
 * when its stdin closes). Its environment never carries CLAUDE_CONFIG_DIR.
 */
async function otherProcessHolds(state: string): Promise<{ pid: number; release(): Promise<void> }> {
  const env = { ...process.env };
  delete env["CLAUDE_CONFIG_DIR"];
  const c = spawn(process.execPath, [join(import.meta.dirname, "..", "core", "lock-worker.ts"), state, String(Date.now()), String(NO_PROCESS_PID)], { stdio: ["pipe", "pipe", "pipe"], env });
  let out = "";
  const closed = new Promise<void>((res) => c.on("close", () => res()));
  const first = new Promise<string>((res) => {
    c.stdout.on("data", (b) => { out += b; if (out.includes("\n")) res(out.trim()); });
    c.on("close", () => res(out.trim() || "NOOUT"));
  });
  const said = await first;
  if (said !== "WIN") { c.kill(); await closed; assert.fail(`the second process did not take the lock: ${said}`); }
  return {
    pid: c.pid!,
    release: async () => { c.stdin.end(); await closed; },
  };
}

test("two processes: while another t3sm process holds the lock, sync and quarantine say so and exit 0; nothing is recovered, written or asked of T3 Code; once it lets go, sync recovers", { timeout: 60_000 }, () => withScratch(async (dir) => {
  const w = await world(dir);
  const bumped = pendingBump(w, 1);
  const backup = join(w.claude, "projects", "C--work-old.bak-20260630-111703");
  put(join(backup, "a.jsonl"), "{\"type\":\"user\"}\n"); // 40 days old: quarantine would move it
  const other = await otherProcessHolds(w.state);
  try {
    const held = bytes(join(w.state, "lock"));
    assert.equal((JSON.parse(held.toString("utf8")) as { pid: number }).pid, other.pid, "the other process holds it");
    const journal = bytes(w.journalFile);
    const before = snapshot(w.state);
    let asked = 0;
    const touched = { running: async () => { asked++; return true; }, connect: async () => { asked++; return w.f.api; } };

    const s = await run(w, (io) => syncCommand([], io, syncDeps(w, touched)));
    assert.equal(s.code, 0, s.err);
    assert.equal(s.out, `${LOCK_BUSY_LINE}\n`);
    assert.equal(s.err, "");
    const quiet = await run(w, (io) => syncCommand(["--quiet"], io, syncDeps(w, touched)));
    assert.deepEqual([quiet.code, quiet.out, quiet.err], [0, "", ""], "--quiet: silent, like a scheduled cycle");
    const q = await run(w, (io) => quarantineCommand(["--yes"], io, { home: w.home, connect: down }));
    assert.equal(q.code, 0, q.err);
    assert.match(q.out, /Another t3sm run is in progress/);

    assert.equal(asked, 0, "T3 Code is never asked (invariant 3: the lock comes first)");
    assert.ok(existsSync(join(backup, "a.jsonl")), "nothing quarantined");
    assert.ok(bytes(w.journalFile).equals(journal), "the journal is byte for byte as it was");
    assert.deepEqual(await pending(w), [bumped.path], "recovery never runs without the lock");
    assert.ok(Math.abs(statSync(bumped.path).mtimeMs - (Date.now() - 2 * DAY)) < 60_000, "the bumped time is left as it is");
    const { ["logs/sync.log"]: _log, ...rest } = snapshot(w.state);
    assert.deepEqual(rest, before, "nothing in the state folder changed but sync.log");
    assert.deepEqual(readFileSync(join(w.state, "logs", "sync.log"), "utf8").trimEnd().split("\n").map((l) => l.replace(/^\S+ /, "")), ["locked", "locked"],
      "sync.log says each sync found the lock taken (the quarantine logs nothing)");
    assert.ok(bytes(join(w.state, "lock")).equals(held), "the other process's lock is untouched");
  } finally {
    await other.release();
  }
  assert.deepEqual(lockFiles(w), [], "the other process released its lock");

  // It let go: the next sync takes the lock and recovers before it asks whether T3 Code runs.
  const after = await run(w, (io) => syncCommand([], io, syncDeps(w, { running: async () => { assert.deepEqual(await pending(w), [], "recovered first"); return false; } })));
  assert.equal(after.code, 3, "T3 Code is closed: exit 3, as always");
  assert.ok(Math.abs(statSync(bumped.path).mtimeMs - bumped.original) <= 2, "the file time is back");
  assert.deepEqual(lockFiles(w), []);
}));

// ---------- (b) a lock a dead run left, and one that cannot be parsed ----------

const STALE: { name: string; body: () => string }[] = [
  { name: "its pid is gone (ESRCH)", body: () => JSON.stringify({ pid: NO_PROCESS_PID, startedAt: new Date().toISOString(), hostname: hostname(), uptimeSec: uptime() }) },
  // A pid that is surely alive (this test's own process): only the uptime rule can say its owner is dead.
  { name: "taken before a reboot (a live pid, an uptime above this boot's)", body: () => JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), hostname: hostname(), uptimeSec: uptime() + 86_400 }) },
];

test("the control of the reboot rule: the same live pid with an uptime below this boot's holds the lock; sync recovers nothing", () => withScratch(async (dir) => {
  const w = await world(dir);
  const bumped = pendingBump(w, 4);
  const body = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), hostname: hostname(), uptimeSec: Math.max(0, uptime() - 60) });
  writeFileSync(join(w.state, "lock"), body);
  const r = await run(w, (io) => syncCommand([], io, syncDeps(w, { running: async () => assert.fail("T3 Code is never looked for") })));
  assert.deepEqual([r.code, r.out], [0, `${LOCK_BUSY_LINE}\n`]);
  assert.equal(readFileSync(join(w.state, "lock"), "utf8"), body, "a live run's lock is never taken");
  assert.deepEqual(await pending(w), [bumped.path], "nothing recovered under someone else's lock");
}));

for (const c of STALE) {
  test(`a stale lock, ${c.name}: sync steals it, recovers before it asks whether T3 Code runs, and leaves no lock behind`, () => withScratch(async (dir) => {
    const w = await world(dir);
    const bumped = pendingBump(w, 2);
    writeFileSync(join(w.state, "lock"), c.body());
    let checked = false;
    const r = await run(w, (io) => syncCommand([], io, syncDeps(w, {
      running: async () => {
        assert.deepEqual(await pending(w), [], "recovered before T3 Code is looked for");
        assert.deepEqual(lockFiles(w), [], "the dead run's lock was taken over, and let go once recovery was done");
        checked = true;
        return false;
      },
    })));
    assert.ok(checked);
    assert.equal(r.code, 3);
    assert.match(r.err, new RegExp(cliT("en", "error.t3Down.title").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assertShown(r.err, "the T3-down panel");
    assert.ok(Math.abs(statSync(bumped.path).mtimeMs - bumped.original) <= 2, "the file time is back");
    const es = await new Journal(w.journalFile).readAll();
    assert.ok(es.some((e) => e.t === "mtime-restore" && e.paths.includes(bumped.path)), "the restore is journaled");
    assert.deepEqual(lockFiles(w), [], "no lock and no steal mutex left");
  }));
}

test("a lock on another host is never stolen: sync says another run is in progress, and nothing is recovered", () => withScratch(async (dir) => {
  const w = await world(dir);
  const bumped = pendingBump(w, 3);
  const body = JSON.stringify({ pid: NO_PROCESS_PID, startedAt: new Date().toISOString(), hostname: `${hostname()}-other`, uptimeSec: uptime() + 86_400 });
  writeFileSync(join(w.state, "lock"), body);
  const r = await run(w, (io) => syncCommand([], io, syncDeps(w, { running: async () => assert.fail("T3 Code is never looked for") })));
  assert.deepEqual([r.code, r.out], [0, `${LOCK_BUSY_LINE}\n`]);
  assert.equal(readFileSync(join(w.state, "lock"), "utf8"), body);
  assert.deepEqual(await pending(w), [bumped.path]);
}));

test("a lock file that cannot be parsed: younger than an hour it is held (sync says so, the file untouched); older, it is stolen and recovery runs", () => withScratch(async (dir) => {
  const w = await world(dir);
  const bumped = pendingBump(w, 4);
  const lock = join(w.state, "lock");
  writeFileSync(lock, "{\"pid\": 12"); // cut short: a lock written by the wx fallback, or a torn file
  const young = await run(w, (io) => syncCommand([], io, syncDeps(w, { running: async () => assert.fail("never looked for") })));
  assert.deepEqual([young.code, young.out, young.err], [0, `${LOCK_BUSY_LINE}\n`, ""]);
  assert.equal(readFileSync(lock, "utf8"), "{\"pid\": 12");
  assert.deepEqual(await pending(w), [bumped.path]);

  const old = (Date.now() - 2 * 3600_000) / 1000;
  utimesSync(lock, old, old);
  const r = await run(w, (io) => syncCommand([], io, syncDeps(w, { running: async () => { assert.deepEqual(await pending(w), []); return false; } })));
  assert.equal(r.code, 3);
  assert.ok(Math.abs(statSync(bumped.path).mtimeMs - bumped.original) <= 2);
  assert.deepEqual(lockFiles(w), []);
}));

// ---------- (c) corrupt state files ----------

/** status against the scratch home: no plugin file, no install stamp, T3 Code's runtime file absent. */
function statusDeps(w: World, over: Partial<StatusDeps> = {}): StatusDeps {
  return {
    home: w.home, now: Date.now, pidAlive: () => false, readRuntime: async () => null, accounts: async () => [],
    pluginState: async () => ({ state: "missing" }), packageVersion: "0.8.0", installStamp: () => null, ...over,
  };
}

const CONFIGS: { name: string; text: (good: string) => string; says: RegExp }[] = [
  { name: "truncated JSON", text: (good) => good.slice(0, Math.floor(good.length / 2)), says: /config\.json:invalidJSON\(/ },
  { name: "a field of the wrong type", text: (good) => JSON.stringify({ ...(JSON.parse(good) as object), sync: { autoMerge: false, watchDebounceMs: 30_000, maxUnattendedImports: "lots" } }, null, 2), says: /config\.json:invalidconfig:sync\.maxUnattendedImports:mustbeaninteger/ },
];

for (const c of CONFIGS) {
  test(`config.json with ${c.name}: sync stops before T3 Code is asked (exit 2, "cannot go on", the problem and how to fix it); status names it; accounts --init --force refuses; the file is never rewritten`, () => withScratch(async (dir) => {
    const w = await world(dir);
    const file = join(w.state, "config.json");
    writeFileSync(file, c.text(readFileSync(file, "utf8")));
    const corrupt = bytes(file);
    let connected = 0;

    const s = await run(w, (io) => syncCommand([], io, syncDeps(w, { connect: async () => { connected++; return withHome(w.f, w.claude); } })));
    assert.equal(s.code, 2, s.err);
    assert.equal(connected, 0, "T3 Code is never connected to");
    assert.ok(s.err.includes(cliT("en", "error.config.title")), s.err);
    assert.match(squash(s.err), c.says);
    assert.match(squash(s.err), /Fixthefile,ordeleteittoregeneratedefaultswitht3smaccounts--init/, "the hint: fix the file, or delete it and regenerate it");
    assertShown(s.err, "sync's panel");
    const quiet = await run(w, (io) => syncCommand(["--quiet"], io, syncDeps(w)));
    assert.equal(quiet.code, 2);
    assert.equal(quiet.err.trim().split("\n").length, 1, "--quiet: one line for the scheduler's log");
    assertShown(quiet.err, "sync --quiet");

    const st = await run(w, (io) => statusCommand([], io, statusDeps(w)));
    assert.equal(st.code, NEEDS_YOU_EXIT, st.out);
    assert.match(st.out, /config\.json cannot be used/);
    assertShown(st.out, "status");

    const init = await run(w, (io) => accountsCommandOf(io, w));
    assert.equal(init.code, 2, init.err);
    assert.equal(init.title, "error.config.title");
    assertShown(init.err, "accounts --init --force");
    assert.ok(bytes(file).equals(corrupt), "config.json is byte for byte the user's");
  }));
}

/** `t3sm accounts --init --force --yes`: the one command that regenerates config.json. */
const accountsCommandOf = (io: Io, w: World): Promise<number> => accountsCommand(["--init", "--force", "--yes"], io, { home: w.home, connect: down });

/**
 * What a journal can hold that is not a whole entry: a line that is not JSON, entries of a known kind whose fields have
 * the wrong type (a hand edit, a disk error inside a line), and a last line cut in half (a run killed mid-append).
 */
const GARBAGE = "this line is not JSON {{{";
const WRONG_TYPES: object[] = [
  { t: "run-start", runId: "20261102-000000-bad1", at: 5, command: 7 },
  { t: "run-end", runId: "20261102-000000-bad1", at: "2026-11-02T00:00:01.000Z", status: 9, held: "x" },
  { t: "rolled-back", runId: "20261102-000000-bad2" },
  { t: "imported", runId: "20261102-000000-bad3" },
  { t: "mtime-bump", runId: "20261102-000000-bad4", files: "nope" },
  { t: "mtime-restore", runId: "20261102-000000-bad4", paths: [3] },
  { t: "file-written", runId: "20261102-000000-bad5", path: 12 },
];
const TORN = "{\"t\":\"run-start\",\"runId\":\"20261103-000000-torn\",\"at\":\"2026-11-0";

test("journal.jsonl with a line that is not JSON, entries of the wrong types and a last line cut in half: runs, status, rollback and journal compact read past them; nothing is lost; the bad lines stay as they are", () => withScratch(async (dir) => {
  const w = await world(dir);
  // A real run first: quarantine moves a backup folder, so rollback has something to put back.
  const backup = join(w.claude, "projects", "C--work-old.bak-20260630-111703");
  put(join(backup, "a.jsonl"), "{\"type\":\"user\"}\n"); // 40 days old: not in use
  const q = await run(w, (io) => quarantineCommand(["--yes"], io, { home: w.home, connect: down }));
  assert.equal(q.code, 0, q.err);
  assert.ok(!existsSync(backup));
  const quarantineRun = (await new Journal(w.journalFile).readAll()).find((e) => e.t === "run-start")!.runId;
  // An old finished run whose file-time entries journal compact may fold, written as t3sm writes them.
  const old = "20260101-000000-0ld0";
  const oldEntries: JournalEntry[] = [
    { t: "run-start", runId: old, at: "2026-01-01T00:00:00.000Z", command: `apply ${old}` },
    { t: "mtime-bump", runId: old, files: [{ path: join(w.projects, "gone.jsonl"), atimeMs: 1, mtimeMs: 1, targetMtimeMs: 2 }] },
    { t: "mtime-restore", runId: old, paths: [join(w.projects, "gone.jsonl")] },
    { t: "run-end", runId: old, at: "2026-01-01T00:00:01.000Z", status: "ok" },
  ];
  const head = readFileSync(w.journalFile, "utf8");
  const bad = [GARBAGE, ...WRONG_TYPES.map((e) => JSON.stringify(e))];
  writeFileSync(w.journalFile, head + oldEntries.map((e) => JSON.stringify(e)).join("\n") + "\n" + bad.join("\n") + "\n" + TORN);
  const written = readFileSync(w.journalFile, "utf8");
  const before = parseJournal(written);
  assert.equal(before.corrupt, 1, "the line that is not JSON counts; the torn last line does not; the wrong types parse");

  const runs = await run(w, (io) => runsCommand(["--json"], io, { home: w.home }));
  assert.equal(runs.code, 0, runs.err);
  const listed = JSON.parse(runs.out) as { runId: unknown; command: unknown; status: unknown }[];
  assert.ok(listed.some((r) => r.runId === quarantineRun && r.command === "quarantine"), runs.out);
  const shown = await run(w, (io) => runsCommand([], io, { home: w.home }));
  assert.equal(shown.code, 0, shown.err);
  assert.ok(shown.out.includes(quarantineRun));
  assertShown(shown.out + shown.err, "runs");

  const st = await run(w, (io) => statusCommand([], io, statusDeps(w)));
  assert.ok(st.code === 0 || st.code === NEEDS_YOU_EXIT, st.err);
  assertShown(st.out + st.err, "status");

  const rb = await run(w, (io) => rollbackCommand(["--yes", "--run", quarantineRun], io, { home: w.home, connect: down }));
  assert.equal(rb.code, 0, rb.err + rb.out);
  assertShown(rb.out + rb.err, "rollback");
  assert.ok(existsSync(join(backup, "a.jsonl")), "the quarantined folder is back");

  const c = await run(w, (io) => journalCommand(["compact", "--yes", "--older-than", "30"], io, { home: w.home }));
  assert.equal(c.code, 0, c.err + c.out);
  assertShown(c.out + c.err, "journal compact");

  // Append-only for every line it did not fold: the bad lines are where they were, the torn one on a line of its own.
  const after = readFileSync(w.journalFile, "utf8");
  for (const l of [...bad, TORN]) assert.ok(after.split("\n").includes(l), `kept as it was: ${l}`);
  const p = parseJournal(after);
  assert.equal(p.corrupt, 2, "the line that is not JSON, and the torn line now that entries follow it");
  assert.ok(p.endsWithNewline);
  assert.ok(!p.entries.some((e) => e.runId === old && (e.t === "mtime-bump" || e.t === "mtime-restore")), "the old run's file-time entries were folded");
  assert.ok(p.entries.some((e) => e.t === "rolled-back" && e.runId !== "20261102-000000-bad2"), "the rollback is journaled");
  assert.deepEqual(pendingMtimePaths(p.entries), []);
  const backups = readdirSync(w.state).filter((n) => /^journal\..+\.bak\.jsonl$/.test(n));
  assert.equal(backups.length, 1, `compaction kept the whole journal it replaced: ${readdirSync(w.state).join(", ")}`);
}));

// ---------- t3-sessions.json and the discovery cache: documented to read as empty, and to be rewritten by a save ----------

const LISTED_AT = "2026-12-01T10:00:00.000Z";

/** A conversation T3 Code started itself, whose detail names `session`. */
function ownThread(w: World, id: string, session: string): void {
  w.f.threads.set(id, { id, projectId: "p1", instanceId: "claudeAgent", archived: false, title: "t", changedAt: LISTED_AT, updatedAt: 0 });
  w.f.details.set(id, [session]);
}

/** `t3sm plan --json` against the fake T3 Code. */
async function plan(w: World, adapters = [createClaudeAdapter()]) {
  const r = await run(w, (io) => planCommand(["--json"], io, { home: w.home, connect: async () => withHome(w.f, w.claude), adapters, existsDir: async () => true }));
  assert.equal(r.code, 0, r.err);
  assertShown(r.err, "plan");
  return JSON.parse(r.out) as Plan;
}

test("t3-sessions.json that is not JSON: sync --dry-run reads it as an empty memory and leaves it alone; plan reads every thread again and replaces it (the documented repair)", () => withScratch(async (dir) => {
  const w = await world(dir);
  ownThread(w, "own-1", uid(5));
  const file = join(w.state, SESSIONS_FILE);
  writeFileSync(file, "{\"version\": 1, \"environmentId\": \"env-te");
  const corrupt = bytes(file);

  const dry = await run(w, (io) => syncCommand(["--dry-run"], io, syncDeps(w)));
  assert.equal(dry.code, 0, dry.err);
  assertShown(dry.out + dry.err, "sync --dry-run");
  assert.ok(bytes(file).equals(corrupt), "a dry run writes nothing, the memory included");

  const p = await plan(w);
  assert.deepEqual(p.t3Sessions, { unread: 0, unreadable: 0 }, "the memory proves nothing: the thread is read");
  assert.ok(w.f.detailCalls.includes("own-1"), "own-1's detail read again");
  const saved = JSON.parse(readFileSync(file, "utf8")) as { version: number; environmentId: string; threads: Record<string, { sessions: string[] }> };
  assert.deepEqual([saved.version, saved.environmentId, saved.threads["own-1"]?.sessions], [1, "env-test", [uid(5)]], "replaced by a memory that decodes");
}));

test("t3-sessions.json with one entry of the wrong shape: that entry is dropped, the good one still spares a read; nothing is written when nothing changed", () => withScratch(async (dir) => {
  const w = await world(dir);
  ownThread(w, "own-1", uid(5));
  const file = join(w.state, SESSIONS_FILE);
  writeFileSync(file, JSON.stringify({
    version: 1, environmentId: "env-test",
    threads: {
      "own-1": { changedAt: LISTED_AT, readAt: Date.now() - DAY, sessions: [uid(5)] },
      "own-bad": { changedAt: 5, readAt: "yesterday", sessions: [uid(7)] },
    },
  }) + "\n");
  const before = bytes(file);
  const p = await plan(w);
  assert.deepEqual(p.t3Sessions, { unread: 0, unreadable: 0 });
  assert.deepEqual(w.f.detailCalls, [], "own-1 was read at this change time already: not asked again");
  assert.ok(bytes(file).equals(before), "nothing new was read: the file is left as it is");
}));

test("a discovery cache that is not JSON, or has entries of the wrong shape: plan scans the transcripts again, plans the same, and rewrites the cache", () => withScratch(async (dir) => {
  const w = await world(dir);
  const t = join(w.projects, `${uid(8)}.jsonl`);
  put(t, [
    { type: "user", cwd: ROOT, sessionId: uid(8), timestamp: "2026-10-01T00:00:00.000Z", message: { role: "user", content: "synthetic question" } },
    { type: "assistant", cwd: ROOT, sessionId: uid(8), timestamp: "2026-10-01T00:00:01.000Z", message: { role: "assistant", model: "m", content: [{ type: "text", text: "synthetic answer" }] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  // A read moves the access time (atimeMs): the one field that may differ between two scans of the same file.
  const noAtime = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (k, x: unknown) => (k === "atimeMs" ? undefined : x)));
  const clean = noAtime((await plan(w)).items.map((i) => i.session));
  const cache = join(w.state, "cache", "claude-discovery.json");
  assert.ok(existsSync(cache), "the cache file this test corrupts");
  const good = noAtime(JSON.parse(readFileSync(cache, "utf8"))) as { version: number; entries: Record<string, unknown> };

  for (const bad of ["{\"version\": 1, \"entr", JSON.stringify({ version: good.version, entries: { [t]: { size: "big", mtimeMs: 1, result: 7 } } })]) {
    writeFileSync(cache, bad);
    const scanned: string[] = [];
    const items = noAtime((await plan(w, [createClaudeAdapter({ onScan: (p) => scanned.push(p) })])).items.map((i) => i.session));
    assert.deepEqual(scanned, [t], "scanned again: nothing of the bad cache was trusted");
    assert.deepEqual(items, clean, "the same plan as with a good cache");
    assert.deepEqual(noAtime(JSON.parse(readFileSync(cache, "utf8"))), good, "rewritten whole (a cache is t3sm's to rebuild)");
  }
}));

// ---------- sync-status.json, update.json and update.pending.json: read by status ----------

const STATUS_FILES: { name: string; file: string; text: string }[] = [
  { name: "sync-status.json that is not JSON", file: "sync-status.json", text: "{\"pid\": 4242, \"startedAt\": \"2026-12" },
  { name: "sync-status.json that is JSON but not an object", file: "sync-status.json", text: "[1, 2, 3]\n" },
  {
    name: "sync-status.json whose heartbeat and cycle fields have the wrong types (a watcher that seems alive)", file: "sync-status.json",
    text: JSON.stringify({
      pid: 4242, startedAt: 5, lastCycleAt: 7, lastResult: "x", nextCycleAt: {}, protocol: "1", version: 7, stamp: 9, installRoot: 3, socket: 4,
      needsAttention: { reason: "signed-out", since: 5, detail: 6, command: 7 }, held: [{ project: 3 }, "x"], failures: "many",
      undecided: { q: "x" }, heldRehome: "x", followConflicts: "y", lastNotified: 5, look: { at: 5, pending: "x" },
      lastTransient: { at: "x", step: 1, reason: 2 }, lastCause: { step: 1 }, updateFailure: { from: 1, to: 2, outcome: "failed", at: 3 }, lastHistoryAt: 5,
    }),
  },
  {
    name: "sync-status.json whose heartbeat says stopped, with the wrong types", file: "sync-status.json",
    text: JSON.stringify({ pid: 4242, startedAt: "x", stoppedAt: 12, reason: 5, lastCycleAt: "never", lastResult: { outcome: 3, runId: 4, pending: "x" }, nextCycleAt: 5 }),
  },
  { name: "update.json that is not JSON", file: "update.json", text: "{\"source\": {\"kind\": \"npm\"" },
  { name: "update.json with the wrong types", file: "update.json", text: JSON.stringify({ source: 5, lastCheckAt: "x", available: 7, skip: "0.9.0", previous: { version: 3 } }) },
  { name: "update.pending.json that is not JSON", file: "update.pending.json", text: "{\"target\": \"0.9" },
  { name: "update.pending.json with the wrong types", file: "update.pending.json", text: JSON.stringify({ target: 9, previous: "x", startedAt: {}, interrupted: "yes" }) },
];

for (const c of STATUS_FILES) {
  test(`status with ${c.name}: reads past it (no unexpected error, nothing invented), --json too, and leaves the file as it is`, () => withScratch(async (dir) => {
    const w = await world(dir);
    const file = join(w.state, c.file);
    writeFileSync(file, c.text);
    const deps = statusDeps(w, { pidAlive: (p) => p === 4242 });
    const st = await run(w, (io) => statusCommand([], io, deps));
    assert.ok(st.code === 0 || st.code === NEEDS_YOU_EXIT, `${st.code}: ${st.err}${st.out}`);
    assert.equal(st.err, "");
    assertShown(st.out, "status");
    const js = await run(w, (io) => statusCommand(["--json"], io, deps));
    assert.equal(js.code, st.code, js.err);
    const report = JSON.parse(js.out) as { needsAttention: unknown; update: { available: unknown; failure: unknown } };
    assert.equal(report.needsAttention, null, "no reason to need you is made up from a damaged file");
    assert.equal(report.update.available, null);
    assert.equal(report.update.failure, null);
    assert.equal(readFileSync(file, "utf8"), c.text, "status is read-only");
  }));
}

// ---------- watcher.token ----------

/** A fake endpoint with one watcher behind it, which answers `stop <token>` with the token it wrote at start. */
function oneWatcher(state: string) {
  const st = { bound: false, expected: null as (() => string | null) | null, stopped: 0 };
  const net: SingletonNet = {
    listen: async (_a, ctl) => {
      if (st.bound) return "in-use";
      st.bound = true;
      st.expected = ctl ? () => ctl.token() : null;
      return { release: async () => { st.bound = false; } };
    },
    request: async (_a, line) => {
      if (!st.bound) return "no-watcher";
      const tok = st.expected?.() ?? null;
      if (tok !== null && line === `stop ${tok}\n`) { st.stopped++; st.bound = false; return "ok"; }
      return "closed"; // a refused token: the socket is destroyed without a reply
    },
    probe: async () => (st.bound ? "alive" : "absent"),
    remove: async () => {},
  };
  const clock = { now: (() => { let t = 0; return () => (t += 50); })(), setTimer: (fn: () => void) => { queueMicrotask(fn); return 1; }, clearTimer() {} };
  return { st, net, clock, token: () => readFileSync(watcherTokenPath(state), "utf8") };
}

test("watcher.token: a watcher starting over a damaged token replaces it; a stop that sends a damaged token is refused and never kills a process it cannot verify", () => withScratch(async (dir) => {
  const w = await world(dir);
  const tokenFile = watcherTokenPath(w.state);
  writeFileSync(tokenFile, "\u0000garbage not a token\n");
  const x = oneWatcher(w.state);
  const held = await acquireWatcherSingleton(w.state, "win32", x.net, () => {});
  assert.ok(held, "the watcher starts");
  assert.match(x.token(), /^[0-9a-f]{32}$/, "the damaged token was replaced by the watcher's own (it is t3sm's to write)");

  writeFileSync(tokenFile, "not-the-token"); // damaged while the watcher runs
  const killed: number[] = [];
  const r = await stopWatcher({
    stateDir: w.state, platform: "win32", net: x.net, clock: x.clock, waitMs: 1000, exitWaitMs: 0,
    readHeartbeat: async () => ({ pid: 4242, startedAt: new Date().toISOString(), lastCycleAt: null, lastResult: null, nextCycleAt: null, protocol: 1 }),
    pidAlive: () => true, processInfo: async () => null, kill: (p) => { killed.push(p); }, writeHeartbeat: async () => {},
  });
  assert.deepEqual(r, { how: "none", pid: null, running: true }, "refused, and said to be still running");
  assert.deepEqual(killed, [], "no process it could not verify is killed (invariant 15)");
  assert.equal(x.st.stopped, 0);
  await held.release();
  assert.ok(!existsSync(tokenFile), "the token goes with the watcher");
}));
