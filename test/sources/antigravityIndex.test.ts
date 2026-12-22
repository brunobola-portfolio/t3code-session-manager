import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANTIGRAVITY_REQUIRED, readIndex } from "../../src/sources/antigravityIndex.ts";
import { HarnessSchemaError, SourceBusyError } from "../../src/sources/types.ts";
import { SECRET_MARKER, buildAntigravityRoot, modelStep, userStep } from "../fixtures/antigravity/build.ts";

function temp(): { root: string; tmp: string; done(): void } {
  const base = mkdtempSync(join(tmpdir(), "t3sm-ag-index-"));
  return { root: join(base, "root"), tmp: join(base, "tmp"), done: () => rmSync(base, { recursive: true, force: true }) };
}

function fingerprint(dir: string): string {
  return readdirSync(dir).sort().map((f) => {
    const p = join(dir, f);
    const st = statSync(p);
    return st.isFile() ? `${f}:${st.mtimeMs}:${createHash("sha256").update(readFileSync(p)).digest("hex")}` : `${f}/`;
  }).join("\n");
}

const steps = [userStep(0, "hi"), modelStep(1, "hello")];

test("index: rows with the folder decoded, the title and the parent; the source folder is unchanged and gets no -shm", async () => {
  const t = temp();
  try {
    buildAntigravityRoot(t.root, [
      { id: "conv-a", full: steps, cwd: "C:/work/demo app", title: "Fix the icon" },
      { id: "conv-b", full: steps, cwd: null, parent: "conv-a" },
    ]);
    const before = fingerprint(t.root);
    const rows = await readIndex(join(t.root, "conversation_summaries.db"), t.tmp);
    assert.deepEqual(rows.get("conv-a"), { id: "conv-a", title: "Fix the icon", cwd: "C:/work/demo app", parent: null });
    assert.deepEqual(rows.get("conv-b"), { id: "conv-b", title: null, cwd: null, parent: "conv-a" });
    assert.equal(fingerprint(t.root), before);
    assert.ok(!readdirSync(t.root).some((f) => f.endsWith("-shm")));
    assert.ok(!JSON.stringify([...rows.values()]).includes(SECRET_MARKER));
    assert.deepEqual(readdirSync(t.tmp), []);
    assert.deepEqual([...ANTIGRAVITY_REQUIRED], ["conversation_id", "title", "workspace_uris", "parent_conversation_id"]);
  } finally {
    t.done();
  }
});

test("index: a missing column -> HarnessSchemaError naming it; a missing database -> ENOENT; the temp folder is left empty", async () => {
  const t = temp();
  try {
    buildAntigravityRoot(t.root, [{ id: "conv-a", full: steps }], { index: "drift" });
    await assert.rejects(readIndex(join(t.root, "conversation_summaries.db"), t.tmp),
      (e: unknown) => e instanceof HarnessSchemaError && e.harness === "antigravity" && /workspace_uris/.test(e.message));
    assert.deepEqual(readdirSync(t.tmp), []);
    await assert.rejects(readIndex(join(t.root, "nope.db"), t.tmp), (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT");
  } finally {
    t.done();
  }
});

test("index: a file that is not a database -> an error, and the temp folder is left empty", async () => {
  const t = temp();
  try {
    buildAntigravityRoot(t.root, [{ id: "conv-a", full: steps }], { index: "missing" });
    appendFileSync(join(t.root, "conversation_summaries.db"), "not sqlite at all, just text".repeat(20));
    await assert.rejects(readIndex(join(t.root, "conversation_summaries.db"), t.tmp));
    assert.deepEqual(readdirSync(t.tmp), []);
  } finally {
    t.done();
  }
});

test("index: a source that changes during every copy -> SourceBusyError, nothing left behind", async () => {
  const t = temp();
  try {
    buildAntigravityRoot(t.root, [{ id: "conv-a", full: steps }]);
    const db = join(t.root, "conversation_summaries.db");
    await assert.rejects(readIndex(db, t.tmp, { afterCopy: () => { appendFileSync(`${db}-wal`, "x"); } }),
      (e: unknown) => e instanceof SourceBusyError);
    assert.deepEqual(readdirSync(t.tmp), []);
  } finally {
    t.done();
  }
});
