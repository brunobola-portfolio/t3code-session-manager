// The executor of `t3sm tidy`'s runs step (spec 2026-12-06, part 3.1): it deletes only the planned run folders it can
// prove, again at delete time, are t3sm's own: a run-shaped name, a real folder (never a link) whose real path is
// <real state>/runs/<name>, holding only t3sm's own regular files. File by file, plan.json first, then a non-recursive
// rmdir. A link anywhere (a run-shaped entry, inside a run folder, runs/ itself) is never followed or deleted through.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../tempDir.ts";
import { system32 } from "../../src/core/sysroot.ts";
import { pruneRuns, realTidyFs, type TidyFs } from "../../src/ops/tidy.ts";
import type { RunsPrunePlan } from "../../src/ops/tidyPlan.ts";

const LINK = process.platform === "win32" ? "junction" : "dir";
const HEX = "0123456789ab";
const A = "20261001-120000-aa01";
const B = "20261002-120000-aa02";
const C = "20261003-120000-aa03";

function put(dir: string, rel: string, bytes = 3): void {
  const p = join(dir, ...rel.split("/"));
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, Buffer.alloc(bytes, 97));
}

/** A run folder as `plan` writes it. */
function run(state: string, name: string, files: string[] = ["plan.md", "plan.json"]): void {
  for (const f of files) put(state, `runs/${name}/${f}`);
}

function planOf(...names: string[]): RunsPrunePlan {
  const remove = names.map((name, i) => ({ name, bytes: 10 + i }));
  return {
    remove,
    bytes: remove.reduce((a, r) => a + r.bytes, 0),
    kept: { young: 0, active: 0, newest: 0, plan: 0, journal: 0, foreign: 0, link: 0 },
    others: 0,
    skipped: null,
  };
}

/** realTidyFs with some calls replaced. */
function withFs(over: Partial<TidyFs>): TidyFs {
  return { ...realTidyFs, ...over };
}

function errno(code: string): NodeJS.ErrnoException {
  const e: NodeJS.ErrnoException = new Error(`${code}: synthetic`);
  e.code = code;
  return e;
}

test("two old own folders: both gone, file by file, runs/ and the others stay", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A, ["plan.md", "plan.html", "plan.json", `plan.json.42.${HEX}.tmp`]);
  run(s, B);
  run(s, C);
  const r = await pruneRuns(s, planOf(A, B));
  assert.deepEqual(r, { removed: [{ name: A, bytes: 10 }, { name: B, bytes: 11 }], failed: [], refused: [] });
  assert.equal(existsSync(join(s, "runs", A)), false);
  assert.equal(existsSync(join(s, "runs", B)), false);
  assert.deepEqual(readdirSync(join(s, "runs", C)).sort(), ["plan.json", "plan.md"]);
});

test("an empty plan touches nothing, not even to look", async () => {
  const calls: string[] = [];
  const fs: TidyFs = {
    kind: async (p) => { calls.push(p); return "missing"; },
    realpath: async (p) => { calls.push(p); return p; },
    list: async (p) => { calls.push(p); return []; },
    unlink: async (p) => { calls.push(p); },
    rmdir: async (p) => { calls.push(p); },
  };
  assert.deepEqual(await pruneRuns("C:/nowhere", planOf(), { fs }), { removed: [], failed: [], refused: [] });
  assert.deepEqual(calls, []);
});

test("a planned folder that gained a file since the plan is foreign and stays whole", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A);
  put(s, `runs/${A}/notes.txt`);
  run(s, B);
  const r = await pruneRuns(s, planOf(A, B));
  assert.deepEqual(r.refused, [{ name: A, why: "foreign" }]);
  assert.deepEqual(r.removed.map((x) => x.name), [B]);
  assert.deepEqual(readdirSync(join(s, "runs", A)).sort(), ["notes.txt", "plan.json", "plan.md"]);
});

test("a temp leftover not named after a plan file is foreign: the folder stays", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A, ["plan.json", `x.123.${HEX}.tmp`]);
  run(s, B, ["plan.json", `plan.json.123.${HEX}.tmp`]);
  const r = await pruneRuns(s, planOf(A, B));
  assert.deepEqual(r.refused, [{ name: A, why: "foreign" }]);
  assert.deepEqual(r.removed.map((x) => x.name), [B]);
  assert.deepEqual(readdirSync(join(s, "runs", A)).sort(), ["plan.json", `x.123.${HEX}.tmp`]);
});

test("a subfolder in a run folder is foreign; nothing in it or beside it is deleted", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A);
  put(s, `runs/${A}/sub/plan.json`);
  const r = await pruneRuns(s, planOf(A));
  assert.deepEqual(r, { removed: [], failed: [], refused: [{ name: A, why: "foreign" }] });
  assert.ok(existsSync(join(s, "runs", A, "plan.json")));
  assert.ok(existsSync(join(s, "runs", A, "sub", "plan.json")));
});

test("a planned name replaced by a link to an outside folder: refused as a link, nothing deleted through it", async () => {
  const s = tempDir("t3sm-tidy-");
  const outside = tempDir("t3sm-tidy-out-");
  put(outside, "plan.json");
  put(outside, "keep.txt");
  mkdirSync(join(s, "runs"), { recursive: true });
  symlinkSync(outside, join(s, "runs", A), LINK);
  run(s, B);
  const r = await pruneRuns(s, planOf(A, B));
  assert.deepEqual(r.refused, [{ name: A, why: "link" }]);
  assert.deepEqual(r.removed.map((x) => x.name), [B]);
  assert.deepEqual(readdirSync(outside).sort(), ["keep.txt", "plan.json"]);
  assert.equal(await realTidyFs.kind(join(s, "runs", A)), "link", "the link itself is left in place");
});

test("a planned name replaced by a link to an outside folder that looks like a run folder: its files survive", async () => {
  // Only own-named files in the target, so the link and real-path checks alone stand between it and deletion.
  const s = tempDir("t3sm-tidy-");
  const outside = tempDir("t3sm-tidy-out-");
  put(outside, "plan.json");
  put(outside, "plan.md");
  mkdirSync(join(s, "runs"), { recursive: true });
  symlinkSync(outside, join(s, "runs", A), LINK);
  const r = await pruneRuns(s, planOf(A));
  assert.deepEqual(r, { removed: [], failed: [], refused: [{ name: A, why: "link" }] });
  assert.deepEqual(readdirSync(outside).sort(), ["plan.json", "plan.md"]);
});

test("a link inside a run folder (any name, plan.json too) makes it foreign; the target is untouched", async () => {
  const s = tempDir("t3sm-tidy-");
  const outside = tempDir("t3sm-tidy-out-");
  put(outside, "plan.json");
  put(outside, "keep.txt");
  run(s, A, ["plan.md"]);
  symlinkSync(outside, join(s, "runs", A, "sub"), LINK);
  run(s, B, ["plan.md"]);
  symlinkSync(outside, join(s, "runs", B, "plan.json"), LINK);
  const r = await pruneRuns(s, planOf(A, B));
  assert.deepEqual(r, { removed: [], failed: [], refused: [{ name: A, why: "foreign" }, { name: B, why: "foreign" }] });
  assert.deepEqual(readdirSync(outside).sort(), ["keep.txt", "plan.json"]);
  assert.deepEqual(readdirSync(join(s, "runs", A)).sort(), ["plan.md", "sub"]);
  assert.deepEqual(readdirSync(join(s, "runs", B)).sort(), ["plan.json", "plan.md"]);
});

test("runs/ itself a link: every folder refused, nothing deleted in its target", async () => {
  const s = tempDir("t3sm-tidy-");
  const outside = tempDir("t3sm-tidy-out-");
  run(outside, A);
  run(outside, B);
  put(outside, "keep.txt");
  symlinkSync(join(outside, "runs"), join(s, "runs"), LINK);
  const r = await pruneRuns(s, planOf(A, B));
  assert.deepEqual(r, { removed: [], failed: [], refused: [{ name: A, why: "link" }, { name: B, why: "link" }] });
  assert.deepEqual(readdirSync(join(outside, "runs", A)).sort(), ["plan.json", "plan.md"]);
  assert.deepEqual(readdirSync(join(outside, "runs", B)).sort(), ["plan.json", "plan.md"]);
  assert.ok(existsSync(join(outside, "keep.txt")));
});

test("runs/ swapped for a link between two folders: the next folder resolves outside and is refused", async () => {
  const s = tempDir("t3sm-tidy-");
  const outside = tempDir("t3sm-tidy-out-");
  run(s, A);
  run(s, B);
  run(outside, B);
  put(outside, `runs/${B}/keep.txt`);
  const fs = withFs({
    rmdir: async (p) => {
      await realTidyFs.rmdir(p);
      if (p.endsWith(A)) { renameSync(join(s, "runs"), join(s, "runs-old")); symlinkSync(join(outside, "runs"), join(s, "runs"), LINK); }
    },
  });
  const r = await pruneRuns(s, planOf(A, B), { fs });
  assert.deepEqual(r.removed.map((x) => x.name), [A]);
  assert.deepEqual(r.refused, [{ name: B, why: "outside" }]);
  assert.deepEqual(readdirSync(join(outside, "runs", B)).sort(), ["keep.txt", "plan.json", "plan.md"]);
});

test("runs/ swapped for a link to a look-alike runs folder: the next folder's own-named files outside survive", async () => {
  const s = tempDir("t3sm-tidy-");
  const outside = tempDir("t3sm-tidy-out-");
  run(s, A);
  run(s, B);
  run(outside, B);
  const fs = withFs({
    rmdir: async (p) => {
      await realTidyFs.rmdir(p);
      if (p.endsWith(A)) { renameSync(join(s, "runs"), join(s, "runs-old")); symlinkSync(join(outside, "runs"), join(s, "runs"), LINK); }
    },
  });
  const r = await pruneRuns(s, planOf(A, B), { fs });
  assert.deepEqual(r, { removed: [{ name: A, bytes: 10 }], failed: [], refused: [{ name: B, why: "outside" }] });
  assert.deepEqual(readdirSync(join(outside, "runs", B)).sort(), ["plan.json", "plan.md"]);
});

test("runs/ whose real path is not <real state>/runs: every folder refused as outside", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A);
  const fs = withFs({ realpath: async (p) => (p === join(s, "runs") ? join(s, "elsewhere") : realTidyFs.realpath(p)) });
  const r = await pruneRuns(s, planOf(A), { fs });
  assert.deepEqual(r, { removed: [], failed: [], refused: [{ name: A, why: "outside" }] });
  assert.ok(existsSync(join(s, "runs", A, "plan.json")));
});

test("a run folder whose real path is not <real runs>/<name> is refused as outside", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A);
  const fs = withFs({ realpath: async (p) => (p === join(s, "runs", A) ? join(s, "runs", B) : realTidyFs.realpath(p)) });
  const r = await pruneRuns(s, planOf(A), { fs });
  assert.deepEqual(r.refused, [{ name: A, why: "outside" }]);
  assert.ok(existsSync(join(s, "runs", A, "plan.json")));
});

test("runs/ missing or a file: every folder refused as gone, nothing created", async () => {
  const s = tempDir("t3sm-tidy-");
  assert.deepEqual(await pruneRuns(s, planOf(A)), { removed: [], failed: [], refused: [{ name: A, why: "gone" }] });
  assert.deepEqual(readdirSync(s), []);
  assert.deepEqual(await pruneRuns(join(s, "nope"), planOf(A)), { removed: [], failed: [], refused: [{ name: A, why: "gone" }] });
  put(s, "runs");
  assert.deepEqual(await pruneRuns(s, planOf(A)), { removed: [], failed: [], refused: [{ name: A, why: "gone" }] });
});

test("a name that is not a run folder's is refused and never becomes a path", async () => {
  const s = tempDir("t3sm-tidy-");
  const outside = join(s, "outside");
  put(s, "outside/plan.json");
  put(s, "runs/notes/plan.json");
  run(s, A);
  const calls: string[] = [];
  const rec = (p: string): void => { calls.push(p); };
  const fs: TidyFs = {
    kind: async (p) => { rec(p); return realTidyFs.kind(p); },
    realpath: async (p) => { rec(p); return realTidyFs.realpath(p); },
    list: async (p) => { rec(p); return realTidyFs.list(p); },
    unlink: async (p) => { rec(p); return realTidyFs.unlink(p); },
    rmdir: async (p) => { rec(p); return realTidyFs.rmdir(p); },
  };
  const bad = ["notes", "../outside", "..", "", "20261301-120000-ab12", "20261001-120000-AA01", `${A}/..`];
  const r = await pruneRuns(s, planOf(...bad, A), { fs });
  assert.deepEqual(r.refused, bad.map((name) => ({ name, why: "not-run" })));
  assert.deepEqual(r.removed.map((x) => x.name), [A]);
  assert.ok(existsSync(join(outside, "plan.json")));
  assert.ok(existsSync(join(s, "runs", "notes", "plan.json")));
  const dirA = join(s, "runs", A);
  for (const c of calls) assert.ok(c === s || c === join(s, "runs") || c === dirA || join(c, "..") === dirA, c);
});

test("a name that is not a run folder's is refused as not-run even when runs/ is missing or a link", async () => {
  const s = tempDir("t3sm-tidy-");
  assert.deepEqual((await pruneRuns(s, planOf("notes", A, ".."))).refused, [
    { name: "notes", why: "not-run" }, { name: A, why: "gone" }, { name: "..", why: "not-run" },
  ]);
  const outside = tempDir("t3sm-tidy-out-");
  run(outside, A);
  symlinkSync(join(outside, "runs"), join(s, "runs"), LINK);
  assert.deepEqual((await pruneRuns(s, planOf("notes", A))).refused, [{ name: "notes", why: "not-run" }, { name: A, why: "link" }]);
  assert.deepEqual(readdirSync(join(outside, "runs", A)).sort(), ["plan.json", "plan.md"]);
});

test("a run folder swapped for a link between two unlinks: the rest of its files outside survive", async () => {
  const s = tempDir("t3sm-tidy-");
  const outside = tempDir("t3sm-tidy-out-");
  put(outside, "plan.md");
  run(s, A, ["plan.json", "plan.md"]);
  const dir = join(s, "runs", A);
  const fs = withFs({
    unlink: async (p) => {
      await realTidyFs.unlink(p);
      if (p === join(dir, "plan.json")) { renameSync(dir, join(s, "runs", "moved")); symlinkSync(outside, dir, LINK); }
    },
  });
  const r = await pruneRuns(s, planOf(A), { fs });
  assert.deepEqual(r, { removed: [], failed: [], refused: [{ name: A, why: "link", partial: true }] });
  assert.deepEqual(readdirSync(outside), ["plan.md"]);
  assert.equal(await realTidyFs.kind(dir), "link", "the link itself is left in place");
});

test("a run folder whose real path moves outside between two unlinks: no further unlink, no rmdir", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A, ["plan.json", "plan.md"]);
  const dir = join(s, "runs", A);
  let moved = false;
  const writes: string[] = [];
  const fs = withFs({
    realpath: async (p) => (moved && p === dir ? join(s, "elsewhere", A) : realTidyFs.realpath(p)),
    unlink: async (p) => { writes.push(p); await realTidyFs.unlink(p); moved = true; },
    rmdir: async (p) => { writes.push(p); return realTidyFs.rmdir(p); },
  });
  const r = await pruneRuns(s, planOf(A), { fs });
  assert.deepEqual(r, { removed: [], failed: [], refused: [{ name: A, why: "outside", partial: true }] });
  assert.deepEqual(writes, [join(dir, "plan.json")]);
  assert.deepEqual(readdirSync(dir), ["plan.md"]);
});

test("a run folder swapped for a link right before its rmdir: the link is not removed", async () => {
  const s = tempDir("t3sm-tidy-");
  const outside = tempDir("t3sm-tidy-out-");
  run(s, A, ["plan.json"]);
  const dir = join(s, "runs", A);
  const fs = withFs({
    unlink: async (p) => {
      await realTidyFs.unlink(p);
      renameSync(dir, join(s, "runs", "moved"));
      symlinkSync(outside, dir, LINK);
    },
  });
  const r = await pruneRuns(s, planOf(A), { fs });
  assert.deepEqual(r, { removed: [], failed: [], refused: [{ name: A, why: "link", partial: true }] });
  assert.equal(await realTidyFs.kind(dir), "link");
  assert.ok(existsSync(outside));
});

test("a file already gone when unlinked (ENOENT) counts as done: the folder is removed", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A, ["plan.json", "plan.md"]);
  const fs = withFs({
    unlink: async (p) => {
      await realTidyFs.unlink(p);
      if (p.endsWith("plan.md")) throw errno("ENOENT");
    },
  });
  assert.deepEqual(await pruneRuns(s, planOf(A), { fs }), { removed: [{ name: A, bytes: 10 }], failed: [], refused: [] });
  assert.equal(existsSync(join(s, "runs", A)), false);
});

test("a run folder that vanishes part-way (ENOENT from a re-check's realpath, files left) is refused as gone and partial, not failed", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A, ["plan.json", "plan.md"]);
  const dirA = join(s, "runs", A);
  let unlinked = false;
  const fs = withFs({
    realpath: async (p) => { if (unlinked && p === dirA) throw errno("ENOENT"); return realTidyFs.realpath(p); },
    unlink: async (p) => { await realTidyFs.unlink(p); if (p.startsWith(dirA)) unlinked = true; },
  });
  const r = await pruneRuns(s, planOf(A), { fs });
  assert.deepEqual(r, { removed: [], failed: [], refused: [{ name: A, why: "gone", partial: true }] });
});

test("a run folder that vanishes at the end, after tidy unlinked every file (ENOENT from rmdir, or gone at the last re-check), is removed", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A, ["plan.json", "plan.md"]);
  run(s, B, ["plan.json"]);
  const dirB = join(s, "runs", B);
  const fs = withFs({
    rmdir: async (p) => { if (p.endsWith(A)) { await realTidyFs.rmdir(p); throw errno("ENOENT"); } return realTidyFs.rmdir(p); },
    // Another process removes B's empty folder right after tidy unlinked its last file.
    unlink: async (p) => { await realTidyFs.unlink(p); if (p.startsWith(dirB)) rmdirSync(dirB); },
  });
  const r = await pruneRuns(s, planOf(A, B), { fs });
  assert.deepEqual(r, { removed: [{ name: A, bytes: 10 }, { name: B, bytes: 11 }], failed: [], refused: [] });
});

test("a planned folder gone before tidy unlinked anything of its own is refused as gone, never removed", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A, ["plan.json"]);
  const fs = withFs({ unlink: async (p) => { await realTidyFs.unlink(p); throw errno("ENOENT"); }, rmdir: async () => { throw errno("ENOENT"); } });
  assert.deepEqual(await pruneRuns(s, planOf(A), { fs }), { removed: [], failed: [], refused: [{ name: A, why: "gone" }] });
});

test("a state folder that is itself a link to a real folder still proves containment and deletes", async () => {
  const parent = tempDir("t3sm-tidy-");
  const real = join(parent, "real-state");
  run(real, A);
  run(real, B);
  const link = join(parent, "state-link");
  symlinkSync(real, link, LINK);
  const r = await pruneRuns(link, planOf(A));
  assert.deepEqual(r, { removed: [{ name: A, bytes: 10 }], failed: [], refused: [] });
  assert.equal(existsSync(join(real, "runs", A)), false);
  assert.deepEqual(readdirSync(join(real, "runs")), [B]);
});

test("unlink failing with EPERM in one folder: it is reported, the folders before and after still go", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A);
  run(s, B);
  run(s, C);
  const fs = withFs({ unlink: async (p) => { if (p.includes(B)) throw errno("EPERM"); return realTidyFs.unlink(p); } });
  const r = await pruneRuns(s, planOf(A, B, C), { fs });
  assert.deepEqual(r.failed, [{ name: B, code: "EPERM" }]);
  assert.deepEqual(r.removed.map((x) => x.name), [A, C]);
  assert.deepEqual(r.refused, []);
  assert.deepEqual(readdirSync(join(s, "runs", B)).sort(), ["plan.json", "plan.md"]);
});

test("a held-open file (EBUSY) part-way: the folder is reported; plan.json was already gone first", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A, ["plan.md", "plan.json"]);
  const fs = withFs({ unlink: async (p) => { if (p.endsWith("plan.md")) throw errno("EBUSY"); return realTidyFs.unlink(p); } });
  const r = await pruneRuns(s, planOf(A), { fs });
  assert.deepEqual(r, { removed: [], failed: [{ name: A, code: "EBUSY" }], refused: [] });
  assert.deepEqual(readdirSync(join(s, "runs", A)), ["plan.md"], "a half-deleted folder never looks like a complete plan");
});

test("rmdir failing with ENOTEMPTY (a file appeared): reported, the new file kept", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A);
  run(s, B);
  const fs = withFs({
    rmdir: async (p) => {
      if (p.endsWith(A)) put(s, `runs/${A}/late.txt`);
      return realTidyFs.rmdir(p);
    },
  });
  const r = await pruneRuns(s, planOf(A, B), { fs });
  assert.deepEqual(r.failed, [{ name: A, code: "ENOTEMPTY" }]);
  assert.deepEqual(r.removed.map((x) => x.name), [B]);
  assert.deepEqual(readdirSync(join(s, "runs", A)), ["late.txt"]);
});

test("rmdir failing with a fake ENOTEMPTY lands in failed with that code", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A);
  const fs = withFs({ rmdir: async () => { throw errno("ENOTEMPTY"); } });
  assert.deepEqual(await pruneRuns(s, planOf(A), { fs }), { removed: [], failed: [{ name: A, code: "ENOTEMPTY" }], refused: [] });
});

test("a folder that cannot be listed is reported with its code; an error with no code reads UNKNOWN", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A);
  run(s, B);
  const fs = withFs({
    list: async (p) => {
      if (p.endsWith(A)) throw errno("EACCES");
      if (p.endsWith(B)) throw new Error("no code");
      return realTidyFs.list(p);
    },
  });
  const r = await pruneRuns(s, planOf(A, B), { fs });
  assert.deepEqual(r.failed, [{ name: A, code: "EACCES" }, { name: B, code: "UNKNOWN" }]);
  assert.ok(existsSync(join(s, "runs", A, "plan.json")));
});

test("a planned folder already gone is refused as gone; the rest still go", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, B);
  const r = await pruneRuns(s, planOf(A, B));
  assert.deepEqual(r, { removed: [{ name: B, bytes: 11 }], failed: [], refused: [{ name: A, why: "gone" }] });
});

test("a run-shaped file in place of a folder is refused as not a real folder", async () => {
  const s = tempDir("t3sm-tidy-");
  put(s, `runs/${A}`);
  const r = await pruneRuns(s, planOf(A));
  assert.deepEqual(r.refused, [{ name: A, why: "link" }]);
  assert.ok(existsSync(join(s, "runs", A)));
});

test("plan.json is the first unlink of each folder, rmdir the last call, and no write names a path outside it", async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A, ["plan.html", "plan.md", `plan.md.7.${HEX}.tmp`, "plan.json"]);
  run(s, B, ["plan.json"]);
  run(s, C, ["plan.md"]);
  const calls: { op: string; path: string }[] = [];
  const fs: TidyFs = {
    kind: async (p) => { calls.push({ op: "kind", path: p }); return realTidyFs.kind(p); },
    realpath: async (p) => { calls.push({ op: "realpath", path: p }); return realTidyFs.realpath(p); },
    list: async (p) => { calls.push({ op: "list", path: p }); return realTidyFs.list(p); },
    unlink: async (p) => { calls.push({ op: "unlink", path: p }); return realTidyFs.unlink(p); },
    rmdir: async (p) => { calls.push({ op: "rmdir", path: p }); return realTidyFs.rmdir(p); },
  };
  const r = await pruneRuns(s, planOf(A, B, C), { fs });
  assert.deepEqual(r.removed.map((x) => x.name), [A, B, C]);
  for (const name of [A, B, C]) {
    const dir = join(s, "runs", name);
    const writes = calls.filter((c) => (c.op === "unlink" || c.op === "rmdir") && c.path.startsWith(dir));
    const unlinks = writes.filter((c) => c.op === "unlink").map((c) => c.path);
    if (name !== C) assert.equal(unlinks[0], join(dir, "plan.json"), name);
    for (const u of unlinks) assert.equal(join(u, ".."), dir, u);
    assert.deepEqual(writes.at(-1), { op: "rmdir", path: dir });
  }
  const dirs = [A, B, C].map((n) => join(s, "runs", n));
  for (const c of calls) {
    if (c.op === "unlink") assert.ok(dirs.includes(join(c.path, "..")), `${c.op} ${c.path}`);
    else if (c.op === "rmdir") assert.ok(dirs.includes(c.path), `${c.op} ${c.path}`);
    else assert.ok(c.path === s || c.path === join(s, "runs") || dirs.includes(c.path), `${c.op} ${c.path}`);
  }
  assert.equal(calls.filter((c) => c.op === "rmdir").length, 3);
});

test("realTidyFs: lstat kinds, a link (a junction on Windows) is a link in kind and in list, never followed", async () => {
  const s = tempDir("t3sm-tidy-");
  const outside = tempDir("t3sm-tidy-out-");
  put(outside, "keep.txt");
  put(s, "d/f.txt");
  symlinkSync(outside, join(s, "d", "lnk"), LINK);
  assert.equal(await realTidyFs.kind(join(s, "d")), "dir");
  assert.equal(await realTidyFs.kind(join(s, "d", "f.txt")), "file");
  assert.equal(await realTidyFs.kind(join(s, "d", "lnk")), "link");
  assert.equal(await realTidyFs.kind(join(s, "nope")), "missing");
  assert.equal(await realTidyFs.kind(join(s, "d", "f.txt", "under")), "missing");
  const listed = (await realTidyFs.list(join(s, "d"))).sort((a, b) => (a.name < b.name ? -1 : 1));
  assert.deepEqual(listed, [{ name: "f.txt", kind: "file" }, { name: "lnk", kind: "link" }]);
});

test("Windows: a state path in other letter case still proves containment and deletes", { skip: process.platform !== "win32" }, async () => {
  const s = tempDir("t3sm-tidy-");
  run(s, A);
  const upper = s.toUpperCase();
  assert.notEqual(upper, s);
  const r = await pruneRuns(upper, planOf(A), { platform: "win32" });
  assert.deepEqual(r, { removed: [{ name: A, bytes: 10 }], failed: [], refused: [] });
  assert.equal(existsSync(join(s, "runs", A)), false);
});

/** The 8.3 short form of a path, or null when the volume keeps none. */
function shortPath(p: string): string | null {
  const r = spawnSync(system32(process.env, "cmd.exe"), ["/d", "/c", `for %I in ("${p}") do @echo %~sI`], {
    encoding: "utf8", windowsVerbatimArguments: true, windowsHide: true,
  });
  const out = r.status === 0 ? r.stdout.trim() : "";
  return out !== "" && out.toLowerCase() !== p.toLowerCase() ? out : null;
}

test("Windows: a state path given in its 8.3 short form still proves containment and deletes", { skip: process.platform !== "win32" }, async (t) => {
  const parent = tempDir("t3sm-tidy-");
  const s = join(parent, "a-long-state-folder-name");
  run(s, A);
  const short = shortPath(s);
  if (short === null) { t.skip("this volume keeps no 8.3 names"); return; }
  assert.match(short, /~\d/);
  const r = await pruneRuns(short, planOf(A), { platform: "win32" });
  assert.deepEqual(r, { removed: [{ name: A, bytes: 10 }], failed: [], refused: [] });
  assert.equal(existsSync(join(s, "runs", A)), false);
});
