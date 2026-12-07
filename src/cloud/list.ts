// What `t3sm cloud` shows, as data (spec 2026-11-28 §4.7): every chosen account's cloud sessions, where each stands on
// this PC, what a pull would do with it, and whether its thread is archived in T3 Code. Reads only: the user's own
// `claude` lists the sessions, the journal and the disk say the rest. Used by the assistant's cloud step.

import path from "node:path";
import type { AccountConfig, JournalEntry } from "../core/types.ts";
import { listCloudSessions, type CloudConn } from "./client.ts";
import { isArchived, isCloudOnly, type CloudSession } from "./decode.ts";
import { cloudWrites, grewInCloud, localState, type CloudLocalState, type CloudWrite } from "./state.ts";

export type CloudTodo = "pull" | "update" | "join" | "nothing";

/** What a pull does with a session in this state (pull.ts previewPull uses the same table). */
export function todoOf(state: CloudLocalState, write: CloudWrite | null, s: CloudSession): CloudTodo {
  if (state === "remote") return "pull";
  if (state === "newer") return write?.cloudOf.joined === true ? "join" : "update";
  if (state === "continued") return grewInCloud(s, write) ? "join" : "nothing";
  return "nothing";
}

export interface CloudRow {
  account: AccountConfig; session: CloudSession; state: CloudLocalState; todo: CloudTodo;
  /** The standing local copy's session id (null: not on this PC). */
  localId: string | null;
  /** Its thread is archived in T3 Code (the user put it there): left out unless named. */
  archived: boolean;
}

/** An account's cloud sessions as `t3sm cloud` lists them: bridge rows out, archived ones only with `all`, newest first. */
export async function cloudSessionsOf(c: CloudConn, all: boolean): Promise<CloudSession[]> {
  const rows = await listCloudSessions(c);
  return rows.filter((s) => isCloudOnly(s) && (all || !isArchived(s))).sort((x, y) => (y.lastEventAt ?? "").localeCompare(x.lastEventAt ?? ""));
}

/** A listed T3 Code thread; `sessionIds`: the sessions t3sm remembers its detail naming (heldThreads). */
interface ThreadLike { id: string; nativeSessionId?: string | null; archived: boolean; sessionIds?: readonly string[] }

/** The threads of a local session id (by their list, or by the sessions their detail is remembered naming) are all archived (none active). */
export function archivedIn(threads: readonly ThreadLike[] | null, localId: string): boolean {
  const mine = (threads ?? []).filter((t) => /^import:[^:]+:(.+)$/s.exec(t.id)?.[1] === localId || t.nativeSessionId === localId || (t.sessionIds?.includes(localId) ?? false));
  return mine.length > 0 && mine.every((t) => t.archived);
}

export async function cloudOverview(o: {
  accounts: readonly AccountConfig[]; conn: (a: AccountConfig) => Promise<CloudConn>; journal: JournalEntry[];
  threads: readonly ThreadLike[] | null;
}): Promise<{ rows: CloudRow[]; failed: { account: AccountConfig; error: unknown }[] }> {
  const writes = cloudWrites(o.journal);
  const rows: CloudRow[] = [];
  const failed: { account: AccountConfig; error: unknown }[] = [];
  for (const a of o.accounts) {
    let sessions: CloudSession[];
    try { sessions = await cloudSessionsOf(await o.conn(a), false); } catch (e) { failed.push({ account: a, error: e }); continue; }
    for (const s of sessions) {
      const { state, write } = await localState(s, writes.get(s.id));
      const localId = write ? path.basename(write.path, ".jsonl") : null;
      rows.push({ account: a, session: s, state, todo: todoOf(state, write, s), localId, archived: localId !== null && archivedIn(o.threads, localId) });
    }
  }
  return { rows, failed };
}
