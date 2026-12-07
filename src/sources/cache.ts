import { open, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWrite } from "../core/fsutil.ts";
import { pathKey } from "../core/paths.ts";
import { folderBytes, MB, realSizeFs } from "../core/stateSize.ts";

interface Entry<T> { size: number; mtimeMs: number; result: T }

export interface DiscoveryCache<T> {
  /** Read the file; a missing, corrupt or version-mismatched cache loads as empty. Invalid entries are dropped. */
  load(): Promise<void>;
  /** The cached result when the file's size and mtime are unchanged. */
  get(path: string, size: number, mtimeMs: number): T | undefined;
  /** Record a result for the next `save`; only entries set during this pass are written (deleted files are pruned). */
  set(path: string, size: number, mtimeMs: number, result: T): void;
  /**
   * Atomically write the entries set since `load`, within the budget (see `createDiscoveryCache`). Callers invoke it
   * only after a full pass. Throws only when the write itself fails.
   */
  save(): Promise<void>;
}

/** What `t3sm` lets the whole `cache/` folder take before a discovery cache drops its oldest entries (spec 3.2). */
export const CACHE_CEILING_BYTES = 50 * MB;
/** A discovery cache file may always keep this much, whatever else `cache/` holds: never a cold rescan every cycle. */
export const CACHE_FILE_FLOOR_BYTES = 8 * MB;

/** Written by a save that had to drop entries; a save that fits writes none. */
export interface CacheEviction { at: string; entries: number }

export interface DiscoveryCacheOptions {
  ceilingBytes?: number;
  floorBytes?: number;
  /** The bytes of everything else under the cache's folder. Default: one lstat walk of it, skipping the file itself. */
  otherBytes?: () => Promise<number>;
  now?: () => number;
  platform?: NodeJS.Platform;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const utf8 = (s: string): number => Buffer.byteLength(s, "utf8");

/** A valid `evicted` record, else null. */
function eviction(v: unknown): CacheEviction | null {
  if (v === null || typeof v !== "object") return null;
  const { at, entries } = v as { at?: unknown; entries?: unknown };
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) return null;
  if (typeof entries !== "number" || !Number.isSafeInteger(entries) || entries < 0) return null;
  return { at, entries };
}

const HEAD_BYTES = 1024;
/** The writer's two shapes (JSON.stringify keeps key order): a save that fitted, and one that evicted. */
const HEAD_FITTED = /^\{"version":-?\d+(?:\.\d+)?,"entries":/;
const HEAD_EVICTED = /^\{"version":-?\d+(?:\.\d+)?,"evicted":(\{"at":"[^"\\]*","entries":-?[\d.e+-]+\})/;

/** The record in one file: from its first bytes when they have the writer's shape, else from the whole file. */
async function fileEviction(file: string): Promise<CacheEviction | null> {
  const h = await open(file, "r");
  let head: string;
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await h.read(buf, 0, HEAD_BYTES, 0);
    head = buf.subarray(0, bytesRead).toString("utf8");
  } finally { await h.close(); }
  if (HEAD_FITTED.test(head)) return null;
  const m = HEAD_EVICTED.exec(head);
  if (m) return eviction(JSON.parse(m[1]!) as unknown);
  const j = JSON.parse(await readFile(file, "utf8")) as unknown;
  return j !== null && typeof j === "object" ? eviction((j as { evicted?: unknown }).evicted) : null;
}

/**
 * The newest eviction recorded across the `*-discovery.json` files of `cacheDir`, or null. A missing folder, a file
 * that cannot be read or parsed, or a bad `evicted` field reads as none. Never throws, never writes. `status` asks on
 * every run and a cache may hold 50 MB, so a file in the writer's own shape is read only as far as its record: the
 * writer puts `evicted` right after `version`, before the entries.
 */
export async function readCacheEviction(cacheDir: string): Promise<CacheEviction | null> {
  let names: string[];
  try { names = await readdir(cacheDir); } catch { return null; }
  let best: CacheEviction | null = null;
  for (const name of names) {
    if (!name.endsWith("-discovery.json")) continue;
    try {
      const e = await fileEviction(join(cacheDir, name));
      if (e && (!best || Date.parse(e.at) > Date.parse(best.at))) best = e;
    } catch { /* unreadable or not JSON: none from this file */ }
  }
  return best;
}

/**
 * The file times a discovery cache recorded (any cache version: the times do not depend on the result format).
 * A missing or corrupt cache reads as empty. Never writes.
 */
export async function readCachedMtimes(file: string): Promise<{ path: string; mtimeMs: number }[]> {
  try {
    const j = JSON.parse(await readFile(file, "utf8")) as { entries?: unknown };
    if (j.entries === null || typeof j.entries !== "object") return [];
    const out: { path: string; mtimeMs: number }[] = [];
    for (const [path, v] of Object.entries(j.entries as Record<string, unknown>)) {
      const m = v !== null && typeof v === "object" ? (v as { mtimeMs?: unknown }).mtimeMs : undefined;
      if (isNum(m)) out.push({ path, mtimeMs: m });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * The entries to write when `{version, entries}` is over `budget` bytes: the least recently written transcripts
 * (lowest `mtimeMs`, then path) go first, until the file with its `evicted` record fits. The newest entry always
 * stays, so a cache with entries is never written empty. Kept entries stay in insertion order.
 */
function evict<T>(version: number, fresh: Record<string, Entry<T>>, budget: number, at: string): string {
  const keys = Object.keys(fresh);
  const len = new Map(keys.map((k) => [k, utf8(JSON.stringify(k)) + 1 + utf8(JSON.stringify(fresh[k]))]));
  const oldest = [...keys].sort((a, b) => fresh[a]!.mtimeMs - fresh[b]!.mtimeMs || (a < b ? -1 : a > b ? 1 : 0));
  // `{"version":v,"evicted":{...},"entries":{}}` plus each kept entry and the commas between them.
  const head = (dropped: number): number => utf8(JSON.stringify({ version, evicted: { at, entries: dropped }, entries: {} }));
  let body = keys.reduce((n, k) => n + len.get(k)!, 0) + Math.max(0, keys.length - 1);
  let dropped = 0;
  const write = (): string => {
    const gone = new Set(oldest.slice(0, dropped));
    const entries: Record<string, Entry<T>> = {};
    for (const k of keys) if (!gone.has(k)) entries[k] = fresh[k]!;
    return JSON.stringify({ version, evicted: { at, entries: dropped }, entries });
  };
  while (dropped < keys.length - 1 && head(dropped) + body > budget) {
    body -= len.get(oldest[dropped]!)! + 1;
    dropped++;
  }
  // The arithmetic above is exact for JSON.stringify; check the real text anyway and drop more if it is still over.
  let text = write();
  while (dropped < keys.length - 1 && utf8(text) > budget) {
    dropped++;
    text = write();
  }
  return text;
}

/**
 * Per-harness discovery cache keyed by transcript path. `validate` must check every field of the
 * result; an entry that fails it is rescanned rather than partially trusted.
 *
 * Ceiling (spec 3.2): a save may write at most max(floor, ceiling − every other file under the cache's folder). Over
 * that, it drops the least recently written transcripts' entries (rebuilt by reading them on the next pass) and
 * records `evicted: { at, entries }` in the same atomic write; a save that fits writes no `evicted`. `follow.json`,
 * `merge.json` and the OpenCode snapshot only count against the budget: this writer never touches them. The folder is
 * measured only when the file would be over the floor; a measurement or eviction error writes every entry instead.
 */
export function createDiscoveryCache<T>(
  file: string,
  version: number,
  validate: (v: unknown) => v is T,
  opts: DiscoveryCacheOptions = {},
): DiscoveryCache<T> {
  const ceiling = opts.ceilingBytes ?? CACHE_CEILING_BYTES;
  const floor = opts.floorBytes ?? CACHE_FILE_FLOOR_BYTES;
  const now = opts.now ?? Date.now;
  const platform = opts.platform ?? process.platform;
  const otherBytes = opts.otherBytes
    ?? (() => folderBytes(dirname(file), realSizeFs, (p) => pathKey(p, platform) === pathKey(file, platform)));
  let old: Record<string, Entry<T>> = {};
  let fresh: Record<string, Entry<T>> = {};
  /** The file was read, valid, and every entry in it was kept (so an unchanged pass may skip the write). */
  let loaded = false;
  /** The file carries an `evicted` field (valid or not): the next save that fits must rewrite it without. */
  let hadEvicted = false;
  return {
    async load(): Promise<void> {
      old = {};
      fresh = {};
      loaded = false;
      hadEvicted = false;
      try {
        const j = JSON.parse(await readFile(file, "utf8")) as { version?: number; entries?: unknown; evicted?: unknown };
        hadEvicted = j !== null && typeof j === "object" && j.evicted !== undefined;
        if (j.version !== version || j.entries === null || typeof j.entries !== "object") return;
        loaded = true;
        for (const [k, v] of Object.entries(j.entries as Record<string, unknown>)) {
          if (v === null || typeof v !== "object") { loaded = false; continue; }
          const e = v as Record<string, unknown>;
          if (isNum(e.size) && isNum(e.mtimeMs) && validate(e.result)) {
            old[k] = { size: e.size, mtimeMs: e.mtimeMs, result: e.result };
          } else loaded = false; // dropped: the file must be rewritten without it
        }
      } catch {
        old = {};
        loaded = false;
      }
    },
    get(path, size, mtimeMs) {
      const hit = old[path];
      return hit && hit.size === size && hit.mtimeMs === mtimeMs ? hit.result : undefined;
    },
    set(path, size, mtimeMs, result) {
      fresh[path] = { size, mtimeMs, result };
    },
    async save(): Promise<void> {
      // Nothing scanned, nothing pruned: the file on disk already says the same (idle sync cycles write nothing).
      const oldKeys = Object.keys(old);
      const freshKeys = Object.keys(fresh);
      const same = loaded && !hadEvicted && oldKeys.length === freshKeys.length
        && freshKeys.every((k) => old[k] !== undefined && old[k]!.size === fresh[k]!.size && old[k]!.mtimeMs === fresh[k]!.mtimeMs && old[k]!.result === fresh[k]!.result);
      if (same) return;
      let text = JSON.stringify({ version, entries: fresh });
      // Within the floor it fits whatever else the folder holds: no need to measure it.
      if (utf8(text) > floor) {
        try {
          const budget = Math.max(floor, ceiling - await otherBytes());
          if (utf8(text) > budget) text = evict(version, fresh, budget, new Date(now()).toISOString());
        } catch {
          // The folder could not be measured (or the clock failed): write every entry, as before the ceiling.
        }
      }
      await atomicWrite(file, text);
    },
  };
}
