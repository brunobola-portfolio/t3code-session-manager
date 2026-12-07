// Paths and transcripts that are hard to read or change under t3sm: (a) a project folder and a transcript path over 260
// characters, (b) non-ASCII and emoji in folder names, titles and session ids (a trailing dot and a trailing space too,
// which Node creates as they are on every OS), (c) a transcript whose read fails (EBUSY, EIO, EPERM: a OneDrive
// placeholder that cannot be read now) or is slow, (d) a transcript that grows or is deleted between the plan and the
// import, and during the wave itself. The real adapters (src/sources) read real files in a scratch home; the real
// planner writes plan.md and plan.json; applyPlan runs against the fake T3 Code. Synthetic content and `C:/work/...`
// project roots only (a root under the temp folder would be classified a temp folder and skipped).
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { applyPlan, type ApplyDeps } from "../../src/apply/apply.ts";
import { writeFreshPlan } from "../../src/cli/commands/plan.ts";
import type { Io } from "../../src/cli/main.ts";
import { defaultConfig, saveConfig } from "../../src/core/config.ts";
import { WRITE_TEMP_RE } from "../../src/core/fsutil.ts";
import { Journal, pendingMtimePaths } from "../../src/core/journal.ts";
import { encodeClaudeProjectDir, normalizeCwd, pathKey, sameCwd } from "../../src/core/paths.ts";
import type { JournalEntry, Plan, PlanItem } from "../../src/core/types.ts";
import { failedImports, filterForSync } from "../../src/ops/sync.ts";
import { createClaudeAdapter, type ClaudeAdapter } from "../../src/sources/claude.ts";
import { createCodexAdapter } from "../../src/sources/codex.ts";
import type { SourceAdapter } from "../../src/sources/types.ts";
import type { T3Api } from "../../src/t3/api.ts";
import { DAY, fakeT3, inst, type FakeT3 } from "../apply/fake-t3.ts";
import { snapshot } from "../ops/helpers.ts";
import { assertSameFiles, withReadFaults, withScratch, type ReadFault } from "./helpers.ts";

const uid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const codexId = (n: number): string => `0190bbbb-0000-7000-8000-${String(n).padStart(12, "0")}`;

/** getConfig reporting claudeAgent's home, so the planner maps the temp account onto it (as disk.test.ts does). */
function withHome(f: FakeT3, home: string): T3Api {
  return { ...f.api, getConfig: async () => ({ settings: { providerInstances: { claudeAgent: { driver: "claudeAgent", config: { homePath: home } } } }, providers: [] }) } as T3Api;
}

/**
 * A home (its folder made of `parts`, so it can carry non-ASCII, a trailing dot or space) with a Claude account, t3sm's
 * state folder inside it, and a fake T3 Code whose claudeAgent instance reads that account.
 */
async function world(dir: string, parts: string[] = ["home"]) {
  const home = join(dir, ...parts);
  const claude = join(home, ".claude");
  const projects = join(claude, "projects");
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(claude, "settings.json"), "{\"theme\":\"dark\"}\n");
  const state = join(home, "t3sm-state");
  mkdirSync(state, { recursive: true });
  await saveConfig(state, defaultConfig([{ id: "claudeAgent", home: claude, displayName: "Personal", accentColor: null }]), home);
  const f = fakeT3();
  f.opts.instances = [inst("claudeAgent", claude)];
  /** The project roots that exist (the planner asks with normalizeCwd: a root must reach it intact to be planned). */
  const roots = new Set<string>();
  const asked: string[] = [];
  const existsDir = async (p: string): Promise<boolean> => { asked.push(p); return roots.has(p); };
  const io: Io = { stdout: () => {}, stderr: () => {}, isTTY: false, prompt: async () => "", env: { T3SM_HOME: state, LANG: "en_US.UTF-8" } };
  const journal = (): Promise<JournalEntry[]> => new Journal(join(state, "journal.jsonl")).readAll();
  const deps = (over: Partial<ApplyDeps> = {}): ApplyDeps => ({
    stateDir: state, home, now: Date.now, connect: async () => f.api, signals: { on() {}, off() {} }, ...over,
  });
  return { dir, home, claude, projects, state, f, roots, asked, existsDir, io, journal, deps, files: () => snapshot(claude) };
}
type World = Awaited<ReturnType<typeof world>>;

interface Put {
  /** The folder under projects/ (default: Claude Code's encoding of `cwd`). */
  folder?: string;
  /** File name without .jsonl (default: the session id). */
  stem?: string;
  /** The sessionId the records carry; null: none (T3 Code then uses the file name). */
  sessionId: string | null;
  cwd: string;
  title?: string;
  ageDays: number;
  /** Question and answer pairs (default 2). */
  turns?: number;
}

/** A synthetic Claude transcript, dated `ageDays` ago, that the fake T3 Code imports into `cwd`'s project. */
function put(w: World, o: Put): string {
  const folder = join(w.projects, o.folder ?? encodeClaudeProjectDir(o.cwd));
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `${o.stem ?? o.sessionId}.jsonl`);
  const t = Date.now() - o.ageDays * DAY;
  const ts = (i: number): string => new Date(t - 3_600_000 + i * 1000).toISOString();
  const sid = o.sessionId === null ? {} : { sessionId: o.sessionId };
  const lines: object[] = [];
  for (let i = 0; i < (o.turns ?? 2); i++) {
    lines.push({ type: "user", cwd: o.cwd, ...sid, entrypoint: "cli", timestamp: ts(2 * i), message: { role: "user", content: `synthetic question ${i}` } });
    lines.push({ type: "assistant", cwd: o.cwd, ...sid, timestamp: ts(2 * i + 1), message: { role: "assistant", model: "m", content: [{ type: "text", text: `synthetic answer ${i}` }] } });
  }
  if (o.title !== undefined) lines.push({ type: "custom-title", customTitle: o.title, ...sid });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  utimesSync(path, t / 1000, t / 1000);
  w.f.files.push({ path, root: o.cwd });
  w.roots.add(normalizeCwd(o.cwd));
  return path;
}

/** A Codex compressed rollout (converted by t3sm), dated `ageDays` ago. */
function putRollout(w: World, n: number, cwd: string, ageDays: number): string {
  const day = join(w.home, ".codex", "sessions", "2026", "01", "02");
  mkdirSync(day, { recursive: true });
  const id = codexId(n);
  const ts = (s: number): string => new Date(Date.UTC(2026, 0, 2, 0, 0, s)).toISOString();
  const msg = (s: number, role: string, text: string) =>
    ({ timestamp: ts(s), type: "response_item", payload: { type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] } });
  const recs = [
    { timestamp: ts(0), type: "session_meta", payload: { id, timestamp: ts(0), cwd, originator: "demo" } },
    msg(1, "user", "synthetic codex question"),
    { timestamp: ts(2), type: "event_msg", payload: { type: "user_message", message: "synthetic codex question" } },
    msg(3, "assistant", "synthetic codex answer"),
  ];
  const path = join(day, `rollout-2026-01-02T00-00-0${n % 10}-${id}.jsonl.zst`);
  writeFileSync(path, zstdCompressSync(Buffer.from(recs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8")));
  const t = Date.now() - ageDays * DAY;
  utimesSync(path, t / 1000, t / 1000);
  w.roots.add(normalizeCwd(cwd));
  return path;
}

/** `t3sm plan` (the real planner, the given adapters): the plan as written to plan.json, and plan.md's text. */
async function plan(w: World, adapters: SourceAdapter[]): Promise<{ plan: Plan; md: string; json: Plan }> {
  const r = await writeFreshPlan(w.io, { home: w.home, now: Date.now, connect: async () => withHome(w.f, w.claude), adapters, existsDir: w.existsDir }, false);
  const json = JSON.parse(readFileSync(join(dirname(r.planPath), "plan.json"), "utf8")) as Plan;
  assert.deepEqual(json, JSON.parse(JSON.stringify(r.plan)), "plan.json holds the plan as built");
  return { plan: json, md: readFileSync(r.planPath, "utf8"), json };
}

const itemOf = (p: Plan, nativeId: string): PlanItem => {
  const i = p.items.find((x) => x.session.nativeId === nativeId);
  assert.ok(i, `${nativeId} is in the plan`);
  return i;
};
const rootOf = (i: PlanItem): string | null => (i.action.kind === "skip" ? null : i.action.projectRoot);

/** No file time is left moved, and no bump in the journal names `paths`. */
function assertNeverBumped(es: JournalEntry[], paths: string[]): void {
  assert.deepEqual(pendingMtimePaths(es), [], "no file time left moved");
  const bumped = new Set(es.flatMap((e) => (e.t === "mtime-bump" ? e.files.map((f) => pathKey(f.path)) : [])));
  for (const p of paths) assert.ok(!bumped.has(pathKey(p)), `${p} was never bumped or parked`);
}

// ---------- (a) paths over 260 characters ----------

/** 8 + 3 x 66 + 2 = 208 characters: its Claude folder (one path component) fits the 255 limit of NTFS, ext4 and APFS. */
const DEEP = `C:/work/${"a".repeat(66)}/${"b".repeat(66)}/${"c".repeat(66)}`;
/** 8 + 4 x 66 + 3 = 275 characters: a project folder over 260; Claude Code's encoding of it is one component over 255. */
const LONG = `${DEEP}/${"d".repeat(66)}`;

test("a transcript path over 260 characters and a project folder over 260: discovered, planned and imported with the full path; times restored", () => withScratch(async (dir) => {
  const w = await world(dir);
  const deep = put(w, { sessionId: uid(1), cwd: DEEP, ageDays: 40 });
  // The encoded LONG root is too long for one folder name: its transcript sits in a shortened folder (whatever name
  // Claude Code gives it, discovery reads the cwd from the records, never from the folder name).
  const long = put(w, { sessionId: uid(2), cwd: LONG, ageDays: 35, folder: `${encodeClaudeProjectDir(LONG).slice(0, 200)}-5f3a9c` });
  const demo = put(w, { sessionId: uid(3), cwd: "C:/work/demo", ageDays: 30 });
  assert.ok(deep.length > 260 && long.length > 260, `the fixtures are what they claim (${deep.length}, ${long.length})`);
  assert.ok(LONG.length > 260 && encodeClaudeProjectDir(DEEP).length <= 255);

  const claude = createClaudeAdapter();
  const { plan: p, md } = await plan(w, [claude]);
  assert.deepEqual(claude.lastErrors, [], "nothing unreadable");
  assert.equal(itemOf(p, uid(1)).session.file.path, deep);
  assert.equal(rootOf(itemOf(p, uid(1))), DEEP);
  assert.equal(rootOf(itemOf(p, uid(2))), LONG);
  assert.equal(rootOf(itemOf(p, uid(3))), "C:/work/demo");
  assert.ok(md.includes("`" + LONG + "`"), "plan.md names the long root whole");
  for (const t of p.projectsToCreate) assert.ok([...new Intl.Segmenter().segment(t.title)].length <= 60, `a bounded title: ${t.title}`);

  const before = w.files();
  const r = await applyPlan(p, w.deps());
  assert.equal(r.status, "ok", JSON.stringify(r.failures));
  assert.equal(r.imported, 3);
  for (const n of [1, 2, 3]) assert.ok(w.f.threads.has(`import:claudeAgent:${uid(n)}`));
  // T3 Code gets the root in the OS's own spelling (backslashes on Windows); every character is kept.
  assert.deepEqual(w.f.projects.map((x) => normalizeCwd(x.workspaceRoot)).sort(), ["C:/work/demo", DEEP, LONG].sort());
  const es = await w.journal();
  assert.ok(es.some((e) => e.t === "mtime-bump" && e.files.some((f) => f.path === long)), "the journal names the long path whole");
  assert.deepEqual(pendingMtimePaths(es), []);
  assertSameFiles(before, w.files());
}));

test("a converted session whose project folder is over 260: its transcript cannot be written (one folder name over 255); that session fails write-failed, the rest imports, nothing is left behind", () => withScratch(async (dir) => {
  const w = await world(dir);
  putRollout(w, 1, LONG, 40);
  putRollout(w, 2, "C:/work/demo", 40);
  put(w, { sessionId: uid(3), cwd: "C:/work/demo", ageDays: 30 });
  const codex = createCodexAdapter();
  const { plan: p } = await plan(w, [createClaudeAdapter(), codex]);
  assert.deepEqual(codex.lastErrors, []);
  const longItem = itemOf(p, codexId(1));
  assert.equal(longItem.action.kind, "convert-import");
  assert.equal(rootOf(longItem), LONG);
  for (const i of p.items) if (i.action.kind === "convert-import") w.f.files.push({ path: i.action.targetFile, root: i.action.projectRoot, threadId: i.action.expectedThreadId });

  const before = w.files();
  const r = await applyPlan(p, w.deps({ adapters: [codex], accountHomes: () => ({ claudeAgent: w.claude }) }));
  // The decision today: the target is `<home>/projects/<Claude Code's encoding of the root>/<uuid>.jsonl` exactly
  // (materialize's safety rule), and that folder name cannot exist. The failure is that session's alone.
  assert.equal(r.status, "partial");
  assert.equal(r.failed, 1);
  assert.equal(r.failures[0]!.nativeId, codexId(1));
  assert.match(r.failures[0]!.reason, /^write-failed: /);
  assert.equal(r.imported, 2, "the other conversion and the transcript import");
  const target = (longItem.action as { targetFile: string }).targetFile;
  assert.ok(!existsSync(target));
  const es = await w.journal();
  assert.ok(es.some((e) => e.t === "import-failed" && e.nativeId === codexId(1)));
  assert.ok(!es.some((e) => e.t === "file-written" && e.path === target), "never journaled as written");
  assert.deepEqual(pendingMtimePaths(es), []);
  const written = (p.items.find((i) => i.session.nativeId === codexId(2))!.action as { targetFile: string }).targetFile;
  assertSameFiles(before, w.files(), [written.slice(w.claude.length + 1).replace(/\\/g, "/")]);
  assert.deepEqual(readdirSync(dirname(written)).filter((n) => WRITE_TEMP_RE.test(n)), [], "no temp left");
}));

// ---------- (b) non-ASCII, emoji, a trailing dot and a trailing space ----------

const FAMILY = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"; // a ZWJ emoji sequence: one grapheme, 8 UTF-16 code units
const R1 = `C:/work/ção/日本語 ${FAMILY}`;
const R2 = "C:/work/trail.";
const R3 = "C:/work/trail ";
const TITLE = `Revisão 日本語 ${FAMILY}`;
const ODD_ID = `sessão-日本語-${FAMILY}`;

test("Claude Code's folder encoding and sameCwd on non-ASCII, emoji, a trailing dot and a trailing space", () => {
  // One "-" per UTF-16 code unit outside [A-Za-z0-9], as Claude Code (JavaScript) encodes: ç ã -> 2, 日本語 -> 3,
  // the family emoji -> 8. A trailing dot and a trailing space give the same folder.
  assert.equal(encodeClaudeProjectDir(R1), `C--work---o${"-".repeat(13)}`);
  assert.equal(encodeClaudeProjectDir(R2), "C--work-trail-");
  assert.equal(encodeClaudeProjectDir(R3), "C--work-trail-");
  for (const platform of ["win32", "darwin", "linux"] as const) {
    assert.ok(sameCwd(R1, R1, platform));
    assert.equal(normalizeCwd(R1, platform), R1, `${platform}: kept as written`);
    assert.equal(normalizeCwd(R2, platform), R2);
    assert.equal(normalizeCwd(R3, platform), R3, `${platform}: a trailing space is part of the name`);
    assert.ok(!sameCwd(R2, R3, platform), `${platform}: two folders, two projects`);
    assert.ok(!sameCwd(R2, "C:/work/trail", platform));
  }
  assert.ok(sameCwd(R1, R1.replace(/\//g, "\\"), "win32"));
  assert.ok(sameCwd(R1, R1.toUpperCase(), "win32"), "Windows folds case beyond ASCII (Ç, Ã)");
  assert.ok(!sameCwd(R1, R1.toUpperCase(), "linux"));
  assert.equal(pathKey(R1.toUpperCase(), "win32"), pathKey(R1, "win32"));
});

test("non-ASCII and emoji in the home, folder names, titles and session ids, a trailing dot and a space: discovery, plan.json, plan.md and apply keep them intact", () => withScratch(async (dir) => {
  // The home itself: non-ASCII, emoji, a folder ending in a dot and one ending in a space (Node creates them as named).
  const w = await world(dir, [`José ção 日本語 ${FAMILY}.`, "perfil "]);
  const titled = put(w, { sessionId: uid(1), cwd: R1, ageDays: 40, title: TITLE });
  put(w, { sessionId: uid(7), cwd: R1, ageDays: 39 });
  const dot = put(w, { sessionId: uid(2), cwd: R2, ageDays: 38 });
  const space = put(w, { sessionId: uid(3), cwd: R3, ageDays: 37 });
  assert.equal(dirname(dot), dirname(space), "one Claude folder holds both projects' transcripts");
  const odd = put(w, { stem: ODD_ID, sessionId: null, cwd: R1, ageDays: 36 });
  const mismatch = put(w, { stem: uid(5), sessionId: ODD_ID + "-2", cwd: R1, ageDays: 36 });
  w.f.opts.never = new Set([`import:claudeAgent:${uid(1)}`]); // T3 Code never imports it: a failure, named by its title

  const claude = createClaudeAdapter();
  const { plan: p, md } = await plan(w, [claude]);
  assert.deepEqual(claude.lastErrors, []);
  assert.equal(itemOf(p, uid(1)).session.file.path, titled, "the path through the non-ASCII home, intact");
  assert.deepEqual([uid(1), uid(7), uid(2), uid(3)].map((id) => rootOf(itemOf(p, id))), [R1, R1, R2, R3], "each root byte for byte");
  for (const id of [ODD_ID, `${ODD_ID}-2`]) {
    const i = itemOf(p, id);
    assert.deepEqual(i.action, { kind: "skip", reason: "non-uuid-id" }, "T3 Code imports only UUID session ids");
    assert.ok(md.includes("`" + id + "`"), `plan.md lists ${id} as it is`);
  }
  assert.equal(itemOf(p, ODD_ID).session.file.path, odd);
  assert.ok(md.includes("`" + mismatch + "`"), "plan.md names the mismatched file's non-ASCII path whole");
  const titles = new Map(p.projectsToCreate.map((x) => [x.root, x.title]));
  assert.deepEqual(new Map([[R1, titles.get(R1)], [R2, titles.get(R2)], [R3, titles.get(R3)]]), new Map([[R1, `日本語 ${FAMILY}`], [R2, "trail."], [R3, "trail"]]),
    "titles are the folder name, NFC, trimmed (the trailing space goes), the emoji sequence whole");
  for (const r of [R1, R2, R3]) assert.ok(md.includes("`" + r + "`"), `plan.md names ${JSON.stringify(r)} whole`);
  assert.ok(md.includes(`| 日本語 ${FAMILY} |`), "plan.md shows the title as it is");

  const before = w.files();
  const r = await applyPlan(p, w.deps({ failureTitles: 5 }));
  assert.equal(r.status, "partial");
  assert.equal(r.imported, 3);
  assert.equal(r.failed, 1);
  assert.deepEqual({ ...r.failures[0] }, { harness: "claude", nativeId: uid(1), reason: "not-imported", projectRoot: R1, title: TITLE }, "the failure names its project and title intact");
  for (const id of [uid(7), uid(2), uid(3)]) assert.ok(w.f.threads.has(`import:claudeAgent:${id}`));
  // T3 Code gets each root in the OS's own spelling (backslashes on Windows); every other character is kept.
  const projectOf = (id: string): string => normalizeCwd(w.f.projects.find((x) => x.id === w.f.threads.get(`import:claudeAgent:${id}`)!.projectId)!.workspaceRoot);
  assert.deepEqual([projectOf(uid(7)), projectOf(uid(2)), projectOf(uid(3))], [R1, R2, R3], "each thread in its own project, sharing a Claude folder or not");
  assert.deepEqual(new Set(w.f.projects.map((x) => `${normalizeCwd(x.workspaceRoot)}|${x.title}`)), new Set([`${R1}|日本語 ${FAMILY}`, `${R2}|trail.`, `${R3}|trail`]));
  const es = await w.journal();
  assert.ok(es.some((e) => e.t === "mtime-bump" && e.files.some((f) => f.path === dot)), "the journal names the trailing-dot home's paths whole");
  assert.deepEqual(pendingMtimePaths(es), []);
  assertSameFiles(before, w.files());
}));

// ---------- (c) a transcript that cannot be read now, or is slow ----------

const idRe = (id: string): RegExp => new RegExp(`${id}\\.jsonl(\\.zst)?$`);
/** Bytes of a transcript's first `n` lines (newlines included). */
const linesBytes = (path: string, n: number): number => readFileSync(path, "utf8").split("\n").slice(0, n).reduce((s, l) => s + Buffer.byteLength(l, "utf8") + 1, 0);
const envOf = (w: World) => ({
  home: w.home, platform: process.platform, now: Date.now, stateDir: w.state,
  config: defaultConfig([{ id: "claudeAgent", home: w.claude, displayName: "Personal", accentColor: null }]),
});

test("discovery: a transcript whose read fails at once (EBUSY, EPERM) or half way (EIO) is reported in lastErrors, never half-read; the others are planned and imported; once readable it is read whole", () => withScratch(async (dir) => {
  const w = await world(dir);
  const ROOT = "C:/work/demo";
  const busy = put(w, { sessionId: uid(11), cwd: ROOT, ageDays: 40, turns: 3 });
  const torn = put(w, { sessionId: uid(12), cwd: ROOT, ageDays: 39, turns: 3 });
  const denied = put(w, { sessionId: uid(13), cwd: ROOT, ageDays: 38, turns: 3 });
  put(w, { sessionId: uid(14), cwd: ROOT, ageDays: 37, turns: 3 });
  const hits = [{ n: 0 }, { n: 0 }, { n: 0 }];
  const faults: ReadFault[] = [
    { path: idRe(uid(11)), code: "EBUSY", hits: hits[0] },
    { path: idRe(uid(12)), code: "EIO", afterBytes: linesBytes(torn, 2), hits: hits[1] }, // one question and answer read
    { path: idRe(uid(13)), code: "EPERM", hits: hits[2] },
  ];
  const claude = createClaudeAdapter();
  const { plan: p, md } = await withReadFaults(dir, faults, () => plan(w, [claude]));
  assert.deepEqual(hits.map((h) => h.n), [1, 1, 1], "every fault fired");
  const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  assert.deepEqual([...claude.lastErrors].sort(byPath), [{ path: busy, error: "EBUSY" }, { path: torn, error: "EIO" }, { path: denied, error: "EPERM" }].sort(byPath));
  assert.deepEqual(p.items.map((i) => i.session.nativeId), [uid(14)], "only the readable session is planned; nothing of the others");
  assert.ok(!md.includes(uid(12)));
  const r = await applyPlan(p, w.deps());
  assert.equal(r.status, "ok");
  assert.equal(r.imported, 1);

  // Readable again (the placeholder is downloaded): nothing half-read was cached; each transcript is read whole.
  const scanned: string[] = [];
  const again = createClaudeAdapter({ onScan: (path) => scanned.push(path) });
  const all = [];
  for await (const s of again.discover(envOf(w))) all.push(s);
  // (The fourth may be read again too: the apply moved its time and put it back, and the cache compares times exactly.)
  for (const p of [busy, torn, denied]) assert.ok(scanned.includes(p), `${p} is read now: no cached result for it`);
  assert.equal(all.length, 4);
  for (const s of all) assert.equal(s.messageCount, 6, `${s.nativeId}: every message`);
  assert.deepEqual(again.lastErrors, []);
}));

test("discovery has no read budget: a slow read is waited for and read whole (none is added: a slow read ends, it does not hang)", () => withScratch(async (dir) => {
  const w = await world(dir);
  const slow = put(w, { sessionId: uid(15), cwd: "C:/work/demo", ageDays: 40, turns: 3 });
  put(w, { sessionId: uid(16), cwd: "C:/work/demo", ageDays: 39 });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let reached!: () => void;
  const atGate = new Promise<void>((r) => { reached = r; });
  const hits = { n: 0 };
  const claude: ClaudeAdapter = createClaudeAdapter();
  let done = false;
  const run = withReadFaults(dir, [{ path: idRe(uid(15)), afterBytes: linesBytes(slow, 1), wait: () => { reached(); return gate; }, hits }], async () => {
    const out = [];
    for await (const s of claude.discover(envOf(w))) out.push(s);
    return out;
  }).finally(() => { done = true; });
  await atGate;
  for (let i = 0; i < 50; i++) await new Promise<void>((r) => setImmediate(r)); // event-loop turns, not a timer
  assert.equal(done, false, "discovery is still waiting for the slow read: there is no budget that cuts it short");
  release();
  const all = await run;
  assert.equal(hits.n, 1);
  assert.equal(all.length, 2);
  assert.equal(all.find((s) => s.nativeId === uid(15))!.messageCount, 6, "read whole once it came");
  assert.deepEqual(claude.lastErrors, []);
}));

for (const code of ["EBUSY", "EPERM"] as const) {
  test(`convert: a Codex rollout that cannot be read at apply time (${code}) waits for the next run (deferred), never fails; nothing is written; the next sync retries it`, () => withScratch(async (dir) => {
    const w = await world(dir);
    const src = putRollout(w, 1, "C:/work/demo", 40);
    putRollout(w, 2, "C:/work/demo", 40);
    const codex = createCodexAdapter();
    const { plan: p } = await plan(w, [codex]);
    for (const i of p.items) if (i.action.kind === "convert-import") w.f.files.push({ path: i.action.targetFile, root: i.action.projectRoot, threadId: i.action.expectedThreadId });
    const target = (itemOf(p, codexId(1)).action as { targetFile: string }).targetFile;
    const hits = { n: 0 };
    const r = await withReadFaults(dir, [{ path: idRe(codexId(1)), code, hits }],
      () => applyPlan(p, w.deps({ adapters: [codex], accountHomes: () => ({ claudeAgent: w.claude }) })));
    assert.ok(hits.n > 0, "the read was tried");
    assert.equal(r.status, "ok", JSON.stringify(r.failures));
    assert.equal(r.failed, 0);
    assert.equal(r.deferred, 1);
    assert.equal(r.imported, 1, "the other conversion imports");
    assert.ok(!existsSync(target), "nothing written for it");
    const es = await w.journal();
    assert.ok(!es.some((e) => e.t === "import-failed"), "not journaled as failed");
    assert.ok(!es.some((e) => e.t === "file-written" && e.path === target));
    assert.equal(filterForSync(p, { liveMirrorPaths: new Set(), projects: [], failedBefore: failedImports(es) }).heldFailed, 0,
      "the next sync tries it again (a failure is held until the session changes)");
    assert.ok(existsSync(src));
  }));
}

test("convert: a Codex rollout whose read fails half way (EIO) fails read-failed: nothing half-converted is written; the rest imports", () => withScratch(async (dir) => {
  const w = await world(dir);
  const src = putRollout(w, 1, "C:/work/demo", 40);
  putRollout(w, 2, "C:/work/demo", 40);
  const codex = createCodexAdapter();
  const { plan: p } = await plan(w, [codex]);
  for (const i of p.items) if (i.action.kind === "convert-import") w.f.files.push({ path: i.action.targetFile, root: i.action.projectRoot, threadId: i.action.expectedThreadId });
  const target = (itemOf(p, codexId(1)).action as { targetFile: string }).targetFile;
  const hits = { n: 0 };
  const r = await withReadFaults(dir, [{ path: idRe(codexId(1)), code: "EIO", afterBytes: Math.floor(statSync(src).size / 2), hits }],
    () => applyPlan(p, w.deps({ adapters: [codex], accountHomes: () => ({ claudeAgent: w.claude }) })));
  assert.ok(hits.n > 0);
  // The decision today: an I/O error is not known to pass, so it is a failure (journaled, shown), not a deferral.
  assert.equal(r.status, "partial");
  assert.equal(r.failed, 1);
  assert.match(r.failures[0]!.reason, /^read-failed: EIO/);
  assert.equal(r.imported, 1);
  assert.ok(!existsSync(target), "nothing half-converted under its name");
  assert.deepEqual(readdirSync(dirname(target)).filter((n) => WRITE_TEMP_RE.test(n)), [], "no temp left");
}));

// ---------- (d) a transcript that grows or is deleted after the plan, or during the wave ----------

test("after the plan: a transcript that grew (fresh time) holds its project, one that grew with its old time is deferred, a deleted one is deferred; nothing is written for them; status ok", () => withScratch(async (dir) => {
  const w = await world(dir);
  const grows = put(w, { sessionId: uid(21), cwd: "C:/work/grows", ageDays: 40 });
  const sibling = put(w, { sessionId: uid(22), cwd: "C:/work/grows", ageDays: 39 });
  const regrown = put(w, { sessionId: uid(23), cwd: "C:/work/regrown", ageDays: 38 });
  const gone = put(w, { sessionId: uid(24), cwd: "C:/work/gone", ageDays: 37 });
  put(w, { sessionId: uid(25), cwd: "C:/work/demo", ageDays: 36 });
  const { plan: p } = await plan(w, [createClaudeAdapter()]);
  assert.equal(p.items.filter((i) => i.action.kind === "import").length, 5);

  const line = (cwd: string, id: string): string => JSON.stringify({ type: "user", cwd, sessionId: id, timestamp: new Date().toISOString(), message: { role: "user", content: "synthetic follow-up" } }) + "\n";
  appendFileSync(grows, line("C:/work/grows", uid(21))); // being written now
  const old = statSync(regrown).mtimeMs;
  appendFileSync(regrown, line("C:/work/regrown", uid(23)));
  utimesSync(regrown, old / 1000, old / 1000); // grew, but carries the time the plan saw (a sync tool, a restore)
  unlinkSync(gone);
  const before = w.files();
  const r = await applyPlan(p, w.deps());
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.equal(r.imported, 1);
  assert.ok(w.f.threads.has(`import:claudeAgent:${uid(25)}`));
  assert.equal(w.f.threads.size, 1);
  assert.equal(r.deferred, 4, "the two of the project in use, the changed one and the deleted one");
  assert.equal(r.deferredInUse, 2);
  assert.deepEqual(r.heldRoots.map((x) => normalizeCwd(x)), ["C:/work/grows"]);
  assert.equal(r.held[0]?.file, grows, "the file that holds the project is named");
  assertNeverBumped(await w.journal(), [grows, sibling, regrown, gone]);
  assertSameFiles(before, w.files());
  assert.ok(!existsSync(gone), "nothing recreated");
}));

test("during the wave (after the bump, before T3 Code scans): a transcript that grows keeps the writer's bytes and time (never moved back), one deleted is deferred missing; status ok", () => withScratch(async (dir) => {
  const w = await world(dir);
  const ROOT = "C:/work/wave";
  const grows = put(w, { sessionId: uid(31), cwd: ROOT, ageDays: 40 });
  const gone = put(w, { sessionId: uid(32), cwd: ROOT, ageDays: 39 });
  put(w, { sessionId: uid(33), cwd: ROOT, ageDays: 38 });
  const { plan: p } = await plan(w, [createClaudeAdapter()]);
  let written: { mtimeMs: number; text: string } | null = null;
  w.f.opts.onScan = () => {
    if (written !== null) return;
    appendFileSync(grows, JSON.stringify({ type: "user", cwd: ROOT, sessionId: uid(31), timestamp: new Date().toISOString(), message: { role: "user", content: "synthetic follow-up" } }) + "\n");
    written = { mtimeMs: statSync(grows).mtimeMs, text: readFileSync(grows, "utf8") };
    unlinkSync(gone);
  };
  const r = await applyPlan(p, w.deps());
  const was = written as { mtimeMs: number; text: string } | null;
  assert.ok(was !== null, "the change happened during the wave");
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.equal(r.failed, 0);
  assert.equal(r.deferred, 1, "the deleted one");
  assert.ok(w.f.threads.has(`import:claudeAgent:${uid(31)}`), "T3 Code took the grown transcript as it is now");
  assert.ok(w.f.threads.has(`import:claudeAgent:${uid(33)}`));
  assert.equal(readFileSync(grows, "utf8"), was.text, "the writer's bytes");
  assert.ok(Math.abs(statSync(grows).mtimeMs - was.mtimeMs) <= 2, "the writer's time: never moved back once the file changed (invariant 5)");
  assert.ok(!existsSync(gone));
  assert.deepEqual(pendingMtimePaths(await w.journal()), [], "nothing left pending");
}));

test("convert, after the plan: a Codex rollout deleted fails read-failed (ENOENT), one rewritten just now waits (active); nothing is written for either; the rest imports; status partial", () => withScratch(async (dir) => {
  const w = await world(dir);
  const gone = putRollout(w, 1, "C:/work/demo", 40);
  const fresh = putRollout(w, 2, "C:/work/demo", 40);
  putRollout(w, 3, "C:/work/demo", 40);
  const codex = createCodexAdapter();
  const { plan: p } = await plan(w, [codex]);
  for (const i of p.items) if (i.action.kind === "convert-import") w.f.files.push({ path: i.action.targetFile, root: i.action.projectRoot, threadId: i.action.expectedThreadId });
  unlinkSync(gone);
  writeFileSync(fresh, readFileSync(fresh)); // rewritten now (Codex compressed it again): written within 10 minutes
  const before = w.files();
  const r = await applyPlan(p, w.deps({ adapters: [codex], accountHomes: () => ({ claudeAgent: w.claude }) }));
  // The decision today: a converted session whose source is gone fails (`read-failed`), where a native transcript
  // that is gone is deferred `missing`. Either way nothing is written and the run goes on.
  assert.equal(r.status, "partial");
  assert.equal(r.failed, 1);
  assert.equal(r.failures[0]!.nativeId, codexId(1));
  assert.match(r.failures[0]!.reason, /^read-failed: ENOENT/);
  assert.equal(r.deferred, 1, "the one in use waits");
  assert.equal(r.imported, 1);
  const targetOf = (n: number): string => (itemOf(p, codexId(n)).action as { targetFile: string }).targetFile;
  assert.ok(!existsSync(targetOf(1)) && !existsSync(targetOf(2)), "nothing written for either");
  assert.deepEqual(pendingMtimePaths(await w.journal()), []);
  assertSameFiles(before, w.files(), [targetOf(3).slice(w.claude.length + 1).replace(/\\/g, "/")]);
}));
