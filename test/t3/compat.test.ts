import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCompat, TESTED_VERSIONS, compatGate } from "../../src/t3/compat.ts";

const TESTED_LIST = "0.1.8-nightly.20261105.4218, 0.1.9-nightly.20261110.4465, 0.1.10-nightly.20261113.4630, 0.1.12-nightly.20261122.5111, 0.1.14-nightly.20261203.5651, 0.1.14-nightly.20261205.5766, 0.1.15-nightly.20261207.5851, 0.1.17-nightly.20261215.6275, 0.1.17-nightly.20261216.6339";

test("TESTED_VERSIONS holds the spike versions and the live-verified organize nightly", () => {
  assert.deepEqual([...TESTED_VERSIONS], ["0.1.8-nightly.20261105.4218", "0.1.9-nightly.20261110.4465", "0.1.10-nightly.20261113.4630", "0.1.12-nightly.20261122.5111", "0.1.14-nightly.20261203.5651", "0.1.14-nightly.20261205.5766", "0.1.15-nightly.20261207.5851", "0.1.17-nightly.20261215.6275", "0.1.17-nightly.20261216.6339"]);
});

test("checkCompat: exact -> tested, same major.minor -> same-minor, else untested", () => {
  assert.equal(checkCompat("0.1.9-nightly.20261110.4465"), "tested");
  assert.equal(checkCompat("0.1.10-nightly.20261113.4630"), "tested");
  assert.equal(checkCompat("0.1.12-nightly.20261122.5111"), "tested");
  assert.equal(checkCompat("0.1.14-nightly.20261203.5651"), "tested");
  assert.equal(checkCompat("0.1.14-nightly.20261205.5766"), "tested");
  assert.equal(checkCompat("0.1.15-nightly.20261207.5851"), "tested");
  assert.equal(checkCompat("0.1.17-nightly.20261215.6275"), "tested");
  assert.equal(checkCompat("0.1.8-nightly.20261201.1"), "same-minor");
  assert.equal(checkCompat("0.1.9"), "same-minor");
  assert.equal(checkCompat("0.1.10-nightly.1"), "same-minor");
  assert.equal(checkCompat("0.2.0"), "untested");
  assert.equal(checkCompat("1.1.9"), "untested");
  assert.equal(checkCompat("0.11.0"), "untested");
  assert.equal(checkCompat("garbage"), "untested");
  assert.equal(checkCompat(""), "untested");
});

test("compatGate never throws for an untested version: one warning and it proceeds; silent with allowUntested", () => {
  const notes: string[] = [];
  const onNotice = (l: string) => notes.push(l);
  assert.equal(compatGate("0.1.9-nightly.20261110.4465", { allowUntested: false, onNotice }), "tested");
  assert.deepEqual(notes, []);
  assert.equal(compatGate("0.2.0", { allowUntested: false, onNotice }), "untested");
  assert.deepEqual(notes, [`Warning: T3 Code 0.2.0 has not been tested with t3sm (tested: ${TESTED_LIST}). t3sm goes ahead, and anything it changes can be undone with t3sm rollback.`]);
  assert.equal(compatGate("0.2.0", { allowUntested: true, onNotice }), "untested");
  assert.equal(compatGate("0.1.8-nightly.20261201.1", { allowUntested: true, onNotice }), "same-minor");
  assert.equal(notes.length, 1);
  assert.equal(compatGate("0.2.0", { allowUntested: false }), "untested", "no onNotice is fine");
});

test("compatGate: the warning in Portuguese, worded for any command (one that only reads changes nothing)", () => {
  const notes: string[] = [];
  compatGate("0.2.0", { allowUntested: false, onNotice: (l) => notes.push(l), lang: "pt" });
  assert.deepEqual(notes, [`Aviso: o T3 Code 0.2.0 não foi testado com o t3sm (testados: ${TESTED_LIST}). O t3sm continua, e o que mudar pode ser desfeito com t3sm rollback.`]);
});

test("compatGate: a same-minor nightly gets the same single warning (one wording everywhere), newlines in the version are flattened", () => {
  const notes: string[] = [];
  assert.equal(compatGate("0.1.8-nightly.20261201.1", { allowUntested: false, onNotice: (l) => notes.push(l) }), "same-minor");
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /^Warning: T3 Code 0\.1\.8-nightly\.20261201\.1 has not been tested with t3sm \(tested: /);
  compatGate("0.2.0\nx", { allowUntested: false, onNotice: (l) => notes.push(l) });
  assert.ok(!notes[1]!.includes("\n"));
});

test("isUntestedNotice knows the warning in both languages (the guided set-up drops it: step 2 says it once)", async () => {
  const { isUntestedNotice, untestedNotice } = await import("../../src/t3/compat.ts");
  assert.ok(isUntestedNotice(untestedNotice("0.2.0", "en")));
  assert.ok(isUntestedNotice(untestedNotice("0.2.0", "pt")));
  assert.ok(!isUntestedNotice("Warning: something else happened"));
});
