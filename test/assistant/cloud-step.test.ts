// Step 11 of the assistant, cloud sessions (spec 2026-11-28 §4.7): asks before listing and before pulling, leaves
// archived threads out, asks the base folder once (saved only with the yes), and pulls through the `cloud pull` child.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { harness } from "./helpers.ts";
import type { CloudOverview } from "../../src/assistant/core.ts";
import type { RunSummary } from "../../src/ops/rollback.ts";

const runOf = (runId: string, command: string): RunSummary => ({
  runId, at: null, command, status: "ok", rolledBackBy: null,
  counts: { imported: 2, importFailed: 0, filesWritten: 0, quarantined: 0, unquarantined: 0, defaults: 0, instances: 0, projects: 0, archived: 0, merged: 0, organized: 0, organizeReverted: 0 },
});
const SET_UP = { exists: true, language: null, hasPlan: true };
const ROWS = [
  { id: "session_01Aaa", title: "Sketch notes", repo: "demo/app", account: "Personal", todo: "pull" as const, archived: false },
  { id: "session_01Bbb", title: "Fix login", repo: null, account: "Personal", todo: "join" as const, archived: false },
  { id: "session_01Ccc", title: "Left alone", repo: null, account: "Org", todo: "update" as const, archived: true },
  { id: "session_01Ddd", title: "Here already", repo: null, account: "Org", todo: "nothing" as const, archived: false },
];
const ok = (o: Partial<Extract<CloudOverview, { status: "ok" }>> = {}): CloudOverview => ({ status: "ok", base: null, suggestion: "/work", failedAccounts: [], rows: ROWS, ...o });
/** Resumes at step 11 (a finished set-up with sync installed): continue, then the cloud step's own answers. */
const at11 = (answers: string[], cloud: CloudOverview, lang?: "pt") =>
  harness({ answers: ["y", ...answers], config: SET_UP, runs: [runOf("a", "apply P1")], schedule: true, cloud, ...(lang ? { lang } : {}) });

test("cloud step: counts, the review list without archived sessions, then one yes runs cloud pull and saves the folder", async () => {
  const h = at11(["y", "", "", "y"], ok());
  assert.equal(await h.run(), 0);
  const t = h.flat();
  assert.match(t, /Step 11 of 12 · Cloud sessions/);
  assert.match(t, /Not on this PC yet 1 .*Continued in both \(to join\) 1 .*Archived in T3 Code \(left out\) 1 .*Already here 1/);
  assert.doesNotMatch(t, /\[x\] Left alone|\[x\] Here already/);
  assert.deepEqual(h.writes(), ["saveCloudBase /work", "run cloud pull session_01Aaa session_01Bbb --base /work --yes"]);
  assert.ok(h.calls().indexOf("cloudOverview") > 0);
  assert.match(t, /Brought 2 cloud sessions here/);
  assert.match(t, /t3sm rollback --run R1 --archive-threads \(code stays\)/);
});

test("cloud step: Enter at every question writes nothing (the folder is saved only with the yes)", async () => {
  const h = at11(["", "", "", ""], ok());
  assert.equal(await h.run(), 0);
  assert.deepEqual(h.writes(), []);
  assert.match(h.flat(), /Nothing brought here/);
});

test("cloud step: a saved folder is not asked again; an unmarked session stays in the cloud", async () => {
  const h = at11(["y", "1", "", "y"], ok({ base: "/code" }));
  assert.equal(await h.run(), 0);
  assert.doesNotMatch(h.flat(), /Folder for the code/);
  assert.deepEqual(h.writes(), ["run cloud pull session_01Bbb --base /code --yes"]);
});

test("cloud step: no claude, T3 Code down, nothing to bring, or declined: one line and on to Done", async () => {
  for (const [cloud, want, answers] of [
    [{ status: "no-claude" } as CloudOverview, /claude is not on this PC's PATH/, ["y"]],
    [{ status: "t3-down" } as CloudOverview, /T3 Code is not reachable/, ["y"]],
    [ok({ rows: [ROWS[3]!] }), /Every cloud session is on this PC already/, ["y"]],
    [ok(), /Cloud sessions skipped\. Any time: t3sm cloud\./, ["n"]],
  ] as const) {
    const h = at11([...answers], cloud);
    assert.equal(await h.run(), 0);
    assert.match(h.flat(), want);
    assert.match(h.flat(), /Step 12 of 12 · Done/);
    assert.deepEqual(h.writes(), []);
  }
});

test("cloud step in Portuguese", async () => {
  const h = at11(["s", "", "", "n"], ok(), "pt");
  assert.equal(await h.run(), 0);
  assert.match(h.flat(), /Passo 11 de 12 · Sessões na cloud/);
  assert.match(h.flat(), /Continuadas nos dois lados \(a juntar\)/);
});

test("cloud step: a folder typed as a relative path is saved and passed as a full path", async () => {
  const h = at11(["y", "work/cloud", "", "y"], ok());
  assert.equal(await h.run(), 0);
  const [save, pull] = h.writes();
  const saved = save!.replace(/^saveCloudBase /, "");
  assert.ok(isAbsolute(saved), `saved ${saved}`);
  assert.match(saved, /work[\/]cloud$/);
  assert.ok(pull!.endsWith(`--base ${saved} --yes`), pull);
});
