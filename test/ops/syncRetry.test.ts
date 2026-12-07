import { test } from "node:test";
import assert from "node:assert/strict";
import { RETRY_AFTER_MS, runWithRetry, transientOf, type Cause } from "../../src/ops/syncRetry.ts";
import { zeroCounts, type CycleAttempt, type CycleOutcome } from "../../src/ops/sync.ts";
import { T3AuthError, type AuthReason, type AuthStep } from "../../src/t3/errors.ts";

const err = (step: AuthStep, reason: AuthReason): CycleOutcome => ({ kind: "error", exitCode: 1, error: new T3AuthError("x", { step, reason }) });
const lost = (step: AuthStep = "ticket", reason: AuthReason = "unreachable", runId?: string): CycleOutcome =>
  ({ kind: "t3-down", lost: { step, reason }, ...(runId ? { runId } : {}) });
const ok: CycleOutcome = { kind: "ok", runId: "r1", counts: zeroCounts() };
const noop: CycleOutcome = { kind: "noop", runId: null, counts: zeroCounts() };

/**
 * A fake run returning the scripted outcomes in order (an Error entry throws), a fake sleep recording its argument;
 * `committed` lists the attempts (0: first, 1: the rerun) whose observation was recorded, in order, and `events` puts
 * the commits and onHealed in the order they happened.
 */
function rig(script: (CycleOutcome | Error)[], over: { stopped?: () => boolean; sleep?: (ms: number) => Promise<void> } = {}) {
  const slept: number[] = [];
  const healed: Cause[] = [];
  const retried: CycleOutcome[] = [];
  const committed: number[] = [];
  const events: string[] = [];
  let runs = 0;
  const run = async (): Promise<CycleAttempt> => {
    const i = runs++;
    const o = script[i]!;
    if (o instanceof Error) throw o;
    return { outcome: o, commit: async () => { committed.push(i); events.push(`commit ${i}`); } };
  };
  const go = () => runWithRetry(run, {
    sleep: over.sleep ?? (async (ms) => { slept.push(ms); }),
    ...(over.stopped ? { stopped: over.stopped } : {}),
    onHealed: (c) => { healed.push(c); events.push("healed"); },
    onRetry: (o) => { retried.push(o); },
  });
  return { go, slept, healed, retried, committed, events, runs: () => runs };
}

test("RETRY_AFTER_MS is 5 seconds", () => assert.equal(RETRY_AFTER_MS, 5_000));

test("transientOf: a refused ticket and a lost T3 Code before a run are transient; the rest are not", () => {
  assert.deepEqual(transientOf(err("ticket", "refused")), { step: "ticket", reason: "refused" });
  assert.deepEqual(transientOf(err("token", "cli-failed")), { step: "token", reason: "cli-failed" });
  assert.deepEqual(transientOf(lost("ticket", "timeout")), { step: "ticket", reason: "timeout" });
  for (const r of ["cli-missing", "no-route", "rejected"] as const) assert.equal(transientOf(err("ticket", r)), null, r);
  assert.equal(transientOf({ kind: "t3-down" }), null, "T3 Code simply not running");
  assert.equal(transientOf(lost("ticket", "unreachable", "run-1")), null, "after the run started");
  assert.equal(transientOf({ kind: "error", exitCode: 1, error: new Error("boom") }), null, "an error without a cause");
  for (const o of [ok, noop, { kind: "locked" } as CycleOutcome, { kind: "over-limit", pending: 9, limit: 5 } as CycleOutcome]) assert.equal(transientOf(o), null, o.kind);
});

test("a transient error then ok: two runs, one 5 s wait, onHealed with the first cause, the ok returned", async () => {
  const r = rig([err("ticket", "refused"), ok]);
  assert.equal(await r.go(), ok);
  assert.equal(r.runs(), 2);
  assert.deepEqual(r.slept, [5000]);
  assert.deepEqual(r.healed, [{ step: "ticket", reason: "refused" }]);
  assert.equal(r.retried.length, 1, "the first outcome is handed over before the wait (the caller logs it)");
  assert.deepEqual(r.events, ["commit 1", "healed"], "only the rerun is recorded, before what healed is");
});

test("a lost T3 Code then noop heals too", async () => {
  const r = rig([lost("token", "cli-timeout"), noop]);
  assert.equal((await r.go()).kind, "noop");
  assert.deepEqual(r.healed, [{ step: "token", reason: "cli-timeout" }]);
});

test("a permanent reason, a plain t3-down, a lost t3-down with a run id, locked, over-limit and ok run once, with no wait", async () => {
  const once: CycleOutcome[] = [
    err("token", "cli-missing"), err("ticket", "no-route"), err("ticket", "rejected"), { kind: "t3-down" }, lost("ticket", "unreachable", "run-1"),
    { kind: "locked" }, { kind: "over-limit", pending: 9, limit: 5 }, ok,
  ];
  for (const o of once) {
    const r = rig([o, ok]);
    assert.equal(await r.go(), o);
    assert.equal(r.runs(), 1, o.kind);
    assert.deepEqual(r.slept, []);
    assert.deepEqual(r.healed, []);
    assert.deepEqual(r.retried, []);
    assert.deepEqual(r.committed, [0], `${o.kind}: recorded at once, as before`);
  }
});

test("transient twice: two runs, the second outcome returned, no heal, never a third run", async () => {
  const second = err("ticket", "unreachable");
  const r = rig([err("ticket", "refused"), second, ok]);
  assert.equal(await r.go(), second);
  assert.equal(r.runs(), 2);
  assert.deepEqual(r.slept, [5000]);
  assert.deepEqual(r.healed, []);
  assert.deepEqual(r.committed, [1], "one cycle, one failure recorded: the rerun's");
});

test("a transient outcome followed by a plain t3-down is not healed; the first failure is what the cycle records", async () => {
  const r = rig([err("ticket", "refused"), { kind: "t3-down" }]);
  assert.equal((await r.go()).kind, "t3-down");
  assert.deepEqual(r.healed, []);
  assert.deepEqual(r.committed, [0], "the rerun looked at nothing: the first attempt stands for the cycle");
});

test("a rerun that throws: the first attempt is recorded, then the error goes on", async () => {
  const boom = new Error("boom");
  const r = rig([err("ticket", "refused"), boom]);
  await assert.rejects(r.go(), boom);
  assert.deepEqual(r.committed, [0]);
});

test("a transient outcome followed by locked is not healed (locked returns before T3 Code is reached); over-limit is", async () => {
  const l = rig([err("ticket", "refused"), { kind: "locked" }]);
  assert.equal((await l.go()).kind, "locked");
  assert.deepEqual(l.healed, []);
  assert.deepEqual(l.committed, [0], "locked looked at nothing: the first failure is recorded");
  const o = rig([err("ticket", "refused"), { kind: "over-limit", pending: 9, limit: 5 }]);
  assert.equal((await o.go()).kind, "over-limit");
  assert.deepEqual(o.healed, [{ step: "ticket", reason: "refused" }]);
  assert.deepEqual(o.committed, [1]);
});

test("a stop request before the wait: one run, no wait; during the wait: no second run, no heal", async () => {
  const before = rig([err("ticket", "refused"), ok], { stopped: () => true });
  assert.equal((await before.go()).kind, "error");
  assert.equal(before.runs(), 1);
  assert.deepEqual(before.slept, []);
  assert.deepEqual(before.committed, [0], "a stop before the wait: the first outcome is recorded as it always was");

  let stop = false;
  const during = rig([err("ticket", "refused"), ok], { stopped: () => stop, sleep: async (ms) => { during.slept.push(ms); stop = true; } });
  assert.equal((await during.go()).kind, "error");
  assert.equal(during.runs(), 1, "no second cycle after a stop during the wait");
  assert.deepEqual(during.slept, [5000]);
  assert.deepEqual(during.healed, []);
  assert.deepEqual(during.committed, [0], "a stop during the wait: the first outcome is recorded");
});

test("healed means the rerun did its work: ok, partial, noop and over-limit heal; aborted, locked, error, t3-down and dry-run do not", async () => {
  const counts = zeroCounts();
  const heals: CycleOutcome[] = [ok, noop, { kind: "partial", runId: "r2", counts }, { kind: "over-limit", pending: 9, limit: 5 }];
  const not: CycleOutcome[] = [
    { kind: "aborted", runId: "r3", counts }, { kind: "locked" }, err("ticket", "refused"), { kind: "t3-down" },
    { kind: "dry-run", runId: null, counts, byHarness: {}, projects: 0, newProjects: 0, overLimit: null },
  ];
  for (const second of heals) {
    const r = rig([err("ticket", "refused"), second]);
    await r.go();
    assert.deepEqual(r.healed, [{ step: "ticket", reason: "refused" }], second.kind);
  }
  for (const second of not) {
    const r = rig([err("ticket", "refused"), second]);
    assert.equal(await r.go(), second);
    assert.deepEqual(r.healed, [], second.kind);
  }
});

test("a rerun stopped by a stop request (aborted) records the first failure, as a stop before the rerun does", async () => {
  const r = rig([err("ticket", "refused"), { kind: "aborted", runId: "r4", counts: zeroCounts() }]);
  assert.equal((await r.go()).kind, "aborted");
  assert.deepEqual(r.committed, [0], "the rerun did not get to look: the first failure stands for the cycle");
  assert.deepEqual(r.healed, []);
});
