#!/usr/bin/env node
/**
 * `npm run bench`: how long t3sm takes to start and to read, on a synthetic corpus, in a temp folder.
 *
 *   node scripts/bench.js [--claude 1500] [--codex 300] [--pi 100] [--lines 120] [--runs 5] [--backups-mb 120]
 *                         [--run-folders 40] [--seed 1] [--keep] [--out <file.json>]
 *
 * It never reads your sessions or your state folder: the corpus (scripts/benchCorpus.js) is built under the OS temp
 * folder, and every child runs with HOME, USERPROFILE and T3SM_HOME pointed into it and without CLAUDE_CONFIG_DIR
 * (benchEnv). It makes no network call and never starts T3 Code. It kills only the children it started (spawnSync's
 * own timeout). `--doctor-child <home>` is internal: the doctor row runs `runDoctor` inside such a child.
 */
import { spawnSync } from "node:child_process";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "./build.js";
import { TIDIED_DIR, benchEnv, buildCorpus, formatTable, median } from "./benchCorpus.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);
const CHILD_TIMEOUT_MS = 300_000;

const DEFAULTS = { claude: 1500, codex: 300, pi: 100, lines: 120, runs: 5, backupsMb: 120, runFolders: 40, seed: 1 };
const NUMBER_FLAGS = { "--claude": "claude", "--codex": "codex", "--pi": "pi", "--lines": "lines", "--runs": "runs", "--backups-mb": "backupsMb", "--run-folders": "runFolders", "--seed": "seed" };

function usage(message) {
  process.stderr.write(`${message}\nUsage: node scripts/bench.js ${Object.keys(NUMBER_FLAGS).map((f) => `[${f} <n>]`).join(" ")} [--keep] [--out <file>]\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { ...DEFAULTS, keep: false, out: null, doctorChild: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--keep") o.keep = true;
    else if (a === "--out" || a === "--doctor-child") {
      const v = argv[++i];
      if (v === undefined || v === "") usage(`${a} needs a value`);
      if (a === "--out") o.out = v; else o.doctorChild = v;
    } else if (Object.hasOwn(NUMBER_FLAGS, a)) {
      const v = argv[++i];
      const n = Number(v);
      if (v === undefined || !/^\d+$/.test(v) || !Number.isSafeInteger(n)) usage(`${a} needs a whole number`);
      o[NUMBER_FLAGS[a]] = n;
    } else usage(`Unknown option: ${a}`);
  }
  if (o.runs < 1) usage("--runs must be at least 1");
  return o;
}

/** The real path, lower-cased on Windows (8.3 names and drive-letter case), for comparing two paths. */
function canon(p) {
  const r = realpathSync.native(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/** Throws unless `p` is inside the OS temp folder. */
function assertUnderTmp(p) {
  const rel = relative(canon(os.tmpdir()), canon(p));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`refusing to use ${p}: it is not under the temp folder ${os.tmpdir()}`);
}

/** One child run: its wall time in ms. Aborts on a surprise (a timeout, a signal, an unexpected exit code) so no row times an error path. */
function timeChild(args, env, cwd, okCodes = [0]) {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, args, { env, cwd, encoding: "utf8", timeout: CHILD_TIMEOUT_MS, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  const ms = performance.now() - t0;
  if (r.error || r.signal !== null || !okCodes.includes(r.status)) {
    const why = r.error ? String(r.error.message) : r.signal !== null ? `signal ${r.signal}` : `exit ${r.status}`;
    throw new Error(`${args.map((a) => (a.startsWith(REPO) ? relative(REPO, a) : a)).join(" ")} failed (${why})\n${(r.stderr || r.stdout || "").slice(0, 600)}`);
  }
  return { ms, stdout: r.stdout };
}

const row = (what, samples) => ({ what, runs: samples.length, medianMs: median(samples), minMs: Math.min(...samples), samplesMs: samples });

// ---------- the doctor row ----------

/**
 * Runs inside a child whose environment came from benchEnv: runDoctor over defaultDoctorDeps (the real local checks on
 * the corpus) with fixed latencies standing in for what needs T3 Code or starts a program. Prints one JSON line.
 */
async function doctorChild(homeArg) {
  const home = canon(homeArg);
  assertUnderTmp(home);
  if (Object.keys(process.env).some((k) => k.toUpperCase() === "CLAUDE_CONFIG_DIR")) throw new Error("CLAUDE_CONFIG_DIR reached the doctor child");
  if (canon(os.homedir()) !== home) throw new Error(`the doctor child's home is ${os.homedir()}, not the scratch home`);
  assertUnderTmp(process.env.T3SM_HOME ?? "");
  const src = (p) => import(pathToFileURL(join(REPO, "src", p)).href);
  const { runDoctor, defaultDoctorDeps } = await src("ops/doctor.ts");
  const { TESTED_VERSIONS } = await src("t3/compat.ts");
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const claudeHome = join(home, ".claude");
  const instance = { instanceId: "claudeAgent", driver: "claudeAgent", homePath: claudeHome, displayName: "Claude", accentColor: null, email: "demo@example.com", authStatus: "authenticated", enabled: true, availability: "available" };
  const api = {
    version: TESTED_VERSIONS.at(-1), environmentId: null,
    providerInstances: async () => { await delay(40); return [{ ...instance }]; },
    getConfig: async () => { await delay(40); return { settings: { providerInstances: { claudeAgent: { driver: "claudeAgent", config: { homePath: claudeHome } } } }, providers: [] }; },
    listThreads: async () => { await delay(80); return []; },
    threadSessions: async () => ({ ok: false, why: "gone" }),
    close: async () => { await delay(20); },
  };
  const deps = {
    ...defaultDoctorDeps({ home, env: process.env }),
    readRuntime: async () => ({ origin: "http://127.0.0.1:3773", port: 3773, serverVersion: TESTED_VERSIONS.at(-1), pid: process.pid }),
    probe: async () => { await delay(20); return true; },
    resolveCli: () => join(home, ".t3", "bin", "t3"),
    connect: async () => { await delay(400); return api; },
    findBin: (name) => join(home, "bin", name),
    binVersion: async () => { await delay(450); return "1.0.0"; },
    scheduleStatus: async () => { await delay(350); return { kind: "demo", installed: false, nextRun: null, detail: null }; },
  };
  const t0 = performance.now();
  const { checks } = await runDoctor(deps);
  const ms = performance.now() - t0;
  process.stdout.write(JSON.stringify({ ms, checks: checks.map((c) => ({ id: c.id, status: c.status })) }) + "\n");
}

// ---------- the run ----------

function describeMachine(corpus) {
  const cpus = os.cpus();
  return `${(cpus[0]?.model ?? "unknown CPU").trim()}, ${cpus.length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.type()} ${os.release()}, Node ${process.versions.node}, ` +
    `corpus ${corpus.files} transcripts (${(corpus.bytes / 2 ** 20).toFixed(1)} MB)`;
}

function run(o) {
  const root = mkdtempSync(join(os.tmpdir(), "t3sm-bench-"));
  assertUnderTmp(root);
  try {
    process.stderr.write(`Building the corpus in ${root}\n`);
    const corpus = buildCorpus(root, o);
    const tidied = join(root, TIDIED_DIR);
    // An installed copy: under node_modules, so bin/entry.mjs runs dist/ (no type stripping), as a global install does.
    const pkg = join(root, "node_modules", "t3code-session-manager");
    mkdirSync(pkg, { recursive: true });
    cpSync(join(REPO, "bin"), join(pkg, "bin"), { recursive: true });
    copyFileSync(join(REPO, "package.json"), join(pkg, "package.json"));
    copyFileSync(join(REPO, "CHANGELOG.md"), join(pkg, "CHANGELOG.md"));
    build(join(REPO, "src"), join(pkg, "dist"));

    const scratch = { home: corpus.home, platform: process.platform };
    const envFor = (state, extra = {}) => ({ ...benchEnv(process.env, { ...scratch, state }), ...extra });
    const flags = ["--lang", "en", "--no-color"];
    const checkoutBin = join(REPO, "bin", "t3sm.mjs");
    const installedBin = join(pkg, "bin", "t3sm.mjs");
    const env = envFor(corpus.state);
    const rows = [];
    const startup = (what, args) => {
      timeChild(args, env, root); // one warm-up run, discarded
      rows.push(row(what, Array.from({ length: o.runs }, () => timeChild(args, env, root).ms)));
    };
    const cold = (what, extra) => {
      const e = envFor(corpus.state, extra);
      rows.push(row(what, Array.from({ length: o.runs }, () => {
        assertUnderTmp(corpus.state);
        rmSync(join(corpus.state, "cache"), { recursive: true, force: true }); // "cold": no t3sm discovery cache (the OS file cache stays)
        return timeChild([installedBin, "scan", ...flags], e, root).ms;
      })));
    };

    startup("bare Node (node -e 0)", ["-e", "0"]);
    startup("--version, checkout (src/)", [checkoutBin, "--version", ...flags]);
    startup("--version, installed (dist/)", [installedBin, "--version", ...flags]);
    startup("--help, checkout (src/)", [checkoutBin, "--help", ...flags]);
    startup("--help, installed (dist/)", [installedBin, "--help", ...flags]);
    cold("scan, cold, 1 read at a time (installed)", { T3SM_SCAN_CONCURRENCY: "1" });
    cold("scan, cold, default (installed)", {});
    timeChild([installedBin, "scan", ...flags], env, root); // fills the discovery cache for the warm row (and doctor)
    rows.push(row("scan, warm (installed)", Array.from({ length: o.runs }, () => timeChild([installedBin, "scan", ...flags], env, root).ms)));
    rows.push(row("status (installed)", Array.from({ length: o.runs }, () => timeChild([installedBin, "status", ...flags], env, root, [0, 10]).ms)));
    const tidiedEnv = envFor(tidied);
    rows.push(row(`status after tidy, ${o.backupsMb} MB of journal backups (installed)`, Array.from({ length: o.runs }, () => timeChild([installedBin, "status", ...flags], tidiedEnv, root, [0, 10]).ms)));
    const doctorRuns = Array.from({ length: o.runs }, () => {
      const out = timeChild([SELF, "--doctor-child", corpus.home], env, root).stdout.trim().split("\n").at(-1);
      const r = JSON.parse(out);
      // The fakes must have been used: a doctor that stopped before the T3 session would time something else.
      const status = (id) => r.checks.find((c) => c.id === id)?.status;
      const harness = r.checks.filter((c) => c.id.startsWith("harness:"));
      if (status("t3-token") !== "ok" || harness.length !== 4 || r.checks.some((c) => c.status === "fail")) {
        throw new Error(`the doctor row did not run the whole path:\n${r.checks.map((c) => `  ${c.id}: ${c.status}`).join("\n")}`);
      }
      return r.ms;
    });
    rows.push(row("doctor, in-process, fake T3 Code and fixed latencies (checkout)", doctorRuns));

    const machine = describeMachine(corpus);
    process.stdout.write("\n" + formatTable(rows, machine));
    process.stdout.write("\nCold means no t3sm discovery cache; the OS file cache is not dropped. Rows run in this order; doctor sees the cache the warm scan left.\n");
    if (o.out !== null) {
      const out = resolve(o.out);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify({ machine, node: process.versions.node, options: { ...o, out: undefined, doctorChild: undefined }, corpus: { transcripts: corpus.files, bytes: corpus.bytes }, rows }, null, 2) + "\n");
      process.stderr.write(`Wrote ${out}\n`);
    }
    if (o.keep) process.stderr.write(`Kept ${root}\n`);
  } finally {
    if (!o.keep) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.doctorChild !== null) await doctorChild(opts.doctorChild);
else run(opts);
