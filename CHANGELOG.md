# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Each entry follows [docs/changelog-style.md](docs/changelog-style.md).

## [Unreleased]

## [0.10.0] - 2026-12-22

Antigravity conversations can now be brought into T3 Code, and every converted conversation reads like a real thread:
the answer first, the agent's steps in a section you open. `plan` also names the projects whose account would change.

### Added

- **Antigravity conversations in T3 Code.** t3sm converts the conversations of the Antigravity app, `agy` and the
  IDE, with their requests, answers and tool results. One without a workspace goes to the General folder.
  Antigravity's folders are never written. Guide: `docs/migrate/antigravity.md`.
- **`t3sm scan` says what it could not bring.** For example, how many Antigravity conversations are kept only in an
  encrypted file from before agy 1.0.4. These are notes, not read errors.
- **`t3sm recover <id>` brings back a converted conversation you undid.** After `t3sm rollback --archive-threads`, it is
  converted again as a new conversation. `plan` and `sync` never do that by themselves.

### Changed

- **Converted conversations read like threads.** The agent's steps, once raw text above the answer, are one closed
  section with the task list, each command and its result. Applies to Antigravity, OpenCode and compressed Codex.
- **Artifacts and pictures show in the thread.** An artifact made for you is linked with its summary, and local
  pictures and videos are displayed instead of only named.
- **Converted threads keep their own title.** The one Antigravity or OpenCode gave the conversation, not the start of
  the first request.
- **`t3sm plan` and `apply` name the projects whose account would change.** The screen shows each one, before and after;
  until now only `plan.md` did. The result says how many changed.

### Fixed

- **A converted conversation never loads a picture from another computer.** A picture or video on a network path is
  named, not shown.
- **Changing a project's account keeps its model.** Before, the project went back to the account's standard model.

## [0.9.1] - 2026-12-20

A conversation kept in two Claude accounts is no longer offered for merging when neither copy changed. T3 Code
`0.1.17-nightly.20261216.6339` is now a tested version.

### Changed

- **T3 Code `0.1.17-nightly.20261216.6339` is a tested version.** The read-only, apply, merge, organize, worktree and
  follow-up live tests passed on it, so it no longer shows the untested-version warning.

### Fixed

- **A conversation kept in two Claude accounts is compared with its own import.** Before, the plan and `t3sm merge`
  compared one account's copy with the other's import, saw messages that were already in T3 Code as new, and the
  merge failed.

## [0.9.0] - 2026-12-16

`t3sm plan --demo` shows what a plan looks like before you point t3sm at your own sessions. `t3sm status` says
plainly when a line needs nothing from you.

### Added

- **`t3sm plan --demo` shows a plan on synthetic data.** It reads and writes nothing on your computer and does not
  contact T3 Code.

### Changed

- **Conversations started in T3 Code that t3sm leaves out say there is nothing to do.** Before, the line in
  `t3sm status` read like a problem.

## [0.8.4] - 2026-12-16

Conversations from git worktrees now land in the project of their main folder, the way T3 Code itself imports them.
T3 Code 0.1.17 is now a tested version.

### Changed

- **Conversations from a git worktree go to the project of its main folder.** With T3 Code 0.1.11 or later, T3 Code
  shows each one there with its branch, and the plan says how many go where. A worktree that already has its own
  project in T3 Code keeps it.
- **T3 Code 0.1.17 is a tested version.** Every live test passed on `0.1.17-nightly.20261215.6275`, so it no longer
  shows the untested-version warning.

## [0.8.3] - 2026-12-09

### Fixed

- **Copies for a project with a very long folder path go where Claude Code looks.** Claude Code cuts a folder name
  over 200 characters and adds a hash; t3sm names such a folder the same way and finds it whatever the case of
  the drive letter, so a conversation there is found.
- **Your home folder and email addresses stay hidden in more messages.** `status` masks an address in a project
  folder's name in every item, and `quarantine`, `dedupe` and `accounts --init` show your home folder as `~`.
- **A full disk or a read-only state folder is named as such, not "Unexpected error".** `apply`, also with
  `--dry-run`, says t3sm could not write to its state folder, with the error code; `plan` says no new plan was saved
  and `apply` still uses the previous one.
- **A size just under a unit shows in the next one.** `status`, `doctor` and `tidy` say "1 MB" where they said
  "1,024 KB".
- **Reading T3 Code's conversations stops when it should.** `merge` and `apply` ask for no more conversation details
  once you press Ctrl+C, and `merge` then stops without merging anything; `doctor` stops once its time for them runs
  out or it closes its T3 Code session.
- **`recover` takes the newest copy, and deferred counts name unreadable files.** A conversation in two accounts
  comes back from its newest copy, as `recover --deleted` lists; a deferral says "could not be read", not only
  "locked".

## [0.8.2] - 2026-12-09

`doctor` now settles whether T3 Code took the copies t3sm wrote, and says when the note about them goes away. The
warning about an untested T3 Code, and a few other messages, now speak your language.

### Fixed

- **`doctor` no longer stays unsure about copies T3 Code did not take.** When such a copy is left to decide, it reads
  the conversations that changed since the last sync cycle itself (up to 40, saving nothing). A conversation T3 Code
  cannot describe is named apart.
- **The note about copies T3 Code did not take says when it goes away.** t3sm stops looking for a copy 30 days after
  its run, and `doctor` now says how many days are left.
- **The untested-version warning speaks your language.** It is in Portuguese with `--lang pt` or a Portuguese
  setting. It no longer says every change is journaled on commands that only read.
- **`schedule status` words a reset of t3sm's memory of T3 Code's conversations.** It no longer shows the raw log
  word `t3-reset`.
- **An invalid `--lang` is worded in the language your environment or config gives.**

## [0.8.1] - 2026-12-07

T3 Code 0.1.15 is now a tested version. Nothing else changes.

### Changed

- **T3 Code 0.1.15 is tested.** Imports, conversions, merges, organizing, settling dates and cloud sessions were checked
  live on `0.1.15-nightly.20261207.5851`, so it no longer shows the untested-version warning.

## [0.8.0] - 2026-12-07

t3sm now tells which conversations started in T3 Code are still there, deleted or unmatched (the first run reads
them once), and `t3sm tidy` keeps its own files small. It also starts, scans and runs `doctor` faster, and a failed
background cycle retries once and logs where it failed.

### Added

- **Conversations started in T3 Code are matched to their threads.** t3sm reads each Claude conversation in T3 Code
  that has run, once and then when it changes, and keeps only ids, times and marks: no titles, paths or content.
  `t3sm status` names the ones you deleted and how many are unread; see `t3sm help t3-native`.
- **`t3sm recover --deleted` lists the conversations you started in T3 Code and deleted.** Each comes with the
  command that brings it back. `doctor` and `status` also name copies t3sm wrote that T3 Code did not take; see
  `t3sm help not-imported`.
- **`t3sm tidy` keeps t3sm's own files small.** After a preview and your yes, it removes old run folders and folds
  old file-time entries out of the journal. Removed run folders cannot be brought back; the old journal is kept as
  a backup. Nothing tidies by itself; see `t3sm help tidy`.
- **`t3sm status` and `t3sm doctor` show what t3sm's files take.** They say when `t3sm tidy` would free space and
  when `t3-sessions.json` passes 5 MB; `status --json` adds `disk` and `transient`. The discovery cache now stops
  at 50 MB by dropping its oldest entries, which are read again; `status` says so.
- **`t3sm doctor` checks two more things and no longer calls a reachable T3 Code unreachable.** It reports
  old temporary files (`doctor --repair` deletes them) and unreadable journal lines. When T3 Code's instance list
  fails or takes over 3 s, the Codex and Pi checks now warn and say so.

### Changed

- **The background sync retries a brief T3 Code outage once and logs why a cycle failed.** It reruns after 5
  seconds, not for a closed T3 Code or a manual `sync`. A failed log line ends with `step=`, `reason=` or `errno=`;
  three failed cycles in a row notify with the cause. `status` notes a worked retry for 24 hours.
- **`t3sm recover` is more careful.** It refuses a conversation t3sm now knows T3 Code holds, and warns when some
  T3 Code conversations are unread. An unmatched conversation is no longer offered to it: the help says t3sm found
  no thread that names it.
- **t3sm starts, scans and runs `doctor` faster.** On the benchmark's synthetic corpus (1,900 transcripts),
  installed `--version` takes 65 ms, was 254 (a checkout is slower), and a cold `scan` 1.0 s, was 1.5 s; `doctor`
  with a simulated T3 Code 0.7 s, was 3.2 s. `T3SM_SCAN_CONCURRENCY` sets how many are read at once.

### Fixed

- **A T3 Code placeholder is no longer read as a session, and an idle cycle keeps what T3 Code applied.** A cycle
  with nothing to import now records an import T3 Code applied unconfirmed, so a session resumed later is seen as
  continued.
- **A full disk is named, a damaged journal line is skipped and a locked source waits.** `apply` and a conversion
  say so and stop before any file time moves. `runs` and `rollback` skip an unreadable line. A source another
  program holds waits for the next run; a folder t3sm may not open counts as a read error.
- **A sync that follows a copy or a merge stops when it cannot journal it.** On a full disk the cycle now ends with
  the journal's error, instead of counting one failed copy and going on.
- **A configuration error and an unexpected error show your home folder as `~`.** This holds when the path sits
  inside a `file:///` link.

## [0.7.3] - 2026-12-04

`t3sm status` now reports what the last sync really saw: no stale pending count, and the conversations held back
or left out are named.

### Fixed

- **The pending count is no longer stale.** It used to come from the last `t3sm plan`, however old; the newer of
  that plan and the last sync now wins, and what was imported since is no longer counted.
- **A conversation held after one failed import shows in `status`.** Before, it needed a second failed run, which
  `sync` never makes.
- **A conversation T3 Code no longer shows and refused to take back is left out.** `plan`, `sync` and `apply` stop
  proposing it, including as a new conversion; it is still in its agent.
- **A pending count from a sync says how old it is.** With T3 Code closed for days, an old count looked current.
- **`t3sm start` names why sessions stay out.** Six reasons showed as their internal names, such as
  `removed-in-t3`.
- **A merge count is no longer read as pending imports.** A `merge-pending=` line in `sync.log` showed as that many
  sessions waiting.

## [0.7.2] - 2026-12-04

The npm package keeps its name, `t3code-session-manager`, so updates from npm and GitHub go on as before, with no
switch. `t3sm status` now says when the watcher could not restart after an update, and how to fix it.

### Changed

- **The npm package keeps its name, `t3code-session-manager`.** npm refuses the name `t3sm` as too close to others,
  so the switch 0.7.1 prepared is gone: `t3sm update` and the automatic update take every release as before, from
  npm or GitHub, and `t3sm status` no longer offers a switch.

- **`accounts --init` and `--rename` ask before they write.** Off a terminal they need `--yes`; on a terminal,
  `--init --force` and a rename ask first, like every other command that writes.

### Fixed

- **A watcher the update could not start again needs you at once.** `t3sm status` said it was stopped and sync ran on
  its schedule; it now says the restart failed, and while one is under way, that it is restarting.
- **A scheduled task Windows will not replace says how to fix it.** When it was made from an Administrator shell,
  `t3sm update`, `schedule install` and `status` say to remove it there, then run `schedule install` again.
- **`accounts --init` with no Claude account found writes nothing.** It used to write a config.json every later
  command rejected; it now says to open Claude Code once and run it again.

## [0.7.1] - 2026-12-03

From 0.8.0 the npm package is called `t3sm`, like the command, and this release prepares installs under the old name
for it: once a release under the new name exists, `t3sm update` switches to it with one yes. One unreadable session
file no longer stops discovery.

### Added

- **`t3sm update` switches an install to the new package name `t3sm`.** Once a release under that name exists, after
  one yes it installs `t3sm`, removes the old package and starts the watcher again from the new one;
  `t3sm status` and `t3sm update --check` say when. Until then `t3sm update` updates as before.

### Changed

- **The automatic update stays before the rename on an install from GitHub.** npm refuses a release under the new
  name over the old package (`EEXIST`), so the watcher takes only the releases before it and leaves the switch to
  `t3sm update`.

### Fixed

- **One unreadable session file no longer stops discovery.** A transcript or folder that cannot be read (permission
  denied) is reported and skipped; `plan`, `scan`, `status` and the watcher go on with every other session.
- **An OpenCode session with a broken time is skipped, not fatal.** The other OpenCode sessions are still found,
  and reading that one names it.
- **A cut never splits an emoji.** Long tool output and a long first message are cut before a whole character,
  so a converted conversation never holds half of one.
- **The tests no longer leave folders in the temp folder.** Each run of the suite left 120 behind.

## [0.7.0] - 2026-12-03

Imported threads now keep the date the conversation really happened, and a cloud session continued both here and in
the cloud becomes one thread. `t3sm start` can bring cloud sessions too, and T3 Code 0.1.14 is tested.

### Added

- **A cloud session continued both here and in the cloud becomes one thread.** `t3sm cloud pull` joins your turns
  and the cloud's, with a note between them for Claude; when a join could lose a turn, both threads stay instead.
- **`t3sm start` brings your cloud sessions too.** A new step lists the sessions from claude.ai/code that are not
  here yet, or that went on since, and pulls the ones you pick after one yes.

### Changed

- **Pulling a cloud session again keeps what you set in T3 Code.** The new thread takes the old one's title and
  active or settled state; a thread you archived stays archived, and `--all` leaves it out.
- **The code follows the cloud when nothing can be lost.** In a checkout t3sm made, a clean branch is fast-forwarded
  to the cloud's commits; anywhere else the pull only says how many commits each side has.
- **T3 Code 0.1.14 is tested.** Imports, dates, merges and settling were checked live on
  `0.1.14-nightly.20261203`, so it no longer shows the untested-version warning.

### Fixed

- **Imported threads keep their real date.** A session from the last 20 days shows in T3 Code when it really
  happened, not as today; an older one shows as 20 days ago, in its original order.
- **A code folder typed as a relative path is kept in full.** `code` at the cloud folder question or in `--base`
  becomes the full folder before it is used or saved, so a later pull puts the code in the same place.
- **Older T3 Code builds connect again.** A T3 Code that answered "websocket ticket request failed (HTTP 404)" now
  gets the ticket the way its own app asks for it, so `t3sm doctor` and every command work there.

## [0.6.0] - 2026-11-26

Sessions you started on claude.ai/code or in the Claude app come to this PC: the code on its branch, the
conversation in T3 Code, ready to continue. No tokens are spent.

### Added

- **Cloud sessions come to this PC.** `t3sm cloud` lists the sessions that ran on claude.ai/code or in the Claude
  app. `t3sm cloud pull <id>` puts the code on its branch in a worktree and imports the conversation into T3 Code,
  ready for `claude --resume`. It costs no tokens.
- **Help for when a pull goes wrong.** `t3sm help cloud` covers sign-in, git, a session that waits, and undo.

## [0.5.0] - 2026-11-22

`t3sm stats`, a plan you filter in the browser, titles written by T3 Code when you ask, and a smaller journal. On
Windows run `t3sm update` once by hand: the automatic update of 0.3.0 to 0.4.1 never ran there.

### Added

- **`t3sm stats` shows what you have.** Sessions per agent, per Claude Code account and per month, plus what t3sm
  imported and converted; read-only, no T3 Code needed, nothing is sent anywhere. `--json` for scripts.
- **`t3sm plan --html` also writes plan.html.** One file to open in a browser, next to plan.md, with filters by
  project, account, action and skip reason and a search box; it loads nothing from the network.
- **T3 Code can write the titles that stay technical.** `t3sm organize --ai-titles` first says how many, with which
  model and the cap per run (`--ai-titles-max`, 50), since it spends your provider's tokens; `--undo` puts the old
  titles back, sync never asks, and a title T3 Code cannot write shows its reason.
- **`t3sm journal compact` makes journal.jsonl smaller.** It folds runs that ended more than 90 days ago
  (`--older-than <days>`), never one with anything pending, keeps the old journal as a backup next to it, and asks
  first; `--dry-run` shows how much it saves.

### Changed

- **More technical titles are cleaned.** Task notifications, shell runs and agent wake-ups no longer become a title, and
  "Imported thread" or a bare command such as `/clear` is replaced by the first real message when there is one.
- **Old conversations keep their own date.** When the history rule settles one, T3 Code records its last activity
  instead of the moment t3sm settled it.

### Fixed

- **The automatic update runs on Windows.** The background process was started in a way that ran nothing, so updates
  and the restart after one waited for you or for the scheduled task.
- **Sessions of git worktrees stay where they were planned.** T3 Code now imports them with the main folder; t3sm
  sets them aside while that folder imports, and waits if one is in use.
- **Empty sessions no longer fail in every run.** One with only commands such as `/clear` and no reply, or only Claude
  Code errors, is skipped as "nothing to show", because T3 Code imports nothing of it.

## [0.4.1] - 2026-11-16

Every release is now staged on npm with provenance and goes live only after a maintainer approves it with 2FA. The
README shows the version on npm.

### Changed

- **Releases are staged on npm and approved with 2FA.** GitHub Actions builds each one from its tag with provenance,
  through npm's Trusted Publisher and no stored token; `npm audit signatures` verifies what you install.
- **The README shows the version on npm.** A badge links to the package page.

## [0.4.0] - 2026-11-16

t3sm is on npm: `npm install -g t3code-session-manager` installs it without git, and it keeps itself up to date from
there. Installs from GitHub keep working and can move over with `t3sm update --source npm`.

### Added

- **t3sm is published on npm, with provenance.** Each release is built by GitHub Actions from its tag and signed, so
  `npm audit signatures` and the package page show which commit made it.
- **Updates come from where t3sm was installed.** An install from npm updates from the registry, the daily check
  included; `t3sm update --source npm` or `--source github` chooses, and `t3sm update --check` names the source.

### Changed

- **The README and the guides install from npm.** Installing from GitHub or from a checkout stays documented as an
  alternative.

## [0.3.1] - 2026-11-16

Fixes from the first real run of 0.3.0, and a way to bring back a conversation whose T3 Code thread you deleted. If you
ran `t3sm start` with 0.3.0, run it again: the questions come back.

### Added

- **`t3sm recover <id>` brings back a deleted conversation.** For one started in T3 Code whose thread is gone when t3sm
  cannot tell by itself. It asks first, imports a faithful copy, and `t3sm rollback --run <id> --archive-threads`
  undoes it.

### Fixed

- **Your answers in `t3sm start` are saved as you give them.** Before, Enter at the final "Save?" question saved
  nothing, so the import left those conversations out.
- **An upgrade from 0.2 asks the history question again.** A 0.2 `config.json` kept every conversation visible and
  never met the 0.3 rule (90 days, at least 10 per project); it is asked once more, starting from what you had.
- **Changing T3 Code's own auto-settle option works, and is asked in clearer words.** Before, it failed with
  `missing required scope: settings:write`; only the runs that change a T3 Code setting ask for that permission.
- **The minimum per project holds against T3 Code's own auto-settle.** While that option is on, t3sm marks the
  conversations it keeps for the minimum a week before the option could put them away. A mark cannot be undone; see
  `t3sm help history`.
- **`t3sm status` says "keep failing to import" only when it is true.** Conversations the newest plan skips for
  another reason (started in T3 Code, already there, in use) are no longer listed.

## [0.3.0] - 2026-11-15

t3sm 0.3 brings every conversation into T3 Code and keeps it there, each project showing its recent history. The
background sync now updates and restarts itself, and every screen is redesigned, in English or European Portuguese.

### Added

- **Conversations started in T3 Code are recognised.** They are never imported twice, and one whose thread you deleted
  comes back as a faithful copy after your yes (`organize.sessions.orphaned`). See `t3sm help t3-native`.
- **Copies of home-folder conversations follow their original.** Keep working in VS Code or a terminal and
  `t3sm sync` brings the new messages in as a new revision of the thread; `t3sm rollback` undoes it.
- **Each project shows its recent history.** The last 90 days, and at least 10 per project; older conversations move
  to the Settled shelf, oldest first. Choose it in `t3sm start` or with `t3sm organize --history`; see
  `t3sm help history`.
- **Automatic updates.** Once a day the background watcher installs a newer patch or minor release, checks that it
  runs and rolls back if not. `t3sm update` does it by hand and `t3sm changelog` shows what is new; see
  `t3sm help updates`.
- **`t3sm organize` tidies the history it imported.** It archives automated conversations, gives readable titles,
  applies the history rule and pins recent projects, after a preview you can review item by item;
  `t3sm organize --undo` reverts a run.
- **`t3sm status`, help topics and `/t3sm` commands inside T3 Code.** `status` says in one line whether t3sm needs you
  and what to run, `t3sm help <topic>` explains every message, and the plugin adds `/t3sm:status`, `:sync`,
  `:organize` and `:import`.

### Changed

- **Every screen is redesigned, in your language.** English or European Portuguese (`--lang`, or your system's
  language), with tables, panels and progress bars that fit 40 to 200 columns and work without colour or Unicode.
- **The guided set-up (`t3sm start`) now has 11 steps.** It asks what to do with sessions from refused, temporary or
  automated folders, then organizes after the import, each step shown with real numbers before your yes.
- **The background sync looks after itself.** It restarts into a new t3sm after an upgrade, is kept alive every 15
  minutes, follows your decisions and can notify you when it needs you; `t3sm schedule restart` restarts it by hand.
- **Any T3 Code version works.** An untested version prints one warning instead of stopping; only an unknown response
  shape still stops before the first write.

### Fixed

- **Copies from folders T3 Code refuses reach their project.** `t3sm apply` now creates the General folder they go to.
  Also: `/t3sm:sync` no longer fails, Windows file locks are retried, and narrow windows wrap instead of cutting text.

### Security

- **The watcher is stopped through its own authenticated endpoint, never by process name.** t3sm talks only to T3 Code
  on loopback and to its own release source, and strips control characters from any text it shows.

## [0.2.1] - 2026-11-12

Installing from GitHub works on npm 11.

### Fixed

- **`npm install -g` from GitHub works on npm 11.** The build now needs only Node, and the install line adds
  `--install-links` so npm keeps a real copy; CI runs that line on Windows, macOS and Linux.

## [0.2.0] - 2026-11-12

One command to update t3sm, and a shorter help screen.

### Added

- **`t3sm update` updates t3sm in one command.** It asks first and runs npm for you. Coming from 0.1.0, run the README
  install line once; from then on `t3sm update` is enough.

### Changed

- **`t3sm --help` groups the commands by what you want to do.** Each command's own `--help` keeps the full options.
- **The quick start is "install once, then run `t3sm`".** The same on Windows, macOS and Linux; `npx` stays as the
  no-install way.

## [0.1.0] - 2026-11-12

First public release: Claude Code, Codex, Pi and OpenCode sessions in T3 Code as resumable threads, each under its own
Claude account.

### Added

- **`t3sm plan` and `t3sm apply` import your sessions.** The plan is a readable `plan.md`; the import uses T3 Code's own
  importer in waves, beyond its 30-day and 100-session limits, with every file time journaled and restored.
- **Each conversation under the right Claude account.** Accounts are found in `~/.claude*` folders, shell aliases and
  VS Code; `t3sm accounts` and `t3sm projects` show and change which account a project uses.
- **`t3sm start`, a guided assistant.** Short steps from the first check to the background sync, asking before every
  write and saying how to undo it, in English or Portuguese; a Claude Code skill does the same from a chat.
- **`t3sm sync` and `t3sm schedule` keep T3 Code up to date.** Cautious unattended imports (at most 200 per cycle), and
  `t3sm merge` brings work continued in a terminal into its thread.
- **Codex and OpenCode sessions are converted.** Compressed Codex rollouts and OpenCode conversations become Claude
  threads; the agents' own files are never changed.
- **Every change can be undone.** `t3sm runs` and `t3sm rollback` undo a run, `t3sm doctor` checks the set-up and
  repairs file times after a crash, and `dedupe` and `quarantine` move copies aside reversibly.
