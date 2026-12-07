import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readSyncStatus, recordSyncStatus, recordTransient, writeHeartbeatMerged } from "../../src/ops/syncStatus.ts";
import { attentionText } from "../../src/ops/notify.ts";
import { AUTH_REASONS, AUTH_STEPS } from "../../src/t3/errors.ts";
import { tempRoot } from "./helpers.ts";

const NOW = new Date("2026-12-06T10:00:00.000Z");
const stateWith = (content: unknown): string => {
  const s = tempRoot().state;
  mkdirSync(s, { recursive: true });
  writeFileSync(join(s, "sync-status.json"), typeof content === "string" ? content : JSON.stringify(content));
  return s;
};
const rawOf = (s: string): Record<string, unknown> => JSON.parse(readFileSync(join(s, "sync-status.json"), "utf8")) as Record<string, unknown>;

test("recordTransient writes lastTransient and keeps every other field", async () => {
  const s = stateWith({ failures: 1, heldRehome: 2, undecided: { a: 1 }, needsAttention: null, held: [], pid: 7 });
  await recordTransient(s, { step: "ticket", reason: "refused" }, NOW);
  const raw = rawOf(s);
  assert.deepEqual(raw["lastTransient"], { at: NOW.toISOString(), step: "ticket", reason: "refused" });
  assert.equal(raw["failures"], 1);
  assert.equal(raw["heldRehome"], 2);
  assert.equal(raw["pid"], 7);
  assert.deepEqual((await readSyncStatus(s)).lastTransient, { at: NOW.toISOString(), step: "ticket", reason: "refused" });
});

test("recordTransient never throws on a bad or missing file", async () => {
  const bad = stateWith("{ not json");
  await recordTransient(bad, { step: "token", reason: "cli-timeout" }, NOW);
  assert.equal((await readSyncStatus(bad)).lastTransient?.reason, "cli-timeout");
  const none = tempRoot().state;
  mkdirSync(none, { recursive: true });
  await recordTransient(none, { step: "token", reason: "cli-timeout" }, NOW);
  assert.equal((await readSyncStatus(none)).lastTransient?.step, "token");
});

test("a file written by 0.7.3 reads with both new fields absent; a bad field drops only itself", async () => {
  const old = stateWith({ failures: 2, heldRehome: 0, undecided: {}, needsAttention: null, held: [] });
  const a = await readSyncStatus(old);
  assert.equal(a.lastTransient, undefined);
  assert.equal(a.lastCause, undefined);
  assert.equal(a.failures, 2);
  const bad = stateWith({ failures: 2, lastTransient: "x", lastCause: { step: 1, reason: "refused" }, undecided: { q: 1 } });
  const b = await readSyncStatus(bad);
  assert.equal(b.lastTransient, undefined);
  assert.equal(b.lastCause, undefined);
  assert.equal(b.failures, 2);
  assert.deepEqual(b.undecided, { q: 1 });
  const half = stateWith({ lastTransient: { at: NOW.toISOString(), step: "ticket" } });
  assert.equal((await readSyncStatus(half)).lastTransient, undefined, "a missing reason is no record");
});

const LOOK = { at: NOW.toISOString(), pending: 1, heldFailed: [], removed: [], deleted: [], orphaned: [], nativeUnknown: [], failing: [], unread: 0, unreadable: 0 };
const REFUSED = { copies: [{ harness: "opencode", nativeId: "ses_demo1", folder: "demo", copyId: "11111111-2222-4333-8444-555555555555", runId: "20261204-100000-abcd" }], unread: 2 };

test("a look written by 0.7.x (no refused) still decodes, with refused undefined", async () => {
  const s = stateWith({ look: LOOK });
  const look = (await readSyncStatus(s)).look;
  assert.equal(look?.refused, undefined);
  assert.deepEqual(look, LOOK);
});

test("a look whose refused is not a record keeps its other fields and leaves refused out", async () => {
  const s = stateWith({ look: { ...LOOK, refused: "x" } });
  const look = (await readSyncStatus(s)).look;
  assert.deepEqual(look, LOOK);
  assert.equal(Object.hasOwn(look ?? {}, "refused"), false);
});

test("a look's partly bad refused record keeps its good entries and drops the bad ones", async () => {
  const good = REFUSED.copies[0]!;
  const bad = [{ ...good, copyId: "not-a-uuid" }, { ...good, harness: "cursor" }, { ...good, folder: "work/demo" }, 42];
  const s = stateWith({ look: { ...LOOK, refused: { copies: [bad[0], good, ...bad.slice(1)], unread: 2 } } });
  assert.deepEqual((await readSyncStatus(s)).look, { ...LOOK, refused: { copies: [good], unread: 2 } });
});

test("a look's refused record reads back as written", async () => {
  const s = stateWith({ look: { ...LOOK, refused: REFUSED } });
  assert.deepEqual((await readSyncStatus(s)).look, { ...LOOK, refused: REFUSED });
});

test("three failed cycles with a cause raise repeated-failures naming the step and reason; an ok cycle clears both", async () => {
  const s = tempRoot().state;
  mkdirSync(s, { recursive: true });
  const cause = { step: "ticket", reason: "refused" };
  await recordSyncStatus(s, { cycle: "failed", cause }, NOW);
  await recordSyncStatus(s, { cycle: "failed", cause }, NOW);
  const third = await recordSyncStatus(s, { cycle: "failed", cause }, NOW);
  assert.equal(third.needsAttention?.reason, "repeated-failures");
  assert.deepEqual(third.needsAttention?.facts, { n: 3, step: "ticket", reason: "refused" });
  assert.match(third.needsAttention!.detail, /ticket/);
  assert.match(third.needsAttention!.detail, /refused/);
  assert.deepEqual(third.lastCause, cause);
  assert.deepEqual((await readSyncStatus(s)).lastCause, cause);
  const healed = await recordSyncStatus(s, { cycle: "ok", attention: null }, NOW);
  assert.equal(healed.lastCause, undefined);
  assert.equal(healed.failures, 0);
  assert.equal(healed.needsAttention, null);
  assert.equal("lastCause" in rawOf(s), false);
});

test("a streak without a known cause keeps the plain wording and facts", async () => {
  const s = tempRoot().state;
  mkdirSync(s, { recursive: true });
  for (let i = 0; i < 2; i++) await recordSyncStatus(s, { cycle: "failed" }, NOW);
  const third = await recordSyncStatus(s, { cycle: "failed" }, NOW);
  assert.deepEqual(third.needsAttention?.facts, { n: 3 });
  assert.equal(third.needsAttention?.detail, "The last 3 sync cycles failed");
});

test("the heartbeat's merged write keeps lastTransient and lastCause", async () => {
  const s = stateWith({ failures: 1, lastTransient: { at: NOW.toISOString(), step: "ticket", reason: "refused" }, lastCause: { step: "ticket", reason: "refused" } });
  await writeHeartbeatMerged(s, { pid: 1 });
  const raw = rawOf(s);
  assert.ok(raw["lastTransient"] && raw["lastCause"]);
});

test("attentionText words the cause of a streak in English and Portuguese, and falls back without it", () => {
  const a = { reason: "repeated-failures" as const, detail: "The last 3 sync cycles failed at ticket (refused)", facts: { n: 3, step: "ticket", reason: "refused" } };
  assert.equal(attentionText(a, "en"), "The last 3 sync cycles failed at the ticket request (refused)");
  assert.equal(attentionText(a, "pt"), "Os últimos 3 ciclos de sincronização falharam: pedido de bilhete (recusado)");
  const plain = { reason: "repeated-failures" as const, detail: "The last 3 sync cycles failed", facts: { n: 3 } };
  assert.equal(attentionText(plain, "en"), "The last 3 sync cycles failed");
  assert.match(attentionText(plain, "pt"), /^Os últimos 3 ciclos de sincronização falharam$/);
});

test("attentionText words every step and reason of src/t3/errors.ts in plain words in both languages; an unknown word stays as it is", () => {
  const text = (step: string, reason: string, lang: "en" | "pt"): string =>
    attentionText({ reason: "repeated-failures", detail: "-", facts: { n: 3, step, reason } }, lang);
  const expected: Record<string, [string, string]> = {
    token: ["sign-in", "início de sessão"], ticket: ["the ticket request", "pedido de bilhete"], revoke: ["sign-out", "fim de sessão"],
    "cli-missing": ["the t3 command is missing", "falta o comando t3"], "cli-failed": ["the t3 command failed", "o comando t3 falhou"],
    "cli-timeout": ["the t3 command did not answer", "o comando t3 não respondeu"], "bad-response": ["an unexpected answer", "resposta inesperada"],
    unreachable: ["unreachable", "inacessível"], timeout: ["no answer", "sem resposta"], refused: ["refused", "recusado"],
    "no-route": ["no sign-in route", "sem rota de autenticação"], http: ["an HTTP error", "erro HTTP"], rejected: ["a request was rejected", "pedido rejeitado"],
  };
  // The closed vocabulary itself: a new word without a mapping fails here.
  assert.deepEqual([...AUTH_STEPS, ...AUTH_REASONS].sort(), Object.keys(expected).sort());
  for (const step of AUTH_STEPS) {
    assert.equal(text(step, "refused", "en"), `The last 3 sync cycles failed at ${expected[step]![0]} (refused)`, step);
    assert.equal(text(step, "refused", "pt"), `Os últimos 3 ciclos de sincronização falharam: ${expected[step]![1]} (recusado)`, step);
  }
  for (const reason of AUTH_REASONS) {
    assert.equal(text("ticket", reason, "en"), `The last 3 sync cycles failed at the ticket request (${expected[reason]![0]})`, reason);
    assert.equal(text("ticket", reason, "pt"), `Os últimos 3 ciclos de sincronização falharam: pedido de bilhete (${expected[reason]![1]})`, reason);
  }
  assert.equal(text("handshake", "melted", "en"), "The last 3 sync cycles failed at handshake (melted)");
  assert.equal(text("handshake", "melted", "pt"), "Os últimos 3 ciclos de sincronização falharam: handshake (melted)");
  // An inherited name is no mapping: the raw word comes back.
  assert.equal(text("constructor", "toString", "en"), "The last 3 sync cycles failed at constructor (toString)");
});
