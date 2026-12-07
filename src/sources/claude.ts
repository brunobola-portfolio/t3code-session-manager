import { createReadStream } from "node:fs";
import { basename, join } from "node:path";
import type { DiscoveredSession, SessionFlag, SourceFile } from "../core/types.ts";
import { statSafe } from "../core/fsutil.ts";
import { expandHome } from "../core/paths.ts";
import { isActive } from "../core/activity.ts";
import { createDiscoveryCache, readCachedMtimes } from "./cache.ts";
import { extractText, isNum, isoOrNull, isStrOrNull, listDir, scanJsonlChunks, type ReadOptions } from "./jsonl.ts";
import { isUuid } from "../core/uuid.ts";
import { errorCode, inOrder, isFileHandleLimit } from "../core/ordered.ts";
import {
  CWD_SCAN_MAX_BYTES,
  CWD_SCAN_MAX_RECORDS,
  scanConcurrency,
  type Env,
  type FileTime,
  type SourceAdapter,
} from "./types.ts";
import { CLAUDE_SYNTHETIC_MODEL, claudeUserText } from "./claudeUi.ts";

const MIB = 1024 * 1024;
const OVER_32MIB = 32 * MIB;
const OVER_4GIB = 4 * 1024 * MIB;
const BACKUP_DIR = /\.bak(-\d{8}-\d{6})?$/;
const CACHE_VERSION = 6; // 6: ScanResult.noReply (5: handoffThreadId and t3Native, 4: entrypoint)
const CACHE_FILE = "claude-discovery.json";

/** Result of scanning one transcript; everything that does not depend on `now`. */
export interface ScanResult {
  cwd: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  messageCount: number;
  visibleUserCount: number;
  corruptLines: number;
  cwdOffsetBytes: number;
  /** A cwd was found within the T3 metadata window (1 MiB and 1000 records). */
  cwdReadable: boolean;
  /**
   * The session id T3 Code imports this transcript under (S2 §2.6; T3's foldClaudeFields): the trimmed `sessionId` of
   * the last record that is not sidechain, meta or compact summary; null when none carries one (T3 then uses the stem).
   */
  sessionId: string | null;
  /** `entrypoint` of the first record that carries one (cli, claude-vscode, sdk-py...); null when none does. */
  entrypoint: string | null;
  /** The first entrypoint is exactly "t3-code": T3 Code started this session (an imported one continued in T3 is not). */
  t3Native: boolean;
  /** First `Thread: <uuid>` in user or system message text within the first 200 records (T3's handoff message); else null. */
  handoffThreadId: string | null;
  /** It shows something, but T3 Code imports nothing of it: bare commands with no reply, or only Claude Code's own errors. */
  noReply: boolean;
}

/** T3 Code keeps the last 200 messages: with more, its "only errors" rule does not apply. */
const T3_MESSAGE_WINDOW = 200;

const HANDOFF_MAX_RECORDS = 200;
const HANDOFF_THREAD_RE = /\bThread: ([0-9a-f-]{36})\b/;

/** Text of a user or system record (message.content, or a system record's own content). */
function handoffText(o: Record<string, unknown>): string {
  if (o.type !== "user" && o.type !== "system") return "";
  const m = o.message;
  const fromMessage = m !== null && typeof m === "object" ? extractText((m as { content?: unknown }).content) : "";
  return fromMessage !== "" ? fromMessage : extractText(o.content);
}

/** A user record whose content is only tool_result blocks is tool plumbing, not a user message. */
function isToolResultOnly(content: unknown): boolean {
  return Array.isArray(content) && content.length > 0 &&
    content.every((b) => b !== null && typeof b === "object" && (b as { type?: unknown }).type === "tool_result");
}

/**
 * Stream a transcript once (shared byte-exact scanner). The file is never loaded whole.
 */
export function scanTranscript(path: string, readOpts: ReadOptions = {}): Promise<ScanResult> {
  return scanTranscriptChunks(createReadStream(path, readOpts) as AsyncIterable<Buffer>);
}

/**
 * scanTranscript over any byte stream: the same measure discovery takes (a faithful copy is measured from its text
 * before it is written, so the activity journaled for it is exactly what discovery reports for its source).
 */
export async function scanTranscriptChunks(chunks: AsyncIterable<Buffer>): Promise<ScanResult> {
  const r: ScanResult = {
    cwd: null, startedAt: null, updatedAt: null, messageCount: 0, visibleUserCount: 0,
    corruptLines: 0, cwdOffsetBytes: 0, cwdReadable: false, sessionId: null,
    entrypoint: null, t3Native: false, handoffThreadId: null, noReply: false,
  };
  let request = false, modelReply = false, syntheticReply = false;
  const totals = await scanJsonlChunks(chunks, (o, info) => {
    if (r.cwd === null && typeof o.cwd === "string" && o.cwd !== "") {
      r.cwd = o.cwd;
      r.cwdOffsetBytes = info.offset;
      // T3 (S2 section 4) reads in 8 KiB chunks until the first record with cwd, at most 1 MiB per
      // file, and a record only parses once complete. So a cwd record is readable iff it ends
      // (newline included) at byte <= 1 MiB, and it is among the first 1000 lines (blank lines count).
      r.cwdReadable = info.offset <= CWD_SCAN_MAX_BYTES && info.recordIndex <= CWD_SCAN_MAX_RECORDS;
    }
    if (r.entrypoint === null && typeof o.entrypoint === "string" && o.entrypoint !== "") {
      r.entrypoint = o.entrypoint;
      r.t3Native = o.entrypoint === "t3-code";
    }
    if (r.handoffThreadId === null && info.recordIndex <= HANDOFF_MAX_RECORDS) {
      const text = handoffText(o);
      if (text !== "") r.handoffThreadId = HANDOFF_THREAD_RE.exec(text)?.[1] ?? null;
    }
    const hidden = o.isSidechain === true || o.isMeta === true || o.isCompactSummary === true;
    if (!hidden && typeof o.sessionId === "string" && o.sessionId.trim() !== "") r.sessionId = o.sessionId.trim();
    const ts = isoOrNull(o.timestamp);
    if (ts !== null) {
      r.startedAt ??= ts;
      r.updatedAt = ts;
    }
    if ((o.type === "user" || o.type === "assistant") && o.isSidechain !== true && o.isMeta !== true &&
      o.isCompactSummary !== true) {
      if (o.type === "user") {
        if (isToolResultOnly((o.message as { content?: unknown } | undefined)?.content)) return;
        r.visibleUserCount++;
      }
      const message = o.message as { content?: unknown; model?: unknown } | undefined;
      const text = extractText(message?.content);
      if (text !== "" && o.type === "user") request ||= claudeUserText(text).request !== "";
      else if (text !== "" && message?.model === CLAUDE_SYNTHETIC_MODEL) syntheticReply = true;
      else if (text !== "") modelReply = true;
      r.messageCount++;
    }
  });
  r.corruptLines = totals.corruptLines;
  r.noReply = r.visibleUserCount > 0 && !modelReply
    && (syntheticReply ? r.messageCount <= T3_MESSAGE_WINDOW : !request);
  if (r.cwd === null) r.cwdOffsetBytes = totals.totalBytes;
  return r;
}

/**
 * The id T3 Code imports a Claude transcript under (its thread is import:<instance>:<id>; S2 §2.6, T3's
 * foldClaudeFields): the last non-hidden record's sessionId, else the file stem.
 */
export function claudeNativeId(path: string, scan: Pick<ScanResult, "sessionId">): string {
  return scan.sessionId ?? basename(path, ".jsonl");
}

/** claudeNativeId of a transcript on disk (streams it once); the stem when it cannot be read. */
export async function readClaudeNativeId(path: string): Promise<string> {
  return claudeNativeId(path, await scanTranscript(path).catch(() => ({ sessionId: null })));
}

/** Every ScanResult field must be present with the right type; otherwise the entry is rescanned. */
function isValidResult(r: unknown): r is ScanResult {
  if (r === null || typeof r !== "object") return false;
  const o = r as Record<string, unknown>;
  return isStrOrNull(o.cwd) && isStrOrNull(o.startedAt) && isStrOrNull(o.updatedAt) &&
    isNum(o.messageCount) && isNum(o.visibleUserCount) && isNum(o.corruptLines) &&
    isNum(o.cwdOffsetBytes) && typeof o.cwdReadable === "boolean" && isStrOrNull(o.sessionId) && isStrOrNull(o.entrypoint) &&
    typeof o.t3Native === "boolean" && isStrOrNull(o.handoffThreadId) && typeof o.noReply === "boolean";
}

export type { ReadOptions };

export interface ClaudeAdapter extends SourceAdapter {
  /** Files that could not be read during the last `discover` run (never thrown). */
  lastErrors: { path: string; error: string }[];
}

export interface ClaudeAdapterOptions {
  /** Test hook: called each time a transcript is actually opened and scanned (cache miss). */
  onScan?: (path: string) => void;
  /** Test hook: read options for the transcript stream. */
  readOptions?: ReadOptions;
  /** Test hook: reads one transcript (default scanTranscript). */
  scan?: (path: string, readOpts: ReadOptions) => Promise<ScanResult>;
  /** Test hook: stats one transcript or an account's projects folder; null when it is gone (default statSafe). */
  stat?: (path: string) => Promise<SourceFile | null>;
}

interface Candidate { path: string; accountId: string; backup: boolean }
/** What discovery walks: a transcript, or an error met while listing (reported at its place in the order). */
type ScanItem = { kind: "file"; c: Candidate } | { kind: "error"; path: string; error: string };
/** A transcript stat'ed and read (or found in the cache); `at`: the clock right after, for the active check. */
interface Scanned { file: SourceFile; result: ScanResult; at: number }

/** Transcripts under one account's projects folder; a folder that cannot be listed goes to `onError` (see listDir). */
async function* candidates(accountId: string, projects: string, onError?: (path: string, error: string) => void): AsyncGenerator<Candidate> {
  for (const d of await listDir(projects, onError)) {
    if (!d.isDirectory()) continue;
    const dir = join(projects, d.name);
    if (d.name.startsWith(".bak-")) {
      for (const sub of await listDir(dir, onError)) {
        if (!sub.isDirectory()) continue;
        for (const f of await listDir(join(dir, sub.name), onError)) {
          if (f.isFile() && f.name.endsWith(".jsonl")) {
            yield { path: join(dir, sub.name, f.name), accountId, backup: true };
          }
        }
      }
      continue;
    }
    const backup = BACKUP_DIR.test(d.name);
    for (const f of await listDir(dir, onError)) {
      if (f.isFile() && f.name.endsWith(".jsonl")) yield { path: join(dir, f.name), accountId, backup };
    }
  }
}

export function createClaudeAdapter(opts: ClaudeAdapterOptions = {}): ClaudeAdapter {
  const scan = opts.scan ?? scanTranscript;
  const stat = opts.stat ?? statSafe;
  const adapter: ClaudeAdapter = {
    id: "claude",
    mode: "native",
    lastErrors: [],
    async isAvailable(env: Env): Promise<boolean> {
      for (const a of env.config.accounts) {
        if (await statSafe(join(a.home, "projects")).catch(() => null)) return true;
      }
      return false;
    },
    async watchRoots(env: Env): Promise<string[]> {
      const out: string[] = [];
      for (const a of env.config.accounts) {
        const p = join(expandHome(a.home, env.home), "projects");
        if (await statSafe(p).catch(() => null)) out.push(p);
      }
      return out;
    },
    async *fileTimes(env: Env): AsyncGenerator<FileTime> {
      const seen = new Set<string>();
      for (const account of env.config.accounts) {
        for await (const c of candidates(account.id, join(account.home, "projects"))) {
          if (seen.has(c.path)) continue;
          seen.add(c.path);
          const file = await statSafe(c.path).catch(() => null);
          if (file) yield { path: c.path, mtimeMs: file.mtimeMs };
        }
      }
    },
    cachedFileTimes: (env: Env) => readCachedMtimes(join(env.stateDir, "cache", CACHE_FILE)),
    async *discover(env: Env): AsyncGenerator<DiscoveredSession> {
      adapter.lastErrors = [];
      const cachePath = join(env.stateDir, "cache", CACHE_FILE);
      const cache = createDiscoveryCache<ScanResult>(cachePath, CACHE_VERSION, isValidResult, { now: env.now, platform: env.platform });
      await cache.load();
      // Every transcript, in enumeration order; an account whose projects folder cannot be stat'ed (EACCES, EPERM),
      // or a folder that cannot be listed, is an item too, so its error is reported at its place in that order, never
      // the end of discovery.
      async function* items(): AsyncGenerator<ScanItem> {
        const seen = new Set<string>();
        const listed: ScanItem[] = [];
        const onError = (path: string, error: string): void => { listed.push({ kind: "error", path, error }); };
        for (const account of env.config.accounts) {
          const projects = join(account.home, "projects");
          let dir: SourceFile | null;
          try {
            dir = await stat(projects);
          } catch (e) {
            yield { kind: "error", path: projects, error: errorCode(e) };
            continue;
          }
          if (!dir) continue;
          for await (const c of candidates(account.id, projects, onError)) {
            yield* listed.splice(0);
            if (seen.has(c.path)) continue;
            seen.add(c.path);
            yield { kind: "file", c };
          }
          yield* listed.splice(0);
        }
      }
      // Up to scanConcurrency(env) transcripts are stat'ed and read at once; each is stat'ed right before its cache
      // lookup and read. A task never touches lastErrors or the cache: everything below the `for` line happens at
      // commit, in enumeration order, so the output, the errors and the cache file are a sequential pass's.
      const window = inOrder(items(), scanConcurrency(env), async (item): Promise<Scanned | null> => {
        if (item.kind === "error") return null;
        const file = await stat(item.c.path);
        if (!file) return null;
        let result = cache.get(item.c.path, file.size, file.mtimeMs);
        if (!result) {
          opts.onScan?.(item.c.path);
          result = await scan(item.c.path, opts.readOptions ?? {});
        }
        return { file, result, at: env.now() };
      }, { retryAlone: isFileHandleLimit });
      for await (const settled of window) {
        const item = settled.item;
        if (item.kind === "error") {
          adapter.lastErrors.push({ path: item.path, error: item.error });
          continue;
        }
        const c = item.c;
        if (!settled.ok) {
          adapter.lastErrors.push({ path: c.path, error: errorCode(settled.error) });
          continue;
        }
        if (!settled.value) {
          adapter.lastErrors.push({ path: c.path, error: "stat failed" });
          continue;
        }
        const { file, result, at } = settled.value;
        cache.set(c.path, file.size, file.mtimeMs, result);
        // nativeId is the id T3 Code imports the transcript under (its thread is import:<instance>:<id>): the last
        // non-hidden record's sessionId, else the file stem (S2 §2.6). Normally both are the same session UUID.
        const stem = basename(c.path, ".jsonl");
        const nativeId = claudeNativeId(c.path, result);
        const flags: SessionFlag[] = [];
        if (nativeId !== stem) flags.push("id-mismatch");
        if (result.corruptLines > 0) flags.push("corrupt-lines");
        if (result.cwd === null) flags.push("no-cwd");
        if (!result.cwdReadable) flags.push("cwd-unreadable");
        if (!isUuid(nativeId)) flags.push("non-uuid-id");
        if (result.visibleUserCount === 0) flags.push("only-hidden");
        if (result.noReply) flags.push("no-reply");
        if (file.size > OVER_32MIB) flags.push("over-32mib");
        if (file.size > OVER_4GIB) flags.push("over-4gib");
        if (c.backup) flags.push("backup-copy");
        if (isActive(file.mtimeMs, at)) flags.push("active");
        const mtimeIso = new Date(file.mtimeMs).toISOString();
        yield {
          harness: "claude",
          accountId: c.accountId,
          nativeId,
          cwd: result.cwd,
          startedAt: result.startedAt ?? mtimeIso,
          updatedAt: result.updatedAt ?? mtimeIso,
          messageCount: result.messageCount,
          corruptLines: result.corruptLines,
          file,
          flags,
          cwdOffsetBytes: result.cwdOffsetBytes,
          origin: result.entrypoint?.startsWith("sdk-") ? "automated" : "human",
          ...(result.entrypoint !== null ? { startedIn: result.t3Native ? "t3" as const : "elsewhere" as const } : {}),
          ...(result.handoffThreadId !== null ? { t3ThreadId: result.handoffThreadId } : {}),
        };
      }
      // Reached only after the whole pass: a consumer that left early (Ctrl+C, an abort) writes no cache.
      try {
        if (!env.readOnly) await cache.save();
      } catch (e) {
        adapter.lastErrors.push({ path: cachePath, error: `cache write failed: ${(e as Error).message}` });
      }
    },
  };
  return adapter;
}

export const claudeAdapter: ClaudeAdapter = createClaudeAdapter();
