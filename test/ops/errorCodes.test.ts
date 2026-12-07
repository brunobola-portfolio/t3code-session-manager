import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { redactUnexpected } from "../../src/ops/errorCodes.ts";
import { tempDir } from "../tempDir.ts";

/** Runs fn with HOME and USERPROFILE (what homedir() reads on each call) pointed at `home`; restored after. */
function withHome<T>(home: string, fn: () => T): T {
  const saved = { HOME: process.env["HOME"], USERPROFILE: process.env["USERPROFILE"] };
  try {
    process.env["HOME"] = home;
    process.env["USERPROFILE"] = home;
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test("redactUnexpected shows the home folder as ~ in a plain path, with forward slashes, and as a file URL", () => {
  const home = join(tempDir("t3sm-redact-"), "João Silva");
  mkdirSync(home);
  withHome(home, () => {
    assert.equal(homedir(), home);
    const plain = redactUnexpected(`open '${join(home, "x", "y.json")}'`);
    assert.equal(plain, `open '${join("~", "x", "y.json")}'`);
    assert.equal(redactUnexpected(`at ${home.replaceAll("\\", "/")}/a.js`), "at ~/a.js");
    const url = pathToFileURL(join(home, "a b", "ção.js")).href;
    const shown = redactUnexpected(`Cannot find module '${url}' imported from x`);
    assert.equal(shown, "Cannot find module '~/a%20b/%C3%A7%C3%A3o.js' imported from x");
    // The URL's path alone (as some messages print it) is redacted too.
    assert.equal(redactUnexpected(`in ${pathToFileURL(home).pathname}/z.js`), "in ~/z.js");
  });
});
