#!/usr/bin/env node
/**
 * `npm run live:all [-- apply merge ...]`: every live test file (test/e2e), one at a time, against the T3 Code running on
 * this machine, then the line to add to TESTED_VERSIONS when all of them passed on a version not yet listed.
 *
 * Ask the owner first, every time: the writing files add and then remove synthetic sessions in the real `~/.claude`
 * and T3 Code, and convert, organize and followup spend a few tokens. Windows only, never in CI, and only with
 * T3_E2E=1. Children never inherit CLAUDE_CONFIG_DIR. It never edits src/: the proposed line is printed and written to
 * .spike/compat-line.txt for a human to review and commit.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childEnv, compatLine, liveFiles, refusal } from "./liveAll.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { isT3Running, readServerRuntime } = await import("../src/t3/runtime.ts");
const { TESTED_VERSIONS } = await import("../src/t3/compat.ts");

const why = refusal(process.platform, process.env);
if (why !== null) {
  process.stderr.write(`${why}\n`);
  process.exit(2);
}

const files = liveFiles(readdirSync(join(ROOT, "test", "e2e")), process.argv.slice(2));
if (files.length === 0) {
  process.stderr.write("No live test file matches. Names: live, apply, cloud, convert, followup, merge, organize, worktree.\n");
  process.exit(2);
}

/** The running T3 Code's version, or null when it is not running. */
async function runningVersion() {
  const home = homedir();
  if (!(await isT3Running(home))) return null;
  return (await readServerRuntime(home))?.serverVersion ?? null;
}

const before = await runningVersion();
if (before === null) {
  process.stderr.write("T3 Code is not running. Open it from the Start menu (never from this shell), then run this again.\n");
  process.exit(1);
}
process.stdout.write(`T3 Code ${before}: ${files.length} live test ${files.length === 1 ? "file" : "files"}, one at a time.\n`);

const results = [];
for (const f of files) {
  process.stdout.write(`\n=== ${f.name} (timeout ${f.timeoutMs / 1000} s) ===\n`);
  const r = spawnSync(process.execPath, ["--test", `--test-timeout=${f.timeoutMs}`, join("test", "e2e", f.name)], {
    cwd: ROOT, env: childEnv(process.env), stdio: "inherit",
  });
  results.push({ name: f.name, ok: r.status === 0 });
}

process.stdout.write("\n=== Summary ===\n");
for (const r of results) process.stdout.write(`${r.ok ? "pass" : "FAIL"}  ${r.name}\n`);
const failed = results.filter((r) => !r.ok).length;
if (failed > 0) {
  process.stdout.write(`${failed} failed. Leftovers after a failed run: see CONTRIBUTING.md.\n`);
  process.exit(1);
}

if (process.argv.length > 2) {
  process.stdout.write("Only some files ran: no tested-versions line proposed. Run `npm run live:all` with no names for that.\n");
  process.exit(0);
}
const after = await runningVersion();
if (after !== before) {
  process.stdout.write(`T3 Code changed during the run (${before} -> ${after ?? "not running"}): no tested-versions line proposed.\n`);
  process.exit(0);
}
const short = results.map((r) => (r.name === "live.test.ts" ? "read-only" : r.name.replace(/\.live\.test\.ts$/, "")));
const line = compatLine(before, short, new Date(), TESTED_VERSIONS);
if (line === null) {
  process.stdout.write(`${before} is already a tested version.\n`);
} else {
  mkdirSync(join(ROOT, ".spike"), { recursive: true });
  writeFileSync(join(ROOT, ".spike", "compat-line.txt"), `${line}\n`);
  process.stdout.write(`Every file passed. To list ${before} as tested, add to TESTED_VERSIONS in src/t3/compat.ts (also in .spike/compat-line.txt):\n${line}\n`);
}
