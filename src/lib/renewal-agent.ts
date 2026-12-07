// The Renewal agent: a tool-use loop for Customer Success, on the Renewals page. Server-side only.
//
// Same loop, limits and safety as the Pipeline agent (agent-loop.ts): Claude Sonnet gets a goal and
// read-only tools (thin wrappers on lib/metrics.ts), and may record up to 3 proposals with
// propose_action. Proposing executes nothing: a person approves or rejects each one
// (lib/agent-actions.ts, local only).
//
// Proposals:
//   create_hubspot_task  a save-plan task for the CSM, on the account's open renewal deal (or the company
//                        when there is none), with a short drafted customer email in the task notes.
//   create_renewal_deal  only when get_renewal_deal shows the deal is missing: Renewals & expansion
//                        pipeline, amount = the contract's ARR, close date = its renewal date (both from
//                        the data, never from Claude).
import { runAgentLoop, ToolInputError, type ModelReply, type ModelRequest, type RunStore, type Tool } from "./agent-loop.ts";
import { shortDate } from "./format.ts";
import { dealName } from "./hubspot-sync.ts";
import {
  calcAgentAccountHealth,
  calcAgentCustomerVoice,
  calcAgentProductAdoption,
  calcAgentRelationship,
  calcAgentRenewalDeal,
  calcAgentRenewalRisks,
  OPEN_STAGES,
  type RenewalAgentInputs,
} from "./metrics.ts";
import { plusDays } from "./pipeline-agent.ts";
import type { ActionDetails, ActionType, AgentEvent, AgentRunView, RenewalDealDetails, TaskDetails } from "./pipeline-agent-shared.ts";
import { RENEWAL_AGENT_LIMITS as LIMITS } from "./renewal-agent-shared.ts";

// --- Tools -----------------------------------------------------------------

const ACCOUNT_ARG = { type: "object", properties: { account: { type: "string", description: "The account's id (from list_renewal_risks) or its name." } }, required: ["account"], additionalProperties: false } as const;

export const RENEWAL_TOOLS: Tool[] = [
  {
    name: "list_renewal_risks",
    description: "Every customer renewing inside its segment's renewal window whose renewal risk is High or Medium (the Renewals page's list): level, the reasons that set it, ARR, renewal date and days to go, health score and its change on last week, ARR at downsell risk, gross margin %, CSM. Plus totals. Start here.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_account_health",
    description: "One customer's health score (0-100): band, change on last week, points per category (behavioral, relationship, feedback, support, financial) out of possible, the raw inputs behind them (adoption, days since last CSM touch, exec meeting, NPS, CSAT, tickets, overdue invoices) and the weekly trend.",
    input_schema: ACCOUNT_ARG,
  },
  {
    name: "get_product_adoption",
    description: "One customer's active product lines: ARR, renewal date, usage and active-user change (last 30 days vs prior 30, %), allowance used %, status (In use, Adoption drop, Not adopted), plus ARR at downsell risk and its share of line ARR.",
    input_schema: ACCOUNT_ARG,
  },
  {
    name: "get_customer_voice",
    description: "What one customer has said in support tickets and CS notes over the last 90 days: topics with counts, sentiment counts, competitors named, and the most recent quotes with dates.",
    input_schema: ACCOUNT_ARG,
  },
  {
    name: "get_relationship",
    description: "One customer's relationship: executive sponsor (name, title, status: active, left or none; tracked for enterprise and mid-market only), CSM, account owner, last CSM touch (date, type, days ago), executive meetings in the last 90 days, last exec meeting, QBR this term.",
    input_schema: ACCOUNT_ARG,
  },
  {
    name: "get_renewal_deal",
    description: "One customer's open renewal deal(s) (deal id, stage, amount, close date, contract) or, when the contract renews inside the window with no open renewal deal, the missing contract (contract id, contract ARR, renewal date). status: open, missing or none needed yet. Call it before proposing create_renewal_deal.",
    input_schema: ACCOUNT_ARG,
  },
  {
    name: "propose_action",
    description:
      "Record one proposed save action for a person to approve or reject. Executes nothing. At most 3 per run; they don't count toward the 8 investigation calls. details by type: " +
      "create_hubspot_task {account_id, title, due_date: YYYY-MM-DD, email_draft: a short email from the CSM to the customer}; " +
      "create_renewal_deal {account_id} (only when get_renewal_deal says missing; amount and close date are filled in from the contract).",
    input_schema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["create_hubspot_task", "create_renewal_deal"] },
        details: {
          type: "object",
          properties: {
            account_id: { type: "string" },
            title: { type: "string" },
            due_date: { type: "string" },
            email_draft: { type: "string" },
          },
          required: ["account_id"],
          additionalProperties: false,
        },
        reason: { type: "string", description: "Why this account is at risk and how this action saves it, with the numbers from tool results." },
      },
      required: ["type", "details", "reason"],
      additionalProperties: false,
    },
  },
];

// --- System prompt -----------------------------------------------------------

/** asOf: the data's date (every analysis number). today: the real calendar date, for HubSpot task due dates only. */
export function renewalAgentSystem(asOf: string, today: string): string {
  return `You are the Renewal agent for Lumen AI's Customer Success team. Today is ${shortDate(asOf)}.
"At-risk renewals" are the customers list_renewal_risks returns: renewing inside their segment's
renewal window with risk level High or Medium.

How to work:
- Start with list_renewal_risks. Then investigate the accounts that matter most (High first, then the
  most ARR and the soonest renewal) with the per-account tools. Don't call a tool twice with the same
  input. You have at most ${LIMITS.maxToolCalls} investigation calls; proposals don't count toward them. Plan them.
- Answer only from tool results. Every number, name, date and id you write must appear in a tool
  result from this run. If the tools can't show something, say so; never guess or estimate.
- A cause is something the data shows (for example: usage of a product line fell 40%; the executive
  sponsor left; no CSM touch in 60 days; tickets complain about latency). Say which tool shows it.

Proposals (save actions):
- Use propose_action for actions a CS lead could approve today. Proposing doesn't execute anything:
  a person approves or rejects each one.
- create_hubspot_task: a save plan for the account's CSM. It goes on the account's open renewal deal,
  or on the company when there is none (Cockpit picks the record). Title is an instruction with no
  numbers ("Run a save plan for Acme: re-engage the new VP and fix Extract adoption"). email_draft is
  a short, friendly email (under 120 words) from the CSM to the customer's contact that opens the
  save conversation: no internal numbers (no health score, ARR, risk level, $ or %), no promises of
  discounts. Due dates use the real calendar, not the data's date: today is ${today}, so due_date is
  between ${today} and ${plusDays(today, LIMITS.taskDueWithinDays)}.
- create_renewal_deal: only when get_renewal_deal for that account says status "missing". Give the
  account_id only.
- At most ${LIMITS.maxProposals} proposals, the ones that save the most ARR at the highest risk. One of each type per
  account. Each reason names the risk, its cause and the numbers behind it.

Finish with a summary for the Customer Success lead, under 150 words: the 2 to 3 renewals most at
risk with their ARR and renewal dates, the cause of each, and which proposal addresses it. Plain
sentences, no headings, no ids.`;
}

export const renewalAgentGoalMessage = (goal: string) => `Your goal: ${goal}`;

// --- Running a tool ------------------------------------------------------------

export type RenewalRunContext = {
  inputs: RenewalAgentInputs;
  /** Real calendar date, for task due dates only. */
  today: string;
  /** Accounts get_renewal_deal was called for in this run. */
  dealChecked: Set<string>;
  /** Proposals recorded so far, as "type:account" (one of each type per account). */
  proposed: Set<string>;
};

/** "acc_012", "Acme" or "acme corp" -> the customer. Unknown -> undefined. */
export function resolveCustomer(inputs: RenewalAgentInputs, text: unknown) {
  const t = String(text ?? "").trim().toLowerCase();
  const customers = inputs.accounts.filter((a) => a.status === "customer");
  return customers.find((a) => a.id.toLowerCase() === t || a.name.toLowerCase() === t) ?? (t ? customers.find((a) => a.name.toLowerCase().startsWith(t)) : undefined);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function runRenewalReadTool(name: string, input: Record<string, unknown>, ctx: RenewalRunContext): { result: unknown; label: string; summary: string } {
  const { inputs } = ctx;
  if (name === "list_renewal_risks") {
    const r = calcAgentRenewalRisks(inputs);
    return { result: r, label: name, summary: `${r.at_risk.high.accounts} High, ${r.at_risk.medium.accounts} Medium` };
  }
  const a = resolveCustomer(inputs, input.account);
  if (!a) throw new ToolInputError(`Unknown customer "${String(input.account ?? "")}". Use an account_id from list_renewal_risks.`);
  const label = `${name}(${a.name})`;
  switch (name) {
    case "get_account_health": {
      const r = calcAgentAccountHealth(inputs, a.id);
      if (!r) throw new ToolInputError(`${a.name} has no health score yet.`);
      return { result: r, label, summary: `score ${r.score}${r.change_vs_last_week !== null ? `, ${r.change_vs_last_week >= 0 ? "+" : ""}${r.change_vs_last_week} on last week` : ""}` };
    }
    case "get_product_adoption": {
      const r = calcAgentProductAdoption(inputs, a.id);
      const drops = r.lines.filter((l) => l.status !== "In use").length;
      return { result: r, label, summary: `${plural(r.lines.length, "line")}, ${plural(drops, "adoption problem")}` };
    }
    case "get_customer_voice": {
      const r = calcAgentCustomerVoice(inputs, a.id);
      return { result: r, label, summary: `${plural(r.texts_in_window, "text")}, ${r.sentiment.negative} negative` };
    }
    case "get_relationship": {
      const r = calcAgentRelationship(inputs, a.id)!;
      return { result: r, label, summary: `sponsor ${r.executive_sponsor.status ?? "not tracked"}, last touch ${r.last_csm_touch ? `${r.last_csm_touch.days_ago} days ago` : "never"}` };
    }
    case "get_renewal_deal": {
      const r = calcAgentRenewalDeal(inputs, a.id);
      ctx.dealChecked.add(a.id);
      return { result: r, label, summary: r.status === "missing" ? "renewal deal missing" : r.status === "open" ? plural(r.open_renewal_deals.length, "open deal") : "none needed yet" };
    }
    default:
      throw new ToolInputError(`Unknown tool "${name}".`);
  }
}

// --- Checking proposals ------------------------------------------------------------

/** Checks a proposal against the data. Returns the details the card shows, or why it can't be recorded. */
export function checkRenewalProposal(raw: Record<string, unknown>, ctx: RenewalRunContext): { type: ActionType; details: ActionDetails; reason: string } | { error: string } {
  const { inputs, today } = ctx;
  const type = raw.type as ActionType;
  const d = (raw.details ?? {}) as Record<string, unknown>;
  const reason = String(raw.reason ?? "").trim();
  if (!reason) return { error: "Give a reason: the risk, its cause and the numbers behind it." };
  if (type !== "create_hubspot_task" && type !== "create_renewal_deal") return { error: 'type must be "create_hubspot_task" or "create_renewal_deal".' };
  const a = resolveCustomer(inputs, d.account_id);
  if (!a) return { error: `There is no customer "${String(d.account_id ?? "")}". Use an account_id from list_renewal_risks.` };
  if (!inputs.risk.rows.some((r) => r.accountId === a.id)) return { error: `${a.name} isn't an at-risk renewal (High or Medium inside its window).` };
  const key = `${type}:${a.id}`;
  if (ctx.proposed.has(key)) return { error: `This run already proposes a ${type === "create_renewal_deal" ? "renewal deal" : "task"} for ${a.name}.` };
  const csm = a.csm_id ? (inputs.team.find((t) => t.id === a.csm_id)?.name ?? null) : null;
  const dealInfo = calcAgentRenewalDeal(inputs, a.id);

  if (type === "create_renewal_deal") {
    if (!ctx.dealChecked.has(a.id)) return { error: `Call get_renewal_deal for ${a.name} first.` };
    const missing = dealInfo.missing_renewal_deals[0];
    if (!missing) return { error: `${a.name} doesn't need a renewal deal: get_renewal_deal says "${dealInfo.status}".` };
    const details: RenewalDealDetails = {
      account_id: a.id,
      account: a.name,
      contract_id: missing.contract_id,
      deal_name: dealName({ accountName: a.name, type: "renewal" }),
      amount: missing.contract_arr,
      close_date: missing.renewal_date,
      pipeline: "Renewals & expansion",
      stage: "Discovery",
      csm,
    };
    ctx.proposed.add(key);
    return { type, reason, details };
  }

  const title = String(d.title ?? "").trim();
  const due = String(d.due_date ?? "");
  const email = String(d.email_draft ?? "").trim();
  if (!title || title.length > 120) return { error: "Give a title of 120 characters or fewer." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return { error: "due_date must be YYYY-MM-DD." };
  const latest = plusDays(today, LIMITS.taskDueWithinDays);
  if (due < today || due > latest) return { error: `due_date must be between ${today} and ${latest} (today's real date plus ${LIMITS.taskDueWithinDays} days).` };
  if (!email) return { error: "Give an email_draft: a short email from the CSM to the customer." };
  if (email.length > LIMITS.maxEmailChars) return { error: `Keep email_draft under ${LIMITS.maxEmailChars} characters.` };
  if (/[$%]|health score|\bARR\b|risk level/i.test(email)) return { error: "email_draft goes to the customer: leave out internal numbers ($, %, ARR, health score, risk level)." };
  // On the open renewal deal (soonest close) when there is one, else on the company.
  const open = inputs.renewalDeals
    .filter((x) => x.account_id === a.id && (OPEN_STAGES as readonly string[]).includes(x.stage))
    .sort((x, y) => x.close_date.localeCompare(y.close_date))[0];
  const base = { account_id: a.id, title, due_date: due, agent: "renewal" as const, csm, email_draft: email };
  const details: TaskDetails = open
    ? { object: "deal", record_id: open.id, record: `${a.name}: Renewal deal (${open.stage}), $${Math.round(open.amount_usd).toLocaleString("en-US")}`, ...base }
    : { object: "company", record_id: a.id, record: a.name, ...base };
  ctx.proposed.add(key);
  return { type, reason, details };
}

// --- The run -------------------------------------------------------------------

export type RenewalAgentDeps = {
  callModel: (req: ModelRequest) => Promise<ModelReply>;
  store: RunStore;
  inputs: RenewalAgentInputs;
  asOf: string;
  model: string;
  goal: string;
  onEvent?: (e: AgentEvent) => void;
  clock?: () => number;
  /** The real calendar date (YYYY-MM-DD) for HubSpot task due dates. Defaults to the real clock's date. */
  today?: string;
};

export async function runRenewalAgent(deps: RenewalAgentDeps): Promise<AgentRunView> {
  const { inputs, asOf } = deps;
  const clock = deps.clock ?? Date.now;
  const today = deps.today ?? new Date(clock()).toISOString().slice(0, 10);
  const ctx: RenewalRunContext = { inputs, today, dealChecked: new Set(), proposed: new Set() };
  return runAgentLoop(
    {
      agent: "renewal",
      tools: RENEWAL_TOOLS,
      system: renewalAgentSystem(asOf, today),
      goalMessage: renewalAgentGoalMessage(deps.goal),
      limits: LIMITS,
      baseResult: { as_of: shortDate(asOf) },
      readTool: (name, input) => runRenewalReadTool(name, input, ctx),
      checkProposal: (raw) => checkRenewalProposal(raw, ctx),
    },
    { ...deps, clock },
  );
}
