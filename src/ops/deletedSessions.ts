// The conversations proven deleted in T3 Code, as rows for `t3sm recover --deleted` (spec 2026-12-06, part 5). Read
// only: the rows are the plan's items skipped `deleted-in-t3` (every thread remembered naming the session is gone and
// every listed own Claude thread was read, src/ops/threadSessions.ts), so the list is exactly what `t3sm recover <id>`
// accepts. While a thread is unread the planner proves nothing deleted: the list is then empty and `incomplete`, which
// means "cannot tell yet", never "nothing was deleted". The only reads are the transcripts' titles.
import { isFileHandleLimit, inOrder } from "../core/ordered.ts";
import { maskEmailsIn } from "../core/mask.ts";
import type { Plan, PlanItem } from "../core/types.ts";
import { proposeTitle } from "../organize/titles.ts";
import { truncateTitle } from "../plan/names.ts";

export interface DeletedSession {
  id: string;
  account: string | null;
  cwd: string | null;
  /** The session's last activity as discovered (`updatedAt`). */
  lastActivity: string;
  /** From the transcript, emails masked, at most TITLE_MAX graphemes; null when none could be read. */
  title: string | null;
}

export interface DeletedList {
  /** Newest first. */
  sessions: DeletedSession[];
  /** T3 Code threads without a current read, `unreadable` of them because the read failed. */
  unread: number;
  unreadable: number;
  /** Some thread is unread, or the plan did not read T3 Code's threads: nothing can be proven deleted yet. */
  incomplete: boolean;
}

export const TITLE_MAX = 80;
/**
 * The title is read this long, masked, then cut to TITLE_MAX: cutting first could split an address across the cut and
 * leave part of it unmasked. Any bound well above TITLE_MAX keeps the same head and tail.
 */
const TITLE_READ_MAX = 1000;
const TITLE_CONCURRENCY = 8;

const defaultTitle = (file: string): Promise<string | null> => proposeTitle(file, { maxLength: TITLE_READ_MAX });

/** Newest first by Date.parse; an unparseable date after every parseable one; ties by id (code units, no locale). */
function newestFirst(a: DeletedSession, b: DeletedSession): number {
  const ta = Date.parse(a.lastActivity);
  const tb = Date.parse(b.lastActivity);
  const na = Number.isNaN(ta);
  const nb = Number.isNaN(tb);
  if (na !== nb) return na ? 1 : -1;
  if (!na && ta !== tb) return tb - ta;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * One row per `nativeId` skipped `deleted-in-t3` (the first item seen wins), newest first, each with its transcript's
 * title. A title read that throws or gives "" leaves that row's title null; the row stays.
 */
export async function listDeleted(
  plan: Pick<Plan, "items" | "t3Sessions">,
  o: { title?: (file: string) => Promise<string | null> } = {},
): Promise<DeletedList> {
  const seen = new Set<string>();
  const picked: PlanItem[] = [];
  for (const item of plan.items) {
    if (item.action.kind !== "skip" || item.action.reason !== "deleted-in-t3") continue;
    if (seen.has(item.session.nativeId)) continue;
    seen.add(item.session.nativeId);
    picked.push(item);
  }
  const read = o.title ?? defaultTitle;
  const sessions: DeletedSession[] = [];
  for await (const r of inOrder(picked, TITLE_CONCURRENCY, (item) => read(item.session.file.path), { retryAlone: isFileHandleLimit })) {
    const s = r.item.session;
    const raw = r.ok ? r.value : null;
    const title = typeof raw === "string" && raw !== "" ? truncateTitle(maskEmailsIn(raw), TITLE_MAX) : null;
    sessions.push({ id: s.nativeId, account: s.accountId, cwd: s.cwd, lastActivity: s.updatedAt, title });
  }
  sessions.sort(newestFirst);
  const unread = plan.t3Sessions?.unread ?? 0;
  const unreadable = plan.t3Sessions?.unreadable ?? 0;
  return { sessions, unread, unreadable, incomplete: plan.t3Sessions === undefined || unread > 0 };
}
