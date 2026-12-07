// One retry of a background cycle that failed for a transient reason (spec part 2): T3 Code was restarting, so its
// sign-in did not answer. Only the unattended runs (the watcher, and `sync --quiet` as the scheduler runs it) use it;
// a manual `t3sm sync` shows its error at once. The rerun is a whole new cycle (runSyncCycle: lock, recovery, then T3
// Code), never a continuation, and there is never a third try: a second failure is the cycle's result.
// A cycle and its retry are ONE cycle for sync-status.json: an attempt is recorded (failures, the repeated-failures
// notification) only once the wrapper knows it is the cycle's result. The rerun's outcome is recorded; the first one is
// recorded instead when there is no rerun (not transient, a stop request, the rerun threw), when the rerun looked at
// nothing (T3 Code closed, the lock busy) or when a stop request ended it (aborted), so every cycle is recorded once.
//   transient   a sign-in failure whose reason is not permanent (src/t3/errors.ts PERMANENT_REASONS: the t3 CLI is
//               missing, T3 Code has no ticket route, an input was refused), or T3 Code lost mid sign-in before any run
//               started. T3 Code simply not running (`t3-down` without `lost`) is not: it keeps its own 60 s wait.

import { PERMANENT_REASONS, authCause } from "../t3/errors.ts";
import { recordsObservation, type CycleAttempt, type CycleOutcome } from "./sync.ts";

/** How long a transient failure waits before its one rerun. */
export const RETRY_AFTER_MS = 5_000;

/** Where a sign-in failed and why, as the closed words of src/t3/errors.ts. */
export interface Cause { step: string; reason: string }

/** The cause of a transient failure, or null when the outcome is not one (see the file's header). */
export function transientOf(o: CycleOutcome): Cause | null {
  if (o.kind === "error") {
    const c = authCause(o.error);
    return c !== null && !PERMANENT_REASONS.has(c.reason) ? { step: c.step, reason: c.reason } : null;
  }
  if (o.kind === "t3-down" && o.lost !== undefined && o.runId === undefined) return { step: o.lost.step, reason: o.lost.reason };
  return null;
}

export interface RetryDeps {
  sleep: (ms: number) => Promise<void>;
  /** True once a stop request (Ctrl+C, SIGTERM, the watcher's stop endpoint) arrived: no wait and no rerun. */
  stopped?: () => boolean;
  /** The first outcome, before the wait (the caller logs it: the log shows the failure, then the healing). */
  onRetry?: (first: CycleOutcome) => void | Promise<void>;
  /** The rerun did its work (ok, partial, noop or over-limit): what the first run failed with. */
  onHealed?: (cause: Cause) => void | Promise<void>;
}

/**
 * Runs `run`; a transient failure is run once more after RETRY_AFTER_MS. Returns the last outcome, after committing the
 * one attempt that stands for the cycle (see the file's header), then `onHealed`.
 */
export async function runWithRetry(run: () => Promise<CycleAttempt>, deps: RetryDeps): Promise<CycleOutcome> {
  const first = await run();
  const cause = transientOf(first.outcome);
  if (cause === null || deps.stopped?.() === true) { await first.commit(); return first.outcome; }
  await deps.onRetry?.(first.outcome);
  await deps.sleep(RETRY_AFTER_MS);
  if (deps.stopped?.() === true) { await first.commit(); return first.outcome; }
  let second: CycleAttempt;
  try {
    second = await run();
  } catch (e) {
    await first.commit();
    throw e;
  }
  // A rerun that looked at nothing (T3 Code closed, the lock busy) or was stopped (aborted: recorded as "unchanged")
  // says nothing about the cycle: the first failure stands for it, as when a stop comes before the rerun.
  await (recordsObservation(second.outcome) && second.outcome.kind !== "aborted" ? second : first).commit();
  const o = second.outcome;
  if (HEALED_KINDS.has(o.kind)) await deps.onHealed?.(cause);
  return o;
}

/**
 * The rerun outcomes that prove the first failure healed: the cycle reached T3 Code and did its work. Not `aborted` (a
 * stop request ended it), `locked` (returned before T3 Code is contacted), `error`, `t3-down` or `dry-run`.
 */
const HEALED_KINDS: ReadonlySet<CycleOutcome["kind"]> = new Set<CycleOutcome["kind"]>(["ok", "partial", "noop", "over-limit"]);
