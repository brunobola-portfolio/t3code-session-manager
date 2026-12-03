// Joining a cloud session that went on both here and in the cloud (spec 2026-11-28 §4.2). Pure: the local file is
// passed in as one buffer (one snapshot) and the cloud entries as fetched; the result is the revision's text.
//
// The revision: a provenance record (isMeta, merge's form), the local chain root -> leaf (the branch `claude --resume`
// continues), then, when there are local turns after the fork, a join note (an isMeta user record: Claude reads it,
// the UI hides it), then the cloud's turns after the fork, then the cloud provenance line (`joined: true`). Every
// record takes the pull's local values (sessionId, cwd, gitBranch). uuids are kept, so a later pull finds the fork
// again. Turns are never interleaved by time: each side answered without seeing the other.
//
// A join never drops a local message. Anything that would (a broken or unsettled local chain, a second branch, no
// common point with the cloud, a tool call left open where the turns would meet) gives `apart`: the caller writes the
// cloud copy as a thread of its own and keeps the local one.

import { uuidV5 } from "../core/uuid.ts";
import { parseLine, readBranchOf } from "../ops/mergeBranch.ts";
import { provenanceText } from "../ops/revision.ts";
import type { CloudEntry } from "./decode.ts";
import { cloudProvenanceLine, type CloudProvenance } from "./transcript.ts";

export type ApartWhy = "local-chain" | "no-fork" | "open-tool-call";

export type JoinResult =
  | { kind: "nothing" }
  | { kind: "join"; text: string; localTurns: number; cloudTurns: number; note: boolean }
  | { kind: "apart"; why: ApartWhy };

export interface JoinOptions {
  /** The revision's session id (its file name). */
  sessionId: string;
  /** The standing local copy's session id (named in the provenance record). */
  fromSessionId: string;
  cwd: string;
  gitBranch: string | null;
  title: string;
  provenance: CloudProvenance;
  /** The folder already holds the cloud's commits (brought forward, or nothing to bring). */
  codeForwarded?: boolean;
}

interface CloudNode { uuid: string; parent: string | null; entry: CloudEntry }

/** The cloud's main chain, root -> leaf (sidechains out); stops at a parent it does not hold. */
export function cloudChain(entries: readonly CloudEntry[]): CloudNode[] {
  const nodes = new Map<string, CloudNode>();
  let leaf: string | null = null;
  for (const e of entries) {
    const uuid = e["uuid"];
    if (typeof uuid !== "string" || uuid === "" || e["isSidechain"] === true) continue;
    const p = e["parentUuid"];
    if (!nodes.has(uuid)) nodes.set(uuid, { uuid, parent: typeof p === "string" && p !== "" ? p : null, entry: e });
    leaf = uuid;
  }
  const out: CloudNode[] = [];
  const seen = new Set<string>();
  for (let id = leaf; id !== null && !seen.has(id); ) {
    const n = nodes.get(id);
    if (!n) break;
    seen.add(id);
    out.push(n);
    id = n.parent;
  }
  return out.reverse();
}

/** The uuid of the cloud's newest turn (its chain's leaf), or null when no entry has one. */
export function cloudLeaf(entries: readonly CloudEntry[]): string | null {
  const c = cloudChain(entries);
  return c.length === 0 ? null : c[c.length - 1]!.uuid;
}

/** Every uuid a transcript holds (nodes of any branch). */
export function uuidsOf(buf: Buffer): Set<string> {
  const out = new Set<string>();
  let start = 0;
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start);
    const end = nl === -1 ? buf.length : nl + 1;
    const o = parseLine(buf.subarray(start, end), start);
    if (o !== null && typeof o["uuid"] === "string" && o["uuid"] !== "") out.add(o["uuid"]);
    start = end;
  }
  return out;
}

const visible = (r: Record<string, unknown>): boolean =>
  (r["type"] === "user" || r["type"] === "assistant") && r["isMeta"] !== true && r["isCompactSummary"] !== true && r["isVisibleInTranscriptOnly"] !== true;

/** An assistant record that calls a tool: the next record must be its result, so nothing may be put after it. */
function opensToolCall(r: Record<string, unknown>): boolean {
  if (r["type"] !== "assistant") return false;
  const m = r["message"];
  const content = typeof m === "object" && m !== null ? (m as Record<string, unknown>)["content"] : undefined;
  return Array.isArray(content) && content.some((c) => typeof c === "object" && c !== null && (c as Record<string, unknown>)["type"] === "tool_use");
}

/** The note Claude reads between the two sides (English: it is for the model). */
export function joinNoteText(title: string, branch: string | null, codeForwarded = false): string {
  const shown = title.trim() === "" ? "this session" : `"${title.trim()}"`;
  const code = branch === null
    ? "Code: the cloud's changes are not on this PC; only the turns above worked in this folder."
    : codeForwarded
      ? `Code: this folder, on branch ${branch}, now holds the cloud's commits too; check that the turns above still fit them.`
      : `Code: the turns above worked in this folder on branch ${branch}; the cloud's commits are on origin/${branch}. Check \`git log --oneline ${branch}...origin/${branch}\` and join them (for example \`git merge origin/${branch}\`) before relying on the files.`;
  return `The turns below ran in the cloud session ${shown} (claude.ai/code) at the same time as the turns above, starting from the same point. Neither side saw the other's turns. ${code}`;
}

function withLocal(r: Record<string, unknown>, o: JoinOptions): Record<string, unknown> {
  const out: Record<string, unknown> = { ...r };
  out["sessionId"] = o.sessionId;
  out["cwd"] = o.cwd;
  if (o.gitBranch !== null) out["gitBranch"] = o.gitBranch;
  return out;
}

/** What pulling `entries` over the local copy `local` gives. Deterministic: the same inputs, the same bytes. */
export async function joinCloud(local: Buffer, entries: readonly CloudEntry[], o: JoinOptions): Promise<JoinResult> {
  const cloud = cloudChain(entries);
  if (cloud.length === 0) return { kind: "apart", why: "no-fork" };
  const have = uuidsOf(local);
  if (have.has(cloud[cloud.length - 1]!.uuid)) return { kind: "nothing" };

  const branch = await readBranchOf(local);
  if (branch.leaf === null || branch.chain.length === 0) return { kind: "apart", why: "local-chain" };
  if ((branch.problem !== null && branch.problem !== "compacted") || branch.divergedLeaves > 0) return { kind: "apart", why: "local-chain" };

  const onChain = new Map(branch.chain.map((n, i) => [n.uuid, i]));
  let fork = -1;
  for (let i = cloud.length - 1; i >= 0 && fork === -1; i--) if (onChain.has(cloud[i]!.uuid)) fork = i;
  if (fork === -1) return { kind: "apart", why: "no-fork" };
  const forkAt = onChain.get(cloud[fork]!.uuid)!;
  const tail = cloud.slice(fork + 1);
  if (tail.length === 0) return { kind: "nothing" };

  const all = branch.chain.map((n) => {
    const r = parseLine(local.subarray(n.offset, n.offset + n.length), n.offset);
    if (r === null || r["uuid"] !== n.uuid) throw new Error("internal: a chain record does not read back");
    return r;
  });
  // A revision's own provenance record (an earlier join of this session) gives way to the new one.
  const dropFirst = all.length > 1 && all[0]!["uuid"] === uuidV5(`rev-provenance:${o.fromSessionId}`) && forkAt > 0 ? 1 : 0;
  const records = all.slice(dropFirst);
  const localAfter = all.slice(forkAt + 1);
  const localTurns = localAfter.filter(visible).length;
  const note = localAfter.length > 0;
  const leafRec = records[records.length - 1]!;
  if (note && (opensToolCall(leafRec) || opensToolCall(all[forkAt]!))) return { kind: "apart", why: "open-tool-call" };

  // The provenance record (merge's form), dated by the cloud's last event so the same inputs give the same bytes.
  const at = new Date(Date.parse(o.provenance.lastEventAt ?? "") || Date.parse(String(records[0]!["timestamp"] ?? "")) || 0);
  const provUuid = uuidV5(`rev-provenance:${o.sessionId}`);
  const firstTs = records.find((r) => typeof r["timestamp"] === "string")?.["timestamp"] ?? at.toISOString();
  // Its entrypoint says where the session started (the first one in a file decides, sources/claude.ts): the cloud's
  // own when its records carry one, else "t3sm-cloud". Never "t3-code": turns typed in T3 Code would otherwise make the
  // revision look started there, and the planner would leave it out.
  const cloudEp = entries.map((e) => e["entrypoint"]).find((v): v is string => typeof v === "string" && v !== "" && v !== "t3-code");
  const lines: string[] = [JSON.stringify(withLocal({ parentUuid: null, type: "user", isMeta: true, entrypoint: cloudEp ?? "t3sm-cloud", message: { role: "user", content: provenanceText(o.fromSessionId, at) }, uuid: provUuid, timestamp: firstTs }, o))];
  records.forEach((r, i) => lines.push(JSON.stringify(withLocal(i === 0 ? { ...r, parentUuid: provUuid } : r, o))));

  let parent = String(leafRec["uuid"]);
  if (note) {
    const noteUuid = uuidV5(`cloud-join:${o.sessionId}`);
    const ts = tail[0]!.entry["timestamp"];
    lines.push(JSON.stringify(withLocal({
      parentUuid: parent, isSidechain: false, type: "user", isMeta: true, uuid: noteUuid,
      timestamp: typeof ts === "string" ? ts : at.toISOString(), message: { role: "user", content: joinNoteText(o.title, o.gitBranch, o.codeForwarded === true) },
    }, o)));
    parent = noteUuid;
  }
  tail.forEach((n, i) => lines.push(JSON.stringify(withLocal(i === 0 ? { ...n.entry, parentUuid: parent } : n.entry, o))));
  lines.push(cloudProvenanceLine({ ...o.provenance, joined: true }));
  return { kind: "join", text: lines.join("\n") + "\n", localTurns, cloudTurns: tail.filter((n) => visible(n.entry)).length, note };
}
