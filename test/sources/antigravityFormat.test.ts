import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mergeTranscripts, renderSteps, unwrapUserInput, workspaceCwd, type AgStep,
} from "../../src/sources/antigravityFormat.ts";

const T = (s: number): string => new Date(Date.UTC(2026, 5, 9, 21, 0, s)).toISOString().replace(".000", "");
const line = (o: Record<string, unknown>): string => JSON.stringify(o);
const lines = (...o: Record<string, unknown>[]): string => o.map(line).join("\n") + "\n";
const user = (i: number, text: string): Record<string, unknown> =>
  ({ step_index: i, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: T(i), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
const model = (i: number, content: string, calls: { name: string; args: unknown }[] = []): Record<string, unknown> =>
  ({ step_index: i, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: T(i), content, thinking: "secret plan", tool_calls: calls });
const result = (i: number, content: string, type = "GENERIC", extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ step_index: i, source: "MODEL", type, status: "DONE", created_at: T(i), content, ...extra });
const steps = (...o: Record<string, unknown>[]): AgStep[] => mergeTranscripts(lines(...o), null).steps;
const texts = (s: AgStep[]): string[] => renderSteps(s).messages.map((m) => `${m.role}: ${m.text}`);

test("merge: full wins per step_index; compact fills the gaps; truncated only when a step taken from compact was cut", () => {
  const compact = lines(user(0, "first"), model(1, "head <truncated 500 bytes> tail"), model(2, "short"));
  const full = lines(model(1, "the whole answer"), model(2, "short"));
  const m = mergeTranscripts(full, compact);
  assert.deepEqual(m.steps.map((s) => s.index), [0, 1, 2]);
  assert.equal(m.steps[1]!.content, "the whole answer");
  assert.equal(m.truncated, false);
  const cut = mergeTranscripts(lines(user(0, "first")), compact);
  assert.equal(cut.truncated, true);
});

test("merge: within one file the last line of an index wins; steps sort by index; unindexed steps follow in file order", () => {
  const noIndex = result(0, "tail step");
  delete noIndex.step_index;
  const m = mergeTranscripts(lines(model(4, "after"), model(2, "old"), model(2, "new"), noIndex, user(0, "go")), null);
  assert.deepEqual(m.steps.map((s) => s.index), [0, 2, 4, -1]);
  assert.equal(m.steps[1]!.content, "new");
  assert.equal(m.steps[3]!.content, "tail step");
});

test("merge: a half line at the end and CRLF endings are ignored, never counted bad; a line that is not JSON is", () => {
  const text = `${line(user(0, "hi"))}\r\n${line(model(1, "hello"))}\r\nnot json\r\n{"step_index":2,"type":"PLANN`;
  const m = mergeTranscripts(text, null);
  assert.deepEqual(m.steps.map((s) => s.index), [0, 1]);
  assert.equal(m.badLines, 1);
  assert.equal(mergeTranscripts(null, null).steps.length, 0);
});

test("unwrap: the text inside the first USER_REQUEST, trimmed; the whole content without the tag; metadata blocks removed", () => {
  assert.equal(unwrapUserInput("<USER_REQUEST>\n  fix it \n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>"), "fix it");
  assert.equal(unwrapUserInput("plain words\n<USER_SETTINGS_CHANGE>\nmode\n</USER_SETTINGS_CHANGE>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>"), "plain words");
  assert.equal(unwrapUserInput("<USER_REQUEST>\nno end"), "no end");
});

test("render: USER_INPUT -> user, PLANNER_RESPONSE from MODEL -> assistant, thinking dropped; timestamps ISO UTC", () => {
  const r = renderSteps(steps(user(0, "Olá, põe o ícone"), model(1, "Feito: ação concluída.")));
  assert.deepEqual(r.messages, [
    { role: "user", text: "Olá, põe o ícone", timestamp: "2026-06-09T21:00:00.000Z" },
    { role: "assistant", text: "Feito: ação concluída.", timestamp: "2026-06-09T21:00:01.000Z" },
  ]);
  assert.equal(r.userPrompts, 1);
  assert.ok(!JSON.stringify(r.messages).includes("secret plan"));
});

test("render: two calls pair with the next two results in order; Created At / Completed At lines removed", () => {
  const out = texts(steps(
    user(0, "list"),
    model(1, "Checking.", [{ name: "list_dir", args: { DirectoryPath: "C:/work/demo" } }, { name: "run_command", args: { CommandLine: "git status" } }]),
    result(2, "Created At: 2026-06-09T21:00:02Z\nCompleted At: 2026-06-09T21:00:03Z\na.txt", "LIST_DIRECTORY"),
    result(3, "clean", "RUN_COMMAND"),
  ));
  assert.deepEqual(out, [
    "user: list",
    "assistant: Checking.",
    "assistant: [tool list_dir] C:/work/demo → a.txt",
    "assistant: [tool run_command] git status → clean",
  ]);
});

test("render: an ERROR result shows its error; a call left without a result is written without the arrow", () => {
  const out = texts(steps(
    user(0, "go"),
    model(1, "", [{ name: "run_command", args: { CommandLine: "npm test" } }, { name: "view_file", args: { Path: "a.ts" } }]),
    result(2, "ignored", "GENERIC", { status: "ERROR", error: "Permission prompt timed out" }),
    user(3, "next"),
  ));
  assert.deepEqual(out, [
    "user: go",
    "assistant: [tool run_command] npm test → Permission prompt timed out",
    "assistant: [tool view_file] a.ts",
    "user: next",
  ]);
});

test("render: a result with no waiting call is written under its own type and counted; later calls still pair with their own results", () => {
  const r = renderSteps(steps(
    user(0, "check"),
    model(1, "Let me look."),
    result(2, "Output: ok", "RUN_COMMAND"),
    model(3, "", [{ name: "view_file", args: { Path: "b.ts" } }]),
    result(4, "contents", "VIEW_FILE"),
  ));
  assert.deepEqual(r.messages.map((m) => m.text), ["check", "Let me look.", "[tool run_command] → Output: ok", "[tool view_file] b.ts → contents"]);
  assert.equal(r.orphanResults, 1);
});

test("render: an unknown type while calls wait is their result (counted); elsewhere it is dropped (counted)", () => {
  const r = renderSteps(steps(
    user(0, "go"),
    model(1, "", [{ name: "browse", args: { Url: "https://example.com" } }]),
    result(2, "page text", "BROWSER_ACTION"),
    result(3, "noise", "NEW_THING"),
  ));
  assert.deepEqual(r.messages.map((m) => m.text), ["go", "[tool browse] https://example.com → page text"]);
  assert.deepEqual([...r.unknownTypes], [["BROWSER_ACTION", 1], ["NEW_THING", 1]]);
});

test("render: local media is shown; ERROR_MESSAGE -> a warning note; system, checkpoint, ephemeral and history steps dropped", () => {
  const out = texts(steps(
    { ...user(0, "see this"), media: [{ mimeType: "image/png", uri: "file:///C:/work/demo/shot%201.png" }] },
    { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: T(1), content: "rules" },
    { step_index: 2, source: "SYSTEM", type: "EPHEMERAL_MESSAGE", status: "DONE", created_at: T(2), content: "reminder" },
    { step_index: 3, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: T(3), content: "{{ CHECKPOINT 0 }} summary" },
    { step_index: 4, source: "SYSTEM", type: "CONVERSATION_HISTORY", status: "DONE", created_at: T(4), content: "replay" },
    { step_index: 5, source: "SYSTEM", type: "ERROR_MESSAGE", status: "DONE", created_at: T(5), error: "The model API is overloaded.", content: "" },
  ));
  assert.deepEqual(out, ["user: see this\n\n![shot 1.png](<file:///C:/work/demo/shot%201.png>)", "assistant: > [!WARNING]\n> The model API is overloaded."]);
});

test("render: each call carries its step; what a step made is shown in the conversation, outside the section", () => {
  const r = renderSteps(steps(
    user(0, "draw"),
    model(1, "", [{ name: "run_command", args: { CommandLine: "make" } }, { name: "generate_image", args: { ImageName: "logo" } }, { name: "view_file", args: { Path: "a.ts" } }]),
    { ...result(2, "", "RUN_COMMAND"), status: "ERROR", error: "denied" },
    { ...result(3, "made", "GENERATE_IMAGE"), media: [{ mimeType: "image/png", uri: "file:///C:/b/logo.png" }] },
  ));
  assert.deepEqual(r.messages.map((m) => [m.tool?.title ?? m.text, m.tool?.failed ?? null]), [
    ["draw", null], ["**Ran a command**", true], ["**generate\\_image**", false], ["![logo.png](<file:///C:/b/logo.png>)", null], ["**Read** `a.ts`", false],
  ]);
});

test("render: a tool call longer than 500 characters is clipped with …; an only-hidden conversation has no user prompt", () => {
  const long = "x".repeat(800);
  const r = renderSteps(steps(model(0, "", [{ name: "write_file", args: { Content: long } }]), result(1, "done")));
  const t = r.messages[0]!.text;
  assert.ok(t.startsWith("[tool write_file] xxx"));
  assert.ok(t.endsWith("…"));
  assert.equal(t.length, "[tool write_file] ".length + 501);
  assert.equal(r.userPrompts, 0);
});

test("cwd: the first file: URI, percent-decoded, drive letter without the leading slash; anything else -> null", () => {
  assert.equal(workspaceCwd(JSON.stringify(["file:///C:/work/demo%20app"])), "C:/work/demo app");
  assert.equal(workspaceCwd(JSON.stringify(["file:///c%3A/work/demo"])), "c:/work/demo");
  assert.equal(workspaceCwd(JSON.stringify(["file:///home/u/app"])), "/home/u/app");
  assert.equal(workspaceCwd(JSON.stringify(["vscode-remote://ssh/x", "file:///C:/work/two"])), "C:/work/two");
  assert.equal(workspaceCwd(JSON.stringify(["vscode-remote://ssh/x"])), null);
  assert.equal(workspaceCwd("not json"), null);
  assert.equal(workspaceCwd(JSON.stringify(["file:///C:/bad%E0%A4%A"])), null);
  assert.equal(workspaceCwd(null), null);
  assert.equal(workspaceCwd(""), null);
});

test("merge: steps without an index come from the full file when it exists (never twice), else from the compact one", () => {
  const plain = result(0, "unindexed");
  delete plain.step_index;
  assert.equal(mergeTranscripts(lines(plain), lines(plain)).steps.length, 1);
  assert.equal(mergeTranscripts(null, lines(plain)).steps.length, 1);
});

test("merge: a complete last line without a trailing newline is kept; a half one is not", () => {
  assert.deepEqual(mergeTranscripts(`${line(user(0, "a"))}\n${line(model(1, "b"))}`, null).steps.map((s) => s.index), [0, 1]);
  assert.deepEqual(mergeTranscripts(`${line(user(0, "a"))}\n{"step_index":1,"type":"PLAN`, null).steps.map((s) => s.index), [0]);
});

test("render: with no created_at anywhere, the given fallback time is used instead of 1970", () => {
  const s = steps({ ...user(0, "hi"), created_at: null }, { ...model(1, "yo"), created_at: "not a date" });
  assert.deepEqual(renderSteps(s, "2026-06-09T20:00:00.000Z").messages.map((m) => m.timestamp), ["2026-06-09T20:00:00.000Z", "2026-06-09T20:00:00.000Z"]);
});

test("render: a source or status written with a prefix (CORTEX_STEP_SOURCE_MODEL, CORTEX_STEP_STATUS_ERROR) is read as MODEL / ERROR", () => {
  const out = texts(steps(
    user(0, "go"),
    { ...model(1, "Working.", [{ name: "run_command", args: { CommandLine: "make" } }]), source: "CORTEX_STEP_SOURCE_MODEL" },
    { ...result(2, "x"), status: "CORTEX_STEP_STATUS_ERROR", error: "failed" },
  ));
  assert.deepEqual(out, ["user: go", "assistant: Working.", "assistant: [tool run_command] make → failed"]);
});
