// `t3sm cloud pull` without the screens (spec 2026-11-26 §4.2-4.4). Three parts:
//
//   previewPull  - read-only: where each session's code and transcript would go (no git, no writes).
//   writePulls   - under the lock, after the recovery: per session, the transcript (network: `claude`), the checkout
//                  (network: git), then the local transcript, journaled before it is published and never over a file
//                  t3sm did not write (invariants 1, 4, 5, 6). Its run is the one the import then continues.
//   (the import) - the caller runs applyPlan with the same runId over the plan items of the written sessions.
//
// A session that went on in the cloud after an untouched pull gets a revision file (a new id) and its old thread is
// archived once the new one is in T3 Code (`revisionOf` below). A session that went on both here and in the cloud is
// joined into one revision (join.ts: the local turns, a note, the cloud's turns); when a join would drop a local
// message it is written apart instead (its own thread, the local one kept). "Nothing new" is decided by the cloud's
// newest turn already being in the local file, never by the entry count (a compaction lowers it).

import { mkdir, open, rm, utimes } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { AccountConfig, JournalEntry } from "../core/types.ts";
import type { Journal } from "../core/journal.ts";
import { encodeClaudeProjectDir, normalizeCwd } from "../core/paths.ts";
import { MoveRefused, publishNoClobber, sha256File, statSafe, writeTempPath, type LinkFs } from "../core/fsutil.ts";
import { isActive } from "../core/activity.ts";
import { writtenMtime } from "../apply/materialize.ts";
import { link, unlink } from "node:fs/promises";
import type { CloudConn } from "./client.ts";
import { getCloudTranscript } from "./client.ts";
import type { CloudSession } from "./decode.ts";
import { CheckoutFailed, CheckoutRefused, findCheckout, planCheckout, prepareCheckout, type CheckoutPlan, type Git } from "./checkout.ts";
import { cloudLocalId, cloudRevisionId, isCompacted, messageCount, toLocalTranscript } from "./transcript.ts";
import { cloudLeaf, joinCloud, uuidsOf, type ApartWhy } from "./join.ts";
import { bringCodeForward, type CodeState } from "./code.ts";
import { sameCwd } from "../core/paths.ts";
import { readFile } from "node:fs/promises";
import { grewInCloud, localState, type CloudLocalState, type CloudWrite } from "./state.ts";

export interface PullTarget { account: AccountConfig; session: CloudSession }

export interface PreviewItem {
  target: PullTarget;
  state: CloudLocalState;
  write: CloudWrite | null;
  /** Where the code goes, or why it cannot (a refused name, a folder in the way). */
  checkout: { ok: true; plan: CheckoutPlan } | { ok: false; reason: CheckoutRefused["reason"]; message: string };
  /** What the pull does with it: join = both sides went on (or the standing copy is a joined revision). */
  todo: "pull" | "update" | "join" | "nothing" | "refused";
  /** The thread of the standing copy is archived in T3 Code (the user put it there). */
  archived: boolean;
}

/** Read-only: what pulling each target would do. `roots`: the main checkouts to look for its repository in. */
export async function previewPull(targets: PullTarget[], o: {
  base: string; roots: readonly string[]; writes: Map<string, CloudWrite>; platform: NodeJS.Platform;
  /** Whether the thread of a local session id is archived in T3 Code (from its thread list). */
  archivedOf?: (localId: string) => boolean;
}): Promise<PreviewItem[]> {
  const out: PreviewItem[] = [];
  for (const t of targets) {
    const { state, write } = await localState(t.session, o.writes.get(t.session.id));
    let checkout: PreviewItem["checkout"];
    try {
      const existing = t.session.repo ? await findCheckout(t.session.repo, o.roots) : null;
      checkout = { ok: true, plan: await planCheckout(t.session, o.base, existing, o.platform) };
    } catch (e) {
      if (!(e instanceof CheckoutRefused)) throw e;
      checkout = { ok: false, reason: e.reason, message: e.message };
    }
    const todo: PreviewItem["todo"] = !checkout.ok ? "refused"
      : state === "remote" ? "pull"
      : state === "newer" ? (write?.cloudOf.joined === true ? "join" : "update")
      : state === "continued" ? (grewInCloud(t.session, write) ? "join" : "nothing") : "nothing";
    const archived = write !== null && (o.archivedOf?.(path.basename(write.path, ".jsonl")) ?? false);
    out.push({ target: t, state, write, checkout, todo, archived });
  }
  return out;
}

export type PullOutcome =
  | {
    kind: "written"; localId: string; cwd: string; file: string; revisionOf: string | null; messages: number; compacted: boolean; branchGone: boolean;
    checkout: { cloned: string | null; worktree: string | null };
    /** pulled: a first pull; updated: the cloud copy again; joined: both sides in one; apart: the cloud copy as a thread of its own. */
    mode: "pulled" | "updated" | "joined" | "apart";
    apartWhy?: ApartWhy;
    /** joined: the turns made here since the fork, and the cloud's new ones. */
    localTurns?: number; cloudTurns?: number;
    /** The branch the session's code is on (null: none, or gone from the remote). */
    branch: string | null;
    /** A session pulled again: where its code stands against the cloud (null: no branch, or git could not tell). */
    code: CodeState | null;
  }
  | { kind: "deferred"; why: "active" }
  | { kind: "failed"; why: "transcript" | "checkout" | "target-exists" | "write" | "empty"; detail: string }
  | { kind: "skipped"; why: "nothing" | "refused" };

export interface WriteDeps {
  journal: Journal;
  runId: string;
  now: () => number;
  platform: NodeJS.Platform;
  /** An open `claude` child for the account (opened once per account by the caller). */
  conn(account: AccountConfig): Promise<CloudConn>;
  git: Git;
  /** Folders t3sm created for cloud sessions (clones and worktrees, from the journal): the only ones it may bring forward. */
  ownCheckouts?: readonly string[];
  fs?: LinkFs;
  /** One line per step, for the progress on screen. */
  onStep?: (item: PreviewItem, step: "transcript" | "checkout" | "write") => void;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The file of a session in its account: `<home>/projects/<encoded cwd>/<id>.jsonl`. */
export function cloudTarget(accountHome: string, cwd: string, localId: string, platform: NodeJS.Platform): string {
  const P = platform === "win32" ? path.win32 : path.posix;
  return P.join(accountHome, "projects", encodeClaudeProjectDir(normalizeCwd(cwd, platform)), `${localId}.jsonl`);
}

/** The standing local copy, read once (one snapshot), or why it cannot be used now. */
async function readStanding(file: string, now: number): Promise<{ buf: Buffer; sha: string; mtimeMs: number } | "active" | null> {
  const st = await statSafe(file);
  if (st === null) return null;
  if (isActive(st.mtimeMs, now)) return "active"; // in use here (invariant 5)
  const buf = await readFile(file).catch(() => null);
  if (buf === null) return null;
  return { buf, sha: createHash("sha256").update(buf).digest("hex"), mtimeMs: st.mtimeMs };
}

async function writeOne(item: PreviewItem, d: WriteDeps): Promise<PullOutcome> {
  if (item.todo === "nothing" || item.todo === "refused") return { kind: "skipped", why: item.todo };
  if (!item.checkout.ok) return { kind: "skipped", why: "refused" };
  const { account, session: s } = item.target;
  const lastMs = s.lastEventAt === null ? NaN : Date.parse(s.lastEventAt);
  const mtimeMs = writtenMtime(lastMs, d.now());
  // Active in the cloud within the last 10 minutes: it waits (invariant 5), before any network work.
  if (isActive(mtimeMs, d.now())) return { kind: "deferred", why: "active" };
  // The standing copy (update, join): read before the network, so a session in use here waits too.
  const standing = item.write !== null && item.todo !== "pull" ? await readStanding(item.write.path, d.now()) : null;
  if (standing === "active") return { kind: "deferred", why: "active" };
  if (item.todo === "join" && standing === null) return { kind: "failed", why: "write", detail: `${item.write?.path ?? "the local copy"} could not be read` };

  d.onStep?.(item, "transcript");
  let entries;
  try {
    entries = await getCloudTranscript(await d.conn(account), s.id);
  } catch (e) {
    return { kind: "failed", why: "transcript", detail: errText(e) };
  }
  if (entries.length === 0) return { kind: "failed", why: "empty", detail: "the cloud returned no transcript entries" };
  const leaf = cloudLeaf(entries);
  // Nothing new (a rename, an archive, a re-run): the cloud's newest turn is already in the local copy. Without a leaf,
  // by the entry count (0.6.0's test).
  if (standing !== null && item.write !== null) {
    const nothing = leaf !== null ? uuidsOf(standing.buf).has(leaf) : entries.length <= item.write.cloudOf.entries;
    if (nothing) return { kind: "skipped", why: "nothing" };
  }

  d.onStep?.(item, "checkout");
  let co;
  try {
    co = await prepareCheckout(item.checkout.plan, d.git, d.platform);
  } catch (e) {
    return { kind: "failed", why: "checkout", detail: e instanceof CheckoutFailed ? e.message : errText(e) };
  }
  if (co.cloned !== null || co.worktreeAdded !== null) {
    const main = item.checkout.plan.kind === "repo" ? item.checkout.plan.main : null;
    await d.journal.append({ t: "cloud-checkout", runId: d.runId, sessionId: s.id, cloned: co.cloned, worktree: co.worktreeAdded, main });
  }

  const revisionOf = item.todo !== "pull" && item.write ? path.basename(item.write.path, ".jsonl") : null;
  const cwd = d.platform === "win32" ? path.win32.normalize(co.cwd) : co.cwd;
  const branch = item.checkout.plan.kind === "repo" && !co.branchGone ? item.checkout.plan.branch : null;
  // Pulled again: the code follows the cloud when that is lossless (code.ts).
  let code: CodeState | null = null;
  if (revisionOf !== null && branch !== null) {
    const b = branch;
    code = await bringCodeForward({
      git: d.git, cwd, branch: b, own: (d.ownCheckouts ?? []).some((p) => sameCwd(p, cwd, d.platform)),
      journal: (from, to) => d.journal.append({ t: "cloud-code-forwarded", runId: d.runId, sessionId: s.id, cwd, branch: b, from, to }),
    }).catch(() => null);
  }

  d.onStep?.(item, "write");
  const localId = revisionOf === null ? cloudLocalId(s.id) : cloudRevisionId(s.id, leaf, entries.length);
  const provenance = { fromCloudSession: s.id, fromAccount: account.id, lastEventAt: s.lastEventAt, entries: entries.length };
  let mode: "pulled" | "updated" | "joined" | "apart" = revisionOf === null ? "pulled" : "updated";
  let text: string | null = null;
  let apartWhy: ApartWhy | undefined;
  let turns: { localTurns: number; cloudTurns: number } | null = null;
  if (item.todo === "join" && standing !== null && typeof standing === "object") {
    const j = await joinCloud(standing.buf, entries, { sessionId: localId, fromSessionId: revisionOf!, cwd, gitBranch: branch, title: s.title, provenance, codeForwarded: code?.kind === "forwarded" || code?.kind === "up-to-date" });
    if (j.kind === "nothing") return { kind: "skipped", why: "nothing" };
    if (j.kind === "join") { mode = "joined"; text = j.text; turns = { localTurns: j.localTurns, cloudTurns: j.cloudTurns }; }
    else { mode = "apart"; apartWhy = j.why; }
  }
  text ??= toLocalTranscript(entries, { sessionId: localId, cwd, gitBranch: branch, provenance });
  const cloudOf = { account: account.id, sessionId: s.id, lastEventAt: s.lastEventAt, entries: entries.length, ...(mode === "joined" ? { joined: true } : {}) };
  const sha = createHash("sha256").update(text, "utf8").digest("hex");
  const file = cloudTarget(account.home, cwd, localId, d.platform);
  const written: PullOutcome = {
    kind: "written", localId, cwd, file, revisionOf, messages: messageCount(entries), compacted: isCompacted(entries), branchGone: co.branchGone,
    checkout: { cloned: co.cloned, worktree: co.worktreeAdded }, mode, branch, code, ...(apartWhy ? { apartWhy } : {}), ...(turns ?? {}),
  };

  const there = await statSafe(file);
  if (there !== null) {
    // The same bytes already there (an earlier pull of this exact state, a re-run): nothing to write.
    if ((await sha256File(file).catch(() => null)) === sha) return written;
    return { kind: "failed", why: "target-exists", detail: `${file} already exists` };
  }
  // A join is built from the local copy as it was read: written to since (typed into here meanwhile), it waits.
  if (mode === "joined" && standing !== null && typeof standing === "object") {
    const st = await statSafe(item.write!.path);
    if (st === null || st.mtimeMs !== standing.mtimeMs || isActive(st.mtimeMs, d.now()) || (await sha256File(item.write!.path).catch(() => null)) !== standing.sha) return { kind: "deferred", why: "active" };
  }
  const dir = path.dirname(file);
  let tmp: string | null = null;
  try {
    await mkdir(dir, { recursive: true });
    tmp = writeTempPath(dir, localId);
    const fh = await open(tmp, "wx");
    try { await fh.writeFile(text, "utf8"); await fh.sync(); } finally { await fh.close(); }
    await utimes(tmp, mtimeMs / 1000, mtimeMs / 1000);
    const entry: JournalEntry = { t: "file-written", runId: d.runId, path: file, sha256: sha, mtimeMs, cloudOf };
    await d.journal.append(entry);
    try {
      await publishNoClobber(tmp, file, d.fs ?? { link, unlink });
      tmp = null;
    } catch (e) {
      await d.journal.append({ t: "file-write-aborted", runId: d.runId, path: file });
      if (e instanceof MoveRefused && e.code === "EEXIST") return { kind: "failed", why: "target-exists", detail: e.message };
      throw e;
    }
  } catch (e) {
    return { kind: "failed", why: "write", detail: errText(e) };
  } finally {
    if (tmp !== null) await rm(tmp, { force: true }).catch(() => {});
  }
  return written;
}

/** Writes every item that needs it, in order. Never throws for one session; a journal failure stops the run. */
export async function writePulls(items: PreviewItem[], d: WriteDeps): Promise<{ item: PreviewItem; outcome: PullOutcome }[]> {
  const out: { item: PreviewItem; outcome: PullOutcome }[] = [];
  for (const item of items) out.push({ item, outcome: await writeOne(item, d) });
  return out;
}
