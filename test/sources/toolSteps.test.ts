import { test } from "node:test";
import assert from "node:assert/strict";
import { artifactLinks, describeTool, errorNote, mediaMarkdown, renderToolSteps, STEP_TEXT_MAX, withResult } from "../../src/sources/toolSteps.ts";

const one = (name: string, args: unknown, out: string | null = null, failed = false): string =>
  renderToolSteps([withResult(describeTool(name, args), out, failed)]);

test("a group of steps is one closed section: the count, then each step with its command and its output in code blocks", () => {
  const text = renderToolSteps([
    withResult(describeTool("run_command", { CommandLine: "git status", WaitMsBeforeAsync: 5, toolSummary: "Check the tree" }), "Command exited with code 0.\n\nCommand output:\nclean\r\n", false),
    withResult(describeTool("read_file", { Path: "C:\\work\\demo\\a.ts" }), "1: const a = 1", false),
  ]);
  assert.equal(text, [
    "<details>", "<summary>Worked through 2 steps</summary>", "",
    "**Ran a command** · Check the tree", "", "```sh", "git status", "```", "", "```text", "clean", "```", "",
    "**Read** `C:\\work\\demo\\a.ts`", "", "</details>",
  ].join("\n"));
});

test("one step is counted in the singular and a failed one says so, with its error", () => {
  const text = one("bash", { command: "make" }, "no rule to make target", true);
  assert.match(text, /<summary>Worked through 1 step · 1 failed<\/summary>/);
  assert.match(text, /\*\*Ran a command\*\* · failed/);
  assert.match(text, /no rule to make target/);
});

test("a command that exits with another code than 0 is a failed step", () => {
  const text = one("run_command", { CommandLine: "npm test" }, "Command exited with code 1.\n\nCommand output:\nboom");
  assert.match(text, /1 failed/);
  assert.match(text, /exit code 1/);
  assert.match(text, /```text\nboom\n```/);
});

test("PowerShell is highlighted as PowerShell", () => {
  assert.match(one("run_command", { CommandLine: "$x = Get-ChildItem" }), /```powershell\n/);
});

test("the task list is shown once, in its last state, and is not a step", () => {
  const steps = (a: string, b: string): unknown => ({ steps: [{ status: a, title: "Inspect" }, { status: b, title: "Build" }] });
  const text = renderToolSteps([
    withResult(describeTool("update_steps", steps("in_progress", "pending")), "OK", false),
    withResult(describeTool("bash", { command: "ls" }), "a", false),
    withResult(describeTool("update_steps", steps("done", "in_progress")), "OK", false),
  ]);
  assert.match(text, /Worked through 1 step</);
  assert.equal(text.match(/Inspect/g)!.length, 1);
  assert.ok(text.includes("- [x] Inspect\n- [ ] Build"));
  assert.ok(!text.includes("OK"));
});

test("OpenCode's and Codex's task lists are task lists too", () => {
  assert.ok(one("todowrite", { todos: [{ content: "A", status: "completed" }] }).includes("- [x] A"));
  assert.ok(one("update_plan", { plan: [{ step: "B", status: "pending" }] }).includes("- [ ] B"));
  assert.match(one("todowrite", { todos: [{ content: "A", status: "completed" }] }), /<summary>Task list<\/summary>/);
});

test("a new file is named with its size, never dumped; an edit is a diff", () => {
  const w = one("write_file", { Path: "C:/w/index.html", Content: "<html>\n</html>\n" }, "Created file.");
  assert.ok(w.includes("**Wrote** `C:/w/index.html` · 2 lines"));
  assert.ok(!w.includes("<html>"));
  const e = one("edit", { filePath: "a.ts", oldString: "let a", newString: "const a" }, "ok");
  assert.ok(e.includes("**Edited** `a.ts`"));
  assert.ok(e.includes("```diff\n- let a\n+ const a\n```"));
  assert.ok(one("apply_patch", "*** Begin Patch\n+x", "Done!").includes("```diff\n*** Begin Patch\n+x\n```"));
});

test("an artifact made for the user is linked once with its summary, unless the answer links it; an internal one is not", () => {
  const made = (UserFacing: boolean) => describeTool("write_file", { Path: "C:\\b\\my page (1).html", Content: "x", ArtifactMetadata: { Summary: "A *live* page", UserFacing } });
  assert.ok(!renderToolSteps([made(true)]).includes("file:///"), "not inside the section");
  assert.equal(artifactLinks([made(true), made(true)], "Done."), "**[my page (1).html](<file:///C:/b/my%20page%20(1).html>)**\n\n> A \\*live\\* page");
  assert.equal(artifactLinks([made(true)], "See [it](<file:///C:/b/my page (1).html>)."), "");
  assert.equal(artifactLinks([made(false)], ""), "");
});

test("text from a tool never breaks out of the section", () => {
  const text = one("bash", { command: "echo '```'\n</details>" }, "```\n</details>");
  assert.ok(text.includes("````sh\n") && text.includes("````text\n"));
  const odd = one("weird<b>tool", { a: "x", b: "y" });
  assert.ok(!odd.includes("<b>"));
  assert.ok(!one("run_command", { CommandLine: "x", toolSummary: "</details><img>\n# T" }).includes("</details><img>"));
});

test("long inputs and outputs are cut, and an unknown tool keeps its name and input", () => {
  const text = one("bash", { command: "x".repeat(9000) }, "y".repeat(9000));
  assert.ok(text.length < STEP_TEXT_MAX * 2 + 300, String(text.length));
  assert.ok(text.includes("…"));
  const u = one("mcp_browser_click", { x: 1, y: 2 }, "clicked");
  assert.ok(u.includes("**mcp\\_browser\\_click**") && u.includes('{"x":1,"y":2}') && u.includes("clicked"));
});

test("search, listing and web steps name what was looked for", () => {
  assert.ok(one("grep", { pattern: "TODO", include: "*.ts" }, "a.ts:1").includes("**Searched** `TODO`"));
  assert.ok(one("list_dir", { DirectoryPath: "C:/w" }, "a").includes("**Listed** `C:/w`"));
  assert.ok(one("web_search", "node test runner").includes("**Searched the web** `node test runner`"));
});

test("malformed arguments never throw", () => {
  for (const a of [null, undefined, 3, [], { steps: 4 }, { steps: [null, {}] }, { CommandLine: 5 }, { ArtifactMetadata: 1 }]) {
    for (const n of ["update_steps", "run_command", "write_file", "edit", "read_file", "", "grep"]) assert.equal(typeof one(n, a, null), "string");
  }
});

test("media: a local image or video is shown, another local file is a link, the rest is named", () => {
  assert.equal(mediaMarkdown("file:///C:/b/shot%201.png"), "![shot 1.png](<file:///C:/b/shot%201.png>)");
  assert.equal(mediaMarkdown("file:///C:/b/run.webm"), "![run.webm](<file:///C:/b/run.webm>)");
  assert.equal(mediaMarkdown("file:///C:/b/report.pdf"), "[report.pdf](<file:///C:/b/report.pdf>)");
  assert.equal(mediaMarkdown("https://example.com/x.png"), "[attachment: x.png]");
});

test("media on another machine is only named: showing it would contact that machine", () => {
  for (const u of ["file://host/share/x.png", "file:////host/share/x.png", "file:\\\\host\\share\\x.png", "file:///%5C%5Chost/share/x.png", "file:///%2Fhost/share/x.png", "file:///%3F%3F/UNC/host/x.png", "file:///C:/b/%zz/x.png"]) assert.equal(mediaMarkdown(u), "[attachment: x.png]", u);
  assert.equal(mediaMarkdown("file://localhost/C:/b/x.png"), "![x.png](<file:///C:/b/x.png>)");
  for (const TargetFile of ["file://host/share/x.html", "/.//host/share/x.html", "/a/..//host/share/x.html", "\\.\\\\host\\share\\x.html", "\\a\\..\\\\host\\share\\x.html"]) {
    const page = describeTool("write_file", { TargetFile, ArtifactMetadata: { UserFacing: true } });
    assert.equal(artifactLinks([withResult(page, "", false)], ""), "", TargetFile);
  }
});

test("the name of refused media cannot write Markdown of its own", () => {
  const out = mediaMarkdown("file://h/s/a%5D%0A%0A!%5Bx%5D(%3Cfile:%2F%2Fhost%2Fs%2Fx.png%3E)");
  assert.ok(!out.includes("\n") && !/(?<!\\)[[\]<>]/.test(out.slice(1, -1)), out);
});

test("an error is a warning note", () => {
  assert.equal(errorNote("quota\nexceeded"), "> [!WARNING]\n> quota\n> exceeded");
});
