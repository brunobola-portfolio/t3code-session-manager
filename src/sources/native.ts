import { basename, join } from "node:path";
import type { DiscoveredSession, HarnessId, SessionFlag, SourceFile } from "../core/types.ts";
import { statSafe } from "../core/fsutil.ts";
import { createDiscoveryCache, readCachedMtimes } from "./cache.ts";
import { isNum, isStrOrNull, type ReadOptions } from "./jsonl.ts";
import { scanConcurrency, type Env, type FileTime, type SourceAdapter } from "./types.ts";
import { isActive } from "../core/activity.ts";
import { errorCode, inOrder, isFileHandleLimit } from "../core/ordered.ts";

/** What discovery walks: a transcript, or an error met while listing (reported at its place in the order). */
type ScanItem = { kind: "file"; path: string } | { kind: "error"; path: string; error: string };
/**
 * A file stat'ed and read (or found in the cache), `at` the clock right after, for the active check. `read` is null
 * for a compressed file: it is read in the second pass, or never.
 */
interface Scanned { file: SourceFile; read: { result: NativeScan; at: number } | null }

const MIB = 1024 * 1024;
const OVER_32MIB = 32 * MIB;
const OVER_4GIB = 4 * 1024 * MIB;
const CACHE_VERSION = 3;

/** What a scan of one Codex/Pi transcript yields; independent of `now`, so it is cacheable. */
export interface NativeScan {
  /** Codex compressed rollouts: the decompressed size passed the cap; the scan stopped there (flag `too-large`). */
  tooLarge?: boolean;
  /** Session id as T3 derives it (`providerSessionId`); null when the file carries none (stem fallback applies). */
  id: string | null;
  cwd: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  messageCount: number;
  visibleUserCount: number;
  corruptLines: number;
  cwdOffsetBytes: number;
  /** A cwd was found within the T3 metadata window (1 MiB and 1000 records). */
  cwdReadable: boolean;
  /** Codex only: a session_meta marked as subagent stopped cwd discovery (T3 excludes the rollout). */
  subagent: boolean;
}

export function isValidScan(r: unknown): r is NativeScan {
  if (r === null || typeof r !== "object") return false;
  const o = r as Record<string, unknown>;
  return isStrOrNull(o.id) && isStrOrNull(o.cwd) && isStrOrNull(o.startedAt) && isStrOrNull(o.updatedAt) &&
    isNum(o.messageCount) && isNum(o.visibleUserCount) && isNum(o.corruptLines) &&
    isNum(o.cwdOffsetBytes) && typeof o.cwdReadable === "boolean" && typeof o.subagent === "boolean" &&
    (o.tooLarge === undefined || typeof o.tooLarge === "boolean");
}

export interface NativeAdapter extends SourceAdapter {
  /** Files that could not be read during the last `discover` run (never thrown). */
  lastErrors: { path: string; error: string }[];
}

export interface NativeAdapterOptions {
  /** Test hook: called each time a transcript is actually opened and scanned (cache miss). */
  onScan?: (path: string) => void;
  /** Test hook: read options for the transcript stream. */
  readOptions?: ReadOptions;
  /** Test hook: reads one transcript instead of the harness's own scan (default `spec.scan`). */
  scan?: (path: string, readOpts: ReadOptions) => Promise<NativeScan>;
  /** Test hook: stats one transcript; null when it is gone (default statSafe). */
  stat?: (path: string) => Promise<SourceFile | null>;
}

export interface NativeSpec {
  id: HarnessId;
  /** File name under `<stateDir>/cache/`. */
  cacheFile: string;
  /** Discovery cache format (default 3); bumped when what a scan records changes. */
  cacheVersion?: number;
  /** Root directory whose existence makes the harness available. */
  root(env: Env): string;
  /** Transcript files in T3 discovery order; never throws. */
  files(env: Env, onError: (path: string, error: string) => void): AsyncIterable<string>;
  /** Pi falls back to the file stem when the file carries no id; Codex does not (T3 never imports it). */
  stemFallback: boolean;
  scan(path: string, readOpts: ReadOptions): Promise<NativeScan>;
  /**
   * Codex only: compressed transcripts (`rollout-*.jsonl.zst`), which T3 Code cannot read. `id`: the display id of a
   * compressed path, else null. `convert(env)` true: the file is scanned (`scan` decompresses it while streaming) and
   * yielded in convert mode, flagged `compressed`; one file per session id is planned (a plain copy wins, see
   * discover) and every other copy is yielded flagged `duplicate-file` too. False: yielded unopened, flagged
   * `compressed` only (skipped).
   */
  compressed?: { id(path: string): string | null; convert(env: Env): boolean };
}

export function createNativeAdapter(spec: NativeSpec, opts: NativeAdapterOptions = {}): NativeAdapter {
  const scan = opts.scan ?? spec.scan;
  const stat = opts.stat ?? statSafe;
  const adapter: NativeAdapter = {
    id: spec.id,
    mode: "native",
    lastErrors: [],
    async isAvailable(env: Env): Promise<boolean> {
      // A root that exists but cannot be read (EACCES) is available: discover reports the folder, never "not installed".
      return statSafe(spec.root(env)).then((f) => f !== null, () => true);
    },
    async watchRoots(env: Env): Promise<string[]> {
      const root = spec.root(env);
      return (await statSafe(root).catch(() => null)) !== null ? [root] : [];
    },
    async *fileTimes(env: Env): AsyncGenerator<FileTime> {
      const seen = new Set<string>();
      for await (const path of spec.files(env, () => {})) {
        if (seen.has(path)) continue;
        seen.add(path);
        const file = await statSafe(path).catch(() => null);
        if (file) yield { path, mtimeMs: file.mtimeMs };
      }
    },
    cachedFileTimes: (env: Env) => readCachedMtimes(join(env.stateDir, "cache", spec.cacheFile)),
    async *discover(env: Env): AsyncGenerator<DiscoveredSession> {
      adapter.lastErrors = [];
      const cachePath = join(env.stateDir, "cache", spec.cacheFile);
      const cache = createDiscoveryCache<NativeScan>(cachePath, spec.cacheVersion ?? CACHE_VERSION, isValidScan, { now: env.now, platform: env.platform });
      await cache.load();
      const width = scanConcurrency(env);
      /** The cached scan of a file, else a fresh read. Never touches lastErrors or the cache: the commit does. */
      const scanned = async (path: string, file: SourceFile): Promise<NativeScan> => {
        const hit = cache.get(path, file.size, file.mtimeMs);
        if (hit) return hit;
        opts.onScan?.(path);
        return scan(path, opts.readOptions ?? {});
      };
      // Every transcript, in T3's order. An error met while listing becomes an item at the place it was met, so it is
      // reported between the same files as in a sequential pass.
      async function* items(): AsyncGenerator<ScanItem> {
        const seen = new Set<string>();
        const listed: ScanItem[] = [];
        for await (const path of spec.files(env, (p, error) => listed.push({ kind: "error", path: p, error }))) {
          yield* listed.splice(0);
          if (seen.has(path)) continue;
          seen.add(path);
          yield { kind: "file", path };
        }
        yield* listed.splice(0);
      }
      // Compressed transcripts to convert: scanned after the plain ones, so a plain copy of the same session wins.
      const compressed: { path: string; file: SourceFile }[] = [];
      const plainIds = new Set<string>();
      // Up to `width` files are stat'ed and read at once, each stat right before its cache lookup and read (a compressed
      // file is only stat'ed here). Everything below the `for` line happens at commit, in T3's order.
      const window = inOrder(items(), width, async (item): Promise<Scanned | null> => {
        if (item.kind === "error") return null;
        const file = await stat(item.path);
        if (!file) return null;
        if (spec.compressed?.id(item.path) != null) return { file, read: null };
        const result = await scanned(item.path, file);
        return { file, read: { result, at: env.now() } };
      }, { retryAlone: isFileHandleLimit });
      for await (const settled of window) {
        const item = settled.item;
        if (item.kind === "error") {
          adapter.lastErrors.push({ path: item.path, error: item.error });
          continue;
        }
        const path = item.path;
        if (!settled.ok) {
          adapter.lastErrors.push({ path, error: errorCode(settled.error) });
          continue;
        }
        if (!settled.value) {
          adapter.lastErrors.push({ path, error: "stat failed" });
          continue;
        }
        const { file, read } = settled.value;
        if (read === null) { // a compressed transcript
          if (spec.compressed!.convert(env)) {
            compressed.push({ path, file });
            continue;
          }
          const mtimeIso = new Date(file.mtimeMs).toISOString();
          yield {
            harness: spec.id, accountId: null, nativeId: spec.compressed!.id(path)!, cwd: null, startedAt: null,
            updatedAt: mtimeIso, messageCount: 0, corruptLines: 0, file, flags: ["compressed"], cwdOffsetBytes: 0,
          };
          continue;
        }
        const { result, at } = read;
        cache.set(path, file.size, file.mtimeMs, result);
        if (result.id !== null) plainIds.add(result.id);
        const flags: SessionFlag[] = [];
        if (result.corruptLines > 0) flags.push("corrupt-lines");
        if (result.subagent) flags.push("subagent");
        else {
          if (result.cwd === null) flags.push("no-cwd");
          if (!result.cwdReadable) flags.push("cwd-unreadable");
        }
        if (result.id === null && !spec.stemFallback) flags.push("no-session-id");
        if (result.visibleUserCount === 0) flags.push("only-hidden");
        if (file.size > OVER_32MIB) flags.push("over-32mib");
        if (file.size > OVER_4GIB) flags.push("over-4gib");
        if (isActive(file.mtimeMs, at)) flags.push("active");
        const mtimeIso = new Date(file.mtimeMs).toISOString();
        yield {
          harness: spec.id,
          accountId: null,
          nativeId: result.id ?? basename(path, ".jsonl"),
          cwd: result.cwd,
          startedAt: result.startedAt ?? mtimeIso,
          updatedAt: result.updatedAt ?? mtimeIso,
          messageCount: result.messageCount,
          corruptLines: result.corruptLines,
          file,
          flags,
          cwdOffsetBytes: result.cwdOffsetBytes,
        };
      }
      // Compressed transcripts, converted (convert mode): T3 never reads them, so its cwd window and 32 MiB read do not
      // apply (the converted transcript carries cwd on its first record and is sized by the writer).
      // Read `width` at a time too; the errors, the cache and `scans` are filled at commit, in the same order.
      const scans: { path: string; file: SourceFile; result: NativeScan }[] = [];
      const second = inOrder(compressed, width, ({ path, file }) => scanned(path, file), { retryAlone: isFileHandleLimit });
      for await (const settled of second) {
        const { path, file } = settled.item;
        if (!settled.ok) {
          adapter.lastErrors.push({ path, error: errorCode(settled.error) });
          continue;
        }
        cache.set(path, file.size, file.mtimeMs, settled.value);
        scans.push({ path, file, result: settled.value });
      }
      // One planned file per session id; every other copy is listed, flagged `duplicate-file`. A plain copy wins. Among
      // compressed copies (Codex writes `<id>_<child>` rollouts carrying the parent's id): a usable one (not a
      // sub-agent, not too large, with a cwd and a visible user message) first, then the parent rollout (its file name carries the id inside),
      // then the path. Stable: activity never decides, so the choice does not flip between runs.
      const rank = (x: (typeof scans)[number]): [number, number, string] => [
        !x.result.subagent && !x.result.tooLarge && x.result.cwd !== null && x.result.visibleUserCount > 0 ? 0 : 1,
        spec.compressed!.id(x.path) === x.result.id ? 0 : 1,
        x.path,
      ];
      const before = (a: (typeof scans)[number], b: (typeof scans)[number]): boolean => {
        const [ra, rb] = [rank(a), rank(b)];
        return ra[0] !== rb[0] ? ra[0] < rb[0] : ra[1] !== rb[1] ? ra[1] < rb[1] : ra[2] < rb[2];
      };
      const best = new Map<string, (typeof scans)[number]>();
      for (const x of scans) {
        const id = x.result.id;
        if (id === null) continue;
        const cur = best.get(id);
        if (!cur || before(x, cur)) best.set(id, x);
      }
      for (const x of scans) {
        const { path, file, result } = x;
        const flags: SessionFlag[] = ["compressed"];
        if (result.id !== null && (plainIds.has(result.id) || best.get(result.id) !== x)) flags.push("duplicate-file");
        if (result.corruptLines > 0) flags.push("corrupt-lines");
        if (result.subagent) flags.push("subagent");
        else if (result.cwd === null) flags.push("no-cwd");
        if (result.id === null && !spec.stemFallback) flags.push("no-session-id");
        if (!result.subagent && result.visibleUserCount === 0) flags.push("only-hidden"); // a subagent scan stops at its meta
        if (result.tooLarge) flags.push("too-large");
        if (isActive(file.mtimeMs, env.now())) flags.push("active");
        const mtimeIso = new Date(file.mtimeMs).toISOString();
        yield {
          harness: spec.id, accountId: null, nativeId: result.id ?? basename(basename(path, ".zst"), ".jsonl"),
          cwd: result.cwd, startedAt: result.startedAt ?? mtimeIso, updatedAt: result.updatedAt ?? mtimeIso,
          messageCount: result.messageCount, corruptLines: result.corruptLines, file, flags, cwdOffsetBytes: 0, mode: "convert",
        };
      }
      try {
        if (!env.readOnly) await cache.save();
      } catch (e) {
        adapter.lastErrors.push({ path: cachePath, error: `cache write failed: ${(e as Error).message}` });
      }
    },
  };
  return adapter;
}
