import path from "node:path";

/**
 * Canonical form of a working directory: forward slashes, no trailing slash,
 * upper-case drive letter, `\\?\` prefix stripped, `.`/`..` resolved.
 * Pure string function: never touches the filesystem. Case is preserved
 * (compare with `sameCwd`).
 */
export function normalizeCwd(p: string, platform: NodeJS.Platform = process.platform): string {
  if (p === "") return p;
  let out: string;
  if (platform === "win32") {
    let s = p;
    if (/^\\\\\?\\UNC\\/i.test(s)) s = "\\\\" + s.slice(8);
    else if (s.startsWith("\\\\?\\")) s = s.slice(4);
    out = path.win32.normalize(s).replace(/\\/g, "/");
    out = out.replace(/^([A-Za-z]):\.$/, "$1:/"); // bare drive "D:" normalizes to "D:."
    out = out.replace(/^([a-z]):/, (_m, d: string) => d.toUpperCase() + ":");
  } else {
    out = path.posix.normalize(p);
  }
  if (out.length > 1 && out.endsWith("/") && !/^[A-Za-z]:\/$/.test(out)) out = out.replace(/\/+$/, "");
  return out;
}

/**
 * Path identity for maps and sets: normalizeCwd, case-folded on Windows and macOS. One definition for every caller;
 * never used to name a file. Unicode forms (NFC, NFD) are compared as written: whether T3 Code's importer takes an
 * NFD-spelt session into an NFC project on macOS is unverified.
 */
export function pathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const n = normalizeCwd(p, platform);
  return platform === "win32" || platform === "darwin" ? n.toLowerCase() : n;
}

export function sameCwd(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return pathKey(a, platform) === pathKey(b, platform);
}

/** Claude Code's own project-directory rule: every char outside [A-Za-z0-9] becomes "-". */
/** Claude Code cuts a folder name longer than this and adds a hash of the path. */
export const CLAUDE_DIR_MAX = 200;

/**
 * The folder Claude Code keeps a project's transcripts in, under `projects/`: every character that is not a letter or
 * digit becomes `-`; a name longer than CLAUDE_DIR_MAX is cut there and gets `-` plus the absolute value of a 32-bit
 * string hash of the path, in base 36 (as Claude Code 2.1 does). The hash is of the path as Claude Code spells it:
 * on Windows with backslashes, which t3sm's normalized paths turn into forward slashes.
 * Writers (planner, materialize, cloud pull) hash the upper-case drive, process.cwd()'s usual form; liveExposure also
 * finds a long folder hashed from `c:` by its cut prefix.
 */
export function encodeClaudeProjectDir(cwd: string, platform: NodeJS.Platform = process.platform): string {
  const encoded = cwd.replace(/[^A-Za-z0-9]/g, "-");
  if (encoded.length <= CLAUDE_DIR_MAX) return encoded;
  const native = platform === "win32" ? cwd.replace(/\//g, "\\") : cwd;
  let h = 0;
  for (let i = 0; i < native.length; i++) h = ((h << 5) - h + native.charCodeAt(i)) | 0;
  return `${encoded.slice(0, CLAUDE_DIR_MAX)}-${Math.abs(h).toString(36)}`;
}

function trimTrailingSeps(s: string): string {
  return s.replace(/[\\/]+$/, "");
}

export function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return trimTrailingSeps(home) + "/" + p.slice(2);
  return p;
}

/** `p` relative to the user home as `~/...` (forward slashes) when it lies inside it; else its normalized form. */
export function tildePath(p: string, home: string, platform: NodeJS.Platform = process.platform): string {
  const n = normalizeCwd(p, platform), h = normalizeCwd(home, platform);
  const fold = platform === "win32" || platform === "darwin";
  const k = (s: string) => (fold ? s.toLowerCase() : s);
  if (k(n) === k(h)) return "~";
  const pre = h.endsWith("/") ? h : h + "/";
  return k(n).startsWith(k(pre)) ? "~/" + n.slice(pre.length) : n;
}

export function stateDir(env: NodeJS.ProcessEnv, home: string): string {
  const override = env["T3SM_HOME"];
  if (override) return override;
  return trimTrailingSeps(home) + "/.t3code-session-manager";
}
