// Gated live test (T3_E2E=1, Windows): a session of a linked git worktree is planned into its main checkout's project
// and T3 Code imports it there (T3 Code 0.1.11 and later import a worktree's sessions with its main checkout). The
// repository is synthetic: a disposable main checkout `.spike/worktree-e2e/main` and a linked worktree
// `.spike/worktree-e2e/main-wt`, made of the files git itself writes for one (git is never run). One synthetic Claude
// transcript in the PERSONAL account home (<homedir>/.claude, verified to be claudeAgent's T3 home before anything is
// written) ran in the worktree. Everything it creates is removed in `finally`: the T3 project (with its thread), the
// transcript, its encoded dir (only if empty) and the folders.
// Run it with CLAUDE_CONFIG_DIR unset; it refuses otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyPlan, type SignalSource } from "../../src/apply/apply.ts";
import { defaultConfig } from "../../src/core/config.ts";
import { encodeClaudeProjectDir, normalizeCwd, sameCwd } from "../../src/core/paths.ts";
import type { DiscoveredSession } from "../../src/core/types.ts";
import { buildPlan, importsWorktreesWithMain } from "../../src/plan/planner.ts";
import { scanTranscript } from "../../src/sources/claude.ts";
import { connectT3, instancesFromConfig, type T3Api } from "../../src/t3/api.ts";
import { defaultRunner } from "../../src/t3/auth.ts";
import { resolveT3Cli } from "../../src/t3/runtime.ts";
import { removeHeldFolder } from "./cleanup.ts";

const DAY = 86_400_000;
const noSignals: SignalSource = { on: () => {}, off: () => {} };

/** The files git writes for a main checkout `main` with one linked worktree `wt` on branch `branch`. */
function fakeWorktree(main: string, wt: string, branch: string): void {
  const gitDir = join(main, ".git", "worktrees", "main-wt");
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(main, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n");
  writeFileSync(join(wt, ".git"), `gitdir: ${gitDir}\n`);
  writeFileSync(join(gitDir, "commondir"), "../..\n");
  writeFileSync(join(gitDir, "gitdir"), `${join(wt, ".git")}\n`);
  writeFileSync(join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`);
}

test("live worktree: a linked worktree's session is imported into its main checkout's project (T3_E2E=1)", {
  skip: process.env.T3_E2E !== "1" || process.platform !== "win32", timeout: 300_000,
}, async () => {
  assert.equal(process.env.CLAUDE_CONFIG_DIR, undefined, "run with CLAUDE_CONFIG_DIR unset");
  const home = homedir();
  const claudeHome = join(home, ".claude");
  const base = resolve(import.meta.dirname, "..", "..", ".spike", "worktree-e2e");
  const main = join(base, "main");
  const wt = join(base, "main-wt");
  const encodedDir = join(claudeHome, "projects", encodeClaudeProjectDir(wt));
  const cli = resolveT3Cli(home, process.platform, process.env.PATH ?? "");
  assert.ok(cli, "t3 cli found");
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== "CLAUDE_CONFIG_DIR") childEnv[k] = v;

  // ---------- read-only preflight: nothing is written unless all of this holds ----------
  const pre = await connectT3(home, { allowUntested: false, onNotice: (l) => console.log(`live notice: ${l}`) });
  let snapshot: { version: string; projects: Awaited<ReturnType<T3Api["listProjects"]>>; threads: Awaited<ReturnType<T3Api["listThreads"]>>; providers: Awaited<ReturnType<T3Api["providerInstances"]>>; instances: ReturnType<typeof instancesFromConfig> };
  try {
    const providers = await pre.providerInstances();
    const ca = providers.find((p) => p.instanceId === "claudeAgent");
    assert.ok(ca && ca.homePath !== null && sameCwd(ca.homePath, claudeHome), `claudeAgent must read ${claudeHome} (got ${ca?.homePath})`);
    const projects = await pre.listProjects();
    for (const r of [main, wt]) assert.ok(!projects.some((p) => sameCwd(p.workspaceRoot, r)), `a T3 project for ${r} already exists (leftover?); remove it by hand first`);
    snapshot = { version: pre.version, projects, threads: await pre.listThreads(), providers, instances: instancesFromConfig(await pre.getConfig()) };
  } finally { await pre.close(); }
  assert.ok(importsWorktreesWithMain(snapshot.version), `T3 Code ${snapshot.version} imports worktree sessions on their own; this test needs 0.1.11 or later`);
  assert.ok(!existsSync(encodedDir), `${encodedDir} already exists; refusing to write next to unknown files`);
  assert.ok(!existsSync(base), `${base} already exists (leftover?)`);

  const state = mkdtempSync(join(tmpdir(), "t3sm-worktree-e2e-"));
  let file: string | null = null;
  let original: unknown = null;
  let mayRemoveProjects = false;
  try {
    fakeWorktree(main, wt, "feature-e2e");
    mkdirSync(encodedDir, { recursive: true });
    mayRemoveProjects = true;
    const sid = randomUUID();
    file = join(encodedDir, `${sid}.jsonl`);
    const m = Date.now() - 6 * DAY;
    const u1 = randomUUID(), u2 = randomUUID();
    writeFileSync(file, [
      { parentUuid: null, type: "user", message: { role: "user", content: "t3sm worktree e2e: what is 3 + 3?" }, uuid: u1, timestamp: new Date(m - 60_000).toISOString(), cwd: wt, sessionId: sid },
      { parentUuid: u1, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "6." }] }, uuid: u2, timestamp: new Date(m - 59_000).toISOString(), cwd: wt, sessionId: sid },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    utimesSync(file, m / 1000, m / 1000);
    const st = statSync(file);
    const sc = await scanTranscript(file);
    const session: DiscoveredSession = {
      harness: "claude", accountId: "claudeAgent", nativeId: sid, cwd: sc.cwd, startedAt: sc.startedAt, updatedAt: sc.updatedAt ?? new Date(m).toISOString(),
      messageCount: sc.messageCount, corruptLines: sc.corruptLines, file: { path: file, size: st.size, mtimeMs: st.mtimeMs, atimeMs: st.atimeMs }, flags: [],
      cwdOffsetBytes: sc.cwdOffsetBytes,
    };

    const config = defaultConfig([{ id: "claudeAgent", home: "~/.claude", displayName: "Claude", accentColor: null }]);
    const plan = await buildPlan({
      sessions: [session], config, journal: [], now: Date.now(), runId: "e2e-worktree", home,
      t3: { version: snapshot.version, projects: snapshot.projects, threads: snapshot.threads, instances: snapshot.instances, providers: snapshot.providers },
      existsDir: async (d) => { try { return (await stat(d)).isDirectory(); } catch { return false; } },
    });
    const a = plan.items[0]?.action;
    console.log(`live: planned ${JSON.stringify(a)}`);
    assert.ok(a !== undefined && a.kind === "import", "planned as an import");
    assert.ok(sameCwd(a.projectRoot, normalizeCwd(main)), `into the main checkout's project (got ${a.projectRoot})`);
    assert.ok(a.worktree !== undefined && sameCwd(a.worktree, normalizeCwd(wt)), "naming the worktree");
    assert.deepEqual(plan.projectsToCreate.map((p) => sameCwd(p.root, normalizeCwd(main))), [true], "only the main checkout's project is created");

    const r = await applyPlan(plan, {
      stateDir: state, home, only: a.projectRoot, signals: noSignals,
      onProgress: (l: string) => console.log(`live: ${l}`), onNotice: (l: string) => console.log(`live notice: ${l}`),
    });
    console.log(`live: apply ${JSON.stringify({ status: r.status, imported: r.imported, failed: r.failures, deferred: r.deferred, restoreErrors: r.restoreErrors })}`);
    assert.equal(r.status, "ok");
    assert.equal(r.imported, 1);
    assert.ok(Math.abs(statSync(file).mtimeMs - m) <= 2, "file time restored");

    const check = await connectT3(home, { allowUntested: false });
    try {
      const projects = await check.listProjects();
      const mainProject = projects.find((p) => sameCwd(p.workspaceRoot, normalizeCwd(main)));
      assert.ok(mainProject, "the main checkout's project exists");
      assert.ok(!projects.some((p) => sameCwd(p.workspaceRoot, normalizeCwd(wt))), "no project for the worktree folder");
      const thread = (await check.listThreads()).find((t) => t.id === `import:claudeAgent:${sid}`);
      console.log(`live: thread ${JSON.stringify(thread)}`);
      assert.ok(thread, "the thread exists");
      assert.equal(thread.projectId, mainProject.id, "the thread is in the main checkout's project");
    } finally { await check.close(); }
  } catch (e) {
    original = e;
  }
  // Cleanup never masks the original failure: each step is guarded, errors are collected and thrown only after it.
  const cleanupErrors: unknown[] = [];
  const step = async (name: string, fn: () => unknown): Promise<void> => {
    try { await fn(); } catch (e) { cleanupErrors.push(e); console.log(`live cleanup: ${name} failed: ${String(e)}`); }
  };
  if (mayRemoveProjects) await step("remove T3 projects", async () => {
    const remove = async (target: string): Promise<boolean> => {
      const rm = await defaultRunner(cli, ["project", "remove", "--force", target], { shell: true, env: childEnv, timeoutMs: 60_000 });
      console.log(`live cleanup: t3 project remove --force ${target} -> code ${rm.code}${rm.code === 0 ? "" : ` stdout=${rm.stdout.trim().slice(0, 300)} stderr=${rm.stderr.trim().slice(0, 300)}`}`);
      return rm.code === 0;
    };
    const findLeft = async () => {
      const api = await connectT3(home, { allowUntested: false, onNotice: () => {} });
      try { return (await api.listProjects()).filter((p) => sameCwd(p.workspaceRoot, normalizeCwd(main)) || sameCwd(p.workspaceRoot, normalizeCwd(wt))); } finally { await api.close(); }
    };
    // `t3 project remove <root>` matches the root case-sensitively: removed by id, whatever the drive letter's case.
    for (const p of await findLeft()) await remove(p.id);
    const left = await findLeft();
    if (left.length > 0) console.log(`live cleanup: PROJECT STILL IN T3: ${left.map((p) => p.id).join(", ")} (remove with t3 project remove --force <id>)`);
    assert.equal(left.length, 0, "disposable T3 projects removed");
  });
  if (file !== null) await step(`delete ${file}`, () => { if (existsSync(file!)) unlinkSync(file!); });
  await step(`remove ${encodedDir}`, () => { if (existsSync(encodedDir) && readdirSync(encodedDir).length === 0) rmdirSync(encodedDir); });
  if (existsSync(encodedDir)) console.log(`live cleanup: ${encodedDir} not empty, left in place`);
  await step(`remove ${base}`, () => removeHeldFolder(base));
  await step(`remove ${state}`, () => rmSync(state, { recursive: true, force: true }));
  if (original !== null) throw original;
  if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, `live cleanup failed (${cleanupErrors.length} step(s))`);
});
