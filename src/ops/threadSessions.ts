// Which sessions the listed T3 Code threads hold (spec 2026-12-04): reads the detail of every own Claude thread that
// the memory (core/t3Sessions.ts) does not know as it is now, DETAIL_CONCURRENCY at a time and committed in batch
// order (core/ordered.ts), and attaches the remembered ids to the listed threads. A detail that cannot be read leaves
// its thread unread: it never aborts, and while any listed own thread is unread no session counts as deleted. The
// threads given are never changed: the list alone still decides what an import wave hides.

import { inOrder } from "../core/ordered.ts";
import { loadSessionMemory, resetEntries, saveSessionMemory, sessionsOfGoneThreads, type ThreadMemory } from "../core/t3Sessions.ts";
import type { T3Api, T3Thread } from "../t3/api.ts";

/** Details one unattended sync cycle reads at most. */
export const UNATTENDED_DETAIL_LIMIT = 100;
/**
 * The memory is saved each time this many details were read, and when the reading throws, so an interrupted first fill
 * keeps them (a killed process keeps what the last interval saved).
 */
export const SAVE_EVERY = 10;
/** After this many reads in a row that could not reach T3 Code, it is taken to have stopped answering. */
export const UNREACHABLE_STOP = 5;
/**
 * A detail that did not decode or was too large is not requested again for this long, unless the list shows the thread
 * changed: those failures repeat for the same thread, whatever the connection does.
 */
export const FAILED_BACKOFF_MS = 24 * 60 * 60 * 1000;
/** Details requested at once. Their results are still committed one by one, in batch order. */
export const DETAIL_CONCURRENCY = 4;

export interface HeldOptions {
  dir: string; now: () => number; claudeInstances: ReadonlySet<string>;
  /** `now()` from before the caller started listing the threads: that list cannot show gone a thread read since. */
  listedAt: number;
  /** false: previews, dry runs and read-only commands. */
  save: boolean;
  /** At most this many details this call (default: all). 0: the memory only, nothing read. */
  limit?: number;
  /** Details requested at once (default DETAIL_CONCURRENCY); 1 asks one at a time. */
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
  /**
   * Asked before the reading and at each commit (Ctrl+C, a spent budget, a closed session): once true, nothing more is
   * requested; the requests already open are committed. The threads not read stay unread, so nothing counts as deleted.
   */
  stopped?: () => boolean;
}

export interface HeldThreads {
  /** The listed threads; those t3sm remembers sessions for carry `sessionIds`. */
  threads: T3Thread[];
  /** Spec §4.3: named only by threads that are gone, with every listed own thread read. Empty otherwise. */
  deleted: Set<string>;
  /**
   * Listed own Claude threads without a current read; `unreadable` of them are those whose last read failed: the ones
   * that failed in this call (gone excluded) and the ones not requested because they failed lately (FAILED_BACKOFF_MS).
   * Without an environmentId nothing can be read: both count every own thread that ran.
   */
  unread: number; unreadable: number;
  /** Entries dropped as a reset in this call. */
  reset: number;
  /** Details requested in this call (on a return, every request made was committed). */
  read: number;
}

/**
 * A thread whose detail counts: one that is or was on a Claude instance. An imported thread only once it changed agent:
 * until then the list names the one session it was imported with.
 */
function isOwnClaude(t: T3Thread, claude: ReadonlySet<string>): boolean {
  const history = t.instanceHistory ?? [];
  const ranClaude = history.some((i) => claude.has(i));
  return t.id.startsWith("import:") ? history.length >= 2 && ranClaude : claude.has(t.instanceId) || ranClaude;
}

/** The entry was read at the change time the list gives now. A list without one cannot show that. */
function isCurrent(entry: ThreadMemory | undefined, t: T3Thread): boolean {
  return entry !== undefined && !entry.failed && typeof t.changedAt === "string" && entry.changedAt === t.changedAt;
}

/**
 * The last read failed in a way that repeats, less than FAILED_BACKOFF_MS ago, and the list shows the thread as it was
 * then: asking again would fail again. A list without a change time cannot show that, and a failure dated in the future
 * (a clock set back) holds nothing back.
 */
function isBackedOff(entry: ThreadMemory | undefined, t: T3Thread, now: number): boolean {
  if (!entry?.failed || entry.failedAt === undefined || typeof t.changedAt !== "string") return false;
  const age = now - entry.failedAt;
  return entry.failedChangedAt === t.changedAt && age >= 0 && age < FAILED_BACKOFF_MS;
}

/** The entry without its `gone` mark. */
function listedAgain(entry: ThreadMemory): ThreadMemory {
  const { gone: _mark, goneAt: _at, ...rest } = entry;
  return rest;
}

export async function heldThreads(api: Pick<T3Api, "environmentId" | "threadSessions">, threads: T3Thread[], o: HeldOptions): Promise<HeldThreads> {
  const own = threads.filter((t) => isOwnClaude(t, o.claudeInstances));
  /** Own threads that ran at least once, as far as the list shows: only these have a detail worth asking for. */
  const ran = own.filter((t) => t.hasProviderThread !== false);
  const environmentId = api.environmentId;
  // Without it a memory cannot be tied to this T3 Code: nothing is read, concluded or saved.
  if (!environmentId) return { threads, deleted: new Set(), unread: ran.length, unreadable: ran.length, reset: 0, read: 0 };

  const memory = await loadSessionMemory(o.dir, environmentId);
  // The listed threads, and those another run read since our listing started: the memory may be newer than our list.
  const inList = new Set(threads.map((t) => t.id));
  const listed = new Set(inList);
  for (const [id, entry] of Object.entries(memory.threads)) if (entry.readAt >= o.listedAt) listed.add(id);
  const reset = resetEntries(memory, listed);
  const entries = new Map(Object.entries(memory.threads).filter(([id]) => !reset.has(id)));
  const remembered = () => ({ environmentId, threads: Object.fromEntries(entries) });

  let changed = reset.size > 0;
  const remember = (id: string, entry: ThreadMemory): void => {
    entries.set(id, entry);
    changed = true;
  };
  const save = async (): Promise<void> => {
    if (!o.save || !changed) return;
    // The memory only saves reads: a save that is skipped or fails never stops the command, the threads are read again.
    try {
      if (await saveSessionMemory(o.dir, remembered(), reset, { listedAt: o.listedAt })) changed = false;
    } catch { /* as a skipped save */ }
  };

  // A thread this listing lacks is marked gone, with when the listing started, so the reset rule counts it once; one
  // listed again loses the mark, unless a later listing set it. An entry read since the listing started is neither:
  // this list shows nothing about it. Kept in memory only unless this run saves.
  for (const [id, entry] of [...entries]) {
    if (inList.has(id)) {
      if (entry.gone && (entry.goneAt === undefined || entry.goneAt <= o.listedAt)) remember(id, listedAgain(entry));
    } else if (!entry.gone && !listed.has(id)) remember(id, { ...entry, gone: true, goneAt: o.listedAt });
  }

  // A thread that never had a provider thread names no session: read without asking.
  for (const t of own) {
    if (t.hasProviderThread !== false) continue;
    const entry = entries.get(t.id);
    const changedAt = t.changedAt ?? null;
    if (entry !== undefined && !entry.failed && entry.changedAt === changedAt) continue;
    remember(t.id, { changedAt, readAt: o.now(), sessions: entry?.sessions ?? [] });
  }

  const stale = ran.filter((t) => !isCurrent(entries.get(t.id), t));
  const startedAt = o.now();
  /** Not requested: they stay unread, count as unreadable and use none of the limit. */
  const backedOff = new Set(stale.filter((t) => isBackedOff(entries.get(t.id), t, startedAt)));
  /** Changed since read first, then never tried, then those that failed. */
  const rank = (t: T3Thread): number => {
    const entry = entries.get(t.id);
    return entry === undefined ? 1 : entry.failed ? 2 : 0;
  };
  const batch = o.stopped?.() === true ? []
    : stale.filter((t) => !backedOff.has(t)).sort((a, b) => rank(a) - rank(b)).slice(0, o.limit ?? stale.length);

  let read = 0;
  let answered = 0;
  let unreadable = backedOff.size;
  let unreachableInARow = 0;
  // Up to `concurrency` requests open, committed here one by one in batch order: the request is the only work done in
  // the window; every memory change, clock reading, progress call and save happens at the commit, as one at a time.
  const window = inOrder(batch, o.concurrency ?? DETAIL_CONCURRENCY, (t) => api.threadSessions(t.id));
  try {
    for await (const settled of window) try {
      // A request that rejects (its contract says it never does) throws at its commit, as an awaited one did.
      if (!settled.ok) throw settled.error;
      const t = settled.item;
      const result = settled.value;
      read++;
      unreachableInARow = !result.ok && result.why === "unreachable" ? unreachableInARow + 1 : 0;
      const entry = entries.get(t.id);
      if (result.ok) {
        answered++;
        remember(t.id, { changedAt: t.changedAt ?? null, readAt: o.now(), sessions: [...new Set([...(entry?.sessions ?? []), ...result.sessionIds])] });
      } else if (result.why !== "gone") { // gone since the list: the next list settles it
        unreadable++;
        // An existing entry keeps its read time, and a first failure is dated 0 (never read), so this failure never
        // outranks a good read another process saved since, even one made while this request was on its way.
        const failed: ThreadMemory = { changedAt: null, readAt: entry?.readAt ?? 0, sessions: entry?.sessions ?? [], failed: true };
        // A failure of the detail itself is dated, with the change time it failed at: not asked again while both hold.
        if ((result.why === "shape" || result.why === "too-large") && typeof t.changedAt === "string") {
          remember(t.id, { ...failed, failedAt: o.now(), failedChangedAt: t.changedAt });
        } else if (!entry?.failed) remember(t.id, failed);
      }
      o.onProgress?.(read, batch.length);
      if (read % SAVE_EVERY === 0) await save();
      // T3 Code stopped answering: nothing more is sent, and the requests already open are committed (and counted in
      // `read`, so an unattended cycle's cap counts every request made).
      if (unreachableInARow >= UNREACHABLE_STOP || o.stopped?.() === true) window.stop();
    } catch (e) {
      // A read or the progress line threw: what was committed is saved now (save never throws), before leaving the
      // loop waits for the requests still open (their results are not used); then the error goes on.
      await save();
      throw e;
    }
  } finally {
    await save(); // nothing left to save after a throw: the catch above saved it
  }

  const unread = stale.length - answered;
  const deleted = unread === 0 ? sessionsOfGoneThreads(remembered(), listed) : new Set<string>();
  // A listed thread that was never read may still hold one in the list: that thread is not gone.
  for (const t of threads) if (t.nativeSessionId) deleted.delete(t.nativeSessionId);
  return {
    threads: threads.map((t) => {
      const sessions = entries.get(t.id)?.sessions;
      return sessions === undefined || sessions.length === 0 ? t : { ...t, sessionIds: [...sessions] };
    }),
    deleted,
    unread, unreadable, reset: reset.size, read,
  };
}

/**
 * The memory only (heldThreads with nothing read and nothing saved): the listed threads, those t3sm remembers sessions
 * for carrying `sessionIds`. Which threads are Claude's matters only for reading, so no instance is needed. A remembered
 * id only says that T3 Code holds the session: callers never pick a thread to write to, archive or swap from it.
 */
export async function rememberedThreads(
  api: Pick<T3Api, "environmentId" | "threadSessions">, threads: T3Thread[], o: { dir: string; now: () => number; listedAt: number },
): Promise<T3Thread[]> {
  return (await heldThreads(api, threads, { ...o, claudeInstances: new Set(), save: false, limit: 0 })).threads;
}
