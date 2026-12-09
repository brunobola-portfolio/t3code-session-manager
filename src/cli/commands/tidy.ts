// t3sm tidy: keep t3sm's own state folder small (spec 2026-12-06, part 3.1). Two steps, both optional:
// - runs: the run folders under runs/ older than 30 days, beyond the newest 20, that are proven t3sm's own
//   (src/ops/tidyPlan.ts plans, src/ops/tidy.ts deletes file by file). Not journaled: it does not show in `t3sm runs`
//   and cannot be rolled back.
// - journal: `journal compact`'s fold with its default 90 days (src/core/compact.ts), only when it saves at least
//   TIDY_WORTH_BYTES: every fold keeps a full backup.
// Flow (as `journal compact`): a missing state folder: nothing to tidy, nothing created. --dry-run, or no --yes off a
// terminal (or with --json): the preview without the lock, exit 0 (dry run, nothing to do) or 2 (needs --yes).
// A journal that cannot be read (anything but ENOENT) stops both steps: nothing changes, exit 1.
// Otherwise (nothing was planned yet): the elevated warning -> lock -> recoverPendingMtimes -> plan -> preview ->
// confirm (on a terminal without --yes) -> runs step -> journal step.
// Manual only: the watcher and `sync` never reach this module (test/safety/boundaries.test.ts).

import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Journal, recoverPendingMtimes } from "../../core/journal.ts";
import { acquireLock } from "../../core/lock.ts";
import { stateDir, tildePath } from "../../core/paths.ts";
import {
  DEFAULT_OLDER_THAN_DAYS, compactJournal, nodeCompactFs, planCompaction, type CompactFs, type CompactionPlan,
} from "../../core/compact.ts";
import { measureState, realSizeFs, type SizeFs, type StateSize } from "../../core/stateSize.ts";
import { realIsElevated, warnIfElevated } from "../../ops/elevated.ts";
import { latestPlan, readRunFolders } from "../../ops/runFolders.ts";
import { pruneRuns, realTidyFs, type PruneResult, type RefusedWhy, type TidyFs } from "../../ops/tidy.ts";
import {
  RUNS_KEEP_DAYS, RUNS_KEEP_NEWEST, TIDY_WORTH_BYTES, foldIsWorth, planRunsPrune, readJournalText, type KeptReason, type RunsPrunePlan,
} from "../../ops/tidyPlan.ts";
import { table } from "../../ui/components.ts";
import { describeError } from "../errors.ts";
import { LOCK_BUSY_LINE, reportLockBusy } from "../locked.ts";
import type { Io } from "../main.ts";
import { cliUi, confirm, type CliKey, type CliUi } from "../ui.ts";
import { flagsOf } from "../flags.ts";
import { noteLines } from "../screen.ts";
import { parseFlags } from "./quarantine.ts";

export interface TidyDeps {
  home?: string;
  now?: () => number;
  platform?: NodeJS.Platform;
  /** How the state folder and runs/ are measured and listed. */
  sizeFs?: SizeFs;
  /** The runs step's file calls (tests fail them on purpose). */
  fs?: TidyFs;
  /** The journal step's file calls; the journal is read through it for both plans. */
  compactFs?: CompactFs;
  /** Whether the shell is elevated (Windows Administrator). Default: the real check (`net session`); tests pass a fake. */
  elevated?: () => Promise<boolean>;
}

interface TidyPlan {
  size: StateSize;
  /** null: the step was left out (--journal alone). */
  runs: RunsPrunePlan | null;
  /** null: the step was left out (--runs alone). */
  journal: CompactionPlan | null;
  /** The fold saves at least TIDY_WORTH_BYTES. */
  worth: boolean;
  /** The journal could not be read (anything but ENOENT). */
  unreadable: boolean;
}

const DAYS = DEFAULT_OLDER_THAN_DAYS;
const KEPT_ORDER: KeptReason[] = ["young", "active", "newest", "plan", "journal", "foreign", "link"];
const WHY: Record<RefusedWhy, CliKey> = {
  "not-run": "tidy.why.notRun", link: "tidy.why.link", outside: "tidy.why.outside", foreign: "tidy.why.foreign", gone: "tidy.why.gone",
};

const hasWork = (p: TidyPlan): boolean => (p.runs?.remove.length ?? 0) > 0 || p.worth;

function previewLines(ui: CliUi, p: TidyPlan): string[] {
  const { s, f, t } = ui;
  const w = Math.max(1, ui.width);
  const to = s.caps.unicode ? "→" : "->";
  const rows: { what: string; count: string; size: string }[] = [];
  if (p.runs) rows.push({ what: t("tidy.row.runs", { days: RUNS_KEEP_DAYS, keep: RUNS_KEEP_NEWEST }), count: f.n(p.runs.remove.length), size: f.size(p.runs.bytes) });
  if (p.journal) {
    rows.push({
      what: t("tidy.row.journal", { days: DAYS }),
      count: f.n(p.journal.entries),
      size: p.worth ? `${f.size(p.journal.bytesBefore)} ${to} ${f.size(p.journal.bytesAfter)}` : t("tidy.cell.skipped"),
    });
  }
  type Row = (typeof rows)[number];
  const out = table(s, [
    { header: t("tidy.col.what"), get: (r) => (r as Row).what, priority: 3, min: 20 },
    { header: t("tidy.col.count"), get: (r) => (r as Row).count, align: "right", priority: 2 },
    { header: t("tidy.col.size"), get: (r) => (r as Row).size, align: "right", priority: 1 },
  ], rows, w);
  out.push("");
  const note = (tone: "ok" | "warn" | "info", key: CliKey, vars: Record<string, string | number> = {}): void => {
    out.push(...noteLines(s, tone, t(key, vars), w));
  };
  if (p.unreadable) note("warn", "tidy.journalUnreadable");
  if (p.runs) {
    if (p.runs.skipped === "runs-link") note("warn", "tidy.runsLink");
    for (const k of KEPT_ORDER) {
      const n = p.runs.kept[k];
      if (n > 0) note("info", `tidy.kept.${k}`, { n, days: RUNS_KEEP_DAYS, keep: RUNS_KEEP_NEWEST });
    }
    if (p.runs.others > 0) note("info", "tidy.others", { n: p.runs.others });
  }
  if (p.journal && !p.unreadable && !p.worth) {
    if (p.journal.runs.length === 0) note("info", "tidy.journal.nothing", { days: DAYS });
    else note("info", "tidy.journal.notWorth", { saved: f.size(p.journal.bytesBefore - p.journal.bytesAfter), floor: f.size(TIDY_WORTH_BYTES) });
  }
  if (p.worth) note("info", "tidy.backup");
  if ((p.runs?.remove.length ?? 0) > 0) note("warn", "tidy.noUndo");
  const z = p.size;
  note("info", "tidy.sizes", {
    total: f.size(z.total), journal: f.size(z.journal), backups: f.size(z.backups), runs: f.size(z.runs), cache: f.size(z.cache),
    logs: f.size(z.logs), t3Sessions: f.size(z.t3Sessions), other: f.size(z.other),
  });
  if (!hasWork(p) && !p.unreadable) note("ok", "tidy.nothing");
  return out;
}

function runsResultLines(ui: CliUi, r: PruneResult): string[] {
  const w = Math.max(1, ui.width);
  const out: string[] = [""];
  if (r.removed.length > 0) {
    out.push(...noteLines(ui.s, "ok", ui.t("tidy.removed", { n: r.removed.length, size: ui.f.size(r.removed.reduce((a, x) => a + x.bytes, 0)) }), w));
  }
  for (const x of r.failed) out.push(...noteLines(ui.s, "err", ui.t("tidy.failed", { id: x.name, code: x.code }), w));
  for (const x of r.refused) {
    const text = x.partial ? ui.t("tidy.stopped", { id: x.name }) : ui.t("tidy.refused", { id: x.name, why: ui.t(WHY[x.why]) });
    out.push(...noteLines(ui.s, x.partial ? "warn" : "info", text, w));
  }
  return out;
}

interface JournalOutcome { plan: CompactionPlan; backup: string | null; error?: string }

/** The --json object (English keys; `backup` with ~). A step left out is null. */
function jsonOf(p: TidyPlan, dryRun: boolean, home: string, platform: NodeJS.Platform, done?: { runs: PruneResult; journal: JournalOutcome | null }): unknown {
  const runs = p.runs === null ? null : {
    remove: p.runs.remove.map((r) => ({ id: r.name, bytes: r.bytes })),
    bytes: p.runs.bytes,
    kept: p.runs.kept,
    skipped: p.runs.skipped,
    ...(done ? {
      removed: done.runs.removed.map((r) => ({ id: r.name, bytes: r.bytes })),
      failed: done.runs.failed.map((r) => ({ id: r.name, code: r.code })),
      refused: done.runs.refused.map((r) => ({ id: r.name, why: r.why, ...(r.partial ? { partial: true } : {}) })),
    } : {}),
  };
  let journal: unknown = null;
  if (p.journal !== null) {
    const o = done?.journal ?? null;
    const plan = o?.plan ?? p.journal;
    journal = {
      runs: plan.runs.length, entries: plan.entries, bytesBefore: plan.bytesBefore, bytesAfter: plan.bytesAfter,
      ...(p.unreadable ? { skipped: "unreadable" } : p.worth ? {} : { skipped: "not-worth" }),
      ...(o ? { backup: o.backup === null ? null : tildePath(o.backup, home, platform) } : {}),
      ...(o?.error !== undefined ? { error: o.error } : {}),
    };
  }
  return { version: 1, dryRun, size: p.size, runs, journal };
}

export async function tidyCommand(args: string[], io: Io, deps: TidyDeps = {}): Promise<number> {
  const spec = flagsOf("tidy");
  const flags = parseFlags(args, io, "tidy", spec.bool, spec.valued);
  if (!flags) return 2;
  const home = deps.home ?? homedir();
  const now = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;
  const sizeFs = deps.sizeFs ?? realSizeFs;
  const tidyFs = deps.fs ?? realTidyFs;
  const compactFs = deps.compactFs ?? nodeCompactFs;
  const dir = stateDir(io.env, home);
  const j = new Journal(join(dir, "journal.jsonl"));
  const ui = cliUi(io, { now, platform });
  const say = (l: string[]): void => io.stdout(l.join("\n") + "\n");
  const yes = flags.flags.has("--yes");
  const dry = flags.flags.has("--dry-run");
  const json = flags.flags.has("--json");
  // --runs or --journal alone picks that step; both, or neither, run both.
  const onlyRuns = flags.flags.has("--runs") && !flags.flags.has("--journal");
  const onlyJournal = flags.flags.has("--journal") && !flags.flags.has("--runs");
  const printJson = (o: unknown): void => io.stdout(JSON.stringify(o, null, 2) + "\n");
  const noResults = (): { runs: PruneResult; journal: null } => ({ runs: { removed: [], failed: [], refused: [] }, journal: null });

  /** Read-only: sizes, the run folders and the journal's fold. Safe on a missing state folder. */
  const plan = async (): Promise<TidyPlan> => {
    const size = await measureState(dir, sizeFs);
    const text = await readJournalText(j.file, (p) => compactFs.readFile(p));
    let runs: RunsPrunePlan | null = null;
    if (!onlyJournal) {
      const latest = await latestPlan(dir);
      runs = planRunsPrune({
        inventory: await readRunFolders(dir, sizeFs), latestPlanFolder: latest === null ? null : basename(dirname(latest)),
        journalText: text, now: now(), platform,
      });
    }
    const journal = onlyRuns ? null : planCompaction(text ?? "", { now: now(), olderThanDays: DAYS, platform });
    const worth = text !== null && journal !== null && foldIsWorth({ runs: journal.runs.length, bytesBefore: journal.bytesBefore, bytesAfter: journal.bytesAfter });
    return { size, runs, journal, worth, unreadable: text === null };
  };

  /** The sizes, for a JSON object that has no plan; null when they cannot be measured either. */
  const sizeOrNull = async (): Promise<StateSize | null> => {
    try { return await measureState(dir, sizeFs); } catch { return null; }
  };

  const previewOnly = dry || (!yes && (!io.isTTY || json));

  if ((await tidyFs.kind(dir)) === "missing") {
    if (json) {
      const p = await plan();
      printJson(jsonOf(p, previewOnly, home, platform, previewOnly ? undefined : noResults()));
    } else say(noteLines(ui.s, "ok", ui.t("tidy.missing"), Math.max(1, ui.width)));
    return 0;
  }

  if (previewOnly) {
    const p = await plan();
    if (json) printJson(jsonOf(p, true, home, platform));
    else say(previewLines(ui, p));
    if (p.unreadable) return 1; // neither step could be planned: changed nothing
    if (!hasWork(p)) return 0;
    if (dry) {
      if (!json) say(["", ...noteLines(ui.s, "info", ui.t("tidy.dry"), Math.max(1, ui.width))]);
      return 0;
    }
    io.stderr(`${ui.t("tidy.needsYes")}\n`);
    return 2;
  }

  await warnIfElevated(io, deps.elevated ?? realIsElevated, "tidy");
  const lock = await acquireLock(dir);
  if (!lock) {
    // --json keeps stdout for a JSON object that says so; the busy line goes to stderr there.
    if (json) {
      reportLockBusy(io, true);
      io.stderr(`${LOCK_BUSY_LINE}\n`);
      printJson({ version: 1, locked: true, dryRun: false, size: await sizeOrNull(), runs: null, journal: null });
    } else reportLockBusy(io);
    return 0;
  }
  try {
    let p: TidyPlan;
    try {
      const rec = await recoverPendingMtimes(j);
      if (rec.restored.length > 0) io.stderr(`${ui.t("apply.recovered", { n: rec.restored.length })}\n`);
      p = await plan();
    } catch (e) {
      // Recovery or the plan could not read the state (a journal that is a folder, EACCES): nothing was removed (recovery
      // may have put some file times back first). On the screen the error goes to main's error panel; --json keeps
      // stdout a JSON object naming the error's class only.
      if (!json) throw e;
      printJson({ version: 1, dryRun: false, size: await sizeOrNull(), runs: null, journal: null, error: e instanceof Error ? e.name : "Error" });
      return Math.max(describeError(e).code, 1);
    }
    if (!json) say(previewLines(ui, p));
    if (p.unreadable) {
      // Neither step can run without the journal: nothing changes, and the exit code says a step could not run.
      if (json) printJson(jsonOf(p, false, home, platform, noResults()));
      return 1;
    }
    if (!hasWork(p)) {
      if (json) printJson(jsonOf(p, false, home, platform, noResults()));
      return 0;
    }
    if (!yes) {
      io.stdout("\n");
      if (!(await confirm(io, ui.t("tidy.confirm")))) { io.stdout(`${ui.t("common.nothingChanged")}\n`); return 0; }
    }

    let runs: PruneResult = { removed: [], failed: [], refused: [] };
    if (p.runs !== null && p.runs.remove.length > 0) {
      runs = await pruneRuns(dir, p.runs, { fs: tidyFs, platform });
      if (!json) say(runsResultLines(ui, runs));
    }
    // A folder tidy stopped inside (some of its files already unlinked) is as unfinished as one that failed.
    let code = runs.failed.length > 0 || runs.refused.some((x) => x.partial === true) ? 1 : 0;

    let journal: JournalOutcome | null = null;
    if (p.journal !== null && p.worth) {
      try {
        const r = await compactJournal(j, { now, olderThanDays: DAYS, platform, fs: compactFs });
        journal = { plan: r.plan, backup: r.backup };
        if (!json) {
          const w = Math.max(1, ui.width);
          if (r.runId === null || r.backup === null) say(["", ...noteLines(ui.s, "ok", ui.t("tidy.journal.nothing", { days: DAYS }), w)]);
          else {
            say(["", ...noteLines(ui.s, "ok", ui.t("tidy.journal.done", {
              runs: r.plan.runs.length, entries: r.plan.entries, before: ui.f.size(r.plan.bytesBefore), after: ui.f.size(r.plan.bytesAfter),
              backup: tildePath(r.backup, home, platform),
            }), w)]);
          }
        }
      } catch (e) {
        // On the screen the runs result is already printed; the error goes to main's error panel, as in `journal compact`.
        if (!json) throw e;
        journal = { plan: p.journal, backup: null, error: e instanceof Error ? e.name : "Error" };
        code = Math.max(code, describeError(e).code, 1);
      }
    }
    if (json) printJson(jsonOf(p, false, home, platform, { runs, journal }));
    return code;
  } finally {
    await lock.release();
  }
}
