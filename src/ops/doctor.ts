// `t3sm doctor`: the first command a new user runs. Read-only: it writes nothing except, with --repair, the restore of
// pending transcript file times (under the state-dir lock) and the old `.tmp` files t3sm's own writes left in its state
// folder (tmpLeftovers.ts: only those files, nothing in an agent's folder). It opens at most one T3 session (read-only scopes) and
// revokes it before returning. Every check is isolated and bounded by a timeout (its own, or the default 10 s): a throw
// or a timeout is `fail` only for the checks that block t3sm (CRITICAL_CHECKS); for every other check it is a `warn`, so
// a slow, large home never reads as a problem to fix.
//
// The checks run in groups (the journal, this shell and the state folder, T3 Code, accounts on disk, harnesses, the
// background sync), each one check after another inside (the accounts group's disk checks do not wait for T3 Code's
// instance list). After the first checks of this machine the groups start together, and their results are printed in
// this fixed order whatever order they finish in. What one group reads from another waits on a gate. With --repair
// every group runs after the one before, as a sequential doctor did.
//
// Next to it: doctorCheck.ts (a check and its wording), doctorChecks.ts (checks that only word what was read) and
// doctorDeps.ts (what doctor reads through, and defaultDoctorDeps).

import { join } from "node:path";
import { hostname, uptime } from "node:os";
import type { AccountConfig, Config, HarnessId, JournalEntry } from "../core/types.ts";
import { ConfigError, defaultConfig } from "../core/config.ts";
import { expandHome, sameCwd, tildePath } from "../core/paths.ts";
import { ACTIVE_WINDOW_MS } from "../core/activity.ts";
import { pendingMtimePaths } from "../core/journal.ts";
import { rebootedSince } from "../core/lock.ts";
import type { ServerRuntime } from "../t3/runtime.ts";
import type { ProviderInstanceInfo, T3Api, T3Thread } from "../t3/api.ts";
import { heldThreads, rememberedThreads } from "./threadSessions.ts";
import { copyFacts, findRefusedCopies } from "./refusedCopies.ts";
import { checkCompat, TESTED_VERSIONS } from "../t3/compat.ts";
import { describeError, oneLine } from "./errorCodes.ts";
import { STOP_SIGNALS } from "../apply/applyTypes.ts";
import { futureLeftovers } from "../apply/exposure.ts";
import { formatSources } from "./discoverAccounts.ts";
import { QUARANTINE_DIR } from "./quarantine.ts";
import { watcherHealth } from "./watcherHealth.ts";
import { sessionForms, sessionIdsInT3 } from "../sources/registry.ts";
import { inOrder } from "../core/ordered.ts";
import type { FileTime } from "../sources/types.ts";
import { maskEmail } from "../core/mask.ts";
import { ok, part, said, scrub, skip, type Check, type CheckData, type SayPart } from "./doctorCheck.ts";
import { instanceAccountsCheck, instancesCheck, journalDamageCheck, mergePendingCheck, pluginCheck, refusedCopiesCheck, scheduleCheck, stateSizeCheck, t3SessionsSizeCheck, tmpLeftoversCheck, watcherCheck } from "./doctorChecks.ts";
import type { DiskReport } from "./tidyPlan.ts";
import { findTmpLeftovers, removeTmpLeftovers } from "./tmpLeftovers.ts";
import type { DoctorDeps, HarnessStatus, SignalSource } from "./doctorDeps.ts";

export { sayText, type Check, type CheckData, type CheckStatus, type SayPart } from "./doctorCheck.ts";
export { defaultDoctorDeps, type DoctorDeps, type DoctorOptions, type HarnessStatus, type SignalSource } from "./doctorDeps.ts";

const MIN_NODE: [number, number] = [22, 18];
const LOCK_OLD_MS = 6 * 3600_000;
const DEFAULT_TIMEOUT_MS = 10_000;
/**
 * Checks with their own budget: future-mtimes stats every native transcript (thousands on a large home, cold), and
 * harnesses may snapshot the OpenCode db. Both degrade to a warn when they run out of time.
 */
export const CHECK_TIMEOUTS_MS: Readonly<Record<string, number>> = { "future-mtimes": 45_000, harnesses: 30_000, "refused-copies": 30_000 };
/**
 * Changed T3 Code threads refused-copies reads at most, and only when a copy is still to be decided: without the read,
 * any conversation in use since the last sync cycle kept the check unsure. Nothing read is saved (doctor writes nothing).
 */
export const DOCTOR_DETAIL_LIMIT = 40;
/** The only checks whose throw or timeout is a FAIL: without them t3sm cannot run (or would import wrongly). */
const CRITICAL_CHECKS = new Set(["node-version", "state-dir", "config", "t3-runtime", "t3-reachable", "t3-version", "t3-cli", "t3-token", "instances", "instance-home-drift"]);
const HARNESS_BIN: Record<HarnessId, string> = { claude: "claude", codex: "codex", pi: "pi", opencode: "opencode", antigravity: "agy" };
const HARNESS_DRIVER: Partial<Record<HarnessId, string>> = { codex: "codex", pi: "pi" };

export { maskEmail };

export { pendingMtimePaths };

class CheckTimeout extends Error {}

const CLOSE_TIMEOUT_MS = 3_000;
/** The most harness version probes (`<bin> --version`) doctor runs at once. */
export const HARNESS_CHECK_CONCURRENCY = 4;

/** Settles when `p` settles (either way) or after `ms`, whichever comes first; the timer is always cleared. */
function bounded(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.then(() => {}, () => {}), new Promise<void>((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
}

/** `p`'s value, "failed" when it rejects, or "late" when it has not settled after `ms`; the timer is always cleared. */
function valueWithin<T>(p: Promise<T>, ms: number): Promise<{ value: T } | "failed" | "late"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.then((value) => ({ value }), () => "failed" as const),
    new Promise<"late">((r) => { timer = setTimeout(() => r("late"), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** What one group waits for from another: `wait` settles once `open()` was called (again: nothing more). */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => { open = r; });
  return { wait, open };
}

export async function runDoctor(deps: DoctorDeps): Promise<{ checks: Check[] }> {
  const { home, platform } = deps;
  const budgetOf = (id: string): number => deps.checkTimeoutsMs?.[id] ?? CHECK_TIMEOUTS_MS[id] ?? deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const t = (p: string) => tildePath(p, home, platform);
  const win = platform === "win32";
  const openT3 = [part(win ? "doctor.fix.openT3.win" : "doctor.fix.openT3.other")];
  const slowFix = [part("doctor.fix.slow")];

  /** Runs one check into `out`; never throws. `onTimeout` (optional) builds the check's own result when its budget runs out (e.g. how far a walk got). */
  async function run(out: Check[], id: string, fn: () => Promise<Check | Check[]>, onTimeout?: (budgetMs: number) => Check): Promise<void> {
    const budget = budgetOf(id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const r = await Promise.race([
        fn(),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new CheckTimeout()), budget); }),
      ]);
      out.push(...(Array.isArray(r) ? r : [r]));
    } catch (e) {
      if (e instanceof CheckTimeout && onTimeout) { out.push(onTimeout(budget)); return; }
      const s = budget / 1000;
      const msg = e instanceof CheckTimeout ? [part("doctor.say.timeout", { s })] : [part("doctor.say.error", { error: oneLine(describeError(e).message.replace(/^Unexpected error: /, "")) })];
      if (CRITICAL_CHECKS.has(id)) out.push(said(id, "fail", msg));
      else if (e instanceof CheckTimeout) out.push(said(id, "warn", [part("doctor.say.timeoutWarn", { s })], slowFix));
      else out.push(said(id, "warn", msg));
    } finally {
      clearTimeout(timer);
    }
  }
  const needsT3 = (id: string): Check => skip(id, part("doctor.say.needsT3"));
  const needs = (id: string, check: string): Check => skip(id, part("doctor.say.needs", { check }));

  // ---------- this machine: first, on its own (every other group needs `effective`) ----------
  const base: Check[] = [];
  await run(base, "node-version", async () => {
    const [maj = 0, min = 0] = deps.nodeVersion.split(".").map(Number);
    const good = maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1]);
    return good ? ok("node-version", part("doctor.say.nodeVersion.ok", { version: deps.nodeVersion }))
      : said("node-version", "fail", [part("doctor.say.nodeVersion.old", { version: deps.nodeVersion, min: MIN_NODE.join(".") })], [part("doctor.fix.nodeVersion")]);
  });

  await run(base, "state-dir", async () => {
    const why = await deps.stateWritable();
    return why === null ? ok("state-dir", part("doctor.say.stateDir.ok", { dir: t(deps.stateDir) }))
      : said("state-dir", "fail", [part("doctor.say.stateDir.fail", { dir: t(deps.stateDir), why })], [part("doctor.fix.stateDir")]);
  });

  let config: Config | null = null;
  let configValid = true;
  await run(base, "config", async () => {
    try {
      config = await deps.loadConfig();
    } catch (e) {
      configValid = false;
      if (e instanceof ConfigError) {
        return said("config", "fail", [part("doctor.say.config.invalid", { error: oneLine(e.message.split("\n").slice(0, 2).join(" ")) })], [part("doctor.fix.config")]);
      }
      throw e;
    }
    if (config === null) return ok("config", part("doctor.say.config.none"));
    const c = config as Config;
    return ok("config", part("doctor.say.config.ok", { n: c.accounts.length, ids: c.accounts.map((a) => a.id).join(", "), default: c.defaultAccount }));
  });
  let accounts: AccountConfig[] = [];
  try { accounts = config !== null ? (config as Config).accounts : configValid ? await deps.detectAccounts() : []; } catch { accounts = []; }
  const expanded = accounts.map((a) => ({ ...a, home: expandHome(a.home, home) }));
  const effective: Config = config ?? defaultConfig(expanded);

  // What a group reads from another waits on a gate. Each opens right after the check that settles its value returns
  // (run never throws and is bounded, so a check that passed, threw or timed out opens it all the same), and again in
  // its group's finally.
  const journalRead = gate(); // `journal`: pending-mtimes read it (or left it empty)
  const reachableKnown = gate(); // `reachable`: t3-reachable answered
  const sessionKnown = gate(); // `threadIdsP`: started, or not, once t3-token ended
  const instancesKnown = gate(); // `instancesP`: started, or not, once the instances check ended

  // ---------- the journal ----------
  let journal: JournalEntry[] = [];
  // Read once, whoever asks first: pending-mtimes and refused-copies (which runs in the T3 group) share it. A read that
  // never settles stays one: each check that waits on it runs out of its own budget.
  let journalP: Promise<JournalEntry[]> | null = null;
  const readJournal = (): Promise<JournalEntry[]> => (journalP ??= deps.readJournal());
  async function journalGroup(out: Check[]): Promise<void> {
    try {
      await run(out, "lock", async () => {
        const info = await deps.lockInfo();
        if (info === null) return ok("lock", part("doctor.say.lock.free"));
        const file = t(join(deps.stateDir, "lock"));
        if (info.hostname !== (deps.hostname ?? hostname())) {
          // A shared state folder: the pid means nothing here, and t3sm never takes over another machine's lock.
          const what = part("doctor.say.lock.otherMachine", { pid: info.pid, ageMs: info.ageMs });
          return info.ageMs > LOCK_OLD_MS ? said("lock", "warn", [what], [part("doctor.fix.lock.otherMachine", { file })]) : ok("lock", what);
        }
        if (rebootedSince(info.uptimeSec, (deps.uptime ?? uptime)())) return ok("lock", part("doctor.say.lock.rebooted"));
        const alive = deps.pidAlive(info.pid);
        if (!alive) return ok("lock", part("doctor.say.lock.gone", { pid: info.pid }));
        if (info.ageMs > LOCK_OLD_MS) return said("lock", "warn", [part("doctor.say.lock.old", { ageMs: info.ageMs, pid: info.pid })], [part("doctor.fix.lock.old", { file })]);
        return ok("lock", part("doctor.say.lock.held", { pid: info.pid, ageMs: info.ageMs }));
      });

      await run(out, "pending-mtimes", async () => {
        journal = await readJournal();
        const pending = pendingMtimePaths(journal, platform);
        if (pending.length === 0) return ok("pending-mtimes", part("doctor.say.pendingMtimes.none"));
        const what = part("doctor.say.pendingMtimes.left", { n: pending.length });
        if (!deps.repair) return said("pending-mtimes", "warn", [what], [part("doctor.fix.pendingMtimes")]);
        const r = await deps.repairMtimes();
        if (r === null) return said("pending-mtimes", "warn", [what, part("doctor.say.pendingMtimes.busy")], [part("doctor.fix.pendingMtimes.busy")]);
        const parts = [part("doctor.say.pendingMtimes.restored", { n: r.restored.length })];
        if (r.missing.length) parts.push(part("doctor.say.pendingMtimes.gone", { n: r.missing.length }, ", "));
        if (r.skippedModified.length) parts.push(part("doctor.say.pendingMtimes.edited", { n: r.skippedModified.length }, ", "));
        if (r.failed.length) {
          parts.push(part("doctor.say.pendingMtimes.failed", { n: r.failed.length, error: r.failed[0]!.error }, ", "));
          return said("pending-mtimes", "warn", parts, [part("doctor.fix.pendingMtimes.failed")]);
        }
        return said("pending-mtimes", "ok", parts);
      });
      journalRead.open();

      await run(out, "journal-damaged-lines", async () => journalDamageCheck(deps.journalDamage ? await deps.journalDamage() : null));

      // Streamed: only files already ahead are kept. At its budget the walk is stopped and the check reports how far it got.
      let checked = 0;
      let stop = false;
      const ahead: FileTime[] = [];
      const leftovers = () => futureLeftovers(ahead, journal, deps.now(), platform);
      const list = (paths: string[]) => `${paths.slice(0, 3).map((p) => t(p)).join(", ")}${paths.length > 3 ? ", ..." : ""}`;
      const fix = [part("doctor.fix.futureMtimes")];
      await run(out, "future-mtimes", async () => {
        if (!deps.futureMtimes) return ok("future-mtimes", part("doctor.say.futureMtimes.unchecked"));
        const src = deps.futureMtimes(effective);
        const horizon = deps.now() + ACTIVE_WINDOW_MS;
        for await (const f of src instanceof Promise ? await src : src) {
          if (stop) break;
          checked++;
          if (f.mtimeMs > horizon) ahead.push(f);
        }
        const found = leftovers();
        if (found.length === 0) return ok("future-mtimes", part("doctor.say.futureMtimes.none", { n: checked }));
        return said("future-mtimes", "warn", [part("doctor.say.futureMtimes.found", { n: found.length, list: list(found) })], fix);
      }, (ms) => {
        stop = true;
        const found = leftovers();
        const sofar = found.length === 0 ? part("doctor.say.futureMtimes.timeoutNone") : part("doctor.say.futureMtimes.timeoutSome", { n: found.length, list: list(found) });
        return said("future-mtimes", "warn", [part("doctor.say.futureMtimes.timeout", { s: ms / 1000, n: checked }), sofar], found.length === 0 ? slowFix : fix);
      });
    } finally {
      journalRead.open();
    }
  }

  // ---------- this shell and the state folder ----------
  async function localGroup(out: Check[]): Promise<void> {
    await run(out, "claude-env", async () => {
      const v = deps.env["CLAUDE_CONFIG_DIR"];
      if (!v) return ok("claude-env", part("doctor.say.claudeEnv.unset"));
      return said("claude-env", "warn", [part("doctor.say.claudeEnv.set", { dir: t(v) })], [part(win ? "doctor.fix.claudeEnv.win" : "doctor.fix.claudeEnv.other")]);
    });

    await run(out, "tmp-leftovers", async () => {
      if (!deps.tmpFs) return ok("tmp-leftovers", part("doctor.say.tmp.unchecked"));
      const found = await findTmpLeftovers(deps.stateDir, deps.tmpFs, deps.now());
      return tmpLeftoversCheck(found, found.length > 0 && deps.repair ? await removeTmpLeftovers(found, deps.tmpFs) : null, t);
    });

    // One measurement of the state folder serves both size checks.
    let diskP: Promise<DiskReport> | null = null;
    const disk = (): Promise<DiskReport> => (diskP ??= deps.disk!());
    await run(out, "state-size", async () => stateSizeCheck(deps.disk ? await disk() : null));
    await run(out, "t3-sessions-size", async () => t3SessionsSizeCheck(deps.disk ? await disk() : null));
  }

  // ---------- T3 Code ----------
  let rt: ServerRuntime | null = null;
  let reachable = false;
  let cli: string | null = null;
  // ---- the one T3 session: revoked when the T3 checks end, or on Ctrl+C / SIGTERM (bounded), never awaited unboundedly.
  let connecting: Promise<T3Api> | null = null;
  let api: T3Api | null = null;
  let closing: Promise<void> | null = null;
  const interrupted = gate(); // a signal came: stop waiting for the thread list, revoke now
  const closeBudget = deps.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
  /**
   * wait=true (signal): give a pending connect the close budget too. wait=false (normal end): a pending connect is
   * closed whenever it arrives. Never mid-list: a thread list read on the session settles first (within the close
   * budget), unless a signal comes, which revokes at once (the process is about to exit: one close budget at most).
   * `closing` is set before anything is awaited, so a signal and the normal end close once.
   */
  /** No more thread details: their budget ran out, or the session is being revoked (normal end or a signal). */
  let readsOver = false;
  const closeSession = (wait: boolean): Promise<void> => {
    readsOver = true;
    if (closing) return closing;
    closing = (async () => {
      const listing = threadIdsP as Promise<Set<string> | null> | null;
      // The signal is raced inside the bound, so its timer is cleared when the signal wins too.
      if (listing !== null) await bounded(Promise.race([listing, interrupted.wait]), closeBudget);
      const open = api as T3Api | null;
      const pending = connecting as Promise<T3Api> | null;
      if (open !== null) await bounded(open.close(), closeBudget);
      else if (pending !== null && wait) await bounded(pending.then((a) => a.close()), closeBudget);
      // Nobody awaits this close: a connect that fails, or a close that throws or rejects, is swallowed here.
      else if (pending !== null) void pending.then((a) => a.close()).catch(() => {});
    })();
    return closing;
  };
  const signals = deps.signals ?? (process as unknown as SignalSource);
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  let listening = false;
  // Registered with `on`, removed only once the session is closed: while it is registered, the tracker of a running
  // child (a harness version probe, src/t3/auth.ts trackChild) sees a listener and does not re-raise the signal on the
  // process before the session is revoked. A second signal changes nothing.
  let signalled = false;
  const onSignal = () => {
    if (signalled) return;
    signalled = true;
    interrupted.open();
    // A close that throws (at once or later) is the normal end's to report: the signal path exits either way.
    void closeSession(true).then(() => exit(130), () => exit(130));
  };

  /** The session the API checks may use: only when t3-token reported ok (a connect landing after its timeout is not used). */
  let live: T3Api | null = null;
  let instancesP: Promise<ProviderInstanceInfo[]> | null = null;
  let settingsP: ReturnType<T3Api["getConfig"]> | null = null;
  let threadIdsP: Promise<Set<string> | null> | null = null;
  /** T3 Code's thread list, and `now()` from before it was asked for (HeldOptions.listedAt). */
  let listP: Promise<T3Thread[]> | null = null;
  let listedAt = 0;
  /** The instances check read the instance list (whatever it then said about it). */
  let instancesRead = false;
  const instances = (): Promise<ProviderInstanceInfo[]> => (instancesP ??= (live as T3Api).providerInstances());
  const settings = (): ReturnType<T3Api["getConfig"]> => (settingsP ??= (live as T3Api).getConfig());
  const claudeInstances = async () => (await instances()).filter((i) => i.driver === "claudeAgent");
  const needApi = (id: string) => (reachable ? needs(id, "t3-token") : needsT3(id));

  async function t3Group(out: Check[]): Promise<void> {
    try {
      await run(out, "t3-runtime", async () => {
        rt = await deps.readRuntime();
        if (rt === null) return said("t3-runtime", "fail", [part("doctor.say.t3Runtime.none")], openT3);
        return ok("t3-runtime", part("doctor.say.t3Runtime.ok", { version: rt.serverVersion, origin: rt.origin }));
      });
      await run(out, "t3-reachable", async () => {
        if (rt === null) return needs("t3-reachable", "t3-runtime");
        reachable = await deps.probe(rt);
        const origin = (rt as ServerRuntime).origin;
        return reachable ? ok("t3-reachable", part("doctor.say.t3Reachable.ok", { origin }))
          : said("t3-reachable", "fail", [part("doctor.say.t3Reachable.fail", { origin })], openT3);
      });
      reachableKnown.open();
      await run(out, "t3-version", async () => {
        if (!reachable || rt === null) return needsT3("t3-version");
        const v = (rt as ServerRuntime).serverVersion;
        // Same minor or not, an untested version warns with one wording (as compatGate does when a command connects).
        if (checkCompat(v) === "tested") return ok("t3-version", part("doctor.say.t3Version.tested", { version: v }));
        return said("t3-version", "warn", [part("doctor.say.t3Version.untested", { version: v, tested: TESTED_VERSIONS.join(", ") })], [part("doctor.fix.t3Version")]);
      });
      await run(out, "t3-cli", async () => {
        cli = deps.resolveCli();
        return cli !== null ? ok("t3-cli", part("doctor.say.t3Cli.ok", { path: t(cli) }))
          : said("t3-cli", "fail", [part("doctor.say.t3Cli.missing")], [part("doctor.fix.t3Cli")]);
      });

      try {
        await run(out, "t3-token", async () => {
          if (!reachable) return needsT3("t3-token");
          if (cli === null) return needs("t3-token", "t3-cli");
          for (const s of STOP_SIGNALS) signals.on(s, onSignal);
          listening = true;
          connecting = deps.connect();
          const a = await connecting;
          api = a;
          return ok("t3-token", part("doctor.say.t3Token.ok"));
        });
        if (out.at(-1)?.id === "t3-token" && out.at(-1)?.status === "ok") live = api;
        // What T3 Code's threads hold, fetched while the session is open: its list, once, and the sessions t3sm remembers
        // its threads naming (`limit: 0`, `save: false`: doctor requests no thread detail, so it never waits on one, and
        // writes nothing). Two checks read it: harness:codex's "already in T3" (the memory only, no instance needed) and
        // refused-copies (which also needs the Claude instances, to tell which threads it has not read).
        if (live !== null && typeof (live as Partial<T3Api>).listThreads === "function") {
          const a = live as T3Api;
          listedAt = deps.now();
          const lp = a.listThreads();
          lp.catch(() => {}); // awaited by the checks that use it; never an unhandled rejection meanwhile
          listP = lp;
          // A memory that cannot be read leaves the list alone; a list that failed gives nothing, as before.
          threadIdsP = lp.then(async (ts) => {
            try {
              return sessionIdsInT3(await rememberedThreads(a, ts, { dir: deps.stateDir, now: () => deps.now(), listedAt }));
            } catch {
              return sessionIdsInT3(ts);
            }
          }, () => null);
        }
        sessionKnown.open();

        await run(out, "instances", async () => {
          if (live === null) return needApi("instances");
          const list = await claudeInstances();
          instancesRead = true;
          return instancesCheck(list, expanded, platform, t);
        });
        instancesKnown.open();

        await run(out, "instance-home-drift", async () => {
          if (live === null) return needApi("instance-home-drift");
          const def = (await claudeInstances()).find((i) => i.instanceId === "claudeAgent");
          if (!def) return ok("instance-home-drift", part("doctor.say.defaultInstance.none"));
          if (def.homePath === null) return ok("instance-home-drift", part("doctor.say.homeDrift.unreported"));
          if (sameCwd(def.homePath, `${home}/.claude`, platform)) return ok("instance-home-drift", part("doctor.say.homeDrift.ok"));
          if (Object.hasOwn((await settings()).settings.providerInstances, "claudeAgent")) {
            return said("instance-home-drift", "fail", [part("doctor.say.homeDrift.configured", { home: t(def.homePath) })], [part("doctor.fix.homeDrift.configured")]);
          }
          return said("instance-home-drift", "fail", [part("doctor.say.homeDrift.shell", { home: t(def.homePath) })], [part(win ? "doctor.fix.homeDrift.win" : "doctor.fix.homeDrift.other")]);
        });

        await run(out, "instance-unpinned", async () => {
          if (live === null) return needApi("instance-unpinned");
          const def = (await claudeInstances()).find((i) => i.instanceId === "claudeAgent");
          if (!def) return ok("instance-unpinned", part("doctor.say.defaultInstance.none"));
          const explicit = Object.hasOwn((await settings()).settings.providerInstances, "claudeAgent");
          if (explicit) return ok("instance-unpinned", part("doctor.say.unpinned.ok"));
          return said("instance-unpinned", "warn", [part("doctor.say.unpinned.warn")], [part("doctor.fix.unpinned")]);
        });

        await run(out, "instance-accounts", async () => {
          if (live === null) return needApi("instance-accounts");
          return instanceAccountsCheck(await claudeInstances(), effective);
        });

        // The copies t3sm wrote that T3 Code did not take, live: the journal (read once), what the threads hold, then one
        // file check per copy left. Read-only; the session stays open until it ends (closeSession waits for the list).
        await run(out, "refused-copies", async () => {
          const checkStart = performance.now();
          if (!deps.fileExists) return refusedCopiesCheck(null, t, deps.now());
          if (live === null) return needApi("refused-copies");
          if (listP === null) return refusedCopiesCheck(null, t, deps.now());
          // Without the instance list (it failed, or ran out of time: the instances check says so) no thread can be told
          // read or unread: skipped, never a second warning, and never one more budget with the session open.
          if (!instancesRead) return needs("refused-copies", "instances");
          const a = live as T3Api;
          const [entries, ts, claude] = await Promise.all([readJournal(), listP as Promise<T3Thread[]>, claudeInstances()]);
          const facts = copyFacts(entries, platform);
          const held = (limit: number) => heldThreads(a, ts, {
            dir: deps.stateDir, now: () => deps.now(), listedAt, save: false, limit,
            claudeInstances: new Set(claude.map((i) => i.instanceId)), stopped: () => readsOver,
          });
          const refused = async (h: Awaited<ReturnType<typeof held>>) => findRefusedCopies(facts,
            { threads: h.threads, deleted: h.deleted, unread: h.unread, unreadable: h.unreadable }, { now: deps.now(), exists: (p) => deps.fileExists!(p) });
          // The memory first; the changed threads are read only when a copy is left to decide and one of them may hold it.
          let r = await refused(await held(0));
          if (r.copies.length > 0 && r.unread > (r.unreadable ?? 0)) {
            // The reads get what is left of the check's budget less a margin; a T3 Code too slow for them leaves the
            // memory's answer (unsure), never a timed-out warning. Reads still open finish later, save nothing and start
            // no more (readsOver).
            const budget = budgetOf("refused-copies");
            const left = budget - (performance.now() - checkStart) - Math.min(2000, budget / 5);
            let timer: ReturnType<typeof setTimeout> | undefined;
            const late = new Promise<null>((res) => { timer = setTimeout(() => res(null), Math.max(0, left)); });
            const read = held(DOCTOR_DETAIL_LIMIT).then(refused);
            read.catch(() => {});
            try {
              const won = await Promise.race([read, late]);
              if (won === null) readsOver = true;
              r = won ?? r;
            } finally {
              clearTimeout(timer);
            }
          }
          return refusedCopiesCheck(r, t, deps.now());
        });
      } finally {
        sessionKnown.open();
        instancesKnown.open();
        // Revoke the session as soon as T3 is no longer needed: an open one within closeTimeoutMs; a connect that outlived
        // its timeout is closed whenever it arrives (never awaited here, so a connect that never settles cannot hang doctor).
        try {
          await closeSession(false);
        } finally {
          if (listening) for (const s of STOP_SIGNALS) signals.off(s, onSignal);
        }
      }
    } finally {
      reachableKnown.open();
    }
  }

  // ---------- accounts on disk ----------
  // accounts-undiscovered waits for T3 Code's instance list; backups-present and quarantine-orphans (which waits only
  // for the journal) do not: they run meanwhile into their own array, printed after it. With --repair all three run
  // one after another, as before.
  async function accountsGroup(out: Check[]): Promise<void> {
    const undiscovered = async (into: Check[]): Promise<void> => {
      await instancesKnown.wait;
      await run(into, "accounts-undiscovered", async () => {
        const instHomes = instancesP ? (await (instancesP as Promise<ProviderInstanceInfo[]>).catch(() => [] as ProviderInstanceInfo[])).filter((i) => i.driver === "claudeAgent" && i.homePath !== null).map((i) => i.homePath!) : [];
        const found = await deps.discover(instHomes);
        const missing = found.filter((f) => !expanded.some((a) => sameCwd(a.home, f.home, platform)));
        if (missing.length === 0) return ok("accounts-undiscovered", part(config ? "doctor.say.undiscovered.ok" : "doctor.say.undiscovered.okDetected", { n: found.length }));
        const list = missing.map((f) => `${t(f.home)} (${formatSources(f)})`).join(", ");
        return said("accounts-undiscovered", "warn", [part(config ? "doctor.say.undiscovered.missing" : "doctor.say.undiscovered.missingDetected", { list, n: missing.length })],
          [part(config ? "doctor.fix.undiscovered" : "doctor.fix.undiscovered.init")]);
      });
    };
    const onDisk = async (into: Check[]): Promise<void> => {
      await run(into, "backups-present", async () => {
        const per: string[] = [];
        let n = 0;
        for (const a of expanded) {
          const dirs = await deps.findBackupDirs(a.home);
          if (dirs.length) { n += dirs.length; per.push(`${t(a.home)}: ${dirs.length}`); }
        }
        if (n === 0) return ok("backups-present", part("doctor.say.backups.none"));
        return said("backups-present", "warn", [part("doctor.say.backups.found", { n, per: per.join(", ") })], [part("doctor.fix.backups")]);
      });

      await journalRead.wait;
      await run(into, "quarantine-orphans", async () => {
        const items = await deps.findOrphanedQuarantine(expanded, journal);
        if (items.length === 0) return ok("quarantine-orphans", part("doctor.say.quarantine.ok"));
        const homes = [...new Set(items.map((i) => t(i.accountHome)))];
        return said("quarantine-orphans", "warn", [part("doctor.say.quarantine.orphans", { n: items.length, dirs: homes.map((h) => `${h}/${QUARANTINE_DIR}`).join(", ") })], [part("doctor.fix.quarantine")]);
      });
    };
    if (deps.repair) {
      await undiscovered(out);
      await onDisk(out);
      return;
    }
    const first: Check[] = [];
    const rest: Check[] = [];
    const settled = await Promise.allSettled([undiscovered(first), onDisk(rest)]);
    for (const r of settled) if (r.status === "rejected") throw r.reason;
    out.push(...first, ...rest);
  }

  // ---------- harnesses ----------
  async function harnessGroup(out: Check[]): Promise<void> {
    let harnessList: HarnessStatus[] = [];
    await run(out, "harnesses", async () => { harnessList = await deps.harnesses(effective); return []; });
    // T3 Code's providers (null: not known). An instance list that never settles costs at most the close budget, and
    // is told apart (`driversLate`) from a T3 Code that could not be reached.
    let driversP: Promise<ProviderInstanceInfo[] | null> | null = null;
    let driversLate = false;
    const providerDriversOf = (): Promise<ProviderInstanceInfo[] | null> =>
      (driversP ??= instancesKnown.wait.then(async () => {
        if (instancesP === null) return null;
        const r = await valueWithin(instancesP as Promise<ProviderInstanceInfo[]>, closeBudget);
        driversLate = r === "late";
        return typeof r === "object" ? r.value : null;
      }));
    /**
     * Why a harness's T3 instance could not be checked (null: it could, or `unknown` is false), and the fix when doctor
     * has one (null: T3 Code does not answer, which its own rows report).
     */
    const unlisted = (unknown: boolean): { say: SayPart; fix: SayPart | null } | null => {
      if (!unknown) return null;
      // T3 Code answered and issued the session, but its instance list did not come within the budgets.
      if (driversLate) return { say: part("doctor.say.harness.instancesLate"), fix: part("doctor.fix.harness.instancesLate") };
      if (!reachable) return { say: part("doctor.say.harness.unchecked"), fix: null };
      // T3 Code answered, but no session was opened (no CLI, a refused or late connect): those rows say why.
      if (live === null) return { say: part("doctor.say.harness.noSession"), fix: part("doctor.fix.harness.noSession") };
      // T3 Code answered and issued the session, but its instance list failed.
      return { say: part("doctor.say.harness.instancesFailed"), fix: part("doctor.fix.harness.instancesFailed") };
    };

    const check = async (h: HarnessStatus): Promise<Check[]> => {
      const id = `harness:${h.id}`;
      const name = HARNESS_BIN[h.id];
      // The version probe starts now; what T3 Code reports is waited for outside the check's budget, as it was when the
      // T3 checks ran first. A throw of either part is the check's own (a warn), as before.
      const probe: Promise<{ bin: string | null; version: string | null }> = (async () => {
        const bin = deps.findBin(name);
        return { bin, version: bin !== null ? await deps.binVersion(bin) : null };
      })();
      probe.catch(() => {}); // awaited in the check below; never an unhandled rejection meanwhile
      const providerDrivers = await providerDriversOf();
      await sessionKnown.wait;
      const one: Check[] = [];
      await run(one, id, async () => {
        const { bin, version } = await probe;
        const versionText = version ? (version.toLowerCase().startsWith(name) ? version : `${name} ${version}`) : null;
        const ver: SayPart[] = versionText !== null ? [part("doctor.say.harness.version", { version: versionText })] : bin !== null ? [part("doctor.say.harness.onPath", { name })] : [];
        const counted0 = h.importable !== undefined && h.convertible !== undefined;
        const sessions = counted0 ? h.importable! + h.convertible! : h.available ? null : 0;
        const data = (noInstance: boolean): CheckData => ({ harness: h.id, sessions, readErrors: h.readErrors ?? 0, noInstance });
        if (h.problem) {
          return said(id, "warn", [part("doctor.say.harness.problem", { problem: h.problem }), ...ver, part("doctor.say.harness.notConverted")], [part("doctor.fix.harness.problem", { name })], data(false));
        }
        if (!h.available) return said(id, "ok", [part("doctor.say.harness.none"), ...ver], undefined, data(false));
        // Codex: sessions by how they reach T3 (native import, conversion of compressed rollouts, skipped).
        const counted = h.importable !== undefined && h.convertible !== undefined && h.skipped !== undefined;
        const readErrors = h.readErrors ?? 0;
        const inT3 = counted && h.sessionIds && threadIdsP ? await (threadIdsP as Promise<Set<string> | null>) : null;
        const already = inT3 ? (h.sessionIds ?? []).filter((x) => sessionForms(h.id, x).some((f) => inT3.has(f))).length : null;
        const counts: SayPart[] | null = counted
          ? [
            versionText !== null ? part("doctor.say.harness.countsVersion", { version: versionText }) : bin !== null ? part("doctor.say.harness.countsOnPath", { name }) : part("doctor.say.harness.countsFound"),
            part("doctor.say.harness.counts", { importable: h.importable!, convertible: h.convertible!, skipped: h.skipped! }),
            ...(readErrors > 0 ? [part("doctor.say.harness.readErrors", { n: readErrors })] : []),
            ...(already !== null ? [part("doctor.say.harness.already", { n: already })] : []),
          ]
          : null;
        const driver = HARNESS_DRIVER[h.id];
        // Converted sessions become Claude threads: only native imports need the harness's own T3 instance.
        const needsDriver = !counted || (h.importable ?? 0) > 0;
        const noDriver = driver !== undefined && needsDriver && providerDrivers !== null && !providerDrivers.some((p) => p.driver === driver && p.enabled);
        const enableFix = part("doctor.fix.harness.enable", { agent: driver === "codex" ? "Codex" : "Pi" });
        if (noDriver && counts === null) return said(id, "warn", [part("doctor.say.harness.noDriver", { driver: driver! })], [enableFix], data(true));
        const note = unlisted(driver !== undefined && providerDrivers === null);
        if (counts !== null && (noDriver || readErrors > 0)) {
          // Every problem is reported: one warn, messages and fixes combined. With no instance list (noDriver is then
          // false), the note on why the instance was not checked stays, with its fix.
          const fixes = [
            ...(noDriver ? [enableFix] : []),
            ...(readErrors > 0 ? [part("doctor.fix.harness.readErrors", undefined, noDriver ? ". " : undefined)] : []),
            ...(note?.fix ? [{ ...note.fix, sep: ". " }] : []),
          ];
          const message = noDriver ? [...counts, part("doctor.say.harness.noDriverCounts", { driver: driver!, n: h.importable! })] : [...counts, ...(note ? [note.say] : [])];
          return said(id, "warn", message, fixes, data(noDriver));
        }
        if (note?.fix) return said(id, "warn", counts !== null ? [...counts, note.say] : [part("doctor.say.harness.found"), ...ver, note.say], [note.fix], data(false));
        const unchecked = note ? [note.say] : [];
        return said(id, "ok", counts !== null ? [...counts, ...unchecked] : [part("doctor.say.harness.found"), ...ver, ...unchecked], undefined, data(false));
      });
      return one;
    };
    // At most HARNESS_CHECK_CONCURRENCY version probes at once (one at a time with --repair), committed in list order.
    for await (const s of inOrder(harnessList, deps.repair ? 1 : HARNESS_CHECK_CONCURRENCY, check)) {
      if (!s.ok) throw s.error;
      out.push(...s.value);
    }
  }

  // ---------- the /t3sm commands inside T3 Code, and background sync ----------
  async function tailGroup(out: Check[]): Promise<void> {
    await run(out, "t3sm-plugin", () => pluginCheck(effective, home, deps.pluginState, deps.packageVersion));

    await run(out, "schedule", async () => scheduleCheck(await deps.scheduleStatus(), t));

    await reachableKnown.wait;
    await run(out, "sync-watcher", async () => {
      const hb = await deps.readHeartbeat();
      const now = deps.now();
      // The same classification as `t3sm status` (src/ops/watcherHealth.ts): the two never disagree.
      const h = watcherHealth(hb, { now, pidAlive: deps.pidAlive, install: (r) => deps.installStamp?.(r) ?? null, everyMinutes: effective.schedule.everyMinutes });
      return watcherCheck(h, now, reachable);
    });

    await run(out, "merge-pending", async () => mergePendingCheck(deps.mergePending ? await deps.mergePending() : null));
  }

  // Printed in this order whatever order they finish in. With --repair (it takes the lock, restores file times and
  // deletes temp files) every group runs after the one before, exactly as a sequential doctor did.
  const groups = [journalGroup, localGroup, t3Group, accountsGroup, harnessGroup, tailGroup];
  const outs = groups.map((): Check[] => []);
  if (deps.repair) {
    for (const [i, g] of groups.entries()) await g(outs[i]!);
  } else {
    const settled = await Promise.allSettled(groups.map((g, i) => g(outs[i]!)));
    for (const s of settled) if (s.status === "rejected") throw s.reason;
  }
  const checks = [...base, ...outs.flat()];
  return { checks: checks.map((c) => scrub(c, home)) };
}
