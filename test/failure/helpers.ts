// Failure injection for test/failure: a scratch folder, file-system deps that fail on cue, reads that fail or stall, a
// journal and a T3 Code link that fail on cue, and Crash ("the process died here"). Synthetic data only, temp folders only; never a real home.
import assert from "node:assert/strict";
import fs, { appendFileSync } from "node:fs";
import fsp, { mkdtemp, rm, type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Journal } from "../../src/core/journal.ts";
import type { JournalEntry } from "../../src/core/types.ts";
import type { T3Api } from "../../src/t3/api.ts";

/** Relative path -> sha256 and mtime, as test/ops/helpers.ts `snapshot` takes it. */
export type Snap = Record<string, { sha: string; mtimeMs: number }>;

/**
 * Every file of `before` is still there with the same bytes and (within 2 ms) the same mtime, and no file appeared;
 * `except`: relative paths left out on both sides (files the test itself changed, or t3sm's own).
 */
export function assertSameFiles(before: Snap, after: Snap, except: string[] = []): void {
  const keys = (s: Snap): string[] => Object.keys(s).filter((k) => !except.includes(k)).sort();
  assert.deepEqual(keys(after), keys(before), "the same files");
  for (const k of keys(before)) {
    assert.equal(after[k]!.sha, before[k]!.sha, `${k}: same bytes`);
    assert.ok(Math.abs(after[k]!.mtimeMs - before[k]!.mtimeMs) <= 2, `${k}: same mtime (${after[k]!.mtimeMs} vs ${before[k]!.mtimeMs})`);
  }
}

/** A new folder under the OS temp folder for `fn`, removed afterwards whatever `fn` did. */
export async function withScratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "t3sm-failure-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const SYSTEM_TEXT: Record<string, string> = {
  ENOSPC: "no space left on device", EROFS: "read-only file system", EACCES: "permission denied", EPERM: "operation not permitted",
  EBUSY: "resource busy or locked", EIO: "i/o error",
};

/**
 * An error as Node's file system throws it (`code`, `errno`, `syscall`), for a disk full, a read-only folder, ...
 * `at`: worded as Node words it, path included (`EACCES: permission denied, open '<path>'`), so a test can check that
 * the text a user sees never shows the home folder; without it, `<code>: injected failure`.
 */
export function errno(code: string, at?: { syscall: string; path?: string }): NodeJS.ErrnoException {
  if (at === undefined) return Object.assign(new Error(`${code}: injected failure`), { code, errno: -1, syscall: "injected" });
  const text = `${code}: ${SYSTEM_TEXT[code] ?? "injected failure"}, ${at.syscall}${at.path !== undefined ? ` '${at.path}'` : ""}`;
  return Object.assign(new Error(text), { code, errno: -1, syscall: at.syscall, ...(at.path !== undefined ? { path: at.path } : {}) });
}

/**
 * The process died here. A test throws it from an injected hook, catches it, abandons the in-memory state and starts
 * a new run against the same folders. JavaScript still runs `finally` blocks after a throw, which a killed process
 * never does: so every hook that shares a `Life` throws Crash too once one of them did (see `faultyFs`, `MortalJournal`),
 * and nothing the dead run does afterwards reaches the disk through them.
 */
export class Crash extends Error {
  override name = "Crash";
  constructor(where: string) {
    super(`crash: ${where}`);
  }
}

/** What one simulated process shares: once dead, its hooks only throw Crash. `where`: the first place it died. */
export interface Life { dead: boolean; where: string | null }

export function life(): Life {
  return { dead: false, where: null };
}

/** Kills `l` at `where` and throws the Crash. */
export function die(l: Life, where: string): never {
  l.dead = true;
  l.where ??= where;
  throw new Crash(where);
}

/**
 * One fault: the call `op` (a method name of the deps object) on a path matching `path` (the call's first argument; any
 * when omitted). It fires on the matching call that comes after `after` matching calls have passed (default 0: the first
 * one), and on every matching call from then on (a closed T3 Code or a full disk stays so). `phase` "before" (default):
 * the call is not made; "after": the real call is made, then the error is thrown (e.g. killed right after the link).
 * A Crash as the error kills the deps' Life.
 * `data`: only calls whose data (the second argument, a string) matches too (e.g. one journal entry kind).
 * `partial` (phase "before" only): the real call is made with the first half of its data (the second argument, a string
 * or a Buffer), then the error is thrown: a write the disk filled up in the middle of.
 * `hits`: counts the calls the fault failed (shared by copies of the fault), so a test can show it fired.
 */
export interface Fault {
  op: string; path?: RegExp; error: NodeJS.ErrnoException; after?: number; phase?: "before" | "after"; data?: RegExp; partial?: boolean;
  hits?: { n: number };
}

/** The first half of a write's data (a string or a Buffer); anything else as it is. */
function half(d: unknown): unknown {
  if (typeof d === "string") return d.slice(0, Math.floor(d.length / 2));
  if (Buffer.isBuffer(d)) return d.subarray(0, Math.floor(d.length / 2));
  return d;
}

/**
 * `base` (AtomicWriteDeps, LinkFs, MaterializeFs, the importer's `{ utimes, stat }`, ...) with `faults` injected. Every
 * function-valued own property is wrapped; once `l` is dead, every call throws Crash whatever its op.
 */
export function faultyFs<T extends object>(base: T, faults: Fault[], l: Life = life()): T {
  const seen = new Map<Fault, number>();
  const out: Record<string, unknown> = {};
  for (const [op, fn] of Object.entries(base)) {
    if (typeof fn !== "function") { out[op] = fn; continue; }
    out[op] = async (...args: unknown[]): Promise<unknown> => {
      if (l.dead) throw new Crash(`${op} after death`);
      const path = typeof args[0] === "string" ? args[0] : "";
      let hit: Fault | undefined;
      for (const f of faults) {
        if (f.op !== op || (f.path && !f.path.test(path))) continue;
        if (f.data && !(typeof args[1] === "string" && f.data.test(args[1]))) continue;
        const n = seen.get(f) ?? 0; // every matching fault counts this call
        seen.set(f, n + 1);
        if (hit === undefined && n >= (f.after ?? 0)) hit = f;
      }
      const fail = (): never => {
        if (hit!.hits) hit!.hits.n++;
        if (hit!.error instanceof Crash) { l.dead = true; l.where ??= `${op} ${path}`; }
        throw hit!.error;
      };
      if (hit && (hit.phase ?? "before") === "before") {
        if (hit.partial) await Reflect.apply(fn as (...a: unknown[]) => unknown, base, [args[0], half(args[1]), ...args.slice(2)]);
        fail();
      }
      const r: unknown = await Reflect.apply(fn as (...a: unknown[]) => unknown, base, args);
      if (hit) fail();
      return r;
    };
  }
  return out as T;
}

/**
 * Runs `fn` with Node's own `node:fs/promises` failing as `faults` say, for every module (src/ code imports its named
 * functions; syncBuiltinESMExports re-binds them, as test/sources/claude.test.ts does), then puts the real functions
 * back whatever `fn` did. Reaches what has no seam of its own: the journal's appends, atomicWrite's temp file, a
 * converted transcript's temp file, sync.log.
 *
 * Ops: "open", "writeFile", "appendFile", "mkdir", "rename", "link", "unlink", "rm" (path: their first argument), plus
 * "write" (a file handle's writeFile,
 * appendFile or write; data: what it writes) and "sync" (its fsync), whose path is the one the handle was opened with.
 * A full disk is ENOSPC on "write" (with `partial`: half of it lands) or "sync"; a read-only or denied folder is
 * EROFS / EACCES on what creates a file ("open", "writeFile", "appendFile", "mkdir", "link", "rename").
 * Only calls on a path under `under` (the test's scratch folder) can fail.
 */
export async function withFsFaults<T>(under: string, faults: Fault[], fn: () => Promise<T>): Promise<T> {
  const real = {
    open: fsp.open, writeFile: fsp.writeFile, appendFile: fsp.appendFile, mkdir: fsp.mkdir, rename: fsp.rename, link: fsp.link, unlink: fsp.unlink, rm: fsp.rm,
  };
  const prefix = under.replace(/\\/g, "/");
  // Under `under`, then `path` anywhere in the rest (which starts with "/").
  const mine = (f: Fault): Fault => ({ ...f, path: new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=/)${f.path ? `(?=.*(?:${f.path.source}))` : ""}`) });
  const scoped = faults.map(mine);
  // The faults are tested against forward-slash paths.
  const slash = (p: unknown): string => String(p).replace(/\\/g, "/");
  type Put = (d: unknown) => Promise<unknown>;
  const ops = {
    ...real,
    open: (p: string, ...rest: unknown[]) => Reflect.apply(real.open, fsp, [p, ...rest]) as Promise<FileHandle>,
    write: (_p: string, data: unknown, put: Put) => put(data),
    sync: (_p: string, run: () => Promise<unknown>) => run(),
  };
  const io = faultyFs(ops, scoped);
  /** A handle whose writes and fsync go through the faults, under the path it was opened with. */
  const handle = (path: string, fh: FileHandle): FileHandle => new Proxy(fh, {
    get(target, prop): unknown {
      const v: unknown = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      const m = v as (...a: unknown[]) => Promise<unknown>;
      if (prop === "writeFile" || prop === "appendFile" || prop === "write") {
        return (data: unknown, ...rest: unknown[]) => io.write(path, data, (d) => Reflect.apply(m, target, [d, ...rest]));
      }
      if (prop === "sync" || prop === "datasync") return () => io.sync(path, () => Reflect.apply(m, target, []));
      return (...a: unknown[]) => Reflect.apply(m, target, a);
    },
  });
  const patched: Record<string, unknown> = {
    open: async (p: unknown, ...rest: unknown[]) => handle(slash(p), await io.open(slash(p), ...rest)),
  };
  for (const op of ["writeFile", "appendFile", "mkdir", "rename", "link", "unlink", "rm"] as const) {
    const f = io[op] as (...a: unknown[]) => Promise<unknown>;
    // faultyFs and the real call both get the path with forward slashes (Node takes them on Windows too).
    patched[op] = (p: unknown, ...rest: unknown[]) => f(slash(p), ...rest);
  }
  const target = fsp as unknown as Record<string, unknown>;
  const saved = Object.fromEntries(Object.keys(patched).map((k) => [k, target[k]]));
  Object.assign(target, patched);
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    Object.assign(target, saved);
    syncBuiltinESMExports();
  }
}

/**
 * One read that goes wrong: a `node:fs` createReadStream of a path matching `path`. The stream delivers the file's first
 * `afterBytes` bytes (default 0), then waits for `wait` when given (a slow read: a OneDrive placeholder being fetched),
 * then fails with `code` (EBUSY, EIO, EPERM: a placeholder that cannot be read now), or without `code` delivers the
 * rest. `hits`: the reads it took over, so a test can show it fired (a discovery-cache hit reads nothing).
 */
export interface ReadFault { path: RegExp; code?: string; afterBytes?: number; wait?: () => Promise<void>; hits?: { n: number } }

/**
 * Runs `fn` with `node:fs` createReadStream (every transcript scan, Codex's zstd frames, the title reader) failing as
 * `faults` say, for every module (syncBuiltinESMExports re-binds the named import), then puts the real one back. Only
 * paths under `under` (the test's scratch folder) are matched. The faulty stream is a real Readable (Codex pipes it).
 */
export async function withReadFaults<T>(under: string, faults: ReadFault[], fn: () => Promise<T>): Promise<T> {
  const target = fs as unknown as Record<string, unknown>;
  const real = fs.createReadStream;
  const prefix = `${under.replace(/\\/g, "/")}/`;
  target.createReadStream = (p: unknown, o?: unknown): Readable => {
    const path = String(p).replace(/\\/g, "/");
    const f = path.startsWith(prefix) ? faults.find((x) => x.path.test(path)) : undefined;
    if (f === undefined) return Reflect.apply(real, fs, [p, o]) as Readable;
    if (f.hits) f.hits.n++;
    async function* bytes(): AsyncGenerator<Buffer> {
      const all: Buffer[] = [];
      for await (const c of Reflect.apply(real, fs, [p, o]) as AsyncIterable<Buffer>) all.push(c);
      const b = Buffer.concat(all);
      const k = Math.min(f!.afterBytes ?? 0, b.length);
      if (k > 0) yield b.subarray(0, k);
      if (f!.wait) await f!.wait();
      if (f!.code !== undefined) throw errno(f!.code, { syscall: "read", path: String(p) });
      if (k < b.length) yield b.subarray(k);
    }
    return Readable.from(bytes(), { objectMode: false });
  };
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    target.createReadStream = real;
    syncBuiltinESMExports();
  }
}

/**
 * A Journal of one simulated process. `crashOn(entry)` decides where an append dies: "before" (nothing written),
 * "torn" (half the line written, no newline: killed in the middle of the write) or "after" (written and synced, then
 * killed). Once its Life is dead, every append throws Crash and writes nothing.
 */
export class MortalJournal extends Journal {
  readonly life: Life;
  readonly crashOn: (e: JournalEntry) => "before" | "torn" | "after" | null;

  constructor(file: string, l: Life, crashOn: (e: JournalEntry) => "before" | "torn" | "after" | null = () => null) {
    super(file);
    this.life = l;
    this.crashOn = crashOn;
  }

  override async append(e: JournalEntry): Promise<void> {
    if (this.life.dead) throw new Crash(`journal ${e.t} after death`);
    const how = this.crashOn(e);
    if (how === "before") die(this.life, `journal ${e.t} before`);
    if (how === "torn") {
      const line = JSON.stringify(e) + "\n";
      appendFileSync(this.file, line.slice(0, Math.floor(line.length / 2)));
      die(this.life, `journal ${e.t} torn`);
    }
    await super.append(e);
    if (how === "after") die(this.life, `journal ${e.t} after`);
  }
}

/**
 * When T3 Code goes away. `at` "call": the nth call of `method` never reaches T3 Code (rejects, nothing applied);
 * "return": T3 Code applies it, the answer is lost (rejects); "after": it is applied and answered, and T3 Code is gone
 * right after. `blip`: only the one failing call fails (at "after": the next call), then T3 Code answers again.
 */
export interface Closing { method: string; nth: number; at: "call" | "return" | "after"; blip?: boolean }

export interface T3Link {
  /** The api to hand to the code under test. Its `close` always succeeds (closing a dead link is not an error). */
  api: T3Api;
  /** T3 Code goes away now: every later call rejects with the link's error until `up()`. */
  down(): void;
  /** T3 Code is back (restarted, same data). */
  up(): void;
  readonly isDown: boolean;
  /** Calls made through the link, per method: those that reached T3 Code and those refused while it was down. */
  counts: Map<string, number>;
}

/** `base` (usually a fake T3 Code's api) behind a connection that fails with `error()` as `when` says (or `down()`). */
export function t3Link(base: T3Api, error: () => Error, when?: Closing): T3Link {
  let state: "up" | "once" | "down" = "up";
  const counts = new Map<string, number>();
  const api = new Proxy(base, {
    get(target, prop, receiver): unknown {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || prop === "close" || typeof prop !== "string") return value;
      return async (...args: unknown[]): Promise<unknown> => {
        const n = (counts.get(prop) ?? 0) + 1;
        counts.set(prop, n);
        const hit = when !== undefined && when.method === prop && when.nth === n;
        if (hit && when.at === "call") state = when.blip ? "once" : "down";
        if (state !== "up") {
          if (state === "once") state = "up";
          throw error();
        }
        const r: unknown = await Reflect.apply(value as (...a: unknown[]) => unknown, target, args);
        if (hit && when.at === "return") { state = when.blip ? "up" : "down"; throw error(); }
        if (hit && when.at === "after") state = when.blip ? "once" : "down";
        return r;
      };
    },
  });
  return {
    api, counts,
    down() { state = "down"; },
    up() { state = "up"; },
    get isDown() { return state !== "up"; },
  };
}
