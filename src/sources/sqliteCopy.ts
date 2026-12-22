// Private copies of SQLite databases another agent owns. A read-only SQLite connection to a WAL database still writes
// its `-shm` index, so such a database is never opened in place: it is copied (owner-only) and the copy is opened.
// Shared by the OpenCode and Antigravity adapters.

import { createReadStream } from "node:fs";
import { open, readdir, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { statSafe } from "../core/fsutil.ts";
import { pidAlive } from "../core/pid.ts";

/** Leftovers in a snapshot tmp dir (or a read-only temp dir) older than this are removed even if their process lives. */
export const STALE_TMP_MS = 5 * 60_000;

/** The identity of a database and its WAL (path, sizes, times), or null when the database is gone. */
export async function signature(db: string): Promise<string | null> {
  const main = await statSafe(db);
  if (!main) return null;
  const wal = await statSafe(`${db}-wal`);
  return `${db}|${main.size}|${main.mtimeMs}|${wal?.size ?? -1}|${wal?.mtimeMs ?? -1}`;
}

let sqlite: Promise<typeof import("node:sqlite")> | null = null;
/** node:sqlite is loaded only when an OpenCode db exists (it prints an ExperimentalWarning on Node 22/24). */
export function loadSqlite(): Promise<typeof import("node:sqlite")> {
  sqlite ??= import("node:sqlite");
  return sqlite;
}

/** Removes entries named `<prefix><pid>-…` whose process is gone, and any older than STALE_TMP_MS. Never throws. */
export async function sweep(dir: string, prefix: RegExp): Promise<void> {
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const m = prefix.exec(name);
    if (!m) continue;
    const p = join(dir, name);
    const st = await stat(p).catch(() => null);
    if (!st) continue;
    if (!pidAlive(Number(m[1])) || Date.now() - st.mtimeMs > STALE_TMP_MS) await rm(p, { recursive: true, force: true }).catch(() => {});
  }
}

/** Copies `src` into a NEW file `dst` (exclusive create, owner-only from the first byte). */
export async function copyPrivate(src: string, dst: string): Promise<void> {
  const fh = await open(dst, "wx", 0o600);
  // The write stream owns the handle from here (closed on finish and on error).
  await pipeline(createReadStream(src), fh.createWriteStream());
}
