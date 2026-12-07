// What t3sm's state folder takes, by part: the journal, its backups, the run folders, the discovery cache, the logs and
// t3-sessions.json (spec 2026-12-06, part 3). Read-only: it lists folders and asks each entry's size, nothing else.
// Links (a symlink, a Windows junction) count 0 and are never followed, so a link pointing out of the state folder
// cannot add the size of what it points at.

import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { SESSIONS_FILE } from "./t3Sessions.ts";

export const MB = 1024 * 1024;

export interface SizeEntry {
  name: string;
  /** From lstat: a junction is a `link`. */
  kind: "file" | "dir" | "link" | "other";
  /** Bytes for a file; 0 for everything else. */
  size: number;
  /** A file's modification time (lstat); absent for everything else, and when not known (a test's fake). */
  mtimeMs?: number;
}

export interface SizeFs {
  /** The entries of a folder; `[]` when it does not exist or is not a folder. Other errors throw. */
  list(dir: string): Promise<SizeEntry[]>;
}

const MISSING = new Set(["ENOENT", "ENOTDIR"]);
const missing = (e: unknown): boolean => MISSING.has((e as NodeJS.ErrnoException | null)?.code ?? "");

export const realSizeFs: SizeFs = {
  async list(dir) {
    let names: string[];
    try { names = await readdir(dir); } catch (e) {
      if (missing(e)) return [];
      throw e;
    }
    const entries = await Promise.all(names.map(async (name): Promise<SizeEntry | null> => {
      try {
        const st = await lstat(join(dir, name));
        if (st.isSymbolicLink()) return { name, kind: "link", size: 0 };
        if (st.isFile()) return { name, kind: "file", size: st.size, mtimeMs: st.mtimeMs };
        if (st.isDirectory()) return { name, kind: "dir", size: 0 };
        return { name, kind: "other", size: 0 };
      } catch (e) {
        if (missing(e)) return null; // gone between the listing and the stat
        throw e;
      }
    }));
    return entries.filter((e): e is SizeEntry => e !== null);
  },
};

export interface StateSize {
  total: number;
  journal: number;
  backups: number;
  runs: number;
  cache: number;
  logs: number;
  t3Sessions: number;
  /** Everything else: config, locks, heartbeat, follow memory and so on. */
  other: number;
}

/** The bytes of every file below `dir`. Links count 0 and are not entered; `skip` drops a path and everything under it. */
export async function folderBytes(dir: string, fs: SizeFs = realSizeFs, skip?: (path: string) => boolean): Promise<number> {
  let total = 0;
  for (const e of await fs.list(dir)) {
    const path = join(dir, e.name);
    if (skip?.(path)) continue;
    if (e.kind === "file") total += e.size;
    else if (e.kind === "dir") total += await folderBytes(path, fs, skip);
  }
  return total;
}

const BACKUP_RE = /^journal\..+\.bak\.jsonl$/;

/** The state folder's size by part. A missing or empty folder gives zeros. */
export async function measureState(stateDir: string, fs: SizeFs = realSizeFs): Promise<StateSize> {
  const out: StateSize = { total: 0, journal: 0, backups: 0, runs: 0, cache: 0, logs: 0, t3Sessions: 0, other: 0 };
  for (const e of await fs.list(stateDir)) {
    if (e.kind === "link" || e.kind === "other") continue;
    if (e.kind === "file") {
      const part = e.name === "journal.jsonl" ? "journal" : BACKUP_RE.test(e.name) ? "backups" : e.name === SESSIONS_FILE ? "t3Sessions" : "other";
      out[part] += e.size;
      continue;
    }
    const part = e.name === "runs" || e.name === "cache" || e.name === "logs" ? e.name : "other";
    out[part] += await folderBytes(join(stateDir, e.name), fs);
  }
  out.total = out.journal + out.backups + out.runs + out.cache + out.logs + out.t3Sessions + out.other;
  return out;
}
