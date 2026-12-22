// Notes an adapter leaves about what it could not bring (Antigravity's encrypted conversations, for example) are shown
// by `t3sm scan` in plain words, in the user's language, and are never counted as read errors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverAll, renderScan } from "../../src/cli/commands/scan.ts";
import { makeCliUi } from "../../src/cli/ui.ts";
import type { SourceAdapter } from "../../src/sources/types.ts";
import { defaultConfig } from "../../src/core/config.ts";

const env = { home: "/h", platform: "linux" as const, now: () => 0, config: defaultConfig([]), stateDir: "/s", env: {} };

test("discoverAll collects adapter notes apart from errors", async () => {
  const a = {
    id: "antigravity", mode: "convert", isAvailable: async () => true, discover: async function* () { /* none */ },
    lastErrors: [], lastNotes: [{ key: "encrypted", n: 26 }],
  } as unknown as SourceAdapter;
  const d = await discoverAll([a], env);
  assert.equal(d.errors, 0);
  assert.deepEqual(d.notes, [{ harness: "antigravity", key: "encrypted", n: 26 }]);
});

test("scan words each note in English and Portuguese", () => {
  const d = { sessions: [], errors: 0, unavailable: [], notes: [{ harness: "antigravity" as const, key: "encrypted" as const, n: 26 }, { harness: "antigravity" as const, key: "cut" as const, n: 1 }] };
  const en = renderScan(makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 120 }, "en"), d, 120).join("\n");
  assert.match(en, /Antigravity: 26 conversations are kept only in an encrypted file \(before agy 1\.0\.4\) and cannot be read\./);
  assert.match(en, /Antigravity: 1 conversation was read from a shortened transcript; its long parts stay cut in T3 Code\./);
  assert.match(en, /0 read errors/);
  const pt = renderScan(makeCliUi({ color: 0, unicode: true, isTTY: false, columns: 120 }, "pt"), d, 120).join("\n");
  assert.match(pt, /Antigravity: 26 conversas só existem num ficheiro cifrado \(de antes do agy 1\.0\.4\) e não se conseguem ler\./);
});
