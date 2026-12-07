import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { tempDir } from "../tempDir.ts";
import { benchEnv, buildCorpus, formatTable, median } from "../../scripts/benchCorpus.js";
import { createClaudeAdapter } from "../../src/sources/claude.ts";
import { createCodexAdapter } from "../../src/sources/codex.ts";
import { createPiAdapter } from "../../src/sources/pi.ts";
import { defaultConfig } from "../../src/core/config.ts";
import { parseJournal } from "../../src/core/journal.ts";
import { MB } from "../../src/core/stateSize.ts";
import { inspectDisk, runsHeldByJournal } from "../../src/ops/tidyPlan.ts";
import { latestPlan } from "../../src/ops/runFolders.ts";
import { readPlan } from "../../src/cli/commands/apply.ts";
import type { DiscoveredSession } from "../../src/core/types.ts";
import type { Env, SourceAdapter } from "../../src/sources/types.ts";

const SMALL = { claude: 5, codex: 3, pi: 2, lines: 12, seed: 1, backupsMb: 1, runFolders: 4 };

interface Found { rel: string; size: number; mtimeMs: number; hash: string }

/** Every file under `root` (folders are not listed: their times are not part of what the corpus promises), sorted. */
function walk(root: string): Found[] {
  const out: Found[] = [];
  const visit = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { visit(p); continue; }
      const st = statSync(p);
      out.push({ rel: relative(root, p).split(sep).join("/"), size: st.size, mtimeMs: st.mtimeMs, hash: createHash("sha256").update(readFileSync(p)).digest("hex") });
    }
  };
  visit(root);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

async function collect(it: AsyncIterable<DiscoveredSession>): Promise<DiscoveredSession[]> {
  const out: DiscoveredSession[] = [];
  for await (const s of it) out.push(s);
  return out;
}

test("buildCorpus: the same seed gives the same files, bytes and file times; another seed changes the bytes", () => {
  const a = tempDir("t3sm-bench-a-");
  const b = tempDir("t3sm-bench-b-");
  const c = tempDir("t3sm-bench-c-");
  buildCorpus(a, SMALL);
  buildCorpus(b, SMALL);
  buildCorpus(c, { ...SMALL, seed: 2 });
  const [fa, fb, fc] = [walk(a), walk(b), walk(c)];
  assert.ok(fa.length > 0);
  assert.deepEqual(fa, fb);
  assert.notDeepEqual(fa.map((f) => f.hash), fc.map((f) => f.hash), "another seed, other bytes");
});

test("buildCorpus: every file time is a fixed past date, never the clock", () => {
  const root = tempDir("t3sm-bench-times-");
  buildCorpus(root, SMALL);
  const files = walk(root);
  const newest = Math.max(...files.map((f) => f.mtimeMs));
  assert.ok(newest < Date.parse("2026-06-01T00:00:00Z"), `a file is dated ${new Date(newest).toISOString()}`);
});

test("buildCorpus: the corpus is under the root, with the counts, folders and totals it reports", () => {
  const root = tempDir("t3sm-bench-root-");
  const c = buildCorpus(root, { ...SMALL, claude: 30 });
  const real = realpathSync.native(root).toLowerCase();
  for (const f of walk(root)) assert.ok(realpathSync.native(join(root, f.rel)).toLowerCase().startsWith(real + sep), f.rel);
  assert.ok(realpathSync.native(c.home).toLowerCase().startsWith(real + sep));
  assert.ok(realpathSync.native(c.state).toLowerCase().startsWith(real + sep));
  const transcripts = walk(c.home).filter((f) => f.rel.endsWith(".jsonl"));
  assert.equal(transcripts.length, 35);
  assert.equal(c.files, 35);
  assert.equal(c.bytes, transcripts.reduce((n, f) => n + f.size, 0));
  assert.equal(readdirSync(join(c.home, ".claude", "projects")).length, 20, "20 project folders");
});

test("buildCorpus: the Claude, Codex and Pi adapters discover every transcript, with no error and no flag", async () => {
  const root = tempDir("t3sm-bench-adapters-");
  const c = buildCorpus(root, { ...SMALL, claude: 25 });
  const env: Env = {
    home: c.home, platform: process.platform, now: () => Date.parse("2026-06-01T00:00:00Z"), stateDir: join(root, "state"), env: {}, readOnly: true,
    config: defaultConfig([{ id: "claudeAgent", home: join(c.home, ".claude"), displayName: "Claude", accentColor: null }]),
  };
  const run = async (a: SourceAdapter & { lastErrors: { path: string; error: string }[] }, want: number): Promise<void> => {
    const sessions = await collect(a.discover(env));
    assert.equal(sessions.length, want, a.id);
    assert.deepEqual(a.lastErrors, [], a.id);
    assert.deepEqual(sessions.filter((s) => s.flags.length > 0).map((s) => [s.nativeId, s.flags]), [], a.id);
    assert.ok(sessions.every((s) => s.cwd !== null && s.messageCount > 0 && s.cwd.startsWith("C:/work/demo-")), a.id);
    assert.equal(new Set(sessions.map((s) => s.nativeId)).size, want, `${a.id}: ids are unique`);
  };
  await run(createClaudeAdapter(), 25);
  await run(createCodexAdapter(), 3);
  await run(createPiAdapter(), 2);
});

test("buildCorpus: state-tidied holds a short recent journal, run folders and backups; tidy would still find work", async () => {
  const root = tempDir("t3sm-bench-tidied-");
  const c = buildCorpus(root, { ...SMALL, claude: 1, codex: 1, pi: 1, lines: 6, backupsMb: 101, runFolders: 25 });
  const tidied = join(root, "state-tidied");
  const all = walk(tidied);
  const backups = all.filter((f) => /^journal\..+\.bak\.jsonl$/.test(f.rel));
  assert.ok(backups.reduce((n, f) => n + f.size, 0) >= 101 * MB, "the backups total at least backupsMb");
  assert.ok(c.state !== tidied && statSync(c.state).isDirectory());

  const text = readFileSync(join(tidied, "journal.jsonl"), "utf8");
  const p = parseJournal(text);
  assert.equal(p.corrupt, 0);
  assert.ok(p.entries.length > 0);
  assert.equal(p.entries.some((e) => e.t === "mtime-bump" || e.t === "mtime-restore"), false, "a tidied journal has none of the folded file-time entries");
  assert.equal(runsHeldByJournal(text, process.platform).size, 0);

  // Fixed instant: the run ids are dated in 2026, so what is "older than 30 days" never depends on the real clock.
  const now = Date.parse("2026-12-06T00:00:00Z");
  const report = await inspectDisk(tidied, { now, platform: process.platform, plans: "always" });
  assert.equal(report.over, true);
  assert.ok(report.size.backups >= 101 * MB);
  assert.equal(report.runs?.skipped, null);
  assert.equal(report.runs?.remove.length, 5, "25 run folders, the 20 newest stay");
  assert.equal(report.journal?.runs, 0);

  const plan = await latestPlan(tidied);
  assert.ok(plan !== null);
  assert.equal((await readPlan(plan)).version, 1);
});

test("benchEnv: scratch home and state, no other account, agent or t3sm variable, PATH kept", () => {
  const base: NodeJS.ProcessEnv = {
    PATH: "/usr/bin", SystemRoot: "C:\\Windows", FOO: "bar", HOME: "/real", USERPROFILE: "C:\\real",
    CLAUDE_CONFIG_DIR: "/real/.claude-org", CODEX_HOME: "/real/.codex", PI_CODING_AGENT_DIR: "/real/pi", PI_CODING_AGENT_SESSION_DIR: "/real/pi/s",
    XDG_DATA_HOME: "/real/share", T3SM_CLI: "/real/t3", T3SM_HOME: "/real/state", T3SM_LANG: "pt", NO_COLOR: undefined,
  };
  const keep = { ...base };
  const e = benchEnv(base, { home: "/scratch/home", state: "/scratch/state", platform: "linux" });
  assert.deepEqual(base, keep, "the input is left alone");
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "XDG_DATA_HOME", "T3SM_CLI"]) assert.equal(e[k], undefined, k);
  assert.equal(e.PATH, "/usr/bin");
  assert.equal(e.SystemRoot, "C:\\Windows");
  assert.equal(e.FOO, "bar");
  assert.equal(e.HOME, "/scratch/home");
  assert.equal(e.USERPROFILE, "/scratch/home");
  assert.equal(e.T3SM_HOME, "/scratch/state");
  assert.equal(e.T3SM_LANG, "en");
  assert.equal(e.NO_COLOR, "1");
  assert.equal(e.APPDATA, undefined, "APPDATA and LOCALAPPDATA are set on Windows only");
  assert.deepEqual(Object.keys(e).filter((k) => /^t3sm_/i.test(k)).sort(), ["T3SM_HOME", "T3SM_LANG"]);
});

test("benchEnv: names match whatever their case, and a Windows run gets APPDATA and LOCALAPPDATA under the scratch home", () => {
  const base: NodeJS.ProcessEnv = { Path: "C:\\bin", Claude_Config_Dir: "x", codex_home: "y", Userprofile: "C:\\real", home: "C:\\real", t3sm_Home: "z", AppData: "C:\\real\\AppData", XDG_data_home: "q" };
  const e = benchEnv(base, { home: "C:\\scratch\\home", state: "C:\\scratch\\state", platform: "win32" });
  assert.equal(e.Path, "C:\\bin");
  assert.deepEqual(Object.keys(e).filter((k) => /^(claude_config_dir|codex_home|xdg_data_home)$/i.test(k)), []);
  assert.deepEqual(Object.keys(e).filter((k) => /^(userprofile|home|appdata|localappdata|t3sm_home)$/i.test(k)).sort(), ["APPDATA", "HOME", "LOCALAPPDATA", "T3SM_HOME", "USERPROFILE"]);
  assert.ok(e.APPDATA!.startsWith("C:\\scratch\\home"));
  assert.ok(e.LOCALAPPDATA!.startsWith("C:\\scratch\\home"));
});

test("median: the middle value, the mean of the two middle ones for an even count, and the input is not reordered", () => {
  const xs = [5, 1, 3];
  assert.equal(median(xs), 3);
  assert.deepEqual(xs, [5, 1, 3]);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
  assert.throws(() => median([]), RangeError);
});

test("formatTable: one row per input and one machine line", () => {
  const out = formatTable([
    { what: "--version (installed)", runs: 5, medianMs: 120.4, minMs: 110 },
    { what: "scan, cold", runs: 5, medianMs: 3400, minMs: 3300.7 },
  ], "Demo CPU, 8 cores, Node 24");
  const lines = out.trimEnd().split("\n");
  const rows = lines.filter((l) => l.startsWith("|"));
  assert.equal(rows.length, 2 + 2, "a header, its rule and one line per row");
  assert.ok(rows[2]!.includes("--version (installed)") && rows[2]!.includes("120"));
  assert.ok(rows[3]!.includes("scan, cold") && rows[3]!.includes("3400"));
  assert.equal(lines.filter((l) => l.includes("Demo CPU, 8 cores, Node 24")).length, 1);
});
