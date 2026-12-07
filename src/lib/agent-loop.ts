// The tool-use loop shared by Cockpit's agents (the Pipeline agent and the Renewal agent). Server-side only.
//
// Claude gets a goal and read-only tools, decides which to call and in what order, and may record up to
// maxProposals proposed actions with propose_action. Proposing executes nothing: a person approves or
// rejects each one (lib/agent-actions.ts).
//
// Limits per run: maxToolCalls investigation calls (proposals don't count), maxProposals proposals, a
// cost limit, a time limit and a turn limit, plus the daily budget in callClaude(). When a limit is
// reached Claude gets one last turn with no tools to write its summary. The summary and every
// proposal's reason are grounding-checked against the tool results.
//
// Each agent supplies an AgentSpec (its tools, prompt and checks); Claude and the database are passed in
// (LoopDeps), so the loop can be tested with both faked.
import type Anthropic from "@anthropic-ai/sdk";
import { estimateTimedOutCall } from "./claude-cost.ts";
import { checkGrounding } from "./grounding.ts";
import {
  PIPELINE_AGENT_LIMITS,
  groundingKey,
  type ActionDetails,
  type ActionType,
  type AgentActionView,
  type AgentEvent,
  type AgentKind,
  type AgentRunView,
  type RunStatus,
  type ToolCallRecord,
} from "./pipeline-agent-shared.ts";

export type Msg = Anthropic.Beta.BetaMessageParam;
type Block = Anthropic.Beta.BetaContentBlock;
export type Tool = Anthropic.Beta.BetaTool;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

export type AgentLimits = Pick<typeof PIPELINE_AGENT_LIMITS, "maxToolCalls" | "maxProposals" | "maxRunCostUsd" | "maxTokensPerTurn" | "turnTimeoutMs" | "runTimeoutMs" | "maxTurns">;

export type ModelRequest = { system: string; messages: Msg[]; tools: Tool[]; toolChoice: Anthropic.Beta.BetaToolChoice; maxTokens: number; timeoutMs: number };
export type ModelReply = { content: Block[]; stopReason: string | null; costUsd: number; model: string };

export type RunPatch = Partial<{
  status: RunStatus;
  stop_reason: string | null;
  tool_calls: ToolCallRecord[];
  summary: string | null;
  grounding: unknown;
  claude_calls: number;
  cost_usd: number;
  model: string;
  finished_at: string;
}>;

/** Where runs and proposals are saved. Proposals are saved as "proposed" and nothing else is written. */
export type RunStore = {
  createRun(r: { agent?: AgentKind; goal: string; asOfDate: string; model: string }): Promise<string>;
  updateRun(id: string, patch: RunPatch): Promise<void>;
  addProposal(p: { runId: string; type: ActionType; details: ActionDetails; reason: string }): Promise<AgentActionView>;
};

/** A tool was called with input it can't use: Claude gets the message and the run goes on. */
export class ToolInputError extends Error {}

/** What one agent brings to the loop. */
export type AgentSpec = {
  agent: AgentKind;
  tools: Tool[];
  system: string;
  goalMessage: string;
  limits: AgentLimits;
  /** Counted as a tool result for the grounding check (for example the as-of date). */
  baseResult: unknown;
  /** Runs one read-only tool. Throws ToolInputError for input it can't use. */
  readTool(name: string, input: Record<string, unknown>): { result: unknown; label: string; summary: string };
  /** Checks a proposal against the data. Returns the details the card shows, or why it can't be recorded. */
  checkProposal(raw: Record<string, unknown>): { type: ActionType; details: ActionDetails; reason: string } | { error: string };
};

export type LoopDeps = {
  callModel: (req: ModelRequest) => Promise<ModelReply>;
  store: RunStore;
  asOf: string;
  model: string;
  goal: string;
  onEvent?: (e: AgentEvent) => void;
  /** Milliseconds clock, for the time limit (tests pass a fake). */
  clock?: () => number;
};

/** A copy of the messages with a cache mark on the newest block, so each turn re-reads the run so far at the cached price. */
function withCacheMark(messages: Msg[]): Msg[] {
  const out = messages.map((m) => ({ ...m }));
  const last = out[out.length - 1];
  const blocks: Anthropic.Beta.BetaContentBlockParam[] = typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...((last.content ?? []) as Anthropic.Beta.BetaContentBlockParam[])];
  const end = blocks.length - 1;
  blocks[end] = { ...blocks[end], cache_control: { type: "ephemeral" } } as Anthropic.Beta.BetaContentBlockParam;
  last.content = blocks;
  return out;
}

const textOf = (content: Block[]) => content.map((b) => (b.type === "text" ? b.text : "")).join("").trim();

/** Why Claude gets one last turn with no tools. */
type FinalReason = "tool_limit" | "cost_limit" | "time_limit" | "turn_limit";
const FINAL_NOTE: Record<FinalReason, string> = {
  tool_limit: "You have used every investigation call.",
  cost_limit: "This run has reached its cost limit.",
  time_limit: "This run has reached its time limit.",
  turn_limit: "This run has reached its turn limit.",
};

export async function runAgentLoop(spec: AgentSpec, deps: LoopDeps): Promise<AgentRunView> {
  const { asOf, store } = deps;
  const LIMITS = spec.limits;
  const system = spec.system;
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const emit = (e: AgentEvent) => deps.onEvent?.(e);
  const readTools = new Set(spec.tools.map((t) => t.name).filter((n) => n !== "propose_action"));

  const runId = await store.createRun({ agent: spec.agent, goal: deps.goal, asOfDate: asOf, model: deps.model });
  emit({ type: "started", runId });

  const messages: Msg[] = [{ role: "user", content: spec.goalMessage }];
  const toolCalls: ToolCallRecord[] = [];
  const actions: AgentActionView[] = [];
  const results: unknown[] = [spec.baseResult];
  let reads = 0;
  let overLimitAsks = 0;
  let costUsd = 0;
  let claudeCalls = 0;
  let model = deps.model;
  let final: FinalReason | null = null;
  let summary: string | null = null;

  const finish = async (status: RunStatus, stopReason: string | null): Promise<AgentRunView> => {
    const fields: Record<string, string> = {};
    if (summary) fields[groundingKey(null)] = summary;
    actions.forEach((a, i) => (fields[groundingKey(i)] = a.reason));
    const grounding = checkGrounding(fields, results);
    const finishedAt = new Date().toISOString();
    await store.updateRun(runId, { status, stop_reason: stopReason, tool_calls: toolCalls, summary, grounding, claude_calls: claudeCalls, cost_usd: costUsd, model, finished_at: finishedAt });
    const run: AgentRunView = {
      id: runId, createdAt: new Date(started).toISOString(), asOfDate: asOf, goal: deps.goal, status, stopReason, model,
      toolCalls, summary, grounding, claudeCalls, costUsd, actions,
    };
    emit({ type: "done", run });
    return run;
  };

  try {
    for (let turn = 0; ; turn++) {
      // Decide whether this is the last turn (no tools), or whether to stop without one.
      const est = estimateTimedOutCall({ model, system: system + JSON.stringify(spec.tools), messages, maxTokens: LIMITS.maxTokensPerTurn }).costUsd;
      const elapsed = clock() - started;
      if (costUsd + est > LIMITS.maxRunCostUsd || elapsed > LIMITS.runTimeoutMs) {
        return await finish("stopped", costUsd + est > LIMITS.maxRunCostUsd ? "cost_limit" : "time_limit");
      }
      if (!final) {
        if (costUsd + 2 * est > LIMITS.maxRunCostUsd) final = "cost_limit";
        else if (elapsed > LIMITS.runTimeoutMs - LIMITS.turnTimeoutMs) final = "time_limit";
        else if (turn >= LIMITS.maxTurns - 1) final = "turn_limit";
        else if (overLimitAsks >= 2) final = "tool_limit";
        if (final) {
          const last = messages[messages.length - 1];
          const note = { type: "text" as const, text: `${FINAL_NOTE[final]} Stop investigating and write the summary now, from the tool results above.` };
          if (last.role === "user") last.content = typeof last.content === "string" ? [{ type: "text", text: last.content }, note] : [...((last.content ?? []) as Anthropic.Beta.BetaContentBlockParam[]), note];
          else messages.push({ role: "user", content: [note] });
        }
      }

      const reply = await deps.callModel({
        system,
        messages: withCacheMark(messages),
        tools: spec.tools,
        toolChoice: final ? { type: "none" } : { type: "auto" },
        maxTokens: LIMITS.maxTokensPerTurn,
        timeoutMs: LIMITS.turnTimeoutMs,
      });
      claudeCalls++;
      costUsd += reply.costUsd;
      model = reply.model;
      messages.push({ role: "assistant", content: reply.content as unknown as Anthropic.Beta.BetaContentBlockParam[] });

      const uses = reply.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (final || reply.stopReason !== "tool_use" || uses.length === 0) {
        summary = textOf(reply.content) || null;
        return await finish(summary ? "finished" : "stopped", final ?? "finished");
      }

      const toolResults: ToolResult[] = [];
      for (const use of uses) {
        const input = (use.input ?? {}) as Record<string, unknown>;
        const answer = (content: string, isError = false) => toolResults.push({ type: "tool_result", tool_use_id: use.id, content, ...(isError ? { is_error: true } : {}) });

        if (use.name === "propose_action") {
          const label = `propose_action(${String(input.type ?? "?")})`;
          if (actions.length >= LIMITS.maxProposals) {
            answer(`Not recorded: this run already has ${LIMITS.maxProposals} proposals, the most allowed. Write the summary.`, true);
            toolCalls.push({ name: use.name, input, label, summary: "Proposal limit reached", ok: false });
            continue;
          }
          const checked = spec.checkProposal(input);
          if ("error" in checked) {
            answer(`Not recorded: ${checked.error}`, true);
            toolCalls.push({ name: use.name, input, label, summary: checked.error, ok: false });
            continue;
          }
          const action = await store.addProposal({ runId, ...checked });
          actions.push(action);
          answer(JSON.stringify({ recorded: true, proposal_id: action.id, note: "Recorded for approval. Nothing has been executed.", proposals_left: LIMITS.maxProposals - actions.length }));
          toolCalls.push({ name: use.name, input, label, summary: "Proposed", ok: true });
          emit({ type: "proposal", action });
          continue;
        }

        if (!readTools.has(use.name)) {
          answer(`Unknown tool "${use.name}".`, true);
          toolCalls.push({ name: use.name, input, label: use.name, summary: "Unknown tool", ok: false });
          continue;
        }
        if (reads >= LIMITS.maxToolCalls) {
          overLimitAsks++;
          answer(`Not run: all ${LIMITS.maxToolCalls} investigation calls are used. Propose actions from what you have, or write the summary.`, true);
          toolCalls.push({ name: use.name, input, label: use.name, summary: "Not run: limit reached", ok: false });
          continue;
        }
        reads++;
        try {
          const r = spec.readTool(use.name, input);
          results.push(r.result);
          const left = LIMITS.maxToolCalls - reads;
          answer(JSON.stringify(r.result) + (left === 0 ? `\n\nThat was investigation call ${LIMITS.maxToolCalls} of ${LIMITS.maxToolCalls}: no more. You may still propose actions, then write the summary.` : ""));
          const call = { name: use.name, input, label: r.label, summary: r.summary, ok: true };
          toolCalls.push(call);
          emit({ type: "tool", call });
        } catch (e) {
          if (!(e instanceof ToolInputError)) throw e;
          answer(e.message, true);
          const call = { name: use.name, input, label: use.name, summary: e.message, ok: false };
          toolCalls.push(call);
          emit({ type: "tool", call });
        }
      }
      messages.push({ role: "user", content: toolResults });
      await store.updateRun(runId, { tool_calls: toolCalls, claude_calls: claudeCalls, cost_usd: costUsd, model });
    }
  } catch (e) {
    const err = e as { name?: string; kind?: string; message?: string };
    if (err?.name === "ClaudeLimitError") {
      // A guardrail stopped it (daily budget, a turn that timed out): keep what the run found so far.
      return await finish("stopped", err.kind === "daily_budget" ? "daily_budget" : (err.message ?? String(e)));
    }
    await finish("failed", err?.message ?? String(e)).catch(() => undefined);
    throw e;
  }
}
