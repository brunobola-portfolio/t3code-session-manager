import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commands, main, type Io } from "../../src/cli/main.ts";
import { scanCommand } from "../../src/cli/commands/scan.ts";
import { planCommand, type PlanDeps } from "../../src/cli/commands/plan.ts";
import { RpcClosed, RpcError, RpcTimeout, T3AuthError, T3HttpError, T3Incompatible, T3NotRunning } from "../../src/t3/errors.ts";
import type { T3Api } from "../../src/t3/api.ts";
import type { DiscoveredSession } from "../../src/core/types.ts";
import type { SourceAdapter } from "../../src/sources/types.ts";
import { sess } from "../plan/helpers.ts";
import { tempDir } from "../tempDir.ts";

function setup() {
  const home = tempDir("t3sm-cli-");
  const state = join(home, "state");
  mkdirSync(join(home, ".claude", "projects"), { recursive: true });
  mkdirSync(join(home, "work", "demo"), { recursive: true });
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), isTTY: false, prompt: async () => "", env: { T3SM_HOME: state, LANG: "en_US.UTF-8" } };
  return { home, state, io, out: () => out.join(""), err: () => err.join("") };
}

function adapter(sessions: DiscoveredSession[], errors = 0): SourceAdapter {
  return {
    id: "claude", mode: "native", isAvailable: async () => true,
    async *discover() { for (const s of sessions) yield s; },
    ...({ lastErrors: Array.from({ length: errors }, () => ({ path: "x", error: "e" })) }),
  } as SourceAdapter;
}

function fakeApi(closed: { n: number }): T3Api {
  return {
    version: "0.0.30",
    listProjects: async () => [], listThreads: async () => [],
    providerInstances: async () => [{ instanceId: "claudeAgent", driver: "claudeAgent", homePath: null, displayName: "Claude", accentColor: null, email: null, authStatus: null, enabled: true, availability: "available" }],
    getConfig: async () => ({ settings: { providerInstances: { claudeAgent: { driver: "claudeAgent" } } }, providers: [] }),
    close: async () => void closed.n++,
  } as unknown as T3Api;
}

test("scan prints a table per harness and account and the error count", async () => {
  const s = setup();
  const code = await scanCommand([], s.io, { home: s.home, adapters: [adapter([sess(), sess({ flags: ["backup-copy"] }), sess({ accountId: "claude-org" })], 2)] });
  assert.equal(code, 0);
  const o = s.out();
  assert.match(o, /Agent\s+Account\s+Sessions\s+Flagged/);
  assert.match(o, /Claude Code\s+Claude\s+2\s+1/, "an account by its display name (here the detected default's)");
  assert.doesNotMatch(o, /claudeAgent/, "never the raw account id when the account has a name");
  assert.match(o, /Claude Code\s+claude-org\s+1\s+0/, "an account config.json does not know keeps its id");
  assert.match(o, /2 read errors/);
  assert.ok(!existsSync(s.state), "scan writes nothing");
});

test("scan --json prints the DiscoveredSession array", async () => {
  const s = setup();
  const a = sess();
  assert.equal(await scanCommand(["--json"], s.io, { home: s.home, adapters: [adapter([a])] }), 0);
  assert.deepEqual(JSON.parse(s.out()), [a]);
});

test("plan writes plan.json and plan.md, prints the path, closes the api and saves a default config", async () => {
  const s = setup();
  const closed = { n: 0 };
  const work = join(s.home, "work", "demo").replaceAll("\\", "/");
  const sessions = [sess({ cwd: work })];
  const deps: PlanDeps = { home: s.home, adapters: [adapter(sessions)], connect: async () => fakeApi(closed), now: () => Date.now() };
  const code = await planCommand([], s.io, deps);
  assert.equal(code, 0, s.err());
  assert.equal(closed.n, 1);
  const runs = readdirSync(join(s.state, "runs"));
  assert.equal(runs.length, 1);
  const dir = join(s.state, "runs", runs[0]!);
  const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"));
  assert.equal(plan.version, 1);
  assert.equal(plan.items.length, 1);
  assert.match(readFileSync(join(dir, "plan.md"), "utf8"), /^# t3sm plan /);
  // A path longer than the window stands on its own lines, never indented (Task 21), so the pieces join back to it.
  assert.ok(s.out().replace(/\r?\n/g, "").includes(join(dir, "plan.md")), s.out());
  assert.match(s.err(), /No config found/);
  assert.match(s.err(), /\n  claudeAgent  ~\/\.claude  \(found via [a-z, -]+\)/, "each saved account with its home and where it was found");
  assert.ok(existsSync(join(s.state, "config.json")));
  const lines = s.out().trimEnd().split("\n");
  assert.ok(lines.length <= 25);
  assert.match(lines.at(-1)!, /^Next: /);
});

test("plan --json prints the plan", async () => {
  const s = setup();
  const code = await planCommand(["--json"], s.io, { home: s.home, adapters: [adapter([])], connect: async () => fakeApi({ n: 0 }) });
  assert.equal(code, 0);
  assert.equal(JSON.parse(s.out()).version, 1);
});

async function withPlan<T>(deps: PlanDeps, fn: () => Promise<T>): Promise<T> {
  const saved = commands["plan"];
  commands["plan"] = (a, io) => planCommand(a, io, deps);
  try { return await fn(); } finally { commands["plan"] = saved!; }
}

test("plan with T3 not running exits 3 through main and writes no files", async () => {
  const s = setup();
  const code = await withPlan({ home: s.home, adapters: [adapter([])], connect: async () => { throw new T3NotRunning(); } }, () => main(["plan"], s.io));
  assert.equal(code, 3);
  // The error panel: what happened, what to do, the command that helps.
  assert.match(s.err(), /T3 Code is not running/);
  assert.match(s.err(), /What to do: Open (it from the Start menu|T3 Code) and try again\./);
  assert.match(s.err(), /[›>] t3sm doctor/);
  assert.ok(!existsSync(s.state), "nothing written");
});

test("close() runs when discovery or planning throws after connect", async () => {
  const s = setup();
  const closed = { n: 0 };
  const boom: SourceAdapter = { id: "claude", mode: "native", isAvailable: async () => true, async *discover() { throw new Error("disk exploded"); } };
  const code = await withPlan({ home: s.home, adapters: [boom], connect: async () => fakeApi(closed) }, () => main(["plan"], s.io));
  assert.equal(code, 1);
  assert.match(s.err(), /disk exploded/);
  assert.equal(closed.n, 1);
  assert.ok(!existsSync(join(s.state, "runs")), "no run directory without a complete plan");
});

test("main maps T3 errors to friendly messages and exit codes", async () => {
  // Task 21: an error panel (title = what happened, the error's own detail, what to do, a command); exit codes unchanged.
  const cases: [Error, number, RegExp[]][] = [
    [new T3Incompatible("9.9.9", "too new"), 4, [/T3 Code answered in a way t3sm does not know/, /too new/]],
    [new T3AuthError("no token", { hint: "run t3 auth login" }), 1, [/T3 Code refused t3sm's sign-in/, /no token run t3 auth login/]],
    [new RpcClosed(), 3, [/Lost contact with T3 Code/, /connection to T3 Code closed/, /[›>] t3sm doctor/]],
    [new RpcTimeout("orchestration.x", 5000), 3, [/Lost contact with T3 Code/]],
    [new T3HttpError("GET /x", 500), 1, [/T3 Code rejected the request/, /GET \/x returned HTTP 500/]],
    [new RpcError("orchestration.x", { _tag: "Bad" }), 1, [/T3 Code rejected the request/]],
    [new Error("boom"), 1, [/Unexpected error/, /boom/, /[›>] t3sm doctor/]],
  ];
  for (const [err, exp, msgs] of cases) {
    const s = setup();
    const code = await withPlan({ connect: async () => { throw err; } }, () => main(["plan"], s.io));
    assert.equal(code, exp, err.name);
    for (const msg of msgs) assert.match(s.err().replace(/\s*[|│]\s*\n\s*[|│]\s*/g, " "), msg, err.name);
    assert.match(s.err(), /What to do: /, err.name);
  }
});

test("per-command help: t3sm <cmd> --help and t3sm -h <cmd>", async () => {
  for (const argv of [["scan", "--help"], ["-h", "scan"], ["scan", "-h"]]) {
    const s = setup();
    assert.equal(await main(argv, s.io), 0);
    assert.match(s.out(), /^Usage: t3sm scan \[--json\]/);
  }
  const s = setup();
  assert.equal(await main(["plan", "--help"], s.io), 0);
  assert.match(s.out(), /^Usage: t3sm plan .*--allow-untested/);
  const u = setup();
  assert.equal(await main(["scan", "--x"], u.io), 2);
  assert.match(u.err(), /t3sm scan --help/);
});

test("plan rejects unknown options with exit 2", async () => {
  const s = setup();
  assert.equal(await planCommand(["--nope"], s.io, { home: s.home }), 2);
});

test("scan and plan read a config whose account home is written with ~ (expanded once at load)", async () => {
  const s = setup();
  const { writeFileSync, utimesSync } = await import("node:fs");
  const proj = join(s.home, ".claude", "projects", "C--work-demo");
  mkdirSync(proj, { recursive: true });
  mkdirSync(s.state, { recursive: true });
  const id = "11111111-1111-4111-8111-111111111111";
  const work = join(s.home, "work", "demo").replaceAll("\\", "/");
  const f = join(proj, `${id}.jsonl`);
  writeFileSync(f, JSON.stringify({ parentUuid: null, type: "user", message: { role: "user", content: "hi" }, uuid: "a", timestamp: "2026-01-01T00:00:00Z", cwd: work, sessionId: id }) + "\n");
  const old = (Date.now() - 40 * 86400000) / 1000;
  utimesSync(f, old, old);
  // The test home lives under os.tmpdir(): its folders are temp ones, imported once that question is answered.
  const cfgText = JSON.stringify({ version: 1, accounts: [{ id: "claudeAgent", home: "~/.claude", displayName: "Claude", accentColor: null }], defaultAccount: "claudeAgent",
    organize: { decided: ["temp"], folders: { temp: "import" } } });
  writeFileSync(join(s.state, "config.json"), cfgText);
  assert.equal(await scanCommand([], s.io, { home: s.home }), 0);
  assert.match(s.out(), /Claude Code\s+Claude\s+1\s+0/, "the session under ~/.claude is found (its account by display name)");
  const closed = { n: 0 };
  assert.equal(await planCommand(["--json"], s.io, { home: s.home, connect: async () => fakeApi(closed), now: () => Date.now() }), 0, s.err());
  const plan = JSON.parse(s.out().slice(s.out().indexOf("{")));
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].session.accountId, "claudeAgent");
  assert.equal(plan.items[0].action.kind, "import");
  assert.equal(readFileSync(join(s.state, "config.json"), "utf8"), cfgText, "the user's config file is untouched");
});

test("plan: T3's default instance reading another home than the config's ~/.claude account (custom id) is InstanceHomeDrift (exit 2); an implicit one is planned for pinning", async () => {
  const s = setup();
  const { writeFileSync } = await import("node:fs");
  mkdirSync(s.state, { recursive: true });
  writeFileSync(join(s.state, "config.json"), JSON.stringify({ version: 1, accounts: [{ id: "personal", home: "~/.claude", displayName: "Me", accentColor: null }], defaultAccount: "personal" }));
  const api = (homePath: string | null): T3Api => ({
    ...fakeApi({ n: 0 }),
    providerInstances: async () => [{ instanceId: "claudeAgent", driver: "claudeAgent", homePath, displayName: "Claude", accentColor: null, email: null, authStatus: null, enabled: true, availability: "available" }],
    getConfig: async () => ({ settings: { providerInstances: {} }, providers: [] }),
  }) as unknown as T3Api;
  const { InstanceHomeDrift } = await import("../../src/ops/accounts.ts");
  const { describeError } = await import("../../src/cli/errors.ts");
  const drift = await planCommand([], s.io, { home: s.home, adapters: [adapter([])], connect: async () => api(join(s.home, ".claude-org")), now: () => Date.now() }).catch((e: unknown) => e);
  assert.ok(drift instanceof InstanceHomeDrift, String(drift));
  assert.equal(describeError(drift).code, 2);
  assert.ok(!existsSync(join(s.state, "runs")), "no plan written");
  assert.equal(await planCommand(["--json"], s.io, { home: s.home, adapters: [adapter([])], connect: async () => api(join(s.home, ".claude")), now: () => Date.now() }), 0, s.err());
  const plan = JSON.parse(s.out().slice(s.out().indexOf("{")));
  assert.deepEqual(plan.pinDefault, { instanceId: "claudeAgent", homePath: join(s.home, ".claude").replaceAll("\\", "/") });
});

test("scan and plan warn in one line when a run holds the lock or left file times bumped (read anyway)", async () => {
  const s = setup();
  const { writeFileSync } = await import("node:fs");
  const { hostname } = await import("node:os");
  const NOTE = /a t3sm run is in progress or was interrupted; results may show sessions as active — run `t3sm doctor`/;
  assert.equal(await scanCommand([], s.io, { home: s.home, adapters: [adapter([])] }), 0);
  assert.doesNotMatch(s.err(), NOTE);
  mkdirSync(s.state, { recursive: true });
  writeFileSync(join(s.state, "lock"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), hostname: hostname() }));
  assert.equal(await scanCommand([], s.io, { home: s.home, adapters: [adapter([])] }), 0);
  assert.equal(s.err().split("\n").filter((l) => NOTE.test(l)).length, 1);
  const { rmSync } = await import("node:fs");
  rmSync(join(s.state, "lock"));
  writeFileSync(join(s.state, "journal.jsonl"), JSON.stringify({ t: "mtime-bump", runId: "r1", files: [{ path: join(s.home, "x.jsonl"), atimeMs: 1, mtimeMs: 1, targetMtimeMs: 2 }] }) + "\n");
  assert.equal(await planCommand([], s.io, { home: s.home, adapters: [adapter([])], connect: async () => fakeApi({ n: 0 }), now: () => Date.now() }), 0);
  assert.equal(s.err().split("\n").filter((l) => NOTE.test(l)).length, 2, "plan warns too");
});

test("scan and plan help say what they write", async () => {
  const s = setup();
  await main(["scan", "--help"], s.io);
  await main(["plan", "--help"], s.io);
  assert.match(s.out(), /discovery cache/);
  assert.match(s.out(), /config\.json/);
  assert.doesNotMatch(s.out(), /writes nothing/);
});

test("plan: the General folder follows the language (the assistant's or --lang, else config.json's, else the system's)", async () => {
  const run = async (language: string | null, lang?: "en" | "pt", env: NodeJS.ProcessEnv = { LANG: "en_US.UTF-8" }, ioLang?: "en" | "pt"): Promise<string[]> => {
    const s = setup();
    Object.assign(s.io.env, env);
    if (ioLang) s.io.lang = ioLang;
    mkdirSync(s.state, { recursive: true });
    writeFileSync(join(s.state, "config.json"), JSON.stringify({
      version: 1, accounts: [{ id: "claudeAgent", home: "~/.claude", displayName: "Claude", accentColor: null }], defaultAccount: "claudeAgent",
      routes: [], ...(language ? { language } : {}), organize: { decided: ["home"] },
    }));
    const home = s.home.replaceAll("\\", "/");
    const deps: PlanDeps = { home: s.home, adapters: [adapter([sess({ cwd: home })])], connect: async () => fakeApi({ n: 0 }), now: () => Date.now(), ...(lang ? { lang } : {}) };
    assert.equal(await planCommand(["--json"], s.io, deps), 0, s.err());
    const plan = JSON.parse(s.out());
    return plan.projectsToCreate.map((p: { title: string }) => p.title);
  };
  assert.deepEqual(await run(null, "pt"), ["Geral"], "the assistant's language");
  assert.deepEqual(await run("pt"), ["Geral"], "config.json's language");
  assert.deepEqual(await run(null), ["General"], "an English system");
  assert.deepEqual(await run(null, undefined, { LANG: "pt_PT.UTF-8" }), ["Geral"], "a Portuguese system (no language in config.json)");
  assert.deepEqual(await run("en", undefined, { LANG: "pt_PT.UTF-8" }), ["General"], "config.json beats the system");
  assert.deepEqual(await run("en", undefined, {}, "pt"), ["Geral"], "main's language (--lang) beats config.json");
  assert.deepEqual(await run("pt", "en"), ["General"], "the explicit language wins");
});

test("plan --json masks an email-shaped display name of an instance to create (plan.json keeps the file as written)", async () => {
  const { planForJson } = await import("../../src/cli/commands/plan.ts");
  const plan = { instancesToCreate: [{ id: "org", driver: "claudeAgent", displayName: "demouser@example.com", accentColor: null, homePath: "C:/h/.claude-org", environment: [] }], items: [] } as never;
  const out = JSON.stringify(planForJson(plan));
  assert.match(out, /"displayName":"d\*\*\*@example\.com"/);
  assert.doesNotMatch(out, /demouser/);
  assert.equal((plan as { instancesToCreate: { displayName: string }[] }).instancesToCreate[0]!.displayName, "demouser@example.com", "a copy: the plan itself is unchanged");
});

test("plan records the copies T3 Code did not take, without a path; a thread holding the copy takes it off", async () => {
  const { newRunId } = await import("../../src/core/journal.ts");
  const DAY = 86_400_000;
  const run = async (threads: unknown[]): Promise<{ s: ReturnType<typeof setup>; json: { refusedCopies: unknown }; file: { refusedCopies: unknown }; copyId: string; runId: string }> => {
    const s = setup();
    const now = Date.now();
    const runId = newRunId(new Date(now - 2 * DAY - 3_600_000));
    const copyId = "11111111-2222-4333-8444-555555555555";
    const copy = join(s.home, ".claude", "projects", "C--work-demo", `${copyId}.jsonl`);
    mkdirSync(join(s.home, ".claude", "projects", "C--work-demo"), { recursive: true });
    writeFileSync(copy, `{"type":"user","sessionId":"${copyId}","message":{"role":"user","content":"hi"}}\n`);
    mkdirSync(s.state, { recursive: true });
    const journal = [
      { t: "run-start", runId, at: new Date(now - 2 * DAY - 3_600_000).toISOString(), command: `apply ${runId}` },
      { t: "file-written", runId, path: copy, sha256: "0".repeat(64), mtimeMs: now - 3 * DAY, source: { harness: "opencode", nativeId: "ses_demo1", updatedAt: new Date(now - 3 * DAY).toISOString(), messageCount: 4 } },
      { t: "run-end", runId, at: new Date(now - 2 * DAY).toISOString(), status: "ok" },
    ];
    writeFileSync(join(s.state, "journal.jsonl"), journal.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const work = join(s.home, "work", "demo").replaceAll("\\", "/");
    const source = { ...sess({ harness: "opencode", nativeId: "ses_demo1", accountId: null, cwd: work }), mode: "convert" as const, cwdOffsetBytes: 0 };
    const api = { ...fakeApi({ n: 0 }), listThreads: async () => threads } as unknown as T3Api;
    assert.equal(await planCommand(["--json"], s.io, { home: s.home, adapters: [adapter([source])], connect: async () => api, now: () => now }), 0, s.err());
    const json = JSON.parse(s.out().slice(s.out().indexOf("{")));
    const dir = join(s.state, "runs", readdirSync(join(s.state, "runs"))[0]!);
    const file = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"));
    return { s, json, file, copyId, runId };
  };
  const r = await run([]);
  const want = { copies: [{ harness: "opencode", nativeId: "ses_demo1", folder: "demo", copyId: r.copyId, runId: r.runId }], unread: 0 };
  assert.deepEqual(r.json.refusedCopies, want);
  assert.deepEqual(r.file.refusedCopies, want, "plan.json keeps it");
  const text = JSON.stringify(r.file.refusedCopies);
  assert.ok(!text.includes(r.s.home) && !text.includes(r.s.home.replaceAll("\\", "/")), text);
  assert.doesNotMatch(text, /[\\/]/, "no path separator");

  const held = await run([{ id: "import:claudeAgent:11111111-2222-4333-8444-555555555555", projectId: "p1", instanceId: "claudeAgent", archived: false, title: "t" }]);
  assert.deepEqual(held.json.refusedCopies, { copies: [], unread: 0 });
});

test("a plan whose refused-copies check fails still succeeds: no refusedCopies, one warning", async () => {
  const { newRunId } = await import("../../src/core/journal.ts");
  const { freshPlan } = await import("../../src/cli/commands/plan.ts");
  const DAY = 86_400_000;
  const s = setup();
  const now = Date.now();
  const runId = newRunId(new Date(now - 2 * DAY - 3_600_000));
  const copy = join(s.home, ".claude", "projects", "C--work-demo", "11111111-2222-4333-8444-555555555555.jsonl");
  mkdirSync(s.state, { recursive: true });
  const journal = [
    { t: "run-start", runId, at: new Date(now - 2 * DAY - 3_600_000).toISOString(), command: `apply ${runId}` },
    { t: "file-written", runId, path: copy, sha256: "0".repeat(64), mtimeMs: now - 3 * DAY, source: { harness: "opencode", nativeId: "ses_demo1", updatedAt: new Date(now - 3 * DAY).toISOString(), messageCount: 4 } },
    { t: "run-end", runId, at: new Date(now - 2 * DAY).toISOString(), status: "ok" },
  ];
  writeFileSync(join(s.state, "journal.jsonl"), journal.map((e) => JSON.stringify(e)).join("\n") + "\n");
  let asked = 0;
  const fp = await freshPlan(fakeApi({ n: 0 }), {
    home: s.home, env: s.io.env, now: () => now, adapters: [adapter([])], missingConfig: "memory", platform: "win32",
    fileExists: async () => { asked++; throw new Error("synthetic stat failure"); }, sessions: { save: false },
  });
  assert.equal(asked, 1, "the copy was looked for");
  assert.equal(Object.hasOwn(fp.plan, "refusedCopies"), false);
  assert.deepEqual(fp.plan.warnings, ["t3sm could not check which copies it wrote T3 Code did not take; `t3sm doctor` checks them."]);
});

test("plan --html also writes plan.html next to plan.md and names it; without --html there is none", async () => {
  const s = setup();
  const deps: PlanDeps = { home: s.home, adapters: [adapter([sess({ cwd: join(s.home, "work", "demo").replaceAll("\\", "/") })])], connect: async () => fakeApi({ n: 0 }), now: () => Date.now() };
  assert.equal(await planCommand([], s.io, deps), 0, s.err());
  const first = readdirSync(join(s.state, "runs"));
  assert.ok(!existsSync(join(s.state, "runs", first[0]!, "plan.html")), "no plan.html without --html");
  assert.doesNotMatch(s.out(), /plan\.html/);

  const h = setup();
  const hdeps: PlanDeps = { ...deps, home: h.home, adapters: [adapter([sess({ cwd: join(h.home, "work", "demo").replaceAll("\\", "/") })])] };
  assert.equal(await planCommand(["--html"], h.io, hdeps), 0, h.err());
  const dir = join(h.state, "runs", readdirSync(join(h.state, "runs"))[0]!);
  const html = readFileSync(join(dir, "plan.html"), "utf8");
  assert.match(html, /^<!doctype html>/);
  assert.ok(existsSync(join(dir, "plan.json")) && existsSync(join(dir, "plan.md")));
  assert.ok(h.out().replace(/\r?\n/g, "").includes(join(dir, "plan.html")), h.out());
  assert.match(h.out(), /HTML report:/);
  assert.ok(!html.includes(h.home.replaceAll("\\", "/")), "home shown as ~");
});

test("plan --demo shows a synthetic plan and touches nothing: no state folder, no T3 Code, no discovery", async () => {
  const s = setup();
  let connected = 0;
  let discovered = 0;
  const deps: PlanDeps = {
    home: s.home,
    connect: async () => { connected++; throw new Error("must not connect"); },
    adapters: [{ ...adapter([]), discover: async function* () { discovered++; } } as SourceAdapter],
  };
  assert.equal(await planCommand(["--demo"], s.io, deps), 0);
  assert.equal(connected, 0);
  assert.equal(discovered, 0);
  assert.equal(existsSync(s.state), false, "the state folder is never created");
  const out = s.out();
  assert.match(out, /synthetic/i);
  assert.match(out, /406/);
  assert.match(out, /t3sm plan\b/);
  assert.doesNotMatch(out, /Full report:/);
  assert.doesNotMatch(out, /t3sm apply/);
});

test("plan --demo speaks Portuguese and refuses to mix with --json or --html", async () => {
  const s = setup();
  s.io.lang = "pt";
  assert.equal(await planCommand(["--demo"], s.io, { home: s.home }), 0);
  assert.match(s.out(), /fictícios/);
  for (const other of ["--json", "--html"]) {
    const t = setup();
    assert.equal(await planCommand(["--demo", other], t.io, { home: t.home }), 2);
    assert.match(t.err(), /--demo/);
  }
});
