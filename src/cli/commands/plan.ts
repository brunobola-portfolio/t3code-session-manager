import type { Lang } from "../../i18n/lang.ts";
import { homedir } from "node:os";
import { resolveLang } from "../../assistant/i18n.ts";
import { mkdir } from "node:fs/promises";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Config, Plan } from "../../core/types.ts";
import { expandHome, normalizeCwd, sameCwd, stateDir, tildePath } from "../../core/paths.ts";
import { DEFAULT_ID, assertDefaultInstanceHome, defaultClaudeHome } from "../../ops/accounts.ts";
import { loadConfig, saveConfig, defaultConfig, StateWriteError, systemCode } from "../../core/config.ts";
import { resolveAccountsWithSources } from "../../ops/discoverAccounts.ts";
import { atomicWrite, statSafe } from "../../core/fsutil.ts";
import { Journal, newRunId } from "../../core/journal.ts";
import { buildPlan } from "../../plan/planner.ts";
import { renderPlanMarkdown, renderTerminalSummary } from "../../plan/report.ts";
import { renderPlanHtml } from "../../plan/html.ts";
import { DEMO_NAMES, demoPlan } from "../../plan/demo.ts";
import { connectT3, instancesFromConfig, type T3Api, type T3Project } from "../../t3/api.ts";
import { allAdapters } from "../../sources/registry.ts";
import type { SourceAdapter } from "../../sources/types.ts";
import { RUN_IN_PROGRESS_NOTE, discoverAll, makeEnv, runInProgress } from "./scan.ts";
import { FLAG_SPECS } from "../flags.ts";
import type { Io } from "../main.ts";
import { cliT, cliUi, ioTerm, unknownOption, usageLine } from "../ui.ts";
import { shownAccountName } from "../../plan/names.ts";
import { heldThreads } from "../../ops/threadSessions.ts";
import { copyFacts, findRefusedCopies, refusedRecord } from "../../ops/refusedCopies.ts";
import { truncateEnd } from "../../ui/text.ts";

export interface PlanDeps {
  adapters?: SourceAdapter[];
  home?: string;
  now?: () => number;
  connect?: (home: string, opts: { allowUntested: boolean; manageProviders: boolean; onNotice: (l: string) => void; lang?: Lang }) => Promise<T3Api>;
  existsDir?: (p: string) => Promise<boolean>;
  /** Language of the General folder and its project title (default: the Io's language, see cli/ui.ts langOf). */
  lang?: "en" | "pt";
}

export async function isDir(p: string): Promise<boolean> {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
}

/**
 * A copy that cannot be stat'ed for any reason (not only ENOENT) counts as not there: the list stays a diagnostic and
 * never fails a plan or an unattended cycle.
 */
async function fileExists(p: string): Promise<boolean> {
  try { return (await statSafe(p)) !== null; } catch { return false; }
}

export interface FreshPlanOptions {
  home: string;
  /** Process environment (T3SM_HOME, CODEX_HOME, ...). */
  env: NodeJS.ProcessEnv;
  now: () => number;
  runId?: string;
  adapters?: SourceAdapter[];
  existsDir?: (p: string) => Promise<boolean>;
  /** Language of the General folder and its project title (default: resolveLang from `env` and config.json "language"). */
  lang?: "en" | "pt";
  /** No config.json: "save" writes the detected default (plan), "memory" uses it without writing (sync). */
  missingConfig: "save" | "memory";
  onNotice?: (line: string) => void;
  /** Discovery writes nothing (no cache save): `sync --dry-run`. */
  readOnly?: boolean;
  /** Claude session ids `t3sm recover` brings back (PlanInput.recover). */
  recover?: { has(nativeId: string): boolean };
  /** Whether a copy t3sm wrote is still on disk (findRefusedCopies); default: it can be stat'ed. */
  fileExists?: (p: string) => Promise<boolean>;
  /** How journaled paths compare when the copies are looked for (default: this machine's). */
  platform?: NodeJS.Platform;
  /** Reading the sessions behind T3 Code's own threads (heldThreads): every caller decides. */
  sessions: {
    /** Remember what was read: false for previews, dry runs and read-only commands. */
    save: boolean;
    /** At most this many thread details (default: all that are missing). */
    limit?: number;
    /** After each read; its `end`, when it has one (readingLine), is called once the reading is over. */
    onProgress?: ((done: number, total: number) => void) & { end?: () => void };
    /** Ctrl+C came: request no more details (HeldOptions.stopped). */
    stopped?: () => boolean;
    /** Called as soon as a reset dropped remembered entries, before anything later in the plan can fail. */
    onReset?: (dropped: number) => Promise<void>;
  };
}

export interface FreshPlan {
  plan: Plan;
  config: Config;
  projects: T3Project[];
  names: Record<string, string>;
  /** T3 Code thread details requested for this plan. */
  detailsRead: number;
}

/** Reading T3 Code thread details is only worth a word above this many. */
const READING_ABOVE = 20;

/** The progress of the thread reads; `end` closes a line left open (the reading stopped before the last one). */
export type ReadingLine = ((done: number, total: number) => void) & { end(): void };

/**
 * Says that T3 Code conversations are being read, when there are more than READING_ABOVE: on a terminal one line redrawn
 * in place, otherwise one line, once. On stderr, so `--json` output stays whole.
 */
export function readingLine(io: Io): ReadingLine {
  const ui = cliUi(io);
  const live = io.isTTY && (ui.s.caps.cursor ?? ui.s.caps.isTTY);
  const term = ioTerm(io, ui);
  let said = false;
  let open = false;
  const end = (): void => {
    if (!open) return;
    open = false;
    io.stderr("\n");
  };
  const read = (done: number, total: number): void => {
    if (total <= READING_ABOVE) return;
    if (!live) {
      if (!said) io.stderr(`${ui.t("t3.readingOnce", { total })}\n`);
      said = true;
      return;
    }
    io.stderr(`\r${truncateEnd(ui.t("t3.reading", { done, total }), Math.max(1, term.columns - 1), ui.s.sym.ellipsis)}\x1b[K`);
    open = true;
    if (done >= total) end();
  };
  return Object.assign(read, { end });
}

/**
 * Read-only against T3 (an already connected api): read T3's state and the sessions behind its own threads, discover
 * sessions, build the plan.
 */
export async function freshPlan(api: T3Api, o: FreshPlanOptions): Promise<FreshPlan> {
  const dir = stateDir(o.env, o.home);
  const listedAt = o.now(); // before the listing starts (HeldOptions.listedAt)
  const [projects, threads, providers, t3cfg] = await Promise.all([api.listProjects(), api.listThreads(), api.providerInstances(), api.getConfig()]);
  const instances = instancesFromConfig(t3cfg);

  let config = await loadConfig(dir, o.home);
  if (config === null) {
    const r = await resolveAccountsWithSources(o.home, instances, o.env);
    config = defaultConfig(r.accounts);
    if (o.missingConfig === "save") {
      await saveConfig(dir, config, o.home);
      const where = (h: string): string => {
        const f = r.found.find((x) => sameCwd(x.home, h));
        return f && f.sources.length > 0 ? f.sources.join(", ") : "folder";
      };
      const list = config.accounts.map((a) => `\n  ${a.id}  ${tildePath(a.home, o.home)}  (found via ${where(a.home)})`).join("");
      o.onNotice?.(`No config found: detected ${config.accounts.length} account(s) and saved ${join(dir, "config.json")}:${list}\nEdit it if an account is missing or wrong, then run \`t3sm plan\` again.`);
    }
  }

  // Before any discovery: T3's default Claude instance must read the config's ~/.claude account (by home, any id).
  const accountHomes = config.accounts.map((a) => expandHome(a.home, o.home));
  assertDefaultInstanceHome(providers, accountHomes, o.home, process.platform, t3cfg.settings.providerInstances);

  const lang = o.lang ?? resolveLang(null, o.env, config.language);
  const { onProgress } = o.sessions;
  // After the refusal above: nothing is read or remembered for a T3 Code t3sm will not work with.
  const held = await heldThreads(api, threads, {
    dir, now: o.now, listedAt, save: o.sessions.save, limit: o.sessions.limit, onProgress, stopped: o.sessions.stopped,
    claudeInstances: new Set(providers.filter((p) => p.driver === "claudeAgent").map((p) => p.instanceId)),
  }).finally(() => onProgress?.end?.());
  if (held.reset > 0) await o.sessions.onReset?.(held.reset);

  const io = { env: o.env } as Io;
  const { sessions } = await discoverAll(o.adapters ?? allAdapters(), { ...makeEnv(io, o.home, config, o.now), readOnly: o.readOnly ?? false });
  const journal = await new Journal(join(dir, "journal.jsonl")).readAll();
  const runId = o.runId ?? newRunId(new Date(o.now()));
  const plan: Plan = await buildPlan({
    sessions, config, journal, now: o.now(), runId, home: o.home,
    t3: { version: api.version, projects, threads: held.threads, deleted: held.deleted, instances, providers },
    existsDir: o.existsDir ?? isDir, lang,
    ...(o.recover ? { recover: o.recover } : {}),
  });
  plan.t3Sessions = { unread: held.unread, unreadable: held.unreadable };
  // The copies t3sm wrote that T3 Code did not take: the journal, threads and sessions already read, then one file check
  // per copy left. Read-only, no T3 Code request; a path never leaves refusedRecord. A diagnostic: when it fails, the plan
  // goes on without it (no record, one warning), so it never fails a plan or an unattended cycle.
  const cwds = new Map<string, string | null>();
  for (const s of sessions) if (!cwds.has(`${s.harness}:${s.nativeId}`)) cwds.set(`${s.harness}:${s.nativeId}`, s.cwd);
  try {
    const refused = await findRefusedCopies(copyFacts(journal, o.platform ?? process.platform), { threads: held.threads, deleted: held.deleted, unread: held.unread }, {
      now: o.now(), exists: o.fileExists ?? fileExists, cwdOf: (harness, nativeId) => cwds.get(`${harness}:${nativeId}`) ?? null,
    });
    plan.refusedCopies = refusedRecord(refused);
  } catch {
    plan.warnings.push(cliT("en", "t3.refusedUnchecked"));
  }
  if (held.reset > 0) {
    plan.warnings.push(cliT("en", "t3.reset"));
    o.onNotice?.(cliT(lang, "t3.reset"));
  }
  // Implicit default instance (no settings entry) + a config account for ~/.claude: apply pins it there.
  const defHome = defaultClaudeHome(o.home);
  const implicit = providers.some((p) => p.instanceId === DEFAULT_ID && p.driver === "claudeAgent") && !Object.hasOwn(t3cfg.settings.providerInstances, DEFAULT_ID);
  plan.pinDefault = implicit && accountHomes.some((h) => sameCwd(h, defHome))
    ? { instanceId: DEFAULT_ID, homePath: normalizeCwd(defHome) } : null;
  const names: Record<string, string> = {};
  for (const a of config.accounts) names[a.id] = shownAccountName(a.displayName);
  for (const i of instances) names[i.id] ??= shownAccountName(i.displayName);
  return { plan, config, projects, names, detailsRead: held.read };
}

export async function planCommand(args: string[], io: Io, deps: PlanDeps = {}): Promise<number> {
  const known = new Set<string>(FLAG_SPECS.plan.bool);
  const bad = args.find((a) => !known.has(a));
  if (bad !== undefined) {
    unknownOption(io, bad, "plan");
    return 2;
  }
  if (args.includes("--demo")) {
    // Synthetic data only: no state folder, no T3 Code, no discovery, nothing written.
    const other = args.find((a) => a === "--json" || a === "--html");
    if (other !== undefined) {
      usageLine(io, "usage.demoAlone", { option: other });
      return 2;
    }
    const lang = io.lang ?? "en";
    io.stdout(`${cliT(lang, "plan.demoIntro")}\n\n`);
    io.stdout(renderTerminalSummary(demoPlan(), { planPath: "", demo: true, names: DEMO_NAMES, ui: cliUi(io, { now: deps.now ?? Date.now }) }));
    io.stdout(`\n${cliT(lang, "plan.demoOutro", { command: "t3sm plan" })}\n`);
    return 0;
  }
  const json = args.includes("--json");
  const home = deps.home ?? homedir();
  const now = deps.now ?? Date.now;
  const dir = stateDir(io.env, home);
  const connect = deps.connect ?? connectT3;
  if (await runInProgress(dir)) io.stderr(`${RUN_IN_PROGRESS_NOTE}\n`);
  const { plan, names, planPath, htmlPath } = await writeFreshPlan(io, { ...deps, home, now, connect }, args.includes("--allow-untested"), { html: args.includes("--html") });
  if (json) io.stdout(JSON.stringify(planForJson(plan), null, 2) + "\n");
  else {
    io.stdout(renderTerminalSummary(plan, { planPath, ...(htmlPath !== null ? { htmlPath } : {}), names, ui: cliUi(io, { now }) }));
  }
  return 0;
}

/** The plan as `--json` prints it: a copy whose account display names are masked (shownAccountName); plan.json keeps them. */
export function planForJson(plan: Plan): Plan {
  return { ...plan, instancesToCreate: plan.instancesToCreate.map((i) => ({ ...i, displayName: shownAccountName(i.displayName, 200) })) };
}

/**
 * What `t3sm plan` does, without printing the summary: connect (read-only), build a fresh plan, write
 * runs/<runId>/plan.md, plan.html with `o.html` (`--html`), and plan.json (and config.json on the first run). Shared with
 * the guided assistant.
 */
export async function writeFreshPlan(io: Io, deps: PlanDeps, allowUntested: boolean, o: { html?: boolean; reading?: ReadingLine } = {}): Promise<FreshPlan & { planPath: string; htmlPath: string | null }> {
  const home = deps.home ?? homedir();
  const now = deps.now ?? Date.now;
  const dir = stateDir(io.env, home);
  const connect = deps.connect ?? connectT3;
  const lang = deps.lang ?? io.lang;
  // Connect first: with T3 down (exit 3, thrown, mapped in main) nothing is written.
  const api = await connect(home, { allowUntested, manageProviders: false, onNotice: (l) => io.stderr(`${l}\n`), lang });
  try {
    const fresh = await freshPlan(api, {
      home, env: io.env, now, adapters: deps.adapters, existsDir: deps.existsDir, lang, missingConfig: "save", onNotice: (l) => io.stderr(`${l}\n`),
      sessions: { save: true, onProgress: o.reading ?? readingLine({ ...io, ...(lang ? { lang } : {}) }) },
    });
    const runDir = join(dir, "runs", fresh.plan.runId);
    const planPath = join(runDir, "plan.md");
    const htmlPath = o.html ? join(runDir, "plan.html") : null;
    try {
      await mkdir(runDir, { recursive: true });
      // plan.md first, plan.json last: apply reads plan.json, so its presence means the run is complete.
      await atomicWrite(planPath, renderPlanMarkdown(fresh.plan, { names: fresh.names }));
      if (htmlPath !== null) await atomicWrite(htmlPath, renderPlanHtml(fresh.plan, { names: fresh.names, home, platform: process.platform }));
      await atomicWrite(join(runDir, "plan.json"), JSON.stringify(fresh.plan, null, 2) + "\n");
    } catch (e) {
      // A run folder without plan.json is not a plan (a sync cycle's holds plan.md only), so apply keeps the newest
      // complete one: say so, loudly, instead of an unexpected error.
      const code = systemCode(e);
      if (code === null) throw e;
      throw new StateWriteError(`Could not write the plan to the state folder (${code}). No new plan was saved: \`t3sm apply\` still uses the previous plan, if there is one. Run \`t3sm plan\` again once the state folder can be written.`, code, e);
    }
    return { ...fresh, planPath, htmlPath };
  } finally {
    await api.close();
  }
}
