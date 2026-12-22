// Static guarantees behind the README's Safety section: t3sm never opens T3 Code's database or edits its settings
// file. It reaches T3 Code only through the `t3` CLI and its RPC/HTTP API (src/t3/), and reads exactly one file of
// T3 Code's data folder: userdata/server-runtime.json (where the server listens). These checks scan the source, so a
// change that starts touching T3 Code's files directly fails here before it can ship.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const SRC = join(import.meta.dirname, "..", "..", "src");

function sources(dir = SRC): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (e.name.endsWith(".ts")) out.push({ rel: relative(SRC, p).replace(/\\/g, "/"), text: readFileSync(p, "utf8") });
  }
  return out;
}

/** The code of a file without comments, so documentation mentioning a path never counts as using it. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

test("no source file refers to T3 Code's database (statev2.sqlite or any T3 sqlite)", () => {
  for (const f of sources()) {
    assert.doesNotMatch(f.text, /statev2/i, `${f.rel} mentions statev2`);
    assert.doesNotMatch(code(f.text), /["'`][^"'`]*\.t3[\\/][^"'`]*\.sqlite/i, `${f.rel} builds a path to a T3 sqlite file`);
  }
});

test("node:sqlite is loaded only by sqliteCopy.ts and the OpenCode adapter, always on a private copy (opencode, antigravityIndex tests)", () => {
  const users = sources().filter((f) => /node:sqlite/.test(code(f.text))).map((f) => f.rel).sort();
  assert.deepEqual(users, ["sources/opencode.ts", "sources/sqliteCopy.ts"]);
});

test("the only T3 Code data file t3sm opens is userdata/server-runtime.json, read-only; its CLI is found in .t3/bin", () => {
  const uses: string[] = [];
  for (const f of sources()) {
    for (const line of code(f.text).split("\n")) {
      if (!/["'`]\.t3["'`]/.test(line)) continue;
      uses.push(`${f.rel}: ${line.trim()}`);
      const runtime = /"userdata",\s*"server-runtime\.json"/.test(line) && /readFile\(/.test(line);
      const cli = /"bin"/.test(line) && !/write|append|rename|unlink|rm\(|utimes/i.test(line);
      assert.ok(runtime || cli, `unexpected use of T3 Code's folder: ${f.rel}: ${line.trim()}`);
    }
  }
  assert.ok(uses.length >= 2, `expected the runtime read and the CLI lookup, found:\n${uses.join("\n")}`);
});

test("T3 Code settings change only through the server.updateSettings RPC, never by writing settings.json", () => {
  for (const f of sources()) {
    const c = code(f.text);
    for (const line of c.split("\n")) {
      if (!/settings\.json/.test(line)) continue;
      // .vscode/settings.json is read for account pins; nothing writes any settings.json.
      assert.doesNotMatch(line, /write|append|rename|atomicWrite|copyFile/i, `${f.rel} writes a settings.json: ${line.trim()}`);
    }
  }
  const api = sources().find((f) => f.rel === "t3/api.ts");
  assert.ok(api && /server\.updateSettings/.test(api.text), "t3/api.ts changes settings through server.updateSettings");
});

test("Windows programs are started by their absolute System32 path, never by a bare name the current folder could shadow", () => {
  const bare = /\b(?:spawn|spawnSync|run|execFile)\(\s*["'`](?:powershell|taskkill|schtasks|conhost|cmd|net)(?:\.exe)?["'`]/i;
  for (const f of sources()) assert.doesNotMatch(code(f.text), bare, `${f.rel} starts a Windows program by its bare name`);
});

// `t3sm tidy` deletes files (spec 2026-12-06, part 3.1): never unattended. Only its command imports the executor, and
// the unattended code (the watcher, sync, automatic updates, following) never reaches it, directly or through what it
// loads at run time. The unattended modules name src/cli/main.ts only in `import type { Io }`, which is erased, so they
// never load main.ts and the commands it loads on demand; the runtime closure below counts no type-only import.

/** The files under src/ a file imports by a relative specifier (static, side-effect or dynamic), relative to src/. */
function relativeImports(rel: string, text: string): string[] {
  const out: string[] = [];
  for (const m of code(text).matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
    out.push(join(dirname(rel), m[1]!).replace(/\\/g, "/"));
  }
  return out;
}

/**
 * The imports a file makes at run time: relativeImports without whole-statement `import type` / `export type` (erased by
 * type stripping). An import with inline `type` in its braces stays (the statement remains and loads the module), and so
 * does every dynamic `import()`.
 */
function runtimeImports(rel: string, text: string): string[] {
  const typeOnly = /\b(?:import|export)\s+type\s+(?:\{[^}]*\}|\*\s+as\s+\w+|\*|\w+)\s*from\s*["'][^"']+["']/g;
  return relativeImports(rel, code(text).replace(typeOnly, ""));
}

/** Every file under src/ that `rel` loads at run time, transitively (itself excluded unless it is part of a cycle). */
function runtimeClosure(rel: string, byRel: Map<string, string>): Set<string> {
  const seen = new Set<string>();
  const queue = [rel];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const text = byRel.get(cur);
    if (text === undefined) continue;
    for (const next of runtimeImports(cur, text)) {
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return seen;
}

function importersOf(target: string): string[] {
  return sources().filter((f) => relativeImports(f.rel, f.text).includes(target)).map((f) => f.rel).sort();
}

const UNATTENDED = ["ops/sync.ts", "ops/watch.ts", "ops/autoUpdate.ts", "ops/follow.ts", "cli/commands/sync.ts"];

test("the import resolver finds real imports (so the tidy checks below cannot pass by finding nothing)", () => {
  const importers = importersOf("ops/runFolders.ts");
  for (const f of ["ops/tidyPlan.ts", "ops/tidy.ts", "cli/commands/apply.ts"]) assert.ok(importers.includes(f), `${f} in ${importers.join(", ")}`);
});

test("only src/cli/commands/tidy.ts imports the tidy executor (src/ops/tidy.ts)", () => {
  const all = sources().map((f) => f.rel);
  assert.ok(all.includes("ops/tidy.ts"));
  const importers = importersOf("ops/tidy.ts");
  assert.deepEqual(importers.filter((f) => f !== "cli/commands/tidy.ts"), [], `unexpected importers of ops/tidy.ts: ${importers.join(", ")}`);
});

test("the watcher, sync, automatic updates and following never import tidy", () => {
  const byRel = new Map(sources().map((f) => [f.rel, f.text]));
  for (const rel of UNATTENDED) {
    const text = byRel.get(rel);
    assert.ok(text !== undefined, `${rel} exists`);
    const imports = relativeImports(rel, text);
    for (const banned of ["ops/tidy.ts", "cli/commands/tidy.ts"]) assert.ok(!imports.includes(banned), `${rel} imports ${banned}`);
  }
});

test("runtimeImports drops type-only statements, keeps inline `type` and dynamic import()", () => {
  const text = [
    `import type { Io } from "../cli/main.ts";`,
    `import type {\n  A,\n  B,\n} from "./multi.ts";`,
    `export type { C } from "./reexport.ts";`,
    `import { type D, e } from "./inline.ts";`,
    `const m = await import("./lazy.ts");`,
    `import { f } from "./plain.ts";`,
  ].join("\n");
  assert.deepEqual(runtimeImports("ops/x.ts", text).sort(), ["ops/inline.ts", "ops/lazy.ts", "ops/plain.ts"]);
});

test("the runtime closure follows real edges: sync's command reaches ops/sync.ts, main.ts reaches the tidy executor", () => {
  const byRel = new Map(sources().map((f) => [f.rel, f.text]));
  assert.ok(runtimeClosure("cli/commands/sync.ts", byRel).has("ops/sync.ts"));
  // main.ts loads every command by a dynamic import(): the closure counts it, so a module reaching main.ts at run time
  // would reach tidy too.
  assert.ok(runtimeClosure("cli/main.ts", byRel).has("ops/tidy.ts"));
});

test("the watcher, sync, automatic updates and following never reach tidy at run time, even transitively", () => {
  const byRel = new Map(sources().map((f) => [f.rel, f.text]));
  for (const rel of UNATTENDED) {
    assert.ok(byRel.has(rel), `${rel} exists`);
    const closure = runtimeClosure(rel, byRel);
    assert.ok(closure.size > 5, `${rel}: the closure was read (${closure.size} files)`);
    assert.ok(!closure.has("cli/main.ts"), `${rel} loads cli/main.ts at run time`);
    for (const banned of ["ops/tidy.ts", "cli/commands/tidy.ts"]) assert.ok(!closure.has(banned), `${rel} reaches ${banned}`);
  }
});

test("cli/main.ts loads its commands only by literal import() (dist/ rewrites only quoted literals), never statically", () => {
  const main = sources().find((f) => f.rel === "cli/main.ts");
  assert.ok(main);
  const c = code(main.text);
  const dynamic = [...c.matchAll(/\bimport\s*\(\s*([^)]*)\)/g)].map((m) => m[1]!.trim());
  assert.ok(dynamic.filter((a) => a.includes("./commands/")).length >= 20, `the lazy map was read: ${dynamic.length} import() calls`);
  for (const arg of dynamic) assert.match(arg, /^(["'])\.{1,2}\/[^"'`$]+\.ts\1$/, `import(${arg}) is not a quoted relative literal`);
  assert.doesNotMatch(c, /(?:\bfrom\s*|\bimport\s+)["']\.\/commands\//, "main.ts imports a command statically");
});

test("the tidy planner has no writer to lend: tidyPlan.ts imports no rm, unlink, rmdir, writeFile or atomicWrite", () => {
  const plan = sources().find((f) => f.rel === "ops/tidyPlan.ts");
  assert.ok(plan);
  const c = code(plan.text);
  const names: string[] = [];
  for (const m of c.matchAll(/\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from/g)) {
    for (const part of m[1]!.split(",")) {
      const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim();
      if (name !== "") names.push(name);
    }
  }
  assert.ok(names.includes("parseJournal"), `the named imports were read: ${names.join(", ")}`);
  const writers = /^(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|writeFile|writeFileSync|atomicWrite)$/;
  assert.deepEqual(names.filter((n) => writers.test(n)), []);
  // node:fs only by name (so the check above sees every name): no default or namespace import that would hold them all.
  for (const m of c.matchAll(/\bimport\s+([^;]*?)\s+from\s+["']node:fs(?:\/promises)?["']/g)) {
    assert.match(m[1]!, /^(?:type\s+)?\{[^}]*\}$/, `tidyPlan.ts imports node:fs as ${m[1]}`);
  }
});

test("the tidy executor never deletes recursively: no rm, no recursive option", () => {
  const tidy = sources().find((f) => f.rel === "ops/tidy.ts");
  assert.ok(tidy);
  const c = code(tidy.text);
  assert.doesNotMatch(c, /\b(?:rm|rmSync|rmdirSync)\b/);
  assert.doesNotMatch(c, /recursive/);
});
