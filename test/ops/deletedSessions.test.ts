// recover --deleted's rows: the plan's items skipped `deleted-in-t3`, newest first, with a title read from the
// transcript (emails masked) and the unread counts that say whether the list can be trusted yet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PlanItem, SkipReason } from "../../src/core/types.ts";
import { listDeleted } from "../../src/ops/deletedSessions.ts";
import { sess, uuid } from "../plan/helpers.ts";
import { tempDir } from "../tempDir.ts";

function skipped(reason: SkipReason, o: { id: string; updatedAt?: string; path?: string; accountId?: string | null; cwd?: string | null }): PlanItem {
  return { session: sess({ nativeId: o.id, updatedAt: o.updatedAt ?? "2026-12-01T10:00:00.000Z", path: o.path, accountId: o.accountId, cwd: o.cwd }), action: { kind: "skip", reason }, notes: [] };
}

const noTitle = async (): Promise<string | null> => null;
const counts = { unread: 0, unreadable: 0 };

test("rows come back newest first, a tie by id, an unparseable date last", async () => {
  const items = [
    skipped("deleted-in-t3", { id: uuid(1), updatedAt: "2026-12-01T10:00:00.000Z" }),
    skipped("deleted-in-t3", { id: uuid(2), updatedAt: "2026-12-05T10:00:00.000Z" }),
    skipped("deleted-in-t3", { id: uuid(9), updatedAt: "not a date" }),
    skipped("deleted-in-t3", { id: uuid(3), updatedAt: "2026-12-03T10:00:00.000Z" }),
    skipped("deleted-in-t3", { id: uuid(5), updatedAt: "2026-12-03T10:00:00.000Z" }),
    skipped("deleted-in-t3", { id: uuid(4), updatedAt: "2026-12-03T10:00:00.000Z" }),
  ];
  const out = await listDeleted({ items, t3Sessions: counts }, { title: noTitle });
  assert.deepEqual(out.sessions.map((s) => s.id), [uuid(2), uuid(3), uuid(4), uuid(5), uuid(1), uuid(9)]);
  assert.equal(out.sessions[0]!.lastActivity, "2026-12-05T10:00:00.000Z");
});

test("a row carries the session's account, folder and last activity", async () => {
  const items = [skipped("deleted-in-t3", { id: uuid(1), accountId: "claude-org", cwd: "C:/work/demo", updatedAt: "2026-12-02T08:00:00.000Z" })];
  const out = await listDeleted({ items, t3Sessions: counts }, { title: async () => "Fix the login form" });
  assert.deepEqual(out.sessions, [{ id: uuid(1), account: "claude-org", cwd: "C:/work/demo", lastActivity: "2026-12-02T08:00:00.000Z", title: "Fix the login form" }]);
});

test("only `deleted-in-t3` skips are rows; other skips and imports are left out", async () => {
  const items: PlanItem[] = [
    skipped("t3-native-unknown", { id: uuid(1) }),
    skipped("already-in-t3", { id: uuid(2) }),
    skipped("orphaned-in-t3", { id: uuid(3) }),
    skipped("deleted-in-t3", { id: uuid(4) }),
    { session: sess({ nativeId: uuid(5) }), action: { kind: "import", projectRoot: "C:/work/demo", instanceId: "claudeAgent", expectedThreadId: "t" }, notes: [] },
  ];
  const out = await listDeleted({ items, t3Sessions: counts }, { title: noTitle });
  assert.deepEqual(out.sessions.map((s) => s.id), [uuid(4)]);
});

test("the same session id twice (a fork kept in two accounts) gives one row: the newest, the copy `recover <id>` brings back", async () => {
  const items = [
    skipped("deleted-in-t3", { id: uuid(1), accountId: "claudeAgent", cwd: "C:/work/old", updatedAt: "2026-12-01T10:00:00.000Z" }),
    skipped("deleted-in-t3", { id: uuid(1), accountId: "claude-org", cwd: "C:/work/demo", updatedAt: "2026-12-04T10:00:00.000Z" }),
  ];
  const read: string[] = [];
  const out = await listDeleted({ items, t3Sessions: counts }, { title: async (f) => { read.push(f); return null; } });
  assert.equal(out.sessions.length, 1);
  assert.deepEqual([out.sessions[0]!.account, out.sessions[0]!.cwd, out.sessions[0]!.lastActivity], ["claude-org", "C:/work/demo", "2026-12-04T10:00:00.000Z"]);
  assert.deepEqual(read, [items[1]!.session.file.path], "one title read per row, from the newest copy");
});

test("the same session id twice with the same date, or an unparseable one: the first item seen", async () => {
  const tie = [
    skipped("deleted-in-t3", { id: uuid(1), accountId: "claudeAgent", updatedAt: "2026-12-04T10:00:00.000Z" }),
    skipped("deleted-in-t3", { id: uuid(1), accountId: "claude-org", updatedAt: "2026-12-04T10:00:00.000Z" }),
  ];
  assert.equal((await listDeleted({ items: tie, t3Sessions: counts }, { title: noTitle })).sessions[0]!.account, "claudeAgent");
  const bad = [
    skipped("deleted-in-t3", { id: uuid(1), accountId: "claudeAgent", updatedAt: "2026-12-01T10:00:00.000Z" }),
    skipped("deleted-in-t3", { id: uuid(1), accountId: "claude-org", updatedAt: "not a date" }),
  ];
  assert.equal((await listDeleted({ items: bad, t3Sessions: counts }, { title: noTitle })).sessions[0]!.account, "claudeAgent");
});

test("a title reader that throws for one file gives null there and keeps the other rows", async () => {
  const items = [
    skipped("deleted-in-t3", { id: uuid(1), path: "C:/Users/demo/.claude/projects/C--work-demo/a.jsonl", updatedAt: "2026-12-02T10:00:00.000Z" }),
    skipped("deleted-in-t3", { id: uuid(2), path: "C:/Users/demo/.claude/projects/C--work-demo/b.jsonl", updatedAt: "2026-12-01T10:00:00.000Z" }),
    skipped("deleted-in-t3", { id: uuid(3), path: "C:/Users/demo/.claude/projects/C--work-demo/c.jsonl", updatedAt: "2026-12-03T10:00:00.000Z" }),
  ];
  const title = async (f: string): Promise<string | null> => {
    if (f.endsWith("a.jsonl")) throw new Error("EACCES");
    return f.endsWith("b.jsonl") ? "" : "Tidy the readme";
  };
  const out = await listDeleted({ items, t3Sessions: counts }, { title });
  assert.deepEqual(out.sessions.map((s) => [s.id, s.title]), [[uuid(3), "Tidy the readme"], [uuid(1), null], [uuid(2), null]]);
});

test("an email in the first user message is masked in the title (default reader)", async () => {
  const dir = tempDir("t3sm-deleted-");
  const file = join(dir, `${uuid(1)}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "user", message: { role: "user", content: "ask ana@example.com about it" } }) + "\n");
  const out = await listDeleted({ items: [skipped("deleted-in-t3", { id: uuid(1), path: file })], t3Sessions: counts });
  const t = out.sessions[0]!.title;
  assert.ok(t !== null);
  assert.match(t, /a\*\*\*@example\.com/);
  assert.doesNotMatch(t, /ana@example\.com/);
});

test("an email across the middle of a long title is masked before the title is cut", async () => {
  const dir = tempDir("t3sm-deleted-");
  const file = join(dir, `${uuid(1)}.jsonl`);
  const text = `${"x".repeat(35)} ana.longname@example.com ${"y".repeat(60)}`;
  writeFileSync(file, JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
  const out = await listDeleted({ items: [skipped("deleted-in-t3", { id: uuid(1), path: file })], t3Sessions: counts });
  const t = out.sessions[0]!.title;
  assert.ok(t !== null);
  assert.doesNotMatch(t, /ana\./, "no part of the local part survives the cut");
  assert.ok([...t].length <= 80, "at most 80 characters");
});

test("an injected reader's title is masked too", async () => {
  const items = [skipped("deleted-in-t3", { id: uuid(1) })];
  const out = await listDeleted({ items, t3Sessions: counts }, { title: async () => "mail ana@example.com" });
  assert.equal(out.sessions[0]!.title, "mail a***@example.com");
});

test("unread threads make the list incomplete and carry both counts", async () => {
  const out = await listDeleted({ items: [], t3Sessions: { unread: 2, unreadable: 1 } }, { title: noTitle });
  assert.deepEqual(out, { sessions: [], unread: 2, unreadable: 1, incomplete: true });
});

test("every thread read: complete", async () => {
  const out = await listDeleted({ items: [], t3Sessions: { unread: 0, unreadable: 0 } }, { title: noTitle });
  assert.deepEqual(out, { sessions: [], unread: 0, unreadable: 0, incomplete: false });
});

test("a plan that did not read T3 Code's threads is incomplete, with zero counts", async () => {
  const out = await listDeleted({ items: [] }, { title: noTitle });
  assert.deepEqual(out, { sessions: [], unread: 0, unreadable: 0, incomplete: true });
});
