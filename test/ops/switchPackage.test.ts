import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { FIRST_RENAMED_VERSION, beforeRename, renamedRelease, isLegacyPackage, newPackageRoot, switchPackage, PACKAGE_NAME, LEGACY_PACKAGE_NAMES, type SwitchDeps } from "../../src/ops/switchPackage.ts";
import { Journal } from "../../src/core/journal.ts";
import { readUpdateState } from "../../src/ops/updater.ts";
import type { RunResult } from "../../src/core/run.ts";
import { tempDir } from "../tempDir.ts";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr });
const ROOT = process.platform === "win32" ? "C:\\npm\\node_modules\\t3code-session-manager" : "/usr/lib/node_modules/t3code-session-manager";

interface H { d: SwitchDeps; calls: string[]; restarts: string[]; stops: number; state: string }

/** A switch whose npm answers from `answers` (by the joined command line, first match wins; default exit 0). */
function harness(answers: [RegExp, RunResult][] = [], o: { versions?: string[]; verify?: string | null; npmRoot?: string } = {}): H {
  const state = tempDir("t3sm-switch-");
  const h: H = { calls: [], restarts: [], stops: 0, state, d: null as never };
  h.d = {
    stateDir: state, root: ROOT, installed: "0.8.0", platform: process.platform, now: () => Date.parse("2026-12-04T10:00:00Z"),
    run: async (cmd, args) => {
      const line = [cmd, ...args].join(" ");
      h.calls.push(line);
      if (line.startsWith("npm view")) return ok(JSON.stringify(o.versions ?? ["0.7.0", "0.8.0"]));
      if (line === "npm root -g") return ok(`${o.npmRoot ?? join(ROOT, "..")}
`);
      for (const [re, r] of answers) if (re.test(line)) return r;
      return ok();
    },
    stopWatcher: async () => { h.stops++; return { how: "none", pid: null, running: false }; },
    restartWatcher: async (binPath) => { h.restarts.push(binPath); return true; },
    verify: async () => (o.verify === undefined ? "0.8.0" : o.verify),
  };
  return h;
}

const installs = (h: H): string[] => h.calls.filter((c) => !c.startsWith("npm view") && c !== "npm root -g");

test("package names: t3sm is the package; t3code-session-manager is the old name", () => {
  assert.equal(PACKAGE_NAME, "t3sm");
  assert.deepEqual(LEGACY_PACKAGE_NAMES, ["t3code-session-manager"]);
  assert.equal(isLegacyPackage("t3code-session-manager"), true);
  assert.equal(isLegacyPackage("t3sm"), false);
  assert.equal(isLegacyPackage(""), false);
  assert.equal(newPackageRoot(ROOT), join(ROOT, "..", "t3sm"));
});

test("switch: install t3sm over the shared command, remove the old package, install t3sm again (its command back), verify, restart from t3sm, remember the source", async () => {
  const h = harness();
  const r = await switchPackage(h.d);
  assert.deepEqual(r, { outcome: "switched", version: "0.8.0", warnings: [] });
  assert.deepEqual(installs(h), [
    "npm install -g --install-links --no-audit --no-fund --no-update-notifier --force t3sm@0.8.0",
    "npm uninstall -g --no-audit --no-fund --no-update-notifier t3code-session-manager",
    "npm install -g --install-links --no-audit --no-fund --no-update-notifier t3sm@0.8.0",
  ]);
  assert.equal(h.stops, 1, "the watcher is stopped before npm runs");
  assert.deepEqual(h.restarts, [join(newPackageRoot(ROOT), "bin", "t3sm.mjs")], "started again from the new package");
  const st = await readUpdateState(h.state);
  assert.deepEqual(st?.source, { kind: "npm", name: "t3sm" });
  assert.deepEqual(st?.previous, { version: "0.8.0", spec: "npm:t3sm#v0.8.0" });
  const j = await new Journal(join(h.state, "journal.jsonl")).readAll();
  assert.deepEqual(j.map((e) => e.t === "update" ? e.outcome : e.t), ["pending", "installed"]);
});

test("switch goes to the newest t3sm release, never older than the installed version", async () => {
  const h = harness([], { versions: ["0.8.0", "0.8.2", "1.0.0-beta.1"] });
  h.d.verify = async () => "0.8.2";
  const r = await switchPackage(h.d);
  assert.equal(r.outcome, "switched");
  assert.ok(installs(h)[0]!.endsWith("t3sm@0.8.2"));
  const old = harness([], { versions: ["0.7.0"] });
  const r2 = await switchPackage(old.d);
  assert.equal(r2.outcome, "failed");
  assert.match(r2.error ?? "", /no t3sm release/i);
  assert.deepEqual(installs(old), [], "nothing installed");
  assert.equal(old.stops, 0, "the watcher is left alone");
});

test("switch: t3sm cannot be installed -> nothing changed, the watcher restarts from the old package", async () => {
  const h = harness([[/--force t3sm@/, fail("npm error code E404")]]);
  const r = await switchPackage(h.d);
  assert.equal(r.outcome, "failed");
  assert.match(r.error ?? "", /E404/);
  assert.equal(installs(h).length, 1, "no uninstall after a failed install");
  assert.deepEqual(h.restarts, [join(ROOT, "bin", "t3sm.mjs")]);
  assert.equal(await readUpdateState(h.state), null, "update.json untouched");
});

test("switch: the old package cannot be removed -> still switched (the t3sm command is the new one), with a warning", async () => {
  const h = harness([[/^npm uninstall/, fail("EBUSY")]]);
  const r = await switchPackage(h.d);
  assert.equal(r.outcome, "switched");
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0]!, /npm uninstall -g t3code-session-manager/);
});

test("switch: the second t3sm install fails twice -> failed, says the exact command that brings the t3sm command back", async () => {
  let n = 0;
  const h = harness([[/^npm install(?!.*--force)/, { code: 1, stdout: "", stderr: "EPERM" }]]);
  const inner = h.d.run;
  h.d.run = async (cmd, args, op) => { if (cmd === "npm" && args[0] === "install" && !args.includes("--force")) n++; return inner(cmd, args, op); };
  const r = await switchPackage(h.d);
  assert.equal(r.outcome, "failed");
  assert.equal(n, 2, "retried once");
  assert.match(r.error ?? "", /npm install -g t3sm@0\.8\.0/);
});

test("switch: the new t3sm does not answer with its version -> failed, the command to check is given", async () => {
  const h = harness([], { verify: null });
  const r = await switchPackage(h.d);
  assert.equal(r.outcome, "failed");
  assert.match(r.error ?? "", /t3sm --version/);
});

test("switch from GitHub: the same three npm steps with the tag, and GitHub stays the remembered source", async () => {
  const h = harness();
  h.d.source = { kind: "github", repo: "owner/repo" };
  h.d.run = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    h.calls.push(line);
    if (line.startsWith("git ls-remote")) return ok("abc\trefs/tags/v0.7.0\ndef\trefs/tags/v0.8.0\n");
    if (line === "npm root -g") return ok(join(ROOT, ".."));
    return ok();
  };
  const r = await switchPackage(h.d);
  assert.equal(r.outcome, "switched");
  assert.deepEqual(h.calls.filter((c) => c.startsWith("npm") && c !== "npm root -g"), [
    "npm install -g --install-links --no-audit --no-fund --no-update-notifier --force github:owner/repo#v0.8.0",
    "npm uninstall -g --no-audit --no-fund --no-update-notifier t3code-session-manager",
    "npm install -g --install-links --no-audit --no-fund --no-update-notifier github:owner/repo#v0.8.0",
  ]);
  const st = await readUpdateState(h.state);
  assert.deepEqual(st?.source, { kind: "github", repo: "owner/repo" });
  assert.deepEqual(st?.previous, { version: "0.8.0", spec: "github:owner/repo#v0.8.0" });
});

test("package.json names the package t3sm and lists the old names the Release workflow also stages", async () => {
  const { readFileSync } = await import("node:fs");
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { name: string; t3sm?: { legacyNames?: string[] } };
  assert.equal(pkg.name, PACKAGE_NAME);
  assert.deepEqual(pkg.t3sm?.legacyNames, [...LEGACY_PACKAGE_NAMES]);
});

test("the rename starts at 0.8.0: releases before it are ordinary updates, from it on a switch", () => {
  assert.equal(FIRST_RENAMED_VERSION, "0.8.0");
  assert.equal(renamedRelease(["0.7.0", "0.7.1"]), null);
  assert.equal(renamedRelease(["0.7.1", "0.8.0", "0.8.1", "1.0.0-beta.1"]), "0.8.1");
  assert.deepEqual(beforeRename(["0.6.0", "0.7.1", "0.8.0", "nope"]), ["0.6.0", "0.7.1"]);
});

test("switch refuses when the npm on PATH installs into another folder (nvm, volta, two Node versions): nothing runs, the commands are given", async () => {
  const h = harness([], { npmRoot: process.platform === "win32" ? "D:\other\node_modules" : "/opt/other/node_modules" });
  const r = await switchPackage(h.d);
  assert.equal(r.outcome, "failed");
  assert.match(r.error ?? "", /npm uninstall -g t3code-session-manager/);
  assert.deepEqual(installs(h), []);
  assert.equal(h.stops, 0);
  const same = harness([], { npmRoot: join(ROOT, "..").toUpperCase() + (process.platform === "win32" ? "\\" : "/") });
  if (process.platform === "win32") assert.equal((await switchPackage(same.d)).outcome, "switched", "case and a trailing separator do not matter on Windows");
});

test("switch: npm's global folder behind a link (nvm-windows, Homebrew) is the same folder once both are resolved", async () => {
  const linked = process.platform === "win32" ? "C:\\Program Files\\nodejs\\node_modules" : "/usr/local/lib/node_modules";
  const real = (p: string): Promise<string> => Promise.resolve(p.replace(/[\\/]+$/, "") === linked ? join(ROOT, "..") : p);
  const h = harness([], { npmRoot: linked });
  h.d.realpath = real;
  assert.equal((await switchPackage(h.d)).outcome, "switched");
  const other = harness([], { npmRoot: process.platform === "win32" ? "D:\\other\\node_modules" : "/opt/other/node_modules" });
  other.d.realpath = real;
  assert.equal((await switchPackage(other.d)).outcome, "failed", "a genuinely different folder is still refused");
  const broken = harness([], { npmRoot: join(ROOT, "..") });
  broken.d.realpath = () => Promise.reject(new Error("ENOENT"));
  assert.equal((await switchPackage(broken.d)).outcome, "switched", "a path that cannot be resolved is compared as written");
});

test("switch whose watcher task Windows refuses to replace: switched, and the warning says how to remove the task as Administrator", async () => {
  const h = harness();
  h.d.restartWatcher = async () => { throw new Error("schtasks.exe /Create failed: ERROR: Access is denied."); };
  const r = await switchPackage(h.d);
  assert.equal(r.outcome, "switched");
  if (r.outcome !== "switched") return;
  assert.equal(r.warnings.length, 1);
  assert.ok(r.warnings[0]!.includes('schtasks /Delete /TN "t3code-session-manager sync" /F'), r.warnings[0]);
  assert.match(r.warnings[0]!, /t3sm schedule install --watch --yes/);
});
