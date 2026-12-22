// `t3sm recover <id>`: a conversation started in T3 Code whose thread is gone, brought back as a faithful copy with a new
// id (planned under the lock, written and imported by apply, journaled, rolled back). Fake T3 Code, a temp home and
// synthetic transcripts (invented text, `<home>/work/demo`) only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pickRecover, recoverCommand, recoverPlan, type RecoverDeps } from "../../src/cli/commands/recover.ts";
import { T3NotRunning } from "../../src/t3/errors.ts";
import { describeError } from "../../src/ops/errorCodes.ts";
import { renderDeleted } from "../../src/cli/commands/recoverDeleted.ts";
import { makeCliUi } from "../../src/cli/ui.ts";
import { displayWidth } from "../../src/ui/text.ts";
import { saveSessionMemory } from "../../src/core/t3Sessions.ts";
import { rollbackCommand } from "../../src/cli/commands/rollback.ts";
import { planCommand } from "../../src/cli/commands/plan.ts";
import { statusCommand } from "../../src/cli/commands/status.ts";
import type { Plan } from "../../src/core/types.ts";
import { main, type Io } from "../../src/cli/main.ts";
import { Journal } from "../../src/core/journal.ts";
import { encodeClaudeProjectDir, normalizeCwd, tildePath } from "../../src/core/paths.ts";
import { uuidV5 } from "../../src/core/uuid.ts";
import type { SignalSource } from "../../src/apply/apply.ts";
import { applyCommand } from "../../src/cli/commands/apply.ts";
import { againUuids } from "../../src/sources/registry.ts";
import { buildAntigravityRoot, modelStep, userStep } from "../fixtures/antigravity/build.ts";
import { DAY, fakeT3, inst, tempHome, type FakeT3 } from "../apply/fake-t3.ts";

const NATIVE = "4a1b2c3d-1111-4222-8333-444444444444";
const OTHER = "5b2c3d4e-1111-4222-8333-444444444444";
const LIVE = "6c3d4e5f-1111-4222-8333-444444444444";

class NoSignals implements SignalSource { on(): void {} off(): void {} }

interface World { home: string; state: string; demo: string; f: FakeT3; copy: string; copyId: string; deps: RecoverDeps }

/** demo holds three Claude conversations 3 days old: NATIVE and LIVE started in T3 Code (no thread id in them), OTHER in a terminal. */
function world(): World {
  const t = tempHome();
  const claudeHome = join(t.home, ".claude");
  const f = fakeT3({ instances: [inst("claudeAgent", claudeHome)] });
  // T3 Code's settings name the instance's home, so the plan finds it (no instance to create).
  (f.api as { getConfig: unknown }).getConfig = async () => ({ settings: { providerInstances: { claudeAgent: { driver: "claudeAgent", config: { homePath: claudeHome } } } }, providers: [] });
  const demo = normalizeCwd(join(t.home, "work", "demo"));
  mkdirSync(demo, { recursive: true });
  mkdirSync(t.state, { recursive: true });
  writeFileSync(join(t.state, "config.json"), JSON.stringify({ version: 1, accounts: [{ id: "claudeAgent", home: "~/.claude", displayName: "Claude", accentColor: null }], defaultAccount: "claudeAgent", routes: [] }));
  f.projects.push({ id: "p1", title: "demo", workspaceRoot: demo, defaultModelSelection: null, archived: false, deleted: false, pinned: false, createdAt: null });
  const dir = join(claudeHome, "projects", encodeClaudeProjectDir(demo));
  mkdirSync(dir, { recursive: true });
  const at = Date.now() - 3 * DAY;
  for (const [id, entrypoint] of [[NATIVE, "t3-code"], [OTHER, "cli"], [LIVE, "t3-code"]] as const) {
    const p = join(dir, `${id}.jsonl`);
    writeFileSync(p, JSON.stringify({ parentUuid: null, isSidechain: false, cwd: demo, sessionId: id, type: "user", entrypoint, message: { role: "user", content: "synthetic question" }, uuid: `u-${id.slice(0, 4)}`, timestamp: new Date(at).toISOString() }) + "\n");
    utimesSync(p, at / 1000, at / 1000);
  }
  // T3 Code would import OTHER if it saw it: the run must keep it out (it is exposed, never part of this run).
  f.files.push({ path: join(dir, `${OTHER}.jsonl`), root: demo, threadId: `import:claudeAgent:${OTHER}` });
  // LIVE's thread is still in T3 Code (T3 Code's own record of the session).
  f.threads.set("t3-live", { id: "t3-live", projectId: "p1", instanceId: "claudeAgent", archived: false, title: "Live", nativeSessionId: LIVE, updatedAt: 0 });
  const copyId = uuidV5(`claude-orphan:${NATIVE}`);
  const copy = join(dir, `${copyId}.jsonl`);
  f.files.push({ path: copy, root: demo, threadId: `import:claudeAgent:${copyId}` });
  const deps: RecoverDeps = {
    home: t.home, connect: async () => f.api, signals: new NoSignals(),
    folderEnv: { platform: process.platform, home: t.home, tmpdir: join(t.home, "no-such-tmp"), env: {}, t3BaseDir: join(t.home, ".t3"), t3WorktreesDir: join(t.home, ".t3", "worktrees") },
  };
  return { home: t.home, state: t.state, demo, f, copy, copyId, deps };
}

// The screens draw their separators and symbols from the terminal's capabilities. They are fixed here (ASCII, no colour)
// so the assertions do not depend on the host that runs the tests.
function io(state: string, o: { isTTY?: boolean; answer?: string; lang?: "en" | "pt" } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const i: Io = {
    stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), isTTY: o.isTTY ?? false,
    caps: { color: 0, unicode: false, isTTY: o.isTTY ?? false, columns: 80 },
    prompt: async (q) => { asked.push(q); return o.answer ?? ""; }, env: { T3SM_HOME: state, LANG: "en_US.UTF-8" }, ...(o.lang ? { lang: o.lang } : {}),
  };
  return { io: i, out: () => out.join("").replace(/\s+/g, " "), err: () => err.join("").replace(/\s+/g, " "), asked };
}

const journal = (state: string) => new Journal(join(state, "journal.jsonl")).readAll();

test("recover --dry-run shows what it would do and the duplicate warning, and writes nothing", async () => {
  const w = world();
  const c = io(w.state);
  assert.equal(await recoverCommand([NATIVE.slice(0, 8), "--dry-run"], c.io, w.deps), 0, c.err());
  assert.match(c.out(), /Bring back a conversation/);
  assert.match(c.out(), new RegExp(`Conversation +demo \\(claude ${NATIVE.slice(0, 8)}\\)`));
  assert.match(c.out(), new RegExp(`New id +${w.copyId}`));
  assert.match(c.out(), /If the thread still exists there, this makes a duplicate\./);
  assert.match(c.out(), new RegExp(`Dry run: nothing written\\. To do it: t3sm recover ${NATIVE}`));
  assert.equal(existsSync(w.copy), false);
  assert.equal(existsSync(join(w.state, "journal.jsonl")), false);
  assert.deepEqual(w.f.calls.filter((x) => x !== "close"), []);
});

test("recover writes asks: without a terminal it needs --yes; on a terminal a no changes nothing", async () => {
  const w = world();
  const c = io(w.state);
  assert.equal(await recoverCommand([NATIVE], c.io, w.deps), 2);
  assert.match(c.err(), /pass --yes/);
  const no = io(w.state, { isTTY: true, answer: "no" });
  assert.equal(await recoverCommand([NATIVE], no.io, w.deps), 0, no.err());
  assert.equal(no.asked.length, 1);
  assert.match(no.asked[0]!, /Bring it back now as a copy\?/);
  assert.match(no.out(), /this makes a duplicate/, "said before the question");
  assert.match(no.out(), /Nothing changed\./);
  assert.equal(existsSync(w.copy), false);
  assert.ok(!(await journal(w.state)).some((e) => e.t === "file-written"));
});

test("recover --yes writes the faithful copy with a new id and imports it (journaled; the other conversations stay out); rollback undoes it", async () => {
  const w = world();
  const c = io(w.state);
  assert.equal(await recoverCommand([NATIVE, "--yes"], c.io, w.deps), 0, c.err() + c.out());
  assert.ok(existsSync(w.copy), "the copy is written");
  const lines = readFileSync(w.copy, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; sessionId?: string; message?: { content: string } });
  const user = lines.filter((l) => l.type === "user");
  assert.deepEqual(user.map((l) => [l.sessionId, l.message?.content]), [[w.copyId, "synthetic question"]], "record by record, under the new id");
  assert.ok(lines.every((l) => l.sessionId === undefined || l.sessionId === w.copyId));
  assert.ok(w.f.threads.has(`import:claudeAgent:${w.copyId}`), "imported into T3 Code");
  assert.ok(!w.f.threads.has(`import:claudeAgent:${OTHER}`), "nothing else was imported");
  const es = await journal(w.state);
  const start = es.find((e) => e.t === "run-start")!;
  assert.equal(start.t === "run-start" && start.command, `recover ${NATIVE}`);
  assert.ok(es.some((e) => e.t === "file-written"));
  assert.match(c.out(), new RegExp(`demo \\(claude ${NATIVE.slice(0, 8)}\\) is back in T3 Code as a new conversation\\. Undo: t3sm rollback --run ${start.runId} --archive-threads`));
  // Twice: the copy is there now.
  const again = io(w.state);
  assert.equal(await recoverCommand([NATIVE, "--yes"], again.io, w.deps), 2);
  assert.match(again.err(), /demo \(claude 4a1b2c3d\) was brought back already: its copy is in T3 Code\. Nothing changed\./);
  // A new plan counts it as in T3 Code (note recovered), and status no longer lists it as started in T3 Code.
  const pl = io(w.state);
  assert.equal(await planCommand(["--json"], pl.io, { home: w.home, connect: async () => w.f.api }), 0, pl.err());
  const planned = (JSON.parse(pl.out()) as Plan).items.find((i) => i.session.nativeId === NATIVE)!;
  assert.deepEqual([planned.action, planned.notes], [{ kind: "skip", reason: "already-in-t3" }, ["recovered"]]);
  const st = io(w.state);
  await statusCommand(["--json"], st.io, { home: w.home, readRuntime: async () => null, pidAlive: () => false });
  const keys = (JSON.parse(st.out()) as { items: { key: string }[] }).items.map((x) => x.key);
  assert.ok(!keys.includes("t3-native-unknown") && !keys.some((k) => k.startsWith("import-failing")), keys.join(", "));
  // Undo.
  const rb = io(w.state);
  assert.equal(await rollbackCommand(["--yes", "--run", start.runId, "--archive-threads"], rb.io, { home: w.home, connect: async () => w.f.api }), 0, rb.err());
  assert.equal(existsSync(w.copy), false, "the copy is deleted");
  assert.equal(w.f.threads.get(`import:claudeAgent:${w.copyId}`)!.archived, true);
});

test("a converted conversation comes back after its import was undone: a new id, the old thread stays archived, no account changes", async () => {
  const w = world();
  // The test's own folders are under the system's temp folder: a decided category, so the plan imports from them.
  const cfgFile = join(w.state, "config.json");
  writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(readFileSync(cfgFile, "utf8")) as object, organize: { folders: { temp: "import" }, decided: ["temp"] } }));
  const id = "7d1e2f3a-1111-4222-8333-444444444444";
  buildAntigravityRoot(join(w.home, ".gemini", "antigravity"), [{ id, cwd: w.demo, title: "Status page", mtimeMs: Date.now() - 2 * DAY, full: [userStep(0, "Build a status page"), modelStep(1, "Done.")] }]);
  const run = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
    const c = io(w.state);
    const code = await recoverCommand(args, c.io, w.deps);
    return { code, out: c.out(), err: c.err() };
  };
  const dir = join(w.home, ".claude", "projects", encodeClaudeProjectDir(w.demo));
  const ids = [uuidV5(`antigravity:${id}`), ...againUuids("antigravity", id)];
  const threads = ids.map((u) => `import:claudeAgent:${u}`);
  for (const [i, u] of ids.slice(0, 2).entries()) w.f.files.push({ path: join(dir, `${u}.jsonl`), root: w.demo, threadId: threads[i]! });
  const before = await run([id, "--yes"]);
  assert.equal(before.code, 2);
  assert.match(before.err, /demo \(antigravity 7d1e2f3a\) has no undone import to bring back/);

  const ap = io(w.state);
  assert.equal(await planCommand([], ap.io, w.deps), 0, ap.err());
  assert.equal(await applyCommand(["--yes"], ap.io, w.deps), 0, ap.err() + ap.out());
  assert.equal(w.f.threads.get(threads[0]!)?.archived, false, ap.out() + ap.err());
  const runId = (await journal(w.state)).find((e) => e.t === "file-written")!.runId;
  assert.equal(await rollbackCommand(["--yes", "--run", runId, "--archive-threads"], io(w.state).io, { home: w.home, connect: async () => w.f.api }), 0);
  w.f.projects[0]!.defaultModelSelection = { instanceId: "someone-elses", model: "m" };

  const dry = await run([id.slice(0, 8), "--dry-run"]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, new RegExp(`New id +${ids[1]}`));
  assert.match(dry.out, /The thread you undid stays archived in T3 Code/);
  assert.doesNotMatch(dry.out, /duplicate/);
  const done = await run([id, "--yes"]);
  assert.equal(done.code, 0, done.err + done.out);
  assert.ok(existsSync(join(dir, `${ids[1]}.jsonl`)) && !existsSync(join(dir, `${ids[0]}.jsonl`)));
  assert.deepEqual(threads.slice(0, 2).map((t) => w.f.threads.get(t)?.archived), [true, false]);
  assert.deepEqual(w.f.projects[0]!.defaultModelSelection, { instanceId: "someone-elses", model: "m" });
  assert.equal((await run([id, "--yes"])).code, 2, "already back");
});

test("recover refuses, with nothing written: an unknown id, a conversation not started in T3 Code, one T3 Code still holds, a bad id", async () => {
  const w = world();
  for (const [args, re] of [
    [["9f9f9f9f", "--yes"], /No conversation on this computer has an id starting with 9f9f9f9f\./],
    [[OTHER, "--yes"], /demo \(claude 5b2c3d4e\) is not a T3 Code conversation; t3sm plan says what happens to it\./],
    [[LIVE, "--yes"], /T3 Code still has demo \(claude 6c3d4e5f\): its thread, or a copy t3sm brought back, is there\./],
  ] as const) {
    const c = io(w.state);
    assert.equal(await recoverCommand([...args], c.io, w.deps), 2, c.out());
    assert.match(c.err(), re);
  }
  for (const [args, re] of [[[], /Name the conversation to bring back/], [["xyz"], /xyz is not a session id/], [[NATIVE, OTHER], /One conversation at a time/], [[NATIVE, "--yes", "--dry-run"], /either --dry-run or --yes/]] as const) {
    const c = io(w.state);
    assert.equal(await recoverCommand([...args], c.io, w.deps), 2);
    assert.match(c.err(), re);
  }
  assert.equal(existsSync(w.copy), false);
  assert.ok(!(await journal(w.state)).some((e) => e.t === "file-written" || e.t === "imported"));
  const pt = io(w.state, { lang: "pt" });
  assert.equal(await recoverCommand([OTHER, "--yes"], pt.io, w.deps), 2);
  assert.match(pt.err(), /não é uma conversa do T3 Code; o t3sm plan diz o que lhe acontece\./);
});

test("t3sm recover is a command: its help in both languages, unknown options refused", async () => {
  const w = world();
  const h = io(w.state);
  assert.equal(await main(["recover", "--help"], h.io), 0);
  assert.match(h.out(), /Usage: t3sm recover <session id> \[--yes \| --dry-run\] \[--allow-untested\]/);
  assert.match(h.out(), /this makes a duplicate/);
  const u = io(w.state);
  assert.equal(await main(["recover", NATIVE, "--nope"], u.io), 2);
  assert.match(u.err(), /Unknown option: --nope/);
});

test("recover refuses an ambiguous short id, and an account without a T3 Code instance", async () => {
  const w = world();
  const dir = join(w.home, ".claude", "projects", encodeClaudeProjectDir(w.demo));
  const twin = "4a1b2c3d-9999-4222-8333-444444444444"; // the same first 8 characters as NATIVE
  const at = Date.now() - 3 * DAY;
  const line = (id: string) => JSON.stringify({ parentUuid: null, isSidechain: false, cwd: w.demo, sessionId: id, type: "user", entrypoint: "t3-code", message: { role: "user", content: "synthetic question" }, uuid: "u-twin", timestamp: new Date(at).toISOString() }) + "\n";
  writeFileSync(join(dir, `${twin}.jsonl`), line(twin));
  utimesSync(join(dir, `${twin}.jsonl`), at / 1000, at / 1000);
  const c = io(w.state);
  assert.equal(await recoverCommand(["4a1b2c3d", "--yes"], c.io, w.deps), 2);
  assert.match(c.err(), /4a1b2c3d starts the ids of 2 conversations: type more of it\./);
  // An account T3 Code has no instance for yet (~/.claude-org): run accounts --apply first.
  const orgId = "7d4e5f60-1111-4222-8333-444444444444";
  writeFileSync(join(w.state, "config.json"), JSON.stringify({ version: 1, accounts: [
    { id: "claudeAgent", home: "~/.claude", displayName: "Claude", accentColor: null }, { id: "claude-org", home: "~/.claude-org", displayName: "Org", accentColor: null },
  ], defaultAccount: "claudeAgent", routes: [] }));
  const orgDir = join(w.home, ".claude-org", "projects", encodeClaudeProjectDir(w.demo));
  mkdirSync(orgDir, { recursive: true });
  writeFileSync(join(orgDir, `${orgId}.jsonl`), line(orgId));
  utimesSync(join(orgDir, `${orgId}.jsonl`), at / 1000, at / 1000);
  const o = io(w.state);
  assert.equal(await recoverCommand([orgId, "--yes"], o.io, w.deps), 2);
  assert.match(o.err(), /demo \(claude 7d4e5f60\) belongs to an account with no T3 Code instance yet: run t3sm accounts --apply first\./);
  assert.ok(!(await journal(w.state)).some((e) => e.t === "file-written"));
});

// ---------- the sessions behind T3 Code's threads (spec 2026-12-04) ----------

/** A thread T3 Code started itself, on claudeAgent: only its detail names its sessions. */
function ownThread(f: FakeT3, id: string, sessions: string[]): void {
  f.threads.set(id, { id, projectId: "p1", instanceId: "claudeAgent", archived: false, title: "t", changedAt: "2026-01-01T00:00:00.000Z", updatedAt: 0 });
  f.details.set(id, sessions);
}

const transcripts = (w: World): string[] => readdirSync(join(w.home, ".claude", "projects", encodeClaudeProjectDir(w.demo))).sort();

test("a conversation a thread still names writes nothing and says T3 Code still has it", async () => {
  const w = world();
  ownThread(w.f, "t3-own", [NATIVE]);
  const before = transcripts(w);
  for (const args of [[NATIVE, "--yes"], [NATIVE, "--dry-run"]]) {
    const c = io(w.state);
    assert.equal(await recoverCommand(args, c.io, w.deps), 2, c.out());
    assert.match(c.err(), /T3 Code still has demo \(claude 4a1b2c3d\): its thread, or a copy t3sm brought back, is there\. Nothing changed\./);
  }
  assert.equal(existsSync(join(w.state, "journal.jsonl")), false, "no journal entry");
  assert.deepEqual(transcripts(w), before, "no new transcript");
  assert.deepEqual(w.f.calls.filter((x) => x !== "close"), [], "no T3 write");
});

test("brings back a proven-deleted conversation", async () => {
  const w = world();
  // Remembered naming NATIVE, read before this run's listing, and gone from it.
  await saveSessionMemory(w.state, { environmentId: "env-test", threads: { "t-gone": { changedAt: "2026-01-01T00:00:00.000Z", readAt: Date.now() - 60_000, sessions: [NATIVE] } } });
  const named = async (): Promise<string | undefined> => {
    const st = io(w.state);
    await statusCommand(["--json"], st.io, { home: w.home, readRuntime: async () => null, pidAlive: () => false });
    return (JSON.parse(st.out()) as { items: { key: string; text: string }[] }).items.find((x) => x.key === "deleted-in-t3")?.text;
  };
  const pl = io(w.state);
  assert.equal(await planCommand(["--json"], pl.io, { home: w.home, connect: async () => w.f.api }), 0, pl.err());
  assert.deepEqual((JSON.parse(pl.out()) as Plan).items.find((i) => i.session.nativeId === NATIVE)!.action, { kind: "skip", reason: "deleted-in-t3" });
  assert.match((await named()) ?? "", /demo \(claude 4a1b2c3d\)/);
  const c = io(w.state);
  assert.equal(await recoverCommand([NATIVE, "--yes"], c.io, w.deps), 0, c.err() + c.out());
  assert.ok(existsSync(w.copy), "the copy is written");
  assert.ok(w.f.threads.has(`import:claudeAgent:${w.copyId}`), "imported into T3 Code");
  assert.doesNotMatch(c.out(), /could not read/, "every thread was read");
  assert.equal(await named(), undefined, "the plan from before the recovery no longer counts");
});

const UNREAD = /t3sm could not read 1 T3 Code conversation, so it cannot be sure none holds this one\./;

test("warns when some threads are unread, and with --yes goes on", async () => {
  const w = world();
  ownThread(w.f, "t3-own", []);
  w.f.details.set("t3-own", "http");
  const dry = io(w.state);
  assert.equal(await recoverCommand([NATIVE, "--dry-run"], dry.io, w.deps), 0, dry.err());
  assert.match(dry.out(), UNREAD);
  assert.ok(dry.out().indexOf("this makes a duplicate") < dry.out().indexOf("t3sm could not read"), "under the duplicate warning");
  const no = io(w.state, { isTTY: true, answer: "no" });
  let beforeQuestion = "";
  no.io.prompt = async () => { beforeQuestion = no.out(); return "no"; };
  assert.equal(await recoverCommand([NATIVE], no.io, w.deps), 0, no.err());
  assert.match(beforeQuestion, UNREAD, "said before the question");
  assert.equal(existsSync(w.copy), false);
  const pt = io(w.state, { lang: "pt" });
  assert.equal(await recoverCommand([NATIVE, "--dry-run"], pt.io, w.deps), 0, pt.err());
  assert.match(pt.out(), /O t3sm não conseguiu ler 1 conversa do T3 Code, por isso não pode garantir que nenhuma tem esta\./);
  const yes = io(w.state);
  assert.equal(await recoverCommand([NATIVE, "--yes"], yes.io, w.deps), 0, yes.err() + yes.out());
  assert.match(yes.out(), UNREAD);
  assert.ok(existsSync(w.copy), "with --yes it goes on");
});

// ---------- t3sm recover --deleted (spec 2026-12-06, part 5): the conversations proven deleted, read-only ----------

const ODD = "8e5f6071-1111-4222-8333-444444444444";

/** Every file below `dir` with its bytes (base64), and every folder. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const k = relative(dir, p).replaceAll("\\", "/");
      if (e.isDirectory()) { out[k + "/"] = ""; walk(p); } else out[k] = readFileSync(p).toString("base64");
    }
  };
  walk(dir);
  return out;
}

/** world(), with T3 Code's memory naming `ids` (NATIVE by default) under `t-gone`, a thread its listing no longer has. */
async function deletedWorld(ids: string[] = [NATIVE]): Promise<World> {
  const w = world();
  await saveSessionMemory(w.state, { environmentId: "env-test", threads: { "t-gone": { changedAt: "2026-01-01T00:00:00.000Z", readAt: Date.now() - 60_000, sessions: ids } } });
  return w;
}

/** A conversation started in T3 Code in `<home>/work/<folder>`, 2 days old (newer than world()'s), its first message `text`. */
function nativeIn(w: World, id: string, folder: string, text: string): string {
  const cwd = normalizeCwd(join(w.home, "work", folder));
  mkdirSync(cwd, { recursive: true });
  const dir = join(w.home, ".claude", "projects", encodeClaudeProjectDir(cwd));
  mkdirSync(dir, { recursive: true });
  const at = Date.now() - 2 * DAY;
  const p = join(dir, `${id}.jsonl`);
  writeFileSync(p, JSON.stringify({ parentUuid: null, isSidechain: false, cwd, sessionId: id, type: "user", entrypoint: "t3-code", message: { role: "user", content: text }, uuid: `u-${id.slice(0, 4)}`, timestamp: new Date(at).toISOString() }) + "\n");
  utimesSync(p, at / 1000, at / 1000);
  return cwd;
}

async function plannedAction(w: World, id: string): Promise<unknown> {
  const pl = io(w.state);
  assert.equal(await planCommand(["--json"], pl.io, { home: w.home, connect: async () => w.f.api }), 0, pl.err());
  return (JSON.parse(pl.out()) as Plan).items.find((i) => i.session.nativeId === id)?.action;
}

interface DeletedJson { version: number; incomplete: boolean; unread: number; unreadable: number; sessions: { id: string; account: string | null; project: string | null; lastActivity: string; title: string | null }[] }

const NONE = /No conversation started in T3 Code is known to be deleted/;
const INCOMPLETE = /t3sm could not read 1 T3 Code conversation yet, so it cannot tell which ones were deleted\. t3sm status shows the count; t3sm help t3-native says more\./;

test("recover --deleted lists the conversation deleted in T3 Code and writes nothing", async () => {
  const w = await deletedWorld();
  const before = snapshot(w.state);
  const memory = readFileSync(join(w.state, "t3-sessions.json"));
  const c = io(w.state);
  assert.equal(await recoverCommand(["--deleted"], c.io, w.deps), 0, c.err());
  assert.match(c.out(), /1 conversation started in T3 Code and deleted there, newest first:/);
  assert.match(c.out(), /synthetic question/);
  assert.match(c.out(), /demo - Claude - 3 days ago/);
  assert.match(c.out(), new RegExp(`t3sm recover ${NATIVE}`));
  assert.doesNotMatch(c.out(), new RegExp(`${LIVE}|${OTHER}`));
  assert.doesNotMatch(c.out(), NONE);
  assert.deepEqual(snapshot(w.state), before, "the state folder is unchanged");
  for (const n of ["lock", "journal.jsonl", "cache"]) assert.equal(existsSync(join(w.state, n)), false, n);
  assert.ok(readFileSync(join(w.state, "t3-sessions.json")).equals(memory), "t3-sessions.json is byte-identical");
  assert.deepEqual(w.f.calls.filter((x) => x !== "close"), [], "no T3 write");
});

test("recover --deleted --json: the rows with the project as a ~ path", async () => {
  const w = await deletedWorld();
  const c = io(w.state);
  assert.equal(await recoverCommand(["--deleted", "--json"], c.io, w.deps), 0, c.err());
  const j = JSON.parse(c.out()) as DeletedJson;
  assert.equal(j.version, 1);
  assert.equal(j.incomplete, false);
  assert.equal(j.sessions.length, 1);
  const s = j.sessions[0]!;
  assert.equal(s.id, NATIVE);
  assert.equal(s.account, "claudeAgent");
  assert.match(s.project ?? "", /^~[\\/]work[\\/]demo$/);
  assert.equal(new Date(s.lastActivity).toISOString(), s.lastActivity, "an ISO time");
  assert.equal(s.title, "synthetic question");
});

test("recover --deleted after the conversation was brought back: none, and an empty complete list", async () => {
  const w = await deletedWorld();
  const r = io(w.state);
  assert.equal(await recoverCommand([NATIVE, "--yes"], r.io, w.deps), 0, r.err() + r.out());
  const c = io(w.state);
  assert.equal(await recoverCommand(["--deleted"], c.io, w.deps), 0, c.err());
  assert.match(c.out(), NONE);
  assert.doesNotMatch(c.out(), new RegExp(NATIVE));
  const j = io(w.state);
  assert.equal(await recoverCommand(["--deleted", "--json"], j.io, w.deps), 0, j.err());
  const parsed = JSON.parse(j.out()) as DeletedJson;
  assert.deepEqual([parsed.sessions, parsed.incomplete], [[], false]);
});

test("recover --deleted while a T3 Code conversation is unread: cannot tell yet, never 'none'", async () => {
  const w = await deletedWorld();
  ownThread(w.f, "t3-own", []);
  w.f.details.set("t3-own", "http");
  const c = io(w.state);
  assert.equal(await recoverCommand(["--deleted"], c.io, w.deps), 0, c.err());
  assert.match(c.out(), INCOMPLETE);
  assert.doesNotMatch(c.out(), NONE);
  assert.doesNotMatch(c.out(), new RegExp(NATIVE));
  const j = io(w.state);
  assert.equal(await recoverCommand(["--deleted", "--json"], j.io, w.deps), 0, j.err());
  const parsed = JSON.parse(j.out()) as DeletedJson;
  assert.deepEqual([parsed.incomplete, parsed.unread, parsed.sessions], [true, 1, []]);
  const pt = io(w.state, { lang: "pt" });
  assert.equal(await recoverCommand(["--deleted"], pt.io, w.deps), 0, pt.err());
  assert.match(pt.out(), /O t3sm ainda não conseguiu ler 1 conversa do T3 Code, por isso não consegue saber quais foram apagadas\. O t3sm status mostra a contagem; o t3sm help t3-native explica mais\./);
});

test("recover --deleted with T3 Code closed: T3NotRunning reaches main (exit 3), nothing printed or written", async () => {
  const w = await deletedWorld();
  const before = snapshot(w.state);
  const c = io(w.state);
  await assert.rejects(recoverCommand(["--deleted"], c.io, { ...w.deps, connect: async () => { throw new T3NotRunning(); } }), T3NotRunning);
  assert.equal(c.out(), "");
  assert.deepEqual(snapshot(w.state), before);
  assert.equal(describeError(new T3NotRunning()).code, 3);
});

test("recover --deleted usage errors exit 2 before T3 Code is contacted", async () => {
  const w = await deletedWorld();
  let connected = 0;
  const deps: RecoverDeps = { ...w.deps, connect: async () => { connected++; return w.f.api; } };
  for (const [args, re] of [
    [["--deleted", NATIVE], /--deleted lists the deleted conversations and takes no session id, --yes or --dry-run/],
    [["--deleted", "--yes"], /--deleted lists the deleted conversations/],
    [["--deleted", "--dry-run"], /--deleted lists the deleted conversations/],
    [["--json"], /--json goes with --deleted: t3sm recover --deleted --json/],
    [["--json", NATIVE, "--dry-run"], /--json goes with --deleted/],
  ] as const) {
    const c = io(w.state);
    assert.equal(await recoverCommand([...args], c.io, deps), 2, args.join(" "));
    assert.match(c.err(), re, args.join(" "));
  }
  assert.equal(connected, 0);
});

test("recover --deleted shows no control or bidi character from a title or folder, and the folder's ~ path in --json", async () => {
  const w = await deletedWorld([NATIVE, ODD]);
  const odd = nativeIn(w, ODD, "odd ✨ \u00e9\u202ex", "hello\u0007 world\u202e");
  assert.deepEqual(await plannedAction(w, ODD), { kind: "skip", reason: "deleted-in-t3" });
  const c = io(w.state);
  assert.equal(await recoverCommand(["--deleted"], c.io, w.deps), 0, c.err());
  const out = c.out();
  assert.match(out, /2 conversations started in T3 Code and deleted there, newest first:/);
  assert.match(out, new RegExp(`t3sm recover ${ODD}`));
  assert.match(out, /hello world/);
  assert.match(out, /odd ✨ \u00e9x - Claude/);
  assert.ok(out.indexOf(ODD) < out.indexOf(NATIVE), "newest first");
  assert.doesNotMatch(out, /[\p{Cc}\p{Cf}]/u, "no control or format character");
  const j = io(w.state);
  assert.equal(await recoverCommand(["--deleted", "--json"], j.io, w.deps), 0, j.err());
  assert.doesNotMatch(j.out(), /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}]/u, "no control or format character in --json");
  const row = (JSON.parse(j.out()) as DeletedJson).sessions.find((s) => s.id === ODD)!;
  // The folder's exact ~ path, less the bidi character (no other change: spaces and accents stay).
  assert.equal(row.project, tildePath(odd, w.home).replace("\u202E", ""));
  assert.ok(row.project!.startsWith("~"), row.project!);
  assert.match(row.project!, /odd ✨ éx$/);
});

test("recover --deleted masks an email in the account name and in the folder name", async () => {
  const w = await deletedWorld([ODD]);
  writeFileSync(join(w.state, "config.json"), JSON.stringify({ version: 1, accounts: [{ id: "claudeAgent", home: "~/.claude", displayName: "ana.person@example.com", accentColor: null }], defaultAccount: "claudeAgent", routes: [] }));
  nativeIn(w, ODD, "mail bob@example.com", "synthetic question");
  const c = io(w.state);
  assert.equal(await recoverCommand(["--deleted"], c.io, w.deps), 0, c.err());
  assert.match(c.out(), new RegExp(`t3sm recover ${ODD}`));
  assert.match(c.out(), /mail b\*\*\*@example\.com - a\*\*\*@example\.com/);
  assert.doesNotMatch(c.out(), /bob@|ana\.person@/);
});

test("recover --deleted in Portuguese: the lead line", async () => {
  const w = await deletedWorld();
  const pt = io(w.state, { lang: "pt" });
  assert.equal(await recoverCommand(["--deleted"], pt.io, w.deps), 0, pt.err());
  assert.match(pt.out(), /1 conversa começada no T3 Code e lá apagada, da mais recente para a mais antiga:/);
  assert.match(pt.out(), /há 3 dias/);
  const none = await deletedWorld([]);
  const n = io(none.state, { lang: "pt" });
  assert.equal(await recoverCommand(["--deleted"], n.io, none.deps), 0, n.err());
  assert.match(n.out(), /Não há nenhuma conversa começada no T3 Code que se saiba ter sido apagada\./);
});

test("recover --deleted on a narrow window: every line fits and the id is never cut", () => {
  const list = { sessions: [{ id: NATIVE, account: "claudeAgent", cwd: "C:/work/demo", lastActivity: "2026-12-01T10:00:00.000Z", title: "Fix the login form" }], unread: 0, unreadable: 0, incomplete: false };
  for (const unicode of [true, false]) {
    const lines = renderDeleted(makeCliUi({ color: 0, unicode, isTTY: true, columns: 40 }, "en"), list, { claudeAgent: "Claude" });
    for (const l of lines) assert.ok(displayWidth(l) <= 40, l);
    assert.ok(lines.some((l) => l.trim() === NATIVE), lines.join("\n"));
  }
});

test("recover --help shows --deleted in both languages", async () => {
  for (const lang of ["en", "pt"] as const) {
    const w = world();
    const h = io(w.state, { lang });
    assert.equal(await main(["recover", "--help"], h.io), 0);
    assert.match(h.out(), /t3sm recover --deleted \[--json\] \[--allow-untested\]/, lang);
  }
});

test("the plan recover runs keeps the counts of threads not read", () => {
  const item = { session: { nativeId: NATIVE }, action: { kind: "convert-import", projectRoot: "C:/work/demo" }, notes: [] };
  const plan = { items: [item], projectsToCreate: [], projectDefaults: [], t3Sessions: { unread: 2, unreadable: 1 } };
  assert.deepEqual(recoverPlan(plan as unknown as Plan, item as unknown as Parameters<typeof recoverPlan>[1], "win32").t3Sessions, { unread: 2, unreadable: 1 });
});

test("a fork kept in two accounts: recover <id> brings back the newest copy and names it, as recover --deleted lists it", () => {
  const copyOf = (accountId: string, cwd: string, updatedAt: string) => ({
    session: { harness: "claude", nativeId: NATIVE, accountId, cwd, updatedAt, startedIn: "t3" },
    action: { kind: "convert-import", projectRoot: cwd, instanceId: "claudeAgent", expectedThreadId: `import:claudeAgent:${uuidV5(`claude-orphan:${NATIVE}`)}`, uuid: uuidV5(`claude-orphan:${NATIVE}`), targetFile: "t.jsonl", copy: "faithful" },
    notes: [],
  });
  const old = copyOf("claudeAgent", "C:/work/old", "2026-12-01T10:00:00.000Z");
  const recent = copyOf("claude-org", "C:/work/demo", "2026-12-04T10:00:00.000Z");
  for (const items of [[old, recent], [recent, old]]) {
    const p = pickRecover({ items, instancesToCreate: [] } as unknown as Plan, NATIVE.slice(0, 8));
    assert.ok(p.ok, JSON.stringify(p));
    assert.equal(p.item, recent);
    assert.equal(p.name, "demo (claude 4a1b2c3d)");
  }
});
