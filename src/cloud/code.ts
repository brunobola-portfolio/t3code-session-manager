// The code of a cloud session pulled again (spec 2026-11-28 §4.5). After the fetch, the session's branch is brought
// up to date with the cloud only when that is lossless and the checkout is t3sm's own:
//
//   - the folder is one t3sm created (a worktree it added, or the main checkout of a repository it cloned);
//   - it still has the session's branch checked out (the user may have switched it);
//   - nothing in it is uncommitted or untracked (`git status --porcelain`, untracked files included);
//   - the branch has no commit the cloud lacks (a fast-forward).
//
// Then `git merge --ff-only --no-overwrite-ignore origin/<b>`: git refuses anything that is not a fast-forward, and
// an ignored file (a .env) at a path the cloud's commits add is never overwritten. The move is journaled before git
// runs (`cloud-code-forwarded`, with the commit it started from). Anything else changes nothing and only the counts are
// shown. A checkout the user made is never changed.

import type { Git, GitResult } from "./checkout.ts";

export type CodeState =
  | { kind: "up-to-date" }
  | { kind: "forwarded"; commits: number }
  /** t3sm's checkout, but with uncommitted or untracked files, or on another branch: left as it is. */
  | { kind: "kept"; commits: number; why: "uncommitted" | "other-branch" | "refused" }
  /** The user's own checkout: never changed. */
  | { kind: "yours"; commits: number }
  | { kind: "diverged"; here: number; cloud: number };

const ok = (r: GitResult): boolean => r.code === 0 && !r.timedOut;

/**
 * Where the session's code stands against the cloud after the fetch, bringing it forward when that is safe (above).
 * `own`: the folder is one t3sm created. `journal(from, to)` is awaited before git moves anything; when it throws,
 * nothing moves. Null: git could not tell (the counts failed).
 */
export async function bringCodeForward(o: {
  git: Git; cwd: string; branch: string; own: boolean;
  journal: (from: string, to: string) => Promise<void>;
}): Promise<CodeState | null> {
  const C = ["-C", o.cwd];
  const local = `refs/heads/${o.branch}`, remote = `refs/remotes/origin/${o.branch}`;
  const counts = await o.git([...C, "rev-list", "--left-right", "--count", `${local}...${remote}`]);
  if (!ok(counts)) return null;
  const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(counts.stdout);
  if (!m) return null;
  const here = Number(m[1]), cloud = Number(m[2]);
  if (cloud === 0) return { kind: "up-to-date" };
  if (here > 0) return { kind: "diverged", here, cloud };
  if (!o.own) return { kind: "yours", commits: cloud };
  const head = await o.git([...C, "symbolic-ref", "--quiet", "HEAD"]);
  if (!ok(head) || head.stdout.trim() !== local) return { kind: "kept", commits: cloud, why: "other-branch" };
  const status = await o.git([...C, "status", "--porcelain", "--untracked-files=all"]);
  if (!ok(status)) return { kind: "kept", commits: cloud, why: "refused" };
  if (status.stdout.trim() !== "") return { kind: "kept", commits: cloud, why: "uncommitted" };
  const from = await o.git([...C, "rev-parse", "--verify", local]);
  const to = await o.git([...C, "rev-parse", "--verify", remote]);
  if (!ok(from) || !ok(to)) return { kind: "kept", commits: cloud, why: "refused" };
  await o.journal(from.stdout.trim(), to.stdout.trim());
  const merge = await o.git([...C, "merge", "--ff-only", "--no-overwrite-ignore", remote]);
  if (!ok(merge)) return { kind: "kept", commits: cloud, why: "refused" };
  return { kind: "forwarded", commits: cloud };
}
