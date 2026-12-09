/**
 * What `npm run live:all` (scripts/live-all.js) decides: whether it may run, which live test files it runs and how long
 * each may take, the environment its children get, and the line it proposes for TESTED_VERSIONS. Pure helpers, kept
 * apart from the runner so the tests can import them. Nothing here reads the clock, the environment or the disk.
 */

/** Files that need more than the default time: they wait for a model turn or import several projects. */
const SLOW = new Set(["organize.live.test.ts", "followup.live.test.ts"]);
export const DEFAULT_TIMEOUT_MS = 180_000;
export const SLOW_TIMEOUT_MS = 480_000;

/**
 * Why it must not run, or null. The live tests write synthetic sessions into the real `~/.claude` and the running T3
 * Code, and most need Windows; T3_E2E=1 is the human's yes for this run, never set by CI.
 */
export function refusal(platform, env) {
  if (platform !== "win32") return "The live tests need Windows (the writing ones skip themselves elsewhere).";
  if (env.CI) return "The live tests never run in CI.";
  if (env.T3_E2E !== "1") {
    return "The live tests write synthetic sessions into your real ~/.claude and T3 Code, and convert spends a few tokens. Set T3_E2E=1 to run them.";
  }
  return null;
}

/**
 * The live test files among `names` (a folder listing), the read-only `live.test.ts` first and the rest by name, each
 * with its timeout. `only`: run just the files whose name starts with one of these words (`apply`, `merge`, ...).
 */
export function liveFiles(names, only = []) {
  const live = names.filter((n) => n === "live.test.ts" || n.endsWith(".live.test.ts"))
    .filter((n) => only.length === 0 || only.some((w) => n === `${w}.live.test.ts` || (w === "live" && n === "live.test.ts")))
    .sort((a, b) => (a === "live.test.ts" ? -1 : b === "live.test.ts" ? 1 : a < b ? -1 : a > b ? 1 : 0));
  return live.map((name) => ({ name, timeoutMs: SLOW.has(name) ? SLOW_TIMEOUT_MS : DEFAULT_TIMEOUT_MS }));
}

/** The children's environment: this one without CLAUDE_CONFIG_DIR, which would point `claude` at another account. */
export function childEnv(env) {
  const out = { ...env };
  delete out.CLAUDE_CONFIG_DIR;
  return out;
}

/**
 * The line to add to TESTED_VERSIONS in src/t3/compat.ts once every file passed on `version`, or null when the version
 * is already listed. `passed`: the short names of the files that passed (`apply`, `merge`, ...). Only proposed: a human
 * reviews and commits it.
 */
export function compatLine(version, passed, date, tested) {
  if (tested.includes(version)) return null;
  const day = date.toISOString().slice(0, 10);
  return `  "${version}", // live tests (${passed.join(", ")}), ${day}`;
}
