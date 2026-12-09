import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { commandModules, commands, main, type Io } from "../../src/cli/main.ts";
import { benchEnv } from "../../scripts/benchCorpus.js";
import { COMMAND_EXPORTS } from "./commandTable.ts";
import { tempDir } from "../tempDir.ts";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
const REPO = fileURLToPath(new URL("../../", import.meta.url));

function fakeIo() {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (s) => void out.push(s),
    stderr: (s) => void err.push(s),
    isTTY: false,
    prompt: async () => "",
    // English pinned: the OS locale must not leak in; a scratch state folder (main reads config.json "language").
    env: { LANG: "en_US.UTF-8", T3SM_HOME: tempDir("t3sm-main-") },
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

test("--version prints the package version", async () => {
  const f = fakeIo();
  assert.equal(await main(["--version"], f.io), 0);
  assert.equal(f.out(), `${pkg.version}\n`);
});

test("-v is an alias of --version", async () => {
  const f = fakeIo();
  assert.equal(await main(["-v"], f.io), 0);
  assert.equal(f.out(), `${pkg.version}\n`);
});

test("--help prints usage and exits 0", async () => {
  const f = fakeIo();
  assert.equal(await main(["--help"], f.io), 0);
  assert.match(f.out(), /Usage: t3sm/);
});

test("status --help: the JSON keys line up in one column", async () => {
  const f = fakeIo();
  assert.equal(await main(["status", "--help"], f.io), 0);
  const cols = f.out().split("\n").filter((l) => /^ {13}(version|ran|needsAttention|waiting|heldRehome|decisionsPending|pendingImports|lastSync|nextSync|watcher|lastOrganize|plugin|t3Code) /.test(l)).map((l) => /^ {13}\S+ +/.exec(l)![0].length);
  assert.equal(cols.length, 13);
  assert.equal(new Set(cols).size, 1, `misaligned columns: ${cols}`);
});

test("no arguments prints usage and exits 0", async () => {
  const f = fakeIo();
  assert.equal(await main([], f.io), 0);
  assert.match(f.out(), /Usage: t3sm/);
  // The command descriptions line up in one column.
  const cols = f.out().split("\n").filter((l) => /^  t3sm (status|sync|schedule|merge) /.test(l)).map((l) => /^  t3sm \S+ +/.exec(l)![0].length);
  assert.equal(cols.length, 4);
  assert.equal(new Set(cols).size, 1, `misaligned columns: ${cols}`);
});

test("unknown command exits 2", async () => {
  const f = fakeIo();
  assert.equal(await main(["nope"], f.io), 2);
  assert.match(f.err(), /Unknown command: nope/);
  assert.equal(f.out(), "");
});

test("unknown top-level flag exits 2 with a hint", async () => {
  const f = fakeIo();
  assert.equal(await main(["--bogus"], f.io), 2);
  assert.match(f.err(), /Unknown option: --bogus\. Run t3sm --help\./);
});

test("an invalid --lang is worded in the language the environment or config.json gives, English by default", async () => {
  const pt = fakeIo();
  pt.io.env = { ...pt.io.env, T3SM_LANG: "pt" };
  assert.equal(await main(["status", "--lang", "fr"], pt.io), 2);
  assert.equal(pt.err(), "O --lang tem de ser en ou pt. Corre t3sm --help.\n");
  const en = fakeIo();
  assert.equal(await main(["status", "--lang", "fr"], en.io), 2);
  assert.equal(en.err(), "--lang must be en or pt. Run `t3sm --help`.\n");
});

test("usage errors, refusals and the missing plan speak the user's language (--lang pt), without Markdown backticks", async () => {
  const f = fakeIo();
  assert.equal(await main(["--lang", "pt", "--bogus"], f.io), 2);
  assert.equal(f.err(), "Opção desconhecida: --bogus. Corre t3sm --help.\n");
  const g = fakeIo();
  assert.equal(await main(["nope", "--lang", "pt"], g.io), 2);
  assert.equal(g.err(), "Comando desconhecido: nope. Corre t3sm --help.\n");
  const h = fakeIo();
  assert.equal(await main(["apply", "--bogus", "--lang", "pt"], h.io), 2);
  assert.equal(h.err(), "Opção desconhecida: --bogus. Corre t3sm apply --help.\n");
  const k = fakeIo();
  assert.equal(await main(["apply", "--lang", "pt"], k.io), 2);
  assert.equal(k.err(), "Recuso mudar o T3 Code sem confirmação: passa --yes (sem terminal).\n");
  const d = fakeIo();
  assert.equal(await main(["organize", "--dry-run", "--yes", "--lang", "pt"], d.io), 2);
  assert.equal(d.err(), "Usa --dry-run ou --yes, não os dois.\n");
  const { renderError } = await import("../../src/cli/errors.ts");
  const { NoPlanError } = await import("../../src/core/config.ts");
  const { makeCliUi } = await import("../../src/i18n/cli.ts");
  const panel = renderError(new NoPlanError(), makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 80 }, "pt"), "win32").join("\n");
  assert.match(panel, /Ainda não há plano/);
  assert.match(panel, /Corre primeiro t3sm plan/);
  assert.doesNotMatch(panel, /No plan found|`/);
});

test("unknown command message points at --help", async () => {
  const f = fakeIo();
  assert.equal(await main(["nope"], f.io), 2);
  assert.match(f.err(), /Run t3sm --help\./);
});

test("B9: T3 unreachable mid-run exits 3 for both transports; an unexpected error is redacted (home as ~, no token)", async () => {
  const { describeError } = await import("../../src/cli/errors.ts");
  const { RpcClosed, RpcTimeout, T3HttpError } = await import("../../src/t3/errors.ts");
  const { homedir } = await import("node:os");
  assert.equal(describeError(new T3HttpError("GET /api/orchestration/shell", null, { message: "could not reach T3Code (refused, reset or redirected)" })).code, 3);
  assert.equal(describeError(new RpcClosed()).code, 3);
  assert.equal(describeError(new RpcTimeout("agentSessions.scan", 120_000)).code, 3);
  assert.equal(describeError(new T3HttpError("GET /api/projects", 500)).code, 1, "an answer with an error is not 'unreachable'");
  const secret = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8";
  const d = describeError(new Error(`EACCES: permission denied, open '${homedir()}\\x\\y.json' Bearer ${secret}`));
  assert.equal(d.code, 1);
  assert.ok(!d.message.includes(homedir()), d.message);
  assert.ok(!d.message.includes(secret), d.message);
  assert.match(d.message, /^Unexpected error: EACCES/);
});

test("a config error names config.json with the home folder as ~, in the panel and in the one-line message (--quiet, the scheduler's log)", async () => {
  const { describeError, errorParts } = await import("../../src/cli/errors.ts");
  const { ConfigError } = await import("../../src/core/config.ts");
  const { homedir } = await import("node:os");
  const file = join(homedir(), ".t3code-session-manager", "config.json");
  const e = new ConfigError(`${file}: invalid JSON (Unexpected end of JSON input). Fix the file, or delete it to regenerate defaults with \`t3sm accounts --init\`.`);
  const shown = join("~", ".t3code-session-manager", "config.json");
  for (const [what, text] of [["describeError", describeError(e).message], ["the panel's detail", errorParts(e).detail ?? ""]] as const) {
    assert.ok(!text.includes(homedir()), `${what}: ${text}`);
    assert.ok(text.startsWith(`${shown}: invalid JSON`), `${what} still names the file: ${text}`);
  }
  assert.equal(describeError(e).code, 2);
  assert.equal(errorParts(e).title, "error.config.title");
});

/**
 * Runs bin/t3sm.mjs in a child with a load hook that records every file Node loads, in a scratch home and state folder
 * (benchEnv: no CLAUDE_CONFIG_DIR, HOME, USERPROFILE and T3SM_HOME in a temp folder). `files`: the loaded files under
 * the repository, relative to it, with forward slashes.
 */
function loadedBy(args: string[]): { status: number | null; stdout: string; stderr: string; files: string[] } {
  const dir = tempDir("t3sm-load-");
  const log = join(dir, "loaded.txt");
  const hook = join(dir, "hook.mjs");
  writeFileSync(log, "");
  writeFileSync(hook, [
    `import { registerHooks } from "node:module";`,
    `import { appendFileSync } from "node:fs";`,
    `registerHooks({ load(url, context, nextLoad) {`,
    `  if (url.startsWith("file:")) appendFileSync(${JSON.stringify(log)}, url + "\\n");`,
    `  return nextLoad(url, context);`,
    `} });`,
  ].join("\n"));
  const home = join(dir, "home");
  mkdirSync(home);
  const env = benchEnv(process.env, { home, state: join(dir, "state"), platform: process.platform });
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(hook).href, join(REPO, "bin", "t3sm.mjs"), ...args], {
    encoding: "utf8", env, timeout: 60_000, windowsHide: true,
  });
  const files = readFileSync(log, "utf8").split("\n").filter((u) => u !== "")
    .map((u) => relative(REPO, fileURLToPath(u)).replace(/\\/g, "/"))
    .filter((f) => !f.startsWith(".."));
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, files };
}

const commandFiles = (files: string[]) => files.filter((f) => f.startsWith("src/cli/commands/"));

test("--version loads no command, no catalogue, no help text and not the error panel", () => {
  const r = loadedBy(["--version"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${pkg.version}\n`);
  assert.ok(r.files.includes("src/cli/main.ts"), `the hook saw the loads: ${r.files.join(", ")}`);
  const heavy = r.files.filter((f) => /^src\/cli\/commands\/|^src\/i18n\/messages\.|^src\/assistant\/messages\.|^src\/cli\/help\.[a-z]+\.ts$|^src\/cli\/errors\.ts$/.test(f));
  assert.deepEqual(heavy, []);
});

test("--help, --lang pt --help and <command> --help load no command module", () => {
  for (const args of [["--help"], ["--lang", "pt", "--help"], ["scan", "--help"]]) {
    const r = loadedBy(args);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stdout, args[0] === "--lang" ? /Uso: t3sm/ : /t3sm/);
    assert.deepEqual(commandFiles(r.files), [], args.join(" "));
  }
});

test("help <topic> loads the help command and no other command module; an unknown command loads none", () => {
  const h = loadedBy(["help", "tidy", "--lang", "pt"]);
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /tidy/);
  assert.deepEqual(commandFiles(h.files), ["src/cli/commands/help.ts"]);
  const u = loadedBy(["nosuch"]);
  assert.equal(u.status, 2);
  assert.equal(u.stderr, "Unknown command: nosuch. Run t3sm --help.\n");
  assert.equal(u.stdout, "");
  assert.deepEqual(commandFiles(u.files), []);
});

type Loaders = Record<string, () => Promise<unknown>>;
const loaders = commandModules as unknown as Loaders;

test("every command name loads its own file under src/cli/commands/, which exports the handler the dispatch calls", async () => {
  const names = Object.keys(COMMAND_EXPORTS).sort();
  assert.deepEqual(Object.keys(commands).sort(), names);
  assert.deepEqual(Object.keys(commandModules).sort(), names);
  for (const name of names) {
    const { file, exportName } = COMMAND_EXPORTS[name]!;
    const mod = (await loaders[name]!()) as Record<string, unknown>;
    assert.equal(mod, await import(`../../src/cli/commands/${file}.ts`), `${name} loads commands/${file}.ts`);
    assert.equal(typeof mod[exportName], "function", `${name}: ${file}.ts exports ${exportName}`);
  }
});

test("each command's handler gets the arguments after its name, from the module its loader returns (start also gets main)", async () => {
  for (const [name, { exportName }] of Object.entries(COMMAND_EXPORTS)) {
    const calls: unknown[][] = [];
    const spy = async (...a: unknown[]) => { calls.push(a); return 7; };
    const saved = loaders[name]!;
    loaders[name] = async () => ({ [exportName]: spy });
    try {
      const f = fakeIo();
      assert.equal(await main([name, "x"], f.io), 7, `${name}: ${f.err()}`);
    } finally { loaders[name] = saved; }
    assert.equal(calls.length, 1, name);
    assert.deepEqual(calls[0]![0], ["x"], name);
    assert.equal(typeof (calls[0]![1] as Io).stdout, "function", `${name}: an Io`);
    if (name === "start") assert.deepEqual(calls[0]![2], { main });
    else assert.equal(calls[0]!.length, 2, name);
  }
});

test("a command module that fails to load: the error panel, exit 1, the home folder as ~ in path and file URL form", async () => {
  const home = join(tempDir("t3sm-home-"), "João Silva");
  mkdirSync(home);
  const saved = { HOME: process.env["HOME"], USERPROFILE: process.env["USERPROFILE"] };
  const orig = loaders["status"]!;
  try {
    process.env["HOME"] = home;
    process.env["USERPROFILE"] = home;
    assert.equal(homedir(), home);
    const encoded = pathToFileURL(home).pathname;
    assert.notEqual(encoded.replace(/^\/(?=[A-Za-z]:)/, ""), home.replaceAll("\\", "/"), "the URL form differs from the path form");
    const cases = [
      new Error(`Cannot find module '${join(homedir(), "x", "y.js")}'`),
      new Error(`Cannot find module '${pathToFileURL(join(homedir(), "a b", "ção.js")).href}' imported from somewhere`),
    ];
    const { errorParts } = await import("../../src/cli/errors.ts");
    for (const e of cases) {
      loaders["status"] = () => Promise.reject(e);
      const f = fakeIo();
      f.io.caps = { color: 0, unicode: true, isTTY: false, columns: 500 }; // nothing wraps: a path cannot hide across lines
      assert.equal(await main(["status"], f.io), 1);
      assert.equal(f.out(), "");
      const detail = errorParts(e).detail ?? "";
      for (const [what, text] of [["the panel", f.err()], ["the detail", detail]] as const) {
        assert.match(text, /Cannot find module '~[\\/]/, `${what}: ${text}`);
        for (const form of [home, home.replaceAll("\\", "/"), encoded, "João", "Jo%C3%A3o"]) {
          assert.ok(!text.includes(form), `${what} shows ${form}: ${text}`);
        }
      }
      assert.match(f.err(), /Unexpected error/);
    }
  } finally {
    loaders["status"] = orig;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("the global options (--lang, --no-color) are documented once and shown by the usage and every command's help", async () => {
  const u = fakeIo();
  await main(["--help"], u.io);
  assert.match(u.out(), /Global options \(every command\):\n  --lang en\|pt +.*\n(?: +.*\n)*  --no-color +/);
  for (const c of ["status", "plan", "apply", "start", "organize", "sync"]) {
    const h = fakeIo();
    assert.equal(await main([c, "--help"], h.io), 0);
    assert.equal(h.out().split("Global options (every command):").length, 2, `${c}: the section once`);
  }
});
