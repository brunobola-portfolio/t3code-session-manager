// bringCodeForward (spec 2026-11-28 §4.5) with a fake git: lossless only, and never in a checkout t3sm did not make.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bringCodeForward } from "../../src/cloud/code.ts";
import type { Git, GitResult } from "../../src/cloud/checkout.ts";

const res = (stdout = "", code = 0): GitResult => ({ code, stdout, stderr: "", timedOut: false });

/** A fake git: `counts` "here cloud", HEAD, status text; records every call. */
function fake(o: { counts: string; head?: string; status?: string; mergeFails?: boolean }): { git: Git; calls: string[][] } {
  const calls: string[][] = [];
  const git: Git = async (a) => {
    calls.push(a);
    const cmd = a[2];
    if (cmd === "rev-list") return res(o.counts);
    if (cmd === "symbolic-ref") return res(o.head ?? "refs/heads/feature/notes\n");
    if (cmd === "status") return res(o.status ?? "");
    if (cmd === "rev-parse") return res(a[4] === "refs/heads/feature/notes" ? "aaaa1111\n" : "bbbb2222\n");
    if (cmd === "merge") return o.mergeFails ? res("", 128) : res();
    return res("", 1);
  };
  return { git, calls };
}

const base = { cwd: "C:/work/.worktrees/demo/app/feature-notes", branch: "feature/notes" };

test("bringCodeForward: t3sm's clean worktree, behind only: journaled first, then git merge --ff-only --no-overwrite-ignore", async () => {
  const { git, calls } = fake({ counts: "0\t3\n" });
  const order: string[] = [];
  const r = await bringCodeForward({ ...base, git: async (a) => { if (a[2] === "merge") order.push("merge"); return git(a); }, own: true, journal: async (from, to) => { order.push(`journal ${from} ${to}`); } });
  assert.deepEqual(r, { kind: "forwarded", commits: 3 });
  assert.deepEqual(order, ["journal aaaa1111 bbbb2222", "merge"]);
  assert.deepEqual(calls.find((c) => c[2] === "status"), ["-C", base.cwd, "status", "--porcelain", "--untracked-files=all"]);
  assert.deepEqual(calls.at(-1), ["-C", base.cwd, "merge", "--ff-only", "--no-overwrite-ignore", "refs/remotes/origin/feature/notes"]);
});

test("bringCodeForward: nothing moves when any condition fails", async () => {
  const never = async (): Promise<void> => { throw new Error("must not journal"); };
  const cases: [Parameters<typeof fake>[0], boolean, unknown][] = [
    [{ counts: "0\t0" }, true, { kind: "up-to-date" }],
    [{ counts: "2\t0" }, true, { kind: "up-to-date" }],
    [{ counts: "2\t3" }, true, { kind: "diverged", here: 2, cloud: 3 }],
    [{ counts: "0\t3" }, false, { kind: "yours", commits: 3 }],
    [{ counts: "0\t3", status: " M src/app.ts\n" }, true, { kind: "kept", commits: 3, why: "uncommitted" }],
    [{ counts: "0\t3", status: "?? notes.txt\n" }, true, { kind: "kept", commits: 3, why: "uncommitted" }],
    [{ counts: "0\t3", head: "refs/heads/main\n" }, true, { kind: "kept", commits: 3, why: "other-branch" }],
  ];
  for (const [o, own, want] of cases) {
    const { git, calls } = fake(o);
    assert.deepEqual(await bringCodeForward({ ...base, git, own, journal: never }), want, JSON.stringify(o));
    assert.ok(!calls.some((c) => c[2] === "merge"), "never merges");
  }
  // git refuses the merge: journaled, nothing claimed.
  const { git } = fake({ counts: "0\t1", mergeFails: true });
  assert.deepEqual(await bringCodeForward({ ...base, git, own: true, journal: async () => {} }), { kind: "kept", commits: 1, why: "refused" });
  // The journal cannot be written: git never runs the merge.
  const f = fake({ counts: "0\t1" });
  await assert.rejects(bringCodeForward({ ...base, git: f.git, own: true, journal: never }));
  assert.ok(!f.calls.some((c) => c[2] === "merge"));
});
