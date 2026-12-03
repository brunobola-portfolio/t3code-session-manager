// The move from the old npm package name (t3code-session-manager) to `t3sm`. Both packages own the same `t3sm`
// command, and npm refuses to install one while the other holds it (EEXIST). Measured with npm 11 on a scratch prefix:
// installing t3sm with --force takes the command over; removing the old package then removes that command too (its
// links), and installing t3sm once more brings it back. So the switch is: stop the watcher, install t3sm --force,
// uninstall the old package, install t3sm again, check that the new `t3sm` answers with its version, remember the new
// source in update.json, and start the watcher from the new package. Only `t3sm update` on a terminal (or with --yes)
// runs it, never the watcher's automatic update (invariant 13: the same package, a patch or minor only).

import { realpath as fsRealpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Journal, newRunId } from "../core/journal.ts";
import { acquireLock, type Lock } from "../core/lock.ts";
import type { CommandRunner, RunResult } from "../core/run.ts";
import { sameCwd } from "../core/paths.ts";
import { TASK_NAME, schedulerRefused } from "./schedule.ts";
import { compareSemver, parseSemver } from "../core/semver.ts";
import type { UpdateSource } from "../core/types.ts";
import { INSTALL_TIMEOUT_MS, QUERY_TIMEOUT_MS, newestRelease, readUpdateState, releaseSpecOf, releaseVersions, writeUpdateState } from "./updater.ts";
import type { StopResult } from "./watcherControl.ts";

/** The npm package t3sm is published as. */
export const PACKAGE_NAME = "t3sm";
/** Names it was published under before (the last release under each still updates itself there). */
export const LEGACY_PACKAGE_NAMES: readonly string[] = ["t3code-session-manager"];

export const isLegacyPackage = (name: string): boolean => LEGACY_PACKAGE_NAMES.includes(name);

/** The first release published as `t3sm`: its tag and every later one build the package under the new name. */
export const FIRST_RENAMED_VERSION = "0.8.0";

/** The newest release published under the new name among `versions` (null: none yet). */
export const renamedRelease = (versions: readonly string[]): string | null =>
  newestRelease(versions.filter((v) => parseSemver(v) !== null && compareSemver(v, FIRST_RENAMED_VERSION) >= 0));

/** The releases an install under the old name can still take as an ordinary update (those before the rename). */
export const beforeRename = (versions: readonly string[]): string[] =>
  versions.filter((v) => parseSemver(v) !== null && compareSemver(v, FIRST_RENAMED_VERSION) < 0);

/** Where npm puts the t3sm package next to an old one (the same global node_modules folder). */
export const newPackageRoot = (legacyRoot: string): string => join(dirname(legacyRoot), PACKAGE_NAME);

const NPM_QUIET = ["--no-audit", "--no-fund", "--no-update-notifier"];

export interface SwitchDeps {
  stateDir: string;
  /** The old package's root (the folder holding bin/ and package.json). */
  root: string;
  /** The version installed now. */
  installed: string;
  platform: NodeJS.Platform;
  now: () => number;
  /** npm (updateRunner: no prompts, time limits, no CLAUDE_CONFIG_DIR). */
  run: CommandRunner;
  /** Stops the background watcher by its own control (never by name). */
  stopWatcher(): Promise<StopResult>;
  /** Starts the watcher again from `binPath`, re-registering a scheduled one. Resolves false when there is none. */
  restartWatcher(binPath: string): Promise<boolean>;
  /** The version the t3sm at `binPath` reports (`t3sm --version`), or null when it does not answer. */
  verify(binPath: string): Promise<string | null>;
  lock?: (dir: string) => Promise<Lock | null>;
  /** Resolves links (default fs.realpath): npm may print its global folder through one (nvm-windows, Homebrew). */
  realpath?: (p: string) => Promise<string>;
  /**
   * Where t3sm comes from: the npm registry (default, the `t3sm` package) or the GitHub repository an install from
   * GitHub keeps updating from (its tags build the package under the new name too).
   */
  source?: { kind: "npm" } | { kind: "github"; repo: string };
}

export type SwitchOutcome = { outcome: "switched"; version: string; warnings: string[] } | { outcome: "failed"; error: string };

const firstLine = (r: RunResult): string => ((r.stderr || r.stdout).trim().split(/\r?\n/)[0] ?? "").slice(0, 300);

/**
 * Switches this install to the `t3sm` package, at its newest release (never older than the installed version). Every
 * failure says what happened and, where the `t3sm` command may be missing, the one command that brings it back.
 */
export async function switchPackage(d: SwitchDeps): Promise<SwitchOutcome> {
  const src: UpdateSource = d.source?.kind === "github" ? { kind: "github", repo: d.source.repo } : { kind: "npm", name: PACKAGE_NAME };
  const where = src.kind === "github" ? `GitHub (${src.repo})` : "npm";
  const versions = await releaseVersions(src, d.run, d.platform);
  if (versions === null) return { outcome: "failed", error: `could not look up the ${PACKAGE_NAME} releases on ${where} (offline?)` };
  const target = newestRelease(versions);
  if (target === null || parseSemver(d.installed) === null || compareSemver(target, d.installed) < 0) {
    return { outcome: "failed", error: `no ${PACKAGE_NAME} release on ${where} is ${d.installed} or newer yet` };
  }
  // The npm on PATH must install where the old package is (nvm, volta or a second Node can put it elsewhere): its
  // uninstall would otherwise miss the old package, and two t3sm commands would compete on PATH.
  const legacy = LEGACY_PACKAGE_NAMES[0]!;
  const npmRoot = await d.run("npm", ["root", "-g"], { timeoutMs: QUERY_TIMEOUT_MS }).catch(() => null);
  const globalDir = npmRoot !== null && npmRoot.code === 0 ? npmRoot.stdout.trim() : "";
  const resolve = (p: string): Promise<string> => (d.realpath ?? fsRealpath)(p).catch(() => p);
  const here = dirname(d.root);
  const same = globalDir !== "" && (sameCwd(globalDir, here, d.platform) || sameCwd(await resolve(globalDir), await resolve(here), d.platform));
  if (!same) {
    return {
      outcome: "failed",
      error: `the npm on PATH installs into ${globalDir || "an unknown folder"}, not where this t3sm is (${dirname(d.root)}); switch with the npm of the Node that runs t3sm: npm uninstall -g ${legacy}, then npm install -g ${PACKAGE_NAME}`,
    };
  }
  const lock = await (d.lock ?? acquireLock)(d.stateDir);
  if (!lock) return { outcome: "failed", error: "busy" };
  try {
    const journal = new Journal(join(d.stateDir, "journal.jsonl"));
    const runId = newRunId(new Date(d.now()));
    const done = async (o: SwitchOutcome): Promise<SwitchOutcome> => {
      await journal.append({ t: "update", runId, from: d.installed, to: target, source: src, outcome: o.outcome === "switched" ? "installed" : "failed", ...(o.outcome === "failed" ? { error: o.error } : {}) });
      return o;
    };
    await journal.append({ t: "update", runId, from: d.installed, to: target, source: src, outcome: "pending" });
    const oldBin = join(d.root, "bin", "t3sm.mjs");
    const newBin = join(newPackageRoot(d.root), "bin", "t3sm.mjs");
    const spec = src.kind === "github" ? `github:${src.repo}#v${target}` : `${PACKAGE_NAME}@${target}`;
    const limit = { timeoutMs: INSTALL_TIMEOUT_MS };
    const install = (force: boolean): Promise<RunResult> => d.run("npm", ["install", "-g", "--install-links", ...NPM_QUIET, ...(force ? ["--force"] : []), spec], limit);

    await d.stopWatcher().catch(() => null);
    // 1. t3sm takes the shared command over. A failure here changes nothing: the old package still runs.
    const first = await install(true);
    if (first.code !== 0) {
      await d.restartWatcher(oldBin).catch(() => false);
      return done({ outcome: "failed", error: `npm install -g ${spec} failed (exit ${first.code}): ${firstLine(first)}` });
    }
    // 2. The old package goes. Failing is harmless: the t3sm command is already the new package's.
    const warnings: string[] = [];
    const removed = await d.run("npm", ["uninstall", "-g", ...NPM_QUIET, legacy], limit);
    if (removed.code !== 0) warnings.push(`the old package is still installed (${firstLine(removed)}); remove it later with: npm uninstall -g ${legacy}, then npm install -g ${PACKAGE_NAME}`);
    else {
      // 3. Removing it took the shared command's links with it: install t3sm again to put them back (once more on failure).
      let again = await install(false);
      if (again.code !== 0) again = await install(false);
      if (again.code !== 0) {
        // The new package is on disk (step 1); the scheduled watcher runs it by its path, not by the command.
        await d.restartWatcher(newBin).catch(() => false);
        return done({ outcome: "failed", error: `the t3sm command may be missing; run: npm install -g ${spec} (${firstLine(again)})` });
      }
    }
    // 4. The new package answers with its version, then becomes the remembered source.
    const seen = await d.verify(newBin).catch(() => null);
    if (seen === null || parseSemver(seen) === null || compareSemver(seen, target) !== 0) {
      return done({ outcome: "failed", error: `${PACKAGE_NAME} ${target} was installed but did not answer; check with: t3sm --version` });
    }
    const state = await readUpdateState(d.stateDir);
    await writeUpdateState(d.stateDir, {
      source: src, lastCheckAt: state?.lastCheckAt ?? null, previous: { version: target, spec: releaseSpecOf(src, target) }, available: null,
      skip: (state?.skip ?? []).filter((v) => compareSemver(v, target) > 0),
    }).catch(() => warnings.push("update.json could not be written; the next t3sm update finds the source again"));
    await d.restartWatcher(newBin).catch((e: unknown) => {
      const why = e instanceof Error ? e.message : String(e);
      warnings.push(schedulerRefused(why)
        ? `the watcher could not be started again: Windows refused to replace its scheduled task (${why}), probably created from a shell opened as Administrator; remove it there with schtasks /Delete /TN "${TASK_NAME}" /F, then run: t3sm schedule install --watch --yes`
        : `the watcher could not be started again (${why}); run: t3sm schedule restart`);
    });
    return done({ outcome: "switched", version: target, warnings });
  } finally {
    await lock.release();
  }
}
