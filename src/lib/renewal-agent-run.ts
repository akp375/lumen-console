// Runs the Renewal agent for real: Claude through callClaude() (feature "renewal_agent", logged to
// llm_calls, daily budget applies), renewal data from lib/metrics.ts, runs saved to Supabase. Server-side only.
import { AS_OF_DATE } from "./as-of-date";
import { callClaude, DEFAULT_MODEL } from "./claude";
import { loadRenewalAgentInputs } from "./metrics";
import { runRenewalAgent } from "./renewal-agent";
import { supabaseRunStore } from "./agent-db";
import type { AgentEvent, AgentRunView } from "./pipeline-agent-shared";
import { RENEWAL_AGENT_GOAL } from "./renewal-agent-shared";

export async function startRenewalAgentRun(onEvent: (e: AgentEvent) => void): Promise<AgentRunView> {
  const inputs = await loadRenewalAgentInputs(AS_OF_DATE);
  return runRenewalAgent({
    inputs,
    asOf: AS_OF_DATE,
    model: DEFAULT_MODEL,
    goal: RENEWAL_AGENT_GOAL,
    store: supabaseRunStore,
    onEvent,
    callModel: async (req) => {
      const r = await callClaude({
        feature: "renewal_agent",
        model: DEFAULT_MODEL,
        system: req.system,
        cacheSystem: true,
        messages: req.messages,
        tools: req.tools,
        toolChoice: req.toolChoice,
        maxTokens: req.maxTokens,
        timeoutMs: req.timeoutMs,
      });
      return { content: r.content, stopReason: r.stopReason, costUsd: r.costUsd, model: r.model };
    },
  });
}
