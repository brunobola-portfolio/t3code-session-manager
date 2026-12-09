// <state>/t3-sessions.json: which sessions T3 Code's own threads have named (spec 2026-12-04, section 2), by T3
// environment and thread id. Ids and times only, plus two marks (a failed read, with when it failed and the change time
// it failed at; a thread a listing no longer had): never a title, a path or content. A remembered id stays for as long
// as its thread is remembered. Every save re-reads the file and merges under a lock of its own, so a manual `plan` and
// the watcher cannot lose each other's ids. A file that cannot be read or decoded is an empty memory: it proves
// nothing. The next save replaces a file that does not decode, and leaves one it cannot read alone.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite } from "./fsutil.ts";
import { acquireLock } from "./lock.ts";

export interface ThreadMemory {
  /** The list's change time the thread was read at; null when the list gave none, and with `failed`: never read. */
  changedAt: string | null;
  /** When it was read (epoch ms; 0: a failed first read): of two saves of one thread, the later read wins. */
  readAt: number;
  /** Every session the thread has been seen to name. */
  sessions: string[];
  failed?: true;
  /**
   * With `failed`, for a failure that repeats for the same thread (a detail that does not decode or is too large): when
   * it failed (epoch ms) and the list's change time of that attempt. Both or neither.
   */
  failedAt?: number;
  failedChangedAt?: string;
  /** A saving run's listing did not have the thread. Cleared when it is listed again. */
  gone?: true;
  /**
   * With `gone`: when the listing that marked it started (epoch ms). Only a listing that started then or later clears
   * the mark; a mark without it (written before 0.8.3) any listing clears.
   */
  goneAt?: number;
}

export interface SessionMemory { environmentId: string; threads: Record<string, ThreadMemory> }

export const SESSIONS_FILE = "t3-sessions.json";
const LOCK_DIR = "t3-sessions.lock.d";
const VERSION = 1;

/**
 * A reset: one listing newly misses more than this many remembered threads, and more than 1 in RESET_SHARE of those no
 * earlier listing missed (`gone`).
 */
const RESET_MIN = 20;
const RESET_SHARE = 4;

const objectOf = (v: unknown): Record<string, unknown> | null =>
  (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const isId = (v: unknown): v is string => typeof v === "string" && v !== "";

/** An entry with the known fields only, each session once. */
function entryOf(from: ThreadMemory, sessions: readonly string[]): ThreadMemory {
  const backOff = from.failed && from.failedAt !== undefined && from.failedChangedAt !== undefined;
  return {
    changedAt: from.changedAt, readAt: from.readAt, sessions: [...new Set(sessions)],
    ...(from.failed ? { failed: true as const } : {}),
    ...(backOff ? { failedAt: from.failedAt, failedChangedAt: from.failedChangedAt } : {}),
    ...(from.gone ? { gone: true as const } : {}),
    ...(from.gone && from.goneAt !== undefined ? { goneAt: from.goneAt } : {}),
  };
}

function decodeEntry(v: unknown): ThreadMemory | null {
  const o = objectOf(v);
  if (o === null) return null;
  const { changedAt, readAt, sessions, failed, failedAt, failedChangedAt, gone, goneAt } = o;
  if (changedAt !== null && typeof changedAt !== "string") return null;
  if (typeof readAt !== "number" || !Number.isFinite(readAt)) return null;
  if (!Array.isArray(sessions) || !sessions.every(isId)) return null;
  if (failed !== undefined && failed !== true) return null;
  if (gone !== undefined && gone !== true) return null;
  // The listing time of a gone mark: only on a gone entry.
  if (goneAt !== undefined && (gone !== true || typeof goneAt !== "number" || !Number.isFinite(goneAt))) return null;
  const mark = gone ? { gone, ...(goneAt !== undefined ? { goneAt } : {}) } : {};
  // The failure's time and change time: both or neither, and only on a failed entry.
  if (failedAt === undefined && failedChangedAt === undefined) {
    return entryOf({ changedAt, readAt, sessions, ...(failed ? { failed } : {}), ...mark }, sessions);
  }
  if (failed !== true || typeof failedAt !== "number" || !Number.isFinite(failedAt) || typeof failedChangedAt !== "string") return null;
  return entryOf({ changedAt, readAt, sessions, failed, failedAt, failedChangedAt, ...mark }, sessions);
}

type ReadText = (file: string) => Promise<string>;

const readText: ReadText = (file) => readFile(file, "utf8");

/** What the file's text remembers of this environment; anything else is empty. A bad entry is dropped. */
function decodeMemory(text: string, environmentId: string): SessionMemory {
  const empty: SessionMemory = { environmentId, threads: {} };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return empty; }
  const file = objectOf(parsed);
  if (file === null || file["version"] !== VERSION || file["environmentId"] !== environmentId) return empty;
  const threads = objectOf(file["threads"]);
  if (threads === null) return empty;
  // fromEntries defines own properties: a hand-written "__proto__" key stays a key.
  return {
    environmentId,
    threads: Object.fromEntries(Object.entries(threads).flatMap(([id, v]): [string, ThreadMemory][] => {
      const entry = decodeEntry(v);
      return entry === null ? [] : [[id, entry]];
    })),
  };
}

/** Missing, unreadable, corrupt, another version or another environment: empty. */
export async function loadSessionMemory(dir: string, environmentId: string): Promise<SessionMemory> {
  let text: string;
  try { text = await readText(join(dir, SESSIONS_FILE)); } catch { return { environmentId, threads: {} }; }
  return decodeMemory(text, environmentId);
}

export interface SaveOptions {
  /** When the saver's listing started: a gone mark the file holds from a later listing is kept. Absent: kept too. */
  listedAt?: number;
  read?: ReadText;
}

/** The entry to save for a thread both the file (`theirs`) and the saver (`mine`) hold. */
function mergedEntry(theirs: ThreadMemory | undefined, mine: ThreadMemory, listedAt: number | undefined): ThreadMemory {
  const later = theirs !== undefined && theirs.readAt > mine.readAt ? theirs : mine;
  const merged = entryOf(later, [...(theirs?.sessions ?? []), ...mine.sessions]);
  // A gone mark set by a listing newer than the saver's (or than a saver that names none) is not cleared by it; of two
  // marks, the newer listing's time stays.
  const stamp = theirs?.gone ? theirs.goneAt : undefined;
  if (stamp === undefined || (listedAt !== undefined && listedAt >= stamp && !merged.gone)) return merged;
  return { ...merged, gone: true, goneAt: Math.max(stamp, merged.goneAt ?? stamp) };
}

/**
 * Re-reads, merges (a thread's ids are united; the rest, the `failed` and `gone` marks included, is the entry with the
 * later readAt, `memory`'s on a tie; but a gone mark stays unless the saver's listing is at least as new as the one
 * that set it), removes the threads in `drop`, writes with atomicWrite. A file of another environment is not merged: it
 * is replaced. false: the lock was busy, or the file is there and could not be read (writing would lose its ids);
 * nothing written.
 */
export async function saveSessionMemory(dir: string, memory: SessionMemory, drop: ReadonlySet<string> = new Set(), o: SaveOptions = {}): Promise<boolean> {
  const read = o.read ?? readText;
  const lock = await acquireLock(join(dir, LOCK_DIR));
  if (lock === null) return false;
  try {
    let text = "";
    try {
      text = await read(join(dir, SESSIONS_FILE));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const threads = new Map(Object.entries(decodeMemory(text, memory.environmentId).threads));
    for (const [id, mine] of Object.entries(memory.threads)) threads.set(id, mergedEntry(threads.get(id), mine, o.listedAt));
    for (const id of drop) threads.delete(id);
    const file = { version: VERSION, environmentId: memory.environmentId, threads: Object.fromEntries(threads) };
    await atomicWrite(join(dir, SESSIONS_FILE), JSON.stringify(file) + "\n");
    return true;
  } finally {
    await lock.release();
  }
}

/**
 * Remembered thread ids this listing is the first to miss, when that looks like a reset (> 20 and > a quarter of the
 * entries no earlier listing missed); else an empty set. An entry marked `gone` was missed before: it counts on neither
 * side, so deletions spread over many runs never add up to a reset.
 * `listed`: the ids of every listed thread, of any agent (a thread that moved to another agent is not gone).
 */
export function resetEntries(memory: SessionMemory, listed: ReadonlySet<string>): Set<string> {
  const unmarked = Object.entries(memory.threads).filter(([, entry]) => !entry.gone).map(([id]) => id);
  const missing = unmarked.filter((id) => !listed.has(id));
  const reset = missing.length > RESET_MIN && missing.length * RESET_SHARE > unmarked.length;
  return new Set(reset ? missing : []);
}

/**
 * Session ids named by at least one remembered thread, every one of which is not listed (marked `gone` or not).
 * `listed`: the ids of every listed thread, of any agent. Not yet a proof of deletion: that also needs every listed own thread to have been read.
 */
export function sessionsOfGoneThreads(memory: SessionMemory, listed: ReadonlySet<string>): Set<string> {
  const gone = new Set<string>();
  const held = new Set<string>();
  for (const [id, entry] of Object.entries(memory.threads)) {
    const into = listed.has(id) ? held : gone;
    for (const session of entry.sessions) into.add(session);
  }
  for (const session of held) gone.delete(session);
  return gone;
}
