// Renewal agent: goal and limits shared by the server and the panel (no secrets, no database code).
// Types, labels and the panel are the Pipeline agent's (pipeline-agent-shared.ts).
import { PIPELINE_AGENT_LIMITS } from "./pipeline-agent-shared.ts";

export const RENEWAL_AGENT_GOAL = "Review this quarter's at-risk renewals, investigate why each is at risk, and propose specific save actions.";

/** The same limits as the Pipeline agent: 8 investigation calls, 3 proposals, $0.50 a run, 2 minutes. */
export const RENEWAL_AGENT_LIMITS = {
  ...PIPELINE_AGENT_LIMITS,
  /** A drafted customer email in a task's notes stays short. */
  maxEmailChars: 1200,
} as const;
