import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseGlobalFlags } from "./argv.ts";
import { resolveLang, type Lang } from "../i18n/lang.ts";
import { stateDir } from "../core/paths.ts";
import { detectCaps, type Caps } from "../ui/caps.ts";

// Only these light modules load with main: `t3sm --version` reads package.json and nothing else. The catalogues, the help
// texts, the error panel, config.json's reader and every command load on the path that needs them, by a literal
// `import()` (scripts/build.js rewrites `import("./x.ts")` to `.js` for dist/; a computed specifier would break it).

export interface Io {
  stdout(s: string): void;
  stderr(s: string): void;
  isTTY: boolean;
  prompt(q: string): Promise<string>;
  env: NodeJS.ProcessEnv;
  /** Called when a writing command found the lock taken and did nothing (cli/locked.ts); the assistant listens. */
  onLockBusy?: () => void;
  /**
   * The language of the human text, resolved once in main: --lang > T3SM_LANG > config.json "language" > LC_ALL >
   * LC_MESSAGES > LANG > the OS locale > en. Absent (a test, a direct call): English. `t3sm start` resolves its own.
   */
  lang?: Lang;
  /** --lang as given on the command line (main takes it out of argv; the assistant offers to save it). */
  langFlag?: Lang;
  /** What the terminal can do, resolved once in main (--no-color and NO_COLOR give colour 0). Absent: detected from env and isTTY. */
  caps?: Caps;
}

export type CommandHandler = (args: string[], io: Io) => Promise<number>;

/** Each command's module, loaded when that command runs (dedupe shares quarantine.ts, runs shares rollback.ts). */
export const commandModules = {
  doctor: () => import("./commands/doctor.ts"),
  scan: () => import("./commands/scan.ts"),
  plan: () => import("./commands/plan.ts"),
  stats: () => import("./commands/stats.ts"),
  accounts: () => import("./commands/accounts.ts"),
  apply: () => import("./commands/apply.ts"),
  quarantine: () => import("./commands/quarantine.ts"),
  dedupe: () => import("./commands/quarantine.ts"),
  rollback: () => import("./commands/rollback.ts"),
  runs: () => import("./commands/rollback.ts"),
  sync: () => import("./commands/sync.ts"),
  schedule: () => import("./commands/schedule.ts"),
  merge: () => import("./commands/merge.ts"),
  recover: () => import("./commands/recover.ts"),
  cloud: () => import("./commands/cloud.ts"),
  projects: () => import("./commands/projects.ts"),
  start: () => import("./commands/start.ts"),
  update: () => import("./commands/update.ts"),
  changelog: () => import("./commands/changelog.ts"),
  organize: () => import("./commands/organize.ts"),
  status: () => import("./commands/status.ts"),
  journal: () => import("./commands/journal.ts"),
  tidy: () => import("./commands/tidy.ts"),
  help: () => import("./commands/help.ts"),
};

export type CommandName = keyof typeof commandModules;

/** The handler of each command: loads its module (read from commandModules at call time), then runs it. */
export const commands: Record<string, CommandHandler> = {
  doctor: async (a, io) => (await commandModules.doctor()).doctorCommand(a, io),
  scan: async (a, io) => (await commandModules.scan()).scanCommand(a, io),
  plan: async (a, io) => (await commandModules.plan()).planCommand(a, io),
  stats: async (a, io) => (await commandModules.stats()).statsCommand(a, io),
  accounts: async (a, io) => (await commandModules.accounts()).accountsCommand(a, io),
  apply: async (a, io) => (await commandModules.apply()).applyCommand(a, io),
  quarantine: async (a, io) => (await commandModules.quarantine()).quarantineCommand(a, io),
  dedupe: async (a, io) => (await commandModules.dedupe()).dedupeCommand(a, io),
  rollback: async (a, io) => (await commandModules.rollback()).rollbackCommand(a, io),
  runs: async (a, io) => (await commandModules.runs()).runsCommand(a, io),
  sync: async (a, io) => (await commandModules.sync()).syncCommand(a, io),
  schedule: async (a, io) => (await commandModules.schedule()).scheduleCommand(a, io),
  merge: async (a, io) => (await commandModules.merge()).mergeCommand(a, io),
  recover: async (a, io) => (await commandModules.recover()).recoverCommand(a, io),
  cloud: async (a, io) => (await commandModules.cloud()).cloudCommand(a, io),
  projects: async (a, io) => (await commandModules.projects()).projectsCommand(a, io),
  start: async (a, io) => (await commandModules.start()).startCommand(a, io, { main }),
  update: async (a, io) => (await commandModules.update()).updateCommand(a, io),
  changelog: async (a, io) => (await commandModules.changelog()).changelogCommand(a, io),
  organize: async (a, io) => (await commandModules.organize()).organizeCommand(a, io),
  status: async (a, io) => (await commandModules.status()).statusCommand(a, io),
  journal: async (a, io) => (await commandModules.journal()).journalCommand(a, io),
  tidy: async (a, io) => (await commandModules.tidy()).tidyCommand(a, io),
  help: async (a, io) => (await commandModules.help()).helpCommand(a, io),
};

/** A help text (src/cli/help.en.ts, help.pt.ts) in the Io's language, styled and fitted to its width. */
async function printHelp(io: Io, text: (help: typeof import("./helpText.ts"), lang: Lang) => string): Promise<void> {
  const [{ cliUi }, help] = await Promise.all([import("./ui.ts"), import("./helpText.ts")]);
  const ui = cliUi(io);
  io.stdout(help.renderHelpText(ui, text(help, ui.lang)).join("\n") + "\n");
}

function readVersion(): string {
  const url = new URL("../../package.json", import.meta.url);
  return (JSON.parse(readFileSync(url, "utf8")) as { version: string }).version;
}

/**
 * An error as the error panel (what happened, what to do, the command that helps), in the Io's language; its exit code.
 * When the panel itself cannot load (a broken install: the catalogues may be what failed), one English line and exit 1;
 * it names the failure by its code, never its message (which can hold a path).
 */
async function report(e: unknown, io: Io): Promise<number> {
  let mods: [typeof import("./errors.ts"), typeof import("./ui.ts")];
  try {
    mods = await Promise.all([import("./errors.ts"), import("./ui.ts")]);
  } catch (loadError) {
    io.stderr(`t3sm could not load its own files (${failureName(loadError)}). Reinstall t3sm.\n`);
    return 1;
  }
  const [{ describeError, renderError }, { cliUi }] = mods;
  const { code } = describeError(e);
  io.stderr(renderError(e, cliUi(io)).join("\n") + "\n");
  return code;
}

function failureName(e: unknown): string {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  if (typeof code === "string" && code !== "") return code;
  return e instanceof Error ? e.name : typeof e;
}

/** config.json "language" of the state folder, or null (missing or unreadable config: doctor reports that). */
async function configLanguage(env: NodeJS.ProcessEnv): Promise<unknown> {
  const home = homedir();
  try {
    const { loadConfig } = await import("../core/config.ts");
    return (await loadConfig(stateDir(env, home), home))?.language ?? null;
  } catch {
    return null;
  }
}

/**
 * The Io a command runs with: its language and capabilities resolved once. `start` gets only the flag (it resolves the
 * language itself, with the config of its own home). --no-color also sets NO_COLOR, so every command and child honours it.
 */
async function withUi(io: Io, g: { lang: Lang | null; noColor: boolean }, command: string): Promise<Io> {
  const env = g.noColor ? { ...io.env, NO_COLOR: "1" } : io.env;
  const out = process.stdout;
  const detected = io.caps ?? detectCaps(env, process.platform, {
    isTTY: io.isTTY, columns: io.isTTY ? out.columns : undefined,
    hasColors: io.isTTY && typeof out.hasColors === "function" ? (n) => out.hasColors(n) : undefined,
  });
  const caps: Caps = g.noColor ? { ...detected, color: 0 } : detected;
  const flag = g.lang ?? io.langFlag;
  const lang = command === "start" ? (g.lang ?? io.lang) : g.lang ?? io.lang ?? resolveLang(null, env, await configLanguage(env));
  return { ...io, env, caps, ...(lang ? { lang } : {}), ...(flag ? { langFlag: flag } : {}) };
}

export async function main(rawArgv: string[], io: Io): Promise<number> {
  // The global options (--lang, --no-color) are parsed here, once, and taken out of argv.
  const g = parseGlobalFlags(rawArgv);
  if ("error" in g) {
    // The language is not known from the flag: the environment and config.json still say it.
    const lang = io.lang ?? resolveLang(null, io.env, await configLanguage(io.env));
    if (lang === "en") { io.stderr(g.error); return 2; }
    const { cliT } = await import("../i18n/cli.ts");
    io.stderr(`${cliT(lang, "common.badLang")}\n`);
    return 2;
  }
  const argv = g.rest;
  // The Io the error panel speaks through: the command's own once resolved. A module that fails to load (a broken
  // install) is an ordinary error: the panel, never a raw stack.
  let uio = io;
  try {
    // Plain `t3sm` on a terminal: the guided assistant. Not on a terminal: the usage, as always.
    if (argv.length === 0 && io.isTTY) {
      uio = await withUi(io, g, "start");
      return await commands["start"]!([], uio);
    }
    const i = argv.findIndex((a) => !a.startsWith("-"));
    const lead = i === -1 ? argv : argv.slice(0, i);
    for (const f of lead) {
      if (f === "-h" || f === "--help" || f === "-v" || f === "--version") continue;
      const { unknownOption } = await import("./ui.ts");
      unknownOption(await withUi(io, g, "help"), f, null);
      return 2;
    }
    if (i === -1) {
      if (lead.includes("-v") || lead.includes("--version")) io.stdout(`${readVersion()}\n`);
      else await printHelp(await withUi(io, g, "help"), (help, lang) => help.usageHelp(lang));
      return 0;
    }
    const name = argv[i]!;
    const wantsHelp = lead.includes("-h") || lead.includes("--help") || argv.slice(i + 1).some((a) => a === "-h" || a === "--help");
    if (wantsHelp) {
      const { commandHelp } = await import("./helpText.ts");
      if (commandHelp(name, "en") !== null) {
        await printHelp(await withUi(io, g, "help"), (help, lang) => help.commandHelp(name, lang)!);
        return 0;
      }
    }
    const handler = Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (!handler) {
      const { usageLine } = await import("./ui.ts");
      usageLine(await withUi(io, g, "help"), "common.unknownCommand", { name });
      return 2;
    }
    uio = await withUi(io, g, name);
    // Everything after the command name, including flags (but the global ones), goes to the handler.
    return await handler(argv.slice(i + 1), uio);
  } catch (e) {
    return report(e, uio);
  }
}
