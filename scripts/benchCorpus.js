/**
 * What `npm run bench` (scripts/bench.js) measures against: a synthetic corpus, the environment a child runs in, and the
 * table it prints. Pure helpers, kept apart from the runner so the tests can import them.
 *
 * The corpus is invented text in the record shapes the adapters read (test/fixtures/{claude,codex,pi}/generate.ts).
 * It is deterministic: a seeded generator (mulberry32), fixed timestamps from 2026-01-01 and file times set to fixed
 * past dates, so two builds with one seed hold the same bytes and the same times. Nothing here reads the clock, the
 * environment or a real agent folder; everything is written under the `root` it is given.
 */
import { closeSync, mkdirSync, openSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

const MIB = 1024 * 1024;
const DAY_MS = 86_400_000;
/** The folder of the post-tidy state, next to `state/` under the corpus root. */
export const TIDIED_DIR = "state-tidied";

const PROJECT_FOLDERS = 20;
const DEMO_T3_VERSION = "0.1.14-nightly.20261203.5651";
const WORDS = ("alpha beta gamma delta orchid ember lantern quartz river maple copper violet harbor meadow signal ribbon compass " +
  "thistle anchor pebble velvet cobalt saffron meridian fjord willow ladder prism kettle summit marble tundra paper cipher " +
  "garden lattice ripple beacon timber jasper atlas basil comet drift echo falcon glacier").split(" ");

/** mulberry32: a 32-bit seeded generator returning floats in [0, 1). */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (rand, lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const hex = (rand, n) => Array.from({ length: n }, () => "0123456789abcdef"[int(rand, 0, 15)]).join("");
const uuid = (rand) => `${hex(rand, 8)}-${hex(rand, 4)}-4${hex(rand, 3)}-${"89ab"[int(rand, 0, 3)]}${hex(rand, 3)}-${hex(rand, 12)}`;
const pad = (n, w = 2) => String(n).padStart(w, "0");
const iso = (ms) => new Date(ms).toISOString();

/** Invented text of a seeded length (a few words up to a short paragraph). */
function text(rand) {
  const n = int(rand, 3, 60);
  return Array.from({ length: n }, () => WORDS[int(rand, 0, WORDS.length - 1)]).join(" ");
}

/** The file time of the n-th file written: fixed, in the past, one minute apart. */
const mtimeOf = (n) => new Date(Date.UTC(2026, 1, 1) + n * 60_000);

function writeFixed(path, content, mtime) {
  writeFileSync(path, content);
  utimesSync(path, mtime, mtime);
}

// ---------- transcripts ----------

/** Claude Code: `lines` records, user and assistant turns, with a tool call and its result now and then. */
function claudeRecords(rand, id, k, lines, t0) {
  const out = [];
  for (let i = 0; i < lines; i++) {
    const base = { sessionId: id, uuid: uuid(rand), timestamp: iso(t0 + i * 1000), cwd: `C:/work/demo-${k}`, entrypoint: "cli" };
    if (i % 2 === 0) {
      const toolResult = i > 0 && i % 10 === 4;
      out.push({
        type: "user",
        message: { role: "user", content: toolResult ? [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] : text(rand) },
        ...base,
      });
    } else {
      const content = [{ type: "text", text: text(rand) }];
      if (i % 10 === 3) content.push({ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } });
      out.push({ type: "assistant", message: { role: "assistant", content }, ...base });
    }
  }
  return out;
}

/** Codex: a session_meta and a turn_context, then turns of a user message, its event copy, the reply and a usage record. */
function codexRecords(rand, id, k, lines, t0) {
  const ts = (i) => iso(t0 + i * 1000);
  const msg = (i, role, body) => ({
    timestamp: ts(i), ordinal: i, type: "response_item",
    payload: { type: "message", id: `msg-${i}`, role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text: body }] },
  });
  const out = [
    { timestamp: ts(0), ordinal: 0, type: "session_meta", payload: { session_id: id, id, timestamp: ts(0), cwd: `C:/work/demo-${k}`, originator: "demo" } },
    { timestamp: ts(1), ordinal: 1, type: "turn_context", payload: { turn_id: "turn-1", cwd: `C:/work/demo-${k}`, model: "demo-model" } },
  ];
  while (out.length < lines) {
    const ask = text(rand);
    for (const make of [
      (i) => msg(i, "user", ask),
      (i) => ({ timestamp: ts(i), ordinal: i, type: "event_msg", payload: { type: "user_message", message: ask } }),
      (i) => msg(i, "assistant", text(rand)),
      (i) => ({ timestamp: ts(i), ordinal: i, type: "token_usage_record", payload: { turn_id: "turn-1", usage: {} } }),
    ]) if (out.length < lines) out.push(make(out.length));
  }
  return out;
}

/** Pi: a session record, then message entries chained by parentId. */
function piRecords(rand, id, k, lines, t0) {
  const out = [{ type: "session", version: 3, id, timestamp: iso(t0), cwd: `C:/work/demo-${k}` }];
  for (let i = 1; i < lines; i++) {
    const role = i % 2 === 1 ? "user" : "assistant";
    out.push({
      type: "message", id: `e${i}`, parentId: i === 1 ? null : `e${i - 1}`, timestamp: iso(t0 + i * 1000),
      message: { role, content: [{ type: "text", text: text(rand) }], timestamp: t0 + i * 1000 },
    });
  }
  return out;
}

const toJsonl = (records) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";

// ---------- the state folder after `t3sm tidy` ----------

/** A run id as `newRunId` writes it (UTC `YYYYMMDD-HHMMSS-xxxx`) for the instant `ms`. */
function runIdAt(rand, ms) {
  const d = iso(ms);
  return `${d.slice(0, 4)}${d.slice(5, 7)}${d.slice(8, 10)}-${d.slice(11, 13)}${d.slice(14, 16)}${d.slice(17, 19)}-${hex(rand, 4)}`;
}

const journalLine = (rand, runId, k, at) => JSON.stringify({
  t: "imported", runId, harness: "claude", nativeId: uuid(rand), threadId: `import:claudeAgent:${uuid(rand)}`,
  source: { path: `C:/work/demo-${k}/${hex(rand, 8)}.jsonl`, size: int(rand, 1000, 900000), mtimeMs: at },
});

/** Lines of `imported` entries of one run, until they come to at least `bytes`. */
function journalBlock(rand, runId, bytes) {
  const lines = [];
  let n = 0;
  while (n < bytes) {
    const l = journalLine(rand, runId, int(rand, 0, PROJECT_FOLDERS - 1), Date.UTC(2025, 11, 1)) + "\n";
    lines.push(l);
    n += l.length;
  }
  return lines.join("");
}

function planJson(runId, createdAt) {
  return JSON.stringify({
    version: 1, createdAt, t3Version: DEMO_T3_VERSION, runId,
    items: [], projectsToCreate: [], projectDefaults: [], instancesToCreate: [], mirrorCopies: [],
  }, null, 2) + "\n";
}

/**
 * `state-tidied/`: what a state folder looks like after `t3sm tidy`: a journal of the few most recent runs (their
 * file-time entries already folded away), the `journal.<run>.bak.jsonl` backups folding left (never deleted by t3sm),
 * and the run folders, the newest 20 of which tidy keeps. Every run id is dated 2026, so "older than 30 days" is the same
 * on every run of the bench.
 */
function buildTidied(root, rand, o) {
  const dir = join(root, TIDIED_DIR);
  mkdirSync(dir, { recursive: true });
  const ids = Array.from({ length: o.runFolders }, (_, k) => ({ id: runIdAt(rand, Date.UTC(2026, 0, 1, 9) + k * 2 * DAY_MS + k * 37_000), at: Date.UTC(2026, 0, 1, 9) + k * 2 * DAY_MS + k * 37_000 }));
  for (const { id, at } of ids) {
    const run = join(dir, "runs", id);
    mkdirSync(run, { recursive: true });
    writeFixed(join(run, "plan.json"), planJson(id, iso(at)), new Date(at));
    writeFixed(join(run, "plan.md"), `# Plan ${id}\n\nSynthetic plan for the benchmark.\n`, new Date(at));
  }
  // The journal: the 12 newest runs, each a start, 100 imports and an end.
  let journal = "";
  for (const { id, at } of ids.slice(-12)) {
    journal += JSON.stringify({ t: "run-start", runId: id, at: iso(at), command: "sync" }) + "\n";
    for (let i = 0; i < 100; i++) journal += journalLine(rand, id, int(rand, 0, PROJECT_FOLDERS - 1), at) + "\n";
    journal += JSON.stringify({ t: "run-end", runId: id, at: iso(at + 60_000), status: "ok" }) + "\n";
  }
  const lastAt = ids.length > 0 ? ids[ids.length - 1].at : Date.UTC(2026, 0, 1);
  writeFixed(join(dir, "journal.jsonl"), journal, new Date(lastAt));
  // The backups: each tidy fold left one full copy of the journal as it was. Chunked: one seeded block, repeated.
  const files = Math.max(1, Math.ceil(o.backupsMb / 20));
  const target = Math.ceil((o.backupsMb * MIB) / files);
  for (let n = 0; n < files; n++) {
    const at = Date.UTC(2026, 0, 1, 8) + n * DAY_MS;
    const id = runIdAt(rand, at);
    const block = Buffer.from(journalBlock(rand, id, Math.min(MIB, target)));
    const path = join(dir, `journal.${id}.bak.jsonl`);
    const fd = openSync(path, "w");
    try {
      for (let written = 0; written < target; written += block.length) writeSync(fd, block);
    } finally {
      closeSync(fd);
    }
    utimesSync(path, new Date(at), new Date(at));
  }
}

// ---------- the corpus ----------

/**
 * Writes the corpus under `root` and returns its two state folders' parent paths: `home` (the scratch home holding
 * `.claude`, `.codex` and `.pi`), `state` (an empty state folder for the runs; the post-tidy one is `state-tidied/`
 * next to it), and the number and bytes of the transcript files.
 */
export function buildCorpus(root, o) {
  const rand = mulberry32(o.seed);
  const home = join(root, "home");
  const state = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(state, { recursive: true });
  let files = 0;
  let bytes = 0;
  let n = 0;
  const put = (path, records) => {
    const content = toJsonl(records);
    mkdirSync(dirname(path), { recursive: true });
    writeFixed(path, content, mtimeOf(n++));
    files++;
    bytes += Buffer.byteLength(content);
  };
  const t0 = (j) => Date.UTC(2026, 0, 1) + j * 3_600_000;

  for (let j = 0; j < o.claude; j++) {
    const k = j % PROJECT_FOLDERS;
    const id = uuid(rand);
    put(join(home, ".claude", "projects", `C--work-demo-${k}`, `${id}.jsonl`), claudeRecords(rand, id, k, o.lines, t0(j)));
  }
  for (let j = 0; j < o.codex; j++) {
    const k = j % PROJECT_FOLDERS;
    const id = uuid(rand);
    const day = pad((j % 28) + 1);
    put(join(home, ".codex", "sessions", "2026", "01", day, `rollout-2026-01-${day}T00-00-00-${id}.jsonl`), codexRecords(rand, id, k, o.lines, t0(j)));
  }
  for (let j = 0; j < o.pi; j++) {
    const k = j % PROJECT_FOLDERS;
    const id = uuid(rand);
    const day = pad((j % 28) + 1);
    put(join(home, ".pi", "agent", "sessions", `--C--work-demo-${k}--`, `2026-01-${day}T00-00-00-000Z_${id}.jsonl`), piRecords(rand, id, k, o.lines, t0(j)));
  }
  buildTidied(root, rand, o);
  return { home, state, files, bytes };
}

// ---------- the child's environment ----------

/** Names (any case) a bench child never inherits: another account, another agent's home, or t3sm's own switches. */
const DROPPED = /^(claude_config_dir|codex_home|pi_coding_agent_session_dir|pi_coding_agent_dir|xdg_data_home|t3sm_.*)$/i;
/** Names benchEnv sets itself: any spelling of them in `base` goes, so only the set one is left. */
const SET = /^(home|userprofile|appdata|localappdata|no_color)$/i;

/**
 * The environment a bench child runs in: a copy of `base` (PATH and SystemRoot stay) without CLAUDE_CONFIG_DIR, the other
 * agents' homes, XDG_DATA_HOME and every T3SM_* name (whatever their case), and with the scratch home and state folder:
 * HOME, USERPROFILE and T3SM_HOME, T3SM_LANG=en and NO_COLOR=1, and on Windows APPDATA and LOCALAPPDATA under the home.
 */
export function benchEnv(base, s) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || DROPPED.test(k) || SET.test(k)) continue;
    env[k] = v;
  }
  env.HOME = s.home;
  env.USERPROFILE = s.home;
  env.T3SM_HOME = s.state;
  env.T3SM_LANG = "en";
  env.NO_COLOR = "1";
  if (s.platform === "win32") {
    env.APPDATA = join(s.home, "AppData", "Roaming");
    env.LOCALAPPDATA = join(s.home, "AppData", "Local");
  }
  return env;
}

// ---------- the table ----------

/** The median; the mean of the two middle values for an even count. The input is not reordered. */
export function median(xs) {
  if (xs.length === 0) throw new RangeError("median of no values");
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** A Markdown table (what, runs, median and best time in ms), then one line describing the machine. */
export function formatTable(rows, machine) {
  const ms = (x) => String(Math.round(x));
  const lines = [
    "| What | Runs | Median (ms) | Best (ms) |",
    "| --- | ---: | ---: | ---: |",
    ...rows.map((r) => `| ${r.what} | ${r.runs} | ${ms(r.medianMs)} | ${ms(r.minMs)} |`),
    "",
    `Machine: ${machine}`,
  ];
  return lines.join("\n") + "\n";
}
