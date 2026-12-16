import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { tempDir } from "../tempDir.ts";
import { removeHeldFolder } from "./cleanup.ts";

test("removeHeldFolder waits for a folder another process still has open", async () => {
  const dir = tempDir("t3sm-held-");
  // The child holds `dir` as its working folder (Windows refuses to remove it) until its stdin closes.
  const child = spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('up')"], { cwd: dir, stdio: ["pipe", "pipe", "ignore"] });
  const exited = once(child, "exit");
  await once(child.stdout, "data");
  const removed = removeHeldFolder(dir);
  setTimeout(() => child.stdin.end(), 100);
  await removed;
  await exited;
  assert.equal(existsSync(dir), false);
});
