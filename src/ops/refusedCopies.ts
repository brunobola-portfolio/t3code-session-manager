// Refused copies: the Claude transcripts t3sm wrote (conversions of another agent's session, faithful copies of a
// conversation from a folder T3 Code refuses) that T3 Code never took. A run that cut short, or an import T3 Code
// skipped, leaves such a copy on disk with no thread; `apply` re-imports it through its convert-import item.
// Pure and read-only: journal entries in (the caller reads and parses the journal), the threads T3 Code listed, and
// one `exists` check per candidate at the very end. Nothing here deletes or writes anything.

import { ACTIVE_WINDOW_MS } from "../core/activity.ts";
import { pathKey } from "../core/paths.ts";
import type { HarnessId, JournalEntry } from "../core/types.ts";
import { isUuid } from "../core/uuid.ts";
import type { T3Thread } from "../t3/decode.ts";
import { runIdTime } from "./runFolders.ts";
import { seenSession, type SeenSession } from "./seen.ts";

/** A copy is looked for while its run is at most this old (T3 Code's own import window). */
export const REFUSED_WINDOW_MS = 30 * 86_400_000;
/** A run with no readable run-end (cut short, or still running) stays young this long after it started. */
export const UNFINISHED_RUN_GRACE_MS = 6 * 3_600_000;

export interface CopyWrite {
  runId: string;
  /** The copy's file, as journaled. Never leaves this module's callers: records drop it. */
  path: string;
  /** The copy's session id: its file name without `.jsonl`, lower case. */
  copyId: string;
  /** The session the copy was made from. */
  harness: HarnessId;
  nativeId: string;
  /** A rehome copy: the original's folder (which T3 Code refuses). */
  rehomeCwd: string | null;
  /** When the run ended (its run-end), or its start plus UNFINISHED_RUN_GRACE_MS less ACTIVE_WINDOW_MS. */
  datedAt: number;
  /** The copies that run wrote. */
  runCopies: number;
}

export interface CopyFacts {
  writes: CopyWrite[];
  /** Session ids of the threads the journal says were imported (`import:<instance>:<id>`), lower case. */
  importedCopies: ReadonlySet<string>;
  /** Runs a rollback undid. */
  rolledBack: ReadonlySet<string>;
}

const HARNESSES: ReadonlySet<string> = new Set<HarnessId>(["claude", "codex", "pi", "opencode", "antigravity"]);
const str = (v: unknown): v is string => typeof v === "string";
const objectOf = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null);

/** The session id after `import:<instance>:`, lower case; null for any other thread id. */
function importedId(threadId: string): string | null {
  if (!threadId.startsWith("import:")) return null;
  const colon = threadId.indexOf(":", 7);
  if (colon < 0 || colon === threadId.length - 1) return null;
  return threadId.slice(colon + 1).toLowerCase();
}

/** The copy's session id from its file name (`<uuid>.jsonl`), lower case; null for any other name. */
function copyIdOf(path: string): string | null {
  const name = path.split(/[\\/]/).at(-1) ?? "";
  const m = /^(.+)\.jsonl$/i.exec(name);
  return m && isUuid(m[1]!) ? m[1]!.toLowerCase() : null;
}

interface Candidate { runId: string; path: string; key: string; copyId: string; harness: HarnessId; nativeId: string; rehomeCwd: string | null; live: boolean }

/**
 * What the journal says about the copies t3sm wrote, in one pass over `entries`: run commands, run ends, rollbacks,
 * follow refreshes, imported thread ids and the copy writes still standing (a `file-write-aborted` cancels the latest
 * earlier write of the same run and path). Then, over those maps: a copy is a `file-written` with a `source`, no
 * `cloudOf` (a cloud pull) and no `revisionOf` (a merge or follow revision), named `<uuid>.jsonl`, of a run whose id
 * parses, that no rollback undid, that is not a `recover` run, and that no follow refresh of the same run rewrote. One
 * path written by several runs counts once, by its latest write.
 */
export function copyFacts(entries: readonly JournalEntry[], platform: NodeJS.Platform): CopyFacts {
  const commands = new Map<string, string>();
  const ends = new Map<string, string>();
  const rolledBack = new Set<string>();
  const refreshed = new Set<string>();
  const importedCopies = new Set<string>();
  const stacks = new Map<string, Candidate[]>();
  const order: Candidate[] = [];
  const slot = (runId: string, path: string): string => `${runId}\0${pathKey(path, platform)}`;
  for (const e of entries) {
    const o = e as unknown as Record<string, unknown>;
    switch (e.t) {
      case "run-start":
        if (str(o["command"])) commands.set(e.runId, o["command"]);
        break;
      case "run-end":
        if (str(o["at"])) ends.set(e.runId, o["at"]);
        break;
      case "rolled-back":
        if (str(o["targetRunId"])) rolledBack.add(o["targetRunId"]);
        break;
      case "followed":
        if (o["mode"] === "refresh" && str(o["copy"]) && o["copy"] !== "") refreshed.add(slot(e.runId, o["copy"]));
        break;
      case "imported": {
        const id = str(o["threadId"]) ? importedId(o["threadId"]) : null;
        if (id !== null) importedCopies.add(id);
        break;
      }
      case "file-written": {
        if (!str(o["path"]) || o["path"] === "") break;
        const key = slot(e.runId, o["path"]);
        const source = objectOf(o["source"]);
        const copyId = copyIdOf(o["path"]);
        const ok = source !== null && str(source["harness"]) && HARNESSES.has(source["harness"]) && str(source["nativeId"])
          && o["cloudOf"] === undefined && o["revisionOf"] === undefined && copyId !== null;
        const cwd = objectOf(o["rehomeOf"])?.["cwd"];
        const c: Candidate = {
          runId: e.runId, path: o["path"], key, copyId: copyId ?? "",
          harness: (source?.["harness"] ?? "claude") as HarnessId, nativeId: str(source?.["nativeId"]) ? source["nativeId"] : "",
          rehomeCwd: str(cwd) ? cwd : null, live: ok,
        };
        // Every write takes its place on the stack (an abort cancels the latest write, a copy or not); only copies count.
        let st = stacks.get(key);
        if (!st) stacks.set(key, (st = []));
        st.push(c);
        order.push(c);
        break;
      }
      case "file-write-aborted": {
        if (!str(o["path"])) break;
        const st = stacks.get(slot(e.runId, o["path"]));
        const top = st?.pop();
        if (top) top.live = false;
        break;
      }
      default:
        break;
    }
  }

  // After the loop: filters and counts over what the loop gathered.
  const latest = new Map<string, Candidate>();
  for (const c of order) {
    if (!c.live || rolledBack.has(c.runId) || refreshed.has(c.key) || runIdTime(c.runId) === null) continue;
    if (/^recover(\s|$)/.test(commands.get(c.runId) ?? "")) continue;
    latest.set(pathKey(c.path, platform), c);
  }
  const perRun = new Map<string, number>();
  for (const c of latest.values()) perRun.set(c.runId, (perRun.get(c.runId) ?? 0) + 1);
  const writes: CopyWrite[] = [];
  for (const c of latest.values()) {
    const ended = Date.parse(ends.get(c.runId) ?? "");
    const datedAt = Number.isFinite(ended) ? ended : runIdTime(c.runId)! + UNFINISHED_RUN_GRACE_MS - ACTIVE_WINDOW_MS;
    writes.push({ runId: c.runId, path: c.path, copyId: c.copyId, harness: c.harness, nativeId: c.nativeId, rehomeCwd: c.rehomeCwd, datedAt, runCopies: perRun.get(c.runId)! });
  }
  return { writes, importedCopies, rolledBack };
}

/** What T3 Code shows now: its listed threads (archived too), the session ids proven deleted, the threads not read. */
/** `unreadable`: of the unread, those whose details T3 Code did not give (absent: none known). */
export interface Evidence { threads: readonly T3Thread[]; deleted: ReadonlySet<string>; unread: number; unreadable?: number }

export interface RefusedCopy extends CopyWrite {
  /** The last segment of the session's folder (never a full path); null when unknown. */
  folder: string | null;
}
export interface Refused { copies: RefusedCopy[]; unread: number; unreadable?: number }

/**
 * The copies T3 Code did not take: old enough not to be in use (`now - datedAt >= ACTIVE_WINDOW_MS`), of a run not in
 * the future and at most REFUSED_WINDOW_MS old, held by no listed thread (`import:<any>:<copyId>`, its native session id
 * or a remembered session id), not proven deleted, never journaled as imported, and still on disk (`exists`, checked
 * last and once per candidate). Newest first. `unread` passes through: threads not read may hold a candidate.
 */
export async function findRefusedCopies(
  facts: CopyFacts,
  ev: Evidence,
  o: { now: number; exists: (path: string) => Promise<boolean>; cwdOf?: (harness: string, nativeId: string) => string | null },
): Promise<Refused> {
  const held = new Set<string>();
  for (const t of ev.threads) {
    const id = importedId(t.id);
    if (id !== null) held.add(id);
    if (str(t.nativeSessionId)) held.add(t.nativeSessionId.toLowerCase());
    if (Array.isArray(t.sessionIds)) for (const s of t.sessionIds) if (str(s)) held.add(s.toLowerCase());
  }
  // Session ids reach us as T3 Code spells them; copy ids are lower case.
  const deleted = new Set([...ev.deleted].map((s) => s.toLowerCase()));
  const candidates = facts.writes.filter((w) => {
    const started = runIdTime(w.runId);
    if (started === null || started > o.now || o.now - started > REFUSED_WINDOW_MS) return false;
    if (o.now - w.datedAt < ACTIVE_WINDOW_MS) return false;
    return !held.has(w.copyId) && !deleted.has(w.copyId) && !facts.importedCopies.has(w.copyId);
  });
  const copies: RefusedCopy[] = [];
  for (const w of candidates) {
    if (!(await o.exists(w.path))) continue;
    const cwd = o.cwdOf?.(w.harness, w.nativeId) ?? w.rehomeCwd;
    copies.push({ ...w, folder: seenSession({ harness: w.harness, nativeId: w.nativeId, cwd }).folder });
  }
  copies.sort((a, b) => b.datedAt - a.datedAt || (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0) || (a.copyId < b.copyId ? -1 : a.copyId > b.copyId ? 1 : 0));
  return { copies, unread: ev.unread, ...(ev.unreadable ? { unreadable: ev.unreadable } : {}) };
}

/** A refused copy as plan.json and sync-status.json keep it: no path. */
export interface RefusedSeen extends SeenSession { copyId: string; runId: string }
export interface RefusedRecord { copies: RefusedSeen[]; unread: number }

export function refusedRecord(r: Refused): RefusedRecord {
  return { copies: r.copies.map((c) => ({ harness: c.harness, nativeId: c.nativeId, folder: c.folder, copyId: c.copyId, runId: c.runId })), unread: r.unread };
}

/** A folder name or a session id holds no path separator: a record never carries a path. */
const noSeparator = (s: string): boolean => !/[\\/]/.test(s);

/**
 * A record as a file may hold it (another version's, or edited by hand). Each entry is rebuilt from its known fields
 * only; one that cannot be read (an unknown agent, a folder or session id with a path separator) is dropped. Undefined
 * when the shape is wrong or `unread` is not a count.
 */
export function refusedRecordOf(v: unknown): RefusedRecord | undefined {
  const o = objectOf(v);
  if (o === null || !Array.isArray(o["copies"])) return undefined;
  const unread = o["unread"];
  if (typeof unread !== "number" || !Number.isInteger(unread) || unread < 0) return undefined;
  const copies: RefusedSeen[] = [];
  for (const raw of o["copies"] as unknown[]) {
    const c = objectOf(raw);
    if (c === null) continue;
    const { harness, nativeId, folder, copyId, runId } = c;
    if (!str(harness) || !HARNESSES.has(harness) || !str(nativeId) || nativeId === "" || !noSeparator(nativeId)) continue;
    if (folder !== null && (!str(folder) || !noSeparator(folder))) continue;
    if (!str(copyId) || !isUuid(copyId) || !str(runId) || runIdTime(runId) === null) continue;
    copies.push({ harness, nativeId, folder, copyId, runId });
  }
  return { copies, unread };
}

/** A recorded list as it stands now: a copy whose run was rolled back, that was imported, or whose run aged out goes. */
export function stillRefused(r: RefusedRecord, facts: CopyFacts, now: number): RefusedRecord {
  const copies = r.copies.filter((c) => {
    const t = runIdTime(c.runId);
    return t !== null && now - t <= REFUSED_WINDOW_MS && !facts.rolledBack.has(c.runId) && !facts.importedCopies.has(c.copyId.toLowerCase());
  });
  return { copies, unread: r.unread };
}
