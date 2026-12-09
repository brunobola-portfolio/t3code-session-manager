// t3sm recover --deleted [--json] [--allow-untested]
//
// The conversations started in T3 Code that t3sm saw deleted there (skipped `deleted-in-t3`), newest first, each with
// the `t3sm recover <id>` that brings it back. Read-only: a plan built in memory (no lock, no cache, nothing remembered
// from T3 Code's threads), one title read per row. While a T3 Code thread is unread nothing is proven deleted, so the
// screen says t3sm cannot tell yet instead of "none". The rows carry raw folders and account ids: they are made safe
// for a terminal here (no control or bidi character, home as `~`, emails masked).

import { homedir } from "node:os";
import { tildePath } from "../../core/paths.ts";
import { maskAddressesIn } from "../../core/mask.ts";
import { connectT3 } from "../../t3/api.ts";
import { listDeleted, type DeletedList, type DeletedSession } from "../../ops/deletedSessions.ts";
import { cleanText, shownText, stripInvisible, truncateTitle } from "../../plan/names.ts";
import { freshPlan, readingLine } from "./plan.ts";
import type { RecoverDeps } from "./recover.ts";
import type { Io } from "../main.ts";
import { cliUi, type CliUi } from "../ui.ts";
import { fitLine, noteLines, wrapAtoms } from "../screen.ts";
import { folderName } from "../words.ts";

/** What `--json` prints: the project as a `~` path with no control or bidi character, the account by its id (config ids hold no email: ID_RE). */
export interface DeletedJson {
  version: 1;
  incomplete: boolean;
  unread: number;
  unreadable: number;
  sessions: { id: string; account: string | null; project: string | null; lastActivity: string; title: string | null }[];
}

export function deletedJson(list: DeletedList, home: string, platform: NodeJS.Platform): DeletedJson {
  return {
    version: 1, incomplete: list.incomplete, unread: list.unread, unreadable: list.unreadable,
    sessions: list.sessions.map((s) => ({
      // A machine-readable path (ruling P20): the exact `~` path, emails not masked; only control and bidi characters go.
      id: s.id, account: s.account, project: s.cwd === null ? null : stripInvisible(tildePath(s.cwd, home, platform)), lastActivity: s.lastActivity,
      title: s.title === null ? null : shownText(s.title),
    })),
  };
}

/** A folder's name for one line: clean first (an invisible character must not hide an address), then mask, then cut. */
const shownFolder = (cwd: string): string => truncateTitle(maskAddressesIn(cleanText(folderName(cwd))), 60);

function rowLines(ui: CliUi, r: DeletedSession, names: Record<string, string>, width: number): string[] {
  const { s, t, f } = ui;
  const title = r.title !== null && shownText(r.title) !== "" ? shownText(r.title, 80) : t("recover.deleted.untitled");
  const facts = [
    ...(r.cwd !== null ? [shownFolder(r.cwd)] : []),
    ...(r.account !== null ? [names[r.account] ?? shownText(r.account, 40)] : []),
    shownText(f.ago(r.lastActivity), 40),
  ];
  return [
    ...fitLine(`  ${s("title", title)}`, width, 4),
    ...fitLine(`    ${s("muted", facts.join(` ${s.sym.sep} `))}`, width, 4),
    // Wrapped at its spaces on a narrow window, so the id is never cut.
    ...wrapAtoms([s("key", `t3sm recover ${shownText(r.id, 40)}`)], width - 4, width - 4).map((l) => `    ${l}`),
  ];
}

/** The screen: the lead line and one block per conversation, `none`, or why t3sm cannot tell yet. */
export function renderDeleted(ui: CliUi, list: DeletedList, names: Record<string, string>, width: number = ui.width): string[] {
  const { s, t } = ui;
  const w = Math.max(1, width);
  const out: string[] = [];
  if (list.sessions.length > 0) {
    out.push(...noteLines(s, "info", t("recover.deleted.found", { n: list.sessions.length }), w));
    for (const r of list.sessions) out.push("", ...rowLines(ui, r, names, w));
  }
  if (list.incomplete) {
    if (out.length > 0) out.push("");
    out.push(...noteLines(s, "warn", t("recover.deleted.incomplete", { n: list.unread }), w));
  } else if (list.sessions.length === 0) {
    out.push(...noteLines(s, "ok", t("recover.deleted.none"), w));
  }
  return out;
}

export async function recoverDeletedCommand(o: { json: boolean; allowUntested: boolean }, io: Io, deps: RecoverDeps): Promise<number> {
  const home = deps.home ?? homedir();
  const now = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;
  const ui = cliUi(io, { now });
  const connect = deps.connect ?? connectT3;
  const onNotice = (l: string): void => io.stderr(`${l}\n`);
  const api = await connect(home, { allowUntested: o.allowUntested, manageProviders: false, onNotice, lang: io.lang });
  try {
    // No `recover`: a session it names is planned as one being brought back, never as `deleted-in-t3`.
    const fp = await freshPlan(api, {
      home, env: io.env, now, adapters: deps.adapters, existsDir: deps.existsDir, lang: ui.lang, missingConfig: "memory", onNotice, platform,
      readOnly: true, sessions: { save: false, onProgress: readingLine(io) },
    });
    const list = await listDeleted(fp.plan);
    if (o.json) io.stdout(JSON.stringify(deletedJson(list, home, platform), null, 2) + "\n");
    else io.stdout(renderDeleted(ui, list, fp.names).join("\n") + "\n");
    return 0;
  } finally {
    await api.close();
  }
}
