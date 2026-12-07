// The fake T3 Code keeps what the real one keeps for a settle (tests of the history rule read it back).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeT3 } from "./fake-t3.ts";

test("fake settleThread stores the settledAt it is given, else the time of the call; unsettle clears it", async () => {
  const f = fakeT3();
  f.threads.set("t1", { id: "t1", projectId: "p1", instanceId: "claudeAgent", archived: false, title: "t", updatedAt: 0 });
  f.threads.set("t2", { id: "t2", projectId: "p1", instanceId: "claudeAgent", archived: false, title: "t", updatedAt: 0 });
  await f.api.settleThread("t1", "2026-07-01T00:00:00.000Z");
  assert.equal(f.threads.get("t1")!.settledAt, "2026-07-01T00:00:00.000Z");
  assert.equal(f.threads.get("t1")!.settledOverride, "settled");
  const before = Date.now();
  await f.api.settleThread("t2");
  assert.ok(Date.parse(f.threads.get("t2")!.settledAt!) >= before - 1000);
  await f.api.unsettleThread("t1");
  assert.equal(f.threads.get("t1")!.settledAt, null);
  assert.equal(f.threads.get("t1")!.settledOverride, "active");
});

test("fake importSessions takes a file whose time is a moment ahead of the clock (file systems round it up), never one parked ahead", async () => {
  const { mkdtempSync, writeFileSync, utimesSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "t3sm-fake-"));
  try {
    const f = fakeT3();
    const p = (await f.api.createProject("C:/work/demo", "demo")) as { id: string };
    const fresh = join(dir, "11111111-1111-4111-8111-111111111111.jsonl");
    const parked = join(dir, "22222222-2222-4222-8222-222222222222.jsonl");
    for (const x of [fresh, parked]) writeFileSync(x, "{}\n");
    const now = Date.now();
    utimesSync(fresh, (now + 500) / 1000, (now + 500) / 1000);
    utimesSync(parked, (now + 3_600_000) / 1000, (now + 3_600_000) / 1000);
    f.files.push({ path: fresh, root: "C:/work/demo", threadId: "import:claudeAgent:fresh" }, { path: parked, root: "C:/work/demo", threadId: "import:claudeAgent:parked" });
    await f.api.scanSessions();
    await f.api.importSessions(p.id, "C:/work/demo");
    assert.ok(f.threads.has("import:claudeAgent:fresh"));
    assert.ok(!f.threads.has("import:claudeAgent:parked"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
