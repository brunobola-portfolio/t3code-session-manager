// The state folder's size by part: what journal, backups, runs, cache, logs and t3-sessions.json each take.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../tempDir.ts";
import { MB, folderBytes, measureState, realSizeFs, type SizeEntry, type SizeFs } from "../../src/core/stateSize.ts";

const ZERO = { total: 0, journal: 0, backups: 0, runs: 0, cache: 0, logs: 0, t3Sessions: 0, other: 0 };

function put(dir: string, rel: string, bytes: number): void {
  const p = join(dir, ...rel.split("/"));
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, Buffer.alloc(bytes, 97));
}

test("measureState: every part and the total are exact", async () => {
  const s = tempDir("t3sm-size-");
  put(s, "journal.jsonl", 3);
  put(s, "journal.20261101-120000-ab12.bak.jsonl", 5);
  put(s, "runs/r/plan.md", 7);
  put(s, "runs/r/plan.json", 11);
  put(s, "cache/x.json", 13);
  put(s, "logs/sync.log", 17);
  put(s, "t3-sessions.json", 19);
  put(s, "config.json", 23);
  put(s, "other-dir/f.txt", 29);
  assert.deepEqual(await measureState(s), { total: 3 + 5 + 18 + 13 + 17 + 19 + 23 + 29, journal: 3, backups: 5, runs: 18, cache: 13, logs: 17, t3Sessions: 19, other: 52 });
});

test("measureState: journal.jsonl alone is the journal, only journal.<id>.bak.jsonl is a backup", async () => {
  const s = tempDir("t3sm-size-");
  put(s, "journal.jsonl", 2);
  put(s, "journal.bak.jsonl", 4); // no id between the dots: not a backup
  put(s, "journal.x.bak.jsonl", 8);
  const m = await measureState(s);
  assert.equal(m.journal, 2);
  assert.equal(m.backups, 8);
  assert.equal(m.other, 4);
});

test("measureState: a missing or an empty state folder is all zeros, and nothing is created", async () => {
  const root = tempDir("t3sm-size-");
  const missing = join(root, "nope");
  assert.deepEqual(await measureState(missing), ZERO);
  const empty = join(root, "empty");
  mkdirSync(empty);
  assert.deepEqual(await measureState(empty), ZERO);
  assert.deepEqual(await measureState(join(missing, "a", "b")), ZERO);
  assert.deepEqual((await realSizeFs.list(missing)), []);
});

test("measureState: a state path that is a file (ENOTDIR on its children) is all zeros", async () => {
  const root = tempDir("t3sm-size-");
  put(root, "f", 4);
  assert.deepEqual(await measureState(join(root, "f", "child")), ZERO);
});

test("measureState: a link inside cache/ counts 0 and is never followed", async () => {
  const s = tempDir("t3sm-size-");
  const outside = tempDir("t3sm-size-out-");
  put(outside, "big.bin", MB);
  put(s, "cache/x.json", 10);
  symlinkSync(outside, join(s, "cache", "lnk"), process.platform === "win32" ? "junction" : "dir");
  const m = await measureState(s);
  assert.equal(m.cache, 10);
  assert.equal(m.total, 10);
  assert.equal(await folderBytes(join(s, "cache")), 10);
  const kinds = (await realSizeFs.list(join(s, "cache"))).map((e) => `${e.name}:${e.kind}:${e.size}`).sort();
  assert.deepEqual(kinds, ["lnk:link:0", "x.json:file:10"]);
});

test("measureState: a link at the top of the state folder counts 0 as well", async () => {
  const s = tempDir("t3sm-size-");
  const outside = tempDir("t3sm-size-out-");
  put(outside, "big.bin", MB);
  symlinkSync(outside, join(s, "runs"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(await measureState(s), ZERO);
});

function fake(tree: Record<string, SizeEntry[]>, calls: string[] = []): SizeFs {
  return { list: async (dir) => { calls.push(dir); return tree[dir] ?? []; } };
}

test("measureState: a 6 GB file entry gives an exact total (no 32-bit overflow)", async () => {
  const six = 6 * 2 ** 30;
  const fs = fake({ "/s": [{ name: "journal.jsonl", kind: "file", size: six }, { name: "cache", kind: "dir", size: 0 }], [join("/s", "cache")]: [{ name: "a.json", kind: "file", size: six }] });
  assert.deepEqual(await measureState("/s", fs), { ...ZERO, total: 2 * six, journal: six, cache: six });
});

test("measureState: a folder named like a part but that is a file, and kinds other than file and dir, are handled", async () => {
  const fs = fake({ "/s": [
    { name: "runs", kind: "file", size: 5 },
    { name: "logs", kind: "link", size: 0 },
    { name: "weird", kind: "other", size: 0 },
    { name: "t3-sessions.json", kind: "dir", size: 0 },
  ], [join("/s", "t3-sessions.json")]: [{ name: "inner", kind: "file", size: 9 }] });
  assert.deepEqual(await measureState("/s", fs), { ...ZERO, total: 14, runs: 0, other: 14 });
});

test("folderBytes: sums every file below, links count 0, skip drops a path and what is under it", async () => {
  const fs = fake({
    "/d": [{ name: "a", kind: "file", size: 1 }, { name: "sub", kind: "dir", size: 0 }, { name: "l", kind: "link", size: 0 }, { name: "keep", kind: "dir", size: 0 }],
    [join("/d", "sub")]: [{ name: "b", kind: "file", size: 2 }, { name: "deeper", kind: "dir", size: 0 }],
    [join("/d", "sub", "deeper")]: [{ name: "c", kind: "file", size: 4 }],
    [join("/d", "keep")]: [{ name: "z", kind: "file", size: 100 }],
    [join("/d", "l")]: [{ name: "never", kind: "file", size: 1000 }],
  });
  assert.equal(await folderBytes("/d", fs), 1 + 2 + 4 + 100);
  assert.equal(await folderBytes("/d", fs, (p) => p === join("/d", "keep")), 1 + 2 + 4);
  assert.equal(await folderBytes("/d", fs, (p) => p === join("/d", "sub", "deeper")), 1 + 2 + 100);
});

test("an error other than a missing folder is thrown", async () => {
  const fs: SizeFs = { list: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } };
  await assert.rejects(measureState("/s", fs), /denied/);
  await assert.rejects(folderBytes("/s", fs), /denied/);
});
