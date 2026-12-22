// Antigravity transcripts as text, without touching any file (the adapter reads the files; this module only parses).
// Format and rendering table: docs/harnesses.md, "Antigravity (convert mode)".
//
// Each conversation has up to two JSONL logs: `transcript_full.jsonl` (fields whole) and `transcript.jsonl` (long
// fields cut to `<truncated N bytes>`). Either may miss steps, repeat a range after a compaction or list steps out of
// order, so both are merged by `step_index`: the full file wins, and inside one file the last line of an index wins.

import type { CanonicalMessage } from "../core/types.ts";
import type { ToolStep } from "../core/types.ts";
import { TOOL_TEXT_MAX, clip, toolInput, toolLine } from "./flatten.ts";
import { describeTool, errorNote, mediaMarkdown, withResult } from "./toolSteps.ts";

export interface AgStep {
  /** `step_index`, or -1 when the line has none (kept after the indexed steps, in file order). */
  index: number;
  source: string;
  /** The step type, without a `CORTEX_STEP_TYPE_` prefix if one was written. */
  type: string;
  status: string | null;
  createdAt: string | null;
  content: string | null;
  toolCalls: { name: string; args: unknown }[];
  error: string | null;
  /** The `uri` of each `media` entry. */
  media: string[];
}

/** Steps that carry nothing for the thread (status lines, injected context, compaction markers, replays). */
export const DROPPED_TYPES: ReadonlySet<string> = new Set(["CHECKPOINT", "EPHEMERAL_MESSAGE", "SYSTEM_MESSAGE", "CONVERSATION_HISTORY"]);

/** Steps that are the result of the oldest call a PLANNER_RESPONSE left waiting. */
export const TOOL_RESULT_TYPES: ReadonlySet<string> = new Set([
  "RUN_COMMAND", "VIEW_FILE", "LIST_DIRECTORY", "GREP_SEARCH", "SEARCH_WEB", "CODE_ACTION", "GENERATE_IMAGE",
  "INVOKE_SUBAGENT", "ASK_QUESTION", "GENERIC",
]);

const TRUNCATED_RE = /<truncated \d+ bytes>/;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function toStep(v: unknown): AgStep | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const type = str(o.type);
  if (!type) return null;
  const calls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
  const media = Array.isArray(o.media) ? o.media : [];
  return {
    index: Number.isSafeInteger(o.step_index) && (o.step_index as number) >= 0 ? (o.step_index as number) : -1,
    source: (str(o.source) ?? "").replace(/^CORTEX_STEP_SOURCE_/, ""),
    type: type.replace(/^CORTEX_STEP_TYPE_/, ""),
    status: str(o.status)?.replace(/^CORTEX_STEP_STATUS_/, "") ?? null,
    createdAt: str(o.created_at),
    content: str(o.content),
    toolCalls: calls.flatMap((c) => {
      const name = c !== null && typeof c === "object" ? str((c as Record<string, unknown>).name) : null;
      return name ? [{ name, args: (c as Record<string, unknown>).args }] : [];
    }),
    error: str(o.error),
    media: media.flatMap((m) => {
      const uri = m !== null && typeof m === "object" ? str((m as Record<string, unknown>).uri) : null;
      return uri ? [uri] : [];
    }),
  };
}

/**
 * The complete lines of a file that may be being written: every line before the last newline (a CR before it is
 * dropped), plus the text after it when that is a whole step (a file whose last line has no newline). A half-written
 * last line is ignored, never counted bad.
 */
function parseFile(text: string, onBad: () => void): AgStep[] {
  const end = text.lastIndexOf("\n");
  const out: AgStep[] = [];
  const tail = text.slice(end + 1).trim();
  if (tail !== "") {
    try {
      const s = toStep(JSON.parse(tail));
      if (s) text = `${text.slice(0, end + 1)}${tail}\n`;
    } catch { /* still being written */ }
  }
  const last = text.lastIndexOf("\n");
  if (last < 0) return out;
  for (const raw of text.slice(0, last).split("\n")) {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (l.trim() === "") continue;
    let v: unknown;
    try {
      v = JSON.parse(l);
    } catch {
      onBad();
      continue;
    }
    const s = toStep(v);
    if (s) out.push(s);
    else onBad();
  }
  return out;
}

/** Both logs merged into one ordered list of steps. `truncated`: a step kept from the compact log was cut. */
export function mergeTranscripts(full: string | null, compact: string | null): { steps: AgStep[]; truncated: boolean; badLines: number } {
  let badLines = 0;
  const bad = (): void => { badLines++; };
  const byIndex = new Map<number, { step: AgStep; fromCompact: boolean }>();
  const unindexed: { step: AgStep; fromCompact: boolean }[] = [];
  for (const [text, fromCompact] of [[compact, true], [full, false]] as const) {
    if (text === null) continue;
    for (const step of parseFile(text, bad)) {
      // Steps without an index cannot be matched across the files: taken from one file only (the full one if any).
      if (step.index < 0) { if (!fromCompact || full === null) unindexed.push({ step, fromCompact }); }
      else byIndex.set(step.index, { step, fromCompact }); // the full log comes second, so it wins
    }
  }
  const kept = [...[...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v), ...unindexed];
  const truncated = kept.some((k) => k.fromCompact && (TRUNCATED_RE.test(k.step.content ?? "") || TRUNCATED_RE.test(k.step.error ?? "")));
  return { steps: kept.map((k) => k.step), truncated, badLines };
}

/** What the user typed: the inside of the first <USER_REQUEST>, without the blocks Antigravity appends. */
export function unwrapUserInput(content: string): string {
  let text = content;
  const open = text.indexOf("<USER_REQUEST>");
  if (open >= 0) {
    text = text.slice(open + "<USER_REQUEST>".length);
    const close = text.indexOf("</USER_REQUEST>");
    if (close >= 0) text = text.slice(0, close);
  }
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/g, "")
    .trim();
}

/** The folder of a conversation: the first `file:` URI of the `workspace_uris` JSON array, as a path. */
export function workspaceCwd(uris: string | null): string | null {
  if (!uris) return null;
  let list: unknown;
  try {
    list = JSON.parse(uris);
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  for (const u of list) {
    if (typeof u !== "string" || !/^file:/i.test(u)) continue;
    let path: string;
    try {
      const url = new URL(u);
      path = decodeURIComponent(url.pathname);
      if (url.host) path = `//${url.host}${path}`; // a share: file://server/share/x
    } catch {
      continue;
    }
    if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1);
    if (path !== "" && path !== "/") return path;
  }
  return null;
}

/** A tool result without the leading `Created At:` / `Completed At:` lines Antigravity writes. */
function stripTimes(text: string): string {
  return text.replace(/^(?:(?:Created|Completed) At:[^\n]*\n?)+/, "").trim();
}

export interface Rendered {
  messages: CanonicalMessage[];
  /** User prompts with text after unwrapping (0: an only-hidden conversation). */
  userPrompts: number;
  /** Step types the reader does not know, with how many times each was seen. */
  unknownTypes: Map<string, number>;
  /** Tool results that arrived while no call was waiting (written under their own type). */
  orphanResults: number;
}

/**
 * The steps as thread messages (rendering table: docs/harnesses.md). A step without a usable `created_at` takes the
 * previous message's time; before the first one, the first time found, else `fallbackTime` (the file's time).
 */
export function renderSteps(steps: readonly AgStep[], fallbackTime: string = new Date(0).toISOString()): Rendered {
  const firstTime = steps.map((s) => isoOrNull(s.createdAt)).find((t) => t !== null) ?? fallbackTime;
  let last = firstTime;
  const messages: CanonicalMessage[] = [];
  const unknownTypes = new Map<string, number>();
  let userPrompts = 0;
  let orphanResults = 0;
  let pending: { name: string; input: string; step: ToolStep; at: string }[] = [];

  const push = (role: CanonicalMessage["role"], text: string, at: string): void => {
    if (text.trim() !== "") messages.push({ role, text, timestamp: at });
  };
  const pushTool = (text: string, tool: ToolStep, at: string): void => void messages.push({ role: "assistant", text, timestamp: at, tool });
  const flush = (): void => {
    for (const c of pending) pushTool(`[tool ${c.name}] ${clip(c.input, TOOL_TEXT_MAX)}`.trimEnd(), c.step, c.at);
    pending = [];
  };
  const withMedia = (text: string, s: AgStep): string =>
    [text, ...s.media.map(mediaMarkdown)].filter((t) => t !== "").join("\n\n");
  const result = (s: AgStep, at: string): void => {
    const failed = s.status === "ERROR";
    const out = failed ? (s.error ?? "").trim() || stripTimes(s.content ?? "") : stripTimes(s.content ?? "");
    const call = pending.shift();
    if (call) pushTool(toolLine(call.name, call.input, out), withResult(call.step, out, failed), at);
    else {
      orphanResults++;
      const name = s.type.toLowerCase();
      pushTool(`[tool ${name}] ${clip(`→ ${out}`, TOOL_TEXT_MAX)}`, withResult(describeTool(name, {}), out, failed), at);
    }
    push("assistant", withMedia("", s), at); // what the step made is shown in the conversation, not inside the section
  };

  for (const s of steps) {
    const at = isoOrNull(s.createdAt) ?? last;
    last = at;
    if (s.type === "USER_INPUT") {
      flush();
      const text = unwrapUserInput(s.content ?? "");
      if (text !== "") userPrompts++;
      push("user", withMedia(text, s), at);
    } else if (s.type === "PLANNER_RESPONSE") {
      if (s.source !== "MODEL") continue;
      flush();
      push("assistant", withMedia((s.content ?? "").trim(), s), at);
      pending = s.toolCalls.map((c) => ({ name: c.name, input: toolInput(c.args), step: describeTool(c.name, c.args), at }));
    } else if (TOOL_RESULT_TYPES.has(s.type)) {
      result(s, at);
    } else if (s.type === "ERROR_MESSAGE") {
      flush();
      const text = (s.error ?? "").trim() || (s.content ?? "").trim();
      if (text !== "") push("assistant", errorNote(text), at);
    } else if (s.type === "CHECKPOINT") {
      flush();
    } else if (DROPPED_TYPES.has(s.type)) {
      continue;
    } else {
      unknownTypes.set(s.type, (unknownTypes.get(s.type) ?? 0) + 1);
      if (pending.length > 0) result(s, at);
    }
  }
  flush();
  return { messages, userPrompts, unknownTypes, orphanResults };
}

function isoOrNull(v: string | null): string | null {
  if (!v) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
