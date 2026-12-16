# Contributing

Thanks for helping. Issues, ideas and pull requests are all welcome.

## Before you start

- **Bugs:** open an issue with the output of `t3sm doctor --json` (read it first: emails are masked and your home is
  shown as `~`, but folder names are yours), the command you ran, its output and exit code, your OS and T3 Code
  version.
- **A new agent (harness):** read [docs/adding-a-harness.md](docs/adding-a-harness.md). If you cannot write it, the
  **Harness request** issue template collects what someone else needs to.
- **Larger changes:** open an issue first, so we agree on the shape before you write it.
- **Looking for something to do:** [ROADMAP.md](ROADMAP.md) lists what is planned and where help is wanted.
- **Working with a coding agent:** it should read [AGENTS.md](AGENTS.md) (Claude Code reads it through `CLAUDE.md`).

## Development

```bash
git clone https://github.com/brunobola-portfolio/t3code-session-manager
cd t3code-session-manager
npm install                    # TypeScript and @types/node only; also builds dist/
npm run typecheck
npm test                       # node --test over test/**/*.test.ts, Node 22.18+ runs the .ts files directly
npm run build                  # dist/, what the published bin runs
node bin/t3sm.mjs --help
npm run assets                 # regenerate docs/assets/*.svg
npm run release:check          # versions (lockfile too), install pins, repo URLs and the changelog agree
```

Point `T3SM_HOME` at a scratch folder while you experiment, so your real state folder (journal, plans, config) is
not touched, and point `HOME` and `USERPROFILE` at a scratch home too: `status`, `doctor` and discovery read
`~/.claude*` and the other agents' folders from your home. Bash:
`T3SM_HOME=$PWD/.spike/state HOME=$PWD/.spike/home USERPROFILE=$PWD/.spike/home node bin/t3sm.mjs status`.
`.spike/` is ignored by git. To check a release live on your own machine, follow
[docs/testing-0.3.md](docs/testing-0.3.md).

**A checkout always runs `src/`.** `bin/t3sm.mjs` runs the TypeScript sources when `src/cli/main.ts` is next to it
and the package is not inside `node_modules`, so a stale `dist/` never shadows your changes; an installed package
runs `dist/cli/main.js` (`bin/entry.mjs` decides). With neither, it asks you to run `npm run build`. The tests always
import `src/`.

## Benchmark

`npm run bench` times t3sm on a synthetic corpus, so a change that claims to be faster can show a before and an
after. It builds everything in a new folder under your OS temp folder and removes it when it ends: invented sessions
in the shapes Claude Code, Codex and Pi write (`scripts/benchCorpus.js`, seeded, so one seed gives the same bytes),
a copy of the package as a global install runs it (`dist/` under `node_modules`), and a second state folder,
`state-tidied/`, shaped like one after `t3sm tidy` (a short journal, large `journal.<run>.bak.jsonl` backups, run
folders). It never reads your sessions or your state folder. Every child it starts gets `HOME`, `USERPROFILE` and
`T3SM_HOME` pointed into that folder and no `CLAUDE_CONFIG_DIR`; it makes no network call and never starts T3 Code.

```bash
npm run bench                                  # 1500 Claude, 300 Codex and 100 Pi transcripts, 5 runs a row
npm run bench -- --out .spike/bench/now.json   # also write the rows as JSON
npm run bench -- --claude 200 --codex 40 --pi 10 --runs 3   # a quick look
```

Options: `--claude`, `--codex`, `--pi` (transcripts per agent), `--lines` (records per transcript, default 120),
`--runs` (timed runs per row, default 5), `--backups-mb` (size of the backups in `state-tidied/`, default 120),
`--run-folders` (default 40), `--seed` (default 1), `--keep` (keep the temp folder and print its path) and `--out
<file>` (the rows as JSON). A run killed half way leaves a `t3sm-bench-*` folder in the temp folder: delete it.

The table lists the median and the best time of each row, then the machine and the corpus size. Close other programs
first, and compare numbers from one machine only. The rows:

- **Start-up:** bare Node (`node -e 0`), then `--version` and `--help`, from the checkout (`src/`, types stripped on
  the fly) and installed (`dist/`). One warm-up run is discarded for each.
- **`scan`:** *cold* means t3sm's discovery cache is deleted before each run (the operating system's file cache cannot
  be dropped without a reboot, so the files themselves are read warm); once with `T3SM_SCAN_CONCURRENCY=1` and once
  with the default, then *warm*, with the cache the previous run left.
- **`status`**, on the plain state folder and on `state-tidied/`.
- **`doctor`**, inside a child that runs `runDoctor` over the corpus and prints its own elapsed time (start-up
  excluded). The checks that need T3 Code or start a program are fakes with fixed latencies: probe 20 ms, connect
  400 ms, the instance list 40 ms, the config 40 ms, the thread list 80 ms, close 20 ms, each version probe of an
  agent's program 450 ms and the schedule query 350 ms. It measures how t3sm waits, not your T3 Code.

When a change is justified by these numbers, put them in the CHANGELOG with the machine described (CPU, cores, OS,
Node), as the table's last line does. The bench does not run in CI, since the
numbers depend on the machine; part 4's before and after are in [docs/architecture.md](docs/architecture.md#speed).

## Failure tests (`test/failure/`)

These run in `npm test` like the others, with no T3 Code and no real folder. They break one thing on purpose (T3 Code
closing mid-import, a killed process, a full disk, a read-only folder, a long or non-ASCII path, a file that cannot be
read or changes while it is read, two writers, a stale lock, a corrupt state file) and check what is true afterwards:
the exit code, the words the user reads (from the catalogues, never "Unexpected error", never the home folder), no file
t3sm did not write changed, no half-written file under a final name, and file times restored or still journaled. A bug
one of them finds gets its fix and a regression test in the usual place (`test/<folder of the code>/`).

To add a case, put it in the file of its kind (`waves`, `killed`, `disk`, `files`, `state`) and use
`test/failure/helpers.ts`:

- `withScratch(fn)`: a folder under `os.tmpdir()`, removed afterwards. Never a real home or state folder.
- `errno(code)`: an error as Node's file system throws it (`ENOSPC`, `EROFS`, `EACCES`, `EBUSY`).
- `faultyFs(base, faults)`: a deps object that already exists (`AtomicWriteDeps`, `MaterializeFs`, the importer's
  `utimes` and `stat`) with calls that fail on cue (`Fault`: which call, which path, after how many).
- `withFsFaults(dir, faults, fn)` and `withReadFaults(dir, faults, fn)`: the same for what has no deps seam (the
  journal's appends, `sync.log`, a transcript read), by replacing Node's own functions for the length of `fn`, only
  for paths under `dir`. They change a global, so never run two such tests at once (`node:test` runs the tests of a
  file one after another; leave it so).
- `Crash`, `life()`, `die()` and `MortalJournal`: "the process died here". Everything that process shares stops
  touching the disk, so a `finally` block does what a killed process could not do. The test then starts a new run
  against the same folders and checks that it recovers.
- `t3Link(api, error, closing)`: a fake T3 Code that goes away at the call, the answer or just after.

Write the failing test first. Prefer an existing deps seam to a new one. Synthetic data only.

## Live tests against a real T3 Code (`T3_E2E=1`)

`test/e2e/*.live.test.ts` are skipped unless `T3_E2E=1`. They talk to the T3 Code running on your machine:

| File | What it does |
| :-- | :-- |
| `live.test.ts` | Read-only: token, `server.getConfig`, `agentSessions.scan` |
| `apply.live.test.ts` | The full apply path: 3 synthetic old transcripts plus one that must be parked, one wave, mtimes restored, re-apply is a no-op (Windows) |
| `convert.live.test.ts` | One synthetic OpenCode-style session converted, imported, and resumed with `claude --resume -p` (Windows; spends a few tokens) |
| `merge.live.test.ts` | Import, a hand-made terminal continuation, merge, rollback (Windows) |
| `organize.live.test.ts` | Imports 3 synthetic threads (human, human with a technical title, automated), then organize (archive, show, retitle, pin; limited to that project) and its undo; a faithful copy of a synthetic home-folder conversation imported and resumed with `claude --resume -p`; `project.delete` on an empty project (Windows). Writes synthetic transcripts into `~/.claude` and three disposable projects into T3 Code (`.spike/organize-e2e*`), spends a few tokens, run it with `--test-timeout=480000` |
| `followup.live.test.ts` | Measures how T3 Code behaves (spike S7 and S8, `docs/spikes/`): a synthetic transcript imported into a disposable `.spike/` project, records appended and imported again (S7a; S7b continues the thread in T3 Code first, one model turn), and `thread.settle` with a `settledAt` (S8, S8b). Prints one JSON line per case with the outcome; fails only when its own set-up breaks (Windows). Run it with `--test-timeout=480000` |
| `worktree.live.test.ts` | A synthetic main checkout with one linked worktree (the files git writes, git is never run) and one transcript from the worktree: planned and imported into the main checkout's project, with no project for the worktree folder (Windows; T3 Code 0.1.11 or later) |
| `cloud.live.test.ts` | Read-only: your own `claude` lists the `~/.claude` account's cloud sessions (goes online, no tokens, writes nothing; needs `claude` on `PATH`, not T3 Code) |

Rules, because these write to your real Claude account folder and your real T3 Code:

- Run them only on your own machine, with T3 Code open and **`CLAUDE_CONFIG_DIR` unset**: the writing ones refuse
  to start when it is set.
- They write synthetic transcripts into your **real** `~/.claude/projects/`, in the encoded folder of a disposable
  project folder under `.spike/` (for example `.spike/apply-e2e`), only after checking that `~/.claude` is T3 Code's
  `claudeAgent` home. They refuse to start when that encoded folder, the project folder or a T3 project for it already
  exists (a leftover), so they never write next to files they did not create. In `finally` they remove everything they
  created: the T3 project with its threads, the transcripts, the empty encoded folder, the temp folders. If a run is
  killed, check for leftovers named after `.spike/*-e2e` in `~/.claude/projects/` and in T3 Code, and remove them by
  hand before the next run.
- Never point them at real sessions or change them to do so, and never run them in CI.

```bash
T3_E2E=1 node --test --test-timeout=180000 test/e2e/apply.live.test.ts
```

In PowerShell: `$env:T3_E2E=1; node --test --test-timeout=180000 test/e2e/apply.live.test.ts`.

To check a new T3 Code build, `npm run live:all` runs every file above, one at a time with its own timeout, and
removes `CLAUDE_CONFIG_DIR` from each child. Name some to run only those: `npm run live:all -- apply merge`. It
refuses outside Windows, in CI and without `T3_E2E=1`. When every file passed on a version t3sm does not list yet, it
prints the line to add to `TESTED_VERSIONS` in `src/t3/compat.ts` (also in `.spike/compat-line.txt`); it never edits
the source. Adding a tested version also changes the tests and docs that list them (search for the previous version).
Clean-up retries removing a project folder T3 Code still holds open for up to about 18 s; a folder still there after
that fails the file, as before.

## Ground rules

- **Zero runtime dependencies.** Node's standard library only (`node:sqlite` for OpenCode).
- **Never write what is not ours.** No writes to T3 Code's database or settings file, to another agent's folder, or
  to a native transcript's content. `test/safety/boundaries.test.ts` checks the first two.
- **Journal before change, restore in `finally`.** Every file time t3sm moves is journaled first; a new write path
  needs a rollback path and a test for it.
- **Reads are safe, writes ask.** A command that writes must refuse on a non-terminal without `--yes` (exit 2).
- **Synthetic fixtures only.** No real paths, names, emails, tokens or project names in tests, fixtures, docs or
  screenshots: use `C:/work/demo`, `~/code/app`, `a***@example.com`. Before a pull request, check your changes against
  your own private data, with a denylist kept **outside** the repository (never commit it):

  1. Write one Perl-style pattern per line in, say, `~/.t3sm-denylist`: your names and usernames, email addresses,
     employer and client names, real folder and project names. Write `.{1,2}` where a word has an accented letter, so
     the accented and unaccented spellings both match.
  2. Run it over every file git would publish. It must print nothing:

     ```bash
     git grep -n -I -i -P --untracked -f ~/.t3sm-denylist -- .
     git grep -n -I -i -P --untracked "@(gmail|outlook|hotmail|icloud)\.com" -- .
     ```

- **Cross-platform.** CI runs Ubuntu, macOS and Windows on Node 22, 24 and 26. Path handling goes through
  `src/core/paths.ts`.
- **Honest docs.** The status tables say only what was run. Mark anything unverified as such.
- **Changelog.** Describe user-visible changes under `## [Unreleased]` in `CHANGELOG.md`, short and in the shape
  of [docs/changelog-style.md](docs/changelog-style.md); the release check enforces it.

## Pull requests

Fill in the template. CI must be green (`ci-ok`): typecheck, tests, build, the release check and the assets check. If
you changed the art or the CLI's plan summary, run `npm run assets` and commit `docs/assets/`: CI regenerates the
images and fails on any difference (the terminal demo is rendered with the CLI's own formatters).

Commit messages in conventional style: `feat:`, `fix:`, `docs:`, `test:`, `chore:`.

## Releasing (maintainer)

See [docs/launch.md](docs/launch.md#release-routine): `node scripts/release.js X.Y.Z`, a release pull request, then
a `vX.Y.Z` tag on `main`, which the Release workflow checks and publishes.

Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
