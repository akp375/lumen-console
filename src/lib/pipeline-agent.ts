// The Pipeline agent: a tool-use loop for the ADR team (the loop itself is agent-loop.ts). Server-side only.
//
// Claude Sonnet gets a goal and read-only tools (thin wrappers on lib/metrics.ts), decides which to
// call and in what order, and may record up to 3 proposed actions with propose_action. Proposing
// executes nothing: a person approves or rejects each one on ADR Insights (lib/agent-actions.ts).
//
// Limits per run (PIPELINE_AGENT_LIMITS): 8 investigation calls (proposals don't count), 3 proposals,
// a cost limit, a time limit and a turn limit, plus the daily budget in callClaude(). When a limit is
// reached Claude gets one last turn with no tools to write its summary.
//
// Claude and the database are passed in (AgentDeps), so the loop can be tested with both faked.
import { runAgentLoop, ToolInputError, type ModelReply, type ModelRequest, type RunPatch, type RunStore, type Tool } from "./agent-loop.ts";
import { shortDate } from "./format.ts";
import {
  agentWeek,
  calcAgentAdrCapacity,
  calcAgentHygieneSummary,
  calcAgentOverdueMqls,
  calcAgentSequenceStats,
  calcAgentSpeedToLead,
  calcAgentStaleQualifying,
  calcAgentUnassignedLeads,
  type AdrDealRow,
  type AdrInputs,
} from "./metrics.ts";
import {
  PIPELINE_AGENT_LIMITS as LIMITS,
  type ActionDetails,
  type ActionType,
  type AgentEvent,
  type AgentRunView,
  type ReassignDetails,
  type TaskDetails,
} from "./pipeline-agent-shared.ts";

export type { ModelReply, ModelRequest, RunPatch, RunStore };

// --- Tools -----------------------------------------------------------------

const ADR_ARG = { type: "string", description: "The ADR's name (first name is enough) or team id." } as const;

export const AGENT_TOOLS: Tool[] = [
  {
    name: "get_hygiene_summary",
    description: "Every ADR hygiene check (unassigned leads, MQLs past the 24-hour SLA, stale Qualifying deals, qualified leads not handed to an AE, pairing mismatches, leads in sequences with no owner, account tag problems) with its count, split per ADR into records the ADR owns and unassigned records in their territory. Also the 30-day SLA breach rate.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_speed_to_lead",
    description: "Speed to lead per ADR and for the team (assigned ADRs only), plus unassigned MQLs as their own row: MQLs, first touched on time (within 24 hours), late, never touched, on-time %, median time to first touch (hours up to 48, then days). For this week's MQLs and for the last 6 months.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_overdue_mqls",
    description: "Open MQLs past the 24-hour SLA that were never touched, for one ADR, or for unassigned leads (adr: \"Unassigned\"). Longest waiting first, at most 25 shown plus the total. Gives lead ids for reassign_leads.",
    input_schema: { type: "object", properties: { adr: { type: "string", description: "The ADR's name or team id, or \"Unassigned\"." } }, required: ["adr"], additionalProperties: false },
  },
  {
    name: "get_sequence_stats",
    description: "Every outreach sequence: id, owner, status (active or paused), who uses it, enrollments, emails sent, per-email open, click, reply and bounce %, calls booked per enrollment, best or worst rank, and bounce_alert (bounce rate above the alert line).",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_adr_capacity",
    description: "Each ADR's open workload: open leads by stage, open MQLs, overdue MQLs, new MQLs this week, open and stale Qualifying deals, and unassigned leads in their territory. Use it to pick who can take more leads.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_stale_qualifying",
    description: "One ADR's Qualifying deals (meeting held, not yet qualified as an opportunity) with no update for 14 days or more: deal id, account id, amount, days without update, AE. These deals are in HubSpot (Qualifying stage), so a task can go on the deal.",
    input_schema: { type: "object", properties: { adr: ADR_ARG }, required: ["adr"], additionalProperties: false },
  },
  {
    name: "list_unassigned_leads",
    description: "Open leads with no ADR in one ADR's territory (name the territory by its ADR): lead id, contact, account, stage, days since created, sequences. At most 25 shown plus the total. Gives lead ids for reassign_leads.",
    input_schema: { type: "object", properties: { territory: { type: "string", description: "The ADR whose territory it is (name or team id)." } }, required: ["territory"], additionalProperties: false },
  },
  {
    name: "propose_action",
    description:
      "Record one proposed fix for a person to approve or reject. Executes nothing. At most 3 per run; they don't count toward the 8 investigation calls. details by type: " +
      "reassign_leads {from_adr: ADR name or \"Unassigned\", to_adr: ADR name, lead_ids: [ids from list_overdue_mqls or list_unassigned_leads]}; " +
      "pause_sequence {sequence_id}; " +
      "create_hubspot_task {object: \"company\" or \"deal\", record_id: account id or deal id, title, due_date: YYYY-MM-DD}.",
    input_schema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["reassign_leads", "pause_sequence", "create_hubspot_task"] },
        details: {
          type: "object",
          properties: {
            from_adr: { type: "string" },
            to_adr: { type: "string" },
            lead_ids: { type: "array", items: { type: "string" } },
            sequence_id: { type: "string" },
            object: { type: "string", enum: ["company", "deal"] },
            record_id: { type: "string" },
            title: { type: "string" },
            due_date: { type: "string" },
          },
          additionalProperties: false,
        },
        reason: { type: "string", description: "The leak this fixes and the numbers behind it, from tool results." },
      },
      required: ["type", "details", "reason"],
      additionalProperties: false,
    },
  },
];

// --- System prompt -----------------------------------------------------------

/** Real-calendar date (YYYY-MM-DD) plus days. */
export const plusDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * asOf: the data's as-of date (every analysis number). today: the real calendar date, used only for
 * HubSpot task due dates, because tasks are work state on HubSpot's real calendar.
 */
export function pipelineAgentSystem(asOf: string, today: string, team: { name: string; role: string }[]): string {
  const week = agentWeek(asOf);
  const adrs = team.filter((t) => t.role === "ADR").map((t) => t.name).join(", ");
  const manager = team.find((t) => t.role === "ADR manager")?.name ?? "the ADR manager";
  return `You are the Pipeline agent for Lumen AI's ADR team (account development reps: ${adrs}; ADR manager:
${manager}). Today is ${shortDate(asOf)}. "This week" means ${shortDate(week.from)} to ${shortDate(week.to)}.

How to work:
- Use the tools to investigate. Start broad (hygiene, speed to lead, capacity, sequences), then
  drill into the ADRs or territories where the problems are. Don't call a tool twice with the
  same input. You have at most ${LIMITS.maxToolCalls} investigation calls; proposals don't count toward them. Plan them.
- Answer only from tool results. Every number, name, date and id you write must appear in a tool
  result from this run. If the tools can't show something, say so; never guess or estimate.
- A cause is something the data shows (for example: one ADR holds most overdue MQLs while another
  has spare capacity; a sequence bounces above the alert line). Say which tool result shows it.

Proposals:
- Use propose_action for fixes a manager could approve today. Proposing doesn't execute anything:
  a person approves or rejects each one.
- reassign_leads: only to an ADR with fewer open MQLs and overdue MQLs, by get_adr_capacity. List
  every lead id, taken from a list tool's results.
- pause_sequence: only for a sequence with bounce_alert true. Never propose moving contacts from a
  high-bounce sequence into another sequence. The fix is to pause it, remove the bounced addresses
  and verify the rest before re-enrolling anyone.
- create_hubspot_task: for follow-ups a person must do (qualify or close out a stale Qualifying
  deal, fix a tag). A task about a deal goes on the deal (object "deal", its deal_id; it is also
  linked to the company). A task about an account goes on the company (its account id). Title is
  an instruction with no numbers ("Qualify or close the Qualifying deal at Acme"). Due dates use the real calendar, not the data's date:
  today is ${today}, so due_date is between ${today} and ${plusDays(today, LIMITS.taskDueWithinDays)}.
- At most ${LIMITS.maxProposals} proposals, the ones that fix the biggest leaks. Each reason names the leak and the
  numbers behind it.

Terms: Qualifying = meeting held, not yet qualified as an opportunity. Leads with no ADR are
counted by the territory they're in: write "in [name]'s territory", never as that ADR's leads.

Finish with a summary for ${manager}, under 150 words: the 2 to 3 biggest leaks this week with their
numbers, the cause of each, and which proposal addresses it. Plain sentences, no headings, no ids.`;
}

export const pipelineAgentGoalMessage = (goal: string) => `Your goal: ${goal}`;

// --- Dependencies ------------------------------------------------------------

export type AgentDeps = {
  callModel: (req: ModelRequest) => Promise<ModelReply>;
  store: RunStore;
  inputs: AdrInputs;
  asOf: string;
  model: string;
  goal: string;
  onEvent?: (e: AgentEvent) => void;
  /** Milliseconds clock, for the time limit (tests pass a fake). */
  clock?: () => number;
  /** The real calendar date (YYYY-MM-DD) for HubSpot task due dates. Defaults to the real clock's date. */
  today?: string;
};

// --- Running a tool ------------------------------------------------------------

type RunContext = {
  inputs: AdrInputs;
  asOf: string;
  /** Real calendar date, for task due dates only. */
  today: string;
  /** Lead ids, sequence ids and record ids that came back from tools in this run. */
  seenLeads: Set<string>;
  seenSequences: Set<string>;
};

type Adr = { id: string; name: string };

/** "Kenji", "kenji watanabe" or "tm_12" -> Kenji Watanabe. "Unassigned" -> null. Unknown -> undefined. */
export function resolveAdr(inputs: AdrInputs, text: unknown, allowUnassigned = false): Adr | null | undefined {
  const t = String(text ?? "").trim().toLowerCase();
  if (allowUnassigned && (t === "unassigned" || t === "none" || t === "")) return null;
  const adrs = inputs.team.filter((m) => m.role === "ADR");
  const hit = adrs.find((a) => a.id.toLowerCase() === t || a.name.toLowerCase() === t) ?? adrs.find((a) => a.name.toLowerCase().split(" ")[0] === t);
  return hit ? { id: hit.id, name: hit.name } : undefined;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;


/** Runs one read-only tool. Returns the JSON result, a chip label and a short summary. */
export function runReadTool(name: string, input: Record<string, unknown>, ctx: RunContext): { result: unknown; label: string; summary: string } {
  const { inputs, asOf } = ctx;
  const adrArg = (key: string, allowUnassigned: boolean) => {
    const a = resolveAdr(inputs, input[key], allowUnassigned);
    if (a === undefined) {
      const names = inputs.team.filter((m) => m.role === "ADR").map((m) => m.name).join(", ");
      throw new ToolInputError(`Unknown ADR "${String(input[key] ?? "")}". ADRs: ${names}${allowUnassigned ? ', or "Unassigned"' : ""}.`);
    }
    return a;
  };
  switch (name) {
    case "get_hygiene_summary": {
      const r = calcAgentHygieneSummary(inputs, asOf);
      return { result: r, label: name, summary: `${plural(r.total_issues, "issue")}` };
    }
    case "get_speed_to_lead": {
      const r = calcAgentSpeedToLead(inputs, asOf);
      return { result: r, label: name, summary: `${plural(r.this_week.team_assigned_adrs_only.mqls, "MQL")} this week` };
    }
    case "list_overdue_mqls": {
      const a = adrArg("adr", true);
      const r = calcAgentOverdueMqls(inputs, asOf, a?.id ?? null);
      r.leads.forEach((l) => ctx.seenLeads.add(l.lead_id));
      return { result: { adr: a?.name ?? "Unassigned", ...r }, label: `${name}(${a?.name ?? "Unassigned"})`, summary: plural(r.total, "lead") };
    }
    case "get_sequence_stats": {
      const r = calcAgentSequenceStats(inputs, asOf);
      r.sequences.forEach((s) => ctx.seenSequences.add(s.sequence_id));
      return { result: r, label: name, summary: `${plural(r.sequences.filter((s) => s.bounce_alert).length, "bounce alert")}` };
    }
    case "get_adr_capacity": {
      const r = calcAgentAdrCapacity(inputs, asOf);
      return { result: r, label: name, summary: plural(r.adrs.length, "ADR") };
    }
    case "list_stale_qualifying": {
      const a = adrArg("adr", false)!;
      const r = calcAgentStaleQualifying(inputs, asOf, a.id);
      return { result: { adr: a.name, ...r }, label: `${name}(${a.name})`, summary: plural(r.total, "deal") };
    }
    case "list_unassigned_leads": {
      const a = adrArg("territory", false)!;
      const r = calcAgentUnassignedLeads(inputs, asOf, a.id);
      r.leads.forEach((l) => ctx.seenLeads.add(l.lead_id));
      return { result: { territory: `${a.name}'s territory`, ...r }, label: `${name}(${a.name})`, summary: plural(r.total, "lead") };
    }
    default:
      throw new ToolInputError(`Unknown tool "${name}".`);
  }
}

const ENDED: readonly string[] = ["converted", "disqualified", "nurture"];
const CLOSED_STAGES: readonly string[] = ["Closed Won", "Closed Lost"];

/**
 * The deal a company task is really about, whatever object the proposal named. A title that mentions
 * a deal is about one of the account's open deals (Qualifying included, all of them are in HubSpot):
 * a Qualifying deal when the title says "Qualifying" and there is exactly one, else the only open deal.
 * Returns null when the task isn't about a deal, or an error when it can't tell which deal.
 */
export function dealForCompanyTask(inputs: AdrInputs, accountId: string, title: string): AdrDealRow | null | { error: string } {
  if (!/\bdeals?\b/i.test(title)) return null;
  const open = inputs.deals.filter((d) => d.account_id === accountId && !CLOSED_STAGES.includes(d.stage));
  const qualifying = open.filter((d) => d.stage === "Stage 0.1");
  if (/qualifying/i.test(title) && qualifying.length === 1) return qualifying[0];
  if (open.length === 1) return open[0];
  if (open.length === 0) return null;
  return { error: `This task is about a deal and ${accountId} has ${open.length} open deals (${open.map((d) => d.id).join(", ")}). Use object "deal" and the deal's id.` };
}

/** Checks a proposal against the data. Returns the details the card shows, or why it can't be recorded. */
export function checkProposal(raw: Record<string, unknown>, ctx: RunContext): { type: ActionType; details: ActionDetails; reason: string } | { error: string } {
  const { inputs, today } = ctx;
  const type = raw.type as ActionType;
  const d = (raw.details ?? {}) as Record<string, unknown>;
  const reason = String(raw.reason ?? "").trim();
  if (!reason) return { error: "Give a reason: the leak this fixes and the numbers behind it." };
  const accountName = (id: string) => inputs.accounts.find((a) => a.id === id)?.name ?? id;

  if (type === "reassign_leads") {
    const from = resolveAdr(inputs, d.from_adr, true);
    const to = resolveAdr(inputs, d.to_adr);
    if (from === undefined) return { error: `Unknown from_adr "${String(d.from_adr ?? "")}". Use an ADR's name or "Unassigned".` };
    if (!to) return { error: `Unknown to_adr "${String(d.to_adr ?? "")}". Use an ADR's name.` };
    if (from && from.id === to.id) return { error: "from_adr and to_adr are the same ADR." };
    const ids = Array.isArray(d.lead_ids) ? [...new Set(d.lead_ids.map(String))] : [];
    if (ids.length === 0) return { error: "List the lead_ids to reassign." };
    if (ids.length > LIMITS.maxLeadsPerReassign) return { error: `At most ${LIMITS.maxLeadsPerReassign} leads per proposal.` };
    const byId = new Map(inputs.leads.map((l) => [l.id, l]));
    const leads: ReassignDetails["leads"] = [];
    for (const id of ids) {
      const l = byId.get(id);
      if (!l) return { error: `There is no lead "${id}".` };
      if (!ctx.seenLeads.has(id)) return { error: `Lead ${id} didn't come from a list tool in this run. Use ids from list_overdue_mqls or list_unassigned_leads.` };
      if (l.assigned_adr_id !== (from?.id ?? null)) return { error: `Lead ${id} isn't ${from ? `owned by ${from.name}` : "unassigned"}.` };
      if (ENDED.includes(l.lead_stage)) return { error: `Lead ${id} has already ended (${l.lead_stage}).` };
      leads.push({ id, contact: l.contact_name, account: accountName(l.account_id) });
    }
    return { type, reason, details: { from_adr_id: from?.id ?? null, from_adr: from?.name ?? "Unassigned", to_adr_id: to.id, to_adr: to.name, leads } };
  }

  if (type === "pause_sequence") {
    const id = String(d.sequence_id ?? "");
    const s = inputs.sequences.find((q) => q.id === id);
    if (!s) return { error: `There is no sequence "${id}". Use a sequence_id from get_sequence_stats.` };
    if (!ctx.seenSequences.has(id)) return { error: "Call get_sequence_stats first, so the reason rests on its numbers." };
    if (s.status === "paused") return { error: `${s.name} is already paused.` };
    return { type, reason, details: { sequence_id: id, sequence: s.name } };
  }

  if (type === "create_hubspot_task") {
    const object = d.object === "deal" ? "deal" : d.object === "company" ? "company" : null;
    if (!object) return { error: 'object must be "company" or "deal".' };
    const recordId = String(d.record_id ?? "");
    const title = String(d.title ?? "").trim();
    const due = String(d.due_date ?? "");
    if (!title || title.length > 120) return { error: "Give a title of 120 characters or fewer." };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return { error: "due_date must be YYYY-MM-DD." };
    // Real calendar: the task lands on HubSpot's calendar, not the demo data's.
    const latest = plusDays(today, LIMITS.taskDueWithinDays);
    if (due < today || due > latest) return { error: `due_date must be between ${today} and ${latest} (today's real date plus ${LIMITS.taskDueWithinDays} days).` };
    // Every deal is in HubSpot, Qualifying deals included (their own stage in New business). A deal task
    // goes on the deal and is also linked to the deal's company (agent-db.ts createHubSpotTask).
    const onDeal = (deal: AdrDealRow): TaskDetails => {
      const stage = deal.stage === "Stage 0.1" ? "Qualifying" : deal.stage;
      return { object: "deal", record_id: deal.id, record: `${accountName(deal.account_id)}: ${stage} deal, $${Math.round(deal.amount_usd).toLocaleString("en-US")}`, account_id: deal.account_id, title, due_date: due };
    };
    let details: TaskDetails;
    if (object === "company") {
      const a = inputs.accounts.find((x) => x.id === recordId);
      if (!a) return { error: `There is no account "${recordId}". Use an account_id from a tool result.` };
      // A task about a deal goes on that deal, even when the proposal named the company.
      const deal = dealForCompanyTask(inputs, a.id, title);
      if (deal && "error" in deal) return deal;
      details = deal ? onDeal(deal) : { object, record_id: a.id, record: a.name, account_id: a.id, title, due_date: due };
    } else {
      const deal = inputs.deals.find((x) => x.id === recordId);
      if (!deal) return { error: `There is no deal "${recordId}".` };
      details = onDeal(deal);
    }
    return { type, reason, details };
  }

  return { error: 'type must be "reassign_leads", "pause_sequence" or "create_hubspot_task".' };
}

// --- The loop (shared with the Renewal agent: agent-loop.ts) ---------------------

export async function runPipelineAgent(deps: AgentDeps): Promise<AgentRunView> {
  const { inputs, asOf } = deps;
  const clock = deps.clock ?? Date.now;
  const today = deps.today ?? new Date(clock()).toISOString().slice(0, 10);
  const ctx: RunContext = { inputs, asOf, today, seenLeads: new Set(), seenSequences: new Set() };
  return runAgentLoop(
    {
      agent: "pipeline",
      tools: AGENT_TOOLS,
      system: pipelineAgentSystem(asOf, today, inputs.team),
      goalMessage: pipelineAgentGoalMessage(deps.goal),
      limits: LIMITS,
      baseResult: { as_of: shortDate(asOf), this_week: { from: shortDate(agentWeek(asOf).from), to: shortDate(agentWeek(asOf).to) } },
      readTool: (name, input) => runReadTool(name, input, ctx),
      checkProposal: (raw) => checkProposal(raw, ctx),
    },
    { ...deps, clock },
  );
}
