// What a sync cycle or a plan saw, as `t3sm status` reads it (spec 2026-12-04): how many imports wait, which sessions
// stay out, by harness, id and folder name, and how many T3 Code threads were not read. Pure; never a full path.

import type { RefusedRecord } from "./refusedCopies.ts";

export interface SeenSession { harness: string; nativeId: string; folder: string | null }

export interface PlanView {
  /** Items that would import. */
  pending: number;
  /** Skipped `removed-in-t3`: imported before, gone from T3 Code and refused again. */
  removed: SeenSession[];
  /** Skipped `deleted-in-t3`: every T3 Code thread that named it is gone. */
  deleted: SeenSession[];
  orphaned: SeenSession[];
  nativeUnknown: SeenSession[];
  /** Sessions a journaled failure can still be about: those that would import, and those whose compare failed. */
  failing: SeenSession[];
  /** T3 Code threads without a current read, `unreadable` of them because the read failed; absent before 0.8.0. */
  unread?: number;
  unreadable?: number;
  /** The copies t3sm wrote that T3 Code did not take (src/ops/refusedCopies.ts); absent before 0.8.0. */
  refused?: RefusedRecord;
}

export interface CycleLook extends PlanView {
  at: string;
  /** Imports the cycle held back, or just saw fail: `t3sm apply` retries them. */
  heldFailed: SeenSession[];
}

export function seenKey(s: { harness: string; nativeId: string }): string {
  return `${s.harness}:${s.nativeId}`;
}

export function seenSession(s: { harness: string; nativeId: string; cwd?: unknown }): SeenSession {
  const folder = typeof s.cwd === "string" ? s.cwd.split(/[\\/]/).filter((x) => x !== "").at(-1) ?? null : null;
  return { harness: s.harness, nativeId: s.nativeId, folder };
}

const objectOf = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null);

/** The two thread counts as a plan.json or a recorded look may hold them: one that is not a count is left out. */
export function t3CountsOf(v: unknown): Pick<PlanView, "unread" | "unreadable"> {
  const o = objectOf(v);
  const out: Pick<PlanView, "unread" | "unreadable"> = {};
  for (const k of ["unread", "unreadable"] as const) {
    const n = o?.[k];
    if (typeof n === "number" && Number.isInteger(n) && n >= 0) out[k] = n;
  }
  return out;
}

/** Plan items as plan.json may hold them (another version's, or edited by hand): what cannot be read is left out. */
export function viewOfItems(items: readonly unknown[]): PlanView {
  const view: PlanView = { pending: 0, removed: [], deleted: [], orphaned: [], nativeUnknown: [], failing: [] };
  for (const item of items) {
    const action = objectOf(objectOf(item)?.["action"]);
    if (action === null || typeof action["kind"] !== "string") continue;
    const waits = action["kind"] !== "skip";
    if (waits) view.pending++;
    const s = objectOf(objectOf(item)?.["session"]);
    if (s === null || typeof s["harness"] !== "string" || typeof s["nativeId"] !== "string") continue;
    const seen = seenSession({ harness: s["harness"], nativeId: s["nativeId"], cwd: s["cwd"] });
    if (waits || action["reason"] === "compare-failed") view.failing.push(seen);
    else if (action["reason"] === "removed-in-t3") view.removed.push(seen);
    else if (action["reason"] === "deleted-in-t3") view.deleted.push(seen);
    else if (action["reason"] === "orphaned-in-t3") view.orphaned.push(seen);
    else if (action["reason"] === "t3-native-unknown") view.nativeUnknown.push(seen);
  }
  return view;
}
