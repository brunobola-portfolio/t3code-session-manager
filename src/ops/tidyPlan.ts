// Which old run folders `t3sm tidy` may remove (spec 2026-12-06, part 3.1). Pure: it reads an inventory
// (src/ops/runFolders.ts), the newest plan's folder and the journal's text, and returns a plan. It touches no file.
//
// A folder goes only when all hold: its name is a run id with a real date; it holds only t3sm's own files; its id is
// more than 30 days old (the id, never the folder's mtime: a future id is young); no file in it was written in the last
// 10 minutes (ACTIVE_WINDOW_MS, a future time included: a plan written under a clock set back has an old id); it is not
// among the 20 newest run folders by name; it is not the folder `latestPlan` reads nor the newest one holding a
// plan.json; and the journal does not hold its run. The journal holds a run with a pending file-time bump, with a malformed bump or restore entry, or
// named in a line that cannot be read (a line naming none holds the run of the nearest readable entry before it), and
// the plan an `apply <id>` run of a held run started from. A cut line stays in the journal for good, so a damaged
// journal is not refused as a whole; one that cannot be read at all skips the step.

import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DEFAULT_OLDER_THAN_DAYS, planCompaction } from "../core/compact.ts";
import { isActive } from "../core/activity.ts";
import { parseJournal, pendingBumps } from "../core/journal.ts";
import { MB, measureState, realSizeFs, type SizeEntry, type SizeFs, type StateSize } from "../core/stateSize.ts";
import { readCacheEviction, type CacheEviction } from "../sources/cache.ts";
import { isRunFolderName, latestPlan, readRunFolders, runIdTime, type RunsInventory } from "./runFolders.ts";

export const RUNS_KEEP_DAYS = 30;
export const RUNS_KEEP_NEWEST = 20;
/**
 * `t3sm tidy` folds the journal only when that saves at least this much: every fold writes a full backup t3sm never
 * deletes, so a small fold would make the state folder larger. `journal compact`'s own rules do not change.
 */
export const TIDY_WORTH_BYTES = 1 * MB;
/** `status` and `doctor` look at tidying once the whole state folder is over this... */
export const STATE_ITEM_BYTES = 100 * MB;
/** ...or `journal.jsonl` alone is over this. */
export const JOURNAL_ITEM_BYTES = 20 * MB;
/** `t3-sessions.json` above this is worth a word: t3sm does not trim it on its own, so it means something grows unexpectedly. */
export const T3_SESSIONS_WARN_BYTES = 5 * MB;

/** Whether `t3sm tidy` folds the journal: it has runs to fold and the fold saves at least TIDY_WORTH_BYTES. */
export function foldIsWorth(j: { runs: number; bytesBefore: number; bytesAfter: number }): boolean {
  return j.runs > 0 && j.bytesBefore - j.bytesAfter >= TIDY_WORTH_BYTES;
}

const DAY_MS = 86_400_000;

/** Why a run folder stays, in the order a folder is counted (each kept folder counts once, under the first). */
export type KeptReason = "young" | "active" | "newest" | "plan" | "journal" | "foreign" | "link";

export interface RunsPrunePlan {
  /** The folders to remove, oldest first. */
  remove: { name: string; bytes: number }[];
  /** Their bytes together. */
  bytes: number;
  kept: Record<KeptReason, number>;
  /** Entries of runs/ that are not run folders, never touched. */
  others: number;
  /** Why nothing was planned: runs/ is a link, or the journal could not be read. */
  skipped: "runs-link" | "journal-unreadable" | null;
}

const RUN_ID_ANYWHERE = /\d{8}-\d{6}-[0-9a-f]{4}/g;
const APPLY_COMMAND = /^apply (\S+)/;

const finite = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);

/**
 * A bump whose every file has a non-empty string path and finite times, or a restore whose paths are all strings: the
 * shapes pendingBumps never counts as malformed. Anything else is asked of pendingBumps itself.
 */
function plainlyValid(e: { t: string }): boolean {
  if (e.t === "mtime-bump") {
    const files: unknown = (e as { files?: unknown }).files;
    return Array.isArray(files) && files.every((f: unknown) => {
      if (typeof f !== "object" || f === null) return false;
      const o = f as Record<string, unknown>;
      return typeof o["path"] === "string" && o["path"] !== "" && finite(o["atimeMs"]) && finite(o["mtimeMs"]);
    });
  }
  const paths: unknown = (e as { paths?: unknown }).paths;
  return Array.isArray(paths) && paths.every((p) => typeof p === "string");
}

/** The run ids the journal's text holds (see the rule at the top). Pure. */
export function runsHeldByJournal(text: string, platform: NodeJS.Platform): Set<string> {
  const { entries, lines, lineOf } = parseJournal(text);
  const held = new Set<string>();
  for (const s of pendingBumps(entries, platform).slots) for (const b of s.bumps) held.add(b.runId);
  // A malformed bump or restore: exactly the entries pendingBumps counts as malformed, one at a time. It is asked only
  // about an entry whose shape is not plainly valid: on a large journal, asking about every entry doubles the cost.
  for (const e of entries) {
    if ((e.t === "mtime-bump" || e.t === "mtime-restore") && !plainlyValid(e) && pendingBumps([e], platform).malformed > 0) held.add(e.runId);
  }
  // The lines that cannot be read: not blank, and no entry came from them (the torn tail included).
  const readable = new Set(lineOf);
  let before = -1; // index into entries of the nearest readable entry before line i
  for (let i = 0; i < lines.length; i++) {
    if (readable.has(i)) { before++; continue; }
    const raw = lines[i]!.replace(/\r$/, "");
    if (raw.trim() === "") continue;
    const ids = raw.match(RUN_ID_ANYWHERE);
    if (ids) for (const id of ids) held.add(id);
    else if (before >= 0) held.add(entries[before]!.runId);
  }
  for (const e of entries) {
    if (e.t !== "run-start" || !held.has(e.runId) || typeof e.command !== "string") continue;
    const m = APPLY_COMMAND.exec(e.command);
    if (m) held.add(m[1]!);
  }
  return held;
}

const zeroKept = (): Record<KeptReason, number> => ({ young: 0, active: 0, newest: 0, plan: 0, journal: 0, foreign: 0, link: 0 });

/**
 * The run folders that may go. `latestPlanFolder`: the folder name of the path `latestPlan` returns, or null.
 * `journalText`: null when the journal could not be read, "" when there is none. The journal is parsed (`heldRuns`, by
 * default `runsHeldByJournal`) at most once, and only when a folder gets past the young, active, newest and plan tests;
 * a null text still skips the step before that. Every kept folder counts under its first reason, so the result does not
 * depend on when the held runs are computed.
 */
export function planRunsPrune(i: {
  inventory: RunsInventory; latestPlanFolder: string | null; journalText: string | null; now: number; platform: NodeJS.Platform;
  heldRuns?: (text: string, platform: NodeJS.Platform) => Set<string>;
}): RunsPrunePlan {
  // Belt and braces: an inventory entry that is not run-shaped is never planned; it counts with the others.
  const runShaped = i.inventory.folders.filter((f) => isRunFolderName(f.name));
  const others = i.inventory.others + i.inventory.folders.length - runShaped.length;
  if (i.inventory.runsDir === "link") return { remove: [], bytes: 0, kept: zeroKept(), others, skipped: "runs-link" };
  if (i.journalText === null) return { remove: [], bytes: 0, kept: zeroKept(), others, skipped: "journal-unreadable" };
  const text = i.journalText;
  const heldRuns = i.heldRuns ?? runsHeldByJournal;
  let heldSet: Set<string> | null = null;
  const held = (name: string): boolean => (heldSet ??= heldRuns(text, i.platform)).has(name);
  const byName = runShaped.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const newest = new Set(byName.slice(-RUNS_KEEP_NEWEST).map((f) => f.name));
  const newestPlan = byName.filter((f) => f.hasPlan).at(-1)?.name ?? null;
  const oldest = i.now - RUNS_KEEP_DAYS * DAY_MS;
  const kept = zeroKept();
  const remove: { name: string; bytes: number }[] = [];
  for (const f of byName) {
    const t = runIdTime(f.name);
    const reason: KeptReason | null =
      t === null || t >= oldest ? "young"
      : f.newestMtimeMs !== null && isActive(f.newestMtimeMs, i.now) ? "active"
      : newest.has(f.name) ? "newest"
      : f.name === i.latestPlanFolder || f.name === newestPlan ? "plan"
      : held(f.name) ? "journal"
      : f.kind === "foreign" ? "foreign"
      : f.kind === "link" ? "link"
      : null;
    if (reason) kept[reason]++;
    else remove.push({ name: f.name, bytes: f.bytes });
  }
  return { remove, bytes: remove.reduce((a, r) => a + r.bytes, 0), kept, others, skipped: null };
}

export interface DiskReport {
  size: StateSize;
  /** The state folder is over STATE_ITEM_BYTES, or journal.jsonl over JOURNAL_ITEM_BYTES. */
  over: boolean;
  /** What tidy's runs step would remove; null when not planned. */
  runs: RunsPrunePlan | null;
  /** What tidy's journal step would fold (DEFAULT_OLDER_THAN_DAYS); null when not planned or the journal cannot be read. */
  journal: { runs: number; entries: number; bytesBefore: number; bytesAfter: number } | null;
  /** `over`, and tidy would free at least TIDY_WORTH_BYTES of run folders or fold at least that much of the journal. */
  worth: boolean;
  /** The newest eviction a discovery cache recorded, whatever its age. */
  cacheEviction: CacheEviction | null;
}

/**
 * What `t3sm tidy` would gain, the one rule `status` and `doctor` word it by: the bytes of old run folders when some
 * would go and hold any (null otherwise), and the journal's fold when it is worth running (foldIsWorth; null otherwise).
 * Callers say it only when `worth`.
 */
export function tidyGains(r: DiskReport): { runsBytes: number | null; journal: { bytesBefore: number; bytesAfter: number } | null } {
  const runsBytes = r.runs !== null && r.runs.remove.length > 0 && r.runs.bytes > 0 ? r.runs.bytes : null;
  const journal = r.journal !== null && foldIsWorth(r.journal) ? { bytesBefore: r.journal.bytesBefore, bytesAfter: r.journal.bytesAfter } : null;
  return { runsBytes, journal };
}

/**
 * The journal's text, the one way every caller reads it (status, doctor, tidy): a missing file reads as "" and one that
 * cannot be read as null. `read` is the file system call (tests and `tidy` pass their own).
 */
export async function readJournalText(path: string, read: (path: string) => Promise<string | Buffer> = (p) => readFile(p, "utf8")): Promise<string | null> {
  try { return (await read(path)).toString(); } catch (e) {
    return (e as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "" : null;
  }
}

/** One listing per folder for the life of one inspection: measuring and the run folder inventory share them. */
function onceFs(fs: SizeFs): SizeFs {
  const seen = new Map<string, Promise<SizeEntry[]>>();
  return {
    list(dir) {
      let p = seen.get(dir);
      if (!p) seen.set(dir, (p = fs.list(dir)));
      return p;
    },
  };
}

/**
 * What t3sm's files take and whether `t3sm tidy` is worth running (status and doctor). Read-only, no lock. The plans
 * are made when `plans` is "always", or "if-over" and the folder is over a limit. `journalText`: the journal as the
 * caller already read it (null: it could not be read); when absent, `readText` reads it, at most once. `latestPlanPath`:
 * what `latestPlan` returned, when the caller already asked. Errors listing the folders (EACCES and the like) throw.
 */
export async function inspectDisk(stateDir: string, d: {
  now: number;
  platform: NodeJS.Platform;
  fs?: SizeFs;
  readText?: (path: string) => Promise<string | null>;
  journalText?: string | null;
  latestPlanPath?: string | null;
  plans: "always" | "if-over";
}): Promise<DiskReport> {
  const fs = onceFs(d.fs ?? realSizeFs);
  const size = await measureState(stateDir, fs);
  const over = size.total > STATE_ITEM_BYTES || size.journal > JOURNAL_ITEM_BYTES;
  const cacheEviction = await readCacheEviction(join(stateDir, "cache"));
  if (d.plans === "if-over" && !over) return { size, over, runs: null, journal: null, worth: false, cacheEviction };
  const text = d.journalText !== undefined ? d.journalText : await (d.readText ?? readJournalText)(join(stateDir, "journal.jsonl"));
  const latest = d.latestPlanPath !== undefined ? d.latestPlanPath : await latestPlan(stateDir);
  const runs = planRunsPrune({
    inventory: await readRunFolders(stateDir, fs), latestPlanFolder: latest === null ? null : basename(dirname(latest)),
    journalText: text, now: d.now, platform: d.platform,
  });
  let journal: DiskReport["journal"] = null;
  if (text !== null) {
    const c = planCompaction(text, { now: d.now, olderThanDays: DEFAULT_OLDER_THAN_DAYS, platform: d.platform });
    journal = { runs: c.runs.length, entries: c.entries, bytesBefore: c.bytesBefore, bytesAfter: c.bytesAfter };
  }
  const worth = over && (runs.bytes >= TIDY_WORTH_BYTES || (journal !== null && foldIsWorth(journal)));
  return { size, over, runs, journal, worth, cacheEviction };
}
