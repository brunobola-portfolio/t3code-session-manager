import { test } from "node:test";
import assert from "node:assert/strict";
import { againUuids, allAdapters, rediscoverAdapters, sessionForms } from "../../src/sources/registry.ts";
import { uuidV5 } from "../../src/core/uuid.ts";

test("allAdapters lists claude, codex, pi, opencode, antigravity in order; only opencode and antigravity convert", () => {
  assert.deepEqual(allAdapters().map((a) => a.id), ["claude", "codex", "pi", "opencode", "antigravity"]);
  assert.deepEqual(allAdapters().filter((a) => a.mode === "convert").map((a) => a.id), ["opencode", "antigravity"]);
  assert.equal(typeof allAdapters().find((a) => a.id === "opencode")!.read, "function");
  assert.equal(typeof allAdapters().find((a) => a.id === "antigravity")!.read, "function");
});

test("an Antigravity conversation is known in T3 Code only by the ids of its converted transcripts", () => {
  assert.deepEqual(sessionForms("antigravity", "conv-1"), [uuidV5("antigravity:conv-1"), ...againUuids("antigravity", "conv-1")]);
});

test("rediscoverAdapters: only the native agents other than Claude (converted ones are never exposed to T3 Code's importer)", () => {
  assert.deepEqual(rediscoverAdapters().map((a) => a.id), ["codex", "pi"]);
});
