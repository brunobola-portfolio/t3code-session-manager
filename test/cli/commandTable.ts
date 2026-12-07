// Which file under src/cli/commands/ each command name loads and which export the dispatch in src/cli/main.ts calls.
// Written out by hand, so a typo in main.ts's lazy map (a wrong file, a wrong export) fails a test instead of a user.

export const COMMAND_EXPORTS: Record<string, { file: string; exportName: string }> = {
  accounts: { file: "accounts", exportName: "accountsCommand" },
  apply: { file: "apply", exportName: "applyCommand" },
  changelog: { file: "changelog", exportName: "changelogCommand" },
  cloud: { file: "cloud", exportName: "cloudCommand" },
  dedupe: { file: "quarantine", exportName: "dedupeCommand" },
  doctor: { file: "doctor", exportName: "doctorCommand" },
  help: { file: "help", exportName: "helpCommand" },
  journal: { file: "journal", exportName: "journalCommand" },
  merge: { file: "merge", exportName: "mergeCommand" },
  organize: { file: "organize", exportName: "organizeCommand" },
  plan: { file: "plan", exportName: "planCommand" },
  projects: { file: "projects", exportName: "projectsCommand" },
  quarantine: { file: "quarantine", exportName: "quarantineCommand" },
  recover: { file: "recover", exportName: "recoverCommand" },
  rollback: { file: "rollback", exportName: "rollbackCommand" },
  runs: { file: "rollback", exportName: "runsCommand" },
  scan: { file: "scan", exportName: "scanCommand" },
  schedule: { file: "schedule", exportName: "scheduleCommand" },
  start: { file: "start", exportName: "startCommand" },
  stats: { file: "stats", exportName: "statsCommand" },
  status: { file: "status", exportName: "statusCommand" },
  sync: { file: "sync", exportName: "syncCommand" },
  tidy: { file: "tidy", exportName: "tidyCommand" },
  update: { file: "update", exportName: "updateCommand" },
};
