// The temp files t3sm's own atomic writes leave in its state folder when a write is cut short (a killed process, a power
// cut): `<name>.<pid>.<12 hex>.tmp`, the name `atomicWrite` (src/core/fsutil.ts), the watcher's heartbeat and the
// scheduler's task file give them. `t3sm doctor` lists the old ones and, with --repair, deletes exactly those. It reads
// only the state folder, its `runs/`, `cache/`, `logs/` and `schedule/` subfolders, and each run's folder in `runs/` (where `plan` and
// `sync` write plan.md, plan.html and plan.json): never an agent's folder, never deeper, through an injected `TmpFs` so
// tests pass a fake and prove nothing else is read. Files only: a link is never followed, listed or removed. Nothing is
// journaled (a temp file is not a change t3sm makes to anything the user owns).

import { lstat, readdir, rm } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { ACTIVE_WINDOW_MS } from "../core/activity.ts";

/** `<name>.<pid>.<12 hex>.tmp` (src/core/fsutil.ts `atomicWrite`: `${path}.${pid}.${randomBytes(6).toString("hex")}.tmp`). */
export const TMP_LEFTOVER_RE = /^.+\.\d+\.[0-9a-f]{12}\.tmp$/;

/** Where they are looked for, relative to the state folder: the folder itself, then these four, not deeper. `schedule/` is where the scheduler writes its task file (src/ops/schedule.ts). */
export const TMP_LEFTOVER_FOLDERS: readonly string[] = ["", "runs", "cache", "logs", "schedule"];

/** The one of them whose own folders (one per run) are read too, one level down and no further. */
export const TMP_LEFTOVER_RUNS = "runs";

/** A temp file younger than this may belong to a write in progress: never reported, never removed. */
export const TMP_LEFTOVER_MIN_AGE_MS = ACTIVE_WINDOW_MS;

/** What the check touches; tests replace it. */
export interface TmpFs {
  /** Names of the regular files in `dir` (a folder or a link is not one); [] when `dir` does not exist. */
  files(dir: string): Promise<string[]>;
  /** Names of the real folders in `dir` (a link to a folder is not one); [] when `dir` does not exist. */
  dirs(dir: string): Promise<string[]>;
  /** The file's modification time, or null when it cannot be read (gone). */
  mtimeMs(path: string): Promise<number | null>;
  /** Deletes the file. */
  remove(path: string): Promise<void>;
}

export interface TmpLeftover { path: string; ageMs: number }

/** The matching files older than ten minutes, oldest first. A file dated ahead or unreadable is left alone. */
export async function findTmpLeftovers(stateDir: string, fs: TmpFs, now: number): Promise<TmpLeftover[]> {
  const out: TmpLeftover[] = [];
  const folders: string[] = [];
  for (const sub of TMP_LEFTOVER_FOLDERS) {
    const dir = join(stateDir, sub);
    folders.push(dir);
    if (sub === TMP_LEFTOVER_RUNS) for (const run of await fs.dirs(dir)) folders.push(join(dir, run));
  }
  for (const dir of folders) {
    for (const name of await fs.files(dir)) {
      if (!TMP_LEFTOVER_RE.test(name)) continue;
      const path = join(dir, name);
      const mtime = await fs.mtimeMs(path);
      if (mtime === null) continue;
      const ageMs = now - mtime;
      if (ageMs > TMP_LEFTOVER_MIN_AGE_MS) out.push({ path, ageMs });
    }
  }
  return out.sort((a, b) => b.ageMs - a.ageMs || (a.path < b.path ? -1 : 1));
}

/** Deletes the files found; one that cannot be deleted is counted, never fatal. */
export async function removeTmpLeftovers(found: TmpLeftover[], fs: TmpFs): Promise<{ removed: number; failed: number }> {
  let removed = 0;
  let failed = 0;
  for (const f of found) {
    try { await fs.remove(f.path); removed++; } catch { failed++; }
  }
  return { removed, failed };
}

/** The real folder: `readdir` with types (a symlink is neither a file nor a folder there), `lstat`, `rm` of one file. */
async function entries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw e;
  }
}

export const realTmpFs: TmpFs = {
  files: async (dir) => (await entries(dir)).filter((e) => e.isFile()).map((e) => e.name),
  // A symlink or a Windows junction is not a directory entry here: never followed.
  dirs: async (dir) => (await entries(dir)).filter((e) => e.isDirectory()).map((e) => e.name),
  async mtimeMs(path) {
    try {
      const s = await lstat(path);
      return s.isFile() ? s.mtimeMs : null;
    } catch {
      return null;
    }
  },
  remove: (path) => rm(path, { force: true }),
};
