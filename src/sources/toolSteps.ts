// Tool calls as T3 Code can show them. Its importer keeps only the text of a message (a native `tool_use` block is
// dropped), but it renders that text as Markdown with `<details>`, code blocks, task lists, alerts and local files.
// A run of calls becomes one closed section: what was done, each command and its result; the answer stays outside.
//
// Every reader describes a call here (`describeTool`, `withResult`) and the writer renders runs of them
// (`renderToolSteps`). Pure and deterministic: a second conversion gives the same bytes, so the words are English
// whatever the language of the command line.

import type { ToolStep } from "../core/types.ts";
import { cutAt, toolInput } from "./flatten.ts";

/** Characters kept of a step's input, and of its output (a resumed thread sends them to the model). */
export const STEP_TEXT_MAX = 500;

type Args = Record<string, unknown>;
const asObj = (v: unknown): Args => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Args) : {});

/** The first of `keys` that holds a non-empty string. */
function pick(a: Args, ...keys: string[]): string {
  for (const k of keys) {
    const v = a[k];
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return "";
}

/** Plain text as Markdown text on one line: nothing in it is markup. */
const plain = (s: string, max = 200): string => {
  const line = s.replace(/\s+/g, " ").trim();
  return (line.length <= max ? line : `${cutAt(line, max)}…`)
    .replace(/[\\`*_[\]~#|]/g, "\\$&").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
};

const ticks = (s: string, min: number): string => "`".repeat(Math.max(min, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)));

function inlineCode(s: string, max = 260): string {
  const line = s.replace(/\s+/g, " ").trim();
  const t = line.length <= max ? line : `${cutAt(line, max)}…`;
  const f = ticks(t, 1);
  return f.length === 1 ? `\`${t}\`` : `${f} ${t} ${f}`;
}

/** Terminal colours, carriage returns and outer blank lines removed; cut to STEP_TEXT_MAX. */
function clean(s: string): string {
  const t = s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r\n?/g, "\n").replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
  return t.length <= STEP_TEXT_MAX ? t : `${cutAt(t, STEP_TEXT_MAX)}…`;
}

function fence(lang: string, text: string): string {
  const f = ticks(text, 3);
  return `${f}${lang}\n${text}\n${f}`;
}

const isPowerShell = (s: string): boolean => /(?:^|[\s;({|])\$[A-Za-z_]\w*\s*=|\b(?:Get|Set|New|Remove|Select|Where|ForEach|Write|Test|Start|Stop|Out|ConvertTo|ConvertFrom|Import|Invoke)-[A-Z]\w+/.test(s);

/** The URL as written out, dots resolved, when it names this machine; null for any other. */
const localHref = (u: URL): string | null => (u.host === "" && /^\/(?![/\\?])/.test(decodeURIComponent(u.pathname)) ? u.href : null);

/**
 * A file URL for an absolute path (either system's) or a `file:` URL, safe between `<` and `>`; null for anything else.
 * A network path (`\\host\share`) is refused in every spelling: T3 Code loads images by itself, and on Windows that
 * would send the user's sign-in to that host.
 */
function fileUrl(pathOrUri: string): string | null {
  try {
    if (/^file:/i.test(pathOrUri)) return localHref(new URL(pathOrUri));
    const p = pathOrUri.replace(/\\/g, "/");
    if (!/^(?:[A-Za-z]:)?\/(?![/?])/.test(p)) return null;
    return localHref(new URL(`file://${p.startsWith("/") ? "" : "/"}${p.split("/").map((x, i) => (i === 0 && /^[A-Za-z]:$/.test(x) ? x : encodeURIComponent(x))).join("/")}`))
      ?.replace(/%28/g, "(").replace(/%29/g, ")") ?? null;
  } catch {
    return null;
  }
}

function lastName(s: string): string {
  const last = s.split(/[/\\]/).filter(Boolean).pop() ?? s;
  if (!/^[a-z][a-z0-9+.-]+:/i.test(s)) return last;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

const SHOWN_MEDIA = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|mp4|webm|mov)$/i;

/** An attachment that is only named. The name comes from the conversation, so it cannot write Markdown of its own. */
export const attachmentNote = (name: string): string => `[attachment: ${plain(name)}]`;

/** A media entry: a local image or video is shown, another local file is a link, anything else is only named. */
export function mediaMarkdown(uri: string): string {
  const name = lastName(uri);
  const url = /^file:/i.test(uri) ? fileUrl(uri) : null;
  if (url === null) return attachmentNote(name);
  return `${SHOWN_MEDIA.test(name) ? "!" : ""}[${plain(name)}](<${url}>)`;
}

/** An error the agent stopped at. */
export const errorNote = (text: string): string => `> [!WARNING]\n${text.replace(/\r\n?/g, "\n").trim().split("\n").map((l) => `> ${l}`.trimEnd()).join("\n")}`;

const DONE = new Set(["done", "completed", "complete"]);

function taskList(a: Args): ToolStep["tasks"] | null {
  const list = [a.steps, a.todos, a.plan, a.items].find(Array.isArray) as unknown[] | undefined;
  if (!list) return null;
  const tasks = list.flatMap((x) => {
    const o = asObj(x);
    const title = pick(o, "title", "content", "step", "text");
    return title === "" ? [] : [{ title, done: DONE.has(pick(o, "status").toLowerCase()) }];
  });
  return tasks.length > 0 ? tasks : null;
}

const lineCount = (s: string): string => {
  const n = s.replace(/\n$/, "").split("\n").length;
  return `${n} ${n === 1 ? "line" : "lines"}`;
};

const diffLines = (sign: string, s: string): string => s.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").map((l) => `${sign} ${l}`).join("\n");

const PATH_KEYS = ["Path", "TargetFile", "AbsolutePath", "filePath", "file_path", "path", "DirectoryPath", "SearchPath", "SearchDirectory", "dir"];

/** What a tool call did, from its name and arguments. Unknown tools keep their name and their arguments. */
export function describeTool(name: string, args: unknown): ToolStep {
  const a = asObj(args);
  const lone = typeof args === "string" ? args : "";
  const n = name.toLowerCase();
  const note = pick(a, "toolSummary", "description");
  const step = (verb: string, what = "", o: Partial<ToolStep> = {}): ToolStep =>
    ({ title: `**${verb}**${what === "" ? "" : ` ${what}`}`, code: null, output: null, failed: false, quiet: false, ...o });
  const path = pick(a, ...PATH_KEYS);

  if (/^(?:update_steps|todo_?write|update_plan|update_todos?)$/.test(n)) {
    const tasks = taskList(a);
    if (tasks) return step("Task list", "", { tasks, quiet: true });
  }
  if (n === "update_focus" && pick(a, "focus") !== "") return step("Focus", "", { focus: pick(a, "focus"), quiet: true });

  const command = pick(a, "CommandLine", "command", "cmd", "script")
    || (Array.isArray(a.command) && a.command.every((x) => typeof x === "string") ? a.command.join(" ") : "") || lone;
  if (/^(?:run_command|bash|shell|sh|powershell|exec|exec_command|local_shell|container\.exec|run_terminal_cmd)$/.test(n) && command !== "") {
    return step("Ran a command", note === "" ? "" : `· ${plain(note)}`, { code: { lang: isPowerShell(command) ? "powershell" : "sh", text: clean(command) } });
  }
  if (/^(?:read|read_file|view_file|view|cat)$/.test(n) && path !== "") return step("Read", inlineCode(path), { quiet: true });
  if (/^(?:list|ls|list_dir|list_directory)$/.test(n) && (path || lone) !== "") return step("Listed", inlineCode(path || lone));
  if (/^(?:grep|grep_search|glob|find_by_name|codebase_search|search_files)$/.test(n)) {
    const q = pick(a, "Query", "query", "pattern", "Pattern");
    if (q !== "") return step("Searched", `${inlineCode(q)}${path === "" ? "" : ` in ${inlineCode(path)}`}`);
  }
  if (/^(?:web_?search|search_web)$/.test(n) && (pick(a, "query", "Query") || lone) !== "") return step("Searched the web", inlineCode(pick(a, "query", "Query") || lone));
  if (/^(?:web_?fetch|read_url_content|fetch)$/.test(n) && pick(a, "url", "Url") !== "") return step("Opened", inlineCode(pick(a, "url", "Url")));

  if (n === "apply_patch" || n === "patch") {
    const p = lone || pick(a, "patchText", "patch", "input");
    if (p !== "") return step("Edited files", "", { code: { lang: "diff", text: clean(p) }, quiet: true });
  }
  if (/^(?:write|write_file|write_to_file|create_file|edit|edit_file|replace_file_content|str_replace|multi_replace_file_content)$/.test(n) && path !== "") {
    const artifact = artifactOf(a, path);
    const next = pick(a, "newString", "new_string", "ReplacementContent");
    const old = pick(a, "oldString", "old_string", "TargetContent");
    if (old !== "" || next !== "") {
      const diff = [old === "" ? "" : diffLines("-", old), next === "" ? "" : diffLines("+", next)].filter((x) => x !== "").join("\n");
      return step("Edited", inlineCode(path), { code: { lang: "diff", text: clean(diff) }, quiet: true, ...artifact });
    }
    const body = pick(a, "Content", "content", "CodeContent", "file_text");
    return step(/^(?:write|create)/.test(n) ? "Wrote" : "Edited", `${inlineCode(path)}${body === "" ? "" : ` · ${lineCount(body)}`}`, { quiet: true, ...artifact });
  }

  const input = clean(toolInput(args ?? undefined));
  return step(plain(name) || "Tool", note === "" ? "" : `· ${plain(note)}`,
    { code: input === "" || input === "{}" ? null : { lang: input.startsWith("{") || input.startsWith("[") ? "json" : "text", text: input } });
}

function artifactOf(a: Args, path: string): Pick<ToolStep, "artifact"> {
  const m = asObj(a.ArtifactMetadata);
  const url = m.UserFacing === true ? fileUrl(path) : null;
  return url === null ? {} : { artifact: { name: lastName(path), url, summary: pick(m, "Summary") } };
}

/** How Antigravity, then Codex (two forms), open a command's output; group 1 is the exit code. */
const EXIT_RES = [
  /^\s*Command exited with code (-?\d+)\.?\s*(?:Command output:\r?\n?)?/,
  /^Exit code: (-?\d+)\r?\n(?:[A-Z][\w ]*: [^\n]*\n)*Output:\r?\n?/,
  /^(?:[A-Z][\w ]*: [^\n]*\n)*Process exited with code (-?\d+)\r?\n(?:[A-Z][\w ]*: [^\n]*\n)*Output:\r?\n?/,
];

/** The step with its result (null: none came). A command that says it exited with another code than 0 failed. */
export function withResult(step: ToolStep, output: string | null, failed: boolean): ToolStep {
  if (output === null) return { ...step, failed };
  const m = EXIT_RES.map((re) => re.exec(output)).find((x) => x !== null);
  const code = m ? Number(m[1]) : 0;
  const text = clean(m ? output.slice(m[0].length) : output);
  return { ...step, output: text === "" ? null : text, failed: failed || code !== 0, title: code !== 0 ? `${step.title} · exit code ${code}` : step.title };
}

/** Consecutive tool calls as one closed section. */
export function renderToolSteps(steps: readonly ToolStep[]): string {
  const tasks = steps.findLast((s) => s.tasks)?.tasks;
  const actions = steps.filter((s) => !s.tasks && s.focus === undefined);
  const failed = actions.filter((s) => s.failed).length;
  const title = actions.length > 0
    ? `Worked through ${actions.length} ${actions.length === 1 ? "step" : "steps"}${failed > 0 ? ` · ${failed} failed` : ""}`
    : tasks ? "Task list" : "Progress";
  const out: string[] = [`<details>\n<summary>${title}</summary>`];
  if (tasks) out.push(tasks.map((t) => `- [${t.done ? "x" : " "}] ${plain(t.title)}`).join("\n"));
  for (const s of steps) {
    if (s.tasks) continue;
    if (s.focus !== undefined) { out.push(`*${plain(s.focus)}*`); continue; }
    out.push(`${s.title}${s.failed && !/ · exit code -?\d+$/.test(s.title) ? " · failed" : ""}`);
    if (s.code) out.push(fence(s.code.lang, s.code.text));
    if (s.output !== null && (!s.quiet || s.failed)) out.push(fence("text", s.output));
  }
  out.push("</details>");
  return out.join("\n\n");
}

/** The documents a turn made for the user, linked with their summary: each once, unless `said` (the answer) links it. */
export function artifactLinks(steps: readonly ToolStep[], said: string): string {
  const plainUrl = (s: string): string => s.replace(/%20/g, " ").toLowerCase();
  const text = plainUrl(said);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { artifact: x } of steps) {
    if (!x || seen.has(x.url) || text.includes(plainUrl(x.url))) continue;
    seen.add(x.url);
    out.push(`**[${plain(x.name)}](<${x.url}>)**${x.summary === "" ? "" : `\n\n> ${plain(x.summary, 600)}`}`);
  }
  return out.join("\n\n");
}
