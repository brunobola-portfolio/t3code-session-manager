import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRANSCRIPT_MAX_BYTES, antigravityRoots, createAntigravityAdapter, type AntigravityAdapter } from "../../src/sources/antigravity.ts";
import { ACTIVE_WINDOW_MS, HarnessSchemaError, SessionActiveError, SourceBusyError, type Env } from "../../src/sources/types.ts";
import { defaultConfig } from "../../src/core/config.ts";
import type { DiscoveredSession } from "../../src/core/types.ts";
import { discoverAll } from "../../src/cli/commands/scan.ts";
import { writeFileSync } from "node:fs";
import {
  SECRET_MARKER, T0, buildAntigravityRoot, modelStep, resultStep, transcriptDir, userStep, type FixtureConv,
} from "../fixtures/antigravity/build.ts";

const NOW = T0 + 30 * 86_400_000;
const temps: string[] = [];
after(() => { for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

interface Ctx { home: string; root: string; env: Env; adapter: AntigravityAdapter }

function setup(convs: FixtureConv[], o: { index?: "ok" | "missing" | "drift"; now?: number; readOnly?: boolean; vars?: NodeJS.ProcessEnv } = {}): Ctx {
  const home = mkdtempSync(join(tmpdir(), "t3sm-ag-test-"));
  temps.push(home);
  const root = join(home, ".gemini", "antigravity");
  buildAntigravityRoot(root, convs, { index: o.index });
  const now = o.now ?? NOW;
  const env: Env = {
    home, platform: process.platform, now: () => now, config: defaultConfig([]), stateDir: join(home, "state"),
    env: o.vars ?? {}, readOnly: o.readOnly,
  };
  return { home, root, env, adapter: createAntigravityAdapter({ now: () => now, tmpDir: join(home, "read-tmp") }) };
}

async function collect(c: Ctx): Promise<DiscoveredSession[]> {
  const out: DiscoveredSession[] = [];
  for await (const s of c.adapter.discover(c.env)) out.push(s);
  return out.sort((a, b) => a.nativeId.localeCompare(b.nativeId));
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

/** Every file under `dir` with its bytes and times: proves the source is never written, locked or touched. */
function fingerprint(dir: string): string {
  return filesUnder(dir).sort().map((f) => {
    const st = statSync(f);
    return `${f}|${st.size}|${st.mtimeMs}|${createHash("sha256").update(readFileSync(f)).digest("hex")}`;
  }).join("\n");
}

const basic = (id: string, extra: Partial<FixtureConv> = {}): FixtureConv => ({
  id, cwd: "C:/work/demo", title: `Title ${id}`,
  full: [
    userStep(0, "Lista os ficheiros, por favor"),
    modelStep(1, "Vou ver a pasta.", [{ name: "list_dir", args: { DirectoryPath: "C:/work/demo" } }]),
    resultStep(2, "Created At: 2026-06-09T21:00:02Z\na.txt\nb.txt", "LIST_DIRECTORY"),
    modelStep(3, "Há dois ficheiros: a.txt e b.txt."),
  ],
  ...extra,
});

test("roots: ~/.gemini/{antigravity,antigravity-cli,antigravity-ide}; GEMINI_HOME replaces ~/.gemini; ANTIGRAVITY_DATA_DIR adds roots once", () => {
  const home = join(tmpdir(), "h");
  const env = (vars: NodeJS.ProcessEnv): Env => ({ home, platform: process.platform, now: () => NOW, config: defaultConfig([]), stateDir: join(home, "s"), env: vars });
  assert.deepEqual(antigravityRoots(env({})), ["antigravity", "antigravity-cli", "antigravity-ide"].map((n) => join(home, ".gemini", n)));
  const g = join(tmpdir(), "g");
  assert.deepEqual(antigravityRoots(env({ GEMINI_HOME: g })).slice(0, 1), [join(g, "antigravity")]);
  const a = join(tmpdir(), "extra-a");
  const roots = antigravityRoots(env({ ANTIGRAVITY_DATA_DIR: ` ${a}, ${join(home, ".gemini", "antigravity")},,${join(home, ".gemini", "antigravity-backup")},${join(home, ".t3", "userdata", "providers", "antigravity")}` }));
  assert.deepEqual(roots, [...["antigravity", "antigravity-cli", "antigravity-ide"].map((n) => join(home, ".gemini", n)), a]);
});

test("discover: one session per conversation, folder and title from the index; flags; empty and transcript-less folders ignored", async () => {
  const c = setup([
    basic("conv-a"),
    basic("conv-child", { parent: "conv-a" }),
    basic("conv-nocwd", { cwd: null }),
    { id: "conv-hidden", cwd: "C:/work/demo", full: [modelStep(0, "Only the model spoke.")] },
    { id: "conv-empty", cwd: "C:/work/demo", full: [] },
  ]);
  mkdirSync(join(c.root, "brain", "conv-nolog"), { recursive: true });
  const s = await collect(c);
  assert.deepEqual(s.map((x) => [x.nativeId, x.cwd, x.flags]), [
    ["conv-a", "C:/work/demo", []],
    ["conv-child", "C:/work/demo", ["subagent"]],
    ["conv-hidden", "C:/work/demo", ["only-hidden"]],
    ["conv-nocwd", null, ["no-cwd"]],
  ]);
  const a = s[0]!;
  assert.equal(a.harness, "antigravity");
  assert.equal(a.accountId, null);
  assert.equal(a.cwdOffsetBytes, 0);
  assert.equal(a.messageCount, 4);
  assert.equal(a.startedAt, new Date(T0).toISOString());
  assert.equal(a.updatedAt, new Date(T0 + 3_600_000).toISOString()); // the files' time is newer than the last step
  assert.equal(a.file.path, join(transcriptDir(c.root, "conv-a"), "transcript_full.jsonl"));
  assert.deepEqual(c.adapter.lastErrors, []);
});

test("discover: .pb-only and .db-only conversations are counted as notes (not errors), never yielded", async () => {
  const c = setup([basic("conv-a"), { id: "old-1", only: "pb" }, { id: "old-2", only: "pb" }, { id: "proto-1", only: "db" }]);
  const s = await collect(c);
  assert.deepEqual(s.map((x) => x.nativeId), ["conv-a"]);
  assert.deepEqual(c.adapter.lastNotes, [{ key: "encrypted", n: 2 }, { key: "noTranscript", n: 1 }]);
  assert.deepEqual(c.adapter.lastErrors, []);
});

test("discover: the same id under two roots is one session, the most recent; the other is counted once", async () => {
  const c = setup([basic("conv-a")]);
  const cli = join(c.home, ".gemini", "antigravity-cli");
  buildAntigravityRoot(cli, [basic("conv-a", { mtimeMs: T0 + 7_200_000, title: "Newer copy" })]);
  const s = await collect(c);
  assert.equal(s.length, 1);
  assert.equal(s[0]!.file.path, join(transcriptDir(cli, "conv-a"), "transcript_full.jsonl"));
  assert.deepEqual(c.adapter.lastNotes, [{ key: "duplicate", n: 1 }]);
  assert.deepEqual(c.adapter.lastErrors, []);
  assert.equal((await c.adapter.read(s[0]!)).title, "Newer copy");
});

test("discover: without an index the sessions have no folder and the first prompt as title; the reason is reported", async () => {
  const c = setup([basic("conv-a")], { index: "missing" });
  const s = await collect(c);
  assert.deepEqual(s.map((x) => [x.cwd, x.flags]), [[null, ["no-cwd"]]]);
  assert.match(c.adapter.lastErrors.map((e) => e.error).join("\n"), /conversation_summaries\.db/);
  assert.equal((await c.adapter.read(s[0]!)).title, "Lista os ficheiros, por favor");
  assert.deepEqual(await c.adapter.availability(c.env), { unreadable: c.adapter.lastErrors[0]!.error });
});

test("index drift -> HarnessSchemaError in lastErrors, availability drift; a missing root is absent", async () => {
  const c = setup([basic("conv-a")], { index: "drift" });
  await collect(c);
  assert.ok(c.adapter.lastErrors.some((e) => e.error.startsWith("HarnessSchemaError: ") && /workspace_uris/.test(e.error)));
  const av = await c.adapter.availability(c.env);
  assert.ok(typeof av === "object" && "drift" in av && /workspace_uris/.test(av.drift));
  assert.equal(await c.adapter.availability({ ...c.env, home: join(c.home, "nobody") }), "absent");
  const ok = setup([basic("conv-b")]);
  assert.equal(await ok.adapter.availability(ok.env), "ok");
});

test("discover: a transcript over TRANSCRIPT_MAX_BYTES is too-large and never read", async () => {
  const c = setup([basic("conv-big")]);
  const p = join(transcriptDir(c.root, "conv-big"), "transcript_full.jsonl");
  truncateSync(p, TRANSCRIPT_MAX_BYTES + 1); // sparse: no real gigabyte written
  const s = await collect(c);
  assert.deepEqual(s.map((x) => [x.nativeId, x.flags, x.messageCount]), [["conv-big", ["too-large"], 0]]);
});

test("discover: updated within ACTIVE_WINDOW_MS -> active; read() then throws SessionActiveError", async () => {
  const c = setup([basic("conv-a", { mtimeMs: NOW - 60_000 })]);
  const [s] = await collect(c);
  assert.deepEqual(s!.flags, ["active"]);
  await assert.rejects(c.adapter.read(s!), SessionActiveError);
  const later = setup([basic("conv-a", { mtimeMs: NOW - ACTIVE_WINDOW_MS - 1000 })]);
  assert.deepEqual((await collect(later))[0]!.flags, []);
});

test("read: the thread text, tool lines and accents exactly; activity matches discovery; a cut compact source is reported", async () => {
  const c = setup([
    basic("conv-a"),
    { id: "conv-cut", cwd: "C:/work/demo", compact: [userStep(0, "Explica"), modelStep(1, "Começo <truncated 900 bytes> fim")] },
  ]);
  const s = await collect(c);
  const t = await c.adapter.read(s[0]!);
  assert.deepEqual(t.messages.map((m) => `${m.role}: ${m.text}`), [
    "user: Lista os ficheiros, por favor",
    "assistant: Vou ver a pasta.",
    "assistant: [tool list_dir] C:/work/demo → a.txt\nb.txt",
    "assistant: Há dois ficheiros: a.txt e b.txt.",
  ]);
  assert.deepEqual(
    { harness: t.harness, nativeId: t.nativeId, cwd: t.cwd, title: t.title, startedAt: t.startedAt, activity: t.activity },
    { harness: "antigravity", nativeId: "conv-a", cwd: "C:/work/demo", title: "Title conv-a", startedAt: s[0]!.startedAt!, activity: { updatedAt: s[0]!.updatedAt, messageCount: s[0]!.messageCount } },
  );
  assert.ok(!JSON.stringify(t).includes("hidden reasoning"));
  assert.equal(s[1]!.file.path, join(transcriptDir(c.root, "conv-cut"), "transcript.jsonl"));
  assert.deepEqual(c.adapter.lastNotes, [{ key: "cut", n: 1 }]);
});

test("read: a transcript that changes during the read -> SourceBusyError; no step at all -> HarnessSchemaError", async () => {
  const c = setup([basic("conv-a"), basic("conv-bad")]);
  const s = await collect(c);
  const p = join(transcriptDir(c.root, "conv-a"), "transcript_full.jsonl");
  const busy = createAntigravityAdapter({ now: () => NOW, tmpDir: join(c.home, "read-tmp"), afterRead: () => appendFileSync(p, "{\"step_index\":9}\n") });
  await assert.rejects(busy.read(s[0]!), SourceBusyError);
  const bad = join(transcriptDir(c.root, "conv-bad"), "transcript_full.jsonl");
  truncateSync(bad, 0);
  appendFileSync(bad, "not json\n");
  const old = new Date(T0);
  utimesSync(bad, old, old);
  await assert.rejects(c.adapter.read(s[1]!), (e: unknown) => e instanceof HarnessSchemaError && e.harness === "antigravity");
});

test("safety: the roots are byte- and time-identical after discover and read; no -shm, -wal or lock file appears", async () => {
  const c = setup([basic("conv-a"), basic("conv-b", { compact: basic("x").full })]);
  const before = fingerprint(join(c.home, ".gemini"));
  const s = await collect(c);
  for (const x of s) await c.adapter.read(x);
  assert.equal(fingerprint(join(c.home, ".gemini")), before);
});

test("safety: no secret marker reaches t3sm's state; read-only discovery leaves the state folder empty", async () => {
  const c = setup([basic("conv-a")]);
  const s = await collect(c);
  await c.adapter.read(s[0]!);
  for (const f of [...filesUnder(c.env.stateDir), ...filesUnder(join(c.home, "read-tmp"))]) {
    assert.ok(!readFileSync(f).toString("latin1").includes(SECRET_MARKER), `marker leaked into ${f}`);
  }
  const ro = setup([basic("conv-a")], { readOnly: true });
  assert.equal((await collect(ro)).length, 1);
  assert.deepEqual(filesUnder(ro.env.stateDir), []);
  assert.ok(!existsSync(ro.env.stateDir));
});

test("watchRoots: the brain folder of each existing root", async () => {
  const c = setup([basic("conv-a")]);
  assert.deepEqual(await c.adapter.watchRoots!(c.env), [join(c.root, "brain")]);
});

test("an old install (brain folders without transcripts, only .pb files, no index) is not a problem: availability ok, only the .pb count", async () => {
  const c = setup([{ id: "old-1", only: "pb" }], { index: "missing" });
  mkdirSync(join(c.root, "brain", "old-1"), { recursive: true });
  assert.equal(await c.adapter.availability(c.env), "ok");
  assert.deepEqual(await collect(c), []);
  assert.deepEqual(c.adapter.lastErrors, []);
  assert.deepEqual(c.adapter.lastNotes, [{ key: "encrypted", n: 1 }]);
});

test("discover: a transcript of only unreadable lines is a HarnessSchemaError in lastErrors; a few bad lines flag corrupt-lines", async () => {
  const c = setup([basic("conv-a"), basic("conv-drift"), basic("conv-some")]);
  writeFileSync(join(transcriptDir(c.root, "conv-drift"), "transcript_full.jsonl"), '{"step_type":"USER_INPUT"}\n{"step_type":"PLANNER_RESPONSE"}\n');
  const some = join(transcriptDir(c.root, "conv-some"), "transcript_full.jsonl");
  writeFileSync(some, `${readFileSync(some, "utf8")}not json\n`);
  utimesSync(some, new Date(T0), new Date(T0));
  utimesSync(join(transcriptDir(c.root, "conv-drift"), "transcript_full.jsonl"), new Date(T0), new Date(T0));
  const s = await collect(c);
  assert.deepEqual(s.map((x) => [x.nativeId, x.flags, x.corruptLines]), [["conv-a", [], 0], ["conv-some", ["corrupt-lines"], 1]]);
  assert.ok(c.adapter.lastErrors.some((e) => e.error.startsWith("HarnessSchemaError: ") && /conv-drift/.test(e.error)), JSON.stringify(c.adapter.lastErrors));
});

test("a missing index does not hide Antigravity: isAvailable stays true and scan's discovery lists the sessions, counting the index error", async () => {
  const c = setup([basic("conv-a")], { index: "missing" });
  assert.equal(await c.adapter.isAvailable(c.env), true);
  const d = await discoverAll([c.adapter], c.env);
  assert.deepEqual(d.unavailable, []);
  assert.deepEqual(d.sessions.map((x) => [x.nativeId, x.flags]), [["conv-a", ["no-cwd"]]]);
  assert.equal(d.errors, 1);
  const drift = setup([basic("conv-a")], { index: "drift" });
  assert.equal(await drift.adapter.isAvailable(drift.env), false);
});

test("read on a fresh adapter (apply reads plan.json, no discovery in this process): title from the index, no copy left; index drift throws", async () => {
  const c = setup([basic("conv-a")]);
  const [s] = await collect(c);
  const tmp = join(c.home, "fresh-tmp");
  const fresh = createAntigravityAdapter({ now: () => NOW, tmpDir: tmp });
  const t = await fresh.read(s!);
  assert.equal(t.title, "Title conv-a");
  assert.equal(t.cwd, "C:/work/demo");
  assert.deepEqual(filesUnder(tmp), []);
  const d = setup([basic("conv-a")], { index: "drift" });
  const [ds] = await collect(d);
  await assert.rejects(createAntigravityAdapter({ now: () => NOW, tmpDir: join(d.home, "t") }).read(ds!), HarnessSchemaError);
});
