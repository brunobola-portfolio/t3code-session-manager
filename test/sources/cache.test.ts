import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "../tempDir.ts";
import { MB } from "../../src/core/stateSize.ts";
import {
  CACHE_CEILING_BYTES, CACHE_FILE_FLOOR_BYTES, createDiscoveryCache, readCacheEviction, type DiscoveryCache,
} from "../../src/sources/cache.ts";

interface R { pad: string }
const isR = (v: unknown): v is R => v !== null && typeof v === "object" && typeof (v as { pad?: unknown }).pad === "string";
const NOW = Date.parse("2026-12-06T10:00:00Z");
const OLD = new Date("2026-01-02T00:00:00Z");
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const result = (i: number): R => ({ pad: `r${i}-${"x".repeat(150)}` });

interface Item { path: string; size: number; mtimeMs: number; result: R }
/** 20 synthetic transcripts: insertion order is not age order, two share an mtime (the path breaks the tie), one path is non-ASCII. */
function items(): Item[] {
  const out: Item[] = [];
  const order = [7, 3, 15, 0, 11, 19, 4, 8, 1, 13, 16, 2, 9, 18, 5, 12, 6, 17, 10, 14];
  for (const i of order) {
    const name = i === 5 ? "ação-é" : `s${String(i).padStart(2, "0")}`;
    out.push({ path: `C:/work/demo/${name}.jsonl`, size: 100 + i, mtimeMs: 1_000_000 + (i === 4 ? 3 : i) * 1000, result: result(i) });
  }
  return out;
}

/** What an adapter does on a pass: a hit is set again with the cached result, a miss with a fresh scan. */
function fill(c: DiscoveryCache<R>, list: Item[]): void {
  for (const x of list) c.set(x.path, x.size, x.mtimeMs, c.get(x.path, x.size, x.mtimeMs) ?? { ...x.result });
}
const entriesOf = (list: Item[]): Record<string, { size: number; mtimeMs: number; result: R }> =>
  Object.fromEntries(list.map((x) => [x.path, { size: x.size, mtimeMs: x.mtimeMs, result: x.result }]));
const byAge = (a: Item, b: Item): number => a.mtimeMs - b.mtimeMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

test("the defaults: 50 MB ceiling, 8 MB floor", () => {
  assert.equal(CACHE_CEILING_BYTES, 50 * MB);
  assert.equal(CACHE_FILE_FLOOR_BYTES, 8 * MB);
});

test("under the ceiling the file is today's format, and an idle pass writes nothing and measures nothing", async () => {
  const dir = tempDir("t3sm-cache-");
  const file = join(dir, "claude-discovery.json");
  let measured = 0;
  const opts = { ceilingBytes: 100_000, floorBytes: 1000, otherBytes: async () => { measured++; return 0; }, now: () => NOW };
  const list = items();
  const c = createDiscoveryCache<R>(file, 3, isR, opts);
  await c.load();
  fill(c, list);
  await c.save();
  assert.equal(await readFile(file, "utf8"), JSON.stringify({ version: 3, entries: entriesOf(list) }));

  await utimes(file, OLD, OLD);
  measured = 0;
  const again = createDiscoveryCache<R>(file, 3, isR, opts);
  await again.load();
  for (const x of list) assert.deepEqual(again.get(x.path, x.size, x.mtimeMs), x.result);
  fill(again, list);
  await again.save();
  assert.equal((await stat(file)).mtimeMs, OLD.getTime(), "idle pass: no write");
  assert.equal(measured, 0, "idle pass: no measurement");
});

test("over the budget: the oldest entries go (mtime, then path), the file fits, evicted says how many and when", async () => {
  const dir = tempDir("t3sm-cache-");
  const file = join(dir, "codex-discovery.json");
  const list = items();
  const budget = 2500;
  const c = createDiscoveryCache<R>(file, 1, isR, { ceilingBytes: budget + 700, floorBytes: 500, otherBytes: async () => 700, now: () => NOW });
  await c.load();
  fill(c, list);
  await c.save();
  const text = await readFile(file, "utf8");
  assert.ok(bytes(text) <= budget, `${bytes(text)} <= ${budget}`);
  const j = JSON.parse(text) as { version: number; entries: Record<string, unknown>; evicted?: { at: string; entries: number } };
  assert.equal(j.version, 1);
  const kept = Object.keys(j.entries);
  const sorted = [...list].sort(byAge);
  const dropped = sorted.slice(0, list.length - kept.length);
  assert.ok(dropped.length > 0 && kept.length > 0);
  assert.deepEqual(new Set(kept), new Set(sorted.slice(dropped.length).map((x) => x.path)), "exactly the oldest went");
  assert.deepEqual(kept, list.filter((x) => kept.includes(x.path)).map((x) => x.path), "kept in insertion order");
  assert.deepEqual(j.evicted, { at: new Date(NOW).toISOString(), entries: dropped.length });
  // The fewest that fit: putting back the youngest dropped entry would not.
  const back = list.filter((x) => kept.includes(x.path) || x.path === dropped.at(-1)!.path);
  const bigger = JSON.stringify({ version: 1, evicted: { at: new Date(NOW).toISOString(), entries: dropped.length - 1 }, entries: entriesOf(back) });
  assert.ok(bytes(bigger) > budget);
});

test("two entries with the same mtime leave in path order, whatever the insertion order", async () => {
  const dir = tempDir("t3sm-cache-");
  const file = join(dir, "claude-discovery.json");
  const mk = (name: string, mtimeMs: number): Item => ({ path: `C:/work/demo/${name}.jsonl`, size: 10, mtimeMs, result: result(1) });
  const [b, a, c] = [mk("b", 5000), mk("a", 5000), mk("c", 9000)];
  const at = new Date(NOW).toISOString();
  const budget = bytes(JSON.stringify({ version: 1, evicted: { at, entries: 1 }, entries: entriesOf([b, c]) }));
  const cache = createDiscoveryCache<R>(file, 1, isR, { ceilingBytes: budget, floorBytes: 10, otherBytes: async () => 0, now: () => NOW });
  await cache.load();
  fill(cache, [b, a, c]);
  await cache.save();
  const j = JSON.parse(await readFile(file, "utf8")) as { entries: Record<string, unknown> };
  assert.deepEqual(Object.keys(j.entries), [b.path, c.path]);
});

test("sizes are UTF-8 bytes, not characters", async () => {
  const dir = tempDir("t3sm-cache-");
  const file = join(dir, "claude-discovery.json");
  const list: Item[] = [
    { path: "C:/work/demo/a.jsonl", size: 1, mtimeMs: 1000, result: result(1) },
    { path: "C:/work/demo/ação-é.jsonl", size: 2, mtimeMs: 2000, result: result(2) },
  ];
  const full = JSON.stringify({ version: 1, entries: entriesOf(list) });
  assert.ok(bytes(full) >= full.length + 3);
  const budget = bytes(full) - 1; // a character count would say it fits
  const cache = createDiscoveryCache<R>(file, 1, isR, { ceilingBytes: budget, floorBytes: 10, otherBytes: async () => 0, now: () => NOW });
  await cache.load();
  fill(cache, list);
  await cache.save();
  const text = await readFile(file, "utf8");
  assert.ok(bytes(text) <= budget);
  assert.deepEqual(Object.keys((JSON.parse(text) as { entries: object }).entries), [list[1]!.path]);
});

test("the next pass that fits clears evicted; a dropped entry is a miss, rebuilt by reading", async () => {
  const dir = tempDir("t3sm-cache-");
  const file = join(dir, "pi-discovery.json");
  const list = items();
  const tight = { ceilingBytes: 2500, floorBytes: 500, otherBytes: async () => 0, now: () => NOW };
  const c = createDiscoveryCache<R>(file, 1, isR, tight);
  await c.load();
  fill(c, list);
  await c.save();
  const first = JSON.parse(await readFile(file, "utf8")) as { entries: Record<string, unknown> };
  const kept = list.filter((x) => first.entries[x.path] !== undefined);
  const gone = list.filter((x) => first.entries[x.path] === undefined);
  assert.ok(gone.length > 0);

  // Same entries as on disk, but the file carries `evicted`: a fitting pass rewrites it without.
  const roomy = { ...tight, ceilingBytes: 100_000 };
  const same = createDiscoveryCache<R>(file, 1, isR, roomy);
  await same.load();
  fill(same, kept);
  await same.save();
  assert.equal(await readFile(file, "utf8"), JSON.stringify({ version: 1, entries: entriesOf(kept) }));

  // A dropped transcript is a cache miss; the rescan sets it again and it is saved.
  const next = createDiscoveryCache<R>(file, 1, isR, roomy);
  await next.load();
  for (const x of gone) assert.equal(next.get(x.path, x.size, x.mtimeMs), undefined);
  for (const x of kept) assert.deepEqual(next.get(x.path, x.size, x.mtimeMs), x.result);
  fill(next, list);
  await next.save();
  const all = JSON.parse(await readFile(file, "utf8")) as { entries: Record<string, unknown>; evicted?: unknown };
  assert.equal(Object.keys(all.entries).length, list.length);
  assert.equal(all.evicted, undefined);
});

test("other files larger than the ceiling: the budget is the floor, never an empty cache", async () => {
  const dir = tempDir("t3sm-cache-");
  const file = join(dir, "claude-discovery.json");
  const list = items();
  const floor = 1200;
  const c = createDiscoveryCache<R>(file, 1, isR, { ceilingBytes: 2000, floorBytes: floor, otherBytes: async () => 10_000, now: () => NOW });
  await c.load();
  fill(c, list);
  await c.save();
  const text = await readFile(file, "utf8");
  const j = JSON.parse(text) as { entries: Record<string, unknown> };
  const largest = Math.max(...list.map((x) => bytes(`${JSON.stringify(x.path)}:${JSON.stringify(entriesOf([x])[x.path])},`)));
  assert.ok(bytes(text) <= floor);
  assert.ok(bytes(text) > floor - largest, "filled up to the floor");
  assert.ok(Object.keys(j.entries).length > 0);
});

test("one entry larger than the whole budget is kept (the newest), never an empty cache", async () => {
  const dir = tempDir("t3sm-cache-");
  const file = join(dir, "claude-discovery.json");
  const list = items().slice(0, 3);
  const c = createDiscoveryCache<R>(file, 1, isR, { ceilingBytes: 50, floorBytes: 10, otherBytes: async () => 0, now: () => NOW });
  await c.load();
  fill(c, list);
  await c.save();
  const j = JSON.parse(await readFile(file, "utf8")) as { entries: Record<string, unknown>; evicted: { entries: number } };
  const newest = [...list].sort(byAge).at(-1)!;
  assert.deepEqual(Object.keys(j.entries), [newest.path]);
  assert.equal(j.evicted.entries, 2);
});

test("a measurement error degrades to a write without eviction; the save does not throw", async () => {
  const dir = tempDir("t3sm-cache-");
  const file = join(dir, "claude-discovery.json");
  const list = items();
  const c = createDiscoveryCache<R>(file, 1, isR, {
    ceilingBytes: 2000, floorBytes: 500, otherBytes: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }, now: () => NOW,
  });
  await c.load();
  fill(c, list);
  await c.save();
  assert.equal(await readFile(file, "utf8"), JSON.stringify({ version: 1, entries: entriesOf(list) }));
});

test("an old-version file loads empty and one with a bad evicted loads its entries, then is rewritten without it", async () => {
  const dir = tempDir("t3sm-cache-");
  const file = join(dir, "claude-discovery.json");
  const list = items().slice(0, 4);
  await writeFile(file, JSON.stringify({ version: 1, entries: entriesOf(list) }));
  const v2 = createDiscoveryCache<R>(file, 2, isR, { otherBytes: async () => 0 });
  await v2.load();
  assert.equal(v2.get(list[0]!.path, list[0]!.size, list[0]!.mtimeMs), undefined);

  await writeFile(file, JSON.stringify({ version: 1, entries: entriesOf(list), evicted: "x" }));
  const c = createDiscoveryCache<R>(file, 1, isR, { otherBytes: async () => 0 });
  await c.load();
  for (const x of list) assert.deepEqual(c.get(x.path, x.size, x.mtimeMs), x.result);
  fill(c, list);
  await c.save();
  assert.equal(await readFile(file, "utf8"), JSON.stringify({ version: 1, entries: entriesOf(list) }));
  assert.equal(await readCacheEviction(dir), null);
});

test("readCacheEviction: the newest valid record across the discovery files; none reads as null; never throws", async () => {
  const dir = tempDir("t3sm-cache-");
  assert.equal(await readCacheEviction(join(dir, "missing")), null);
  assert.equal(await readCacheEviction(dir), null);
  await writeFile(join(dir, "claude-discovery.json"), JSON.stringify({ version: 1, evicted: { at: "2026-12-05T08:00:00.000Z", entries: 4 }, entries: {} }));
  await writeFile(join(dir, "codex-discovery.json"), JSON.stringify({ version: 1, evicted: { at: "2026-12-06T09:00:00.000Z", entries: 7 }, entries: {} }));
  await writeFile(join(dir, "pi-discovery.json"), "{not json");
  await writeFile(join(dir, "follow.json"), JSON.stringify({ evicted: { at: "2026-12-07T00:00:00.000Z", entries: 1 } }));
  await writeFile(join(dir, "x-discovery.json"), JSON.stringify({ evicted: { at: "2026-12-08T00:00:00.000Z", entries: -1 } }));
  await writeFile(join(dir, "y-discovery.json"), JSON.stringify({ evicted: { at: "soon", entries: 2 } }));
  await writeFile(join(dir, "z-discovery.json"), JSON.stringify({ evicted: { at: "2026-12-09T00:00:00.000Z", entries: 1.5 } }));
  await writeFile(join(dir, "n-discovery.json"), "null");
  assert.deepEqual(await readCacheEviction(dir), { at: "2026-12-06T09:00:00.000Z", entries: 7 });
});

test("follow.json, merge.json and the OpenCode snapshot count against the budget and are never touched", async () => {
  const state = tempDir("t3sm-cache-");
  const dir = join(state, "cache");
  await mkdir(join(dir, "opencode", "tmp"), { recursive: true });
  const siblings: Record<string, Buffer> = {
    "follow.json": Buffer.from(JSON.stringify({ refused: ["C:/work/demo/a.jsonl"] })),
    "merge.json": Buffer.from(JSON.stringify({ pending: 3 })),
    [join("opencode", "opencode-s2-0123456789abcdef.db")]: Buffer.alloc(3000, 7),
    [join("opencode", "tmp", "raw-1.db")]: Buffer.alloc(1000, 9),
  };
  let other = 0;
  for (const [name, data] of Object.entries(siblings)) {
    await writeFile(join(dir, name), data);
    await utimes(join(dir, name), OLD, OLD);
    other += data.length;
  }
  const file = join(dir, "claude-discovery.json");
  await writeFile(file, "y".repeat(5000)); // the cache's own old file never counts as "other"
  const budget = 2500;
  const list = items();
  const c = createDiscoveryCache<R>(file, 1, isR, { ceilingBytes: other + budget, floorBytes: 300, now: () => NOW });
  await c.load();
  fill(c, list);
  await c.save();
  const size = (await stat(file)).size;
  assert.ok(size <= budget && size > 1000, `${size}: budget is the ceiling minus the siblings, not the old file`);
  for (const [name, data] of Object.entries(siblings)) {
    assert.deepEqual(await readFile(join(dir, name)), data, name);
    assert.equal((await stat(join(dir, name))).mtimeMs, OLD.getTime(), name);
  }
});

test("readCacheEviction reads the writer's record from the file's head, without parsing the entries", async () => {
  const dir = tempDir("t3sm-cache-");
  // The entries part is not JSON at all: only the head can have given the record.
  await writeFile(join(dir, "claude-discovery.json"), `{"version":3,"evicted":{"at":"2026-12-06T09:00:00.000Z","entries":5},"entries":{"C:/work/demo/a.jsonl":` + "x".repeat(100_000));
  assert.deepEqual(await readCacheEviction(dir), { at: "2026-12-06T09:00:00.000Z", entries: 5 });
  // The writer's shape for a save that fitted: no record, whatever follows.
  await writeFile(join(dir, "claude-discovery.json"), `{"version":3,"entries":{"C:/work/demo/a.jsonl":{"evicted":{"at":"2026-12-06T10:00:00.000Z","entries":1}}`);
  assert.equal(await readCacheEviction(dir), null);
  // A bad record at the writer's place is none.
  await writeFile(join(dir, "claude-discovery.json"), `{"version":3,"evicted":{"at":"soon","entries":5},"entries":{}}`);
  assert.equal(await readCacheEviction(dir), null);
});
