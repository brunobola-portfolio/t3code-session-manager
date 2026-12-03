// joinCloud (spec 2026-11-28 §4.2): invented records only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cloudLeaf, joinCloud, joinNoteText, type JoinOptions } from "../../src/cloud/join.ts";
import type { CloudEntry } from "../../src/cloud/decode.ts";
import { CLOUD_PROVENANCE_TYPE } from "../../src/cloud/transcript.ts";

const rec = (uuid: string, parent: string | null, type: "user" | "assistant", extra: Record<string, unknown> = {}): CloudEntry => ({
  type, uuid, parentUuid: parent, sessionId: "old-session", cwd: "C:/work/demo", timestamp: `2026-11-20T10:00:${uuid.replace(/\D/g, "").padStart(2, "0")}.000Z`,
  message: { role: type, content: `invented ${uuid}` }, ...extra,
});
const buf = (rs: Record<string, unknown>[]): Buffer => Buffer.from(rs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
const parse = (text: string): Record<string, unknown>[] => text.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

const base = [rec("c1", null, "user"), rec("c2", "c1", "assistant"), rec("c3", "c2", "user"), rec("c4", "c3", "assistant")];
const opts = (over: Partial<JoinOptions> = {}): JoinOptions => ({
  sessionId: "rev-session", fromSessionId: "old-session", cwd: "C:/work/demo-wt", gitBranch: "feature/notes", title: "Sketch the notes",
  provenance: { fromCloudSession: "session_01Abc", fromAccount: "claudeAgent", lastEventAt: "2026-11-21T09:00:00.000Z", entries: 8 }, ...over,
});

test("joinCloud: the cloud's newest turn already here: nothing", async () => {
  assert.deepEqual(await joinCloud(buf(base), base, opts()), { kind: "nothing" });
  assert.equal(cloudLeaf(base), "c4");
});

test("joinCloud: a straight continuation (no turns here after the fork): one chain, no note", async () => {
  const cloud = [...base, rec("c5", "c4", "user"), rec("c6", "c5", "assistant")];
  const local = buf([...base, { type: "last-prompt", leafUuid: "c4", sessionId: "old-session" }]);
  const r = await joinCloud(local, cloud, opts());
  assert.equal(r.kind, "join");
  if (r.kind !== "join") return;
  assert.equal(r.note, false);
  assert.equal(r.localTurns, 0);
  assert.equal(r.cloudTurns, 2);
  const out = parse(r.text);
  assert.deepEqual(out.map((x) => x["uuid"] ?? x["type"]), [out[0]!["uuid"], "c1", "c2", "c3", "c4", "c5", "c6", CLOUD_PROVENANCE_TYPE]);
  assert.equal(out[0]!["isMeta"], true);
  assert.equal(out[1]!["parentUuid"], out[0]!["uuid"]);
  assert.equal(out[5]!["parentUuid"], "c4");
});

test("joinCloud: turns on both sides: the local turns, a note, then the cloud's, uuids kept, local values everywhere", async () => {
  const local = buf([...base, rec("l5", "c4", "user", { entrypoint: "t3-code" }), rec("l6", "l5", "assistant")]);
  const cloud = [...base, rec("c5", "c4", "user"), rec("c6", "c5", "assistant"), rec("s1", "c5", "assistant", { isSidechain: true })];
  const r = await joinCloud(local, cloud, opts());
  assert.equal(r.kind, "join");
  if (r.kind !== "join") return;
  assert.equal(r.note, true);
  assert.equal(r.localTurns, 2);
  assert.equal(r.cloudTurns, 2);
  const out = parse(r.text);
  const ids = out.map((x) => x["uuid"]);
  assert.deepEqual(ids.slice(1, 7), ["c1", "c2", "c3", "c4", "l5", "l6"]);
  const note = out[7]!;
  assert.equal(note["isMeta"], true);
  assert.equal(out[0]!["entrypoint"], "t3sm-cloud", "never t3-code: the revision must not look started in T3 Code");
  assert.equal(note["parentUuid"], "l6");
  assert.equal(note["timestamp"], cloud[4]!["timestamp"]);
  assert.match(String((note["message"] as { content: string }).content), /Neither side saw the other's turns.*git merge origin\/feature\/notes/);
  assert.deepEqual(ids.slice(8, 10), ["c5", "c6"]);
  assert.equal(out[8]!["parentUuid"], note["uuid"]);
  assert.ok(!ids.includes("s1"), "sidechains stay out");
  for (const x of out.slice(0, -1)) {
    assert.equal(x["sessionId"], "rev-session");
    assert.equal(x["cwd"], "C:/work/demo-wt");
    assert.equal(x["gitBranch"], "feature/notes");
  }
  const prov = out[out.length - 1]!;
  assert.equal(prov["type"], CLOUD_PROVENANCE_TYPE);
  assert.equal(prov["joined"], true);
  // Byte-stable.
  const again = await joinCloud(local, cloud, opts());
  assert.equal(again.kind === "join" && again.text, r.text);
});

test("joinCloud: a joined revision joins again from where it stands", async () => {
  const local1 = buf([...base, rec("l5", "c4", "user"), rec("l6", "l5", "assistant")]);
  const cloud1 = [...base, rec("c5", "c4", "user"), rec("c6", "c5", "assistant")];
  const first = await joinCloud(local1, cloud1, opts());
  assert.equal(first.kind, "join");
  if (first.kind !== "join") return;
  // Only the cloud went on: a straight continuation of the joined revision.
  const cloud2 = [...cloud1, rec("c7", "c6", "user"), rec("c8", "c7", "assistant")];
  const straight = await joinCloud(Buffer.from(first.text, "utf8"), cloud2, opts({ sessionId: "rev-2", fromSessionId: "rev-session" }));
  assert.equal(straight.kind, "join");
  if (straight.kind !== "join") return;
  assert.equal(straight.note, false);
  const ids = parse(straight.text).map((x) => x["uuid"]);
  assert.deepEqual(ids.slice(1, 12), ["c1", "c2", "c3", "c4", "l5", "l6", (parse(first.text)[7]!)["uuid"], "c5", "c6", "c7", "c8"]);
  // Both went on again: a second note.
  const local2 = Buffer.concat([Buffer.from(first.text, "utf8"), buf([rec("l9", "c6", "user"), rec("l10", "l9", "assistant")])]);
  const both = await joinCloud(local2, cloud2, opts({ sessionId: "rev-3", fromSessionId: "rev-session" }));
  assert.equal(both.kind === "join" && both.note, true);
});

test("joinCloud: no common point (the cloud compacted since): apart", async () => {
  const cloud = [{ type: "system", subtype: "compact_boundary", uuid: "k1", parentUuid: null, logicalParentUuid: "c4" } as CloudEntry, rec("k2", "k1", "user"), rec("k3", "k2", "assistant")];
  assert.deepEqual(await joinCloud(buf(base), cloud, opts()), { kind: "apart", why: "no-fork" });
});

test("joinCloud: a tool call left open where the two sides would meet: apart", async () => {
  const call = { message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } };
  const cloud = [...base, rec("c5", "c4", "user"), rec("c6", "c5", "assistant")];
  const openHere = buf([...base, rec("l5", "c4", "user"), rec("l6", "l5", "assistant", call)]);
  assert.deepEqual(await joinCloud(openHere, cloud, opts()), { kind: "apart", why: "open-tool-call" });
  const forkOpen = [...base.slice(0, 3), rec("c4", "c3", "assistant", call)];
  const cloud2 = [...forkOpen, rec("c5", "c4", "user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] } })];
  assert.deepEqual(await joinCloud(buf([...forkOpen, rec("l5", "c4", "user")]), cloud2, opts()), { kind: "apart", why: "open-tool-call" });
});

test("joinCloud: a broken or forked local chain is never joined (a local message would be dropped)", async () => {
  const cloud = [...base, rec("c5", "c4", "user")];
  const broken = buf([...base, rec("l6", "missing", "user")]);
  assert.deepEqual(await joinCloud(broken, cloud, opts()), { kind: "apart", why: "local-chain" });
  const forked = buf([...base, rec("l5", "c4", "user"), rec("l6", "l5", "assistant"), rec("x5", "c4", "user"), { type: "last-prompt", leafUuid: "l6" }]);
  assert.deepEqual(await joinCloud(forked, cloud, opts()), { kind: "apart", why: "local-chain" });
});

test("joinNoteText: without a branch, the code sentence says the cloud's changes are not here", () => {
  assert.match(joinNoteText("", null), /cloud session this session .*not on this PC/);
});
