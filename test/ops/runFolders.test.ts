// Run folders under <state>/runs: which names are run ids, which folders hold only t3sm's own files, and links never
// followed (spec 2026-12-06, part 3.1). Read-only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../tempDir.ts";
import { newRunId } from "../../src/core/journal.ts";
import { realSizeFs, type SizeFs } from "../../src/core/stateSize.ts";
import { TMP_LEFTOVER_RE } from "../../src/ops/tmpLeftovers.ts";
import { RUN_FILES, RUN_FOLDER_RE, RUN_TMP_RE, isOwnRunFile, isRunFolderName, latestPlan, readRunFolders, runIdTime, type RunFolder } from "../../src/ops/runFolders.ts";
import { latestPlan as latestPlanFromApply } from "../../src/cli/commands/apply.ts";
import { runIdTime as runIdTimeFromStatus } from "../../src/cli/commands/status.ts";

function put(dir: string, rel: string, bytes: number): void {
  const p = join(dir, ...rel.split("/"));
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, Buffer.alloc(bytes, 97));
}

const LINK = process.platform === "win32" ? "junction" : "dir";

/** A folder without its newest file time (real files carry the wall clock's; the test below pins it). */
const noTime = ({ newestMtimeMs: _, ...f }: RunFolder): Omit<RunFolder, "newestMtimeMs"> => f;

function recording(calls: string[]): SizeFs {
  return { list: async (dir) => { calls.push(dir); return realSizeFs.list(dir); } };
}

test("isRunFolderName: every newRunId output is a run folder name", () => {
  for (const iso of ["2026-12-06T12:00:00Z", "2024-02-29T23:59:59Z", "2000-01-01T00:00:00Z", "2099-12-31T23:59:59Z"]) {
    for (let k = 0; k < 20; k++) {
      const id = newRunId(new Date(iso));
      assert.ok(RUN_FOLDER_RE.test(id), id);
      assert.equal(isRunFolderName(id), true, id);
    }
  }
});

test("isRunFolderName: near misses, impossible dates, odd characters and suffixes are not", () => {
  for (const n of [
    "20261301-120000-ab12", // month 13
    "20260231-120000-ab12", // 31 February
    "20261101-250000-ab12", // hour 25
    "20261101-120000-AB12", // upper-case hex
    "x20261101-120000-ab12",
    "20261101-120000-ab12 ",
    " 20261101-120000-ab12",
    "20261101-120000-ab12\n",
    "ção",
    "a b",
    "20261101-120000-ab12.old",
    "20261101-120000-ab1",
    "20261101-120000-ab12g",
    "",
  ]) assert.equal(isRunFolderName(n), false, JSON.stringify(n));
});

test("isOwnRunFile: plan.md, plan.html, plan.json and temp leftovers only", () => {
  assert.deepEqual([...RUN_FILES].sort(), ["plan.html", "plan.json", "plan.md"]);
  for (const n of ["plan.md", "plan.html", "plan.json", "plan.json.1234.0123456789ab.tmp"]) assert.equal(isOwnRunFile(n), true, n);
  for (const n of ["notes.txt", "PLAN.JSON", "plan.json.bak", "plan.json.tmp", "plan.md "]) assert.equal(isOwnRunFile(n), false, n);
});

test("isOwnRunFile: a temp leftover counts only when it is one of plan.md, plan.html or plan.json's", () => {
  assert.equal(RUN_TMP_RE.source, String.raw`^plan\.(md|html|json)\.\d+\.[0-9a-f]{12}\.tmp$`);
  for (const n of ["plan.md.1.0123456789ab.tmp", "plan.html.42.0123456789ab.tmp", "plan.json.123.0123456789ab.tmp"]) assert.equal(isOwnRunFile(n), true, n);
  for (const n of [
    "x.123.0123456789ab.tmp", // what doctor's TMP_LEFTOVER_RE still calls a leftover, anywhere in the state folder
    "x.1.0123456789ab.tmp",
    "notes.txt.123.0123456789ab.tmp",
    "plan.txt.123.0123456789ab.tmp",
    "plan.json.x.0123456789ab.tmp",
    "plan.json.123.0123456789AB.tmp",
    "plan.json.123.0123456789a.tmp",
    "xplan.json.123.0123456789ab.tmp",
    "plan.json.123.0123456789ab.tmp.old",
  ]) assert.equal(isOwnRunFile(n), false, n);
  // Doctor's rule is not narrowed: it still finds any atomic write's leftover.
  assert.equal(TMP_LEFTOVER_RE.test("x.123.0123456789ab.tmp"), true);
});

test("readRunFolders: a temp leftover of another name makes the folder foreign; plan.json's stays own", async () => {
  const s = tempDir("t3sm-runs-");
  put(s, "runs/20261101-120000-aa01/plan.json", 7);
  put(s, "runs/20261101-120000-aa01/x.123.0123456789ab.tmp", 5);
  put(s, "runs/20261102-120000-aa02/plan.json", 7);
  put(s, "runs/20261102-120000-aa02/plan.json.123.0123456789ab.tmp", 5);
  const inv = await readRunFolders(s);
  assert.deepEqual(inv.folders.map(noTime), [
    { name: "20261101-120000-aa01", bytes: 12, hasPlan: true, kind: "foreign" },
    { name: "20261102-120000-aa02", bytes: 12, hasPlan: true, kind: "own" },
  ]);
});

test("runIdTime and latestPlan moved: the old homes re-export the same functions", () => {
  assert.equal(latestPlanFromApply, latestPlan);
  assert.equal(runIdTimeFromStatus, runIdTime);
  assert.equal(runIdTime("20261206-120000-ab12"), Date.parse("2026-12-06T12:00:00Z"));
  assert.equal(runIdTime("nope"), null);
});

test("readRunFolders: own, foreign (another file, a subfolder) and others, with bytes and hasPlan", async () => {
  const s = tempDir("t3sm-runs-");
  put(s, "runs/20261101-120000-aa01/plan.md", 3);
  put(s, "runs/20261101-120000-aa01/plan.html", 5);
  put(s, "runs/20261101-120000-aa01/plan.json", 7);
  put(s, "runs/20261102-120000-aa02/plan.md", 11);
  put(s, "runs/20261102-120000-aa02/plan.md.42.0123456789ab.tmp", 13);
  put(s, "runs/20261103-120000-aa03/plan.json", 1);
  put(s, "runs/20261103-120000-aa03/notes.txt", 2);
  put(s, "runs/20261104-120000-aa04/plan.md", 4);
  put(s, "runs/20261104-120000-aa04/sub/x.txt", 100);
  put(s, "runs/20261105-120000-aa05/plan.json/inner", 50); // plan.json of another kind still counts for hasPlan
  put(s, "runs/notes/plan.json", 1);
  put(s, "runs/20261301-120000-ab12/plan.json", 1);
  put(s, "runs/loose.txt", 1);
  const calls: string[] = [];
  const inv = await readRunFolders(s, recording(calls));
  assert.equal(inv.runsDir, "ok");
  assert.equal(inv.others, 3);
  assert.deepEqual(inv.folders.map(noTime), [
    { name: "20261101-120000-aa01", bytes: 15, hasPlan: true, kind: "own" },
    { name: "20261102-120000-aa02", bytes: 24, hasPlan: false, kind: "own" },
    { name: "20261103-120000-aa03", bytes: 3, hasPlan: true, kind: "foreign" },
    { name: "20261104-120000-aa04", bytes: 4, hasPlan: false, kind: "foreign" },
    { name: "20261105-120000-aa05", bytes: 0, hasPlan: true, kind: "foreign" },
  ]);
  // One level only: never into a subfolder, never into a folder that is not run-shaped.
  assert.ok(!calls.includes(join(s, "runs", "20261104-120000-aa04", "sub")));
  assert.ok(!calls.includes(join(s, "runs", "notes")));
  assert.ok(!calls.includes(join(s, "runs", "20261301-120000-ab12")));
});

test("readRunFolders: a run-shaped link is `link`, never listed, its target never read", async () => {
  const s = tempDir("t3sm-runs-");
  const outside = tempDir("t3sm-runs-out-");
  put(outside, "plan.json", 1000);
  put(s, "runs/20261101-120000-aa01/plan.json", 7);
  mkdirSync(join(s, "runs"), { recursive: true });
  symlinkSync(outside, join(s, "runs", "20261102-120000-aa02"), LINK);
  put(s, "runs/20261103-120000-aa03", 9); // a run-shaped file is not a real folder either
  const calls: string[] = [];
  const inv = await readRunFolders(s, recording(calls));
  assert.equal(inv.runsDir, "ok");
  assert.deepEqual(inv.folders.map(noTime), [
    { name: "20261101-120000-aa01", bytes: 7, hasPlan: true, kind: "own" },
    { name: "20261102-120000-aa02", bytes: 0, hasPlan: false, kind: "link" },
    { name: "20261103-120000-aa03", bytes: 0, hasPlan: false, kind: "link" },
  ]);
  assert.ok(!calls.includes(join(s, "runs", "20261102-120000-aa02")), "the link itself is never listed");
  assert.ok(!calls.includes(outside), "its target is never listed");
  assert.ok(!calls.includes(join(s, "runs", "20261103-120000-aa03")));
});

test("readRunFolders: runs/ itself a link is `link` and is never listed", async () => {
  const s = tempDir("t3sm-runs-");
  const outside = tempDir("t3sm-runs-out-");
  put(outside, "20261101-120000-aa01/plan.json", 1000);
  symlinkSync(outside, join(s, "runs"), LINK);
  const calls: string[] = [];
  const inv = await readRunFolders(s, recording(calls));
  assert.deepEqual(inv, { runsDir: "link", folders: [], others: 0 });
  assert.ok(!calls.includes(join(s, "runs")));
  assert.ok(!calls.some((c) => c.startsWith(outside)));
});

test("readRunFolders: a missing runs/ or state folder is `missing`, no throw, nothing created", async () => {
  const s = tempDir("t3sm-runs-");
  assert.deepEqual(await readRunFolders(s), { runsDir: "missing", folders: [], others: 0 });
  assert.deepEqual(await readRunFolders(join(s, "nope")), { runsDir: "missing", folders: [], others: 0 });
  assert.deepEqual(await realSizeFs.list(s), []);
});

test("readRunFolders: runs that is a file is `missing`", async () => {
  const s = tempDir("t3sm-runs-");
  put(s, "runs", 3);
  assert.deepEqual(await readRunFolders(s), { runsDir: "missing", folders: [], others: 0 });
});

test("readRunFolders: newestMtimeMs is the newest time of the files directly inside; null for a link or an empty folder", async () => {
  const s = tempDir("t3sm-runs-");
  const outside = tempDir("t3sm-runs-out-");
  put(s, "runs/20261101-120000-aa01/plan.json", 7);
  put(s, "runs/20261101-120000-aa01/plan.md", 3);
  put(s, "runs/20261101-120000-aa01/plan.md.42.0123456789ab.tmp", 1);
  utimesSync(join(s, "runs/20261101-120000-aa01/plan.json"), 1_700_000_000, 1_700_000_000);
  utimesSync(join(s, "runs/20261101-120000-aa01/plan.md"), 1_700_000_000, 1_700_000_100);
  utimesSync(join(s, "runs/20261101-120000-aa01/plan.md.42.0123456789ab.tmp"), 1_700_000_000, 1_700_000_300); // a temp file counts too
  mkdirSync(join(s, "runs/20261102-120000-aa02"), { recursive: true });
  symlinkSync(outside, join(s, "runs", "20261103-120000-aa03"), LINK);
  const inv = await readRunFolders(s);
  assert.deepEqual(inv.folders.map((f) => [f.name, f.newestMtimeMs]), [
    ["20261101-120000-aa01", 1_700_000_300_000],
    ["20261102-120000-aa02", null],
    ["20261103-120000-aa03", null],
  ]);
  const listed = await realSizeFs.list(join(s, "runs/20261101-120000-aa01"));
  assert.equal(listed.find((e) => e.name === "plan.md")!.mtimeMs, 1_700_000_100_000);
});
