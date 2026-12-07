// The one code path of `t3sm tidy` that deletes files (spec 2026-12-06, part 3.1): the run folders a RunsPrunePlan
// names (src/ops/tidyPlan.ts), one at a time. It trusts the plan for nothing but the names: right before each folder
// goes, it proves again that the folder is t3sm's own (invariant 6): a run-shaped name, a real folder and not a link
// (a symlink, a Windows junction), whose real path is <real state folder>/runs/<name>, holding only regular files
// t3sm writes there (isOwnRunFile). Then it unlinks plan.json first (a half-deleted folder never looks like a complete
// plan), the other files, and removes the folder with a non-recursive rmdir. Nothing here deletes recursively or
// follows a link. The journal is not touched (spec 3.1). Only src/cli/commands/tidy.ts imports this module; the
// watcher and `sync` never reach it (test/safety/boundaries.test.ts).

import { lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pathKey } from "../core/paths.ts";
import { isOwnRunFile, isRunFolderName } from "./runFolders.ts";
import type { RunsPrunePlan } from "./tidyPlan.ts";

export type TidyEntryKind = "file" | "dir" | "link" | "other";

/** What the executor touches; tests replace it. */
export interface TidyFs {
  /** From lstat, never following the last component: a junction is a `link`. ENOENT or ENOTDIR: `missing`. */
  kind(path: string): Promise<TidyEntryKind | "missing">;
  /** The real path. The same function is used on both sides of every containment comparison. */
  realpath(path: string): Promise<string>;
  /** A folder's entries with their kinds, links not followed. */
  list(dir: string): Promise<{ name: string; kind: TidyEntryKind }[]>;
  /** Removes one file. */
  unlink(path: string): Promise<void>;
  /** Removes one empty folder, never recursively. */
  rmdir(path: string): Promise<void>;
}

export type RefusedWhy = "not-run" | "link" | "outside" | "foreign" | "gone";

export interface PruneResult {
  /**
   * Deleted, with the bytes the plan counted for them; also a folder found gone at the end, after tidy unlinked every
   * file in it (another process removed the empty folder).
   */
  removed: { name: string; bytes: number }[];
  /** An error stopped this folder (EPERM, EBUSY, ENOTEMPTY...); what was already unlinked stays unlinked. */
  failed: { name: string; code: string }[];
  /**
   * Not proven t3sm's own at delete time. Left as it is, unless `partial`: the folder changed after some of its files
   * were already unlinked, and tidy stopped there.
   */
  refused: { name: string; why: RefusedWhy; partial?: true }[];
}

const MISSING = new Set(["ENOENT", "ENOTDIR"]);

function errCode(e: unknown): string {
  const c = (e as NodeJS.ErrnoException | null)?.code;
  return typeof c === "string" && c !== "" ? c : "UNKNOWN";
}

function kindOf(s: { isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean }): TidyEntryKind {
  return s.isSymbolicLink() ? "link" : s.isFile() ? "file" : s.isDirectory() ? "dir" : "other";
}

export const realTidyFs: TidyFs = {
  async kind(path) {
    try { return kindOf(await lstat(path)); } catch (e) {
      if (MISSING.has(errCode(e))) return "missing";
      throw e;
    }
  },
  realpath: (path) => realpath(path),
  async list(dir) {
    return (await readdir(dir, { withFileTypes: true })).map((d) => ({ name: d.name, kind: kindOf(d) }));
  },
  unlink: (path) => unlink(path),
  rmdir: (path) => rmdir(path),
};

/**
 * Delete the plan's run folders under `<stateDir>/runs`, each only once proven t3sm's own at that moment. A name that
 * is not a run id is always refused as `not-run` and never made into a path. Every other folder is refused when runs/
 * is missing or not a folder (`gone`), a link (`link`), or its real path is not `<realpath(stateDir)>/runs`
 * (`outside`). Per folder, in this order: absent (`gone`), a link or anything but a folder (`link`), a real path that
 * is not `<real runs>/<name>` (`outside`), any entry but t3sm's own regular files (`foreign`). The first three are
 * checked again right before each unlink and before the rmdir; a file already gone (ENOENT) counts as unlinked. One
 * folder's error lands in `failed` with its code and the loop goes on. Paths handed to unlink and rmdir are built
 * from `stateDir` as given; the real paths are only compared, through pathKey.
 */
export async function pruneRuns(stateDir: string, plan: RunsPrunePlan, o: { fs?: TidyFs; platform?: NodeJS.Platform } = {}): Promise<PruneResult> {
  const fs = o.fs ?? realTidyFs;
  const platform = o.platform ?? process.platform;
  const out: PruneResult = { removed: [], failed: [], refused: [] };
  if (plan.remove.length === 0) return out;
  const key = (p: string): string => pathKey(p, platform);
  // A name that is not a run id is refused as `not-run` first, whatever runs/ turns out to be.
  const refuseAll = (why: RefusedWhy): PruneResult => {
    for (const r of plan.remove) out.refused.push({ name: r.name, why: isRunFolderName(r.name) ? why : "not-run" });
    return out;
  };

  const runs = join(stateDir, "runs");
  let realRuns: string;
  try {
    const k = await fs.kind(runs);
    if (k === "link") return refuseAll("link");
    if (k !== "dir") return refuseAll("gone");
    const realState = await fs.realpath(stateDir);
    realRuns = await fs.realpath(runs);
    if (key(realRuns) !== key(join(realState, "runs"))) return refuseAll("outside");
  } catch (e) {
    const code = errCode(e);
    if (MISSING.has(code)) return refuseAll("gone");
    for (const r of plan.remove) {
      if (isRunFolderName(r.name)) out.failed.push({ name: r.name, code });
      else out.refused.push({ name: r.name, why: "not-run" });
    }
    return out;
  }

  /** Why `dir` is not, right now, a real folder at `<real runs>/<name>`; null when it is. */
  const notOurs = async (dir: string, name: string): Promise<RefusedWhy | null> => {
    const k = await fs.kind(dir);
    if (k === "missing") return "gone";
    if (k !== "dir") return "link";
    if (key(await fs.realpath(dir)) !== key(join(realRuns, name))) return "outside";
    return null;
  };

  for (const r of plan.remove) {
    const name = r.name;
    if (!isRunFolderName(name)) { out.refused.push({ name, why: "not-run" }); continue; }
    const dir = join(runs, name);
    let files: string[];
    try {
      const why = await notOurs(dir, name);
      if (why) { out.refused.push({ name, why }); continue; }
      const entries = await fs.list(dir);
      if (entries.some((e) => e.kind !== "file" || !isOwnRunFile(e.name))) { out.refused.push({ name, why: "foreign" }); continue; }
      files = entries.map((e) => e.name);
    } catch (e) {
      const code = errCode(e);
      if (MISSING.has(code)) out.refused.push({ name, why: "gone" });
      else out.failed.push({ name, code });
      continue;
    }
    const order = [...files.filter((f) => f === "plan.json"), ...files.filter((f) => f !== "plan.json").sort()];
    // The folder is proven again right before every unlink and before the rmdir: a folder swapped for a link (or
    // moved) part-way stops there, and nothing further is deleted through it.
    let partial = false; // a file of this folder was unlinked
    let unlinkedAll = false; // every listed file was unlinked (or already gone)
    const refuse = (why: RefusedWhy): void => {
      // Gone at the end, after tidy itself unlinked every file: the folder is fully removed, not stopped inside.
      if (why === "gone" && partial && unlinkedAll) out.removed.push({ name, bytes: r.bytes });
      else out.refused.push(partial ? { name, why, partial: true } : { name, why });
    };
    try {
      let why: RefusedWhy | null = null;
      for (const f of order) {
        if ((why = await notOurs(dir, name)) !== null) break;
        try { await fs.unlink(join(dir, f)); partial = true; } catch (e) {
          if (errCode(e) !== "ENOENT") throw e; // already gone: done
        }
      }
      if (why === null) unlinkedAll = true;
      why ??= await notOurs(dir, name);
      if (why) { refuse(why); continue; }
      await fs.rmdir(dir);
      out.removed.push({ name, bytes: r.bytes });
    } catch (e) {
      // The folder vanished (a re-check's realpath, or the rmdir): gone, as in the first phase.
      const code = errCode(e);
      if (MISSING.has(code)) refuse("gone");
      else out.failed.push({ name, code });
    }
  }
  return out;
}
