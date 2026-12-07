// Types for scripts/benchCorpus.js (imported by test/scripts/bench.test.ts).

/** The folder of the post-tidy state, next to `state/` under the corpus root. */
export const TIDIED_DIR: string;

export interface CorpusOptions {
  /** Transcripts per agent. */
  claude: number;
  codex: number;
  pi: number;
  /** Records per transcript. */
  lines: number;
  seed: number;
  /** Total size of the `journal.<run>.bak.jsonl` files in `state-tidied/`, in MiB. */
  backupsMb: number;
  /** Run folders in `state-tidied/runs/`. */
  runFolders: number;
}

/**
 * `home`: the scratch home (`.claude`, `.codex`, `.pi`); `state`: an empty state folder (the post-tidy one is
 * `state-tidied/` next to it); `files` and `bytes`: the transcripts written.
 */
export interface Corpus { home: string; state: string; files: number; bytes: number }

/** Writes the synthetic corpus under `root` (and nowhere else). Deterministic for one `seed`: no clock, no `Math.random`. */
export function buildCorpus(root: string, o: CorpusOptions): Corpus;

/** The environment of a bench child: `base` without any account, agent home or T3SM_* name, with the scratch home and state. */
export function benchEnv(base: NodeJS.ProcessEnv, s: { home: string; state: string; platform: NodeJS.Platform }): NodeJS.ProcessEnv;

export function median(xs: number[]): number;

export interface BenchRow { what: string; runs: number; medianMs: number; minMs: number }

/** A Markdown table, one row per input, then one machine line. */
export function formatTable(rows: BenchRow[], machine: string): string;
