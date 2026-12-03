// Tests must not leave folders in the OS temp folder: every run of the suite would add more (one leak per test
// adds thousands over a few weeks of CI and local runs). A test file that makes a temp folder either takes it from
// test/tempDir.ts (removed after the file's last test) or removes it itself with a recursive rm. The check is per
// file: a file that removes one of its folders but forgets another still passes, so prefer tempDir() everywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const TEST = join(import.meta.dirname, "..");

function files(dir = TEST): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p));
    else if (e.name.endsWith(".ts")) out.push({ rel: relative(TEST, p).replace(/\\/g, "/"), text: readFileSync(p, "utf8") });
  }
  return out;
}

/** Helpers that hand the folder to their caller, which removes it (each caller is checked as a file of its own). */
const HANDED_TO_CALLER = new Set(["tempDir.ts", "plan/helpers.ts"]);

test("every test file that makes a temp folder also removes it", () => {
  const leaking = files()
    .filter((f) => !HANDED_TO_CALLER.has(f.rel) && /\bmkdtemp(Sync)?\(/.test(f.text))
    .filter((f) => !/\brm(Sync)?\([^;]*recursive:\s*true/.test(f.text))
    .map((f) => f.rel);
  assert.deepEqual(leaking, [], "use tempDir() from test/tempDir.ts, or rm the folder with { recursive: true } in an after hook or finally");
});
