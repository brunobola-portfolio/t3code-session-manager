// Builds a synthetic Antigravity data root for the adapter tests, at test time in a temp folder (nothing binary is
// committed). The layout and the `conversation_summaries` DDL follow the public readers recorded in
// docs/harnesses.md ("Antigravity (convert mode)"); every value is invented (`C:/work/demo` style paths).
//
//   <root>/brain/<id>/.system_generated/logs/transcript_full.jsonl and/or transcript.jsonl
//   <root>/conversations/<id>.pb or <id>.db   (conversations kept only in the formats t3sm does not read)
//   <root>/conversation_summaries.db          (WAL mode; an extra column holds a planted secret marker)

import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A string planted in columns and fields t3sm must never copy; tests search t3sm's state for it. */
export const SECRET_MARKER = "TOKEN-MARKER-7f3a9c";

export const T0 = Date.UTC(2026, 5, 9, 21, 0, 0);
export const at = (s: number): string => new Date(T0 + s * 1000).toISOString().replace(".000", "");

export interface FixtureConv {
  id: string;
  /** Steps of transcript_full.jsonl (omitted: no such file). */
  full?: Record<string, unknown>[];
  /** Steps of transcript.jsonl (omitted: no such file). */
  compact?: Record<string, unknown>[];
  /** Workspace folder for the index (null or omitted: empty `workspace_uris`). */
  cwd?: string | null;
  title?: string;
  parent?: string;
  /** Only an unreadable conversation file, no transcript. */
  only?: "pb" | "db";
  /** Modification time given to the transcript files (default: T0 + 1 hour). */
  mtimeMs?: number;
  /** Text written raw after the steps (a half line, CRLF noise). */
  tail?: string;
  /** Rows only: listed in the index without a transcript folder. */
  indexOnly?: boolean;
}

export const userStep = (i: number, text: string): Record<string, unknown> =>
  ({ step_index: i, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at(i), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>` });
export const modelStep = (i: number, content: string, calls: { name: string; args: unknown }[] = []): Record<string, unknown> =>
  ({ step_index: i, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(i), content, thinking: "hidden reasoning", tool_calls: calls, input_tokens: SECRET_MARKER });
export const resultStep = (i: number, content: string, type = "GENERIC"): Record<string, unknown> =>
  ({ step_index: i, source: "MODEL", type, status: "DONE", created_at: at(i), content });

export const fileUri = (cwd: string): string => `file:///${cwd.replace(/^\//, "").split("/").map(encodeURIComponent).join("/").replace(/^([A-Za-z])%3A/, "$1:")}`;

export function transcriptDir(root: string, id: string): string {
  return join(root, "brain", id, ".system_generated", "logs");
}

export function buildAntigravityRoot(root: string, convs: FixtureConv[], opts: { index?: "ok" | "missing" | "drift" } = {}): void {
  mkdirSync(join(root, "brain"), { recursive: true });
  for (const c of convs) {
    if (c.indexOnly) continue;
    if (c.only) {
      mkdirSync(join(root, "conversations"), { recursive: true });
      writeFileSync(join(root, "conversations", `${c.id}.${c.only}`), Buffer.from(`${SECRET_MARKER} opaque bytes`));
      continue;
    }
    const dir = transcriptDir(root, c.id);
    mkdirSync(dir, { recursive: true });
    const mtime = new Date(c.mtimeMs ?? T0 + 3_600_000);
    for (const [name, steps] of [["transcript_full.jsonl", c.full], ["transcript.jsonl", c.compact]] as const) {
      if (!steps) continue;
      const p = join(dir, name);
      writeFileSync(p, steps.map((s) => JSON.stringify(s)).join("\n") + "\n" + (c.tail ?? ""));
      utimesSync(p, mtime, mtime);
    }
  }
  if ((opts.index ?? "ok") === "missing") return;
  const db = new DatabaseSync(join(root, "conversation_summaries.db"));
  try {
    db.exec("PRAGMA journal_mode=WAL");
    const drift = opts.index === "drift";
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      ${drift ? "" : 'workspace_uris TEXT NOT NULL DEFAULT "",'}
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT NOT NULL DEFAULT "",
      auth_blob TEXT NOT NULL DEFAULT ""
    )`);
    const ins = drift
      ? db.prepare("INSERT INTO conversation_summaries (conversation_id, title, parent_conversation_id, auth_blob) VALUES (?, ?, ?, ?)")
      : db.prepare("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id, auth_blob) VALUES (?, ?, ?, ?, ?)");
    for (const c of convs) {
      if (c.only) continue;
      const uris = c.cwd ? JSON.stringify([fileUri(c.cwd)]) : "";
      if (drift) ins.run(c.id, c.title ?? "", c.parent ?? "", SECRET_MARKER);
      else ins.run(c.id, c.title ?? "", uris, c.parent ?? "", SECRET_MARKER);
    }
  } finally {
    db.close();
  }
}
