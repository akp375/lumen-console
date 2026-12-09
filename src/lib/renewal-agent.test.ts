// Tests for the Renewal agent (renewal-agent.ts on the shared loop in agent-loop.ts) and its approve /
// reject rules (agent-actions.ts): the 4 most important Pipeline agent tests, for the Renewal agent.
// Claude, the database and HubSpot are all faked: nothing leaves this process. Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { runRenewalAgent } from "./renewal-agent.ts";
import type { ModelReply, ModelRequest, RunPatch, RunStore } from "./agent-loop.ts";
import { approveAction, rejectAction, revertApprovedActions, type ActionDb } from "./agent-actions.ts";
import type { AgentActionView } from "./pipeline-agent-shared.ts";
import { RENEWAL_AGENT_LIMITS } from "./renewal-agent-shared.ts";
import type { AccountRow, ContractLineMetrics, HealthTrendRow, RenewalAgentInputs, RenewalRiskRow } from "./metrics.ts";

const AS_OF = "2026-11-13"; // the data's date
const TODAY = "2026-11-23"; // the real calendar date: task due dates only

// --- A tiny dataset ---------------------------------------------------------
// Acme (A1, enterprise, CSM Cara): High risk, health 45 (down 12), $120,000 ARR, renews 20 Dec 2026.
// Its Extract line ($48,000) fell 42%. Contract C1 has no open renewal deal: missing.

const ACME: AccountRow = {
  id: "A1", name: "Acme", status: "customer", segment: "enterprise", mrr_usd: 10000, included_tokens_monthly: 0, start_date: "2024-12-20",
  renewal_date: "2026-12-20", churn_date: null, owner: "Ann", sponsor_status: "left", csm_id: "c1", executive_sponsor_name: "Vic Hale", executive_sponsor_title: "VP Ops",
};

const line = (id: string, product: string, arr: number, usageChange: number, adoptionDrop: boolean): ContractLineMetrics => ({
  lineId: id, accountId: "A1", contractId: "C1", product, arr, purchaseDate: "2024-12-20", renewalDate: "2026-12-20", status: "active",
  tokensLast30d: 0, tokensPrior30d: 0, usageChange, capacityUsed: 0.5, avgUsersLast30d: 10, avgUsersPrior30d: 12, usersChange: -0.17, adoptionDrop, notAdopted: false,
});

const riskRow = {
  accountId: "A1", name: "Acme", segment: "enterprise", owner: "Ann", arr: 120000, renewalDate: "2026-12-20", daysToRenewal: 37, windowDays: 180, inWindow: true,
  healthScore: 45, healthChange: -12, npsChange: null, sponsorStatus: "left", grossMargin: 0.62, downsellArr: 48000, downsellShare: 0.4, windowOpensOn: "2026-06-23",
  conditions: { underwater: false, healthDown10: true, downsell25: true, anyDownsell: true, npsDown3: false, sponsorGap: "left", sponsorTracked: true },
  reasons: ["Health below 50", "Exec sponsor left"], level: "High",
} as RenewalRiskRow;

const makeInputs = (): RenewalAgentInputs => ({
  asOf: AS_OF,
  accounts: [ACME],
  team: [{ id: "c1", name: "Cara Diaz", role: "CSM" }, { id: "m1", name: "Mia Cole", role: "CS lead" }],
  risk: { rows: [riskRow], all: [riskRow], atRiskArr: 120000, renewingCount: 1, renewingArr: 120000, byLevel: { High: { count: 1, arr: 120000 }, Medium: { count: 0, arr: 0 } } },
  health: [
    {
      accountId: "A1", name: "Acme", segment: "enterprise", asOf: AS_OF, score: 45, band: "red",
      points: { behavioral: 12, relationship: 6, feedback: 11, support: 10, financial: 6 },
      possible: { behavioral: 35, relationship: 20, feedback: 20, support: 15, financial: 10 },
      inputs: { adoption: 0.34, lastTouchDays: 41, execMeetingIn90d: false, qbrThisTerm: false, latestNps: 6, npsChange: null, csatAvg: 4.1, openLowOrMedium: 2, openHighOrUrgent: 1, avgResolutionDays: 3.5, overdueInvoices: 0, invoiceChange12m: null },
      lines: [], metricPoints: {} as HealthTrendRow["metricPoints"], history: [{ date: "2026-11-06", score: 57 }, { date: AS_OF, score: 45 }], change: -12, declining: true,
    },
  ],
  lines: [line("ln1", "Core", 72000, 0.05, false), line("ln2", "Extract", 48000, -0.42, true)],
  renewalDeals: [],
  activities: [{ account_id: "A1", activity_date: "2026-10-03", type: "call", attendee_level: "manager" }],
  signals: [],
  sponsorLeftDate: new Map([["A1", "2026-09-30"]]),
});

// --- Fakes ----------------------------------------------------------------------

let uid = 0;
const toolUse = (name: string, input: Record<string, unknown> = {}) => ({ type: "tool_use", id: `tu_${++uid}`, name, input });
const text = (t: string) => ({ type: "text", text: t, citations: null });
const reply = (blocks: object[], costUsd = 0.001): ModelReply => ({
  content: blocks as unknown as ModelReply["content"],
  stopReason: blocks.some((b) => (b as { type: string }).type === "tool_use") ? "tool_use" : "end_turn",
  costUsd,
  model: "claude-sonnet-5-5",
});

function fakeClaude(script: (turn: number, req: ModelRequest) => ModelReply) {
  const requests: ModelRequest[] = [];
  return {
    requests,
    callModel: async (req: ModelRequest) => {
      requests.push(structuredClone(req));
      return script(requests.length - 1, req);
    },
  };
}

function fakeStore() {
  const runs = new Map<string, RunPatch & { agent?: string }>();
  const proposals: AgentActionView[] = [];
  const store: RunStore = {
    createRun: async (r) => {
      runs.set("run1", { status: "running", agent: r.agent });
      return "run1";
    },
    updateRun: async (id, patch) => void runs.set(id, { ...runs.get(id), ...patch }),
    addProposal: async (p) => {
      const a: AgentActionView = { id: `act${proposals.length + 1}`, runId: p.runId, type: p.type, details: p.details, reason: p.reason, status: "proposed", decidedBy: null, decidedByName: null, decidedAt: null, outcome: null, result: null };
      proposals.push(a);
      return a;
    },
  };
  return { store, runs, proposals };
}

const run = (claude: ReturnType<typeof fakeClaude>, store: RunStore, inputs = makeInputs()) =>
  runRenewalAgent({ callModel: claude.callModel, store, inputs, asOf: AS_OF, today: TODAY, model: "claude-sonnet-5-5", goal: "Save renewals." });

/** An in-memory ActionDb that records every write (HubSpot included). */
function fakeActionDb(actions: AgentActionView[], opts: { deleteFails?: boolean; goneTasks?: string[] } = {}) {
  const writes: string[] = [];
  const byId = new Map(actions.map((a) => [a.id, { ...a }]));
  const db: ActionDb = {
    getAction: async (id) => (byId.has(id) ? { ...byId.get(id)! } : null),
    decide: async (id, d) => {
      const a = byId.get(id)!;
      if (a.status !== "proposed") return false;
      Object.assign(a, { status: d.status, decidedBy: d.decidedBy, decidedAt: d.decidedAt });
      return true;
    },
    setOutcome: async (id, o) => void Object.assign(byId.get(id)!, { outcome: o.outcome, result: o.result }),
    teamMember: async (id) => (id === "m1" ? { id, name: "Mia Cole" } : null),
    leadOwners: async () => new Map(),
    setLeadOwner: async (ids) => void (ids.length && writes.push("leads")),
    enrollmentIds: async () => [],
    setEnrollmentAdr: async (ids) => void (ids.length && writes.push("enrollments")),
    sequenceStatus: async () => "active",
    setSequenceStatus: async () => void writes.push("sequence"),
    findOpenHubSpotTask: async () => null,
    createHubSpotTask: async (t) => {
      writes.push(`hubspot-task:${t.object}:${t.recordId}`);
      return { taskId: "hs_task_1", hubspotRecordId: "hs_co_1", hubspotCompanyId: "hs_co_1" };
    },
    findOpenRenewalDeal: async () => null,
    createHubSpotRenewalDeal: async (t) => {
      writes.push(`hubspot-deal:${t.accountId}:${t.amount}:${t.closeDate}`);
      return { dealId: "hs_deal_1", hubspotCompanyId: "hs_co_1" };
    },
    updateLeadContacts: async () => ({ updated: 0, notInHubSpot: [] }),
    deleteHubSpotTask: async (id) => {
      if (opts.deleteFails) throw new Error("Couldn't reach HubSpot");
      if (opts.goneTasks?.includes(id)) return "already_gone";
      writes.push(`hubspot-delete:${id}`);
      return "deleted";
    },
    doneActions: async () => [...byId.values()].filter((a) => a.status === "approved" && a.outcome === "done"),
  };
  return { db, writes, byId };
}

const EMAIL = "Hi Vic's team,\nCould we find 30 minutes next week to review how Extract fits your workflows and plan the renewal together?\nThanks, Cara";
const READS = ["list_renewal_risks", "get_account_health", "get_product_adoption", "get_relationship"];
const readCall = (name: string) => toolUse(name, name === "list_renewal_risks" ? {} : { account: "A1" });

// --- 1. Call limit --------------------------------------------------------------

test("Renewal agent: stops at 8 investigation calls, then gets one last turn with no tools", async () => {
  const claude = fakeClaude((turn, req) => (req.toolChoice.type === "none" ? reply([text("Summary.")]) : reply([readCall(READS[turn % READS.length])])));
  const { store, runs } = fakeStore();
  const r = await run(claude, store);

  assert.equal(RENEWAL_AGENT_LIMITS.maxToolCalls, 8);
  assert.equal(r.toolCalls.filter((c) => c.ok).length, 8);
  // 8 reads, 2 refused asks, then the forced last turn.
  assert.equal(r.toolCalls.filter((c) => !c.ok).length, 2);
  assert.equal(claude.requests.length, 11);
  assert.equal(claude.requests.at(-1)!.toolChoice.type, "none");
  assert.equal(r.stopReason, "tool_limit");
  assert.equal(runs.get("run1")!.status, "finished");
  assert.equal(runs.get("run1")!.agent, "renewal");
});

// --- 2. Proposals never execute without approval ------------------------------------

test("Renewal agent: proposals are recorded as waiting and execute nothing until approved", async () => {
  const inputs = makeInputs();
  const before = JSON.stringify({ ...inputs, sponsorLeftDate: [...inputs.sponsorLeftDate] });
  const claude = fakeClaude((turn) =>
    turn === 0
      ? reply([toolUse("list_renewal_risks"), toolUse("get_renewal_deal", { account: "A1" })])
      : turn === 1
        ? reply([
            toolUse("propose_action", { type: "create_hubspot_task", details: { account_id: "A1", title: "Run a save plan for Acme", due_date: "2026-11-27", email_draft: EMAIL }, reason: "High risk: health 45, down 12 on last week." }),
            toolUse("propose_action", { type: "create_renewal_deal", details: { account_id: "A1" }, reason: "Contract C1 renews 2026-12-20 with no renewal deal; $120,000 ARR." }),
          ])
        : reply([text("Acme ($120,000 ARR) renews 2026-12-20 at High risk.")]),
  );
  const { store, proposals } = fakeStore();
  const r = await run(claude, store, inputs);

  assert.equal(proposals.length, 2);
  assert.ok(proposals.every((p) => p.status === "proposed" && p.outcome === null && p.decidedBy === null));
  assert.equal(JSON.stringify({ ...inputs, sponsorLeftDate: [...inputs.sponsorLeftDate] }), before);
  // Amount and close date come from the contract, not from Claude.
  const deal = proposals[1].details as { amount: number; close_date: string; pipeline: string };
  assert.deepEqual([deal.amount, deal.close_date, deal.pipeline], [120000, "2026-12-20", "Renewals & expansion"]);
  // No open renewal deal, so the task goes on the company.
  assert.equal((proposals[0].details as { object: string }).object, "company");
  assert.equal(r.grounding!.ungrounded.length, 0);

  // Nothing reaches HubSpot while the proposals wait; approving one writes exactly that one.
  const f = fakeActionDb(proposals);
  assert.deepEqual(f.writes, []);
  const ok = await approveAction(f.db, "act2", "m1", "23 Nov 2026");
  assert.ok(ok.ok);
  assert.deepEqual(f.writes, ["hubspot-deal:A1:120000:2026-12-20"]);
  assert.equal(f.byId.get("act1")!.status, "proposed");
});

// --- 3. Reject changes nothing ------------------------------------------------------

test("Renewal agent reject: records who and when, and changes nothing else", async () => {
  const base = { runId: "run1", reason: "Why.", status: "proposed" as const, decidedBy: null, decidedByName: null, decidedAt: null, outcome: null, result: null };
  const TASK: AgentActionView = { ...base, id: "act1", type: "create_hubspot_task", details: { object: "company", record_id: "A1", record: "Acme", account_id: "A1", title: "Run a save plan for Acme", due_date: "2099-01-01", agent: "renewal", csm: "Cara Diaz", email_draft: EMAIL } };
  const DEAL: AgentActionView = { ...base, id: "act2", type: "create_renewal_deal", details: { account_id: "A1", account: "Acme", contract_id: "C1", deal_name: "Acme – Renewal", amount: 120000, close_date: "2026-12-20", pipeline: "Renewals & expansion", stage: "Discovery", csm: "Cara Diaz" } };
  const f = fakeActionDb([TASK, DEAL]);
  for (const id of ["act1", "act2"]) {
    const r = await rejectAction(f.db, id, "m1");
    assert.ok(r.ok);
    if (r.ok) {
      assert.equal(r.action.status, "rejected");
      assert.equal(r.action.decidedBy, "m1");
      assert.ok(r.action.decidedAt);
      assert.equal(r.action.outcome, null);
    }
  }
  assert.deepEqual(f.writes, []);
  // A rejected action can't be approved afterwards.
  const again = await approveAction(f.db, "act2", "m1", "23 Nov 2026");
  assert.equal(again.ok, false);
  assert.deepEqual(f.writes, []);
});

// --- 4. Grounding ---------------------------------------------------------------------

test("Renewal agent: numbers in the summary or a reason that no tool returned are flagged", async () => {
  const claude = fakeClaude((turn) =>
    turn === 0
      ? reply([toolUse("list_renewal_risks"), toolUse("get_product_adoption", { account: "A1" })])
      : turn === 1
        ? reply([toolUse("propose_action", { type: "create_hubspot_task", details: { account_id: "A1", title: "Run a save plan for Acme", due_date: "2026-11-27", email_draft: EMAIL }, reason: "Extract usage down 42%, and 3 seats lost." })])
        : reply([text("Acme's $120,000 renewal is High risk; Extract usage fell 42% and 9 users left.")]),
  );
  const { store } = fakeStore();
  const r = await run(claude, store);
  assert.deepEqual(r.grounding!.ungrounded.map((u) => [u.field, u.text]), [["summary", "9"], ["proposal 1 · reason", "3"]]);
});

// --- 5. Revert (npm run agent:reset) ----------------------------------------------------

/** An approved Renewal agent action that already ran, with what it left in HubSpot. */
function done(id: string, type: "create_hubspot_task" | "create_renewal_deal", result: Record<string, unknown>): AgentActionView {
  const base = { runId: "run1", reason: "Why.", status: "approved" as const, decidedBy: "m1", decidedByName: "Mia Cole", decidedAt: "2026-12-09T15:00:00Z", outcome: "done" as const, result };
  return type === "create_hubspot_task"
    ? { ...base, id, type, details: { object: "company", record_id: "A1", record: "Acme", account_id: "A1", title: "Run a save plan for Acme", due_date: "2099-01-01", agent: "renewal", csm: "Cara Diaz", email_draft: EMAIL } }
    : { ...base, id, type, details: { account_id: "A1", account: "Acme", contract_id: "C1", deal_name: "Acme – Renewal", amount: 120000, close_date: "2026-12-20", pipeline: "Renewals & expansion", stage: "Discovery", csm: "Cara Diaz" } };
}

test("Renewal agent revert: deletes the HubSpot task it created; the renewal deal stays in HubSpot", async () => {
  const f = fakeActionDb([done("act1", "create_hubspot_task", { hubspot_task_id: "hs_task_1" }), done("act2", "create_renewal_deal", { hubspot_deal_id: "hs_deal_1" })]);
  const lines = await revertApprovedActions(f.db);
  assert.deepEqual(f.writes, ["hubspot-delete:hs_task_1"]);
  assert.equal(f.byId.get("act1")!.outcome, "reverted");
  assert.equal(f.byId.get("act1")!.result!.hubspot_task_deleted, "deleted");
  assert.equal(f.byId.get("act1")!.result!.hubspot_task_id, "hs_task_1");
  assert.equal(f.byId.get("act2")!.outcome, "reverted");
  assert.deepEqual(lines.map((l) => l.status), ["reverted", "reverted"]);
});

test("Renewal agent revert: a task the agent reused (existing_task) is left in HubSpot", async () => {
  const f = fakeActionDb([done("act1", "create_hubspot_task", { hubspot_task_id: "hs_task_9", existing_task: true })]);
  await revertApprovedActions(f.db);
  assert.deepEqual(f.writes, []);
  assert.equal(f.byId.get("act1")!.outcome, "reverted");
});

test("Renewal agent revert: a task already deleted in HubSpot still counts as reverted", async () => {
  const f = fakeActionDb([done("act1", "create_hubspot_task", { hubspot_task_id: "hs_task_1" })], { goneTasks: ["hs_task_1"] });
  await revertApprovedActions(f.db);
  assert.equal(f.byId.get("act1")!.outcome, "reverted");
  assert.equal(f.byId.get("act1")!.result!.hubspot_task_deleted, "already_gone");
});

test("Renewal agent revert: if HubSpot fails, the action stays done so a rerun retries", async () => {
  const f = fakeActionDb([done("act1", "create_hubspot_task", { hubspot_task_id: "hs_task_1" })], { deleteFails: true });
  const lines = await revertApprovedActions(f.db);
  assert.equal(f.byId.get("act1")!.outcome, "done");
  assert.equal(lines[0].status, "skipped");
  assert.match(lines[0].note, /not deleted: Couldn't reach HubSpot/);
});
