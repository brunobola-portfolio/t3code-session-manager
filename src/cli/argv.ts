// The global options every command shares, parsed once by main before anything else loads. Kept apart from ui.ts so
// `t3sm --version` reads them without loading the catalogues (ui.ts re-exports this for the commands).

import { isLang, type Lang } from "../i18n/lang.ts";

export type GlobalFlags = { lang: Lang | null; noColor: boolean; rest: string[] } | { error: string };

/**
 * The global options, anywhere on the command line: `--lang en|pt` (or `--lang=pt`) and `--no-color`. They are taken
 * out of argv, so no command has to know them. `--` ends them: it and everything after it go to the command as they
 * are. An invalid --lang is a usage error, worded here in English; main words it in the language the environment gives.
 */
export function parseGlobalFlags(argv: string[]): GlobalFlags {
  let lang: Lang | null = null;
  let noColor = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { rest.push(...argv.slice(i)); break; }
    if (a === "--no-color") { noColor = true; continue; }
    if (a === "--lang" || a.startsWith("--lang=")) {
      const v = a === "--lang" ? argv[++i] : a.slice("--lang=".length);
      if (!isLang(v)) return { error: "--lang must be en or pt. Run `t3sm --help`.\n" };
      lang = v;
      continue;
    }
    rest.push(a);
  }
  return { lang, noColor, rest };
}
