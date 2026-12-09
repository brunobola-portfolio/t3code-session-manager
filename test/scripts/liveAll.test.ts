import { test } from "node:test";
import assert from "node:assert/strict";
import { childEnv, compatLine, liveFiles, refusal } from "../../scripts/liveAll.js";

test("live:all refuses outside Windows, in CI, and without T3_E2E=1", () => {
  assert.match(refusal("linux", { T3_E2E: "1" })!, /Windows/);
  assert.match(refusal("win32", { T3_E2E: "1", CI: "true" })!, /CI/);
  assert.match(refusal("win32", {})!, /T3_E2E=1/);
  assert.equal(refusal("win32", { T3_E2E: "1" }), null);
});

test("live:all runs every live file one at a time, the read-only one first, each with its own timeout", () => {
  const files = liveFiles(["organize.live.test.ts", "apply.live.test.ts", "live.test.ts", "notes.md", "followup.live.test.ts"]);
  assert.deepEqual(files.map((f) => f.name), ["live.test.ts", "apply.live.test.ts", "followup.live.test.ts", "organize.live.test.ts"]);
  assert.deepEqual(files.map((f) => f.timeoutMs), [180_000, 180_000, 480_000, 480_000]);
});

test("live:all: only the files named, when some are", () => {
  assert.deepEqual(liveFiles(["apply.live.test.ts", "merge.live.test.ts", "live.test.ts"], ["merge"]).map((f) => f.name), ["merge.live.test.ts"]);
});

test("live:all children never get CLAUDE_CONFIG_DIR", () => {
  const env = childEnv({ PATH: "x", CLAUDE_CONFIG_DIR: "C:/Users/a/.claude-org", T3_E2E: "1" });
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(env.T3_E2E, "1");
});

test("live:all proposes the tested-versions line for a version not yet listed, and nothing for one that is", () => {
  assert.equal(compatLine("0.1.16-nightly.20261210.5900", ["apply", "merge"], new Date(Date.UTC(2026, 11, 10)), []),
    `  "0.1.16-nightly.20261210.5900", // live tests (apply, merge), 2026-12-10`);
  assert.equal(compatLine("0.1.15-nightly.20261207.5851", ["apply"], new Date(), ["0.1.15-nightly.20261207.5851"]), null);
});
