// Discovery reads several transcripts at once (the ordered window) and must give exactly what a sequential pass gives:
// the same sessions in the same order, the same lastErrors in the same order and the same discovery cache bytes.
// Synthetic transcripts in temp folders; reads are delayed by setImmediate turns (no timers), stats come from a
// precomputed map so every run sees the same file records.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, readdir, readFile, stat as fsStat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { tempDir } from "../tempDir.ts";
import { createClaudeAdapter, scanTranscript, type ScanResult } from "../../src/sources/claude.ts";
import { createCodexAdapter, scanRollout } from "../../src/sources/codex.ts";
import { createPiAdapter } from "../../src/sources/pi.ts";
import { createNativeAdapter, type NativeScan } from "../../src/sources/native.ts";
import { scanConcurrency, SCAN_CONCURRENCY, type Env } from "../../src/sources/types.ts";
import type { ReadOptions } from "../../src/sources/jsonl.ts";
import { defaultConfig } from "../../src/core/config.ts";
import { statSafe } from "../../src/core/fsutil.ts";
import type { Config, DiscoveredSession, SourceFile } from "../../src/core/types.ts";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const OLD = new Date("2026-01-02T00:00:00Z");
const LATER = new Date("2026-01-05T00:00:00Z");
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const cid = (n: number) => `0190cccc-0000-7000-8000-${String(n).padStart(12, "0")}`;

const turns = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};
/** A delay in setImmediate turns, seeded by the path (FNV-1a): neighbours finish in a scrambled order. */
const delayFor = (path: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) h = Math.imul(h ^ path.charCodeAt(i), 0x01000193) >>> 0;
  return 1 + (h % 13);
};
const errno = (code: string): Error => Object.assign(new Error(`synthetic ${code}`), { code });

// ---------- synthetic Claude transcripts ----------

function claudeTranscript(n: number, cwd: string): string {
  const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, n % 60, s)).toISOString();
  return [
    { type: "user", sessionId: uid(n), cwd, timestamp: t(1), entrypoint: "cli", message: { role: "user", content: `question ${n}` } },
    { type: "assistant", sessionId: uid(n), cwd, timestamp: t(2), message: { role: "assistant", content: [{ type: "text", text: `answer ${n}` }] } },
    { type: "user", sessionId: uid(n), cwd, timestamp: t(3), message: { role: "user", content: `follow-up ${n}` } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n";
}

async function putFile(path: string, data: string | Buffer, when: Date = OLD): Promise<string> {
  await writeFile(path, data);
  await utimes(path, when, when);
  return path;
}

async function claudeFolder(projects: string, name: string, from: number, count: number): Promise<string[]> {
  const dir = join(projects, name);
  await mkdir(dir, { recursive: true });
  const out: string[] = [];
  for (let n = from; n < from + count; n++) out.push(await putFile(join(dir, `${uid(n)}.jsonl`), claudeTranscript(n, "C:/work/demo")));
  return out;
}

// ---------- synthetic Codex rollouts ----------

const cts = (n: number, s: number) => new Date(Date.UTC(2026, 0, 2, 0, n % 60, s)).toISOString();
function rollout(n: number, id: string): string {
  return [
    { timestamp: cts(n, 0), type: "session_meta", payload: { id, timestamp: cts(n, 0), cwd: "C:/work/demo", originator: "demo" } },
    { timestamp: cts(n, 1), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `task ${n}` }] } },
    { timestamp: cts(n, 2), type: "event_msg", payload: { type: "user_message", message: `task ${n}` } },
    { timestamp: cts(n, 3), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `done ${n}` }] } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n";
}

// ---------- the corpus ----------

interface Corpus {
  home: string;
  config: Config;
  /** Precomputed stats of every transcript (and the projects folders), so every run sees the same records. */
  stats: Map<string, SourceFile>;
  claude: { eacces: string; enoent: string; gone: string; eperm: string; brokenProjects: string };
  codex: { eacces: string };
}

/**
 * 40 Claude transcripts over 3 project folders plus a backup folder, split over two accounts with a third account
 * between them whose projects folder cannot be stat'ed; 12 Codex rollouts (2 compressed, one of them a second copy of
 * a plain session).
 */
async function corpus(): Promise<Corpus> {
  const home = tempDir("t3sm-scanorder-");
  const personal = join(home, ".claude", "projects");
  const broken = join(home, ".claude-broken", "projects");
  const org = join(home, ".claude-org", "projects");
  await mkdir(broken, { recursive: true });
  const a = await claudeFolder(personal, "C--work-demo-a", 1, 12);
  const b = await claudeFolder(personal, "C--work-demo-b", 13, 12);
  const c = await claudeFolder(org, "C--work-demo-c", 25, 10);
  const bak = await claudeFolder(org, "C--work-demo-c.bak-20260101-000000", 35, 6);
  const day2 = join(home, ".codex", "sessions", "2026", "01", "02");
  const day3 = join(home, ".codex", "sessions", "2026", "01", "03");
  await mkdir(day2, { recursive: true });
  await mkdir(day3, { recursive: true });
  const codex: string[] = [];
  for (let n = 1; n <= 10; n++) {
    const day = n <= 5 ? day2 : day3;
    codex.push(await putFile(join(day, `rollout-2026-01-0${n <= 5 ? 2 : 3}T00-00-${String(n).padStart(2, "0")}-${cid(n)}.jsonl`), rollout(n, cid(n))));
  }
  await putFile(join(day2, `rollout-2026-01-02T00-00-11-${cid(11)}.jsonl.zst`), zstdCompressSync(Buffer.from(rollout(11, cid(11)))));
  await putFile(join(day3, `rollout-2026-01-03T00-00-12-${cid(12)}.jsonl.zst`), zstdCompressSync(Buffer.from(rollout(12, cid(7)))));
  const stats = new Map<string, SourceFile>();
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else stats.set(p, (await statSafe(p))!);
    }
  };
  await walk(home);
  for (const p of [personal, org]) stats.set(p, (await statSafe(p))!);
  const config = defaultConfig([
    { id: "personal", home: join(home, ".claude"), displayName: "Personal", accentColor: null },
    { id: "broken", home: join(home, ".claude-broken"), displayName: "Broken", accentColor: null },
    { id: "org", home: join(home, ".claude-org"), displayName: "Org", accentColor: null },
  ]);
  return {
    home, config, stats,
    claude: { eacces: a[3]!, enoent: b[5]!, gone: c[2]!, eperm: bak[1]!, brokenProjects: broken },
    codex: { eacces: codex[4]! },
  };
}

interface Run {
  claude: DiscoveredSession[];
  claudeErrors: { path: string; error: string }[];
  codex: DiscoveredSession[];
  codexErrors: { path: string; error: string }[];
  claudeCache: Buffer;
  codexCache: Buffer;
  maxClaude: number;
  maxCodex: number;
}

interface RunOptions { n?: number; vars?: NodeJS.ProcessEnv; jitter?: boolean }

/** One discovery pass of both adapters with a fresh state folder; the hooks inject the corpus's failures. */
async function runPass(k: Corpus, o: RunOptions): Promise<Run> {
  const stateDir = tempDir("t3sm-scanorder-state-");
  const env: Env = {
    home: k.home, platform: process.platform, now: () => NOW, config: k.config, stateDir, env: o.vars ?? {},
    ...(o.n !== undefined ? { scanConcurrency: o.n } : {}),
  };
  const stat = async (p: string): Promise<SourceFile | null> => {
    if (p === k.claude.gone) return null;
    if (p === k.claude.eperm || p === k.claude.brokenProjects) throw errno("EPERM");
    return k.stats.get(p) ?? statSafe(p);
  };
  let inClaude = 0, maxClaude = 0, inCodex = 0, maxCodex = 0;
  const claude = createClaudeAdapter({
    stat,
    scan: async (p: string, ro: ReadOptions): Promise<ScanResult> => {
      inClaude++;
      maxClaude = Math.max(maxClaude, inClaude);
      try {
        if (o.jitter === true) await turns(delayFor(p));
        if (p === k.claude.eacces) throw errno("EACCES");
        if (p === k.claude.enoent) throw errno("ENOENT");
        return await scanTranscript(p, ro);
      } finally { inClaude--; }
    },
  });
  const codex = createCodexAdapter({
    stat,
    scan: async (p: string, ro: ReadOptions): Promise<NativeScan> => {
      inCodex++;
      maxCodex = Math.max(maxCodex, inCodex);
      try {
        if (o.jitter === true) await turns(delayFor(p));
        if (p === k.codex.eacces) throw errno("EACCES");
        return await scanRollout(p, ro);
      } finally { inCodex--; }
    },
  });
  const claudeSessions = await collect(claude.discover(env));
  const codexSessions = await collect(codex.discover(env));
  return {
    claude: claudeSessions, claudeErrors: claude.lastErrors, codex: codexSessions, codexErrors: codex.lastErrors,
    claudeCache: await readFile(join(stateDir, "cache", "claude-discovery.json")),
    codexCache: await readFile(join(stateDir, "cache", "codex-discovery.json")),
    maxClaude, maxCodex,
  };
}

async function collect(it: AsyncIterable<DiscoveredSession>): Promise<DiscoveredSession[]> {
  const out: DiscoveredSession[] = [];
  for await (const s of it) out.push(s);
  return out;
}

function assertSameAs(actual: Run, sequential: Run): void {
  assert.deepEqual(actual.claude, sequential.claude);
  assert.deepEqual(actual.claudeErrors, sequential.claudeErrors);
  assert.deepEqual(actual.codex, sequential.codex);
  assert.deepEqual(actual.codexErrors, sequential.codexErrors);
  assert.ok(actual.claudeCache.equals(sequential.claudeCache), "claude cache bytes differ");
  assert.ok(actual.codexCache.equals(sequential.codexCache), "codex cache bytes differ");
}

test("scanConcurrency: env.scanConcurrency, else T3SM_SCAN_CONCURRENCY 1..64, else 8", () => {
  const base: Env = { home: "/h", platform: "linux", now: () => NOW, config: defaultConfig([]), stateDir: "/s", env: {} };
  assert.equal(SCAN_CONCURRENCY, 8);
  assert.equal(scanConcurrency(base), 8);
  assert.equal(scanConcurrency({ ...base, env: { T3SM_SCAN_CONCURRENCY: "3" } }), 3);
  assert.equal(scanConcurrency({ ...base, env: { T3SM_SCAN_CONCURRENCY: " 64 " } }), 64);
  for (const bad of ["abc", "100", "0", "-1", "", "2.5"]) assert.equal(scanConcurrency({ ...base, env: { T3SM_SCAN_CONCURRENCY: bad } }), 8, bad);
  assert.equal(scanConcurrency({ ...base, scanConcurrency: 2, env: { T3SM_SCAN_CONCURRENCY: "5" } }), 2);
});

test("sequential characterization: the corpus's failures land in lastErrors in enumeration order", async () => {
  const k = await corpus();
  const seq = await runPass(k, { n: 1 });
  assert.equal(seq.claude.length, 36); // 40 transcripts, 4 failures
  assert.equal(seq.codex.length, 11); // 12 rollouts, 1 failure
  assert.equal(seq.maxClaude, 1);
  assert.equal(seq.maxCodex, 1);
  const errs = new Map(seq.claudeErrors.map((e) => [e.path, e.error]));
  assert.equal(errs.get(k.claude.eacces), "EACCES");
  assert.equal(errs.get(k.claude.enoent), "ENOENT");
  assert.equal(errs.get(k.claude.gone), "stat failed");
  assert.equal(errs.get(k.claude.eperm), "EPERM");
  assert.equal(errs.get(k.claude.brokenProjects), "EPERM");
  assert.equal(seq.claudeErrors.length, 5);
  // The broken account sits between the other two: its error comes after every personal file's, before every org one's.
  const at = (p: string) => seq.claudeErrors.findIndex((e) => e.path === p);
  assert.ok(at(k.claude.eacces) < at(k.claude.brokenProjects) && at(k.claude.enoent) < at(k.claude.brokenProjects));
  assert.ok(at(k.claude.brokenProjects) < at(k.claude.gone) && at(k.claude.brokenProjects) < at(k.claude.eperm));
  assert.deepEqual(seq.codexErrors, [{ path: k.codex.eacces, error: "EACCES" }]);
  const converted = seq.codex.filter((s) => s.mode === "convert");
  assert.deepEqual(converted.map((s) => [s.nativeId, s.flags.includes("duplicate-file")]).sort(), [[cid(11), false], [cid(7), true]].sort());
  // Repeatable: a second sequential run on the same corpus gives the same bytes.
  assertSameAs(await runPass(k, { n: 1 }), seq);
});

test("8 at a time with jittered reads: same sessions, lastErrors and cache bytes as one at a time", async () => {
  const k = await corpus();
  const seq = await runPass(k, { n: 1, jitter: true });
  const par = await runPass(k, { jitter: true });
  assertSameAs(par, seq);
  assert.ok(par.maxClaude > 1, `claude reads at once: ${par.maxClaude}`);
  assert.ok(par.maxCodex > 1, `codex reads at once: ${par.maxCodex}`);
  assert.ok(par.maxClaude <= 8 && par.maxCodex <= 8);
  for (const n of [2, 3, 5, 64]) assertSameAs(await runPass(k, { n, jitter: true }), seq);
});

// ---------- the window's width, on a clean single folder (stats are microtasks, so a window fills at once) ----------

interface Clean { home: string; env: (o: { n?: number; vars?: NodeJS.ProcessEnv }) => Env; files: string[]; stats: Map<string, SourceFile> }

async function clean(count = 20): Promise<Clean> {
  const home = tempDir("t3sm-scanorder-clean-");
  const files = await claudeFolder(join(home, ".claude", "projects"), "C--work-demo", 1, count);
  const stats = new Map<string, SourceFile>();
  for (const f of files) stats.set(f, (await statSafe(f))!);
  const config = defaultConfig([{ id: "personal", home: join(home, ".claude"), displayName: "Personal", accentColor: null }]);
  return {
    home, files, stats,
    env: (o) => ({
      home, platform: process.platform, now: () => NOW, config, stateDir: tempDir("t3sm-scanorder-state-"), env: o.vars ?? {},
      ...(o.n !== undefined ? { scanConcurrency: o.n } : {}),
    }),
  };
}

async function widthOf(k: Clean, o: { n?: number; vars?: NodeJS.ProcessEnv }): Promise<number> {
  let inFlight = 0, max = 0;
  const ad = createClaudeAdapter({
    stat: async (p) => k.stats.get(p) ?? statSafe(p),
    scan: async (p, ro) => {
      inFlight++;
      max = Math.max(max, inFlight);
      try { await turns(delayFor(p)); return await scanTranscript(p, ro); } finally { inFlight--; }
    },
  });
  const all = await collect(ad.discover(k.env(o)));
  assert.equal(all.length, k.files.length);
  assert.deepEqual(ad.lastErrors, []);
  return max;
}

test("reads at once: 8 by default, T3SM_SCAN_CONCURRENCY=3 gives 3, \"abc\" and \"100\" are ignored", async () => {
  const k = await clean();
  assert.equal(await widthOf(k, {}), 8);
  assert.equal(await widthOf(k, { vars: { T3SM_SCAN_CONCURRENCY: "3" } }), 3);
  assert.equal(await widthOf(k, { vars: { T3SM_SCAN_CONCURRENCY: "abc" } }), 8);
  assert.equal(await widthOf(k, { vars: { T3SM_SCAN_CONCURRENCY: "100" } }), 8);
  assert.equal(await widthOf(k, { n: 1 }), 1);
});

test("EMFILE when more than 3 reads run at once: each such file is retried alone, nothing reported, same result", async () => {
  const k = await clean();
  const pass = async (n: number | undefined, limitAt: number | null) => {
    let inFlight = 0, emfile = 0;
    const scanned: string[] = [];
    const ad = createClaudeAdapter({
      stat: async (p) => k.stats.get(p) ?? statSafe(p),
      onScan: (p) => scanned.push(p),
      scan: async (p, ro) => {
        inFlight++;
        try {
          if (limitAt !== null && inFlight > limitAt) { emfile++; throw errno("EMFILE"); }
          await turns(delayFor(p));
          return await scanTranscript(p, ro);
        } finally { inFlight--; }
      },
    });
    const env = k.env(n !== undefined ? { n } : {});
    const sessions = await collect(ad.discover(env));
    return { sessions, errors: ad.lastErrors, emfile, scanned, cache: await readFile(join(env.stateDir, "cache", "claude-discovery.json")) };
  };
  const seq = await pass(1, null);
  const par = await pass(undefined, 3);
  assert.ok(par.emfile > 0, "no read ever hit the limit");
  assert.deepEqual(par.errors, []);
  assert.deepEqual(par.sessions, seq.sessions);
  assert.ok(par.cache.equals(seq.cache));
  assert.deepEqual([...new Set(par.scanned)].sort(), [...k.files].sort()); // every file read, the failed ones again
});

test("a file that grows between its stat and its read: cached under the stat's size, read again next pass", async () => {
  const k = await clean(10);
  const grown = k.files[4]!;
  const before = (await fsStat(grown)).size;
  const env = k.env({});
  const scanned: string[] = [];
  let grow = true;
  const ad = createClaudeAdapter({
    onScan: (p) => scanned.push(p),
    scan: async (p, ro) => {
      if (p === grown && grow) { grow = false; await appendFile(p, claudeTranscript(99, "C:/work/demo").split("\n")[0]! + "\n"); }
      await turns(delayFor(p));
      return scanTranscript(p, ro);
    },
  });
  await collect(ad.discover(env));
  assert.deepEqual(ad.lastErrors, []);
  const cached = JSON.parse(await readFile(join(env.stateDir, "cache", "claude-discovery.json"), "utf8")) as { entries: Record<string, { size: number }> };
  assert.equal(cached.entries[grown]!.size, before);
  assert.ok((await fsStat(grown)).size > before);
  scanned.length = 0;
  const again = await collect(ad.discover(env));
  assert.equal(again.length, 10);
  assert.deepEqual(scanned, [grown]); // only the changed file is read on the warm pass, once
});

test("a consumer that leaves after 5 sessions: no cache write, no temp file, every started read settled", async () => {
  const k = await clean(20);
  const env = k.env({});
  await collect(createClaudeAdapter().discover(env));
  const cacheDir = join(env.stateDir, "cache");
  const cacheFile = join(cacheDir, "claude-discovery.json");
  const bytes = await readFile(cacheFile);
  for (const f of k.files) await utimes(f, LATER, LATER); // a full pass would now rewrite every entry
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    let inFlight = 0, started = 0;
    const ad = createClaudeAdapter({
      scan: async (p, ro) => {
        inFlight++;
        started++;
        try {
          await turns(delayFor(p));
          if (p === k.files[6]) throw errno("EACCES"); // a failure among the started reads must not escape either
          return await scanTranscript(p, ro);
        } finally { inFlight--; }
      },
    });
    let seen = 0;
    for await (const s of ad.discover(env)) {
      void s;
      if (++seen === 5) break;
    }
    assert.equal(inFlight, 0, "a read was still running after discover returned");
    assert.ok(started > 5 && started < 20, `started ${started}`);
    await turns(20);
    assert.deepEqual(unhandled, []);
    assert.ok((await readFile(cacheFile)).equals(bytes), "the cache file changed");
    assert.deepEqual(await readdir(cacheDir), ["claude-discovery.json"]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  // Control: a full pass does rewrite it, so the check above was not vacuous.
  await collect(createClaudeAdapter().discover(env));
  assert.ok(!(await readFile(cacheFile)).equals(bytes));
});

test("native: errors raised while listing keep their place among the files' errors", async () => {
  const stateDir = tempDir("t3sm-scanorder-native-");
  const paths = Array.from({ length: 10 }, (_, i) => join(stateDir, "fake", `p${i}.jsonl`));
  const failing = new Set([paths[1]!, paths[2]!, paths[7]!]);
  const result: NativeScan = {
    id: "x", cwd: "C:/work/demo", startedAt: null, updatedAt: null, messageCount: 1, visibleUserCount: 1,
    corruptLines: 0, cwdOffsetBytes: 0, cwdReadable: true, subagent: false,
  };
  const pass = async (n: number) => {
    const ad = createNativeAdapter({
      id: "pi",
      cacheFile: "fake-discovery.json",
      root: () => join(stateDir, "fake"),
      stemFallback: true,
      scan: async () => result,
      async *files(_env, onError) {
        for (let i = 0; i < paths.length; i++) {
          if (i === 4) onError(join(stateDir, "fake", "dir-x"), "EACCES");
          yield paths[i]!;
        }
        onError(join(stateDir, "fake", "dir-y"), "EPERM");
      },
    }, {
      stat: async (p) => ({ path: p, size: 10, mtimeMs: OLD.getTime(), atimeMs: OLD.getTime() }),
      scan: async (p) => {
        await turns(delayFor(p));
        if (failing.has(p)) throw errno("EACCES");
        return { ...result, id: p };
      },
    });
    const env: Env = { home: stateDir, platform: process.platform, now: () => NOW, config: defaultConfig([]), stateDir: join(stateDir, `s${n}`), env: {}, scanConcurrency: n };
    const sessions = await collect(ad.discover(env));
    return { sessions, errors: ad.lastErrors };
  };
  const seq = await pass(1);
  assert.deepEqual(seq.errors.map((e) => e.path), [paths[1], paths[2], join(stateDir, "fake", "dir-x"), paths[7], join(stateDir, "fake", "dir-y")]);
  const par = await pass(8);
  assert.deepEqual(par, seq);
});

// ---------- a folder that cannot be listed ----------

/**
 * Runs `fn` with fs/promises' readdir failing with the code `fail(dir)` returns (null: the real readdir). The adapters
 * import readdir by name; syncBuiltinESMExports carries the swap to those bindings, and the finally puts it back.
 */
async function withReaddir<T>(fail: (dir: string) => string | null, fn: () => Promise<T>): Promise<T> {
  const fsp = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const real = fsp.readdir;
  fsp.readdir = (async (p: Parameters<typeof real>[0], o?: Parameters<typeof real>[1]) => {
    const code = fail(String(p));
    if (code !== null) throw errno(code);
    return real(p, o as never);
  }) as typeof real;
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    fsp.readdir = real;
    syncBuiltinESMExports();
  }
}

test("a Claude project folder that cannot be listed (EACCES, EMFILE) is reported at its place; a missing one stays silent", async () => {
  const k = await corpus();
  const folderB = join(k.home, ".claude", "projects", "C--work-demo-b");
  for (const code of ["EACCES", "EMFILE"]) {
    const seq = await withReaddir((d) => (d === folderB ? code : null), () => runPass(k, { n: 1 }));
    assert.equal(seq.claude.length, 25, `${code}: the 11 readable sessions of that folder are not discovered`); // 36 - 11
    assert.deepEqual(seq.claudeErrors.filter((e) => e.path === folderB), [{ path: folderB, error: code }]);
    assert.ok(!seq.claudeErrors.some((e) => e.path === k.claude.enoent), "that folder's files are not reached");
    const at = (p: string) => seq.claudeErrors.findIndex((e) => e.path === p);
    assert.ok(at(folderB) < at(k.claude.brokenProjects), "reported in enumeration order, before the next account's");
    assertSameAs(await withReaddir((d) => (d === folderB ? code : null), () => runPass(k, { jitter: true })), seq);
  }
  const gone = await withReaddir((d) => (d === folderB ? "ENOENT" : null), () => runPass(k, { n: 1 }));
  assert.ok(!gone.claudeErrors.some((e) => e.path === folderB), "a folder gone since its parent was listed is silent");
  const notDir = await withReaddir((d) => (d === folderB ? "ENOTDIR" : null), () => runPass(k, { n: 1 }));
  assert.ok(!notDir.claudeErrors.some((e) => e.path === folderB));
});

test("a Codex day folder that cannot be listed is reported in T3's order; the other days are read", async () => {
  const k = await corpus();
  const day3 = join(k.home, ".codex", "sessions", "2026", "01", "03");
  for (const code of ["EACCES", "EMFILE"]) {
    const seq = await withReaddir((d) => (d === day3 ? code : null), () => runPass(k, { n: 1 }));
    // Days are walked newest first: day 03's error comes before day 02's unreadable rollout.
    assert.deepEqual(seq.codexErrors, [{ path: day3, error: code }, { path: k.codex.eacces, error: "EACCES" }]);
    assert.equal(seq.codex.length, 5, "the 5 day-02 rollouts besides the failing one, plus the converted copy"); // 4 + 1
    assertSameAs(await withReaddir((d) => (d === day3 ? code : null), () => runPass(k, { jitter: true })), seq);
  }
});

test("a Pi project folder that cannot be listed is reported; a missing sessions folder stays silent", async () => {
  const root = tempDir("t3sm-scanorder-pi-");
  await mkdir(join(root, "a"), { recursive: true });
  await mkdir(join(root, "b"), { recursive: true });
  await putFile(join(root, "a", "one.jsonl"), "{}\n");
  await putFile(join(root, "b", "two.jsonl"), "{}\n");
  const result: NativeScan = {
    id: "pi-1", cwd: "C:/work/demo", startedAt: null, updatedAt: null, messageCount: 1, visibleUserCount: 1,
    corruptLines: 0, cwdOffsetBytes: 0, cwdReadable: true, subagent: false,
  };
  const pass = async (dir: string) => {
    const ad = createPiAdapter({ scan: async () => result });
    const env: Env = {
      home: root, platform: process.platform, now: () => NOW, config: defaultConfig([]), stateDir: tempDir("t3sm-scanorder-pistate-"),
      env: { PI_CODING_AGENT_SESSION_DIR: dir },
    };
    const sessions = await collect(ad.discover(env));
    return { sessions, errors: ad.lastErrors };
  };
  for (const code of ["EACCES", "EMFILE"]) {
    const r = await withReaddir((d) => (d === join(root, "b") ? code : null), () => pass(root));
    assert.deepEqual(r.errors, [{ path: join(root, "b"), error: code }]);
    assert.equal(r.sessions.length, 1);
  }
  const missing = await pass(join(root, "nothing-here"));
  assert.deepEqual([missing.sessions, missing.errors], [[], []]);
});

// ---------- where the active check reads the clock ----------

test("the active check reads the clock when the read ends, never at commit: a file read before the clock moved stays active", async () => {
  // Two files, both changed 1 minute before NOW, read 2 at a time. The first read to start waits until the second has
  // ended, then moves the clock 20 minutes on and ends. Read at the end of each read, the clock makes the second file
  // active and the first not; read at commit (after both ended) it would make neither active, and read before the
  // read (at the stat) both.
  const MOVED = NOW + 20 * 60_000;
  const mtimeMs = NOW - 60_000;
  const pin = async (discover: (env: Env, scan: <R>(p: string, r: () => Promise<R>) => Promise<R>) => Promise<Array<{ path: string; flags: string[] }>>) => {
    let clock = NOW;
    const order: string[] = [];
    let secondEnded = false;
    // Bounded: if the second read never ends (it does not run beside the first), the first stops waiting and the test
    // fails on `starved` instead of hanging. A throw here would only become a read error, so a flag it is. The bound is
    // a fail-safe, not the pass condition: a turn takes microseconds, so 1,000,000 of them leave seconds for a real read
    // on a slow disk or a busy threadpool, while a true starvation still ends the wait in bounded time.
    const MAX_WAIT_TURNS = 1_000_000;
    let starved = false;
    const scan = async <R>(p: string, read: () => Promise<R>): Promise<R> => {
      order.push(p);
      if (order.length === 1) {
        for (let i = 0; !secondEnded; i++) {
          if (i >= MAX_WAIT_TURNS) { starved = true; break; }
          await turns(1);
        }
        await turns(3); // the second task has taken its clock reading by now
        clock = MOVED;
        return read();
      }
      try { return await read(); } finally { secondEnded = true; }
    };
    const env: Env = {
      home: tempDir("t3sm-scanorder-at-"), platform: process.platform, now: () => clock, config: defaultConfig([]),
      stateDir: tempDir("t3sm-scanorder-atstate-"), env: {}, scanConcurrency: 2,
    };
    const sessions = await discover(env, scan);
    assert.ok(!starved, "the second read ran beside the first and ended");
    assert.equal(sessions.length, 2);
    const active = (p: string) => sessions.find((s) => s.path === p)!.flags.includes("active");
    assert.deepEqual([active(order[0]!), active(order[1]!)], [false, true], `first started ${order[0]}`);
  };

  const k = await clean(2);
  await pin(async (env, scan) => {
    const ad = createClaudeAdapter({
      stat: async (p) => ({ ...k.stats.get(p)!, mtimeMs }),
      scan: (p, ro) => scan(p, () => scanTranscript(p, ro)),
    });
    const config = defaultConfig([{ id: "personal", home: join(k.home, ".claude"), displayName: "Personal", accentColor: null }]);
    return (await collect(ad.discover({ ...env, config }))).map((s) => ({ path: s.file.path, flags: s.flags }));
  });

  const fake = tempDir("t3sm-scanorder-atnative-");
  const paths = [join(fake, "a.jsonl"), join(fake, "b.jsonl")];
  await pin(async (env, scan) => {
    const ad = createNativeAdapter({
      id: "pi", cacheFile: "fake-discovery.json", root: () => fake, stemFallback: true,
      scan: async () => { throw new Error("not used"); },
      async *files() { yield* paths; },
    }, {
      stat: async (p) => ({ path: p, size: 10, mtimeMs, atimeMs: mtimeMs }),
      scan: (p) => scan(p, async (): Promise<NativeScan> => ({
        id: p, cwd: "C:/work/demo", startedAt: null, updatedAt: null, messageCount: 1, visibleUserCount: 1,
        corruptLines: 0, cwdOffsetBytes: 0, cwdReadable: true, subagent: false,
      })),
    });
    return (await collect(ad.discover(env))).map((s) => ({ path: s.file.path, flags: s.flags }));
  });
});
