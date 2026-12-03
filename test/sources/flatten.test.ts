import { test } from "node:test";
import assert from "node:assert/strict";
import { clip, cutAt, toolLine, TOOL_TEXT_MAX } from "../../src/sources/flatten.ts";

test("cutAt and clip never end on half of a character (a high surrogate): the emoji is left out whole", () => {
  const s = "a".repeat(9) + "😀b";
  assert.equal(cutAt(s, 10), "a".repeat(9));
  assert.equal(cutAt(s, 11), "a".repeat(9) + "😀");
  assert.equal(cutAt(s, 99), s);
  assert.equal(clip(s, 10), "a".repeat(9) + "…");
  const line = toolLine("bash", "a".repeat(TOOL_TEXT_MAX - 4), "😀 done");
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(line), "no lone high surrogate in a clipped tool line");
  assert.ok(line.endsWith("…") && !line.includes("😀"), "clipped before the emoji, not through it");
});
