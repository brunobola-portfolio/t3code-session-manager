// What a sync cycle or a plan saw, as `t3sm status` reads it (spec 2026-12-04): how many imports wait and which
// sessions stay out, by harness, id and folder name. Pure; never a full path.

export interface SeenSession { harness: string; nativeId: string; folder: string | null }

export interface PlanView {
  /** Items that would import. */
  pending: number;
  /** Skipped `removed-in-t3`: imported before, gone from T3 Code and refused again. */
  removed: SeenSession[];
  orphaned: SeenSession[];
  nativeUnknown: SeenSession[];
  /** Sessions a journaled failure can still be about: those that would import, and those whose compare failed. */
  failing: SeenSession[];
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

/** Plan items as plan.json may hold them (another version's, or edited by hand): what cannot be read is left out. */
export function viewOfItems(items: readonly unknown[]): PlanView {
  const view: PlanView = { pending: 0, removed: [], orphaned: [], nativeUnknown: [], failing: [] };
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
    else if (action["reason"] === "orphaned-in-t3") view.orphaned.push(seen);
    else if (action["reason"] === "t3-native-unknown") view.nativeUnknown.push(seen);
  }
  return view;
}
