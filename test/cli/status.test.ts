import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { commands, main, type Io } from "../../src/cli/main.ts";
import { statusCommand } from "../../src/cli/commands/status.ts";
import { Journal } from "../../src/core/journal.ts";
import { readSyncStatus } from "../../src/ops/syncStatus.ts";
import { makeFmt } from "../../src/ui/locale.ts";
import { MB, type SizeEntry, type SizeFs } from "../../src/core/stateSize.ts";
import { refusedCopiesCheck } from "../../src/ops/doctorChecks.ts";

const temps: string[] = [];
/** The screen's text on one line: wrapped lines joined, so a sentence can be matched whatever the width. */
const flat = (s: string): string => s.replace(/\s+/g, " ");
after(() => { for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const NOW = Date.parse("2026-11-14T12:00:00Z");
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

function setup(o: { tty?: boolean; env?: NodeJS.ProcessEnv; noState?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "t3sm-status-"));
  temps.push(home);
  const state = join(home, "state");
  if (!o.noState) mkdirSync(state, { recursive: true });
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), isTTY: o.tty ?? false, prompt: async () => "", env: { T3SM_HOME: state, LANG: "en_US.UTF-8", ...o.env } };
  const run = (args: string[] = [], deps: Parameters<typeof statusCommand>[2] = {}) =>
    statusCommand(args, io, { home, now: () => NOW, pidAlive: () => true, packageVersion: "0.3.0", installStamp: () => ({ ...INSTALL, changedAtMs: 0 }), ...deps });
  const status = (obj: object): void => writeFileSync(join(state, "sync-status.json"), JSON.stringify(obj));
  return { home, state, io, run, status, out: () => out.join(""), err: () => err.join("") };
}

/** What the install holds, and a fresh 0.3 watcher heartbeat running exactly that. */
const INSTALL = { version: "0.3.0", stamp: "2026-11-01T10:00:00.000Z" };
const LIVE = {
  pid: 7, startedAt: ago(HOUR), lastCycleAt: ago(3 * MIN), nextCycleAt: new Date(NOW + 7 * MIN).toISOString(),
  lastResult: { outcome: "noop", runId: null }, protocol: 1, version: INSTALL.version, stamp: INSTALL.stamp, installRoot: "C:/work/t3sm",
};

function writePlan(state: string, runId: string, o: { createdAt: string; items?: unknown[]; decisionsPending?: { key: string; sessions: number; folders: number }[]; t3Sessions?: unknown; refusedCopies?: unknown }): void {
  const dir = join(state, "runs", runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plan.json"), JSON.stringify({
    version: 1, runId, createdAt: o.createdAt, t3Version: "1", instancesToCreate: [], projectsToCreate: [], projectDefaults: [], mirrorCopies: [], projectAccounts: [], warnings: [],
    items: o.items ?? [], ...(o.decisionsPending ? { decisionsPending: o.decisionsPending } : {}), ...(o.t3Sessions !== undefined ? { t3Sessions: o.t3Sessions } : {}),
    ...(o.refusedCopies !== undefined ? { refusedCopies: o.refusedCopies } : {}),
  }));
}

const skipItem = (nativeId: string, folder: string, reason: string) => ({ session: { harness: "claude", nativeId, cwd: `C:/work/${folder}` }, action: { kind: "skip", reason }, notes: [] });

const attention = (since: string) => ({ reason: "undecided", detail: "3 sessions in 2 categories wait for your decision", command: "t3sm start", since });

function snapshot(dir: string): string[] {
  const all: string[] = [];
  const walk = (d: string): void => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); all.push(p); if (e.isDirectory()) walk(p); } };
  walk(dir);
  return all.sort();
}

test("no state folder: says t3sm has not run yet and exits 0, creating nothing", async () => {
  const s = setup({ noState: true });
  assert.equal(await s.run(), 0);
  assert.equal(s.out(), "t3sm has not run yet. Run t3sm start.\n");
  assert.equal(existsSync(s.state), false);
  const j = setup({ noState: true });
  assert.equal(await j.run(["--json"]), 0);
  assert.deepEqual(JSON.parse(j.out()), { version: 2, ran: false });
});

test("needs you comes first: the count, each item in words with its command", async () => {
  const s = setup();
  s.status({ needsAttention: attention(ago(2 * HOUR)), undecided: { automated: 2, "t3-refused": 1 }, heldRehome: 0, failures: 0 });
  assert.equal(await s.run(), 10);
  const o = s.out();
  assert.match(o, /^! Needs you \(1\)/);
  assert.match(flat(o), /3 conversations wait for your decision \(automated sessions 2, folders T3 Code refuses 1\)/, "the screen names the questions in words");
  assert.match(o, /^  [›>] t3sm start$/m);
  assert.doesNotMatch(o, /All good/);
});

test("nothing needs attention: All good", async () => {
  const s = setup();
  s.status({ needsAttention: null, undecided: {}, heldRehome: 0, failures: 0 });
  assert.equal(await s.run(), 0);
  assert.match(s.out(), /^[✓v] All good [·-] t3sm does not need anything from you\n/);
  assert.doesNotMatch(s.out(), /Needs you/);
});

test("held projects with conversation title and since when; held rehome copies; strings are sanitized", async () => {
  const s = setup();
  s.status({
    ...LIVE,
    held: [{ project: "demo", root: "C:/work/demo", file: "C:/x/a.jsonl", title: "Fix\u001b[31m the build\u0007", modifiedAt: ago(4 * MIN), since: ago(25 * MIN) }],
    needsAttention: null, undecided: {}, heldRehome: 2, failures: 0,
  });
  assert.equal(await s.run(), 10, "the copies waiting for a folder need t3sm start");
  const o = s.out();
  assert.match(o, /demo is waiting: 'Fix\[31m the build' is in use \(first held 25 min ago\)/);
  assert.match(o, /2 copied conversations wait for their destination folder in T3 Code/);
  assert.doesNotMatch(o, /[\u001b\u0007]/);
  assert.doesNotMatch(o, /a\.jsonl/);
});

test("last sync and next sync come from the watcher heartbeat; a dead watcher shows no next sync", async () => {
  const live = setup();
  live.status({ pid: 7, startedAt: ago(HOUR), lastCycleAt: ago(3 * MIN), nextCycleAt: new Date(NOW + 7 * MIN).toISOString(), lastResult: { outcome: "ok", runId: "r1", imported: 4 } });
  await live.run();
  assert.match(live.out(), /Last sync +3 min ago, ok \(run r1\)/);
  assert.match(live.out(), /Next sync +in 7 min \(watcher\)/);
  const dead = setup();
  dead.status({ pid: 7, startedAt: ago(HOUR), lastCycleAt: ago(3 * MIN), nextCycleAt: new Date(NOW + 7 * MIN).toISOString(), lastResult: { outcome: "ok", runId: "r1" } });
  await dead.run([], { pidAlive: () => false });
  assert.doesNotMatch(dead.out(), /Next sync/);
  assert.match(dead.out(), /watcher is not running/i);
});

test("a stopped watcher's old lastResult.held is not shown; only the per-cycle held field is", async () => {
  const s = setup();
  s.status({
    pid: 7, startedAt: ago(5 * HOUR), stoppedAt: ago(HOUR), lastCycleAt: ago(2 * HOUR), nextCycleAt: null,
    lastResult: { outcome: "ok", runId: "r1", held: [{ project: "old", root: "C:/x", file: "C:/x/a.jsonl", title: "Old", modifiedAt: ago(3 * HOUR) }] },
    held: [], needsAttention: null, undecided: {}, heldRehome: 0, failures: 0,
  });
  await s.run();
  assert.doesNotMatch(s.out(), /Waiting|Old/);
  const j = setup();
  j.status({ pid: 7, startedAt: ago(HOUR), lastCycleAt: ago(MIN), lastResult: { outcome: "ok", held: [{ project: "old", title: "Old", modifiedAt: ago(HOUR) }] } });
  await j.run(["--json"]);
  assert.deepEqual(JSON.parse(j.out()).waiting, []);
});

test("recordSyncStatus replaces held every cycle and an empty list clears it", async () => {
  const { recordSyncStatus, readSyncStatus } = await import("../../src/ops/syncStatus.ts");
  const s = setup();
  const h = [{ project: "demo", title: "Fix", modifiedAt: ago(MIN) }];
  const seen = h.map((x) => ({ ...x, since: ago(0) }));
  assert.deepEqual((await recordSyncStatus(s.state, { cycle: "ok", held: h }, new Date(NOW))).held, seen);
  assert.deepEqual((await recordSyncStatus(s.state, { cycle: "unchanged" }, new Date(NOW))).held, seen, "an aborted cycle keeps what the file says");
  assert.deepEqual((await recordSyncStatus(s.state, { cycle: "ok", held: [] }, new Date(NOW))).held, []);
  assert.deepEqual((await readSyncStatus(s.state)).held, []);
});

test("last sync falls back to the last line of logs/sync.log", async () => {
  const s = setup();
  mkdirSync(join(s.state, "logs"));
  writeFileSync(join(s.state, "logs", "sync.log"), `${ago(3 * HOUR)} noop\n${ago(25 * MIN)} ok run=20261114-a imported=2 failed=0\n`);
  await s.run();
  assert.match(s.out(), /Last sync +25 min ago, ok \(run 20261114-a\)/);
});

test("pending imports: from an over-limit result, else from the latest plan", async () => {
  const a = setup();
  a.status({ lastCycleAt: ago(MIN), pid: 1, startedAt: ago(HOUR), lastResult: { outcome: "over-limit", pending: 250, limit: 200 } });
  await a.run();
  assert.match(a.out(), /Pending imports +250 sessions/);
  const b = setup();
  const runDir = join(b.state, "runs", "20261113-000000");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "plan.json"), JSON.stringify({
    version: 1, runId: "20261113-000000", createdAt: ago(20 * HOUR), t3Version: "1", instancesToCreate: [], projectsToCreate: [], projectDefaults: [], mirrorCopies: [], projectAccounts: [], warnings: [],
    items: [{ action: { kind: "import" } }, { action: { kind: "convert-import" } }, { action: { kind: "skip" } }],
  }));
  await b.run();
  assert.match(b.out(), /Pending imports +2 sessions \(plan from 20 hours ago\)/);
});

test("last organize run from the journal, with counts", async () => {
  const s = setup();
  const j = new Journal(join(s.state, "journal.jsonl"));
  await j.append({ t: "run-start", runId: "org-1", at: ago(3 * 24 * HOUR), command: "organize" });
  await j.append({ t: "organize-change", runId: "org-1", kind: "thread-archive", target: "t1", previous: null, next: null } as never);
  await j.append({ t: "organize-change", runId: "org-1", kind: "thread-archive", target: "t2", previous: null, next: null } as never);
  await j.append({ t: "run-end", runId: "org-1", status: "ok" } as never);
  await j.append({ t: "run-start", runId: "imp-1", at: ago(HOUR), command: "sync" });
  await s.run();
  assert.match(s.out(), /Last organize +run org-1, 3 days ago: 2 changes/);
});

test("T3 Code: not running only when the runtime file says so; no network", async () => {
  const s = setup();
  await s.run([], { readRuntime: async () => null });
  assert.match(s.out(), /T3 Code +not running/);
  const r = setup();
  await r.run([], { readRuntime: async () => ({ origin: "http://127.0.0.1:1", port: 1, serverVersion: "9.9.9", pid: 5 }) });
  assert.match(r.out(), /T3 Code +running \(9\.9\.9\)/);
  const d = setup();
  await d.run([], { readRuntime: async () => ({ origin: "http://127.0.0.1:1", port: 1, serverVersion: "9.9.9", pid: 5 }), pidAlive: (p) => p !== 5 });
  assert.match(d.out(), /T3 Code +not running/);
});

test("--json: stable keys, no ANSI, the same data", async () => {
  const s = setup({ tty: true });
  s.status({
    pid: 7, startedAt: ago(HOUR), lastCycleAt: ago(3 * MIN), nextCycleAt: new Date(NOW + 7 * MIN).toISOString(),
    lastResult: { outcome: "ok", runId: "r1" },
    held: [{ project: "demo", root: "C:/work/demo", file: "C:/x/a.jsonl", title: "Fix", modifiedAt: ago(4 * MIN) }],
    needsAttention: attention(ago(2 * HOUR)), undecided: { automated: 2 }, heldRehome: 1, failures: 0,
  });
  assert.equal(await s.run(["--json"], { readRuntime: async () => null }), 10);
  assert.doesNotMatch(s.out(), /\u001b/);
  const j = JSON.parse(s.out());
  assert.deepEqual(Object.keys(j), ["version", "ran", "level", "items", "needsAttention", "waiting", "heldRehome", "decisionsPending", "pendingImports", "lastSync", "nextSync", "watcher", "update", "runInProgress", "lastOrganize", "transient", "plugin", "t3Code", "disk", "refusedCopies"]);
  assert.equal(j.refusedCopies, null, "nothing looked: no record");
  assert.equal(j.version, 2);
  assert.equal(j.ran, true);
  assert.deepEqual(j.needsAttention, { reason: "undecided", detail: "3 sessions in 2 categories wait for your decision", command: "t3sm start", since: ago(2 * HOUR) });
  assert.deepEqual(j.waiting, [{ project: "demo", title: "Fix", modifiedAt: ago(4 * MIN), since: ago(4 * MIN) }]);
  assert.deepEqual(j.decisionsPending, { automated: 2 });
  assert.equal(j.heldRehome, 1);
  assert.deepEqual(j.lastSync, { at: ago(3 * MIN), outcome: "ok", runId: "r1" });
  assert.deepEqual(j.nextSync, { at: new Date(NOW + 7 * MIN).toISOString(), source: "watcher" });
  assert.deepEqual(j.watcher, { running: true, pid: 7, version: null, stale: true });
  assert.equal(j.lastOrganize, null);
  assert.deepEqual(j.plugin, [{ account: "default", state: "missing", version: null }]);
  assert.deepEqual(j.t3Code, { running: false, version: null });
});

test("colour only on a TTY without NO_COLOR", async () => {
  const body = { needsAttention: attention(ago(HOUR)), undecided: { automated: 1 } };
  const tty = setup({ tty: true });
  tty.status(body);
  await tty.run();
  assert.match(tty.out(), /\u001b\[/);
  const nc = setup({ tty: true, env: { NO_COLOR: "1" } });
  nc.status(body);
  await nc.run();
  assert.doesNotMatch(nc.out(), /\u001b/);
  const pipe = setup();
  pipe.status(body);
  await pipe.run();
  assert.doesNotMatch(pipe.out(), /\u001b/);
});

test("strictly read-only: the state folder is unchanged after a run", async () => {
  const s = setup();
  s.status({ needsAttention: attention(ago(HOUR)), undecided: { automated: 1 }, pid: 1, startedAt: ago(HOUR), lastCycleAt: ago(MIN) });
  await new Journal(join(s.state, "journal.jsonl")).append({ t: "run-start", runId: "x", at: ago(HOUR), command: "sync" });
  const before = snapshot(s.state);
  await s.run();
  await s.run(["--json"]);
  assert.deepEqual(snapshot(s.state), before);
  assert.equal(existsSync(join(s.state, "lock")), false);
});

test("unknown option or argument is a usage error (2); --help documents the JSON keys", async () => {
  const s = setup();
  assert.equal(await s.run(["--nope"]), 2);
  assert.match(s.err(), /Unknown option: --nope/);
  const out: string[] = [];
  const io: Io = { stdout: (x) => void out.push(x), stderr: () => {}, isTTY: false, prompt: async () => "", env: {} };
  assert.equal(await main(["status", "--help"], io), 0);
  const h = out.join("");
  for (const k of ["level", "items", "update", "runInProgress", "needsAttention", "waiting", "heldRehome", "decisionsPending", "pendingImports", "lastSync", "nextSync", "watcher", "lastOrganize", "transient", "t3Code", "disk", "cacheEvictedAt"]) assert.match(h, new RegExp(k));
  out.length = 0;
  assert.equal(await main([], io), 0);
  assert.match(out.join(""), /t3sm status/);
});

test("a corrupt sync-status.json does not fail status", async () => {
  const s = setup();
  writeFileSync(join(s.state, "sync-status.json"), "{not json");
  assert.equal(await s.run(), 0);
  assert.match(s.out(), /All good/);
});

test("t3sm plugin line: one entry per configured account (installed, outdated, missing), read-only", async () => {
  const s = setup();
  const seen: string[] = [];
  const states: Record<string, { state: "installed" | "outdated"; version: string } | { state: "missing" }> = {
    "C:/h/.claude": { state: "installed", version: "0.3.0" }, "C:/h/.claude-org": { state: "outdated", version: "0.2.1" }, "C:/h/.claude-x": { state: "missing" },
  };
  await s.run([], {
    accounts: async () => [{ id: "personal", home: "C:/h/.claude" }, { id: "org", home: "C:/h/.claude-org" }, { id: "x", home: "C:/h/.claude-x" }],
    packageVersion: "0.3.0", pluginState: async (h) => { seen.push(h); return states[h]!; },
  });
  assert.deepEqual(seen, ["C:/h/.claude", "C:/h/.claude-org", "C:/h/.claude-x"]);
  assert.match(flat(s.out()), /t3sm plugin personal: installed \(0\.3\.0\); org: outdated: 0\.2\.1 installed, this t3sm is 0\.3\.0.*; x: not installed/);
  const j = setup();
  await j.run(["--json"], { accounts: async () => [{ id: "personal", home: "C:/h/.claude" }, { id: "x", home: "C:/h/.claude-x" }], packageVersion: "0.3.0", pluginState: async (h) => states[h]! });
  assert.deepEqual(JSON.parse(j.out()).plugin, [{ account: "personal", state: "installed", version: "0.3.0" }, { account: "x", state: "missing", version: null }]);
});

test("t3sm plugin line: an account named after its email shows it masked, on screen and in --json", async () => {
  const accounts = async () => [{ id: "personal", home: "C:/h/.claude", name: "demouser@example.com" }];
  const s = setup();
  await s.run([], { accounts, packageVersion: "0.3.0", pluginState: async () => ({ state: "installed", version: "0.3.0" }) });
  assert.match(flat(s.out()), /d\*\*\*@example\.com: installed/);
  const j = setup();
  await j.run(["--json"], { accounts, packageVersion: "0.3.0", pluginState: async () => ({ state: "installed", version: "0.3.0" }) });
  assert.doesNotMatch(s.out() + j.out(), /demouser/);
});

test("t3sm plugin line: reads installed_plugins.json of each account's home by default; a failing accounts reader is not fatal", async () => {
  const s = setup();
  const acct = join(s.home, ".claude-demo");
  mkdirSync(join(acct, "plugins"), { recursive: true });
  writeFileSync(join(acct, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "t3sm@t3code-session-manager": [{ version: "9.9.9" }] } }));
  await s.run([], { accounts: async () => [{ id: "demo", home: acct }], packageVersion: "0.3.0" });
  assert.match(s.out(), /t3sm plugin +demo: installed \(9\.9\.9\)/);
  const b = setup();
  assert.equal(await b.run([], { accounts: async () => { throw new Error("config"); } }), 0);
  assert.doesNotMatch(b.out(), /t3sm plugin/);
});

// ---------- Task 15: truthful status ----------

type Item = { level: string; key: string; text: string; command: string | null };
async function report(s: ReturnType<typeof setup>, deps: Parameters<typeof statusCommand>[2] = {}): Promise<{ code: number; j: { level: string; items: Item[]; [k: string]: unknown } }> {
  const before = s.out().length;
  const code = await s.run(["--json"], deps);
  return { code, j: JSON.parse(s.out().slice(before)) };
}

test("F3 replay: old watcher running old code shows needs-you, not all good", async () => {
  // A 0.2.1 watcher: its heartbeat has no version, its pid is alive, nothing else is wrong.
  const s = setup();
  s.status({ pid: 77, startedAt: ago(5 * HOUR), lastCycleAt: ago(3 * MIN), nextCycleAt: new Date(NOW + 7 * MIN).toISOString(), lastResult: { outcome: "noop" }, needsAttention: null, undecided: {}, heldRehome: 0, failures: 0 });
  assert.equal(await s.run(), 10);
  assert.match(s.out(), /^! Needs you \(1\)/);
  assert.doesNotMatch(s.out(), /All good/);
  assert.match(s.out(), /older t3sm/);
  assert.match(s.out(), /^  [›>] t3sm schedule restart$/m);
  const { j } = await report(setup(), {});
  assert.equal(j.level, "ok", "control: no heartbeat at all is not a stale watcher");
  // A 0.3.0 watcher while 0.3.1 was installed well before its last cycle: stale version.
  const v = setup();
  v.status(LIVE);
  const r = await report(v, { installStamp: () => ({ version: "0.3.1", stamp: "2026-11-14T10:00:00.000Z", changedAtMs: NOW - 2 * HOUR }) });
  assert.equal(r.code, 10);
  assert.equal(r.j.level, "needs-you");
  const it = r.j.items.find((i) => i.key === "watcher-stale-version")!;
  assert.equal(it.level, "needs-you");
  assert.match(it.text, /0\.3\.0.*0\.3\.1 is installed/);
  assert.equal(it.command, "t3sm schedule restart");
  assert.deepEqual(r.j["watcher"], { running: true, pid: 7, version: "0.3.0", stale: true });
  // Installed a moment before its last cycle ended: it switches after the next one (info only).
  const w = setup();
  w.status(LIVE);
  const p = await report(w, { installStamp: () => ({ version: "0.3.1", stamp: "x", changedAtMs: Date.parse(LIVE.lastCycleAt) - 5_000 }) });
  assert.equal(p.j.level, "ok");
  assert.equal(p.j.items.find((i) => i.key === "watcher-switching")?.level, "info");
});

test("status and doctor classify the watcher with the same function", async () => {
  const { watcherHealth } = await import("../../src/ops/watcherHealth.ts");
  const o = { now: NOW, pidAlive: () => true, install: () => ({ ...INSTALL, changedAtMs: 0 }), everyMinutes: 15 };
  assert.equal(watcherHealth(null, o).state, "none");
  assert.equal(watcherHealth({ ...LIVE } as never, o).state, "running");
  assert.equal(watcherHealth({ ...LIVE, version: undefined } as never, o).state, "no-version");
  assert.equal(watcherHealth({ ...LIVE } as never, { ...o, pidAlive: () => false }).state, "gone");
  assert.equal(watcherHealth({ ...LIVE, stoppedAt: ago(30 * MIN), reason: "restart" } as never, o).state, "restart-lost");
  assert.equal(watcherHealth({ ...LIVE, stoppedAt: ago(2 * MIN), reason: "restart" } as never, o).state, "stopped");
});

test("watcher gone, restart without successor, late cycles, failing streak: needs you with the command", async () => {
  const gone = setup();
  gone.status(LIVE);
  const g = await report(gone, { pidAlive: (p) => p !== 7 });
  assert.equal(g.j.level, "needs-you");
  assert.equal(g.j.items[0]!.key, "watcher-not-running");
  assert.equal(g.j.items[0]!.command, "t3sm schedule restart");
  const lost = setup();
  lost.status({ ...LIVE, stoppedAt: ago(40 * MIN), reason: "restart" });
  assert.equal((await report(lost)).j.items[0]!.key, "watcher-not-running");
  // Late: nextCycleAt long past while T3 Code runs. With T3 Code closed it waits for T3 Code (not late).
  const late = setup();
  late.status({ ...LIVE, lastCycleAt: ago(3 * HOUR), nextCycleAt: ago(2 * HOUR) });
  const rt = async () => ({ origin: "http://127.0.0.1:1", port: 1, serverVersion: "9.9.9", pid: 5 });
  assert.equal((await report(late, { readRuntime: rt })).j.items[0]!.key, "watcher-late");
  const closed = setup();
  closed.status({ ...LIVE, lastCycleAt: ago(3 * HOUR), nextCycleAt: ago(2 * HOUR) });
  assert.equal((await report(closed, { readRuntime: async () => null })).j.level, "ok");
  const failing = setup();
  failing.status({ ...LIVE, failures: 4, needsAttention: { reason: "repeated-failures", detail: "The last 4 sync cycles failed", command: "t3sm doctor", since: ago(HOUR) } });
  const f = await report(failing);
  const fi = f.j.items.find((i) => i.key === "sync-failing")!;
  assert.equal(fi.level, "needs-you");
  assert.match(fi.text, /last 4 sync cycles failed/);
  assert.equal(fi.command, "t3sm doctor");
  assert.equal(f.j.items.filter((i) => /fail/.test(i.key)).length, 1, "the attention reason is not listed twice");
  // The streak was reset (failures 0) but sync still records the reason: no invented count.
  const reset = setup();
  reset.status({ ...LIVE, failures: 0, needsAttention: { reason: "repeated-failures", detail: "The last 3 sync cycles failed", command: "t3sm doctor", since: ago(HOUR) } });
  const rs = (await report(reset)).j.items.find((i) => i.key === "sync-failing")!;
  assert.equal(rs.text, "The background sync keeps failing repeatedly");
  // A cleanly stopped watcher is worth knowing, not a need.
  const stopped = setup();
  stopped.status({ ...LIVE, stoppedAt: ago(HOUR) });
  const st = await report(stopped);
  assert.equal(st.j.level, "ok");
  assert.equal(st.j.items.find((i) => i.key === "watcher-stopped")?.level, "info");
});

test("a watcher stopped to restart into a new t3sm says so; an update that could not start it again needs you at once, with the fix", async () => {
  const { newRunId } = await import("../../src/core/journal.ts");
  // Within the restart window, with no failed restart recorded: it is restarting, not "runs on its schedule".
  const r = setup();
  r.status({ ...LIVE, stoppedAt: ago(2 * MIN), reason: "restart" });
  const ri = (await report(r)).j.items.find((i) => i.key === "watcher-restarting")!;
  assert.equal(ri.level, "info");
  assert.match(ri.text, /restart into a newer t3sm/);
  assert.doesNotMatch(ri.text, /on its schedule/);
  // The update after that stop could not start the watcher again (Windows refused to replace the task).
  const f = setup();
  f.status({ ...LIVE, stoppedAt: ago(3 * MIN), reason: "restart" });
  await new Journal(join(f.state, "journal.jsonl")).append({
    t: "update", runId: newRunId(new Date(NOW - 3 * MIN)), from: "0.6.0", to: "0.7.1", source: { kind: "github", repo: "demo-owner/demo-app" }, outcome: "installed",
    error: "the watcher could not be started again (schtasks.exe /Create failed: ERROR: Access is denied.); 0.7.1 is installed and starts with the next watcher",
  } as never);
  const fr = await report(f);
  assert.equal(fr.j.level, "needs-you");
  const fi = fr.j.items.find((i) => i.key === "watcher-not-restarted")!;
  assert.equal(fi.level, "needs-you");
  assert.match(fi.text, /could not be started again/);
  assert.equal(fi.command, "t3sm schedule install --watch --yes");
  assert.match(JSON.stringify(fi), /Administrator/, "says the task must be removed from a shell opened as Administrator first");
  assert.equal(fr.j.items.some((i) => i.key === "watcher-restarting"), false);
  // Another restart failure (not the scheduler refusing): restart it.
  const o = setup();
  o.status({ ...LIVE, stoppedAt: ago(3 * MIN), reason: "restart" });
  await new Journal(join(o.state, "journal.jsonl")).append({
    t: "update", runId: newRunId(new Date(NOW - 3 * MIN)), from: "0.6.0", to: "0.7.1", source: { kind: "github", repo: "demo-owner/demo-app" }, outcome: "installed",
    error: "the running watcher (pid 7) did not stop; 0.7.1 is installed and starts with the next watcher",
  } as never);
  assert.equal((await report(o)).j.items.find((i) => i.key === "watcher-not-restarted")?.command, "t3sm schedule restart");
  // An older update's problem does not count against a later clean stop.
  const old = setup();
  old.status({ ...LIVE, stoppedAt: ago(2 * MIN), reason: "restart" });
  await new Journal(join(old.state, "journal.jsonl")).append({
    t: "update", runId: newRunId(new Date(NOW - 3 * HOUR)), from: "0.5.0", to: "0.6.0", source: { kind: "github", repo: "demo-owner/demo-app" }, outcome: "installed",
    error: "the watcher could not be started again (boom); 0.6.0 is installed and starts with the next watcher",
  } as never);
  assert.equal((await report(old)).j.items.some((i) => i.key === "watcher-restarting"), true);
});

test("41 undecided gives needs-you with t3sm start", async () => {
  // The newest plan holds the questions; no cycle recorded them (an old watcher never did).
  const s = setup();
  s.status({ ...LIVE, undecided: {}, lastCycleAt: ago(3 * HOUR) });
  writePlan(s.state, "20261114-110000-aaaa", { createdAt: ago(HOUR), decisionsPending: [{ key: "automated", sessions: 30, folders: 3 }, { key: "t3-refused", sessions: 11, folders: 2 }] });
  const { code, j } = await report(s);
  assert.equal(code, 10);
  assert.equal(j.level, "needs-you");
  const u = j.items.find((i) => i.key === "undecided")!;
  assert.equal(u.level, "needs-you");
  assert.match(u.text, /^41 conversations wait for your decision \(automated 30, t3-refused 11\)/);
  assert.equal(u.command, "t3sm start");
  assert.deepEqual(j["decisionsPending"], { automated: 30, "t3-refused": 11 });
  // A cycle newer than the plan wins: it found the questions answered.
  const n = setup();
  n.status({ ...LIVE, undecided: {}, lastCycleAt: ago(10 * MIN) });
  writePlan(n.state, "20261114-110000-aaaa", { createdAt: ago(HOUR), decisionsPending: [{ key: "automated", sessions: 41, folders: 3 }] });
  assert.equal((await report(n)).j.level, "ok");
});

test("run in progress gives working", async () => {
  const s = setup();
  s.status(LIVE);
  writeFileSync(join(s.state, "lock"), JSON.stringify({ pid: 4321, startedAt: ago(2 * MIN), hostname: "demo-host" }));
  const { code, j } = await report(s);
  assert.equal(code, 0, "working is not a need");
  assert.equal(j.level, "working");
  assert.deepEqual(j["runInProgress"], { pid: 4321, startedAt: ago(2 * MIN) });
  const before = s.out().length;
  assert.equal(await s.run(), 0);
  assert.match(s.out().slice(before), /^[●*] Working [·-] a t3sm run is in progress \(pid 4321, started 2 min ago\)/);
  // A lock left by a dead process is not a run in progress.
  const dead = setup();
  writeFileSync(join(dead.state, "lock"), JSON.stringify({ pid: 4321, startedAt: ago(2 * MIN), hostname: "demo-host" }));
  assert.equal((await report(dead, { pidAlive: (p) => p !== 4321 })).j.level, "ok");
  // Something that needs you wins over working.
  const both = setup();
  both.status({ ...LIVE, undecided: { automated: 2 } });
  writeFileSync(join(both.state, "lock"), JSON.stringify({ pid: 4321, startedAt: ago(2 * MIN), hostname: "demo-host" }));
  assert.equal((await report(both)).j.level, "needs-you");
});

test("exit 10 when needs-you", async () => {
  const s = setup();
  s.status({ ...LIVE, heldRehome: 1 });
  assert.equal(await s.run(), 10);
  assert.equal(await s.run(["--json"]), 10);
  const ok = setup();
  ok.status(LIVE);
  assert.equal(await ok.run(), 0);
  assert.match(ok.out(), /^[✓v] All good/);
});

test("json v2 shape", async () => {
  const s = setup();
  s.status({ ...LIVE, undecided: { automated: 2 } });
  const { j } = await report(s);
  assert.equal(j["version"], 2);
  assert.equal(j["ran"], true);
  assert.ok(["ok", "needs-you", "working"].includes(j.level));
  for (const i of j.items) {
    assert.deepEqual(Object.keys(i), ["level", "key", "text", "command"]);
    assert.ok(i.level === "needs-you" || i.level === "info");
    assert.ok(i.command === null || typeof i.command === "string");
  }
  assert.deepEqual(j["watcher"], { running: true, pid: 7, version: "0.3.0", stale: false });
  assert.deepEqual(j["update"], { installed: "0.3.0", available: null, failure: null, lastInstalled: null });
  assert.equal(j["runInProgress"], null);
  // Items are ordered: every needs-you item before every info item.
  const levels = j.items.map((i) => i.level);
  assert.deepEqual(levels, [...levels].sort((a, b) => (a === b ? 0 : a === "needs-you" ? -1 : 1)));
});

test("info items never raise the level", async () => {
  const s = setup();
  s.status({ ...LIVE, held: [{ project: "demo", title: "Fix", modifiedAt: ago(4 * MIN), since: ago(30 * MIN) }] });
  const j = new Journal(join(s.state, "journal.jsonl"));
  await j.append({ t: "update", runId: "20261113-120000-abcd", from: "0.2.9", to: "0.3.0", source: { kind: "github", repo: "demo-owner/demo-app" }, outcome: "installed" } as never);
  writePlan(s.state, "20261114-110000-aaaa", { createdAt: ago(10 * MIN), items: [skipItem("s-1", "old-app", "orphaned-in-t3"), skipItem("s-2", "lost-app", "t3-native-unknown")] });
  const r = await report(s);
  assert.equal(r.code, 0);
  assert.equal(r.j.level, "ok");
  assert.ok(r.j.items.length >= 4);
  assert.ok(r.j.items.every((i) => i.level === "info"));
  const upd = r.j.items.find((i) => i.key === "update-installed")!;
  assert.equal(upd.text, "Updated to 0.3.0 yesterday - what's new: t3sm changelog");
  assert.equal(upd.command, "t3sm changelog");
  assert.match(r.j.items.find((i) => i.key === "held:demo")!.text, /demo is waiting: 'Fix' is in use \(first held 30 min ago\)/);
  assert.match(r.j.items.find((i) => i.key === "orphaned-in-t3")!.text, /1 conversation .*deleted.*old-app \(claude s-1\)/);
  assert.match(r.j.items.find((i) => i.key === "t3-native-unknown")!.text, /the conversation is still in Claude Code: lost-app \(claude s-2\)$/);
  assert.deepEqual(r.j["update"], { installed: "0.3.0", available: null, failure: null, lastInstalled: { from: "0.2.9", to: "0.3.0", at: "2026-11-13T12:00:00.000Z" } });
  await s.run();
  assert.match(s.out(), /All good/);
  // An install older than 7 days is not mentioned.
  const old = setup();
  old.status(LIVE);
  await new Journal(join(old.state, "journal.jsonl")).append({ t: "update", runId: "20261101-120000-abcd", from: "0.2.9", to: "0.3.0", source: { kind: "github", repo: "demo-owner/demo-app" }, outcome: "installed" } as never);
  assert.equal((await report(old)).j.items.some((i) => i.key === "update-installed"), false);
});

test("a project folder named after an email is shown masked in every item that names sessions", async () => {
  const s = setup();
  s.status(LIVE);
  writePlan(s.state, "20261114-110000-aaaa", { createdAt: ago(10 * MIN), items: [
    skipItem("s-1", "a.person@example.com", "orphaned-in-t3"), skipItem("s-2", "a.person@example.com", "t3-native-unknown"),
    skipItem("s-3", "a.person@example.com", "removed-in-t3"), skipItem("s-4", "a.person@example.com", "deleted-in-t3"),
  ] });
  const r = await report(s);
  for (const key of ["orphaned-in-t3", "t3-native-unknown", "removed-in-t3", "deleted-in-t3"]) {
    const text = r.j.items.find((i) => i.key === key)!.text;
    assert.match(text, /a\*\*\*@example\.com \(claude s-\d\)/, key);
    assert.doesNotMatch(text, /a\.person@/, key);
  }
  assert.doesNotMatch(JSON.stringify(r.j), /a\.person@/, "--json names no address either");
});

test("an update that failed or was interrupted needs you; a rolled-back one (t3sm recovered) and a major available are only worth knowing", async () => {
  const f = setup();
  f.status({ ...LIVE, updateFailure: { from: "0.3.0", to: "0.3.1", outcome: "failed", at: ago(HOUR) } });
  const r = await report(f);
  const it = r.j.items.find((i) => i.key === "update-failed")!;
  assert.equal(it.level, "needs-you");
  assert.match(it.text, /Updating t3sm from 0\.3\.0 to 0\.3\.1 failed/);
  assert.equal(it.command, "t3sm update --check");
  assert.equal(r.code, 10);
  // Rolled back: the previous version runs and is healthy, so t3sm recovered by itself. Worth knowing, not a need.
  const rb = setup();
  rb.status({ ...LIVE, updateFailure: { from: "0.3.0", to: "0.3.1", outcome: "rolled-back", at: ago(HOUR) } });
  const rr = await report(rb);
  assert.equal(rr.j.items.some((i) => i.key === "update-failed"), false);
  const rbi = rr.j.items.find((i) => i.key === "update-rolled-back")!;
  assert.equal(rbi.level, "info");
  assert.match(rbi.text, /t3sm 0\.3\.1 was rolled back; 0\.3\.0 is running/);
  assert.equal(rbi.command, "t3sm update --check");
  assert.equal(rr.j.level, "ok", "a rolled-back update does not need you");
  assert.equal(rr.code, 0);
  assert.deepEqual((rr.j["update"] as { failure: unknown }).failure, { from: "0.3.0", to: "0.3.1", outcome: "rolled-back", at: ago(HOUR) });
  // Already at (or past) the failed version: nothing to look at any more.
  const past = setup();
  past.status({ ...LIVE, updateFailure: { from: "0.2.9", to: "0.3.0", outcome: "failed", at: ago(HOUR) } });
  assert.equal((await report(past)).j.level, "ok");
  // An attempt on disk with no outcome and no run holding the lock: interrupted.
  const i = setup();
  i.status(LIVE);
  writeFileSync(join(i.state, "update.pending.json"), JSON.stringify({ runId: "20261114-100000-abcd", previous: { version: "0.3.0", spec: "github:demo-owner/demo-app#v0.3.0" }, source: { kind: "github", repo: "demo-owner/demo-app" }, target: "0.3.1", startedAt: ago(2 * HOUR) }));
  const ii = (await report(i)).j.items.find((x) => x.key === "update-interrupted")!;
  assert.equal(ii.level, "needs-you");
  assert.equal(ii.command, "t3sm update --check");
  // A run holding the lock hides it only while that run may be the update itself (its lock is older than the attempt);
  // a lock taken after the attempt started is another run: the attempt is still reported.
  const lockAt = (iso: string): void => writeFileSync(join(i.state, "lock"), JSON.stringify({ pid: 9, startedAt: iso, hostname: hostname() }));
  lockAt(ago(2 * HOUR + MIN));
  assert.equal((await report(i)).j.items.some((x) => x.key === "update-interrupted"), false, "maybe the update itself: hidden");
  lockAt(ago(10 * MIN));
  assert.equal((await report(i)).j.items.some((x) => x.key === "update-interrupted"), true, "a later run: still interrupted");
  // A major release found by the daily check: announced, never installed by itself.
  const m = setup();
  m.status(LIVE);
  writeFileSync(join(m.state, "update.json"), JSON.stringify({ source: { kind: "github", repo: "demo-owner/demo-app" }, lastCheckAt: ago(HOUR), previous: null, available: "1.0.0", skip: [] }));
  const mm = await report(m);
  const major = mm.j.items.find((x) => x.key === "update-major")!;
  assert.equal(major.level, "info");
  assert.equal(mm.j.level, "ok", "a major release is announced, it does not need you");
  assert.equal(mm.code, 0);
  assert.match(major.text, /t3sm 1\.0\.0 is available/);
  assert.equal(major.command, "t3sm update");
  assert.equal((mm.j["update"] as { available: unknown }).available, "1.0.0");
});

test("repeated import failures by reason, with names; follow conflicts name both conversations", async () => {
  const s = setup();
  s.status({ ...LIVE, followConflicts: [{ originalId: "o-1", copyId: "c-1", originalTitle: "Plan the API", copyTitle: "Plan the API (copy)" }] });
  writePlan(s.state, "20261114-110000-aaaa", { createdAt: ago(10 * MIN), items: [
    { session: { harness: "claude", nativeId: "s-1", cwd: "C:/work/demo" }, action: { kind: "import" }, notes: [] },
    { session: { harness: "codex", nativeId: "s-2", cwd: null }, action: { kind: "import" }, notes: [] },
  ] });
  const j = new Journal(join(s.state, "journal.jsonl"));
  for (const run of ["r1", "r2"]) {
    await j.append({ t: "import-failed", runId: run, harness: "claude", nativeId: "s-1", reason: "thread did not appear" } as never);
    await j.append({ t: "import-failed", runId: run, harness: "codex", nativeId: "s-2", reason: "thread did not appear" } as never);
  }
  // Failed twice but gone from the newest plan (deleted, or skipped now): not listed.
  await j.append({ t: "import-failed", runId: "r1", harness: "claude", nativeId: "s-9", reason: "thread did not appear" } as never);
  await j.append({ t: "import-failed", runId: "r2", harness: "claude", nativeId: "s-9", reason: "thread did not appear" } as never);
  // Failed twice, then imported: not failing any more.
  await j.append({ t: "import-failed", runId: "r1", harness: "claude", nativeId: "s-3", reason: "timeout" } as never);
  await j.append({ t: "import-failed", runId: "r2", harness: "claude", nativeId: "s-3", reason: "timeout" } as never);
  await j.append({ t: "imported", runId: "r3", harness: "claude", nativeId: "s-3", threadId: "t-3" } as never);
  const r = await report(s);
  const fails = r.j.items.filter((i) => i.key.startsWith("import-failing"));
  assert.equal(fails.length, 1);
  assert.equal(fails[0]!.level, "needs-you");
  assert.match(fails[0]!.text, /^2 conversations keep failing to import \(thread did not appear\): demo \(claude s-1\), codex s-2$/);
  assert.equal(fails[0]!.command, "t3sm doctor");
  const fc = r.j.items.find((i) => i.key === "follow-conflict:c-1")!;
  assert.equal(fc.level, "needs-you");
  assert.equal(fc.command, null);
  assert.match(fc.text, /'Plan the API'.*'Plan the API \(copy\)'/);
  assert.match(fc.text, /archive the copy's thread in T3 Code to stop following, or keep continuing it there; the work done outside T3 Code stays in 'Plan the API'$/);
});

test("keep failing: a session the newest plan skips for another reason (started in T3 Code, already in T3, ...) is not listed", async () => {
  const s = setup();
  s.status(LIVE);
  const skip = (id: string, reason: string) => ({ session: { harness: "claude", nativeId: id, cwd: "C:/work/demo" }, action: { kind: "skip", reason }, notes: [] });
  writePlan(s.state, "20261114-110000-aaaa", { createdAt: ago(10 * MIN), items: [
    { session: { harness: "claude", nativeId: "s-1", cwd: "C:/work/demo" }, action: { kind: "import" }, notes: [] },
    skip("s-2", "t3-native-unknown"), skip("s-3", "already-in-t3"), skip("s-4", "orphaned-in-t3"), skip("s-5", "active"),
    skip("s-6", "compare-failed"),
  ] });
  const j = new Journal(join(s.state, "journal.jsonl"));
  for (const run of ["r1", "r2"]) for (const id of ["s-1", "s-2", "s-3", "s-4", "s-5", "s-6"]) {
    await j.append({ t: "import-failed", runId: run, harness: "claude", nativeId: id, reason: "not-imported" } as never);
  }
  const fails = (await report(s)).j.items.filter((i) => i.key.startsWith("import-failing"));
  assert.equal(fails.length, 1);
  // s-1 the plan still imports; s-6 it skips because comparing failed (a failure too). The others are not failing now.
  assert.match(fails[0]!.text, /^2 conversations keep failing to import \(not-imported\): demo \(claude s-1\), demo \(claude s-6\)$/);
});

// ---------- status believes the newer look (spec 2026-12-04) ----------

const seenAs = (nativeId: string, folder: string) => ({ harness: "claude", nativeId, folder });
const look = (o: object = {}) => ({ at: ago(5 * MIN), pending: 0, heldFailed: [], removed: [], deleted: [], orphaned: [], nativeUnknown: [], failing: [], ...o });
const old = (state: string, items: unknown[]): void => writePlan(state, "20261027-100000-aaaa", { createdAt: ago(18 * 24 * HOUR), items });
const importItem = (nativeId: string, folder: string) => ({ session: { harness: "claude", nativeId, cwd: `C:/work/${folder}` }, action: { kind: "import" }, notes: [] });
async function journaled(state: string, rows: [runId: string, t: "imported" | "import-failed", nativeId: string][]): Promise<void> {
  const j = new Journal(join(state, "journal.jsonl"));
  for (const [runId, t, nativeId] of rows) {
    await j.append((t === "imported" ? { t, runId, harness: "claude", nativeId, threadId: `t-${nativeId}` } : { t, runId, harness: "claude", nativeId, reason: "not-imported" }) as never);
  }
}

test("a look newer than the plan: no stale pending count, and no empty pending row", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look() });
  old(s.state, [{ action: { kind: "import" } }, { action: { kind: "import" } }]);
  const r = await report(s);
  assert.deepEqual(r.j["pendingImports"], { count: 0, source: "sync", at: ago(5 * MIN) });
  const screen = setup();
  screen.status({ ...LIVE, look: look() });
  old(screen.state, [{ action: { kind: "import" } }]);
  await screen.run();
  assert.doesNotMatch(screen.out(), /Pending imports/);
});

test("sessions sync holds are named after one failed run; removed ones are named without a command", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ pending: 1, heldFailed: [seenAs("s-1", "demo")], removed: [seenAs("s-2", "old-app")], failing: [seenAs("s-1", "demo")] }) });
  await journaled(s.state, [["r1", "import-failed", "s-1"], ["r0", "imported", "s-2"], ["r1", "import-failed", "s-2"]]);
  const r = await report(s);
  const held = r.j.items.find((i) => i.key === "held-failed")!;
  assert.equal(held.level, "info");
  assert.equal(held.command, "t3sm apply");
  assert.match(held.text, /^1 conversation is held back after a failed import: demo \(claude s-1\); sync does not retry it, `t3sm apply` tries once more$/);
  const gone = r.j.items.find((i) => i.key === "removed-in-t3")!;
  assert.equal(gone.level, "info");
  assert.equal(gone.command, null);
  assert.match(gone.text, /^1 conversation is no longer in T3 Code, and T3 Code refused to import it again: old-app \(claude s-2\); t3sm leaves it out, and it is still in its agent$/);
  assert.doesNotMatch(gone.text, /delete/i);
  assert.equal(r.j.level, "ok");
});

test("a plan newer than the look wins, and a session imported since is not held", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ at: ago(HOUR), heldFailed: [seenAs("s-1", "demo"), seenAs("s-2", "demo")] }) });
  writePlan(s.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), items: [importItem("s-1", "demo"), importItem("s-2", "demo"), skipItem("s-3", "old-app", "removed-in-t3")] });
  await journaled(s.state, [["r1", "import-failed", "s-1"], ["r2", "imported", "s-1"], ["r1", "import-failed", "s-2"], ["r0", "imported", "s-3"], ["r1", "import-failed", "s-3"]]);
  const r = await report(s);
  assert.deepEqual(r.j["pendingImports"], { count: 2, source: "plan", at: ago(10 * MIN) });
  const held = r.j.items.find((i) => i.key === "held-failed")!;
  assert.match(held.text, /^1 conversation .*demo \(claude s-2\)/);
  assert.doesNotMatch(held.text, /s-1/);
  assert.match(r.j.items.find((i) => i.key === "removed-in-t3")!.text, /old-app \(claude s-3\)/);
  // The newer plan no longer tries a held session (deleted since, or skipped): it is not listed.
  const gone = setup();
  gone.status({ ...LIVE, look: look({ at: ago(HOUR), heldFailed: [seenAs("s-2", "demo")] }) });
  writePlan(gone.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), items: [] });
  await journaled(gone.state, [["r1", "import-failed", "s-2"]]);
  assert.equal((await report(gone)).j.items.some((i) => i.key === "held-failed"), false);
});

test("what a run imported after the newest plan was made is no longer pending", async () => {
  const createdAt = new Date(NOW - 10 * MIN + 500).toISOString(); // 11:50:00.500
  const s = setup();
  s.status({ ...LIVE, look: look({ at: ago(HOUR), pending: 3 }) });
  writePlan(s.state, "20261114-115000-aaaa", { createdAt, items: [importItem("s-1", "demo"), importItem("s-2", "demo"), importItem("s-3", "demo"), importItem("s-4", "demo")] });
  await journaled(s.state, [
    ["20261001-090000-cccc", "imported", "s-2"], // before the plan: T3 Code was reset since, it waits again
    ["20261114-115500-bbbb", "imported", "s-1"], // apply, after the plan
    ["20261114-115000-dddd", "imported", "s-3"], // within the plan's second (run ids have no milliseconds)
    ["20261114-115500-bbbb", "import-failed", "s-4"], // still not in T3 Code
  ]);
  assert.deepEqual((await report(s)).j["pendingImports"], { count: 2, source: "plan", at: createdAt });
  const all = setup();
  all.status(LIVE);
  writePlan(all.state, "20261114-115000-aaaa", { createdAt, items: [importItem("s-1", "demo")] });
  await journaled(all.state, [["20261114-115500-bbbb", "imported", "s-1"]]);
  await all.run();
  assert.doesNotMatch(all.out(), /Pending imports/);
});

test("a pending count from a sync says how old it is, in both languages", async () => {
  const s = setup();
  s.status({ ...LIVE, lastResult: { outcome: "t3-down" }, look: look({ at: ago(14 * 24 * HOUR), pending: 3 }) });
  await s.run();
  assert.match(s.out(), /Pending imports +3 sessions \(sync from 14 days ago\)/);
  const p = setup();
  p.io.lang = "pt";
  p.status({ ...LIVE, look: look({ pending: 1 }) });
  await p.run();
  assert.match(p.out(), /Importações pendentes +1 sessão \(sync de há 5 min\)/);
});

test("a look dated in the future is not believed (the clock moved back): the plan wins", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ at: ago(-24 * HOUR), pending: 3, heldFailed: [seenAs("s-1", "demo")] }) });
  old(s.state, [{ action: { kind: "import" } }]);
  await journaled(s.state, [["r1", "import-failed", "s-1"]]);
  const r = await report(s);
  assert.deepEqual(r.j["pendingImports"], { count: 1, source: "plan", at: ago(18 * 24 * HOUR) });
  assert.equal(r.j.items.some((i) => i.key === "held-failed"), false);
});

test("what a later run imported comes off a count from a sync", async () => {
  const counted = ago(5 * MIN); // 11:55:00
  const runs: [string, "imported", string][] = [
    ["20261114-090000-aaaa", "imported", "s-1"], // before the count
    ["20261114-115500-bbbb", "imported", "s-2"], // the counting cycle's own run (same second)
    ["20261114-115600-cccc", "imported", "s-3"], // `apply` of an older plan, afterwards
    ["20261114-115700-dddd", "imported", "s-4"],
  ];
  const over = setup();
  over.status({ ...LIVE, lastCycleAt: counted, lastResult: { outcome: "over-limit", pending: 250, limit: 200 }, look: look({ at: counted, pending: 250 }) });
  await journaled(over.state, runs);
  assert.deepEqual((await report(over)).j["pendingImports"], { count: 248, source: "sync", at: counted });
  const plain = setup();
  plain.status({ ...LIVE, look: look({ at: counted, pending: 2 }) });
  await journaled(plain.state, runs);
  assert.deepEqual((await report(plain)).j["pendingImports"], { count: 0, source: "sync", at: counted });
  // No look (an older watcher's over-limit), and no count goes below zero.
  const bare = setup();
  bare.status({ ...LIVE, lastCycleAt: counted, lastResult: { outcome: "over-limit", pending: 1, limit: 0 } });
  await journaled(bare.state, runs);
  assert.deepEqual((await report(bare)).j["pendingImports"], { count: 0, source: "sync", at: counted });
});

test("the held and refused items are told in Portuguese", async () => {
  const s = setup();
  s.io.lang = "pt";
  s.status({ ...LIVE, look: look({ pending: 1, heldFailed: [seenAs("s-1", "demo")], removed: [seenAs("s-2", "old-app"), seenAs("s-3", "old-app")], failing: [seenAs("s-1", "demo")] }) });
  await s.run();
  const screen = flat(s.out());
  assert.match(screen, /1 conversa está retida após uma importação falhada: demo \(claude s-1\); o sync não volta a tentar, `t3sm apply` tenta mais uma vez/);
  assert.match(screen, /2 conversas já não estão no T3 Code, e o T3 Code recusou importá-las outra vez: old-app \(claude s-2\), old-app \(claude s-3\); o t3sm deixa-as de fora, e continuam nos seus agentes/);
});

test("a session the two-run item lists is not repeated as held", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ pending: 1, heldFailed: [seenAs("s-1", "demo")], failing: [seenAs("s-1", "demo")] }) });
  await journaled(s.state, [["r1", "import-failed", "s-1"], ["r2", "import-failed", "s-1"]]);
  const r = await report(s);
  assert.deepEqual(r.j.items.filter((i) => i.key.startsWith("import-failing")).map((i) => i.text), ["1 conversation keeps failing to import (not-imported): demo (claude s-1)"]);
  assert.equal(r.j.items.some((i) => i.key === "held-failed"), false);
});

test("the lists of orphaned and unknown sessions come from the newer look", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ nativeUnknown: [seenAs("s-2", "lost-app")] }) });
  old(s.state, [skipItem("s-1", "old-app", "orphaned-in-t3")]);
  const r = await report(s);
  assert.equal(r.j.items.some((i) => i.key === "orphaned-in-t3"), false);
  assert.match(r.j.items.find((i) => i.key === "t3-native-unknown")!.text, /lost-app \(claude s-2\)/);
});

test("an over-limit result older than a newer plan does not override it", async () => {
  const s = setup();
  s.status({ ...LIVE, lastCycleAt: ago(HOUR), lastResult: { outcome: "over-limit", pending: 250, limit: 200 } });
  writePlan(s.state, "20261114-115900-aaaa", { createdAt: ago(MIN), items: [{ action: { kind: "import" } }] });
  assert.deepEqual((await report(s)).j["pendingImports"], { count: 1, source: "plan", at: ago(MIN) });
});

test("without a readable look, status uses the newest plan", async () => {
  for (const bad of [undefined, { at: 5 }]) {
    const s = setup();
    s.status({ ...LIVE, look: bad });
    old(s.state, [{ action: { kind: "import" } }, { action: { kind: "import" } }]);
    const r = await report(s);
    assert.equal(r.code, 0);
    assert.deepEqual(r.j["pendingImports"], { count: 2, source: "plan", at: ago(18 * 24 * HOUR) });
  }
});

test("a merge-pending count in sync.log is not a pending import count", async () => {
  const s = setup();
  mkdirSync(join(s.state, "logs"));
  writeFileSync(join(s.state, "logs", "sync.log"), `${ago(MIN)} ok run=20261114-a imported=0 failed=0 merge-pending=3\n`);
  s.status({ look: look() });
  assert.deepEqual((await report(s)).j["pendingImports"], { count: 0, source: "sync", at: ago(5 * MIN) });
});

test("organize failures of the last run need you; an earlier run's do not", async () => {
  const s = setup();
  s.status(LIVE);
  const j = new Journal(join(s.state, "journal.jsonl"));
  await j.append({ t: "run-start", runId: "org-1", at: ago(2 * HOUR), command: "organize" });
  await j.append({ t: "organize-failed", runId: "org-1", kind: "title", target: "t-1", projectId: "p-1", error: "rejected" } as never);
  await j.append({ t: "organize-failed", runId: "org-1", kind: "archive", target: "t-2", projectId: "p-1", error: "rejected" } as never);
  await j.append({ t: "run-end", runId: "org-1", at: ago(2 * HOUR), status: "partial" } as never);
  const r = await report(s);
  const it = r.j.items.find((i) => i.key === "organize-failed")!;
  assert.equal(it.level, "needs-you");
  assert.match(it.text, /2 organize changes could not be made in the last run \(org-1\)/);
  assert.equal(it.command, "t3sm organize");
  // A later sync run that organized nothing does not hide them.
  await j.append({ t: "run-start", runId: "sync-1", at: ago(90 * MIN), command: "sync" });
  await j.append({ t: "run-end", runId: "sync-1", at: ago(90 * MIN), status: "ok" } as never);
  assert.match((await report(s)).j.items.find((i) => i.key === "organize-failed")!.text, /\(org-1\)/);
  // A later organize run with nothing to change (no change, no failure) clears them.
  await j.append({ t: "run-start", runId: "org-2", at: ago(HOUR), command: "organize" });
  await j.append({ t: "run-end", runId: "org-2", at: ago(HOUR), status: "ok" } as never);
  assert.equal((await report(s)).j.items.some((i) => i.key === "organize-failed"), false);
  // A sync run (journaled as `sync <runId>`, as src/ops/sync.ts does) that journaled organize failures is the last organize run.
  await j.append({ t: "run-start", runId: "sync-2", at: ago(30 * MIN), command: "sync sync-2" });
  await j.append({ t: "organize-failed", runId: "sync-2", kind: "archive", target: "t-3", projectId: "p-1", error: "rejected" } as never);
  await j.append({ t: "run-end", runId: "sync-2", at: ago(30 * MIN), status: "partial" } as never);
  assert.match((await report(s)).j.items.find((i) => i.key === "organize-failed")!.text, /^1 organize change could not be made in the last run \(sync-2\)/);
  // So is a `projects rename` run (organize entries of kind project-title), and a clean one clears it.
  await j.append({ t: "run-start", runId: "ren-1", at: ago(20 * MIN), command: "projects rename" });
  await j.append({ t: "organize-failed", runId: "ren-1", kind: "project-title", target: "p-1", projectId: "p-1", error: "rejected" } as never);
  await j.append({ t: "run-end", runId: "ren-1", at: ago(20 * MIN), status: "partial" } as never);
  assert.match((await report(s)).j.items.find((i) => i.key === "organize-failed")!.text, /\(ren-1\): 1 project-title/);
  await j.append({ t: "run-start", runId: "ren-2", at: ago(10 * MIN), command: "projects rename" });
  await j.append({ t: "organize-change", runId: "ren-2", kind: "project-title", target: "p-1", previous: "a", next: "b" } as never);
  await j.append({ t: "run-end", runId: "ren-2", at: ago(10 * MIN), status: "ok" } as never);
  assert.equal((await report(s)).j.items.some((i) => i.key === "organize-failed"), false);
});

test("other reasons recorded by sync (signed out, over the limit) are needs-you items with their command", async () => {
  const s = setup();
  s.status({ ...LIVE, needsAttention: { reason: "signed-out", detail: "1 account is signed out in T3 Code; its sessions wait", command: "t3sm accounts", since: ago(HOUR) } });
  const r = await report(s);
  assert.deepEqual(r.j.items[0], { level: "needs-you", key: "attention:signed-out", text: "1 account is signed out in T3 Code; its sessions wait", command: "t3sm accounts" });
  // In Portuguese the item is worded from the facts sync recorded (never the English detail read back).
  const { attentionOf } = await import("../../src/ops/sync.ts");
  const { zeroCounts } = await import("../../src/ops/sync.ts");
  const a = attentionOf({ kind: "noop", runId: null, counts: zeroCounts() }, { undecided: {}, signedOut: 2 })!;
  const p = setup();
  p.status({ ...LIVE, needsAttention: { ...a, since: ago(HOUR) } });
  p.io.lang = "pt";
  const before = p.out().length;
  await p.run([], {});
  const screen = p.out().slice(before);
  assert.match(screen, /2 contas têm a sessão terminada no T3 Code/);
  assert.doesNotMatch(screen, /signed out/);
});

test("recordSyncStatus keeps when a project was first held", async () => {
  const { recordSyncStatus } = await import("../../src/ops/syncStatus.ts");
  const s = setup();
  const first = await recordSyncStatus(s.state, { cycle: "ok", held: [{ project: "demo", title: "Fix", modifiedAt: ago(5 * MIN) }] }, new Date(NOW - 20 * MIN));
  assert.equal(first.held[0]!.since, ago(20 * MIN));
  const later = await recordSyncStatus(s.state, { cycle: "ok", held: [{ project: "demo", title: "Fix", modifiedAt: ago(MIN) }, { project: "app", title: null, modifiedAt: ago(MIN) }] }, new Date(NOW));
  assert.equal(later.held[0]!.since, ago(20 * MIN), "the same project keeps its first time");
  assert.equal(later.held[1]!.since, ago(0));
});

test("F3 combined: a 0.2.1 watcher cycling now and a plan with 41 decisions: stale watcher AND 41 undecided", async () => {
  const s = setup();
  // The 0.2.1 heartbeat: no version, cycled a minute ago (newer than the plan), never writes `undecided`.
  s.status({ pid: 77, startedAt: ago(5 * HOUR), lastCycleAt: ago(MIN), nextCycleAt: new Date(NOW + 14 * MIN).toISOString(), lastResult: { outcome: "noop" }, needsAttention: null, heldRehome: 0, failures: 0 });
  writePlan(s.state, "20261114-110000-aaaa", { createdAt: ago(HOUR), decisionsPending: [{ key: "automated", sessions: 30, folders: 3 }, { key: "t3-refused", sessions: 11, folders: 2 }] });
  const { code, j } = await report(s);
  assert.equal(code, 10);
  assert.equal(j.items.find((i) => i.key === "watcher-stale-version")?.level, "needs-you");
  const u = j.items.find((i) => i.key === "undecided")!;
  assert.match(u.text, /^41 conversations wait for your decision/);
  assert.equal(u.command, "t3sm start");
  // Even with an `undecided` key left in the file by an earlier 0.3 run: a 0.2.1 watcher's cycles never update it.
  const k = setup();
  k.status({ pid: 77, startedAt: ago(5 * HOUR), lastCycleAt: ago(MIN), nextCycleAt: new Date(NOW + 14 * MIN).toISOString(), lastResult: { outcome: "noop" }, undecided: {} });
  writePlan(k.state, "20261114-110000-aaaa", { createdAt: ago(HOUR), decisionsPending: [{ key: "automated", sessions: 41, folders: 3 }] });
  assert.match((await report(k)).j.items.find((i) => i.key === "undecided")!.text, /^41 /);
  // A one-shot 0.3 sync file without an `undecided` key (no cycle recorded it): the plan counts.
  const n = setup();
  n.status({ needsAttention: null, heldRehome: 0, failures: 0 });
  mkdirSync(join(n.state, "logs"));
  writeFileSync(join(n.state, "logs", "sync.log"), `${ago(MIN)} noop\n`);
  writePlan(n.state, "20261114-110000-aaaa", { createdAt: ago(HOUR), decisionsPending: [{ key: "automated", sessions: 41, folders: 3 }] });
  assert.ok((await report(n)).j.items.some((i) => i.key === "undecided"));
});

test("security: control characters in heartbeat and update records never reach the terminal; non-semver versions are unknown", async () => {
  const ESC = "\u001b";
  const s = setup();
  s.status({ ...LIVE, version: `0.3.0${ESC}[31m`, updateFailure: { from: "0.3.0", to: `0.3.1${ESC}]0;pwned\u0007`, outcome: "failed", at: ago(HOUR) } });
  const before = s.out().length;
  assert.equal(await s.run(), 10);
  const text = s.out().slice(before);
  assert.doesNotMatch(text, /[\u001b\u0007]/);
  const { j } = await report(s);
  assert.doesNotMatch(JSON.stringify(j), /\\u001b|\\u0007/);
  const w = j.items.find((i) => i.key === "watcher-stale-version")!;
  assert.match(w.text, /older t3sm/, "a non-semver heartbeat version is treated as unknown");
  assert.equal((j["watcher"] as { version: unknown }).version, null);
  const u = j.items.find((i) => i.key === "update-failed")!;
  assert.match(u.text, /from 0\.3\.0 to unknown failed/);
  // A pending record with a bad target is not an update record at all.
  const p = setup();
  p.status(LIVE);
  writeFileSync(join(p.state, "update.pending.json"), JSON.stringify({ runId: "20261114-100000-abcd", previous: { version: "0.3.0", spec: "x" }, source: { kind: "github", repo: "demo-owner/demo-app" }, target: `0.3.1${ESC}[2J`, startedAt: ago(HOUR) }));
  assert.equal((await report(p)).j.items.some((i) => i.key === "update-interrupted"), false);
  // A journal `update` entry with a bad version is not mentioned.
  const q = setup();
  q.status(LIVE);
  await new Journal(join(q.state, "journal.jsonl")).append({ t: "update", runId: "20261114-100000-abcd", from: "0.2.9", to: `0.3.0${ESC}[2J`, source: { kind: "github", repo: "demo-owner/demo-app" }, outcome: "installed" } as never);
  const qj = (await report(q)).j;
  assert.equal(qj.items.some((i) => i.key === "update-installed"), false);
  assert.equal((qj["update"] as { lastInstalled: unknown }).lastInstalled, null);
});

test("recordSyncStatus: a 0.3 cycle that looked always writes `undecided`, even {} (status trusts the key)", async () => {
  const { recordSyncStatus, recordsUndecided } = await import("../../src/ops/syncStatus.ts");
  const s = setup();
  // Every field a cycle writes, except `undecided` (a file a 0.2.1 watcher left), in the order a cycle writes them.
  s.status({ needsAttention: null, heldRehome: 0, held: [], failures: 0 });
  assert.equal(await recordsUndecided(s.state), false);
  await recordSyncStatus(s.state, { cycle: "ok", attention: null, undecided: {}, heldRehome: 0, held: [] }, new Date(NOW));
  assert.deepEqual(JSON.parse(readFileSync(join(s.state, "sync-status.json"), "utf8")).undecided, {});
  assert.equal(await recordsUndecided(s.state), true);
  // A cycle that could not look (an error) does not claim to have recorded it.
  const e = setup();
  e.status({ needsAttention: null, heldRehome: 0, held: [], failures: 0 });
  await recordSyncStatus(e.state, { cycle: "unchanged" }, new Date(NOW));
  assert.equal(await recordsUndecided(e.state), false);
});

// ---------- Task 19: localized output ----------

/** `t3sm <argv>` through main (the global flags are parsed there), with status's world injected. */
async function viaMain(s: ReturnType<typeof setup>, argv: string[]): Promise<number> {
  const saved = commands["status"]!;
  commands["status"] = (a, io) => statusCommand(a, io, { home: s.home, now: () => NOW, pidAlive: () => true, packageVersion: "0.3.0", installStamp: () => ({ ...INSTALL, changedAtMs: 0 }), readRuntime: async () => null, accounts: async () => [], pluginState: async () => ({ state: "missing" }) });
  try { return await main(argv, s.io); } finally { commands["status"] = saved; }
}

const BODY = { ...LIVE, held: [{ project: "demo", title: "Fix", modifiedAt: ago(4 * MIN), since: ago(25 * MIN) }], needsAttention: null, undecided: { automated: 2 }, heldRehome: 0, failures: 0 };

test("--lang pt works on t3sm status: the lead line, the items and the labels in Portuguese", async () => {
  const s = setup({ env: { LANG: "en_US.UTF-8" } });
  s.status(BODY);
  assert.equal(await viaMain(s, ["status", "--lang", "pt"]), 10);
  const o = s.out();
  assert.match(o, /^! Precisa de ti \(1\)/);
  assert.match(o, /2 conversas esperam pela tua decisão \(sessões automáticas 2\)/);
  assert.match(o, /^  [›>] t3sm start$/m);
  assert.match(o, /Bom saber/);
  assert.match(flat(o), /demo está à espera: 'Fix' está em uso \(retido há 25 min\)/);
  assert.match(o, /Última sincronização +há 3 min, noop/);
  assert.match(o, /Próxima sincronização +daqui a 7 min \(vigilante\)/);
  assert.match(o, /T3 Code +não está a correr/);
  assert.doesNotMatch(o, /Needs you|Worth knowing|Last sync|not running/);
  // The flag goes before the command too; T3SM_LANG and config.json "language" choose it without a flag.
  const b = setup({ env: { LANG: "en_US.UTF-8" } });
  b.status(BODY);
  await viaMain(b, ["--lang=pt", "status"]);
  assert.match(b.out(), /^! Precisa de ti/);
  const e = setup({ env: { LANG: "en_US.UTF-8", T3SM_LANG: "pt" } });
  e.status(BODY);
  await viaMain(e, ["status"]);
  assert.match(e.out(), /^! Precisa de ti/);
  const c = setup({ env: { LANG: "pt_PT.UTF-8" } });
  writeFileSync(join(c.state, "config.json"), JSON.stringify({ version: 1, accounts: [{ id: "claudeAgent", home: "~/.claude", displayName: "C", accentColor: null }], defaultAccount: "claudeAgent", language: "en" }));
  c.status(BODY);
  await viaMain(c, ["status"]);
  assert.match(c.out(), /^! Needs you \(1\)/, "config.json language beats the system locale");
  // English stays exactly as it was.
  const en = setup({ env: { LANG: "en_US.UTF-8" } });
  en.status(BODY);
  await viaMain(en, ["status", "--lang", "en"]);
  assert.match(en.out(), /^! Needs you \(1\)\n\n[✗x] 2 conversations wait for your decision \(automated sessions 2\)\n  [›>] t3sm start\n/);
  assert.match(flat(en.out()), /demo is waiting: 'Fix' is in use \(first held 25 min ago\)/);
});

test("--lang pt leaves status --json byte-identical; --lang fr is a usage error (2) in English; --no-color works for status", async () => {
  const a = setup({ env: { LANG: "en_US.UTF-8" } });
  a.status(BODY);
  await viaMain(a, ["status", "--json"]);
  const b = setup({ env: { LANG: "en_US.UTF-8" } });
  b.status(BODY);
  await viaMain(b, ["status", "--json", "--lang", "pt"]);
  assert.equal(b.out(), a.out());
  const bad = setup();
  assert.equal(await viaMain(bad, ["status", "--lang", "fr"]), 2);
  assert.match(bad.err(), /^--lang must be en or pt\. Run `t3sm --help`\.\n$/);
  assert.equal(bad.out(), "");
  const tty = setup({ tty: true, env: { LANG: "en_US.UTF-8" } });
  tty.status(BODY);
  await viaMain(tty, ["status"]);
  assert.match(tty.out(), /\u001b\[/);
  const nc = setup({ tty: true, env: { LANG: "en_US.UTF-8" } });
  nc.status(BODY);
  await viaMain(nc, ["status", "--no-color"]);
  assert.doesNotMatch(nc.out(), /\u001b/);
});

test("status before t3sm ever ran, in Portuguese", async () => {
  const s = setup({ noState: true, env: { LANG: "en_US.UTF-8" } });
  assert.equal(await viaMain(s, ["status", "--lang", "pt"]), 0);
  assert.equal(s.out(), "O t3sm ainda não correu. Corre t3sm start.\n");
});

test("a watcher that stops at start-up (startup-error, socket-dir-unsafe in sync.log, newer than the heartbeat) needs you, not All good", async () => {
  const logLine = (s: ReturnType<typeof setup>, line: string): void => {
    mkdirSync(join(s.state, "logs"), { recursive: true });
    writeFileSync(join(s.state, "logs", "sync.log"), `${ago(2 * HOUR)} noop run=- imported=0\n${line}\n`);
  };
  // A clean stop (an update, schedule restart), then every start of the next watcher fails.
  const s = setup();
  s.status({ ...LIVE, lastCycleAt: ago(3 * HOUR), stoppedAt: ago(3 * HOUR) });
  logLine(s, `${ago(40 * MIN)} startup-error exit=1 Error`);
  const r = await report(s);
  assert.equal(r.code, 10);
  const it = r.j.items.find((i) => i.key === "watcher-cannot-start")!;
  assert.equal(it.level, "needs-you");
  assert.match(it.text, /cannot start: its last try \(40 min ago\) stopped at start-up \(Error\)/);
  assert.equal(it.command, "t3sm doctor");
  // No heartbeat at all (the first watcher never started), and an unsafe socket directory.
  const u = setup();
  logLine(u, `${ago(5 * MIN)} socket-dir-unsafe /tmp/t3sm-1000-0123456789abcdef`);
  assert.match((await report(u)).j.items.find((i) => i.key === "watcher-cannot-start")!.text, /socket directory is not safe/);
  // Older than what the heartbeat records (a watcher started fine since): nothing.
  const ok = setup();
  ok.status(LIVE);
  logLine(ok, `${ago(2 * HOUR)} startup-error exit=1 Error`);
  const o = await report(ok);
  assert.equal(o.j.level, "ok");
  assert.equal(o.j.items.some((i) => i.key === "watcher-cannot-start"), false);
});

test("a config.json that cannot be used is a need of its own, named, with t3sm doctor (not swallowed)", async () => {
  const s = setup();
  writeFileSync(join(s.state, "config.json"), "{not json");
  s.status({ ...LIVE, stoppedAt: ago(HOUR) });
  mkdirSync(join(s.state, "logs"), { recursive: true });
  writeFileSync(join(s.state, "logs", "sync.log"), `${ago(10 * MIN)} startup-error exit=2 ConfigError\n`);
  const r = await report(s);
  assert.equal(r.code, 10);
  const it = r.j.items.find((i) => i.key === "config-error")!;
  assert.equal(it.level, "needs-you");
  assert.match(it.text, /config\.json cannot be used, so sync and the background watcher stop at start-up: /);
  assert.equal(it.command, "t3sm doctor");
  assert.equal(r.j.items.some((i) => i.key === "watcher-cannot-start"), false, "one need for one cause");
  assert.doesNotMatch(JSON.stringify(r.j), new RegExp(s.home.replace(/[\^$.*+?()[\]{}|]/g, "\$&").replace(/\\/g, "[\\/]+"), "i"), "the home folder is shown as ~");
});

test("a gone watcher's item says how a hand-started one comes back", async () => {
  const s = setup();
  s.status(LIVE);
  const it = (await report(s, { pidAlive: (p) => p !== 7 })).j.items.find((i) => i.key === "watcher-not-running")!;
  assert.match(it.text, /one you started by hand comes back with t3sm sync --watch/);
  assert.equal(it.command, "t3sm schedule restart");
});


// ---------- the conversations t3sm learned about from T3 Code's threads (spec 2026-12-04) ----------

test("names the conversations deleted in T3 Code and how to bring one back", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ deleted: [seenAs("s-1", "demo")] }) });
  const r = await report(s);
  const one = r.j.items.find((i) => i.key === "deleted-in-t3")!;
  assert.deepEqual([one.level, one.command, r.j.level, r.code], ["info", "t3sm recover --deleted", "ok", 0]);
  assert.equal(one.text, "1 conversation was deleted in T3 Code; t3sm leaves it out: demo (claude s-1); t3sm recover <id> brings one back");
  // The same name limit as the other items.
  const many = setup();
  many.status({ ...LIVE, look: look({ deleted: [1, 2, 3, 4, 5].map((n) => seenAs(`s-${n}`, "demo")) }) });
  assert.equal((await report(many)).j.items.find((i) => i.key === "deleted-in-t3")!.text,
    "5 conversations were deleted in T3 Code; t3sm leaves them out: demo (claude s-1), demo (claude s-2), demo (claude s-3) and 2 more; t3sm recover <id> brings one back");
  // From a newer plan, in Portuguese.
  const pt = setup();
  pt.io.lang = "pt";
  pt.status(LIVE);
  writePlan(pt.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), items: [skipItem("s-7", "demo", "deleted-in-t3"), skipItem("s-8", "demo", "deleted-in-t3")] });
  await pt.run();
  assert.match(flat(pt.out()), /2 conversas foram apagadas no T3 Code; o t3sm deixa-as de fora: demo \(claude s-7\), demo \(claude s-8\); t3sm recover <id> recupera uma/);
  const single = setup();
  single.io.lang = "pt";
  single.status({ ...LIVE, look: look({ deleted: [seenAs("s-1", "demo")] }) });
  await single.run();
  assert.match(flat(single.out()), /1 conversa foi apagada no T3 Code; o t3sm deixa-a de fora: demo \(claude s-1\); t3sm recover <id> recupera uma/);
});

test("a deleted conversation brought back after the look is no longer named; an import from before it proves nothing", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ at: ago(5 * MIN), deleted: [seenAs("s-1", "demo"), seenAs("s-2", "demo")] }) });
  await journaled(s.state, [
    ["20261101-090000-aaaa", "imported", "s-1"], // brought back once, deleted again since
    ["20261114-115600-bbbb", "imported", "s-2"], // `recover`, after the look
  ]);
  const text = (await report(s)).j.items.find((i) => i.key === "deleted-in-t3")!.text;
  assert.match(text, /^1 conversation was deleted .*demo \(claude s-1\)/);
  assert.doesNotMatch(text, /s-2/);
});

test("the unknown item no longer advises recover", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ nativeUnknown: [seenAs("s-1", "demo")] }) });
  const line = (await report(s)).j.items.find((i) => i.key === "t3-native-unknown")!;
  assert.equal(line.text, "1 conversation started in T3 Code: t3sm found no thread that names it and leaves it out; the conversation is still in Claude Code: demo (claude s-1)");
  assert.doesNotMatch(line.text, /recover/);
  assert.equal(line.command, null);
  const pt = setup();
  pt.io.lang = "pt";
  pt.status({ ...LIVE, look: look({ nativeUnknown: [seenAs("s-1", "demo"), seenAs("s-2", "demo")] }) });
  await pt.run();
  const screen = flat(pt.out());
  assert.match(screen, /2 conversas iniciadas no T3 Code: o t3sm não encontrou nenhuma conversa do T3 Code que as indique e deixa-as de fora; continuam no Claude Code: demo \(claude s-1\), demo \(claude s-2\)/);
  assert.doesNotMatch(screen, /recover/);
});

test("says how many threads are still to read and how many could not be read", async () => {
  const items = async (s: ReturnType<typeof setup>) => (await report(s)).j.items.filter((i) => i.key === "t3-unread" || i.key === "t3-unreadable");
  const s = setup();
  s.status({ ...LIVE, look: look({ unread: 5, unreadable: 2 }) });
  assert.deepEqual((await items(s)).map((i) => [i.key, i.level, i.command, i.text]), [
    ["t3-unread", "info", null, "3 T3 Code conversations are still to read; the next runs read them"],
    ["t3-unreadable", "info", null, "2 T3 Code conversations could not be read; t3sm treats their sessions as unknown"],
  ]);
  assert.equal((await report(s)).j.level, "ok");
  // Every unread one failed: only the second item.
  const failed = setup();
  failed.status({ ...LIVE, look: look({ unread: 1, unreadable: 1 }) });
  assert.deepEqual((await items(failed)).map((i) => i.text), ["1 T3 Code conversation could not be read; t3sm treats its sessions as unknown"]);
  const none = setup();
  none.status({ ...LIVE, look: look({ unread: 0, unreadable: 0 }) });
  assert.deepEqual(await items(none), []);
  // A plan newer than the look: its counts, not the look's.
  const planned = setup();
  planned.status({ ...LIVE, look: look({ at: ago(HOUR), unread: 9, unreadable: 9 }) });
  writePlan(planned.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), t3Sessions: { unread: 1, unreadable: 0 } });
  assert.deepEqual((await items(planned)).map((i) => i.text), ["1 T3 Code conversation is still to read; the next runs read it"]);
  // A newer plan from 0.7.3, or one whose counts cannot be read, says nothing.
  for (const t3Sessions of [undefined, { unread: "3", unreadable: -1 }]) {
    const old = setup();
    old.status({ ...LIVE, look: look({ at: ago(HOUR), unread: 9, unreadable: 9 }) });
    writePlan(old.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), t3Sessions });
    assert.deepEqual(await items(old), [], JSON.stringify(t3Sessions));
  }
  const pt = setup();
  pt.io.lang = "pt";
  pt.status({ ...LIVE, look: look({ unread: 3, unreadable: 1 }) });
  await pt.run();
  assert.match(flat(pt.out()), /Faltam ler 2 conversas do T3 Code; são lidas nas próximas execuções/);
  assert.match(flat(pt.out()), /Não foi possível ler 1 conversa do T3 Code; o t3sm trata as sessões dela como desconhecidas/);
});

test("R21: T3 Code gives no environmentId: its threads are said to be unreadable, never still to read, from a look or a plan", async () => {
  const { heldThreads } = await import("../../src/ops/threadSessions.ts");
  const { fakeT3 } = await import("../apply/fake-t3.ts");
  const f = fakeT3({ environmentId: null });
  const own = ["own-1", "own-2", "own-3"].map((id) => ({ id, projectId: "p", instanceId: "claudeAgent", archived: false, title: "t", changedAt: ago(HOUR) }));
  const s0 = setup();
  const held = await heldThreads(f.api, own, { dir: s0.state, now: () => NOW, listedAt: NOW, save: true, claudeInstances: new Set(["claudeAgent"]) });
  assert.deepEqual(f.detailCalls, [], "nothing is read");
  const counts = { unread: held.unread, unreadable: held.unreadable };
  const items = async (s: ReturnType<typeof setup>) => (await report(s)).j.items.filter((i) => i.key === "t3-unread" || i.key === "t3-unreadable").map((i) => [i.key, i.text]);
  const want = [["t3-unreadable", "3 T3 Code conversations could not be read; t3sm treats their sessions as unknown"]];
  // What a watcher's cycle records, every cycle.
  const looked = setup();
  looked.status({ ...LIVE, look: look(counts) });
  assert.deepEqual(await items(looked), want);
  // What `t3sm plan` saves.
  const planned = setup();
  writePlan(planned.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), t3Sessions: counts });
  assert.deepEqual(await items(planned), want);
});

test("a look written by 0.7.3 still decodes", async () => {
  const s = setup();
  const old = { at: ago(5 * MIN), pending: 2, heldFailed: [], removed: [], orphaned: [], nativeUnknown: [seenAs("s-1", "demo")], failing: [] };
  s.status({ ...LIVE, look: old });
  assert.deepEqual((await readSyncStatus(s.state)).look, { ...old, deleted: [] });
  const r = await report(s);
  assert.deepEqual(r.j["pendingImports"], { count: 2, source: "sync", at: ago(5 * MIN) });
  assert.deepEqual(r.j.items.map((i) => i.key), ["t3-native-unknown"]);
});

// ---------- a failure the next cycle healed: a quiet line, never a need ----------

const healed = (at: string) => ({ at, step: "ticket", reason: "unreachable" });
const HEALED_LINE = /T3 Code was not reachable at \d\d:\d\d; the next cycle worked\./;

test("a healed failure under 24 hours old is a quiet line: All good stays, nothing is counted, --json names it", async () => {
  const s = setup();
  s.status({ ...LIVE, needsAttention: null, undecided: {}, heldRehome: 0, failures: 0, lastTransient: healed(ago(2 * HOUR)) });
  assert.equal(await s.run(), 0);
  assert.match(s.out(), /All good/);
  assert.doesNotMatch(s.out(), /Needs you/);
  assert.match(flat(s.out()), HEALED_LINE);
  const r = await report(s);
  assert.equal(r.code, 0);
  assert.equal(r.j.level, "ok");
  assert.deepEqual(r.j["transient"], healed(ago(2 * HOUR)));
  const it = r.j.items.find((i) => i.key === "transient")!;
  assert.equal(it.level, "info");
  assert.equal(it.command, null);
  assert.match(it.text, HEALED_LINE);
  // The time on screen is the one the locale formatter gives for that moment.
  assert.ok(it.text.includes(`at ${makeFmt("en", () => NOW).time(ago(2 * HOUR))};`));
});

test("a healed failure is told in Portuguese", async () => {
  const s = setup();
  s.io.lang = "pt";
  s.status({ ...LIVE, needsAttention: null, undecided: {}, heldRehome: 0, failures: 0, lastTransient: healed(ago(2 * HOUR)) });
  await s.run();
  assert.match(flat(s.out()), /O T3 Code não estava acessível às \d\d:\d\d; o ciclo seguinte funcionou\./);
});

test("a healed failure 25 hours old is not shown", async () => {
  const s = setup();
  s.status({ ...LIVE, failures: 0, lastTransient: healed(ago(25 * HOUR)) });
  const r = await report(s);
  assert.equal(r.j["transient"], null);
  assert.equal(r.j.items.some((i) => i.key === "transient"), false);
  await s.run();
  assert.doesNotMatch(s.out(), /not reachable/);
});

test("a healed failure exactly 24 hours old is not shown; a minute short of it is", async () => {
  const s = setup();
  s.status({ ...LIVE, failures: 0, lastTransient: healed(ago(24 * HOUR)) });
  assert.equal((await report(s)).j["transient"], null);
  const t = setup();
  t.status({ ...LIVE, failures: 0, lastTransient: healed(ago(24 * HOUR - MIN)) });
  assert.notEqual((await report(t)).j["transient"], null);
});

test("a healed failure is not shown while cycles are failing again", async () => {
  const s = setup();
  s.status({ ...LIVE, failures: 1, lastTransient: healed(ago(2 * HOUR)) });
  const r = await report(s);
  assert.equal(r.j["transient"], null);
  assert.equal(r.j.items.some((i) => i.key === "transient"), false);
  await s.run();
  assert.doesNotMatch(s.out(), /not reachable/);
});

test("a healed failure is not shown beside a need, and the count of needs stays", async () => {
  const s = setup();
  s.status({ ...LIVE, needsAttention: attention(ago(2 * HOUR)), undecided: { automated: 2 }, failures: 0, lastTransient: healed(ago(2 * HOUR)) });
  assert.equal(await s.run(), 10);
  assert.match(s.out(), /^! Needs you \(1\)/);
  assert.doesNotMatch(s.out(), /not reachable/);
  assert.equal((await report(s)).j["transient"], null);
});

test("a sync-status.json without the field reads as before: transient is null and no item is added", async () => {
  const s = setup();
  s.status({ ...LIVE, needsAttention: null, undecided: {}, heldRehome: 0, failures: 0 });
  const r = await report(s);
  assert.equal(r.j["transient"], null);
  assert.equal(r.j.items.some((i) => i.key === "transient"), false);
  assert.deepEqual(r.j.items, []);
  assert.equal(r.j.level, "ok");
});

test("a healed failure dated in the future (the clock moved back) is not believed", async () => {
  const s = setup();
  s.status({ ...LIVE, failures: 0, lastTransient: healed(new Date(NOW + 2 * HOUR).toISOString()) });
  assert.equal((await report(s)).j["transient"], null);
});

// ---------- what t3sm's files take (part 3: disk) ----------

const file = (name: string, size: number): SizeEntry => ({ name, kind: "file", size });
const folder = (name: string): SizeEntry => ({ name, kind: "dir", size: 0 });

/** A run id `days` days before NOW. */
function runAgo(days: number, k: number): string {
  const d = new Date(NOW - days * 24 * HOUR);
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${k.toString(16).padStart(4, "0")}`;
}

/** A SizeFs that says the state folder holds files of these sizes; `runs`: run folders, each one plan.md of its bytes. */
function sizes(state: string, o: { journal?: number; backups?: number; runs?: { name: string; bytes: number }[]; cache?: number; logs?: number; t3Sessions?: number; other?: number }): SizeFs {
  const tree: Record<string, SizeEntry[]> = {
    [state]: [
      ...(o.journal ? [file("journal.jsonl", o.journal)] : []), ...(o.backups ? [file("journal.20260101-000000-abcd.bak.jsonl", o.backups)] : []),
      ...(o.t3Sessions ? [file("t3-sessions.json", o.t3Sessions)] : []), ...(o.other ? [file("config.json", o.other)] : []),
      folder("runs"), folder("cache"), folder("logs"),
    ],
    [join(state, "runs")]: (o.runs ?? []).map((r) => folder(r.name)),
    [join(state, "cache")]: o.cache ? [file("claude-discovery.json", o.cache)] : [],
    [join(state, "logs")]: o.logs ? [file("sync.log", o.logs)] : [],
  };
  for (const r of o.runs ?? []) tree[join(state, "runs", r.name)] = [file("plan.md", r.bytes)];
  return { async list(dir) { return tree[dir] ?? []; } };
}

/** 25 run folders 40 to 64 days old, `bytes` each: tidy would remove the 5 oldest. */
const oldRuns = (bytes: number) => Array.from({ length: 25 }, (_, i) => ({ name: runAgo(40 + i, i), bytes }));

/** A journal whose first run ended long ago with about 1.2 MB of file-time entries to fold; a later run is the newest. */
function foldable(): string {
  const old = "20260601-120000-0a0a";
  const later = "20261101-120000-0b0b";
  const L = (o: unknown): string => JSON.stringify(o) + "\n";
  let out = L({ t: "run-start", runId: old, at: "2026-06-01T12:00:00.000Z", command: "sync " + old });
  for (let l = 0; l < 40; l++) {
    const paths = Array.from({ length: 400 }, (_, i) => `C:/work/demo/s${l}-${i}.jsonl`);
    out += L({ t: "mtime-bump", runId: old, files: paths.map((path) => ({ path, atimeMs: 1, mtimeMs: 2, targetMtimeMs: 3 })) });
    out += L({ t: "mtime-restore", runId: old, paths });
  }
  out += L({ t: "run-end", runId: old, at: "2026-06-01T12:05:00.000Z", status: "ok" });
  return out + L({ t: "run-start", runId: later, at: "2026-11-01T12:00:00.000Z", command: "organize" }) + L({ t: "run-end", runId: later, at: "2026-11-01T12:05:00.000Z", status: "ok" });
}

const diskItems = (items: Item[]): Item[] => items.filter((i) => ["state-size", "cache-evicted", "t3-sessions-size"].includes(i.key));

test("t3sm's files: a row with the total and the three largest parts; --json has every part in bytes", async () => {
  const s = setup();
  const sizeFs = sizes(s.state, { journal: 15 * MB, backups: 50 * MB, runs: [{ name: runAgo(3, 1), bytes: 15 * MB }], cache: 5 * MB, logs: 2000, other: 300 });
  assert.equal(await s.run([], { sizeFs }), 0);
  assert.match(flat(s.out()), /t3sm's files 85 MB \(journal backups 50 MB, journal 15 MB, run folders 15 MB\)/);
  const { code, j } = await report(s, { sizeFs });
  assert.equal(code, 0);
  assert.deepEqual(j["disk"], {
    total: 85 * MB + 2300, journal: 15 * MB, backups: 50 * MB, runs: 15 * MB, cache: 5 * MB, logs: 2000, t3Sessions: 0, other: 300, cacheEvictedAt: null,
  });
  assert.deepEqual(diskItems(j.items), []);
  const pt = setup();
  pt.io.lang = "pt";
  await pt.run([], { sizeFs: sizes(pt.state, { journal: 15 * MB, backups: 50 * MB }) });
  assert.match(flat(pt.out()), /Ficheiros do t3sm 65 MB \(cópias do diário 50 MB, diário 15 MB\)/);
});

test("the tidy item shows only when tidying is worth it, as info: the exit code and the level stay", async () => {
  // Over 100 MB with 5 old run folders of 1 MB each to remove.
  const s = setup();
  const { code, j } = await report(s, { sizeFs: sizes(s.state, { backups: 101 * MB, runs: oldRuns(MB) }) });
  assert.equal(code, 0);
  assert.equal(j.level, "ok");
  assert.deepEqual(diskItems(j.items), [{ level: "info", key: "state-size", text: "t3sm's files take 126 MB; `t3sm tidy` would free about 5 MB of old run folders.", command: "t3sm tidy" }]);
  await s.run([], { sizeFs: sizes(s.state, { backups: 101 * MB, runs: oldRuns(MB) }) });
  assert.match(flat(s.out()), /All good/);
  assert.match(flat(s.out()), /`t3sm tidy` would free about 5 MB of old run folders\./);
  // The same with a needs-you item: still 10, the disk item does not change it.
  const n = setup();
  n.status({ needsAttention: attention(ago(HOUR)), undecided: { automated: 1 } });
  assert.equal((await report(n, { sizeFs: sizes(n.state, { backups: 101 * MB, runs: oldRuns(MB) }) })).code, 10);
  // 120 MB that is all a backup, nothing to fold or prune: no item.
  const b = setup();
  assert.deepEqual(diskItems((await report(b, { sizeFs: sizes(b.state, { backups: 120 * MB }) })).j.items), []);
  // Under the limits, with the same old folders: no item.
  const u = setup();
  assert.deepEqual(diskItems((await report(u, { sizeFs: sizes(u.state, { backups: 50 * MB, runs: oldRuns(MB) }) })).j.items), []);
});

test("the tidy item names the journal only when tidy would fold it", async () => {
  const s = setup();
  const text = foldable();
  writeFileSync(join(s.state, "journal.jsonl"), text);
  const { j } = await report(s, { sizeFs: sizes(s.state, { journal: 21 * MB }) });
  const [item] = diskItems(j.items);
  assert.equal(item!.key, "state-size");
  const before = makeFmt("en", () => NOW).size(Buffer.byteLength(text));
  assert.equal(item!.text, `The journal takes ${before}; \`t3sm tidy\` would shrink it to about 1 KB (the old one is kept as a backup).`);
  // Old run folders worth 1.5 MB and a fold under 1 MB: only the run folders are named.
  const r = setup();
  writeFileSync(join(r.state, "journal.jsonl"), [...text.split("\n").slice(0, 3), ...text.split("\n").slice(-4)].join("\n"));
  const both = diskItems((await report(r, { sizeFs: sizes(r.state, { backups: 101 * MB, runs: oldRuns(300 * 1024) }) })).j.items);
  assert.equal(both.length, 1);
  assert.equal(both[0]!.text, "t3sm's files take 108 MB; `t3sm tidy` would free about 1 MB of old run folders.");
  assert.doesNotMatch(both[0]!.text, /journal/);
});

test("the discovery cache item shows while its last eviction is under 24 hours old", async () => {
  const write = (state: string, at: string): void => {
    mkdirSync(join(state, "cache"), { recursive: true });
    writeFileSync(join(state, "cache", "claude-discovery.json"), JSON.stringify({ version: 1, evicted: { at, entries: 37 }, entries: {} }));
  };
  const s = setup();
  write(s.state, ago(2 * HOUR));
  const { code, j } = await report(s);
  assert.equal(code, 0);
  assert.deepEqual(diskItems(j.items), [{ level: "info", key: "cache-evicted", text: "t3sm's discovery cache is over its 50 MB limit; each cycle reads 37 of the oldest transcripts again.", command: null }]);
  assert.equal((j["disk"] as { cacheEvictedAt: string }).cacheEvictedAt, ago(2 * HOUR));
  const o = setup();
  write(o.state, ago(25 * HOUR));
  const old = await report(o);
  assert.deepEqual(diskItems(old.j.items), []);
  assert.equal((old.j["disk"] as { cacheEvictedAt: string }).cacheEvictedAt, ago(25 * HOUR));
  const pt = setup();
  pt.io.lang = "pt";
  write(pt.state, ago(2 * HOUR));
  await pt.run();
  assert.match(flat(pt.out()), /A cache de descoberta do t3sm está acima do limite de 50 MB; cada ciclo volta a ler 37 das transcrições mais antigas\./);
});

test("t3-sessions.json above 5 MB is worth knowing; at 4 MB it is not", async () => {
  const s = setup();
  const { code, j } = await report(s, { sizeFs: sizes(s.state, { t3Sessions: 6 * MB }) });
  assert.equal(code, 0);
  assert.deepEqual(diskItems(j.items), [{
    level: "info", key: "t3-sessions-size", command: "t3sm doctor",
    text: "t3sm's memory of T3 Code's threads takes 6 MB; t3sm does not trim it on its own, because it proves which conversations were deleted. `t3sm doctor` says more.",
  }]);
  const f = setup();
  assert.deepEqual(diskItems((await report(f, { sizeFs: sizes(f.state, { t3Sessions: 4 * MB }) })).j.items), []);
});

test("sizes that cannot be read never fail status: no disk, no disk item, the same exit code", async () => {
  const denied: SizeFs = { async list() { throw Object.assign(new Error("EACCES: synthetic"), { code: "EACCES" }); } };
  const s = setup();
  const { code, j } = await report(s, { sizeFs: denied });
  assert.equal(code, 0);
  assert.equal(j.level, "ok");
  assert.equal(j["disk"], null);
  assert.deepEqual(j.items, []);
  await s.run([], { sizeFs: denied });
  assert.match(s.out(), /All good/);
  assert.doesNotMatch(s.out(), /t3sm's files/);
  const n = setup();
  n.status({ needsAttention: attention(ago(HOUR)), undecided: { automated: 1 } });
  assert.equal((await report(n, { sizeFs: denied })).code, 10);
});

// ---------- the copies t3sm wrote that T3 Code did not take (spec 2026-12-06, part 6) ----------

const COPY_A = "0a0a0a0a-1111-4222-8333-444455556666";
const COPY_B = "0b0b0b0b-1111-4222-8333-444455556666";
/** A run a day before NOW, well inside the 30 days. */
const COPY_RUN = "20261113-100000-cccc";
const copySeen = (o: object = {}) => ({ harness: "opencode", nativeId: "ses_abc123def", folder: "demo", copyId: COPY_A, runId: COPY_RUN, ...o });
const otherCopy = (o: object = {}) => copySeen({ nativeId: "ses_zzz999", folder: "api", copyId: COPY_B, ...o });
const refusedOf = (r: { j: { items: Item[] } }): Item | undefined => r.j.items.find((i) => i.key === "refused-copies");
const refusedData = (r: { j: { [k: string]: unknown } }) => r.j["refusedCopies"] as { copies: { copyId: string; folder: string | null; runId: string }[]; unread: number; source: string; at: string } | null;

test("refused copies from plan.json: one info item naming the copy, with t3sm doctor; level ok, exit 0; --json carries them", async () => {
  const s = setup();
  s.status(LIVE);
  writePlan(s.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: { copies: [copySeen()], unread: 0 } });
  const r = await report(s);
  const it = refusedOf(r)!;
  assert.deepEqual([it.level, it.command, r.j.level, r.code], ["info", "t3sm doctor", "ok", 0]);
  assert.equal(it.text, "T3 Code did not take 1 copy t3sm wrote: demo (opencode ses_abc1). `t3sm apply` tries again; `t3sm doctor` says more.");
  assert.deepEqual(refusedData(r), { copies: [copySeen()], unread: 0, source: "plan", at: ago(10 * MIN) });
  // Two copies: the plural.
  const two = setup();
  two.status(LIVE);
  writePlan(two.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: { copies: [copySeen(), otherCopy()], unread: 0 } });
  assert.equal(refusedOf(await report(two))!.text, "T3 Code did not take 2 copies t3sm wrote: demo (opencode ses_abc1), api (opencode ses_zzz9). `t3sm apply` tries again; `t3sm doctor` says more.");
  // On the screen, under Worth knowing, with its command.
  await s.run();
  assert.match(flat(s.out()), /Worth knowing .*T3 Code did not take 1 copy t3sm wrote: demo \(opencode ses_abc1\)\. `t3sm apply` tries again; `t3sm doctor` says more\./);
  assert.match(s.out(), /^  [›>] t3sm doctor$/m);
});

test("refused copies from a newer look: taken from the look, source sync; an older look loses to a newer plan", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ at: ago(5 * MIN), refused: { copies: [copySeen()], unread: 0 } }) });
  writePlan(s.state, "20261114-110000-aaaa", { createdAt: ago(HOUR), refusedCopies: { copies: [otherCopy()], unread: 0 } });
  const r = await report(s);
  assert.deepEqual(refusedData(r), { copies: [copySeen()], unread: 0, source: "sync", at: ago(5 * MIN) });
  assert.match(refusedOf(r)!.text, /demo \(opencode ses_abc1\)/);
  assert.doesNotMatch(refusedOf(r)!.text, /api/);
  const p = setup();
  p.status({ ...LIVE, look: look({ at: ago(HOUR), refused: { copies: [copySeen()], unread: 0 } }) });
  writePlan(p.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: { copies: [otherCopy()], unread: 0 } });
  const q = await report(p);
  assert.deepEqual(refusedData(q), { copies: [otherCopy()], unread: 0, source: "plan", at: ago(10 * MIN) });
});

test("refused copies are filtered against the journal: a rolled-back run, a copy imported since, a run past 30 days", async () => {
  const both = { copies: [copySeen(), otherCopy()], unread: 0 };
  // Rolled back since the plan: only the other run's copy stays.
  const rb = setup();
  rb.status(LIVE);
  writePlan(rb.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: { copies: [copySeen(), otherCopy({ runId: "20261112-100000-dddd" })], unread: 0 } });
  await new Journal(join(rb.state, "journal.jsonl")).append({ t: "rolled-back", runId: "20261114-115500-eeee", targetRunId: COPY_RUN } as never);
  const r1 = await report(rb);
  assert.deepEqual(refusedData(r1)!.copies.map((c) => c.copyId), [COPY_B]);
  assert.doesNotMatch(refusedOf(r1)!.text, /demo/);
  // Imported since (the thread T3 Code made for the copy itself).
  const im = setup();
  im.status(LIVE);
  writePlan(im.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: both });
  await new Journal(join(im.state, "journal.jsonl")).append({ t: "imported", runId: "20261114-115500-ffff", harness: "opencode", nativeId: "ses_abc123def", threadId: `import:claudeAgent:${COPY_A}` } as never);
  const r2 = await report(im);
  assert.deepEqual(refusedData(r2)!.copies.map((c) => c.copyId), [COPY_B]);
  assert.doesNotMatch(refusedOf(r2)!.text, /demo/);
  // Its run is 31 days old.
  const aged = setup();
  aged.status(LIVE);
  writePlan(aged.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: { copies: [copySeen({ runId: "20261014-110000-aaaa" }), otherCopy()], unread: 0 } });
  const r3 = await report(aged);
  assert.deepEqual(refusedData(r3)!.copies.map((c) => c.copyId), [COPY_B]);
  // Every copy filtered out: no item, and an empty list (the record was there).
  const none = setup();
  none.status(LIVE);
  writePlan(none.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: { copies: [copySeen()], unread: 0 } });
  await new Journal(join(none.state, "journal.jsonl")).append({ t: "rolled-back", runId: "20261114-115500-eeee", targetRunId: COPY_RUN } as never);
  const r4 = await report(none);
  assert.equal(refusedOf(r4), undefined);
  assert.deepEqual(refusedData(r4), { copies: [], unread: 0, source: "plan", at: ago(10 * MIN) });
});

test("refused copies while T3 Code threads are unread: a count and no names", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ refused: { copies: [copySeen(), otherCopy()], unread: 2 } }) });
  const r = await report(s);
  const it = refusedOf(r)!;
  assert.deepEqual([it.level, it.command, r.j.level], ["info", "t3sm doctor", "ok"]);
  assert.equal(it.text, "2 copies t3sm wrote may not be in T3 Code; t3sm cannot tell until it has read every T3 Code conversation.");
  assert.doesNotMatch(it.text, /demo|api|ses_/);
  assert.equal(refusedData(r)!.unread, 2);
  const one = setup();
  one.status({ ...LIVE, look: look({ refused: { copies: [copySeen()], unread: 1 } }) });
  assert.equal(refusedOf(await report(one))!.text, "1 copy t3sm wrote may not be in T3 Code; t3sm cannot tell until it has read every T3 Code conversation.");
});

test("a session the import-failing item names is not named again as a refused copy", async () => {
  const s = setup();
  s.status(LIVE);
  writePlan(s.state, "20261114-115000-aaaa", {
    createdAt: ago(10 * MIN),
    items: [{ session: { harness: "opencode", nativeId: "ses_abc123def", cwd: "C:/work/demo" }, action: { kind: "convert-import" }, notes: [] }],
    refusedCopies: { copies: [copySeen(), otherCopy()], unread: 0 },
  });
  const j = new Journal(join(s.state, "journal.jsonl"));
  for (const run of ["20261114-100000-r1r1", "20261114-110000-r2r2"]) await j.append({ t: "import-failed", runId: run, harness: "opencode", nativeId: "ses_abc123def", reason: "not-imported" } as never);
  const r = await report(s);
  const fails = r.j.items.filter((i) => i.key.startsWith("import-failing"));
  assert.equal(fails.length, 1);
  assert.match(fails[0]!.text, /demo \(opencode ses_abc1\)/);
  assert.equal(refusedOf(r)!.text, "T3 Code did not take 1 copy t3sm wrote: api (opencode ses_zzz9). `t3sm apply` tries again; `t3sm doctor` says more.");
  assert.equal(refusedData(r)!.copies.length, 2, "--json keeps every copy; only the item leaves the named one out");
  // Its only copy: no refused item at all.
  const only = setup();
  only.status(LIVE);
  writePlan(only.state, "20261114-115000-aaaa", {
    createdAt: ago(10 * MIN),
    items: [{ session: { harness: "opencode", nativeId: "ses_abc123def", cwd: "C:/work/demo" }, action: { kind: "convert-import" }, notes: [] }],
    refusedCopies: { copies: [copySeen()], unread: 0 },
  });
  const k = new Journal(join(only.state, "journal.jsonl"));
  for (const run of ["20261114-100000-r1r1", "20261114-110000-r2r2"]) await k.append({ t: "import-failed", runId: run, harness: "opencode", nativeId: "ses_abc123def", reason: "not-imported" } as never);
  const o = await report(only);
  assert.equal(o.j.items.filter((i) => i.key.startsWith("import-failing")).length, 1);
  assert.equal(refusedOf(o), undefined);
});

test("a session the held-back item names is not named again as a refused copy", async () => {
  // Apply journaled import-failed for the source and left its copy on disk: the next cycle holds the source back and
  // records the copy as refused. One conversation, named once.
  const held = { harness: "opencode", nativeId: "ses_abc123def", folder: "demo" };
  const s = setup();
  s.status({ ...LIVE, look: look({ pending: 1, heldFailed: [held], failing: [held], refused: { copies: [copySeen(), otherCopy()], unread: 0 } }) });
  await new Journal(join(s.state, "journal.jsonl")).append({ t: "import-failed", runId: "20261114-110000-r1r1", harness: "opencode", nativeId: "ses_abc123def", reason: "not-imported" } as never);
  const r = await report(s);
  assert.match(r.j.items.find((i) => i.key === "held-failed")!.text, /demo \(opencode ses_abc1\)/);
  assert.equal(refusedOf(r)!.text, "T3 Code did not take 1 copy t3sm wrote: api (opencode ses_zzz9). `t3sm apply` tries again; `t3sm doctor` says more.");
  assert.equal(refusedData(r)!.copies.length, 2, "--json keeps every copy; only the item leaves the named one out");
  // Its only copy: no refused item at all, also while threads are unread (the count would name it again).
  for (const unread of [0, 2]) {
    const only = setup();
    only.status({ ...LIVE, look: look({ pending: 1, heldFailed: [held], failing: [held], refused: { copies: [copySeen()], unread } }) });
    await new Journal(join(only.state, "journal.jsonl")).append({ t: "import-failed", runId: "20261114-110000-r1r1", harness: "opencode", nativeId: "ses_abc123def", reason: "not-imported" } as never);
    const o = await report(only);
    assert.ok(o.j.items.some((i) => i.key === "held-failed"), `unread ${unread}`);
    assert.equal(refusedOf(o), undefined, `unread ${unread}`);
  }
});

test("a session id with a control character: the held-back and import-failing items still keep its copy out of the refused item", async () => {
  // The ids are matched as recorded, before the copies are cleaned for the screen.
  const odd = "ses_abc\u0007123def";
  const held = { harness: "opencode", nativeId: odd, folder: "demo" };
  const s = setup();
  s.status({ ...LIVE, look: look({ pending: 1, heldFailed: [held], failing: [held], refused: { copies: [copySeen({ nativeId: odd }), otherCopy()], unread: 0 } }) });
  await new Journal(join(s.state, "journal.jsonl")).append({ t: "import-failed", runId: "20261114-110000-r1r1", harness: "opencode", nativeId: odd, reason: "not-imported" } as never);
  const r = await report(s);
  assert.ok(r.j.items.some((i) => i.key === "held-failed"));
  assert.equal(refusedOf(r)!.text, "T3 Code did not take 1 copy t3sm wrote: api (opencode ses_zzz9). `t3sm apply` tries again; `t3sm doctor` says more.");
  // Failing in two runs: the import-failing item names it, and the refused item does not again.
  const f = setup();
  f.status({ ...LIVE, look: look({ pending: 1, failing: [held], refused: { copies: [copySeen({ nativeId: odd }), otherCopy()], unread: 0 } }) });
  const j = new Journal(join(f.state, "journal.jsonl"));
  for (const run of ["20261114-100000-r1r1", "20261114-110000-r2r2"]) await j.append({ t: "import-failed", runId: run, harness: "opencode", nativeId: odd, reason: "not-imported" } as never);
  const q = await report(f);
  assert.equal(q.j.items.filter((i) => i.key.startsWith("import-failing")).length, 1);
  assert.equal(refusedOf(q)!.text, "T3 Code did not take 1 copy t3sm wrote: api (opencode ses_zzz9). `t3sm apply` tries again; `t3sm doctor` says more.");
});

test("a look or a plan without a refused record (0.7.x): refusedCopies null, no item", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look() });
  const r = await report(s);
  assert.equal(refusedData(r), null);
  assert.equal(refusedOf(r), undefined);
  const p = setup();
  p.status(LIVE);
  writePlan(p.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN) });
  assert.equal(refusedData(await report(p)), null);
  // A record that cannot be read is no record.
  const bad = setup();
  bad.status(LIVE);
  writePlan(bad.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: { copies: "x", unread: -1 } });
  assert.equal(refusedData(await report(bad)), null);
  // Nothing looked at all.
  assert.equal(refusedData(await report(setup())), null);
});

test("a refused copy's folder, run id and id show clean on the screen and in --json; an email in a folder is masked", async () => {
  const odd = "odd\u202e\u0007✨";
  const s = setup();
  s.status(LIVE);
  writePlan(s.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: {
    copies: [copySeen({ folder: odd, runId: `${COPY_RUN}\u202e` }), otherCopy({ folder: "a.person@example.com" }),
      otherCopy({ folder: "dev@localhost", nativeId: "ses_yyy888", copyId: "0c0c0c0c-1111-4222-8333-444455556666" })], unread: 0,
  } });
  const r = await report(s);
  const before = s.out().length;
  assert.equal(refusedOf(r)!.text, "T3 Code did not take 3 copies t3sm wrote: odd✨ (opencode ses_abc1), a***@example.com (opencode ses_zzz9), d***@localhost (opencode ses_yyy8). `t3sm apply` tries again; `t3sm doctor` says more.");
  const json = JSON.stringify(refusedData(r));
  assert.doesNotMatch(json, /[\u202e\u0007]/);
  assert.doesNotMatch(json, /a\.person@|dev@/);
  assert.deepEqual(refusedData(r)!.copies.map((c) => [c.folder, c.runId]), [["odd✨", COPY_RUN], ["a***@example.com", COPY_RUN], ["d***@localhost", COPY_RUN]]);
  await s.run();
  const screen = s.out().slice(before);
  assert.doesNotMatch(screen, /[\u202e\u0007]/);
  assert.doesNotMatch(screen, /a\.person@|dev@/);
  assert.match(flat(screen), /odd✨ \(opencode ses_abc1\)/);
});

test("refused copies in Portuguese: the list and the count", async () => {
  const s = setup();
  s.io.lang = "pt";
  s.status({ ...LIVE, look: look({ refused: { copies: [copySeen(), otherCopy()], unread: 0 } }) });
  await s.run();
  assert.match(flat(s.out()), /O T3 Code não aceitou 2 cópias que o t3sm escreveu: demo \(opencode ses_abc1\), api \(opencode ses_zzz9\)\. O `t3sm apply` tenta outra vez; o `t3sm doctor` explica mais\./);
  const one = setup();
  one.io.lang = "pt";
  one.status({ ...LIVE, look: look({ refused: { copies: [copySeen()], unread: 0 } }) });
  await one.run();
  assert.match(flat(one.out()), /O T3 Code não aceitou 1 cópia que o t3sm escreveu: demo \(opencode ses_abc1\)\./);
  const unsure = setup();
  unsure.io.lang = "pt";
  unsure.status({ ...LIVE, look: look({ refused: { copies: [copySeen(), otherCopy()], unread: 3 } }) });
  await unsure.run();
  assert.match(flat(unsure.out()), /2 cópias que o t3sm escreveu podem não estar no T3 Code; o t3sm só consegue saber depois de ler todas as conversas do T3 Code\./);
  const unsureOne = setup();
  unsureOne.io.lang = "pt";
  unsureOne.status({ ...LIVE, look: look({ refused: { copies: [copySeen()], unread: 1 } }) });
  await unsureOne.run();
  assert.match(flat(unsureOne.out()), /1 cópia que o t3sm escreveu pode não estar no T3 Code;/);
});

test("status and doctor do not contradict each other: status names a copy from a look, doctor is unsure a moment later", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ refused: { copies: [copySeen()], unread: 0 } }) });
  const text = refusedOf(await report(s))!.text;
  assert.doesNotMatch(text, /\blists?\b/i, "status never claims doctor lists them");
  assert.match(text, /`t3sm doctor` says more\.$/);
  const check = refusedCopiesCheck({
    copies: [{ runId: COPY_RUN, path: "C:/Users/demo/.claude/projects/C--work-demo/x.jsonl", copyId: COPY_A, harness: "opencode", nativeId: "ses_abc123def", rehomeCwd: null, datedAt: NOW - 2 * HOUR, runCopies: 1, folder: "demo" }],
    unread: 1,
  }, (p) => p, NOW);
  assert.equal(check.status, "info");
  assert.match(check.fix ?? "", /next sync cycle/);
});

test("an unreadable journal: no refused item and refusedCopies null (the record cannot be checked against what happened since)", async () => {
  const s = setup();
  s.status(LIVE);
  writePlan(s.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: { copies: [copySeen()], unread: 0 } });
  mkdirSync(join(s.state, "journal.jsonl")); // a folder in its place: reading it fails with something other than ENOENT
  const r = await report(s);
  assert.equal(refusedOf(r), undefined);
  assert.equal(refusedData(r), null);
  assert.equal(r.code, 0);
  // No journal at all is no history: the record stands, filtered by age only.
  const none = setup();
  none.status(LIVE);
  writePlan(none.state, "20261114-115000-aaaa", { createdAt: ago(10 * MIN), refusedCopies: { copies: [copySeen(), copySeen({ runId: "20261014-110000-aaaa", copyId: COPY_B })], unread: 0 } });
  const n = await report(none);
  assert.deepEqual(refusedData(n)!.copies.map((c) => c.copyId), [COPY_A]);
  assert.match(refusedOf(n)!.text, /demo \(opencode ses_abc1\)/);
});

test("an empty refused record: --json keeps it, with no item", async () => {
  const s = setup();
  s.status({ ...LIVE, look: look({ refused: { copies: [], unread: 3 } }) });
  const r = await report(s);
  assert.deepEqual(refusedData(r), { copies: [], unread: 3, source: "sync", at: ago(5 * MIN) });
  assert.equal(refusedOf(r), undefined);
});
