import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import type { TmpFs } from "../../src/ops/tmpLeftovers.ts";
import { runDoctor, pendingMtimePaths, maskEmail, defaultDoctorDeps, type DoctorDeps, type Check } from "../../src/ops/doctor.ts";
import { doctorCommand } from "../../src/cli/commands/doctor.ts";
import { defaultConfig } from "../../src/core/config.ts";
import type { Io } from "../../src/cli/main.ts";
import type { Config, JournalEntry } from "../../src/core/types.ts";
import type { ProviderInstanceInfo, T3Api } from "../../src/t3/api.ts";
import { OPENCODE_1_19_DDL, buildOpenCodeDb } from "../fixtures/opencode/build.ts";
import { TESTED_VERSIONS } from "../../src/t3/compat.ts";
import { MB, type StateSize } from "../../src/core/stateSize.ts";
import type { DiskReport } from "../../src/ops/tidyPlan.ts";

const HOME = "C:/Users/demo";
const CFG: Config = defaultConfig([
  { id: "claudeAgent", home: "~/.claude", displayName: "Claude", accentColor: null },
  { id: "claude-org", home: "~/.claude-org", displayName: "Org", accentColor: null },
]);

function inst(id: string, home: string | null, extra: Partial<ProviderInstanceInfo> = {}): ProviderInstanceInfo {
  return { instanceId: id, driver: "claudeAgent", homePath: home, displayName: id, accentColor: null, email: null, authStatus: "authenticated", enabled: true, availability: "available", ...extra };
}

const NOW = Date.parse("2026-11-11T12:00:00.000Z");
const DAY_MS = 86_400_000;

/**
 * An injected state-folder reader: `dirs` maps a folder to its regular files and their file times (null: the time cannot
 * be read); a folder's subfolders are the mapped folders right under it. `listed`: the folders whose files were read;
 * `listedDirs`: the folders whose subfolders were read.
 */
function fakeTmpFs(dirs: Record<string, Record<string, number | null>>) {
  const listed: string[] = [];
  const listedDirs: string[] = [];
  const removed: string[] = [];
  const fs: TmpFs = {
    files: async (dir) => { listed.push(dir); return Object.keys(dirs[dir] ?? {}); },
    dirs: async (dir) => { listedDirs.push(dir); return Object.keys(dirs).filter((d) => d !== dir && dirname(d) === dir).map((d) => basename(d)); },
    mtimeMs: async (path) => {
      for (const [d, names] of Object.entries(dirs)) for (const [n, m] of Object.entries(names)) if (join(d, n) === path) return m;
      return null;
    },
    remove: async (path) => { removed.push(path); },
  };
  return { fs, listed, listedDirs, removed };
}

/** A disk report under every limit unless told otherwise (`size` fills the parts; the total is their sum). */
function fakeDisk(over: { size?: Partial<StateSize>; worth?: boolean; over?: boolean; runs?: { bytes: number; remove?: number } | null; journal?: { runs: number; bytesBefore: number; bytesAfter: number } | null } = {}): DiskReport {
  const size: StateSize = { total: 0, journal: 3 * MB, backups: 0, runs: 12 * MB, cache: 20 * MB, logs: MB, t3Sessions: 2 * MB, other: MB, ...over.size };
  size.total = size.journal + size.backups + size.runs + size.cache + size.logs + size.t3Sessions + size.other;
  const runs = over.runs === undefined ? null : over.runs;
  return {
    size, over: over.over ?? over.worth ?? false,
    runs: runs === null ? null : { remove: Array.from({ length: runs.remove ?? 1 }, (_, i) => ({ name: `2026010${i}-000000-aaaa`, bytes: runs.bytes })), bytes: runs.bytes, kept: { young: 0, active: 0, newest: 0, plan: 0, journal: 0, foreign: 0, link: 0 }, others: 0, skipped: null },
    journal: over.journal ? { entries: 10, ...over.journal } : null,
    worth: over.worth ?? false, cacheEviction: null,
  };
}

function fakeDeps(over: Partial<DoctorDeps> & { instances?: ProviderInstanceInfo[]; explicit?: Record<string, unknown> } = {}) {
  const calls: string[] = [];
  const instances = over.instances ?? [
    inst("claudeAgent", "C:\\Users\\demo\\.claude", { email: "alice@example.com" }),
    inst("claude-org", "C:/Users/demo/.claude-org", { email: "bob@corp.example" }),
    { ...inst("codex", null), driver: "codex" },
  ];
  const api = {
    version: "0.1.9-nightly.20261110.4465",
    providerInstances: async () => { calls.push("providerInstances"); return instances.map((i) => ({ ...i })); },
    getConfig: async () => ({ settings: { providerInstances: over.explicit ?? { claudeAgent: { driver: "claudeAgent", config: { homePath: "C:\Users\demo\.claude" } } } }, providers: [] }),
    close: async () => { calls.push("close"); },
  } as unknown as T3Api;
  const deps: DoctorDeps = {
    home: HOME, platform: "win32", env: {}, stateDir: `${HOME}/.t3code-session-manager`, nodeVersion: "22.18.0", now: () => NOW, repair: false, hostname: "h",
    loadConfig: async () => CFG,
    detectAccounts: async () => CFG.accounts,
    stateWritable: async () => null,
    lockInfo: async () => null,
    pidAlive: () => true,
    uptime: () => 30 * 86400,
    readJournal: async () => [],
    journalDamage: async () => 0,
    tmpFs: fakeTmpFs({}).fs,
    disk: async () => fakeDisk(),
    repairMtimes: async () => { calls.push("repair"); return { restored: [], missing: [], failed: [], skippedModified: [], malformed: 0 }; },
    readRuntime: async () => ({ origin: "http://127.0.0.1:3773", port: 3773, serverVersion: "0.1.9-nightly.20261110.4465", pid: 42 }),
    probe: async () => true,
    resolveCli: () => `${HOME}/.t3/bin/t3.cmd`,
    connect: async () => { calls.push("connect"); return api; },
    discover: async () => [
      { home: `${HOME}/.claude`, sources: ["default"], alias: null },
      { home: `${HOME}/.claude-org`, sources: ["folder", "shell-profile"], alias: "claude-org" },
    ],
    findBackupDirs: async () => [],
    findOrphanedQuarantine: async () => [],
    harnesses: async () => [{ id: "claude", available: true }, { id: "codex", available: true }, { id: "pi", available: false }],
    findBin: (n) => (n === "claude" ? "C:/bin/claude.exe" : null),
    binVersion: async () => "2.1.0 (Claude Code)",
    scheduleStatus: async () => ({ kind: "schtasks", installed: true, nextRun: "11/11/2026 12:15:00", detail: "Ready" }),
    readHeartbeat: async () => null,
    packageVersion: "0.3.0",
    pluginState: async () => ({ state: "installed", version: "0.3.0" }),
    ...over,
  };
  return { deps, calls, api };
}

const by = (checks: Check[], id: string) => checks.find((c) => c.id === id);

const IDS = ["node-version", "state-dir", "config", "lock", "pending-mtimes", "journal-damaged-lines", "future-mtimes", "claude-env", "tmp-leftovers", "state-size", "t3-sessions-size", "t3-runtime", "t3-reachable", "t3-version", "t3-cli", "t3-token",
  "instances", "instance-home-drift", "instance-unpinned", "instance-accounts", "refused-copies", "accounts-undiscovered", "backups-present", "quarantine-orphans",
  "harness:claude", "harness:codex", "harness:pi", "t3sm-plugin", "schedule", "sync-watcher", "merge-pending"];

test("all-fake healthy deps: every check ok, one T3 session, closed at the end", async () => {
  const { deps, calls } = fakeDeps();
  const { checks } = await runDoctor(deps);
  assert.deepEqual(checks.map((c) => c.id), IDS);
  const bad = checks.filter((c) => c.status !== "ok");
  assert.deepEqual(bad, []);
  assert.equal(calls.filter((c) => c === "connect").length, 1);
  assert.equal(calls.at(-1), "close");
  assert.match(by(checks, "harness:claude")!.message, /2\.1\.0/);
  assert.match(by(checks, "instance-accounts")!.message, /a\*\*\*@example\.com/);
  assert.ok(!JSON.stringify(checks).includes("alice@"), "emails masked");
  assert.ok(!JSON.stringify(checks).includes("C:/Users/demo"), "paths ~-relative");
});

test("T3 down: t3-reachable fails with the Start-menu fix, dependent checks skip, no session, doctor completes", async () => {
  const { deps, calls } = fakeDeps({ probe: async () => false });
  const { checks } = await runDoctor(deps);
  assert.deepEqual(checks.map((c) => c.id), IDS);
  assert.equal(by(checks, "t3-reachable")!.status, "fail");
  assert.equal(by(checks, "t3-reachable")!.fix, "Open T3 Code from the Start menu");
  for (const id of ["t3-token", "instances", "instance-home-drift", "instance-accounts"]) assert.equal(by(checks, id)!.status, "skip", id);
  assert.ok(!calls.includes("connect"));
  assert.equal(by(checks, "config")!.status, "ok");
});

test("no server-runtime.json: t3-runtime fails, reachable skips", async () => {
  const { deps } = fakeDeps({ readRuntime: async () => null });
  const { checks } = await runDoctor(deps);
  assert.equal(by(checks, "t3-runtime")!.status, "fail");
  assert.equal(by(checks, "t3-runtime")!.fix, "Open T3 Code from the Start menu");
  assert.equal(by(checks, "t3-reachable")!.status, "skip");
});

test("two instances on one home -> instances: fail; account without instance -> warn", async () => {
  const { deps } = fakeDeps({ instances: [inst("claudeAgent", `${HOME}/.claude`), inst("a", `${HOME}/.claude-org`), inst("b", `${HOME}/.claude-org/`)] });
  const { checks } = await runDoctor(deps);
  assert.equal(by(checks, "instances")!.status, "fail");
  assert.match(by(checks, "instances")!.message, /a and b both read ~\/\.claude-org/);
  const { deps: d2 } = fakeDeps({ instances: [inst("claudeAgent", `${HOME}/.claude`)] });
  const c2 = (await runDoctor(d2)).checks;
  assert.equal(by(c2, "instances")!.status, "warn");
  assert.match(by(c2, "instances")!.fix!, /t3sm accounts --apply/);
});

test("claudeAgent reading another home -> instance-home-drift: fail with restart fix (implicit) or the settings fix (explicit entry)", async () => {
  const instances = [inst("claudeAgent", `${HOME}/.claude-org`), inst("claude-org", `${HOME}/.claude-org`)];
  const c = by((await runDoctor(fakeDeps({ instances, explicit: {} }).deps)).checks, "instance-home-drift")!;
  assert.equal(c.status, "fail");
  assert.match(c.message, /~\/\.claude-org/);
  assert.match(c.fix!, /Start menu/);
  const e = by((await runDoctor(fakeDeps({ instances, explicit: { claudeAgent: { driver: "claudeAgent", config: { homePath: `${HOME}/.claude-org` } } } }).deps)).checks, "instance-home-drift")!;
  assert.equal(e.status, "fail");
  assert.match(e.message, /configured to read ~\/\.claude-org/);
  assert.equal(e.fix, "Change it in T3 Code settings (Providers), or run t3sm accounts --apply");
});

test("instance-accounts: shared email and signed-out instance warn; emails masked", async () => {
  const { deps } = fakeDeps({ instances: [
    inst("claudeAgent", `${HOME}/.claude`, { email: "demo@example.com" }),
    inst("claude-org", `${HOME}/.claude-org`, { email: "Demo@Example.com" }),
    inst("x", `${HOME}/.claude-x`, { authStatus: "unauthenticated" }),
  ] });
  const c = by((await runDoctor(deps)).checks, "instance-accounts")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, /share d\*\*\*@example\.com/i);
  assert.match(c.message, /x is signed out/);
  assert.ok(!c.message.toLowerCase().includes("demo@"));
});

test("pending mtime bump -> pending-mtimes: warn with fix; without --repair nothing is restored", async () => {
  const entries: JournalEntry[] = [
    { t: "mtime-bump", runId: "r1", files: [{ path: "C:/x/a.jsonl", atimeMs: 1, mtimeMs: 2, targetMtimeMs: 3 }, { path: "C:/x/b.jsonl", atimeMs: 1, mtimeMs: 2, targetMtimeMs: 3 }] },
    { t: "mtime-restore", runId: "r1", paths: ["c:\\x\\b.jsonl"] },
  ];
  assert.deepEqual(pendingMtimePaths(entries, "win32"), ["C:/x/a.jsonl"]);
  const { deps, calls } = fakeDeps({ readJournal: async () => entries });
  const c = by((await runDoctor(deps)).checks, "pending-mtimes")!;
  assert.equal(c.status, "warn");
  assert.equal(c.fix, "Run any t3sm command that writes, or t3sm doctor --repair");
  assert.ok(!calls.includes("repair"));
});

test("--repair runs recoverPendingMtimes (via repairMtimes) and reports it; lock held -> warn", async () => {
  const entries: JournalEntry[] = [{ t: "mtime-bump", runId: "r1", files: [{ path: "C:/x/a.jsonl", atimeMs: 1, mtimeMs: 2, targetMtimeMs: 3 }] }];
  const { deps, calls } = fakeDeps({ repair: true, readJournal: async () => entries,
    repairMtimes: async () => { calls.push("repair"); return { restored: ["C:/x/a.jsonl"], missing: [], failed: [], skippedModified: [], malformed: 0 }; } });
  const c = by((await runDoctor(deps)).checks, "pending-mtimes")!;
  assert.ok(calls.includes("repair"));
  assert.equal(c.status, "ok");
  assert.match(c.message, /restored 1/);
  const { deps: d2 } = fakeDeps({ repair: true, readJournal: async () => entries, repairMtimes: async () => null });
  assert.equal(by((await runDoctor(d2)).checks, "pending-mtimes")!.status, "warn");
});

test("a throwing or hanging non-critical check is a warn (never a false FAIL); the others continue", async () => {
  const { deps } = fakeDeps({ lockInfo: async () => { throw new Error("boom"); }, findBackupDirs: () => new Promise(() => {}), timeoutMs: 50 });
  const { checks } = await runDoctor(deps);
  assert.deepEqual(checks.map((c) => c.id), IDS);
  assert.deepEqual([by(checks, "lock")!.status, by(checks, "lock")!.message], ["warn", "boom"]);
  assert.equal(by(checks, "backups-present")!.status, "warn");
  assert.match(by(checks, "backups-present")!.message, /did not finish within 0\.05 s/);
  assert.equal(by(checks, "quarantine-orphans")!.status, "ok");
  assert.ok(!checks.some((c) => c.status === "fail"));
});

test("every non-critical check that hangs on a large home times out into a warn; critical ones still FAIL", async () => {
  const hang = () => new Promise<never>(() => {});
  const { deps } = fakeDeps({
    timeoutMs: 40,
    checkTimeoutsMs: { "future-mtimes": 40, harnesses: 40 },
    findBackupDirs: hang, findOrphanedQuarantine: hang, discover: hang, mergePending: hang, scheduleStatus: hang,
    readHeartbeat: hang, readJournal: hang, futureMtimes: hang,
  });
  deps.harnesses = async () => [{ id: "claude", available: true }];
  deps.binVersion = hang;
  const { checks } = await runDoctor(deps);
  for (const id of ["backups-present", "quarantine-orphans", "accounts-undiscovered", "merge-pending", "schedule", "sync-watcher", "pending-mtimes", "future-mtimes", "harness:claude"]) {
    assert.equal(by(checks, id)?.status, "warn", id);
  }
  assert.ok(!checks.some((c) => c.status === "fail"), JSON.stringify(checks.filter((c) => c.status === "fail")));
  const h = fakeDeps({ timeoutMs: 40, checkTimeoutsMs: { harnesses: 40 }, harnesses: hang });
  const hc = (await runDoctor(h.deps)).checks;
  assert.equal(by(hc, "harnesses")?.status, "warn");
  const crit = fakeDeps({ timeoutMs: 40, stateWritable: hang, probe: hang });
  const cc = (await runDoctor(crit.deps)).checks;
  assert.equal(by(cc, "state-dir")!.status, "fail");
  assert.equal(by(cc, "t3-reachable")!.status, "fail");
});

test("future-mtimes: its own budget (default 45 s); a slow walker degrades to a warn with the count so far and is stopped", async () => {
  const { CHECK_TIMEOUTS_MS } = await import("../../src/ops/doctor.ts");
  assert.equal(CHECK_TIMEOUTS_MS["future-mtimes"], 45_000);
  let stopped = false;
  // The first 4 files arrive through microtasks only and the walk then waits on a gate, so how many files were checked
  // when the 60 ms budget fires does not depend on timer resolution or machine load (it used to count on three
  // setTimeout(0) hops fitting in 60 ms).
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  async function* slow() {
    try {
      for (let i = 0; ; i++) {
        yield { path: `C:/Users/demo/.claude/projects/p/${i}.jsonl`, mtimeMs: NOW - DAY_MS };
        if (i < 3) await Promise.resolve();
        else await gate;
      }
    } finally { stopped = true; }
  }
  const { deps } = fakeDeps({ checkTimeoutsMs: { "future-mtimes": 60 }, futureMtimes: () => slow() });
  const c = by((await runDoctor(deps)).checks, "future-mtimes")!;
  assert.equal(c.status, "warn");
  assert.equal(c.message, "could not finish checking file times in 0.06 s (4 files checked, none in the future so far)");
  assert.equal(stopped, false, "still waiting on the gate");
  release(); // the walk resumes, hands the consumer one more file, which sees the stop flag and ends it
  await new Promise((r) => setImmediate(r));
  assert.equal(stopped, true, "the walk is stopped, not left running");
});

test("future-mtimes: a walker slower than the default per-check budget still finishes inside its own; one found before the budget is named", async () => {
  async function* walk(n: number, delay: number, future: number) {
    for (let i = 0; i < n; i++) {
      await new Promise((r) => setTimeout(r, delay));
      yield { path: `C:/Users/demo/.claude/projects/p/${i}.jsonl`, mtimeMs: i === future ? NOW + DAY_MS : NOW - DAY_MS };
    }
  }
  const ok = by((await runDoctor(fakeDeps({ timeoutMs: 30, checkTimeoutsMs: { "future-mtimes": 5000 }, futureMtimes: () => walk(5, 20, -1) }).deps)).checks, "future-mtimes")!;
  assert.deepEqual([ok.status, ok.message], ["ok", "no transcript has a file time in the future (5 files checked)"]);
  // Two files through microtasks only (no timer racing the 50 ms budget), then a walk that never ends.
  async function* thenHang() {
    for (let i = 0; i < 2; i++) {
      await Promise.resolve();
      yield { path: `C:/Users/demo/.claude/projects/p/${i}.jsonl`, mtimeMs: i === 1 ? NOW + DAY_MS : NOW - DAY_MS };
    }
    await new Promise(() => {});
  }
  const part = by((await runDoctor(fakeDeps({ checkTimeoutsMs: { "future-mtimes": 50 }, futureMtimes: () => thenHang() }).deps)).checks, "future-mtimes")!;
  assert.equal(part.status, "warn");
  assert.match(part.message, /^could not finish checking file times in 0\.05 s \(2 files checked; 1 transcript in the future so far: ~\/\.claude\/projects\/p\/1\.jsonl\)/);
});

test("connect timing out still closes the late session", async () => {
  const { deps, calls, api } = fakeDeps({ timeoutMs: 30 });
  const late = deferred<T3Api>(); // arrives only after doctor has finished
  deps.connect = () => late.promise.then((a) => { calls.push("connect"); return a; });
  const { checks } = await runDoctor(deps);
  assert.equal(by(checks, "t3-token")!.status, "fail");
  assert.ok(!calls.includes("close"), "doctor does not wait for the late connect");
  late.resolve(api);
  assert.ok(await until(() => calls.includes("close")), "late session revoked when it arrives");
});

/** Resolves with "done" when p settles within ms, else "hung"; the guard timer is cleared either way. */
const within = async <T>(p: Promise<T>, ms: number): Promise<"done" | "hung"> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p.then(() => "done" as const), new Promise<"hung">((r) => { timer = setTimeout(() => r("hung"), ms); })]);
  } finally { clearTimeout(timer); }
};

test("I1: a connect that never settles does not hang doctor (bounded by the per-check timeout)", async () => {
  const { deps } = fakeDeps({ timeoutMs: 50, connect: () => new Promise(() => {}) });
  const p = runDoctor(deps);
  assert.equal(await within(p, 2000), "done");
  const { checks } = await p;
  assert.equal(by(checks, "t3-token")!.status, "fail");
  assert.match(by(checks, "t3-token")!.message, /did not finish within 0\.05 s/);
  assert.equal(by(checks, "instances")!.status, "skip");
});

test("I1: closing an open session is bounded (closeTimeoutMs) when close() never settles", async () => {
  const { deps, api } = fakeDeps({ closeTimeoutMs: 50 });
  (api as unknown as { close: () => Promise<void> }).close = () => new Promise(() => {});
  assert.equal(await within(runDoctor(deps), 2000), "done");
});

test("I2: Ctrl+C while the T3 session is open closes it (bounded) and exits 130; listeners removed afterwards", async () => {
  const { EventEmitter } = await import("node:events");
  const signals = new EventEmitter();
  const exits: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { deps, calls, api } = fakeDeps({ signals, exit: (code: number) => { exits.push(code); } });
  (api as unknown as { providerInstances: () => Promise<ProviderInstanceInfo[]> }).providerInstances = async () => {
    assert.equal(signals.listenerCount("SIGINT"), 1, "handler installed while the session is open");
    assert.equal(signals.listenerCount("SIGTERM"), 1);
    signals.emit("SIGINT");
    await until(() => exits.length > 0);
    release();
    return [inst("claudeAgent", `${HOME}/.claude`)];
  };
  const p = runDoctor(deps);
  await gate;
  await p;
  assert.deepEqual(exits, [130]);
  assert.equal(calls.filter((c) => c === "close").length, 1, "closed once");
  assert.equal(signals.listenerCount("SIGINT"), 0);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
});

test("I2: no signal listener when T3 is down (no session)", async () => {
  const { EventEmitter } = await import("node:events");
  const signals = new EventEmitter();
  let max = 0;
  const { deps } = fakeDeps({ signals, probe: async () => { max = Math.max(max, signals.listenerCount("SIGINT")); return false; } });
  await runDoctor(deps);
  assert.equal(signals.listenerCount("SIGINT"), 0);
  assert.equal(max, 0);
});

test("M3: lock message names no host for this machine, 'another machine' otherwise", async () => {
  const lock = (hostname: string) => async () => ({ pid: 4242, startedAt: "2026-11-11T11:00:00.000Z", hostname, ageMs: 60_000, uptimeSec: null });
  const same = by((await runDoctor(fakeDeps({ hostname: "here", lockInfo: lock("here") }).deps)).checks, "lock")!;
  assert.ok(!same.message.includes("here"), same.message);
  assert.match(same.message, /pid 4242/);
  const other = by((await runDoctor(fakeDeps({ hostname: "here", lockInfo: lock("there") }).deps)).checks, "lock")!;
  assert.match(other.message, /another machine/);
  assert.ok(!other.message.includes("there"));
});

test("M4: t3-cli fail; config invalid -> fail, missing -> ok; backups-present warn; rejected connect -> t3-token fail", async () => {
  const { ConfigError } = await import("../../src/core/config.ts");
  const c1 = (await runDoctor(fakeDeps({ resolveCli: () => null }).deps)).checks;
  assert.equal(by(c1, "t3-cli")!.status, "fail");
  assert.match(by(c1, "t3-cli")!.fix!, /~\/\.t3\/bin/);
  assert.equal(by(c1, "t3-token")!.status, "skip");
  const c2 = (await runDoctor(fakeDeps({ loadConfig: async () => { throw new ConfigError("C:/Users/demo/.t3code-session-manager/config.json: invalid JSON (Unexpected token)."); } }).deps)).checks;
  assert.equal(by(c2, "config")!.status, "fail");
  assert.match(by(c2, "config")!.message, /invalid JSON/);
  assert.match(by(c2, "config")!.fix!, /accounts --init/);
  const c3 = (await runDoctor(fakeDeps({ loadConfig: async () => null }).deps)).checks;
  assert.equal(by(c3, "config")!.status, "ok");
  assert.match(by(c3, "config")!.message, /no config\.json yet/);
  const c4 = (await runDoctor(fakeDeps({ findBackupDirs: async (h: string) => (h.endsWith(".claude") ? [`${h}/projects/.bak-1`, `${h}/projects/x.bak`] : []) }).deps)).checks;
  assert.equal(by(c4, "backups-present")!.status, "warn");
  assert.match(by(c4, "backups-present")!.message, /2 backup folders .*~\/\.claude: 2/);
  assert.equal(by(c4, "backups-present")!.fix, "Run t3sm quarantine (reversible)");
  const { T3AuthError } = await import("../../src/t3/errors.ts");
  const c5 = (await runDoctor(fakeDeps({ connect: async () => { throw new T3AuthError("websocket ticket refused (HTTP 403)"); } }).deps)).checks;
  assert.equal(by(c5, "t3-token")!.status, "fail");
  assert.match(by(c5, "t3-token")!.message, /websocket ticket refused/);
  assert.equal(by(c5, "instances")!.status, "skip");
});

test("M4: instance-accounts warns on an unavailable instance and when T3 has no Claude instance", async () => {
  const c1 = by((await runDoctor(fakeDeps({ instances: [inst("claudeAgent", `${HOME}/.claude`, { email: "a@x.com" }), inst("claude-org", `${HOME}/.claude-org`, { availability: "unavailable" })] }).deps)).checks, "instance-accounts")!;
  assert.equal(c1.status, "warn");
  assert.match(c1.message, /^Org is unavailable/, "the account by its display name");
  assert.doesNotMatch(c1.message, /claude-org|claudeAgent/, "never the raw account id when the account has a name");
  const c2 = by((await runDoctor(fakeDeps({ instances: [{ ...inst("codex", null), driver: "codex" }] }).deps)).checks, "instance-accounts")!;
  assert.equal(c2.status, "warn");
  assert.equal(c2.message, "T3 Code has no Claude instance");
});

test("doctor masks an account whose display name is an email (Claude accounts and t3sm plugin checks)", async () => {
  const cfg = defaultConfig([{ id: "claudeAgent", home: "~/.claude", displayName: "demouser@example.com", accentColor: null }]);
  const r = await runDoctor(fakeDeps({ loadConfig: async () => cfg, instances: [inst("claudeAgent", `${HOME}/.claude`, { availability: "unavailable" })], pluginState: async () => ({ state: "missing" }) }).deps);
  for (const id of ["instance-accounts", "t3sm-plugin"]) {
    const c = by(r.checks, id)!;
    assert.match(c.message, /d\*\*\*@example\.com/, id);
    assert.doesNotMatch(JSON.stringify(c), /demouser/, `${id}: never the unmasked email, --json included`);
  }
});

test("doctor's last scrub drops invisible characters before it masks, so a hidden one cannot shield an email", async () => {
  const { ConfigError } = await import("../../src/core/config.ts");
  const r = await runDoctor(fakeDeps({ loadConfig: async () => { throw new ConfigError("config.json: owner demo\u200Buser@example.com is not valid"); } }).deps);
  const c = by(r.checks, "config")!;
  assert.match(c.message, /d\*\*\*@example\.com/);
  assert.doesNotMatch(JSON.stringify(c), /user@|\u200b/i);
});

test("doctor tells apart two Claude accounts with the same display name by their id", async () => {
  const cfg = defaultConfig([
    { id: "claudeAgent", home: "~/.claude", displayName: "Claude", accentColor: null },
    { id: "claude-org", home: "~/.claude-org", displayName: "Claude", accentColor: null },
  ]);
  const c = by((await runDoctor(fakeDeps({ loadConfig: async () => cfg, instances: [inst("claudeAgent", `${HOME}/.claude`, { email: "a@x.com" }), inst("claude-org", `${HOME}/.claude-org`, { availability: "unavailable" })] }).deps)).checks, "instance-accounts")!;
  assert.match(c.message, /^Claude \(claude-org\) is unavailable/);
  assert.match(c.message, /Claude \(claudeAgent\) a\*\*\*@x\.com/);
});

test("M4: schedule warns when the installed command points at paths that no longer exist", async () => {
  const c = by((await runDoctor(fakeDeps({ scheduleStatus: async () => ({ kind: "schtasks", installed: true, nextRun: null, detail: "Ready", missing: [`${HOME}/old/bin/t3sm.mjs`] }) }).deps)).checks, "schedule")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, /~\/old\/bin\/t3sm\.mjs, which no longer exists/);
  assert.equal(c.fix, "Run t3sm schedule install again from the current t3sm");
});

test("M2 (Task 21): a table of checks (symbol, check, result), each problem in full with what to do, the verdict as a panel (snapshot)", async () => {
  const { renderDoctor } = await import("../../src/cli/commands/doctor.ts");
  const { makeCliUi } = await import("../../src/cli/ui.ts");
  const { assertSnapshot } = await import("../ui/snapshot.ts");
  const checks: Check[] = [
    { id: "node-version", status: "ok", message: "Node 24.11.1" },
    { id: "t3-reachable", status: "fail", message: "T3 Code is not answering at http://127.0.0.1:3773 and every check that needs it was skipped for that reason", fix: "Open T3 Code from the Start menu, wait until its window shows your projects, then run t3sm doctor again" },
    { id: "t3-token", status: "skip", message: "needs a running T3 Code" },
  ];
  for (const unicode of [false, true]) {
    const out = renderDoctor(checks, makeCliUi({ color: 0, unicode, isTTY: false, columns: 80 }, "en"));
    for (const l of out.split("\n")) assert.ok(l.length <= 80, l);
    assertSnapshot(`doctor/m2-80-${unicode ? "u" : "a"}`, out);
  }
  const ascii = renderDoctor(checks, makeCliUi({ color: 0, unicode: false, isTTY: false, columns: 80 }, "en"));
  assert.match(ascii, /^x  T3 Code running  see below$/m, "the check's name, never its id; the message once, below");
  assert.equal(ascii.split("T3 Code is not answering").length, 2, "never twice");
  assert.match(ascii, /^  What to do: Open T3 Code from the Start menu, wait until its window shows your$/m, "the fix in full");
  assert.match(ascii, /^\+- x 1 problem to fix -+\+$/m, "the verdict is a panel");
});

test("lock: taken before the last restart (uptime now below the lock's) -> ok (taken over next run) even with a live pid; held long -> fix names the lock file, never ending a process", async () => {
  const before = fakeDeps({
    lockInfo: async () => ({ pid: 4242, startedAt: "2026-11-08T12:00:00.000Z", hostname: "h", ageMs: 3 * 86400_000, uptimeSec: 500_000 }),
    pidAlive: () => true, uptime: () => 3600,
  });
  const c1 = by((await runDoctor(before.deps)).checks, "lock")!;
  assert.equal(c1.status, "ok");
  assert.match(c1.message, /before the last restart/);
  // Same boot: an old-looking startedAt (wall clock stepped) is judged by its pid, not by the boot.
  const stepped = fakeDeps({
    lockInfo: async () => ({ pid: 4242, startedAt: "2016-11-08T12:00:00.000Z", hostname: "h", ageMs: 60_000, uptimeSec: 3000 }),
    pidAlive: () => true, uptime: () => 3600,
  });
  assert.match(by((await runDoctor(stepped.deps)).checks, "lock")!.message, /held by pid 4242/);
  const held = fakeDeps({
    lockInfo: async () => ({ pid: 4242, startedAt: "2026-11-11T04:00:00.000Z", hostname: "h", ageMs: 8 * 3600_000, uptimeSec: null }),
    pidAlive: () => true, uptime: () => 1,
  });
  const c2 = by((await runDoctor(held.deps)).checks, "lock")!;
  assert.equal(c2.status, "warn");
  assert.match(c2.fix!, /^If no t3sm command is running, delete .*lock$/);
  assert.doesNotMatch(c2.fix!, /end it|kill/i);
});

test("lock held > 6 h -> warn naming the pid; versions; claude-env; node; state-dir; watcher; harness without instance", async () => {
  const { deps } = fakeDeps({
    lockInfo: async () => ({ pid: 4242, startedAt: "2026-11-11T04:00:00.000Z", hostname: "h", ageMs: 8 * 3600_000, uptimeSec: null }),
    env: { CLAUDE_CONFIG_DIR: "C:\\Users\\demo\\.claude-org" },
    nodeVersion: "22.17.1",
    stateWritable: async () => "EACCES",
    readRuntime: async () => ({ origin: "http://127.0.0.1:3773", port: 3773, serverVersion: "0.2.0", pid: 1 }),
    readHeartbeat: async () => ({ pid: 77, startedAt: "2026-11-11T08:00:00.000Z", lastCycleAt: "2026-11-11T09:00:00.000Z", lastResult: null, nextCycleAt: "2026-11-11T09:15:00.000Z" }),
    instances: [inst("claudeAgent", `${HOME}/.claude`), inst("claude-org", `${HOME}/.claude-org`)],
    harnesses: async () => [{ id: "claude", available: true }, { id: "codex", available: true }, { id: "pi", available: true }],
  });
  const { checks } = await runDoctor(deps);
  assert.equal(by(checks, "lock")!.status, "warn");
  assert.match(by(checks, "lock")!.message, /4242/);
  assert.equal(by(checks, "t3-version")!.status, "warn");
  assert.match(by(checks, "t3-version")!.message, /has not been tested with t3sm.*proceeds/);
  assert.equal(by(checks, "claude-env")!.status, "warn");
  assert.equal(by(checks, "claude-env")!.message, "T3 Code started from this shell would read ~/.claude-org as its default account");
  assert.equal(by(checks, "node-version")!.status, "fail");
  assert.equal(by(checks, "state-dir")!.status, "fail");
  assert.equal(by(checks, "sync-watcher")!.status, "warn");
  assert.equal(by(checks, "harness:codex")!.status, "warn");
  assert.equal(by(checks, "harness:codex")!.message, "sessions found but T3 Code has no codex instance; they will be skipped");
  assert.equal(by(checks, "harness:pi")!.status, "warn");
});

test("same-minor T3 version warns with the same wording as any untested version; accounts-undiscovered and quarantine-orphans warn", async () => {
  const { deps } = fakeDeps({
    readRuntime: async () => ({ origin: "http://127.0.0.1:3773", port: 3773, serverVersion: "0.1.9-nightly.20261111.4515", pid: 1 }),
    discover: async () => [{ home: `${HOME}/.claude`, sources: ["default"], alias: null }, { home: "D:/accts/work", sources: ["shell-profile"], alias: "cw" }],
    findOrphanedQuarantine: async () => [{ accountHome: `${HOME}/.claude`, path: `${HOME}/.claude/session-manager-quarantine/backups/x`, kind: "backup" }],
  });
  const { checks } = await runDoctor(deps);
  assert.equal(by(checks, "t3-version")!.status, "warn");
  assert.equal(by(checks, "t3-version")!.message, `0.1.9-nightly.20261111.4515 has not been tested with t3sm (tested: ${TESTED_VERSIONS.join(", ")}); t3sm proceeds with a warning`);
  assert.equal(by(checks, "t3-version")!.fix, "Nothing is required; every change is journaled and can be undone with t3sm rollback. Pass --allow-untested to hide the warning");
  const u = by(checks, "accounts-undiscovered")!;
  assert.equal(u.status, "warn");
  assert.match(u.message, /D:\/accts\/work \(shell-profile \(cw\)\)/);
  assert.equal(by(checks, "quarantine-orphans")!.status, "warn");
});

test("maskEmail", () => {
  assert.equal(maskEmail("demo@example.com"), "d***@example.com");
  assert.equal(maskEmail("x"), "***");
});

// ---- CLI ----
const temps: string[] = [];
after(() => { for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

function cliIo(env: NodeJS.ProcessEnv, tty = false) {
  const out: string[] = [], err: string[] = [];
  const io: Io = { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), isTTY: tty, prompt: async () => "", env };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

test("doctor CLI: the table, what to do under each problem, the verdict panel, exit 1 on fail; --json prints the checks", async () => {
  const { deps } = fakeDeps({ probe: async () => false });
  const c = cliIo({ TERM: "dumb", LANG: "en_US.UTF-8" }); // ASCII symbols, no colour
  assert.equal(await doctorCommand([], c.io, { deps }), 1);
  const o = c.out();
  assert.match(o, /^x\s+T3 Code running\s+/m);
  assert.match(o, /^v\s+Node\s+Node /m);
  assert.match(o, /\n  What to do: Open T3 Code from the Start menu\n/);
  assert.match(o, /^\| Fix the items marked x, then run t3sm doctor again\. +\|$/m);
  assert.match(o, /^\+- x 1 problem to fix -+\+$/m);
  assert.ok(!o.includes("✓") && !o.includes("\x1b["), "ASCII and no colour on a dumb terminal");
  const j = cliIo({});
  assert.equal(await doctorCommand(["--json"], j.io, { deps }), 1);
  const parsed = JSON.parse(j.out());
  assert.ok(Array.isArray(parsed) && parsed.some((x: Check) => x.id === "t3-reachable" && x.status === "fail"));
  const ok = cliIo({ WT_SESSION: "1", LANG: "en_US.UTF-8" }, true);
  assert.equal(await doctorCommand([], ok.io, { deps: fakeDeps().deps }), 0);
  assert.match(ok.out(), /✓/);
  assert.match(ok.out(), /Ready/);
  assert.match(ok.out(), /Next: t3sm plan/);
  const w = cliIo({ LANG: "en_US.UTF-8" });
  assert.equal(await doctorCommand([], w.io, { deps: fakeDeps({ env: { CLAUDE_CONFIG_DIR: "C:/x" } }).deps }), 0);
  assert.match(w.out(), /Ready, with 1 warning/);
  const nc = cliIo({ NO_COLOR: "1" }, true);
  await doctorCommand([], nc.io, { deps: fakeDeps().deps });
  assert.ok(!nc.out().includes("\x1b["));
  const bad = cliIo({});
  assert.equal(await doctorCommand(["--bogus"], bad.io, { deps }), 2);
});

test("doctor with default deps on a temp home: writes nothing; --repair restores a pending mtime under the lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "t3sm-doc-"));
  temps.push(root);
  const home = join(root, "home");
  mkdirSync(join(home, ".claude", "projects"), { recursive: true });
  const state = join(root, "state");
  const file = join(home, ".claude", "projects", "a.jsonl");
  writeFileSync(file, "{}\n");
  const orig = Date.parse("2026-01-01T00:00:00Z");
  const bumped = Date.parse("2026-11-01T00:00:00Z");
  utimesSync(file, orig / 1000, bumped / 1000);
  const offline = { readRuntime: async () => null, harnesses: async () => [], findBin: () => null, scheduleStatus: async () => ({ kind: "schtasks", installed: false, nextRun: null, detail: null }) };
  const env = { T3SM_HOME: state };
  const c = cliIo(env);
  await doctorCommand([], c.io, { home, overrides: offline });
  assert.equal(existsSync(state), false, "doctor writes nothing");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "journal.jsonl"), JSON.stringify({ t: "mtime-bump", runId: "r1", files: [{ path: file, atimeMs: orig, mtimeMs: orig, targetMtimeMs: bumped }] }) + "\n");
  const c2 = cliIo(env);
  await doctorCommand(["--json"], c2.io, { home, overrides: offline });
  assert.equal(JSON.parse(c2.out()).find((x: Check) => x.id === "pending-mtimes").status, "warn");
  assert.equal(statSync(file).mtimeMs, bumped, "no repair without --repair");
  const c3 = cliIo(env);
  await doctorCommand(["--repair", "--json"], c3.io, { home, overrides: offline });
  assert.equal(JSON.parse(c3.out()).find((x: Check) => x.id === "pending-mtimes").status, "ok");
  assert.equal(Math.round(statSync(file).mtimeMs), orig);
  assert.equal(existsSync(join(state, "lock")), false, "lock released");
  void defaultDoctorDeps;
});

test("harness:opencode warns on a changed storage format or an unreadable db (adapter availability); absent stays ok", async () => {
  const { deps } = fakeDeps({
    harnesses: async () => [
      { id: "claude", available: true },
      { id: "opencode", available: false, problem: "storage format changed: opencode: table part is missing" },
    ],
    findBin: (n) => (n === "opencode" ? "C:/bin/opencode.exe" : null),
    binVersion: async () => "1.20.0",
  });
  const { checks } = await runDoctor(deps);
  const oc = by(checks, "harness:opencode")!;
  assert.equal(oc.status, "warn");
  assert.match(oc.message, /^storage format changed: opencode: table part is missing; opencode 1\.20\.0; its sessions are not converted$/);
  const { deps: d2 } = fakeDeps({ harnesses: async () => [{ id: "opencode", available: false }] });
  assert.equal(by((await runDoctor(d2)).checks, "harness:opencode")!.status, "ok");
});

test("harness:codex: importable natively, convertible (compressed) and skipped counts; no Codex instance matters only for native ones", async () => {
  const codexDeps = (importable: number, convertible: number, skipped: number) => fakeDeps({
    harnesses: async () => [{ id: "codex", available: true, importable, convertible, skipped }],
    findBin: (n) => (n === "codex" ? "C:/bin/codex.exe" : null),
    binVersion: async () => "codex-cli 0.167.0",
  }).deps;
  const all = by((await runDoctor(codexDeps(2, 3, 1))).checks, "harness:codex")!;
  assert.equal(all.status, "ok");
  assert.equal(all.message, "codex-cli 0.167.0 · 2 importable natively, 3 convertible (compressed), 1 skipped");
  const zstOnly = by((await runDoctor(codexDeps(0, 108, 0))).checks, "harness:codex")!;
  assert.equal(zstOnly.status, "ok", "compressed sessions alone are converted: nothing to warn about");
  assert.equal(zstOnly.message, "codex-cli 0.167.0 · 0 importable natively, 108 convertible (compressed), 0 skipped");
});

test("harness:codex: read errors are reported apart from skipped sessions (warn); with T3 reachable, how many are already in T3 (either form)", async () => {
  const { uuidV5 } = await import("../../src/core/uuid.ts");
  const { deps, api } = fakeDeps({
    harnesses: async () => [{ id: "codex", available: true, importable: 1, convertible: 2, skipped: 0, readErrors: 1, sessionIds: ["a", "b", "c"] }],
    findBin: (n) => (n === "codex" ? "C:/bin/codex.exe" : null),
    binVersion: async () => "codex-cli 0.167.0",
  });
  (api as unknown as { listThreads: () => Promise<unknown[]> }).listThreads = async () => [
    { id: "import:codex:a", projectId: "p", instanceId: "codex", archived: false, title: "t" },
    { id: `import:claudeAgent:${uuidV5("codex:b")}`, projectId: "p", instanceId: "claudeAgent", archived: false, title: "t" },
  ];
  const c = by((await runDoctor(deps)).checks, "harness:codex")!;
  assert.equal(c.status, "warn");
  assert.equal(c.message, "codex-cli 0.167.0 · 1 importable natively, 2 convertible (compressed), 0 skipped, 1 read error; 2 already in T3 Code");
  // Both causes named (a file, or a folder t3sm may not open), and what to do.
  assert.equal(c.fix, "Some Codex files or folders could not be read: a file t3sm cannot read or understand, or a folder t3sm is not allowed to open. Check the permissions of Codex's session folders; `t3sm scan` counts them as read errors; `t3sm help convert` explains the files");
  const pt = (await assertWordedInPortuguese(c)).replace(/[│|]/g, " ").replace(/\s+/g, " ");
  assert.match(pt, /Alguns ficheiros ou pastas do Codex não puderam ser lidos: um ficheiro que o t3sm não consegue ler ou perceber, ou uma pasta que o t3sm não tem permissão para abrir\. Verifica as permissões das pastas de sessões do Codex; o t3sm scan conta-os como erros de leitura; o t3sm help convert explica os ficheiros/);
});

test("harness:codex: read errors and a missing Codex instance are both reported (one warn, messages and fixes combined)", async () => {
  const { deps } = fakeDeps({
    instances: [inst("claudeAgent", "C:\\Users\\demo\\.claude", { email: "alice@example.com" }), inst("claude-org", "C:/Users/demo/.claude-org", { email: "bob@corp.example" })],
    harnesses: async () => [{ id: "codex", available: true, importable: 2, convertible: 3, skipped: 0, readErrors: 1 }],
    findBin: (n) => (n === "codex" ? "C:/bin/codex.exe" : null),
    binVersion: async () => "codex-cli 0.167.0",
  });
  const c = by((await runDoctor(deps)).checks, "harness:codex")!;
  assert.equal(c.status, "warn");
  assert.equal(c.message, "codex-cli 0.167.0 · 2 importable natively, 3 convertible (compressed), 0 skipped, 1 read error; T3 Code has no codex instance, so the 2 native sessions will be skipped");
  assert.match(c.fix ?? "", /Enable Codex in T3 Code settings/);
  assert.match(c.fix ?? "", /t3sm scan/);
  // Without read errors: the missing instance alone still warns, with the counts.
  const { deps: d2 } = fakeDeps({
    instances: [inst("claudeAgent", "C:\\Users\\demo\\.claude")],
    harnesses: async () => [{ id: "codex", available: true, importable: 2, convertible: 3, skipped: 0, readErrors: 0 }],
    findBin: (n) => (n === "codex" ? "C:/bin/codex.exe" : null),
    binVersion: async () => "codex-cli 0.167.0",
  });
  const c2 = by((await runDoctor(d2)).checks, "harness:codex")!;
  assert.equal(c2.status, "warn");
  assert.match(c2.message, /; T3 Code has no codex instance, so the 2 native sessions will be skipped$/);
  assert.doesNotMatch(c2.fix ?? "", /t3sm scan/);
});

test("harness:codex: read errors keep the note on why the T3 instance was not checked, and its fix", async () => {
  const { T3AuthError } = await import("../../src/t3/errors.ts");
  const codex = { harnesses: async () => [{ id: "codex" as const, available: true, importable: 2, convertible: 3, skipped: 0, readErrors: 1 }], findBin: (n: string) => (n === "codex" ? "C:/bin/codex.exe" : null), binVersion: async () => "codex-cli 0.167.0" };
  const late = fakeDeps({ ...codex, timeoutMs: 50, closeTimeoutMs: 50 });
  (late.api as unknown as Record<string, unknown>).providerInstances = () => new Promise(() => {});
  const failed = fakeDeps(codex);
  (failed.api as unknown as Record<string, unknown>).providerInstances = async () => { throw new Error("synthetic list failure"); };
  const cases = [
    ["late", late, " (T3 instance not checked: T3 Code did not list its instances in time)", "Run t3sm doctor again; if it persists, restart T3 Code"],
    ["failed", failed, " (T3 instance not checked: T3 Code could not list its instances)", "Run t3sm doctor again; if T3 Code still cannot list its instances, restart it"],
    ["no session", fakeDeps({ ...codex, connect: async () => { throw new T3AuthError("websocket ticket refused (HTTP 403)"); } }), " (T3 instance not checked: no T3 Code session could be opened; see the T3 Code CLI and T3 Code session rows)", "Fix what the T3 Code CLI or T3 Code session row says, then run t3sm doctor again"],
    ["unreachable", fakeDeps({ ...codex, probe: async () => false }), " (T3 instance not checked: T3 Code unreachable)", null],
  ] as const;
  for (const [name, f, note, noteFix] of cases) {
    const c = by((await runDoctor(f.deps)).checks, "harness:codex")!;
    assert.equal(c.status, "warn", name);
    assert.equal(c.message, `codex-cli 0.167.0 · 2 importable natively, 3 convertible (compressed), 0 skipped, 1 read error${note}`, name);
    assert.match(c.fix ?? "", /t3sm scan/, `${name}: the read errors' fix stays`);
    if (noteFix === null) assert.ok(!(c.fix ?? "").includes("t3sm doctor again"), name);
    else assert.ok((c.fix ?? "").endsWith(`. ${noteFix}`), `${name}: ${c.fix}`);
  }
});

test("countCodexSessions reads a warm discovery cache read-only: no file is decompressed again, the cache is not rewritten", async () => {
  const { createCodexAdapter, countCodexSessions } = await import("../../src/sources/codex.ts");
  const home = mkdtempSync(join(tmpdir(), "t3sm-doctor-warm-"));
  try {
    const day = join(home, ".codex", "sessions", "2026", "01", "02");
    mkdirSync(day, { recursive: true });
    const id = "0190aaaa-0000-7000-8000-000000000009";
    const recs = [
      { timestamp: "2026-01-02T00:00:00.000Z", type: "session_meta", payload: { id, cwd: "C:/work/demo" } },
      { timestamp: "2026-01-02T00:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(join(day, `rollout-2026-01-02T00-00-00-${id}.jsonl.zst`), zstdCompressSync(Buffer.from(recs)));
    const env = { home, platform: process.platform, now: Date.now, config: defaultConfig([]), stateDir: join(home, "state"), env: {} };
    for await (const _ of createCodexAdapter().discover(env)) { /* warm the cache (a plan or scan does this) */ }
    const cache = join(home, "state", "cache", "codex-discovery.json");
    const before = statSync(cache).mtimeMs;
    const scans: string[] = [];
    const n = await countCodexSessions(env, createCodexAdapter({ onScan: (p) => scans.push(p) }));
    assert.equal(n.convertible, 1);
    assert.deepEqual(scans, [], "nothing decompressed");
    assert.equal(statSync(cache).mtimeMs, before, "cache not rewritten");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("defaultDoctorDeps().harnesses: Codex sessions classified read-only (native, convertible, skipped incl. unreadable .zst); nothing written", async () => {
  const home = mkdtempSync(join(tmpdir(), "t3sm-doctor-cx-"));
  try {
    const day = join(home, ".codex", "sessions", "2026", "01", "02");
    mkdirSync(day, { recursive: true });
    const rec = (id: string) => [
      { timestamp: "2026-01-02T00:00:00.000Z", type: "session_meta", payload: { id, cwd: "C:/work/demo" } },
      { timestamp: "2026-01-02T00:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } },
      { timestamp: "2026-01-02T00:00:02.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n";
    const id = (n: number) => `0190aaaa-0000-7000-8000-00000000000${n}`;
    writeFileSync(join(day, `rollout-2026-01-02T00-00-00-${id(1)}.jsonl.zst`), "not zstd");
    writeFileSync(join(day, `rollout-2026-01-02T00-00-01-${id(2)}.jsonl.zst`), zstdCompressSync(Buffer.from(rec(id(2)))));
    writeFileSync(join(day, `rollout-2026-01-02T00-00-02-${id(3)}.jsonl`), rec(id(3)));
    writeFileSync(join(day, `rollout-2026-01-02T00-00-03-${id(4)}.jsonl`), "{}\n");
    const state = join(home, "state");
    const deps = defaultDoctorDeps({ home, env: { T3SM_HOME: state }, platform: process.platform } as never);
    const cx = (await deps.harnesses(defaultConfig([]))).find((h) => h.id === "codex")!;
    assert.equal(cx.available, true);
    // The unreadable .zst is a read error, not a skipped session; the plain one without an id is skipped.
    assert.deepEqual([cx.importable, cx.convertible, cx.skipped, cx.readErrors], [1, 1, 1, 1]);
    assert.deepEqual(cx.sessionIds?.toSorted(), [id(2), id(3)]);
    assert.ok(!existsSync(state), "doctor writes nothing");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("defaultDoctorDeps().harnesses: an unreadable OpenCode db -> problem; read-only (no snapshot left in the state dir)", async () => {
  const home = mkdtempSync(join(tmpdir(), "t3sm-doctor-oc-"));
  try {
    mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
    writeFileSync(join(home, ".local", "share", "opencode", "opencode.db"), "not a database ".repeat(100));
    const state = join(home, "state");
    const deps = defaultDoctorDeps({ home, env: { T3SM_HOME: state }, platform: process.platform } as never);
    const list = await deps.harnesses(defaultConfig([]));
    const oc = list.find((h) => h.id === "opencode")!;
    assert.equal(oc.available, false);
    assert.match(oc.problem ?? "", /^present but unreadable: /);
    assert.ok(!existsSync(join(state, "cache", "opencode")), "doctor leaves no persistent snapshot");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("merge-pending: warns with the cached count of sessions continued in a terminal; ok when none or not counted", async () => {
  const warn = by((await runDoctor(fakeDeps({ mergePending: async () => ({ count: 2, orphaned: 0, at: "2026-11-11T10:00:00.000Z" }) }).deps)).checks, "merge-pending")!;
  assert.equal(warn.status, "warn");
  assert.match(warn.message, /2 sessions continued in a terminal/);
  assert.match(warn.fix!, /t3sm merge/);
  assert.equal(by((await runDoctor(fakeDeps({ mergePending: async () => ({ count: 0, orphaned: 0, at: "x" }) }).deps)).checks, "merge-pending")!.status, "ok");
  assert.equal(by((await runDoctor(fakeDeps({ mergePending: async () => null }).deps)).checks, "merge-pending")!.status, "ok");
});

test("defaultDoctorDeps().harnesses: OpenCode schema drift (a required table missing) -> storage format changed; nothing left in the state dir", async () => {
  const home = mkdtempSync(join(tmpdir(), "t3sm-doctor-oc-"));
  try {
    mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
    buildOpenCodeDb(join(home, ".local", "share", "opencode", "opencode.db"), { ddl: OPENCODE_1_19_DDL.filter((s) => !/TABLE `part`/.test(s) && !/ON `part`/.test(s)) });
    const state = join(home, "state");
    const deps = defaultDoctorDeps({ home, env: { T3SM_HOME: state }, platform: process.platform } as never);
    const oc = (await deps.harnesses(defaultConfig([]))).find((h) => h.id === "opencode")!;
    assert.equal(oc.available, false);
    assert.match(oc.problem ?? "", /^storage format changed: opencode: table part is missing/);
    assert.ok(!existsSync(join(state, "cache", "opencode")));
    const { deps: d } = fakeDeps({ harnesses: async () => [{ id: "opencode", available: false, problem: oc.problem }] });
    assert.equal(by((await runDoctor(d)).checks, "harness:opencode")!.status, "warn");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("merge-pending: sessions with terminal work on a side branch are a warning even with nothing to merge", async () => {
  const c = by((await runDoctor(fakeDeps({ mergePending: async () => ({ count: 0, orphaned: 1, at: "x" }) }).deps)).checks, "merge-pending")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, /1 session has terminal work on a side branch that T3 Code cannot show/);
  assert.match(c.fix!, /claude --resume/);
});

test("instance-unpinned: T3's default Claude instance without an explicit home -> warn, fix `t3sm accounts --apply`", async () => {
  const { deps } = fakeDeps({ explicit: {} });
  const c = by((await runDoctor(deps)).checks, "instance-unpinned")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, /claudeAgent/);
  assert.equal(c.fix, "Run t3sm accounts --apply");
});

test("B13: future-mtimes lists transcripts more than 10 minutes ahead that are not in a pending journal entry", async () => {
  const pending = "C:/Users/demo/.claude/projects/C--w/p.jsonl";
  const { deps } = fakeDeps({
    futureMtimes: async () => [
      { path: pending, mtimeMs: NOW + DAY_MS }, { path: "C:/Users/demo/.claude/projects/C--w/x.jsonl", mtimeMs: NOW + 2 * DAY_MS },
      { path: "C:/Users/demo/.claude/projects/C--w/soon.jsonl", mtimeMs: NOW + 60_000 },
    ],
    readJournal: async () => [{ t: "mtime-bump", runId: "r", files: [{ path: pending, atimeMs: 1, mtimeMs: 1, targetMtimeMs: NOW + DAY_MS }] }],
  });
  const c = by((await runDoctor(deps)).checks, "future-mtimes")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, /^1 transcript has a file time more than 10 minutes in the future/);
  assert.match(c.message, /x\.jsonl/);
  const ok = by((await runDoctor(fakeDeps().deps)).checks, "future-mtimes")!;
  assert.equal(ok.status, "ok");
});

test("defaultDoctorDeps().futureMtimes: stat-only walk (no transcript opened), warm-cache suspects first, nothing written", async () => {
  const root = mkdtempSync(join(tmpdir(), "t3sm-doc-fm-"));
  temps.push(root);
  const home = join(root, "home");
  const proj = join(home, ".claude", "projects", "C--w");
  mkdirSync(proj, { recursive: true });
  const a = join(proj, "a.jsonl"), b = join(proj, "b.jsonl");
  writeFileSync(a, "{}\n");
  writeFileSync(b, "{}\n");
  const future = Date.now() + 5 * DAY_MS;
  utimesSync(b, future / 1000, future / 1000);
  const state = join(root, "state");
  const cfg = defaultConfig([{ id: "claudeAgent", home: join(home, ".claude"), displayName: "Claude", accentColor: null }]);
  const collect = async () => {
    const d = defaultDoctorDeps({ home, env: { T3SM_HOME: state }, repair: false, platform: process.platform });
    const out: { path: string; mtimeMs: number }[] = [];
    for await (const f of await d.futureMtimes!(cfg)) out.push(f);
    return out;
  };
  const cold = await collect();
  assert.deepEqual(cold.map((f) => f.path).sort(), [a, b].sort());
  assert.equal(Math.round(cold.find((f) => f.path === b)!.mtimeMs / 1000), Math.round(future / 1000));
  assert.equal(existsSync(state), false, "nothing written");
  // Warm: the discovery cache already recorded b in the future -> it is checked first (re-stat), and not twice.
  mkdirSync(join(state, "cache"), { recursive: true });
  writeFileSync(join(state, "cache", "claude-discovery.json"), JSON.stringify({ version: 3, entries: { [a]: { size: 3, mtimeMs: 1, result: {} }, [b]: { size: 3, mtimeMs: future, result: {} } } }));
  const warm = await collect();
  assert.equal(warm[0]!.path, b);
  assert.equal(warm.length, 2);
});

test("t3sm-plugin: one line per configured account (installed / outdated / missing); read-only, never a fail", async () => {
  const seen: string[] = [];
  const states: Record<string, { state: "installed"; version: string } | { state: "outdated"; version: string } | { state: "missing" }> = {
    [`${HOME}/.claude`]: { state: "installed", version: "0.3.0" },
    [`${HOME}/.claude-org`]: { state: "missing" },
  };
  const c = by((await runDoctor(fakeDeps({ pluginState: async (h) => { seen.push(h); return states[h]!; } }).deps)).checks, "t3sm-plugin")!;
  assert.equal(c.status, "ok", "an optional plugin that is missing is not a warning");
  assert.match(c.message, /^Claude: installed \(0\.3\.0\)/, "each account by its display name");
  assert.match(c.message, /Org: not installed/);
  assert.doesNotMatch(c.message, /claude-org|claudeAgent/, "never the raw account id when the account has a name");
  assert.deepEqual(seen.sort(), [`${HOME}/.claude`, `${HOME}/.claude-org`].sort());

  states[`${HOME}/.claude-org`] = { state: "outdated", version: "0.2.1" };
  const w = by((await runDoctor(fakeDeps({ pluginState: async (h) => states[h]! }).deps)).checks, "t3sm-plugin")!;
  assert.equal(w.status, "warn");
  assert.match(w.message, /Org: outdated: 0\.2\.1 installed, this t3sm is 0\.3\.0/);
  assert.match(w.fix ?? "", /claude plugin update t3sm@t3code-session-manager/);
});

test("t3sm-plugin: without the reader the check is skipped, and a throwing reader is a warn, not a crash", async () => {
  const none = by((await runDoctor(fakeDeps({ pluginState: undefined }).deps)).checks, "t3sm-plugin")!;
  assert.equal(none.status, "skip");
  const bad = by((await runDoctor(fakeDeps({ pluginState: async () => { throw new Error("disk"); } }).deps)).checks, "t3sm-plugin")!;
  assert.equal(bad.status, "warn");
});

// ---------- sync-watcher: stale version ----------

const HB = { pid: 77, startedAt: "2026-11-11T08:00:00.000Z", lastCycleAt: "2026-11-11T11:55:00.000Z", lastResult: null, nextCycleAt: "2026-11-11T12:10:00.000Z", protocol: 1 };
const RUNNING = { ...HB, version: "0.3.0", stamp: "2026-11-01T10:00:00.000Z", installRoot: "C:/work/t3sm" };
const INSTALLED = { version: "0.3.1", stamp: "2026-11-11T11:00:00.000Z" };

test("doctor flags a watcher on another version after one cycle (the install changed before its last cycle ended)", async () => {
  const roots: (string | null)[] = [];
  const { deps } = fakeDeps({
    readHeartbeat: async () => RUNNING,
    installStamp: (root) => { roots.push(root); return { ...INSTALLED, changedAtMs: Date.parse("2026-11-11T11:50:00.000Z") }; },
  });
  const c = by((await runDoctor(deps)).checks, "sync-watcher")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, /pid 77.*0\.3\.0.*0\.3\.1 is installed/);
  assert.match(c.fix!, /t3sm schedule restart/);
  assert.deepEqual(roots, ["C:/work/t3sm"], "compared with the watcher's own install root");
  // Same version, rebuilt (another stamp): stale as well.
  const rebuilt = fakeDeps({ readHeartbeat: async () => RUNNING, installStamp: () => ({ version: "0.3.0", stamp: "2026-11-11T11:00:00.000Z", changedAtMs: Date.parse("2026-11-11T11:50:00.000Z") }) });
  assert.equal(by((await runDoctor(rebuilt.deps)).checks, "sync-watcher")!.status, "warn");
});

test("doctor: a new install the watcher has not had a cycle to notice yet is fine (it restarts after its next cycle)", async () => {
  const { deps } = fakeDeps({ readHeartbeat: async () => RUNNING, installStamp: () => ({ ...INSTALLED, changedAtMs: Date.parse("2026-11-11T11:58:00.000Z") }) });
  const c = by((await runDoctor(deps)).checks, "sync-watcher")!;
  assert.equal(c.status, "ok");
  assert.match(c.message, /running \(pid 77\).*0\.3\.1 is installed; the watcher switches to it after its next cycle/);
  const same = fakeDeps({ readHeartbeat: async () => RUNNING, installStamp: () => ({ version: "0.3.0", stamp: RUNNING.stamp, changedAtMs: 0 }) });
  const s = by((await runDoctor(same.deps)).checks, "sync-watcher")!;
  assert.equal(s.status, "ok");
  assert.match(s.message, /^running \(pid 77\), last cycle 5 min ago$/);
  // An unreadable install (null) says nothing about the version.
  const unknown = fakeDeps({ readHeartbeat: async () => RUNNING, installStamp: () => null });
  assert.equal(by((await runDoctor(unknown.deps)).checks, "sync-watcher")!.status, "ok");
});

test("doctor: an install that changed inside the watcher's settle window before its last cycle is not flagged (the watcher skips that restart on purpose)", async () => {
  const at = (ms: number) => fakeDeps({ readHeartbeat: async () => RUNNING, installStamp: () => ({ ...INSTALLED, changedAtMs: Date.parse(RUNNING.lastCycleAt) - ms }) });
  const inside = by((await runDoctor(at(15_000).deps)).checks, "sync-watcher")!;
  assert.equal(inside.status, "ok", "15 s before the cycle ended: still settling, the next cycle restarts it");
  assert.match(inside.message, /0.3.1 is installed; the watcher switches to it after its next cycle/);
  assert.equal(by((await runDoctor(at(29_999).deps)).checks, "sync-watcher")!.status, "ok");
  assert.equal(by((await runDoctor(at(30_000).deps)).checks, "sync-watcher")!.status, "warn", "exactly settled and still not restarted");
});

test("heartbeat from 0.2.1 (no version) counts as stale-version", async () => {
  for (const installStamp of [() => ({ ...INSTALLED, changedAtMs: 0 }), () => null, undefined]) {
    const { deps } = fakeDeps({ readHeartbeat: async () => ({ ...HB, protocol: undefined }), installStamp });
    const c = by((await runDoctor(deps)).checks, "sync-watcher")!;
    assert.equal(c.status, "warn");
    assert.match(c.message, /^running \(pid 77\) on an older t3sm, or one that could not read its install, that does not restart itself after an upgrade$/);
    assert.match(c.fix!, /t3sm schedule restart/);
  }
  // A stopped or dead 0.2.1 watcher is not "running on another version".
  const stopped = fakeDeps({ readHeartbeat: async () => ({ ...HB, stoppedAt: "2026-11-11T11:56:00.000Z" }) });
  assert.equal(by((await runDoctor(stopped.deps)).checks, "sync-watcher")!.status, "ok");
  const dead = fakeDeps({ readHeartbeat: async () => HB, pidAlive: () => false });
  assert.match(by((await runDoctor(dead.deps)).checks, "sync-watcher")!.message, /is gone without a clean stop/);
});

test("doctor: a watcher that stopped to restart and has no successor after 20 min warns (as status does)", async () => {
  const lost = fakeDeps({ readHeartbeat: async () => ({ ...RUNNING, stoppedAt: "2026-11-11T11:30:00.000Z", reason: "restart" as const }) });
  const c = by((await runDoctor(lost.deps)).checks, "sync-watcher")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, /to restart into a newer t3sm, and no new watcher started/);
  assert.match(c.fix!, /t3sm schedule restart/);
  const fresh = fakeDeps({ readHeartbeat: async () => ({ ...RUNNING, stoppedAt: "2026-11-11T11:55:00.000Z", reason: "restart" as const }) });
  assert.equal(by((await runDoctor(fresh.deps)).checks, "sync-watcher")!.status, "ok", "a successor may still be starting");
});

test("doctor: a 0.3 watcher that could not read its install stamp (version, no stamp) is flagged as not restarting itself", async () => {
  const { deps } = fakeDeps({ readHeartbeat: async () => ({ ...HB, version: "0.3.0" }), installStamp: () => ({ ...INSTALLED, changedAtMs: 0 }) });
  const c = by((await runDoctor(deps)).checks, "sync-watcher")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, /on t3sm 0\.3\.0, but it could not read its install/);
  assert.match(c.fix!, /t3sm schedule restart/);
});

test("the checks a screen interprets carry structured data (merge-pending, harness:<agent>); message and fix unchanged", async () => {
  const at = "2026-11-11T10:00:00.000Z";
  const m = by((await runDoctor(fakeDeps({ mergePending: async () => ({ count: 2, orphaned: 1, at }) }).deps)).checks, "merge-pending")!;
  assert.deepEqual(m.data, { continued: 2, sideBranch: 1, at });
  assert.match(m.message, /2 sessions continued in a terminal.*1 session has terminal work on a side branch/);
  const ok = by((await runDoctor(fakeDeps({ mergePending: async () => ({ count: 0, orphaned: 0, at }) }).deps)).checks, "merge-pending")!;
  assert.deepEqual(ok.data, { continued: 0, sideBranch: 0, at });
  const { deps } = fakeDeps({
    instances: [inst("claudeAgent", "C:\Users\demo\.claude")],
    harnesses: async () => [{ id: "codex", available: true, importable: 2, convertible: 3, skipped: 0, readErrors: 1 }, { id: "pi", available: true }, { id: "opencode", available: false }],
    findBin: () => null,
  });
  const checks = (await runDoctor(deps)).checks;
  assert.deepEqual(by(checks, "harness:codex")!.data, { harness: "codex", sessions: 5, readErrors: 1, noInstance: true });
  assert.deepEqual(by(checks, "harness:pi")!.data, { harness: "pi", sessions: null, readErrors: 0, noInstance: true });
  assert.deepEqual(by(checks, "harness:opencode")!.data, { harness: "opencode", sessions: 0, readErrors: 0, noInstance: false });
  assert.match(by(checks, "harness:codex")!.fix ?? "", /Enable Codex.*t3sm scan/s, "the fix is unchanged");
});

test("doctor in Portuguese: every check's result and fix are worded from the catalogue (no English sentence on screen); --json keeps the English message and fix", async () => {
  const { renderDoctor } = await import("../../src/cli/commands/doctor.ts");
  const { makeCliUi } = await import("../../src/cli/ui.ts");
  const runs = [
    fakeDeps().deps,
    fakeDeps({ probe: async () => false }).deps,
    fakeDeps({ env: { CLAUDE_CONFIG_DIR: "C:/x" }, readRuntime: async () => null }).deps,
    fakeDeps({ scheduleStatus: async () => ({ kind: "schtasks", installed: true, nextRun: null, detail: "Ready", missing: [`${HOME}/old/bin/t3sm.mjs`] }) }).deps,
  ];
  for (const deps of runs) {
    const { checks } = await runDoctor(deps);
    for (const c of checks) assert.ok(c.say !== undefined && c.say.length > 0 && c.say.every((p) => /^doctor\.say\./.test(p.key)), `${c.id} ${c.status}: worded by catalogue keys`);
    const pt = renderDoctor(checks, makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 200 }, "pt"));
    const sentence = (x: string): boolean => x.split(" ").filter((w) => /^[a-z]{3,}$/i.test(w)).length >= 2;
    for (const c of checks) {
      // The accounts' list is names and masked emails, the same in every language.
      const namesOnly = c.id === "instance-accounts" && c.status === "ok";
      if (sentence(c.message) && !namesOnly) assert.ok(!pt.includes(c.message), `${c.id}: the English message is on the Portuguese screen: ${c.message}`);
      if (c.fix && c.status !== "ok" && c.status !== "skip") assert.ok(!pt.includes(c.fix), `${c.id}: the English fix on the Portuguese screen: ${c.fix}`);
    }
    // English: the catalogue says exactly what the check's own message says.
    const en = renderDoctor(checks, makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 400 }, "en"));
    for (const c of checks.filter((x) => x.status === "warn" || x.status === "fail")) assert.ok(en.includes(c.message), `${c.id}: ${c.message}`);
  }
  const j = cliIo({});
  await doctorCommand(["--json"], j.io, { deps: fakeDeps({ probe: async () => false }).deps });
  for (const c of JSON.parse(j.out()) as Record<string, unknown>[]) {
    assert.ok(!("say" in c), "--json is unchanged: no wording keys");
    assert.equal(typeof c["message"], "string");
  }
});

test("doctor --json keeps its English messages and fixes verbatim (the screen words them from the catalogue; --json never changes)", async () => {
  const j = cliIo({});
  await doctorCommand(["--json"], j.io, { deps: fakeDeps({ probe: async () => false, env: { CLAUDE_CONFIG_DIR: "C:/x" } }).deps });
  const by = new Map((JSON.parse(j.out()) as Check[]).map((c) => [c.id, c]));
  assert.deepEqual(by.get("node-version"), { id: "node-version", status: "ok", message: "Node 22.18.0" });
  assert.deepEqual(by.get("lock"), { id: "lock", status: "ok", message: "free" });
  assert.deepEqual(by.get("claude-env"), {
    id: "claude-env", status: "warn", message: "T3 Code started from this shell would read C:/x as its default account",
    fix: "Start T3 Code from the Start menu, not from this shell",
  });
  assert.equal(by.get("t3-reachable")!.message, "T3 Code is not answering at http://127.0.0.1:3773");
  assert.equal(by.get("t3-reachable")!.fix, "Open T3 Code from the Start menu");
  assert.deepEqual(by.get("t3-token"), { id: "t3-token", status: "skip", message: "needs a running T3 Code" });
  assert.equal(by.get("pending-mtimes")!.message, "no transcript file time is left bumped");
});

test("doctor: a session t3sm remembers a T3 Code thread naming counts as in T3 Code; no detail is requested, nothing saved", async () => {
  const { uuidV5 } = await import("../../src/core/uuid.ts");
  const { saveSessionMemory } = await import("../../src/core/t3Sessions.ts");
  const state = mkdtempSync(join(tmpdir(), "t3sm-doctor-"));
  after(() => rmSync(state, { recursive: true, force: true }));
  const { deps, api } = fakeDeps({
    stateDir: state,
    harnesses: async () => [{ id: "codex", available: true, importable: 1, convertible: 1, skipped: 0, sessionIds: ["a", "b"] }],
    findBin: (n) => (n === "codex" ? "C:/bin/codex.exe" : null),
    binVersion: async () => "codex-cli 0.167.0",
  });
  // The memory, as a plan left it: own-1's detail named a's converted transcript.
  await saveSessionMemory(state, { environmentId: "env-test", threads: { "own-1": { changedAt: "2026-01-01T00:00:00.000Z", readAt: 1, sessions: [uuidV5("codex:a")] } } });
  const before = readFileSync(join(state, "t3-sessions.json"), "utf8");
  const read: string[] = [];
  const a = api as unknown as Record<string, unknown>;
  a.environmentId = "env-test";
  // Threads T3 Code started on Claude: one changed since it was read, one never read. Doctor asks for neither.
  a.listThreads = async () => [
    { id: "own-1", projectId: "p", instanceId: "claudeAgent", archived: false, title: "t", changedAt: "2026-01-02T00:00:00.000Z" },
    { id: "own-2", projectId: "p", instanceId: "claudeAgent", archived: false, title: "t" },
  ];
  a.threadSessions = async (id: string) => {
    read.push(id);
    return { ok: true, sessionIds: [uuidV5("codex:b")] };
  };
  const c = by((await runDoctor(deps)).checks, "harness:codex")!;
  assert.equal(c.message, "codex-cli 0.167.0 · 1 importable natively, 1 convertible (compressed), 0 skipped; 1 already in T3 Code");
  assert.deepEqual(read, [], "doctor reads the memory only");
  assert.equal(readFileSync(join(state, "t3-sessions.json"), "utf8"), before, "doctor remembers nothing");
});

test("doctor never waits on a T3 Code thread detail: one that would never answer is not asked for, and the list still counts", async () => {
  const state = mkdtempSync(join(tmpdir(), "t3sm-doctor-"));
  after(() => rmSync(state, { recursive: true, force: true }));
  const { deps, api, calls } = fakeDeps({
    stateDir: state,
    closeTimeoutMs: 50,
    harnesses: async () => [{ id: "codex", available: true, importable: 2, convertible: 0, skipped: 0, sessionIds: ["a", "b"] }],
    findBin: (n) => (n === "codex" ? "C:/bin/codex.exe" : null),
    binVersion: async () => "codex-cli 0.167.0",
  });
  const a = api as unknown as Record<string, unknown>;
  a.environmentId = "env-test";
  // An imported thread of "a" in the list; an own thread whose detail would never answer.
  a.listThreads = async () => [
    { id: "import:codex:a", projectId: "p", instanceId: "codex", archived: false, title: "t" },
    { id: "own-1", projectId: "p", instanceId: "claudeAgent", archived: false, title: "t" },
  ];
  let asked = 0;
  a.threadSessions = () => { asked++; return new Promise(() => {}); };
  const c = by((await runDoctor(deps)).checks, "harness:codex")!;
  assert.equal(asked, 0);
  assert.ok(calls.includes("close"), "the session is closed");
  assert.equal(c.message, "codex-cli 0.167.0 · 2 importable natively, 0 convertible (compressed), 0 skipped; 1 already in T3 Code");
  assert.ok(!existsSync(join(state, "t3-sessions.json")), "doctor remembers nothing");
});

// ---------- tmp-leftovers: the temp files atomicWrite and the watcher's heartbeat leave when a write is cut short ----------

const STATE = `${HOME}/.t3code-session-manager`;
const OLD_TMP = "config.json.4242.0123456789ab.tmp";
const MIN_MS = 60_000;

test("tmp-leftovers: an old temp file of atomicWrite's name, in the state folder, a run's folder (where plan writes) or cache/ logs/, warns with its ~ path and age", async () => {
  const t = fakeTmpFs({
    [join(STATE, "")]: { [OLD_TMP]: NOW - 3 * DAY_MS, "config.json": NOW - 9 * DAY_MS },
    [join(STATE, "runs")]: {},
    [join(STATE, "runs", "20261111-115000-ab12")]: { "plan.json.77.abcdefabcdef.tmp": NOW - 11 * MIN_MS, "plan.md": NOW - 11 * MIN_MS },
    [join(STATE, "cache")]: { "x.1.aaaaaaaaaaaa.tmp": NOW - 5 * DAY_MS },
    [join(STATE, "logs")]: {},
  });
  const c = by((await runDoctor(fakeDeps({ tmpFs: t.fs }).deps)).checks, "tmp-leftovers")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, /^3 temporary files left by an interrupted write in t3sm's state folder: /);
  assert.match(c.message, /~[\\/]\.t3code-session-manager[\\/]config\.json\.4242\.0123456789ab\.tmp \(3 days old\)/);
  assert.match(c.message, /~[\\/]\.t3code-session-manager[\\/]runs[\\/]20261111-115000-ab12[\\/]plan\.json\.77\.abcdefabcdef\.tmp \(11 min old\)/);
  assert.ok(!c.message.includes("C:/Users/demo"), "the home folder is shown as ~");
  assert.match(c.fix!, /t3sm doctor --repair/);
  assert.deepEqual(t.removed, [], "without --repair nothing is deleted");
});

test("tmp-leftovers: a young temp file (10 minutes or less, or dated ahead), a file that is not one, and a folder of another name are not reported", async () => {
  const t = fakeTmpFs({
    [join(STATE, "")]: {
      "a.json.1.0123456789ab.tmp": NOW - 9 * MIN_MS,
      "b.json.1.0123456789ab.tmp": NOW - 10 * MIN_MS,
      "c.json.1.0123456789ab.tmp": NOW + DAY_MS,
      "d.json.1.0123456789ab.tmp": null,
      "config.json": NOW - 30 * DAY_MS,
      "config.json.tmp": NOW - 30 * DAY_MS,
      "lock.tmp-0123456789ab": NOW - 30 * DAY_MS,
      "e.json.x1.0123456789ab.tmp": NOW - 30 * DAY_MS,
      "f.json.1.0123456789ABCD.tmp": NOW - 30 * DAY_MS,
      "g.json.1.0123456789a.tmp": NOW - 30 * DAY_MS,
      "h.json.1.0123456789ab.tmp.bak": NOW - 30 * DAY_MS,
    },
    [join(STATE, "other")]: { [OLD_TMP]: NOW - 30 * DAY_MS },
  });
  const c = by((await runDoctor(fakeDeps({ tmpFs: t.fs }).deps)).checks, "tmp-leftovers")!;
  assert.equal(c.status, "ok");
  assert.equal(c.message, "no temporary files left behind");
  assert.ok(!t.listed.includes(join(STATE, "other")), "only the state folder and runs/ cache/ logs/ schedule/ are read");
});

test("tmp-leftovers: a file right in runs/ counts too; one two levels under runs/ is never read", async () => {
  const run = join(STATE, "runs", "20261111-115000-ab12");
  const t = fakeTmpFs({
    [join(STATE, "runs")]: { "a.json.1.0123456789ab.tmp": NOW - 3 * DAY_MS },
    [run]: {},
    [join(run, "deeper")]: { "b.json.1.0123456789ab.tmp": NOW - 3 * DAY_MS },
  });
  const c = by((await runDoctor(fakeDeps({ tmpFs: t.fs, repair: true }).deps)).checks, "tmp-leftovers")!;
  assert.deepEqual(t.removed, [join(STATE, "runs", "a.json.1.0123456789ab.tmp")]);
  assert.equal(c.message, "removed 1 temporary file left by an interrupted write");
  assert.ok(!t.listed.includes(join(run, "deeper")), "never two levels under runs/");
  assert.deepEqual(t.listedDirs, [join(STATE, "runs")], "only runs/ has its subfolders read");
});

test("tmp-leftovers: never reads an agent's folder (~/.claude, Codex, Pi, OpenCode): only the state folder, runs/, each run's folder, cache/, logs/ and schedule/ are listed", async () => {
  const t = fakeTmpFs({
    [join(STATE, "")]: {},
    [join(STATE, "runs", "r1")]: {},
    [join(STATE, "runs", "r2")]: {},
    [join(HOME, ".claude", "projects")]: { [OLD_TMP]: NOW - 30 * DAY_MS },
    [join(HOME, ".claude")]: { [OLD_TMP]: NOW - 30 * DAY_MS },
    [join(HOME, ".codex")]: { [OLD_TMP]: NOW - 30 * DAY_MS },
  });
  const { deps } = fakeDeps({ tmpFs: t.fs, repair: true });
  const c = by((await runDoctor(deps)).checks, "tmp-leftovers")!;
  assert.equal(c.status, "ok");
  assert.deepEqual(t.listed, [join(STATE, ""), join(STATE, "runs"), join(STATE, "runs", "r1"), join(STATE, "runs", "r2"), join(STATE, "cache"), join(STATE, "logs"), join(STATE, "schedule")]);
  assert.deepEqual(t.listedDirs, [join(STATE, "runs")]);
  assert.deepEqual(t.removed, []);
});

test("tmp-leftovers: --repair deletes exactly the old matching files and nothing else", async () => {
  const t = fakeTmpFs({
    [join(STATE, "")]: { [OLD_TMP]: NOW - 3 * DAY_MS, "young.json.1.0123456789ab.tmp": NOW - 2 * MIN_MS, "config.json": NOW - 9 * DAY_MS },
    [join(STATE, "logs")]: { "sync.log.9.fedcbafedcba.tmp": NOW - 2 * DAY_MS, "sync.log": NOW - 2 * DAY_MS },
  });
  const c = by((await runDoctor(fakeDeps({ tmpFs: t.fs, repair: true }).deps)).checks, "tmp-leftovers")!;
  assert.deepEqual(t.removed.sort(), [join(STATE, OLD_TMP), join(STATE, "logs", "sync.log.9.fedcbafedcba.tmp")].sort());
  assert.equal(c.status, "ok");
  assert.equal(c.message, "removed 2 temporary files left by an interrupted write");
});

test("tmp-leftovers: a file --repair cannot delete is a warning that names how many; the others are still deleted", async () => {
  const t = fakeTmpFs({ [join(STATE, "")]: { [OLD_TMP]: NOW - 3 * DAY_MS, "b.json.2.0123456789ab.tmp": NOW - 3 * DAY_MS } });
  const fs: TmpFs = { ...t.fs, remove: async (p) => { if (p.includes("b.json")) throw Object.assign(new Error("busy"), { code: "EBUSY" }); await t.fs.remove(p); } };
  const c = by((await runDoctor(fakeDeps({ tmpFs: fs, repair: true }).deps)).checks, "tmp-leftovers")!;
  assert.deepEqual(t.removed, [join(STATE, OLD_TMP)]);
  assert.equal(c.status, "warn");
  assert.match(c.message, /removed 1 temporary file left by an interrupted write; 1 could not be removed/);
});

test("tmp-leftovers: a folder that cannot be listed is a warning from doctor's own error handling, never a crash; without a reader the check says it did not look", async () => {
  const fs: TmpFs = { files: async () => { throw new Error("boom"); }, dirs: async () => [], mtimeMs: async () => null, remove: async () => {} };
  assert.equal(by((await runDoctor(fakeDeps({ tmpFs: fs }).deps)).checks, "tmp-leftovers")!.status, "warn");
  const none = fakeDeps();
  delete (none.deps as Partial<DoctorDeps>).tmpFs;
  const c = by((await runDoctor(none.deps)).checks, "tmp-leftovers")!;
  assert.equal(c.status, "ok");
  assert.equal(c.message, "not checked");
});

test("tmp-leftovers on a real state folder: doctor writes nothing; --repair deletes the old matching files (also in runs/, a run's folder, cache/ logs/) and leaves every other file, folder, deeper file and linked folder alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "t3sm-doc-tmp-"));
  temps.push(root);
  const home = join(root, "home");
  const state = join(root, "state");
  const run = join(state, "runs", "20261111-115000-ab12");
  const outside = join(root, "agent");
  for (const d of [home, state, join(state, "runs"), join(state, "cache"), join(state, "logs"), run, join(run, "deeper"), join(state, "weird.1.0123456789ab.tmp"), outside]) mkdirSync(d, { recursive: true });
  const old = join(state, OLD_TMP), oldRuns = join(state, "runs", "plan.json.5.aaaaaaaaaaaa.tmp"), oldRun = join(run, "plan.json.5.dddddddddddd.tmp"), young = join(state, "y.json.5.bbbbbbbbbbbb.tmp");
  const deeper = join(run, "deeper", "z.json.5.cccccccccccc.tmp"), plain = join(state, "config.json"), oldPlain = join(state, "old.tmp"), planMd = join(run, "plan.md");
  const agentFile = join(outside, "x.json.5.eeeeeeeeeeee.tmp");
  for (const f of [old, oldRuns, oldRun, young, deeper, plain, oldPlain, planMd, agentFile]) writeFileSync(f, "x");
  const longAgo = Date.now() / 1000 - 3 * 86400;
  for (const f of [old, oldRuns, oldRun, deeper, plain, oldPlain, planMd, agentFile]) utimesSync(f, longAgo, longAgo);
  // A link inside runs/ to a folder outside the state folder is never followed (a junction needs no rights on Windows).
  let linked = true;
  try { symlinkSync(outside, join(state, "runs", "link"), "junction"); } catch { linked = false; }
  const offline = { readRuntime: async () => null, harnesses: async () => [], findBin: () => null, scheduleStatus: async () => ({ kind: "schtasks", installed: false, nextRun: null, detail: null }) };
  const env = { T3SM_HOME: state };
  const all = [old, oldRuns, oldRun, young, deeper, plain, oldPlain, planMd, agentFile];
  const left = (): string[] => all.filter((f) => existsSync(f));

  const c1 = cliIo(env);
  await doctorCommand(["--json"], c1.io, { home, overrides: offline });
  const warn = JSON.parse(c1.out()).find((x: Check) => x.id === "tmp-leftovers");
  assert.equal(warn.status, "warn");
  assert.match(warn.message, /^3 temporary files /);
  assert.equal(left().length, all.length, "without --repair nothing is deleted");

  const c2 = cliIo(env);
  await doctorCommand(["--repair", "--json"], c2.io, { home, overrides: offline });
  assert.equal(JSON.parse(c2.out()).find((x: Check) => x.id === "tmp-leftovers").status, "ok");
  assert.deepEqual(left().sort(), [young, deeper, plain, oldPlain, planMd, agentFile].sort());
  if (linked) assert.ok(existsSync(agentFile), "a linked folder is never read");
  assert.ok(existsSync(join(state, "weird.1.0123456789ab.tmp")), "a folder is never removed");
  assert.equal(existsSync(join(state, "lock")), false, "doctor took no lock for it");
});

/** A warning of `id` worded in Portuguese from the catalogue: a name of its own, catalogue parts only, no English on the screen. */
async function assertWordedInPortuguese(c: Check): Promise<string> {
  const { renderDoctor, checkName } = await import("../../src/cli/commands/doctor.ts");
  const { makeCliUi } = await import("../../src/cli/ui.ts");
  const pt = makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 200 }, "pt");
  const en = makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 200 }, "en");
  assert.notEqual(checkName(pt, c.id), c.id, `${c.id} has a name`);
  assert.notEqual(checkName(pt, c.id), checkName(en, c.id), `${c.id} is named in Portuguese`);
  assert.equal(c.status, "warn");
  assert.ok(c.say!.every((p) => /^doctor\.say\./.test(p.key)));
  const screen = renderDoctor([c], pt);
  assert.ok(!screen.includes(c.message), `${c.id}: the English message is not on the Portuguese screen`);
  assert.ok(!screen.includes(c.fix!), `${c.id}: the English fix is not on the Portuguese screen`);
  return screen;
}

test("tmp-leftovers: worded in Portuguese from the catalogue, named on screen", async () => {
  const t = fakeTmpFs({ [join(STATE, "")]: { [OLD_TMP]: NOW - 3 * DAY_MS } });
  const screen = await assertWordedInPortuguese(by((await runDoctor(fakeDeps({ tmpFs: t.fs }).deps)).checks, "tmp-leftovers")!);
  assert.match(screen, /ficheiros? temporários?/i);
  assert.match(screen, /com 3 dias/);
});

// ---------- journal-damaged-lines ----------

test("journal-damaged-lines: ok when every line reads; information (not a warning) with the count and neutral words otherwise; --repair changes nothing", async () => {
  assert.equal(by((await runDoctor(fakeDeps().deps)).checks, "journal-damaged-lines")!.message, "every line of the journal can be read");
  for (const [n, what] of [[1, "1 journal line cannot be read and is skipped."], [3, "3 journal lines cannot be read and are skipped."]] as const) {
    for (const repair of [false, true]) {
      const { deps, calls } = fakeDeps({ journalDamage: async () => n, repair });
      const c = by((await runDoctor(deps)).checks, "journal-damaged-lines")!;
      assert.equal(c.status, "info");
      assert.ok(c.message.startsWith(what), c.message);
      assert.match(c.message, /A run killed while writing leaves one and it is harmless; keep the file$/);
      assert.equal(c.fix, undefined, "nothing to do: no fix");
      assert.ok(!calls.includes("repair") || repair, "no repair without --repair");
    }
  }
  const none = fakeDeps();
  delete (none.deps as Partial<DoctorDeps>).journalDamage;
  assert.equal(by((await runDoctor(none.deps)).checks, "journal-damaged-lines")!.message, "not checked");
});

test("journal-damaged-lines: an unreadable line never makes doctor's result worse (an info callout with no fix to follow, no warning count, the verdict stays Ready)", async () => {
  const { renderDoctor } = await import("../../src/cli/commands/doctor.ts");
  const { makeCliUi } = await import("../../src/cli/ui.ts");
  const en = makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 200 }, "en");
  const checks = (await runDoctor(fakeDeps({ journalDamage: async () => 2 }).deps)).checks;
  const info = by(checks, "journal-damaged-lines")!;
  const screen = renderDoctor([info, { id: "node-version", status: "ok", message: "22.18.0" }], en);
  assert.ok(screen.includes("2 journal lines cannot be read and are skipped."), "the row says it in full");
  assert.match(screen, /Ready/);
  assert.ok(!/warning/i.test(screen), screen);
  assert.ok(!screen.includes("What to do"), "the callout below the table has no fix line");
});

test("journal-damaged-lines on a real journal: a cut last line counts, a garbage middle line counts, a clean journal does not; nothing is written", async () => {
  const root = mkdtempSync(join(tmpdir(), "t3sm-doc-jrn-"));
  temps.push(root);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const e = (id: string): string => JSON.stringify({ t: "run-start", runId: id, at: "2026-11-01T00:00:00Z", command: "sync" });
  const offline = { readRuntime: async () => null, harnesses: async () => [], findBin: () => null, scheduleStatus: async () => ({ kind: "schtasks", installed: false, nextRun: null, detail: null }) };
  const cases: [string, string, number, string][] = [
    ["clean", `${e("a")}\n${e("b")}\n`, 0, "ok"],
    ["cut last line", `${e("a")}\n{"t":"run-end","runId":"b`, 1, "info"],
    // A cut line followed by a later entry (the next append starts on a new line): still one line, still information.
    ["cut line then more", `${e("a")}\n{"t":"run-end","runId":"b\n${e("c")}\n`, 1, "info"],
    ["garbage middle line", `${e("a")}\n{not json}\n${e("b")}\n`, 1, "info"],
    ["both", `${e("a")}\n{not json}\n${e("b")}\n{"t":"run-en`, 2, "info"],
  ];
  for (const [name, text, n, status] of cases) {
    const state = join(root, `state-${name.replace(/ /g, "-")}`);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "journal.jsonl"), text);
    const c = cliIo({ T3SM_HOME: state });
    await doctorCommand(["--json"], c.io, { home, overrides: offline });
    const check = JSON.parse(c.out()).find((x: Check) => x.id === "journal-damaged-lines");
    assert.equal(check.status, status, name);
    if (n > 0) assert.ok(check.message.startsWith(`${n} journal ${n === 1 ? "line" : "lines"} cannot be read`), `${name}: ${check.message}`);
    assert.equal(readFileSync(join(state, "journal.jsonl"), "utf8"), text, `${name}: the journal is never changed`);
  }
});

test("journal-damaged-lines: worded in Portuguese from the catalogue, named on screen", async () => {
  const { renderDoctor, checkName } = await import("../../src/cli/commands/doctor.ts");
  const { makeCliUi } = await import("../../src/cli/ui.ts");
  const pt = makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 200 }, "pt");
  const en = makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 200 }, "en");
  const c = by((await runDoctor(fakeDeps({ journalDamage: async () => 2 }).deps)).checks, "journal-damaged-lines")!;
  assert.notEqual(checkName(pt, c.id), checkName(en, c.id));
  assert.ok(c.say!.every((p) => /^doctor\.say\./.test(p.key)));
  const screen = renderDoctor([c], pt);
  assert.ok(!screen.includes(c.message), "the English message is not on the Portuguese screen");
  assert.match(screen, /2 linhas do diário não podem ser lidas e são ignoradas\. Uma execução terminada a meio de uma escrita deixa uma e não faz mal; guarda o ficheiro/);
});

test("journal-damaged-lines: at 80 columns the whole sentence is shown (below the table, as information), and the verdict stays Ready", async () => {
  const { renderDoctor } = await import("../../src/cli/commands/doctor.ts");
  const { makeCliUi } = await import("../../src/cli/ui.ts");
  for (const lang of ["en", "pt"] as const) {
    const ui = makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 80 }, lang);
    const c = by((await runDoctor(fakeDeps({ journalDamage: async () => 2 }).deps)).checks, "journal-damaged-lines")!;
    const flat = renderDoctor([c, { id: "node-version", status: "ok", message: "22.18.0" }], ui).replace(/[│|]/g, " ").replace(/\s+/g, " ");
    assert.match(flat, lang === "en" ? /harmless; keep the file/ : /não faz mal; guarda o ficheiro/, `${lang}: ${flat}`);
    assert.match(flat, lang === "en" ? /Ready/ : /Pronto/);
    assert.ok(!/warning|aviso/i.test(flat), `${lang}: never counted as a warning`);
  }
});

test("sayText: a var named <x>Bytes also gives <x> as a size in the check's language", async () => {
  const { sayText, part } = await import("../../src/ops/doctorCheck.ts");
  const MB = 1024 * 1024;
  const says = (bytes: number, lang: "en" | "pt"): string => sayText([part("doctor.say.t3SessionsSize.ok", { sizeBytes: bytes })], lang);
  assert.match(says(85 * MB, "pt"), /ocupa 85 MB$/);
  assert.match(says(4.5 * 2 ** 30, "pt"), /ocupa 4,5 GB$/);
  assert.match(says(4.5 * 2 ** 30, "en"), /takes 4.5 GB$/);
});

// ---------- state-size and t3-sessions-size: what t3sm's files take ----------

test("state-size: under the limits it is ok and names every part with its size, and the total", async () => {
  const c = by((await runDoctor(fakeDeps({ disk: async () => fakeDisk({ size: { backups: 4 * MB } }) }).deps)).checks, "state-size")!;
  assert.equal(c.status, "ok");
  assert.equal(c.message, "t3sm's files take 43 MB: journal 3 MB, journal backups 4 MB, run folders 12 MB, cache 20 MB, logs 1 MB, T3 Code thread memory 2 MB, other 1 MB");
  assert.equal(c.fix, undefined);
});

test("state-size: over a limit and worth tidying it is information with the run folders and the journal's fold, and a fix that previews", async () => {
  const disk = fakeDisk({ worth: true, size: { runs: 90 * MB, journal: 25 * MB }, runs: { bytes: 70 * MB }, journal: { runs: 5, bytesBefore: 25 * MB, bytesAfter: 10 * MB } });
  const c = by((await runDoctor(fakeDeps({ disk: async () => disk }).deps)).checks, "state-size")!;
  assert.equal(c.status, "info");
  assert.match(c.message, /^t3sm's files take 139 MB: journal 25 MB, /);
  assert.match(c.message, /t3sm tidy would free about 70 MB of old run folders\./);
  assert.match(c.message, /The journal takes 25 MB; t3sm tidy would shrink it to about 10 MB \(the old one is kept as a backup\)\./);
  assert.match(c.fix!, /^Run t3sm tidy --dry-run to see what would go/);
});

test("state-size: only the parts tidy would act on are told (runs alone, or the journal alone)", async () => {
  const runs = by((await runDoctor(fakeDeps({ disk: async () => fakeDisk({ worth: true, runs: { bytes: 5 * MB } }) }).deps)).checks, "state-size")!;
  assert.match(runs.message, /would free about 5 MB of old run folders/);
  assert.ok(!/The journal takes/.test(runs.message), runs.message);
  const j = by((await runDoctor(fakeDeps({ disk: async () => fakeDisk({ worth: true, runs: null, journal: { runs: 3, bytesBefore: 30 * MB, bytesAfter: 5 * MB } }) }).deps)).checks, "state-size")!;
  assert.match(j.message, /The journal takes 30 MB/);
  assert.ok(!/old run folders/.test(j.message), j.message);
});

test("state-size: run folders are told only when some would be removed, as status does", async () => {
  const c = by((await runDoctor(fakeDeps({ disk: async () => fakeDisk({ worth: true, runs: { bytes: 5 * MB, remove: 0 }, journal: { runs: 3, bytesBefore: 30 * MB, bytesAfter: 5 * MB } }) }).deps)).checks, "state-size")!;
  assert.ok(!/old run folders/.test(c.message), c.message);
  assert.match(c.message, /The journal takes 30 MB/);
});

test("state-size: over a limit but nothing worth tidying stays ok (nothing to run)", async () => {
  const c = by((await runDoctor(fakeDeps({ disk: async () => fakeDisk({ over: true, size: { cache: 120 * MB } }) }).deps)).checks, "state-size")!;
  assert.equal(c.status, "ok");
  assert.equal(c.fix, undefined);
});

test("state-size and t3-sessions-size: without the disk reader both say they did not look", async () => {
  const none = fakeDeps();
  delete (none.deps as Partial<DoctorDeps>).disk;
  const checks = (await runDoctor(none.deps)).checks;
  for (const id of ["state-size", "t3-sessions-size"]) {
    assert.equal(by(checks, id)!.status, "ok", id);
    assert.equal(by(checks, id)!.message, "not checked", id);
  }
});

test("t3-sessions-size: ok at 4 MB and at exactly 5 MB, a warning at 6 MB that says nothing to run and to report it if it keeps growing", async () => {
  for (const [mb, status] of [[4, "ok"], [5, "ok"], [6, "warn"]] as const) {
    const c = by((await runDoctor(fakeDeps({ disk: async () => fakeDisk({ size: { t3Sessions: mb * MB } }) }).deps)).checks, "t3-sessions-size")!;
    assert.equal(c.status, status, `${mb} MB`);
    assert.match(c.message, new RegExp(`^t3sm's memory of T3 Code's threads takes ${mb} MB`));
    if (status === "warn") {
      assert.match(c.message, /t3sm does not trim it on its own/);
      assert.match(c.fix!, /keeps growing, report it/);
      assert.ok(!/t3sm tidy/.test(c.message + c.fix!), "tidy does not touch it");
    } else assert.equal(c.fix, undefined);
  }
});

test("state-size and t3-sessions-size: one measurement serves both; --repair changes nothing they see", async () => {
  const results: Check[][] = [];
  for (const repair of [false, true]) {
    let n = 0;
    const { deps } = fakeDeps({ repair, disk: async () => { n++; return fakeDisk({ worth: true, runs: { bytes: 2 * MB }, size: { t3Sessions: 6 * MB } }); } });
    results.push((await runDoctor(deps)).checks.filter((c) => c.id === "state-size" || c.id === "t3-sessions-size"));
    assert.equal(n, 1, "measured once");
  }
  assert.deepEqual(results[0], results[1]);
});

test("state-size: a folder that cannot be measured is a warning from doctor's own error handling, never a crash", async () => {
  const checks = (await runDoctor(fakeDeps({ disk: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } }).deps)).checks;
  assert.equal(by(checks, "state-size")!.status, "warn");
  assert.equal(by(checks, "t3-sessions-size")!.status, "warn");
  assert.equal(by(checks, "node-version")!.status, "ok");
});

test("state-size: information below the table, never a warning; doctor's exit code and verdict do not change", async () => {
  const worth = fakeDisk({ worth: true, runs: { bytes: 70 * MB } });
  const c1 = cliIo({ TERM: "dumb", LANG: "en_US.UTF-8" });
  assert.equal(await doctorCommand([], c1.io, { deps: fakeDeps({ disk: async () => worth }).deps }), 0);
  const o = c1.out();
  assert.match(o, /State folder size/);
  assert.match(o, /would free about 70 MB of old run folders/, "told in full below the table");
  assert.match(o, /What to do: Run t3sm tidy --dry-run/);
  assert.match(o, /Ready/);
  assert.ok(!/warning/i.test(o), o);
  const c2 = cliIo({});
  assert.equal(await doctorCommand(["--json"], c2.io, { deps: fakeDeps({ disk: async () => worth }).deps }), 0);
  assert.equal(JSON.parse(c2.out()).find((x: Check) => x.id === "state-size").status, "info");
});

test("state-size and t3-sessions-size: worded in Portuguese from the catalogue, named on screen", async () => {
  const { renderDoctor, checkName } = await import("../../src/cli/commands/doctor.ts");
  const { makeCliUi } = await import("../../src/cli/ui.ts");
  const pt = makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 200 }, "pt");
  const en = makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 200 }, "en");
  const checks = (await runDoctor(fakeDeps({ disk: async () => fakeDisk({ worth: true, runs: { bytes: 70 * MB }, journal: { runs: 5, bytesBefore: 25 * MB, bytesAfter: 10 * MB }, size: { t3Sessions: 6 * MB } }) }).deps)).checks;
  for (const id of ["state-size", "t3-sessions-size"]) {
    const c = by(checks, id)!;
    assert.notEqual(checkName(pt, id), id);
    assert.notEqual(checkName(pt, id), checkName(en, id), `${id} is named in Portuguese`);
    assert.ok(c.say!.every((p) => /^doctor\.say\./.test(p.key)), id);
    const screen = renderDoctor([c], pt);
    assert.ok(!screen.includes(c.message), `${id}: no English message on the Portuguese screen`);
    if (c.fix) assert.ok(!screen.includes(c.fix), `${id}: no English fix on the Portuguese screen`);
  }
  const screen = renderDoctor([by(checks, "state-size")!], pt).replace(/[│|]/g, " ").replace(/\s+/g, " ");
  assert.match(screen, /Os ficheiros do t3sm ocupam 43 MB: diário 3 MB/);
  assert.match(screen, /O t3sm tidy libertaria cerca de 70 MB de pastas de execução antigas/);
  assert.match(screen, /Corre t3sm tidy --dry-run/);
  const t3 = renderDoctor([by(checks, "t3-sessions-size")!], pt).replace(/[│|]/g, " ").replace(/\s+/g, " ");
  assert.match(t3, /O t3sm não a reduz por si/);
});

// ---------- schedule/: temp files of the scheduler's own writes ----------

test("tmp-leftovers: an old matching file in schedule/ is listed and --repair removes it; a recent one stays", async () => {
  const sched = join(STATE, "schedule");
  const make = () => fakeTmpFs({
    [sched]: { "task.xml.1234.0123456789ab.tmp": NOW - 3 * DAY_MS, "recent.xml.1234.0123456789ab.tmp": NOW - 4 * MIN_MS, "task.xml": NOW - 9 * DAY_MS },
  });
  const t1 = make();
  const warn = by((await runDoctor(fakeDeps({ tmpFs: t1.fs }).deps)).checks, "tmp-leftovers")!;
  assert.equal(warn.status, "warn");
  assert.match(warn.message, /^1 temporary file left by an interrupted write/);
  assert.match(warn.message, /schedule[\\/]task\.xml\.1234\.0123456789ab\.tmp \(3 days old\)/);
  assert.deepEqual(t1.removed, []);
  const t2 = make();
  const done = by((await runDoctor(fakeDeps({ tmpFs: t2.fs, repair: true }).deps)).checks, "tmp-leftovers")!;
  assert.deepEqual(t2.removed, [join(sched, "task.xml.1234.0123456789ab.tmp")]);
  assert.equal(done.message, "removed 1 temporary file left by an interrupted write");
});

test("tmp-leftovers on a real state folder: schedule/ is read, an old matching file there goes with --repair, a recent one and a plain file stay", async () => {
  const root = mkdtempSync(join(tmpdir(), "t3sm-doc-sch-"));
  temps.push(root);
  const home = join(root, "home");
  const state = join(root, "state");
  const sched = join(state, "schedule");
  for (const d of [home, sched]) mkdirSync(d, { recursive: true });
  const old = join(sched, "task.xml.5.aaaaaaaaaaaa.tmp"), recent = join(sched, "task.xml.5.bbbbbbbbbbbb.tmp"), plain = join(sched, "task.xml");
  for (const f of [old, recent, plain]) writeFileSync(f, "x");
  const longAgo = Date.now() / 1000 - 3 * 86400;
  for (const f of [old, plain]) utimesSync(f, longAgo, longAgo);
  const offline = { readRuntime: async () => null, harnesses: async () => [], findBin: () => null, scheduleStatus: async () => ({ kind: "schtasks", installed: false, nextRun: null, detail: null }) };
  const c1 = cliIo({ T3SM_HOME: state });
  await doctorCommand(["--json"], c1.io, { home, overrides: offline });
  assert.equal(JSON.parse(c1.out()).find((x: Check) => x.id === "tmp-leftovers").status, "warn");
  assert.ok(existsSync(old), "doctor alone deletes nothing");
  const c2 = cliIo({ T3SM_HOME: state });
  await doctorCommand(["--repair", "--json"], c2.io, { home, overrides: offline });
  assert.deepEqual([old, recent, plain].filter((f) => existsSync(f)).sort(), [recent, plain].sort());
});

// ---------- the journal is read once per doctor run ----------

test("defaultDoctorDeps: the journal is read once and shared by journal-damaged-lines, pending-mtimes and the disk check", async () => {
  const root = mkdtempSync(join(tmpdir(), "t3sm-doc-once-"));
  temps.push(root);
  const home = join(root, "home");
  const state = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(state, { recursive: true });
  const line = JSON.stringify({ t: "run-start", runId: "20260101-000000-aaaa", at: "2026-01-01T00:00:00Z", command: "sync", pad: "x".repeat(1000) }) + "\n";
  const text = line.repeat(Math.ceil((21 * MB) / line.length)) + "{cut line\n";
  writeFileSync(join(state, "journal.jsonl"), text);
  const reads: string[] = [];
  const deps = defaultDoctorDeps({
    home, env: { T3SM_HOME: state }, repair: false,
    readJournalFile: async (path) => { reads.push(path); return text; },
  });
  const offline = { readRuntime: async () => null, harnesses: async () => [], findBin: () => null, scheduleStatus: async () => ({ kind: "schtasks", installed: false, nextRun: null, detail: null }) };
  const checks = (await runDoctor({ ...deps, ...offline })).checks;
  assert.deepEqual(reads.filter((p) => /journal\.jsonl$/.test(p)), [join(state, "journal.jsonl")], "one read of the journal");
  assert.equal(by(checks, "journal-damaged-lines")!.status, "info", "the shared text was parsed for its damaged lines");
  assert.match(by(checks, "journal-damaged-lines")!.message, /^1 journal line cannot be read/);
  const size = by(checks, "state-size")!;
  assert.match(size.message, /^t3sm's files take 2\d MB: journal 2\d MB/, "the state folder was measured");
  assert.equal(by(checks, "pending-mtimes")!.status, "ok");
});

// ---------- the check groups run together, printed in the same order ----------

const hop = (): Promise<void> => new Promise((r) => setImmediate(r));
/** Turns the event loop (setImmediate, never a timer) until `cond` holds or `max` turns passed; true when it holds. */
async function until(cond: () => boolean, max = 500): Promise<boolean> {
  for (let i = 0; i < max && !cond(); i++) await hop();
  return cond();
}
function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
/** mulberry32: a small seeded generator, so a "random" order is the same on every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** The functions doctor calls synchronously: never wrapped as async, never delayed. */
const SYNC_DEPS = new Set(["now", "pidAlive", "uptime", "resolveCli", "findBin", "installStamp", "exit"]);

/**
 * Wraps every function of doctor's deps, their tmpFs and the fake API: `log` gets each call's name (`api.` and `tmpFs.`
 * prefixed) when it starts, and `<name>:end` when an async one settles; `before` (async ones only) runs first.
 */
function instrument(deps: DoctorDeps, api: T3Api, log: string[], before?: (name: string) => Promise<void>): void {
  const wrap = (obj: Record<string, unknown>, prefix: string) => {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== "function" || k === "now") continue;
      const f = v as (...a: unknown[]) => unknown;
      const name = prefix + k;
      if (prefix === "" && SYNC_DEPS.has(k)) { obj[k] = (...a: unknown[]) => { log.push(name); return f.apply(obj, a); }; continue; }
      obj[k] = async (...a: unknown[]) => {
        log.push(name);
        try {
          if (before) await before(name);
          return await f.apply(obj, a);
        } finally { log.push(`${name}:end`); }
      };
    }
  };
  wrap(deps as unknown as Record<string, unknown>, "");
  if (deps.tmpFs) { deps.tmpFs = { ...deps.tmpFs }; wrap(deps.tmpFs as unknown as Record<string, unknown>, "tmpFs."); }
  wrap(api as unknown as Record<string, unknown>, "api.");
}

/** A home with a Codex harness that T3 Code partly holds: harness:codex waits for the thread list. */
function busyDeps(over: Parameters<typeof fakeDeps>[0] = {}) {
  const stateDir = over.stateDir ?? tempDirFor("t3sm-doc-busy-");
  const f = fakeDeps({
    stateDir,
    harnesses: async () => [{ id: "claude", available: true }, { id: "codex", available: true, importable: 1, convertible: 1, skipped: 0, sessionIds: ["a", "b"] }, { id: "pi", available: false }],
    findBin: (n) => (n === "claude" || n === "codex" ? `C:/bin/${n}.exe` : null),
    tmpFs: fakeTmpFs({ [join(stateDir, "")]: { [OLD_TMP]: NOW - 3 * DAY_MS } }).fs,
    readJournal: async () => [{ t: "mtime-bump", runId: "r1", files: [{ path: "C:/x/a.jsonl", atimeMs: 1, mtimeMs: 2, targetMtimeMs: 3 }] }],
    futureMtimes: async () => [{ path: "C:/Users/demo/.claude/projects/p/a.jsonl", mtimeMs: NOW - DAY_MS }],
    ...over,
  });
  const a = f.api as unknown as Record<string, unknown>;
  a.environmentId = "env-test";
  a.listThreads = async () => [{ id: "import:codex:a", projectId: "p", instanceId: "codex", archived: false, title: "t" }];
  return f;
}
function tempDirFor(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

test("doctor prints its checks in the same order whatever order its reads finish in (5 seeded delay permutations equal no delay, and today's order)", async () => {
  const stateDir = tempDirFor("t3sm-doc-order-");
  const zero = busyDeps({ stateDir });
  instrument(zero.deps, zero.api, []);
  const expected = (await runDoctor(zero.deps)).checks;
  assert.deepEqual(expected.map((c) => c.id), IDS);
  assert.match(by(expected, "harness:codex")!.message, /1 already in T3 Code$/, "the thread list was waited for");
  assert.equal(by(expected, "tmp-leftovers")!.status, "warn", "the state folder's temp file was found");
  for (const seed of [1, 2, 3, 4, 5]) {
    const r = seeded(seed);
    const { deps, api } = busyDeps({ stateDir });
    instrument(deps, api, [], async () => { for (let i = Math.floor(r() * 12); i > 0; i--) await hop(); });
    assert.deepEqual((await runDoctor(deps)).checks, expected, `seed ${seed}`);
  }
});

test("doctor's groups run together: one read per group held at once, released last group first, prints today's order", async () => {
  const { deps, api } = busyDeps();
  const log: string[] = [];
  const gated = ["lockInfo", "disk", "readRuntime", "harnesses", "pluginState"];
  const gates = new Map(gated.map((n) => [n, deferred()]));
  instrument(deps, api, log, async (name) => { await gates.get(name)?.promise; });
  const p = runDoctor(deps);
  assert.ok(await until(() => gated.every((n) => log.includes(n))), `every group started before any of them finished: ${log.join(", ")}`);
  for (const n of [...gated].reverse()) { gates.get(n)!.resolve(); await until(() => log.includes(`${n}:end`)); }
  assert.deepEqual((await p).checks.map((c) => c.id), IDS);
});

test("doctor: a T3 Code connect that waits for the schedule read still succeeds (the groups do not wait for each other)", async () => {
  const { deps, api, calls } = fakeDeps({ timeoutMs: 2000 });
  let scheduled = false;
  const ready = deferred();
  deps.scheduleStatus = async () => { scheduled = true; ready.resolve(); return { kind: "schtasks", installed: true, nextRun: null, detail: "Ready" }; };
  deps.connect = async () => { await ready.promise; calls.push("connect"); return api; };
  const { checks } = await runDoctor(deps);
  assert.ok(scheduled);
  assert.equal(by(checks, "t3-token")!.status, "ok", by(checks, "t3-token")!.message);
  assert.deepEqual(checks.map((c) => c.id), IDS);
});

test("doctor: checks racing on one T3 Code session connect once, close once, read instances and settings once each, and call nothing after close", async () => {
  const { deps, api } = busyDeps({ instances: [inst("claudeAgent", `${HOME}/.claude-org`), inst("claude-org", `${HOME}/.claude-org`)] });
  const log: string[] = [];
  instrument(deps, api, log);
  const { checks } = await runDoctor(deps);
  assert.equal(by(checks, "instance-home-drift")!.status, "fail", "home-drift needed the settings");
  assert.equal(by(checks, "instance-unpinned")!.status, "ok", "unpinned needed them too");
  const n = (name: string) => log.filter((x) => x === name).length;
  assert.deepEqual([n("connect"), n("api.close"), n("api.providerInstances"), n("api.getConfig"), n("api.listThreads")], [1, 1, 1, 1, 1]);
  const closed = log.indexOf("api.close");
  assert.deepEqual(log.slice(closed + 1).filter((x) => x.startsWith("api.") && !x.endsWith(":end")), [], "no API call after close");
});

test("doctor closes the T3 Code session only after its thread list settled; a list that never settles delays the close by at most closeTimeoutMs", async () => {
  const list = deferred<unknown[]>();
  const { deps, api } = busyDeps();
  const log: string[] = [];
  (api as unknown as Record<string, unknown>).listThreads = () => list.promise;
  instrument(deps, api, log);
  const p = runDoctor(deps);
  assert.ok(await until(() => log.includes("api.providerInstances:end")));
  for (let i = 0; i < 50; i++) await hop();
  assert.ok(!log.includes("api.close"), `closed while the list was still being read: ${log.join(", ")}`);
  list.resolve([]);
  await p;
  assert.ok(log.indexOf("api.listThreads:end") < log.indexOf("api.close"), "close after the list");

  const never = busyDeps({ closeTimeoutMs: 50, timeoutMs: 100 });
  (never.api as unknown as Record<string, unknown>).listThreads = () => new Promise(() => {});
  const nlog: string[] = [];
  instrument(never.deps, never.api, nlog);
  const q = runDoctor(never.deps);
  assert.equal(await within(q, 3000), "done");
  assert.ok(nlog.includes("api.close"), "closed anyway once the close budget ran out");
  assert.deepEqual((await q).checks.map((c) => c.id), IDS);
});

test("doctor asks every harness for its version together, never more than HARNESS_CHECK_CONCURRENCY at once", async () => {
  const { HARNESS_CHECK_CONCURRENCY: limit } = await import("../../src/ops/doctor.ts");
  const kinds = ["claude", "codex", "pi", "opencode"] as const;
  const harnessIds = (n: number) => Array.from({ length: n }, (_, i) => kinds[i % kinds.length]!);
  for (const ids of [harnessIds(limit), harnessIds(limit + 2)]) {
    const gate = deferred();
    let inFlight = 0, most = 0, asked = 0;
    const { deps } = fakeDeps({
      harnesses: async () => ids.map((id) => ({ id, available: true })),
      findBin: (n) => `C:/bin/${n}.exe`,
      binVersion: async () => { asked++; inFlight++; most = Math.max(most, inFlight); await gate.promise; inFlight--; return "1.0.0"; },
    });
    const p = runDoctor(deps);
    assert.ok(await until(() => asked >= limit), `${ids.length} harnesses: ${asked} asked before any answered`);
    for (let i = 0; i < 50; i++) await hop();
    assert.equal(asked, limit, "one more waits for one of those in flight");
    gate.resolve();
    const { checks } = await p;
    assert.equal(asked, ids.length);
    assert.equal(most, limit);
    assert.deepEqual(checks.filter((c) => c.id.startsWith("harness:")).map((c) => c.id), ids.map((id) => `harness:${id}`));
  }
});

test("doctor finishes when the journal read or T3 Code's instance list never settles: same order, the waiting checks reported", async () => {
  const hang = () => new Promise<never>(() => {});
  const j = fakeDeps({ timeoutMs: 50, readJournal: hang });
  const jc = (await runDoctor(j.deps)).checks;
  assert.deepEqual(jc.map((c) => c.id), IDS);
  assert.equal(by(jc, "pending-mtimes")!.status, "warn");
  assert.equal(by(jc, "quarantine-orphans")!.status, "ok", "it ran with what the journal check had");

  const i = fakeDeps({ timeoutMs: 50, closeTimeoutMs: 50 });
  (i.api as unknown as Record<string, unknown>).providerInstances = hang;
  const p = runDoctor(i.deps);
  assert.equal(await within(p, 3000), "done");
  const ic = (await p).checks;
  assert.deepEqual(ic.map((c) => c.id), IDS);
  for (const id of ["instances", "instance-home-drift"]) assert.equal(by(ic, id)!.status, "fail", id);
  for (const id of ["instance-unpinned", "instance-accounts", "accounts-undiscovered"]) assert.equal(by(ic, id)!.status, "warn", id);
  // T3 Code answered and issued the session; only its instance list was late. Never "unreachable".
  const late = by(ic, "harness:codex")!;
  assert.deepEqual([late.status, late.message, late.fix], ["warn", "sessions found (T3 instance not checked: T3 Code did not list its instances in time)", "Run t3sm doctor again; if it persists, restart T3 Code"]);
  assert.deepEqual([by(ic, "t3-reachable")!.status, by(ic, "t3-token")!.status], ["ok", "ok"]);
  const pt = await assertWordedInPortuguese(late);
  assert.match(pt.replace(/[│|]/g, " ").replace(/\s+/g, " "), /o T3 Code não listou as instâncias a tempo/);
  // T3 Code down: the old wording stays.
  const down = by((await runDoctor(fakeDeps({ probe: async () => false }).deps)).checks, "harness:codex")!;
  assert.deepEqual([down.status, down.message], ["ok", "sessions found (T3 instance not checked: T3 Code unreachable)"]);
  assert.ok(i.calls.includes("close"));
});

test("doctor: T3 Code reachable but its instance list failed: the harness check warns it could not list them", async () => {
  const failedList = fakeDeps();
  (failedList.api as unknown as Record<string, unknown>).providerInstances = async () => { throw new Error("synthetic list failure"); };
  const checks = (await runDoctor(failedList.deps)).checks;
  assert.deepEqual([by(checks, "t3-reachable")!.status, by(checks, "t3-token")!.status], ["ok", "ok"]);
  const row = by(checks, "harness:codex")!;
  assert.deepEqual([row.status, row.message, row.fix], [
    "warn",
    "sessions found (T3 instance not checked: T3 Code could not list its instances)",
    "Run t3sm doctor again; if T3 Code still cannot list its instances, restart it",
  ]);
  assert.deepEqual(checks.map((c) => c.id), IDS);
  const pt = await assertWordedInPortuguese(row);
  assert.match(pt.replace(/[│|]/g, " ").replace(/\s+/g, " "), /o T3 Code não conseguiu listar as instâncias/);
});

test("doctor: T3 Code reachable but no session could be opened: the harness check points at the CLI and session rows", async () => {
  const { T3AuthError } = await import("../../src/t3/errors.ts");
  const noCli = fakeDeps({ resolveCli: () => null }); // t3-token cannot run: no session, so no list
  const refused = fakeDeps({ connect: async () => { throw new T3AuthError("websocket ticket refused (HTTP 403)"); } });
  const slow = fakeDeps({ checkTimeoutsMs: { "t3-token": 30 }, connect: () => new Promise(() => {}) });
  for (const [name, f, failed] of [["no CLI", noCli, "t3-cli"], ["connect refused", refused, "t3-token"], ["connect too slow", slow, "t3-token"]] as const) {
    const checks = (await runDoctor(f.deps)).checks;
    assert.deepEqual([by(checks, "t3-reachable")!.status, by(checks, failed)!.status], ["ok", "fail"], name);
    const row = by(checks, "harness:codex")!;
    assert.deepEqual([row.status, row.message, row.fix], [
      "warn",
      "sessions found (T3 instance not checked: no T3 Code session could be opened; see the T3 Code CLI and T3 Code session rows)",
      "Fix what the T3 Code CLI or T3 Code session row says, then run t3sm doctor again",
    ], name);
    assert.doesNotMatch(row.message, /could not list|unreachable/, name);
    assert.deepEqual(checks.map((c) => c.id), IDS, name);
    const pt = (await assertWordedInPortuguese(row)).replace(/[│|]/g, " ").replace(/\s+/g, " ");
    assert.match(pt, /não foi possível abrir uma sessão no T3 Code; vê as linhas CLI do T3 Code e Sessão no T3 Code/, name);
    assert.match(pt, /Resolve o que dizem as linhas CLI do T3 Code ou Sessão no T3 Code e corre t3sm doctor outra vez/, name);
  }
  // T3 Code down: still "unreachable", an ok row.
  const down = by((await runDoctor(fakeDeps({ probe: async () => false }).deps)).checks, "harness:codex")!;
  assert.deepEqual([down.status, down.message], ["ok", "sessions found (T3 instance not checked: T3 Code unreachable)"]);
});

test("doctor: a future-mtimes timeout, or a throw in one group, leaves every other group's checks and their order intact", async () => {
  const { deps } = fakeDeps({ checkTimeoutsMs: { "future-mtimes": 50 }, futureMtimes: () => new Promise(() => {}) });
  const checks = (await runDoctor(deps)).checks;
  assert.deepEqual(checks.map((c) => c.id), IDS);
  assert.equal(by(checks, "future-mtimes")!.status, "warn");
  assert.deepEqual(checks.filter((c) => c.status !== "ok").map((c) => c.id), ["future-mtimes"]);

  const boom = () => { throw new Error("boom"); };
  const t = fakeDeps({ lockInfo: async () => boom(), readRuntime: async () => boom(), harnesses: async () => boom(), scheduleStatus: async () => boom() });
  const tc = (await runDoctor(t.deps)).checks;
  assert.deepEqual(tc.map((c) => c.id), IDS.filter((id) => !id.startsWith("harness:")).toSpliced(IDS.indexOf("harness:claude"), 0, "harnesses"));
  assert.deepEqual([by(tc, "lock")!.status, by(tc, "lock")!.message], ["warn", "boom"]);
  assert.deepEqual([by(tc, "t3-runtime")!.status, by(tc, "t3-runtime")!.message], ["fail", "boom"]);
  assert.deepEqual([by(tc, "harnesses")!.status, by(tc, "schedule")!.status], ["warn", "warn"]);
  assert.equal(by(tc, "merge-pending")!.status, "ok");
});

test("doctor: Ctrl+C while the groups run closes the T3 Code session once", async () => {
  const { EventEmitter } = await import("node:events");
  const signals = new EventEmitter();
  const exits: number[] = [];
  const gate = deferred();
  const { deps, calls, api } = fakeDeps({ signals, exit: (code: number) => { exits.push(code); }, timeoutMs: 500 });
  const instancesOf = (api as unknown as { providerInstances: () => Promise<ProviderInstanceInfo[]> }).providerInstances;
  (api as unknown as Record<string, unknown>).providerInstances = async () => { await gate.promise; return instancesOf(); };
  deps.scheduleStatus = async () => {
    await until(() => calls.includes("connect") && signals.listenerCount("SIGINT") === 1);
    signals.emit("SIGINT");
    await until(() => exits.length > 0);
    gate.resolve();
    return { kind: "schtasks", installed: true, nextRun: null, detail: "Ready" };
  };
  const { checks } = await runDoctor(deps);
  assert.deepEqual(exits, [130]);
  assert.equal(calls.filter((c) => c === "close").length, 1, "closed once");
  assert.equal(signals.listenerCount("SIGINT"), 0);
  assert.deepEqual(checks.map((c) => c.id), IDS);
});

test("doctor --repair runs every step one after another, exactly as before: the restore ends before the next group starts", async () => {
  const { deps, api } = busyDeps({ repair: true });
  const log: string[] = [];
  instrument(deps, api, log);
  await runDoctor(deps);
  const calls = log.filter((x) => !x.endsWith(":end") || x === "repairMtimes:end");
  assert.deepEqual(calls, REPAIR_SEQUENCE);
  assert.equal(log[log.indexOf("repairMtimes:end") - 1], "repairMtimes", "nothing else ran while the restore did");
});
/** The calls doctor --repair made before its groups could run together (recorded on 0f48459): the sequence it keeps. */
const REPAIR_SEQUENCE: string[] = [
  "stateWritable", "loadConfig", "lockInfo", "readJournal", "repairMtimes", "repairMtimes:end", "journalDamage",
  "futureMtimes", "tmpFs.dirs", "tmpFs.files", "tmpFs.mtimeMs", "tmpFs.files", "tmpFs.files", "tmpFs.files",
  "tmpFs.files", "tmpFs.remove", "disk", "readRuntime", "probe", "resolveCli", "connect", "api.listThreads",
  "api.providerInstances", "api.getConfig", "api.close", "discover", "findBackupDirs", "findBackupDirs",
  "findOrphanedQuarantine", "harnesses", "findBin", "binVersion", "findBin", "binVersion", "findBin", "pluginState",
  "pluginState", "scheduleStatus", "readHeartbeat"
];

test("doctor: Ctrl+C while a harness version probe runs still revokes the session (the child tracker does not re-raise the signal first)", async () => {
  const { EventEmitter } = await import("node:events");
  const { trackChild } = await import("../../src/t3/auth.ts");
  const signals = Object.assign(new EventEmitter(), { pid: 4242, kills: [] as [number, string][], kill(pid: number, sig: string) { this.kills.push([pid, sig]); return true; } });
  const exits: number[] = [];
  const held = deferred();
  const { deps, calls, api } = fakeDeps({ signals, exit: (code: number) => { exits.push(code); }, timeoutMs: 2000 });
  const instancesOf = (api as unknown as { providerInstances: () => Promise<ProviderInstanceInfo[]> }).providerInstances;
  // The T3 checks stay open (session live) while the probe runs.
  (api as unknown as Record<string, unknown>).providerInstances = async () => { await held.promise; return instancesOf(); };
  deps.binVersion = async () => {
    await until(() => calls.includes("connect") && signals.listenerCount("SIGINT") > 0);
    const untrack = trackChild(() => {}, signals); // what defaultRunner does for a real `<bin> --version`
    signals.emit("SIGINT", "SIGINT");
    untrack();
    await until(() => exits.length > 0);
    held.resolve();
    return "2.1.0";
  };
  await runDoctor(deps);
  assert.deepEqual(signals.kills, [], "the signal was not re-raised before the session was revoked");
  assert.equal(calls.filter((c) => c === "close").length, 1, "closed once");
  assert.deepEqual(exits, [130]);
  assert.equal(signals.listenerCount("SIGINT"), 0, "doctor's handler removed when the session closed");
});

test("doctor: on Ctrl+C the session is revoked at once, without waiting for a thread list still being read", async () => {
  const { EventEmitter } = await import("node:events");
  const signals = new EventEmitter();
  const exits: number[] = [];
  let closedBeforeExit = false;
  let prompt = false;
  // A close budget far longer than the test needs (it takes milliseconds) yet under its 60 s timeout: a timer still
  // armed for it afterwards shows in the active resources, and a broken signal path fails the asserts, not the timeout.
  const { deps, calls, api } = fakeDeps({ signals, exit: (code: number) => { closedBeforeExit = calls.includes("close"); exits.push(code); }, closeTimeoutMs: 20_000 });
  let listing = false;
  (api as unknown as Record<string, unknown>).listThreads = () => { listing = true; return new Promise(() => {}); };
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const before = timers();
  deps.scheduleStatus = async () => {
    // The list is being read (doctor's close would wait for it), not a connect still pending.
    await until(() => listing && signals.listenerCount("SIGINT") > 0);
    signals.emit("SIGINT");
    prompt = await until(() => exits.length > 0);
    return { kind: "schtasks", installed: true, nextRun: null, detail: "Ready" };
  };
  await runDoctor(deps);
  assert.ok(listing, "the signal came while the thread list was read");
  assert.ok(prompt, "exit came without waiting for the list (one close budget at most)");
  assert.deepEqual(exits, [130]);
  assert.ok(closedBeforeExit, "revoked before exit");
  assert.equal(calls.filter((c) => c === "close").length, 1);
  assert.ok(timers() <= before, `no close-budget timer left armed: ${before} before, ${timers()} after`);
});

test("doctor: the signal handlers are removed even when closing the session throws", async () => {
  const { EventEmitter } = await import("node:events");
  const signals = new EventEmitter();
  const { deps, api } = fakeDeps({ signals });
  (api as unknown as Record<string, unknown>).close = () => { throw new Error("synthetic close failure"); };
  let installed = 0;
  signals.on("newListener", (name: string) => { if (name === "SIGINT") installed++; });
  await assert.rejects(runDoctor(deps), /synthetic close failure/);
  assert.equal(installed, 1, "installed while the session was open");
  assert.deepEqual([signals.listenerCount("SIGINT"), signals.listenerCount("SIGTERM")], [0, 0]);
});

test("doctor: on Ctrl+C a close() that throws at once still exits 130, with no unhandled rejection", async () => {
  const { EventEmitter } = await import("node:events");
  const signals = new EventEmitter();
  const exits: number[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const gate = deferred();
    const { deps, calls, api } = fakeDeps({ signals, exit: (code: number) => { exits.push(code); }, timeoutMs: 500 });
    (api as unknown as Record<string, unknown>).close = () => { calls.push("close"); throw new Error("synthetic close failure"); };
    const instancesOf = (api as unknown as { providerInstances: () => Promise<ProviderInstanceInfo[]> }).providerInstances;
    (api as unknown as Record<string, unknown>).providerInstances = async () => { await gate.promise; return instancesOf(); };
    deps.scheduleStatus = async () => {
      await until(() => calls.includes("connect") && signals.listenerCount("SIGINT") === 1);
      signals.emit("SIGINT");
      await until(() => exits.length > 0 || calls.includes("close"));
      for (let i = 0; i < 20; i++) await hop();
      gate.resolve();
      return { kind: "schtasks", installed: true, nextRun: null, detail: "Ready" };
    };
    // The normal end shares the same close (one close, memoised): it reports the throw as before.
    await assert.rejects(runDoctor(deps), /synthetic close failure/);
    for (let i = 0; i < 20; i++) await hop();
    assert.deepEqual(exits, [130], "the signal path exits even though close() threw");
    assert.equal(calls.filter((c) => c === "close").length, 1, "closed once");
    assert.deepEqual(unhandled, [], "the throw never escapes as an unhandled rejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("doctor: a connect that lands after its timeout is closed when it arrives; a close() that throws then is swallowed", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    for (const close of [() => { throw new Error("synthetic close failure"); }, async () => { throw new Error("synthetic close failure"); }]) {
      const late = deferred();
      let closed = 0;
      const { deps, api } = fakeDeps({ checkTimeoutsMs: { "t3-token": 30 } });
      (api as unknown as Record<string, unknown>).close = () => { closed++; return close(); };
      deps.connect = async () => { await late.promise; return api; };
      const { checks } = await runDoctor(deps);
      assert.equal(by(checks, "t3-token")!.status, "fail", "the connect outlived its budget");
      late.resolve();
      assert.ok(await until(() => closed === 1), "closed when it arrived");
      for (let i = 0; i < 20; i++) await hop();
    }
    assert.deepEqual(unhandled, [], "the throw never escapes as an unhandled rejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("doctor: backups-present and quarantine-orphans do not wait for T3 Code's instance list; the order stays", async () => {
  const { deps, api } = busyDeps();
  const log: string[] = [];
  const held = deferred();
  instrument(deps, api, log, async (name) => { if (name === "api.providerInstances") await held.promise; });
  const p = runDoctor(deps);
  const early = await until(() => log.includes("findBackupDirs") && log.includes("findOrphanedQuarantine"));
  held.resolve();
  const { checks } = await p;
  assert.ok(early, `read while the instance list was held: ${log.join(", ")}`);
  assert.ok(log.indexOf("discover") > log.indexOf("api.providerInstances:end"), "accounts-undiscovered still waits for it");
  assert.deepEqual(checks.map((c) => c.id), IDS);
});

// ---------- refused-copies: the copies t3sm wrote that T3 Code did not take, computed live ----------

const HOUR_MS = 3_600_000;
const uidN = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const COPY_A = uidN(0xa1);
const COPY_B = uidN(0xb2);
const copyAt = (id: string): string => `${HOME}/.claude/projects/C--work-demo/${id}.jsonl`;

/** A run that started 2 days and an hour before NOW, wrote the copies `ids` (OpenCode conversions) and ended 2 days ago. */
async function copyRun(ids: string[]): Promise<{ runId: string; entries: JournalEntry[] }> {
  const { newRunId } = await import("../../src/core/journal.ts");
  const runId = newRunId(new Date(NOW - 2 * DAY_MS - HOUR_MS));
  const iso = (t: number) => new Date(t).toISOString();
  const entries: JournalEntry[] = [
    { t: "run-start", runId, at: iso(NOW - 2 * DAY_MS - HOUR_MS), command: `apply ${runId}` } as JournalEntry,
    ...ids.map((id, i): JournalEntry => ({
      t: "file-written", runId, path: copyAt(id), sha256: "0".repeat(64), mtimeMs: NOW - 3 * DAY_MS,
      source: { harness: "opencode", nativeId: `ses_${i + 1}`, updatedAt: iso(NOW - 3 * DAY_MS), messageCount: 4 },
    }) as JournalEntry),
    { t: "run-end", runId, at: iso(NOW - 2 * DAY_MS), status: "ok" } as JournalEntry,
  ];
  return { runId, entries };
}

/** An imported thread on another agent: it names no copy and is not one of the Claude threads whose detail counts. */
const CODEX_THREAD = { id: "import:codex:a", projectId: "p", instanceId: "codex", archived: false, title: "t" };

/** fakeDeps with a journal, the copies on disk, a T3 Code that lists `threads`, and a recording threadSessions. */
function refusedDeps(o: { entries: JournalEntry[]; threads?: unknown[]; present?: string[]; stateDir?: string } & Parameters<typeof fakeDeps>[0]) {
  const { entries, threads = [CODEX_THREAD], present, stateDir = tempDirFor("t3sm-doc-refused-"), ...over } = o;
  const onDisk = new Set(present ?? entries.flatMap((e) => (e.t === "file-written" ? [e.path] : [])));
  let journalReads = 0;
  const exists: string[] = [];
  const f = fakeDeps({
    stateDir,
    readJournal: async () => { journalReads++; return entries; },
    fileExists: async (p: string) => { exists.push(p); return onDisk.has(p); },
    ...over,
  });
  const asked: string[] = [];
  const a = f.api as unknown as Record<string, unknown>;
  a.environmentId = "env-test";
  a.listThreads = async () => threads;
  a.threadSessions = async (id: string) => { asked.push(id); return { ok: true, sessionIds: [] }; };
  return { ...f, asked, exists, journalReads: () => journalReads };
}

async function renderedIn(lang: "en" | "pt", checks: Check[]): Promise<string> {
  const { renderDoctor } = await import("../../src/cli/commands/doctor.ts");
  const { makeCliUi } = await import("../../src/cli/ui.ts");
  return renderDoctor(checks, makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 400 }, lang));
}

test("refused-copies: no copy t3sm wrote is missing from T3 Code -> ok, placed after instance-accounts", async () => {
  const { deps } = refusedDeps({ entries: [] });
  const { checks } = await runDoctor(deps);
  assert.deepEqual(checks.map((c) => c.id), IDS);
  const c = by(checks, "refused-copies")!;
  assert.deepEqual([c.status, c.message], ["ok", "Every copy t3sm wrote in the last 30 days is in T3 Code"]);
  assert.deepEqual(c.data, { refused: [], unread: 0 });
});

test("refused-copies: a copy T3 Code did not take, 2 days old -> warn with its ~ path, age and run; the fix names apply and the run's rollback preview", async () => {
  const { runId, entries } = await copyRun([COPY_A, COPY_B]);
  // The run wrote two copies; T3 Code took B (its imported thread is listed), not A.
  const f = refusedDeps({ entries, threads: [CODEX_THREAD, { id: `import:claudeAgent:${COPY_B}`, projectId: "p", instanceId: "claudeAgent", archived: false, title: "t" }] });
  const { checks } = await runDoctor(f.deps);
  const c = by(checks, "refused-copies")!;
  assert.equal(c.status, "warn");
  assert.equal(c.message, `T3 Code did not take 1 copy t3sm wrote: ~/.claude/projects/C--work-demo/${COPY_A}.jsonl (run ${runId}, 2 days ago)`);
  assert.ok(!c.message.includes(HOME) && !c.message.includes("C:\\Users"), "the home folder is shown as ~");
  assert.equal(c.fix, `\`t3sm apply\` tries it again. If T3 Code refuses again, \`t3sm rollback --run ${runId} --dry-run\` shows everything that run did and what undoing it would remove. That run wrote 2 copies in all; T3 Code did not take 1 of them. Or do nothing: t3sm stops looking for a copy 30 days after its run, so this note goes away in 28 days. \`t3sm help not-imported\` says more.`);
  // The age shown is the run's, from its id (the run started 2 days and an hour ago).
  assert.deepEqual(c.data, { refused: [{ runId, copyId: COPY_A, harness: "opencode", nativeId: "ses_1", ageMs: 2 * DAY_MS + HOUR_MS, runCopies: 2 }], unread: 0 });
  assert.ok(!/jsonl|projects|~|[\\/]/.test(JSON.stringify(c.data)), "no key of the data holds a path");
  assert.deepEqual(f.exists, [copyAt(COPY_A)], "one file check, for the one copy left");
  assert.equal(f.journalReads(), 1, "the journal is read once, for pending-mtimes and this check");
  assert.deepEqual(f.asked, [], "no thread detail is requested");
  const en = await renderedIn("en", checks);
  assert.ok(en.includes("Ready, with 1 warning"), "counted as a warning");
});

test("refused-copies: more than three copies are listed three at most, then `, ...`; a run whose every copy was refused is not said to remove more", async () => {
  const { runId, entries } = await copyRun([uidN(1), uidN(2), uidN(3), uidN(4)]);
  const c = by((await runDoctor(refusedDeps({ entries }).deps)).checks, "refused-copies")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, /^T3 Code did not take 4 copies t3sm wrote: (~\/\.claude\/projects\/C--work-demo\/[0-9a-f-]+\.jsonl \(run \d{8}-\d{6}-[0-9a-f]{4}, 2 days ago\), ){2}~\/\S+ \(run \S+, 2 days ago\), \.\.\.$/);
  assert.equal(c.fix, `\`t3sm apply\` tries them again. If T3 Code refuses again, \`t3sm rollback --run ${runId} --dry-run\` shows everything that run did and what undoing it would remove. Or do nothing: t3sm stops looking for a copy 30 days after its run, so this note goes away in 28 days. \`t3sm help not-imported\` says more.`);
  const one = await copyRun([COPY_A]);
  const d = by((await runDoctor(refusedDeps({ entries: one.entries }).deps)).checks, "refused-copies")!;
  assert.equal(d.fix, `\`t3sm apply\` tries it again. If T3 Code refuses again, \`t3sm rollback --run ${one.runId} --dry-run\` shows everything that run did and what undoing it would remove. Or do nothing: t3sm stops looking for a copy 30 days after its run, so this note goes away in 28 days. \`t3sm help not-imported\` says more.`);
});

test("refused-copies: copies from two runs: the fix says how many runs and names the newest copy's, and what else that run wrote", async () => {
  const older = await copyRun([uidN(0x11)]);
  // A newer run: started a day and an hour ago, wrote two copies, ended a day ago; T3 Code took one of them.
  const { newRunId } = await import("../../src/core/journal.ts");
  const runId = newRunId(new Date(NOW - DAY_MS - HOUR_MS));
  const iso = (t: number) => new Date(t).toISOString();
  const newer: JournalEntry[] = [
    { t: "run-start", runId, at: iso(NOW - DAY_MS - HOUR_MS), command: `apply ${runId}` } as JournalEntry,
    ...[uidN(0x21), uidN(0x22)].map((id, i): JournalEntry => ({
      t: "file-written", runId, path: copyAt(id), sha256: "0".repeat(64), mtimeMs: NOW - 3 * DAY_MS,
      source: { harness: "opencode", nativeId: `ses_n${i + 1}`, updatedAt: iso(NOW - 3 * DAY_MS), messageCount: 4 },
    }) as JournalEntry),
    { t: "run-end", runId, at: iso(NOW - DAY_MS), status: "ok" } as JournalEntry,
  ];
  const took = { id: `import:claudeAgent:${uidN(0x22)}`, projectId: "p", instanceId: "claudeAgent", archived: false, title: "t" };
  const c = by((await runDoctor(refusedDeps({ entries: [...older.entries, ...newer], threads: [CODEX_THREAD, took] }).deps)).checks, "refused-copies")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, new RegExp(`^T3 Code did not take 2 copies t3sm wrote: \\S+ \\(run ${runId}, 25 h ago\\), \\S+ \\(run ${older.runId}, 2 days ago\\)$`));
  assert.equal(c.fix, `\`t3sm apply\` tries them again. If T3 Code refuses again, \`t3sm rollback --run <run> --dry-run\` shows everything a run did and what undoing it would remove. These copies come from 2 runs, the newest from run ${runId}. That run wrote 2 copies in all; T3 Code did not take 1 of them. Or do nothing: t3sm stops looking for a copy 30 days after its run, so this note goes away in 29 days. \`t3sm help not-imported\` says more.`);
  const pt = (await assertWordedInPortuguese(c)).replace(/[│|]/g, " ").replace(/\s+/g, " ");
  assert.match(pt, new RegExp(`Estas cópias vêm de 2 execuções, a mais recente da execução ${runId}\\. Essa execução escreveu 2 cópias ao todo; o T3 Code não aceitou 1 delas\\.`));
  assert.match(pt, /o que se remove ao desfazê-la/);
  assert.match(pt, /Ou não faças nada: o t3sm deixa de procurar uma cópia 30 dias depois da execução, por isso esta nota desaparece daqui a 29 dias\./);
});

test("refused-copies: a run with no run-end shows its real age (from its id), not the grace it is given", async () => {
  const { newRunId } = await import("../../src/core/journal.ts");
  const runId = newRunId(new Date(NOW - 7 * HOUR_MS));
  const iso = (t: number) => new Date(t).toISOString();
  const entries: JournalEntry[] = [
    { t: "run-start", runId, at: iso(NOW - 7 * HOUR_MS), command: `apply ${runId}` } as JournalEntry,
    { t: "file-written", runId, path: copyAt(COPY_A), sha256: "0".repeat(64), mtimeMs: NOW - 3 * DAY_MS,
      source: { harness: "opencode", nativeId: "ses_1", updatedAt: iso(NOW - 3 * DAY_MS), messageCount: 4 } } as JournalEntry,
  ];
  const c = by((await runDoctor(refusedDeps({ entries }).deps)).checks, "refused-copies")!;
  assert.equal(c.status, "warn");
  assert.match(c.message, new RegExp(`\\(run ${runId}, 7 h ago\\)$`));
  assert.equal((c.data as { refused: { ageMs: number }[] }).refused[0]!.ageMs, 7 * HOUR_MS);
});

test("refused-copies: copies are shown newest run first by the run's start, so a run with no run-end never jumps ahead of a newer one", async () => {
  const { refusedCopiesCheck } = await import("../../src/ops/doctorChecks.ts");
  const { newRunId } = await import("../../src/core/journal.ts");
  // A run that never ended, started 30 h ago (dated by its grace: about 24 h ago), and one started 26 h ago that ended
  // 25 h ago. Listed by that date the crashed run comes first, with the older age shown.
  const crashed = newRunId(new Date(NOW - 30 * HOUR_MS));
  const ended = newRunId(new Date(NOW - 26 * HOUR_MS));
  const copy = (runId: string, copyId: string, datedAt: number) => ({
    runId, path: copyAt(copyId), copyId, harness: "opencode" as const, nativeId: `ses_${copyId.slice(-2)}`, rehomeCwd: null, datedAt, runCopies: 1, folder: "demo",
  });
  const c = refusedCopiesCheck({
    copies: [copy(crashed, COPY_A, NOW - 30 * HOUR_MS + 6 * HOUR_MS - 10 * 60_000), copy(ended, COPY_B, NOW - 25 * HOUR_MS)],
    unread: 0,
  }, (p) => p.replace(HOME, "~"), NOW);
  assert.equal(c.status, "warn");
  assert.match(c.message, new RegExp(`: \\S+${COPY_B}\\.jsonl \\(run ${ended}, 26 h ago\\), \\S+${COPY_A}\\.jsonl \\(run ${crashed}, 30 h ago\\)$`));
  assert.match(c.fix ?? "", new RegExp(`These copies come from 2 runs, the newest from run ${ended}\\.`));
  assert.deepEqual((c.data as { refused: { runId: string }[] }).refused.map((r) => r.runId), [ended, crashed]);
});

test("refused-copies: the run's other copies are counted against the copies T3 Code did not take, in both languages", async () => {
  const { refusedCopiesCheck } = await import("../../src/ops/doctorChecks.ts");
  const { newRunId } = await import("../../src/core/journal.ts");
  const runId = newRunId(new Date(NOW - 26 * HOUR_MS));
  const copy = (copyId: string) => ({ runId, path: copyAt(copyId), copyId, harness: "opencode" as const, nativeId: `ses_${copyId.slice(-2)}`, rehomeCwd: null, datedAt: NOW - 25 * HOUR_MS, runCopies: 5, folder: "demo" });
  const c = refusedCopiesCheck({ copies: [copy(COPY_A), copy(COPY_B)], unread: 0 }, (p) => p, NOW);
  assert.match(c.fix ?? "", /That run wrote 5 copies in all; T3 Code did not take 2 of them\./);
  const pt = (await assertWordedInPortuguese(c)).replace(/[│|]/g, " ").replace(/\s+/g, " ");
  assert.match(pt, /Essa execução escreveu 5 cópias ao todo; o T3 Code não aceitou 2 delas\./);
});

const ownThread = (id: string) => ({ id, projectId: "p", instanceId: "claudeAgent", archived: false, title: "t", changedAt: "2026-11-11T11:00:00.000Z" });

test("refused-copies: a changed Claude thread may hold a copy -> doctor reads it (nothing saved); it holds none -> warn", async () => {
  const { entries } = await copyRun([COPY_A]);
  const f = refusedDeps({ entries, threads: [CODEX_THREAD, ownThread("own-1")] });
  const c = by((await runDoctor(f.deps)).checks, "refused-copies")!;
  assert.equal(c.status, "warn");
  assert.deepEqual(f.asked, ["own-1"], "the changed thread is read");
  assert.equal((c.data as { unread: number }).unread, 0);
  assert.ok(!existsSync(join(f.deps.stateDir, "t3-sessions.json")), "doctor saves nothing");
});

test("refused-copies: the changed thread doctor reads holds the copy -> ok", async () => {
  const { entries } = await copyRun([COPY_A]);
  const f = refusedDeps({ entries, threads: [CODEX_THREAD, ownThread("own-1")] });
  (f.api as unknown as Record<string, unknown>).threadSessions = async (id: string) => { f.asked.push(id); return { ok: true, sessionIds: [COPY_A] }; };
  const c = by((await runDoctor(f.deps)).checks, "refused-copies")!;
  assert.deepEqual([c.status, c.message], ["ok", "Every copy t3sm wrote in the last 30 days is in T3 Code"]);
});

test("refused-copies: no copy to decide -> no thread is read, however many changed", async () => {
  const f = refusedDeps({ entries: [], threads: [CODEX_THREAD, ownThread("own-1"), ownThread("own-2")] });
  const c = by((await runDoctor(f.deps)).checks, "refused-copies")!;
  assert.equal(c.status, "ok");
  assert.deepEqual(f.asked, []);
});

test("refused-copies: more changed threads than doctor reads -> info, no path, not a warning", async () => {
  const { DOCTOR_DETAIL_LIMIT } = await import("../../src/ops/doctor.ts");
  const { entries } = await copyRun([COPY_A]);
  const threads = [CODEX_THREAD, ...Array.from({ length: DOCTOR_DETAIL_LIMIT + 1 }, (_, i) => ownThread(`own-${i}`))];
  const f = refusedDeps({ entries, threads });
  const { checks } = await runDoctor(f.deps);
  const c = by(checks, "refused-copies")!;
  assert.equal(c.status, "info");
  assert.equal(c.message, "1 copy t3sm wrote may not be in T3 Code; t3sm cannot be sure while 1 T3 Code conversation is unread");
  assert.equal(c.fix, "The next sync cycle, or `t3sm plan`, reads the conversations that changed; run `t3sm doctor` again after it.");
  assert.ok(!/jsonl|~|projects/.test(c.message), "no path");
  assert.equal((c.data as { unread: number }).unread, 1);
  assert.equal(f.asked.length, DOCTOR_DETAIL_LIMIT);
  const en = await renderedIn("en", checks);
  assert.ok(!en.includes("warning"), "information never counts as a warning");
});

/** A threadSessions whose requests stay open until `answerAll`; `started` lists every request, in order. */
function heldOpen() {
  const started: string[] = [];
  const open: Array<() => void> = [];
  const threadSessions = (id: string) => new Promise((resolve) => {
    started.push(id);
    open.push(() => resolve({ ok: true, sessionIds: [] }));
  });
  /** Answers what is open, one event-loop turn at a time: until `until` settles, else for 1000 turns. */
  const answerAll = async (until?: Promise<unknown>): Promise<void> => {
    let settled = false;
    until?.then(() => { settled = true; }, () => { settled = true; });
    for (let turn = 0; until ? !settled : turn < 1000; turn++) {
      if (turn > 1_000_000) throw new Error("doctor did not end");
      open.splice(0).forEach((go) => go());
      await new Promise<void>((r) => setImmediate(r));
    }
  };
  return { started, threadSessions, answerAll, open: () => open.length };
}

test("refused-copies: T3 Code too slow to describe the changed threads -> the unsure note, not a timed-out warning; no detail is asked after", async () => {
  const { entries } = await copyRun([COPY_A]);
  const f = refusedDeps({ entries, threads: [CODEX_THREAD, ...Array.from({ length: 10 }, (_, i) => ownThread(`own-${i}`))], checkTimeoutsMs: { "refused-copies": 400 } });
  const h = heldOpen();
  (f.api as unknown as Record<string, unknown>).threadSessions = h.threadSessions;
  const c = by((await runDoctor(f.deps)).checks, "refused-copies")!;
  assert.equal(c.status, "info");
  assert.equal(c.message, "1 copy t3sm wrote may not be in T3 Code; t3sm cannot be sure while 10 T3 Code conversations are unread");
  // The requests still open answer after the budget ran out and the session was revoked: nothing more is asked.
  const before = h.started.length;
  assert.ok(before <= 4, `${before} asked at once`);
  await h.answerAll();
  assert.equal(h.started.length, before, "no detail asked once the budget ran out");
});

test("refused-copies: Ctrl+C while doctor reads thread details revokes the session and asks for no more details", async () => {
  const { entries } = await copyRun([COPY_A]);
  const { EventEmitter } = await import("node:events");
  const signals = new EventEmitter();
  const exits: number[] = [];
  const f = refusedDeps({ entries, threads: [CODEX_THREAD, ...Array.from({ length: 10 }, (_, i) => ownThread(`own-${i}`))], signals, exit: (code: number) => { exits.push(code); } });
  const h = heldOpen();
  (f.api as unknown as Record<string, unknown>).threadSessions = (id: string) => {
    if (h.started.length === 0) signals.emit("SIGINT"); // Ctrl+C as the first detail is asked for
    return h.threadSessions(id);
  };
  const done = runDoctor(f.deps);
  await h.answerAll(done);
  assert.deepEqual(exits, [130]);
  assert.ok(f.calls.includes("close"), "the session is revoked");
  assert.ok(h.started.length <= 4, `${h.started.length} details asked after Ctrl+C`);
});

test("refused-copies: a changed thread T3 Code cannot describe -> info naming it unreadable, not unread, in both languages", async () => {
  const { entries } = await copyRun([COPY_A]);
  const f = refusedDeps({ entries, threads: [CODEX_THREAD, ownThread("own-1")] });
  (f.api as unknown as Record<string, unknown>).threadSessions = async (id: string) => { f.asked.push(id); return { ok: false, why: "shape" }; };
  const { checks } = await runDoctor(f.deps);
  const c = by(checks, "refused-copies")!;
  assert.equal(c.status, "info");
  assert.equal(c.message, "1 copy t3sm wrote may not be in T3 Code; t3sm could not read 1 T3 Code conversation that may hold it");
  assert.equal(c.fix, "T3 Code did not give that conversation's details; run `t3sm doctor` again later.");
  assert.deepEqual((c.data as { unread: number; unreadable: number }).unreadable, 1);
  const pt = await renderedIn("pt", checks);
  assert.match(pt, /o t3sm não conseguiu ler 1 conversa do T3 Code que a pode ter/);
});

test("refused-copies: a copy a thread under another id names (t3sm's memory) is in T3 Code -> ok; no detail asked, t3-sessions.json byte-identical", async () => {
  const { saveSessionMemory } = await import("../../src/core/t3Sessions.ts");
  const { entries } = await copyRun([COPY_A]);
  const state = tempDirFor("t3sm-doc-refused-mem-");
  // own-1 named copy A when it was last read, and the list shows it unchanged since. own-old is no longer listed: a run
  // that saves would mark it gone; doctor saves nothing.
  await saveSessionMemory(state, { environmentId: "env-test", threads: {
    "own-1": { changedAt: "2026-11-10T00:00:00.000Z", readAt: NOW - DAY_MS, sessions: [COPY_A] },
    "own-old": { changedAt: "2026-11-01T00:00:00.000Z", readAt: NOW - 5 * DAY_MS, sessions: [uidN(9)] },
  } });
  const before = readFileSync(join(state, "t3-sessions.json"));
  const f = refusedDeps({ entries, stateDir: state, threads: [CODEX_THREAD, { id: "own-1", projectId: "p", instanceId: "claudeAgent", archived: false, title: "t", changedAt: "2026-11-10T00:00:00.000Z" }] });
  const c = by((await runDoctor(f.deps)).checks, "refused-copies")!;
  assert.deepEqual([c.status, c.message], ["ok", "Every copy t3sm wrote in the last 30 days is in T3 Code"]);
  assert.deepEqual(f.asked, [], "threadSessions is never called");
  assert.deepEqual(f.exists, [], "a copy T3 Code holds is not looked for on disk");
  assert.ok(readFileSync(join(state, "t3-sessions.json")).equals(before), "t3-sessions.json is byte-identical");
});

test("refused-copies: T3 Code not running -> skip, needs T3 Code; without the file check -> ok, not checked", async () => {
  const { entries } = await copyRun([COPY_A]);
  const down = refusedDeps({ entries, probe: async () => false });
  const c = by((await runDoctor(down.deps)).checks, "refused-copies")!;
  assert.deepEqual([c.status, c.message], ["skip", "needs a running T3 Code"]);
  const noFs = refusedDeps({ entries, fileExists: undefined });
  const d = by((await runDoctor(noFs.deps)).checks, "refused-copies")!;
  assert.deepEqual([d.status, d.message, d.data], ["ok", "not checked", undefined]);
});

/** A state folder whose memory says own-1 named b's converted transcript (as a plan left it). */
async function codexMemory(): Promise<string> {
  const { uuidV5 } = await import("../../src/core/uuid.ts");
  const { saveSessionMemory } = await import("../../src/core/t3Sessions.ts");
  const state = tempDirFor("t3sm-doc-refused-codex-");
  await saveSessionMemory(state, { environmentId: "env-test", threads: { "own-1": { changedAt: "2026-11-10T00:00:00.000Z", readAt: NOW - DAY_MS, sessions: [uuidV5("codex:b")] } } });
  return state;
}
const OWN_1 = { id: "own-1", projectId: "p", instanceId: "claudeAgent", archived: false, title: "t", changedAt: "2026-11-10T00:00:00.000Z" };
const CODEX_HARNESS: Partial<DoctorDeps> = {
  harnesses: async () => [{ id: "codex", available: true, importable: 2, convertible: 0, skipped: 0, sessionIds: ["a", "b"] }],
  findBin: (n) => (n === "codex" ? "C:/bin/codex.exe" : null),
  binVersion: async () => "codex-cli 0.167.0",
};

test("refused-copies: the Codex 'already in T3' count reads the list and t3sm's memory", async () => {
  const { entries } = await copyRun([COPY_A]);
  // a: its imported thread is listed; b: the memory says own-1 names its conversion.
  const f = refusedDeps({ entries, stateDir: await codexMemory(), threads: [CODEX_THREAD, OWN_1], ...CODEX_HARNESS });
  const checks = (await runDoctor(f.deps)).checks;
  assert.equal(by(checks, "harness:codex")!.message, "codex-cli 0.167.0 · 2 importable natively, 0 convertible (compressed), 0 skipped; 2 already in T3 Code");
  assert.equal(by(checks, "refused-copies")!.status, "warn");
});

test("refused-copies: T3 Code's instance list hung or failed: a skip (the instances check says why), doctor ends in time, the Codex count still reads the memory", async () => {
  const { entries } = await copyRun([COPY_A]);
  for (const [what, list] of [["hung", () => new Promise<never>(() => {})], ["failed", async () => { throw new Error("synthetic list failure"); }]] as const) {
    const f = refusedDeps({ entries, stateDir: await codexMemory(), threads: [CODEX_THREAD, OWN_1], timeoutMs: 50, closeTimeoutMs: 50, ...CODEX_HARNESS });
    (f.api as unknown as Record<string, unknown>).providerInstances = list;
    const p = runDoctor(f.deps);
    assert.equal(await within(p, 3000), "done", what);
    const checks = (await p).checks;
    assert.deepEqual(checks.map((c) => c.id), IDS.filter((id) => id !== "harness:claude" && id !== "harness:pi"), what);
    assert.equal(by(checks, "instances")!.status, "fail", what);
    const c = by(checks, "refused-copies")!;
    assert.deepEqual([c.status, c.message], ["skip", "needs instances"], what);
    assert.match(by(checks, "harness:codex")!.message, /; 2 already in T3 Code/, what);
    assert.deepEqual(f.asked, [], `${what}: no thread detail is requested`);
    assert.ok(f.calls.includes("close"), `${what}: the session is closed`);
  }
});

test("refused-copies: an instances warning (an account with no instance) still lets the check run", async () => {
  const { entries } = await copyRun([COPY_A]);
  const f = refusedDeps({ entries, instances: [inst("claudeAgent", "C:\\Users\\demo\\.claude")] });
  const checks = (await runDoctor(f.deps)).checks;
  assert.equal(by(checks, "instances")!.status, "warn");
  assert.equal(by(checks, "refused-copies")!.status, "warn");
});

test("refused-copies: worded in Portuguese from the catalogue (warn and info), named on screen", async () => {
  const { entries } = await copyRun([COPY_A]);
  const warn = by((await runDoctor(refusedDeps({ entries }).deps)).checks, "refused-copies")!;
  const pt = (await assertWordedInPortuguese(warn)).replace(/[│|]/g, " ").replace(/\s+/g, " ");
  assert.match(pt, /O T3 Code não aceitou 1 cópia que o t3sm escreveu: ~\/\.claude\/projects\/C--work-demo\/[0-9a-f-]+\.jsonl \(execução \d{8}-\d{6}-[0-9a-f]{4}, há 2 dias\)/);
  assert.match(pt, /t3sm apply/);
  // A thread doctor reads but T3 Code does not describe: it may still hold the copy.
  const shy = refusedDeps({ entries, threads: [{ id: "own-1", projectId: "p", instanceId: "claudeAgent", archived: false, title: "t" }] });
  (shy.api as unknown as Record<string, unknown>).threadSessions = async () => ({ ok: false, why: "unreachable" });
  const info = by((await runDoctor(shy.deps)).checks, "refused-copies")!;
  assert.equal(info.status, "info");
  assert.ok(info.say!.every((p) => /^doctor\.say\./.test(p.key)));
  const screen = await renderedIn("pt", [info]);
  assert.ok(!screen.includes(info.message) && !screen.includes(info.fix!), "no English on the Portuguese screen");
  assert.match(screen.replace(/[│|]/g, " ").replace(/\s+/g, " "), /1 cópia que o t3sm escreveu pode não estar no T3 Code/);
});

test("refused-copies: --repair changes nothing this check sees", async () => {
  const run = await copyRun([COPY_A, COPY_B]);
  // A file time an interrupted run left bumped: --repair restores it.
  const entries: JournalEntry[] = [{ t: "mtime-bump", runId: "r1", files: [{ path: "C:/x/a.jsonl", atimeMs: 1, mtimeMs: 2, targetMtimeMs: 3 }] } as JournalEntry, ...run.entries];
  const plain = refusedDeps({ entries });
  const before = by((await runDoctor(plain.deps)).checks, "refused-copies")!;
  const repaired = refusedDeps({ entries, repair: true });
  const after = by((await runDoctor(repaired.deps)).checks, "refused-copies")!;
  assert.ok(repaired.calls.includes("repair") && !plain.calls.includes("repair"), "the repair ran");
  assert.equal(before.status, "warn");
  assert.deepEqual(after, before);
  assert.deepEqual([plain.journalReads(), repaired.journalReads()], [1, 1]);
});

test("defaultDoctorDeps: refused-copies shares the one journal read, and checks the copy on disk", async () => {
  const root = tempDirFor("t3sm-doc-refused-default-");
  const home = join(root, "home");
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  const { newRunId } = await import("../../src/core/journal.ts");
  const now = Date.now();
  const runId = newRunId(new Date(now - 2 * DAY_MS - HOUR_MS));
  const dir = join(home, ".claude", "projects", "C--work-demo");
  mkdirSync(dir, { recursive: true });
  const copy = join(dir, `${COPY_A}.jsonl`);
  writeFileSync(copy, "{}\n");
  const iso = (t: number) => new Date(t).toISOString();
  const text = [
    { t: "run-start", runId, at: iso(now - 2 * DAY_MS - HOUR_MS), command: `apply ${runId}` },
    { t: "file-written", runId, path: copy, sha256: "0".repeat(64), mtimeMs: now - 3 * DAY_MS, source: { harness: "opencode", nativeId: "ses_1", updatedAt: iso(now - 3 * DAY_MS), messageCount: 4 } },
    { t: "run-end", runId, at: iso(now - 2 * DAY_MS), status: "ok" },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(join(state, "journal.jsonl"), text);
  const reads: string[] = [];
  const deps = defaultDoctorDeps({ home, env: { T3SM_HOME: state }, repair: false, readJournalFile: async (path) => { reads.push(path); return text; } });
  const api = {
    environmentId: "env-test",
    listThreads: async () => [CODEX_THREAD],
    providerInstances: async () => [inst("claudeAgent", join(home, ".claude"))],
    getConfig: async () => ({ settings: { providerInstances: {} }, providers: [] }),
    threadSessions: async () => { throw new Error("doctor asks for no thread detail"); },
    close: async () => {},
  } as unknown as T3Api;
  const online = {
    readRuntime: async () => ({ origin: "http://127.0.0.1:3773", port: 3773, serverVersion: "0.1.9-nightly.20261110.4465", pid: 42 }),
    probe: async () => true, resolveCli: () => join(home, "t3.cmd"), connect: async () => api,
    harnesses: async () => [], findBin: () => null, scheduleStatus: async () => ({ kind: "schtasks", installed: false, nextRun: null, detail: null }),
  };
  const checks = (await runDoctor({ ...deps, ...online })).checks;
  assert.deepEqual(reads.filter((p) => /journal\.jsonl$/.test(p)), [join(state, "journal.jsonl")], "one read of the journal");
  const c = by(checks, "refused-copies")!;
  assert.equal(c.status, "warn", c.message);
  assert.match(c.message, new RegExp(`^T3 Code did not take 1 copy t3sm wrote: ~[\\\\/]\\.claude[\\\\/]projects[\\\\/]C--work-demo[\\\\/]${COPY_A}\\.jsonl \\(run ${runId}, 2 days ago\\)$`));
  assert.ok(!c.message.includes(home), "no home folder in the message");
});
