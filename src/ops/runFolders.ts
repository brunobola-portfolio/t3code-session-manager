// The run folders under <state>/runs: one per `t3sm plan` or `sync` run, named by its run id, holding plan.md,
// plan.html and plan.json (src/cli/commands/plan.ts, src/ops/sync.ts) and, after a cut-short write, a temp leftover.
// Which names are run ids, which folders hold only those files (the proof `t3sm tidy` needs before it deletes one,
// invariant 6), and the newest plan. Read-only: it lists folders, one level into each run folder, and never follows a
// link (a symlink, a Windows junction).

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { newRunId } from "../core/journal.ts";
import { realSizeFs, type SizeFs } from "../core/stateSize.ts";

/** When a run id (newRunId: `YYYYMMDD-HHMMSS-xxxx`, UTC) was made; null for any other id. */
export function runIdTime(runId: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(runId);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return Number.isFinite(t) ? t : null;
}

/** Newest `runs/<runId>/plan.json` (run ids sort by time). */
export async function latestPlan(dir: string): Promise<string | null> {
  let names: string[];
  try { names = await readdir(join(dir, "runs")); } catch { return null; }
  for (const n of names.sort().reverse()) {
    const p = join(dir, "runs", n, "plan.json");
    try { await readFile(p); return p; } catch { /* incomplete run dir */ }
  }
  return null;
}

/** The shape of a run id, as `newRunId` writes it. */
export const RUN_FOLDER_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

/** A run id's shape and a real date and time: no month 13, no 31 February, no hour 25. */
export function isRunFolderName(name: string): boolean {
  if (!RUN_FOLDER_RE.test(name)) return false;
  const t = runIdTime(name);
  if (t === null) return false;
  return newRunId(new Date(t)).slice(0, 15) === name.slice(0, 15);
}

/** The files `plan` and `sync` write into a run folder. */
export const RUN_FILES: ReadonlySet<string> = new Set(["plan.md", "plan.html", "plan.json"]);

/**
 * The temp leftover of an atomic write of one of RUN_FILES (`<file>.<pid>.<12 hex>.tmp`, src/core/fsutil.ts). Narrower
 * than doctor's TMP_LEFTOVER_RE, which finds any atomic write's leftover and stays as it is.
 */
export const RUN_TMP_RE = /^plan\.(md|html|json)\.\d+\.[0-9a-f]{12}\.tmp$/;

/** A file name t3sm itself writes in a run folder: one of RUN_FILES, or the temp leftover of one of them. */
export function isOwnRunFile(name: string): boolean {
  return RUN_FILES.has(name) || RUN_TMP_RE.test(name);
}

export interface RunFolder {
  name: string;
  /** The bytes of the regular files directly inside (0 for a link). */
  bytes: number;
  /** An entry named plan.json is there, of any kind. */
  hasPlan: boolean;
  /** own: only regular files t3sm writes there; foreign: anything else inside; link: not a real folder (never entered). */
  kind: "own" | "foreign" | "link";
  /**
   * The newest modification time of the regular files directly inside (plan files and temp files alike); null when
   * there is none, or for a link. Never used for age, only to keep a folder something wrote to just now.
   */
  newestMtimeMs: number | null;
}

export interface RunsInventory {
  /** ok: a real folder; missing: absent (or not a folder); link: a link, never entered. */
  runsDir: "ok" | "missing" | "link";
  /** The run-shaped entries, by name. */
  folders: RunFolder[];
  /** Entries whose name is not a run folder name: counted, never listed further. */
  others: number;
}

/** What `<stateDir>/runs` holds, one level into each run-shaped folder. A missing state folder or runs/ is no error. */
export async function readRunFolders(stateDir: string, fs: SizeFs = realSizeFs): Promise<RunsInventory> {
  const runs = (await fs.list(stateDir)).find((e) => e.name === "runs");
  if (!runs || (runs.kind !== "dir" && runs.kind !== "link")) return { runsDir: "missing", folders: [], others: 0 };
  if (runs.kind === "link") return { runsDir: "link", folders: [], others: 0 };
  const runsPath = join(stateDir, "runs");
  const folders: RunFolder[] = [];
  let others = 0;
  for (const e of await fs.list(runsPath)) {
    if (!isRunFolderName(e.name)) { others++; continue; }
    if (e.kind !== "dir") { folders.push({ name: e.name, bytes: 0, hasPlan: false, kind: "link", newestMtimeMs: null }); continue; }
    let bytes = 0;
    let hasPlan = false;
    let foreign = false;
    let newestMtimeMs: number | null = null;
    for (const f of await fs.list(join(runsPath, e.name))) {
      if (f.name === "plan.json") hasPlan = true;
      if (f.kind === "file") {
        bytes += f.size;
        if (f.mtimeMs !== undefined && (newestMtimeMs === null || f.mtimeMs > newestMtimeMs)) newestMtimeMs = f.mtimeMs;
      }
      if (f.kind !== "file" || !isOwnRunFile(f.name)) foreign = true;
    }
    folders.push({ name: e.name, bytes, hasPlan, kind: foreign ? "foreign" : "own", newestMtimeMs });
  }
  folders.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { runsDir: "ok", folders, others };
}
