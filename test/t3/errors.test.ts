import { test } from "node:test";
import assert from "node:assert/strict";
import { T3AuthError, LOST_REASONS, PERMANENT_REASONS, authCause } from "../../src/t3/errors.ts";

test("authCause is null for a plain Error and for a T3AuthError without a step and a reason", () => {
  assert.equal(authCause(new Error("x")), null);
  assert.equal(authCause("text"), null);
  assert.equal(authCause(null), null);
  assert.equal(authCause(new T3AuthError("x")), null);
  assert.equal(authCause(new T3AuthError("x", { step: "token" })), null);
  assert.equal(authCause(new T3AuthError("x", { reason: "http" })), null);
});

test("authCause returns the pair of a T3AuthError that has both; message and hint stay as given", () => {
  const e = new T3AuthError("x", { hint: "h", step: "ticket", reason: "refused" });
  assert.deepEqual(authCause(e), { step: "ticket", reason: "refused" });
  assert.equal(e.step, "ticket");
  assert.equal(e.reason, "refused");
  assert.equal(e.hint, "h");
  const bare = new T3AuthError("x");
  assert.equal(bare.step, null);
  assert.equal(bare.reason, null);
  assert.equal(bare.hint, null);
});

test("the lost and permanent reason sets hold exactly the listed reasons and do not overlap", () => {
  assert.deepEqual([...LOST_REASONS].sort(), ["cli-timeout", "timeout", "unreachable"]);
  assert.deepEqual([...PERMANENT_REASONS].sort(), ["cli-missing", "no-route", "rejected"]);
  for (const r of LOST_REASONS) assert.ok(!(PERMANENT_REASONS as ReadonlySet<string>).has(r), r);
});
