import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, rewriteImports } from "../../scripts/build.js";
import { benchEnv } from "../../scripts/benchCorpus.js";
import { COMMAND_EXPORTS } from "../cli/commandTable.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string };

function files(dir: string, ext: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p, ext) : p.endsWith(ext) ? [p] : [];
  });
}

test("rewriteImports: relative .ts specifiers become .js; packages, node: and plain strings stay", () => {
  const src = [
    `import { a } from "./a.ts";`,
    `import type { T } from "../types.ts";`,
    `export * from "../b.ts";`,
    `export { c } from './c.ts';`,
    `import "./side.ts";`,
    `const d = await import("./d.ts");`,
    `import { readFile } from "node:fs/promises";`,
    `const label = "./not-an-import.ts";`,
  ].join("\n");
  const out = rewriteImports(src);
  assert.match(out, /from "\.\/a\.js"/);
  assert.match(out, /from "\.\.\/types\.js"/);
  assert.match(out, /from "\.\.\/b\.js"/);
  assert.match(out, /from '\.\/c\.js'/);
  assert.match(out, /import "\.\/side\.js"/);
  assert.match(out, /import\("\.\/d\.js"\)/);
  assert.match(out, /from "node:fs\/promises"/);
  assert.match(out, /"\.\/not-an-import\.ts"/);
});

test("build: every src/*.ts becomes a .js with no TypeScript and no .ts import left, without the typescript package", (t) => {
  const out = mkdtempSync(join(tmpdir(), "t3sm-build-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  build(join(REPO, "src"), out);
  const want = files(join(REPO, "src"), ".ts").map((f) => relative(join(REPO, "src"), f).replace(/\.ts$/, ".js")).sort();
  const got = files(out, ".js").map((f) => relative(out, f)).sort();
  assert.deepEqual(got, want);
  for (const f of files(out, ".js")) {
    const js = readFileSync(f, "utf8");
    assert.doesNotMatch(js, /(from\s*|import\s*\(\s*|import\s+)["']\.{1,2}\/[^"']+\.ts["']/, `${f}: a relative .ts import is left`);
  }
});

test("build output runs as an installed package (under node_modules, where Node will not strip types), from a path with a space and accents", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "t3sm-build-pkg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // An npm prefix under a folder with a space and non-ASCII characters: every lazy import() resolves against its URL.
  const pkgDir = join(root, "João pkg", "node_modules", "t3code-session-manager");
  mkdirSync(pkgDir, { recursive: true });
  // File by file, never cpSync: on the Windows runner (a non-UTF-8 code page), Node 22's cpSync into this accented
  // folder left bin/t3sm.mjs missing, while Node 24 and 26 copied it.
  mkdirSync(join(pkgDir, "bin"));
  for (const name of readdirSync(join(REPO, "bin"))) copyFileSync(join(REPO, "bin", name), join(pkgDir, "bin", name));
  copyFileSync(join(REPO, "package.json"), join(pkgDir, "package.json"));
  copyFileSync(join(REPO, "CHANGELOG.md"), join(pkgDir, "CHANGELOG.md"));
  build(join(REPO, "src"), join(pkgDir, "dist"));
  // A scratch home and state folder (benchEnv: no CLAUDE_CONFIG_DIR, HOME, USERPROFILE and T3SM_HOME under root).
  const home = join(root, "home");
  mkdirSync(home);
  const env = benchEnv(process.env, { home, state: join(root, "state"), platform: process.platform });
  const run = (args: string[]) => spawnSync(process.execPath, [join(pkgDir, "bin", "t3sm.mjs"), ...args], {
    encoding: "utf8", timeout: 30_000, env, windowsHide: true,
  });
  const v = run(["--version"]);
  assert.equal(v.status, 0, v.stderr);
  assert.equal(v.stdout, `${pkg.version}\n`);
  const h = run(["--help", "--lang", "en"]);
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /t3sm update/);
  const sh = run(["scan", "--help", "--lang", "pt"]);
  assert.equal(sh.status, 0, sh.stderr);
  assert.match(sh.stdout, /Uso: t3sm scan/);
  // Commands that need no network (`update --dry-run` looks up the releases): the package reads its own files.
  const c = run(["changelog", "--since", "0.2.0", "--lang", "en"]);
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stdout, /^\[0\.2\.1\]/m);
  const u = run(["update", "--auto", "off", "--dry-run", "--lang", "en"]);
  assert.equal(u.status, 0, u.stderr);
  assert.match(u.stdout, /Would turn automatic updates off/);
  // The help topics ship in dist/help, in both languages.
  const help = run(["help", "not-imported", "--lang", "en"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /t3sm apply/);
  const pt = run(["help", "held", "--lang", "pt"]);
  assert.equal(pt.status, 0, pt.stderr);
  assert.match(pt.stdout, /projeto/);
  const unknown = run(["nosuch"]);
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stderr, "Unknown command: nosuch. Run t3sm --help.\n");
  // status reads the scratch state folder (nothing there yet) and answers in JSON.
  const st = run(["status", "--json"]);
  assert.equal(st.status, 0, st.stderr);
  assert.equal((JSON.parse(st.stdout) as { ran: boolean }).ran, false);
  // sync loads its whole module graph before it finds no T3 Code in the scratch home: never a missing module.
  const sy = run(["sync", "--dry-run", "--lang", "en"]);
  assert.doesNotMatch(sy.stderr, /ERR_MODULE_NOT_FOUND|Cannot find module/);
  assert.equal(sy.status, 3, sy.stderr);
  // Every command module of dist/ imports, through the dispatch's own (rewritten) import() and by file.
  const dist = join(pkgDir, "dist");
  const mainJs = (await import(pathToFileURL(join(dist, "cli", "main.js")).href)) as { commandModules: Record<string, () => Promise<Record<string, unknown>>> };
  assert.deepEqual(Object.keys(mainJs.commandModules).sort(), Object.keys(COMMAND_EXPORTS).sort());
  for (const [name, { file, exportName }] of Object.entries(COMMAND_EXPORTS)) {
    const mod = await mainJs.commandModules[name]!();
    assert.equal(typeof mod[exportName], "function", `dist: ${name} -> ${file}.js exports ${exportName}`);
    assert.equal(mod, await import(pathToFileURL(join(dist, "cli", "commands", `${file}.js`)).href), `dist: ${name} loads commands/${file}.js`);
  }
  for (const f of files(join(dist, "cli", "commands"), ".js")) {
    const mod = (await import(pathToFileURL(f).href)) as Record<string, unknown>;
    assert.ok(Object.values(mod).some((x) => typeof x === "function"), `${relative(dist, f)} imports and exports a function`);
  }
});

test("build copies docs/help into dist/help (every topic, English and Portuguese)", (t) => {
  const out = mkdtempSync(join(tmpdir(), "t3sm-build-help-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  build(join(REPO, "src"), out);
  const want = readdirSync(join(REPO, "docs", "help")).filter((f) => f.endsWith(".md")).sort();
  assert.ok(want.length >= 26, `${want.length} topic files`);
  assert.deepEqual(readdirSync(join(out, "help")).sort(), want);
  for (const f of want) assert.equal(readFileSync(join(out, "help", f), "utf8"), readFileSync(join(REPO, "docs", "help", f), "utf8"));
});

test("build writes dist/build.json: {version, builtAt}", (t) => {
  const out = mkdtempSync(join(tmpdir(), "t3sm-build-stamp-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const before = Date.now();
  build(join(REPO, "src"), out);
  const stamp = JSON.parse(readFileSync(join(out, "build.json"), "utf8")) as { version: string; builtAt: string };
  assert.deepEqual(Object.keys(stamp).sort(), ["builtAt", "version"]);
  assert.equal(stamp.version, pkg.version);
  const at = Date.parse(stamp.builtAt);
  assert.ok(at >= before - 1000 && at <= Date.now() + 1000, stamp.builtAt);
  assert.equal(new Date(at).toISOString(), stamp.builtAt);
  build(join(REPO, "src"), out, { builtAt: "2026-11-15T10:00:00.000Z" });
  assert.equal((JSON.parse(readFileSync(join(out, "build.json"), "utf8")) as { builtAt: string }).builtAt, "2026-11-15T10:00:00.000Z");
  // The package the Release workflow publishes to npm says so: an install from it then updates from the registry.
  build(join(REPO, "src"), out, { channel: "npm" });
  assert.equal((JSON.parse(readFileSync(join(out, "build.json"), "utf8")) as { channel?: string }).channel, "npm");
});
