// Antigravity's conversation index, `<root>/conversation_summaries.db`: the folder and the title of each conversation.
// Antigravity writes it in WAL mode, so it is never opened in place (sqliteCopy.ts): the database and its `-wal` are
// copied owner-only into `tmpDir`, the copy is read, and it is deleted in `finally`. Only the columns below are read,
// and only into memory: nothing from the index is kept on disk. Columns: docs/harnesses.md.

import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { statSafe } from "../core/fsutil.ts";
import { workspaceCwd } from "./antigravityFormat.ts";
import { copyPrivate, loadSqlite, signature, sweep } from "./sqliteCopy.ts";
import { HarnessSchemaError, SourceBusyError } from "./types.ts";

/** Columns of `conversation_summaries` read here. A missing one is schema drift. */
export const ANTIGRAVITY_REQUIRED: readonly string[] = ["conversation_id", "title", "workspace_uris", "parent_conversation_id"];

export interface IndexRow { id: string; title: string | null; cwd: string | null; parent: string | null }

export interface IndexHooks {
  /** Called after each copy, before the source is checked again (tests: a source that keeps changing). */
  afterCopy?(): void | Promise<void>;
}

const COPY_ATTEMPTS = 3;
const TMP_RE = /^ag-index-(\d+)-/;

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

/**
 * The index rows by conversation id. Throws an ENOENT error when the database does not exist, HarnessSchemaError when
 * a required column is missing, SourceBusyError when it changed during every copy, and SQLite's error when the file
 * is not a database.
 */
export async function readIndex(db: string, tmpDir: string, hooks: IndexHooks = {}): Promise<Map<string, IndexRow>> {
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  await chmod(tmpDir, 0o700).catch(() => {});
  await sweep(tmpDir, TMP_RE);
  for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt++) {
    const before = await signature(db);
    if (before === null) throw Object.assign(new Error(`${db} not found`), { code: "ENOENT" });
    const copy = join(tmpDir, `ag-index-${process.pid}-${randomBytes(6).toString("hex")}.db`);
    try {
      await copyPrivate(db, copy);
      if (await statSafe(`${db}-wal`)) await copyPrivate(`${db}-wal`, `${copy}-wal`);
      await hooks.afterCopy?.();
      if ((await signature(db)) !== before) continue; // written while copying: take it again
      return await readCopy(copy);
    } finally {
      await Promise.all([copy, `${copy}-wal`, `${copy}-shm`, `${copy}-journal`].map((p) => rm(p, { force: true, maxRetries: 3 })));
    }
  }
  throw new SourceBusyError(`${db} kept changing while it was copied (${COPY_ATTEMPTS} attempts); deferred to the next run`);
}

async function readCopy(copy: string): Promise<Map<string, IndexRow>> {
  const { DatabaseSync } = await loadSqlite();
  // The copy is ours: opened read-write so its WAL replays. Foreign keys off: nothing may cascade.
  const c = new DatabaseSync(copy, { enableForeignKeyConstraints: false });
  try {
    const have = new Set((c.prepare("PRAGMA table_info(conversation_summaries)").all() as { name: string }[]).map((r) => r.name));
    if (have.size === 0) throw new HarnessSchemaError("antigravity", "antigravity: table conversation_summaries is missing (Antigravity changed its index)");
    const missing = ANTIGRAVITY_REQUIRED.filter((col) => !have.has(col));
    if (missing.length > 0) throw new HarnessSchemaError("antigravity", `antigravity: conversation_summaries lacks column(s) ${missing.join(", ")} (Antigravity changed its index)`);
    const out = new Map<string, IndexRow>();
    for (const r of c.prepare(`SELECT ${ANTIGRAVITY_REQUIRED.join(", ")} FROM conversation_summaries`).all() as Record<string, unknown>[]) {
      const id = text(r.conversation_id);
      if (!id) continue;
      out.set(id, { id, title: text(r.title), cwd: workspaceCwd(text(r.workspace_uris)), parent: text(r.parent_conversation_id) });
    }
    return out;
  } finally {
    c.close();
  }
}
