import type { Plan, PlanItem } from "../core/types.ts";

/**
 * The synthetic plan `t3sm plan --demo` shows and the README's terminal demo draws (scripts/build-assets.js). Nothing
 * here comes from a real machine: invented counts, `C:/work/p<n>` folders, no sessions.
 */
export function demoPlan(): Plan {
  const items: PlanItem[] = [];
  const add = (n: number, harness: string, action: Record<string, unknown>): void => {
    for (let i = 0; i < n; i++) items.push({ session: { harness }, action, notes: [] } as unknown as PlanItem);
  };
  add(251, "claude", { kind: "import", instanceId: "claude-work" });
  add(155, "claude", { kind: "import", instanceId: "claudeAgent" });
  add(6, "opencode", { kind: "convert-import", instanceId: "claudeAgent" });
  add(41, "claude", { kind: "skip", reason: "backup-copy" });
  add(9, "claude", { kind: "skip", reason: "cwd-missing" });
  add(5, "claude", { kind: "skip", reason: "active" });
  add(3, "claude", { kind: "skip", reason: "subagent" });
  return {
    version: 1, runId: "20261111-093012-a1b2", createdAt: "2026-11-11T09:30:12.000Z", t3Version: "0.1.9-nightly.20261110.4465",
    instancesToCreate: [{ id: "claude-work", driver: "claudeAgent", displayName: "Claude · Work", accentColor: null, homePath: "~/.claude-work", environment: [] }],
    projectsToCreate: Array.from({ length: 12 }, (_, i) => ({ root: `C:/work/p${i}`, title: `p${i}`, defaultInstanceId: null })),
    projectAccounts: [], projectDefaults: [], mirrorCopies: [], items, warnings: [],
  } as unknown as Plan;
}

/** The account names the demo shows. */
export const DEMO_NAMES: Record<string, string> = { claudeAgent: "Claude · Personal", "claude-work": "Claude · Work" };
