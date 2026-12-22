// Supabase and HubSpot side of the agents (Pipeline and Renewal): saving runs and proposals, reading them back for
// the page, and the writes an approved action makes. Server-side only (service-role key).
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { hubspot, HubSpotError } from "./hubspot.ts";
import { leadOwnershipProperties, readLeadContacts, updateContacts } from "./hubspot-sync-run.ts";
import type { ActionDb } from "./agent-actions.ts";
import type { RunPatch, RunStore } from "./agent-loop.ts";
import { decidersFor, type AcceptanceStats, type ActionType, type AgentActionView, type AgentKind, type AgentRunView, type Decider, type ToolCallRecord } from "./pipeline-agent-shared.ts";
import type { GroundingResult } from "./grounding.ts";

let client: SupabaseClient | null = null;
function db(): SupabaseClient {
  if (client) return client;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set");
  client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return client;
}

const must = <T>(r: { data: T; error: { message: string } | null }, what: string): T => {
  if (r.error) throw new Error(`${what} failed: ${r.error.message}`);
  return r.data;
};

/** True when the error means the agent migration hasn't been run. */
export const isMissingAgentTables = (message: string) => /agent_runs|agent_actions|schema cache|does not exist/i.test(message);

// --- Runs ----------------------------------------------------------------------

export const supabaseRunStore: RunStore = {
  async createRun(r) {
    const row = must(
      await db().from("agent_runs").insert({ agent: r.agent ?? "pipeline", goal: r.goal, as_of_date: r.asOfDate, model: r.model, status: "running" }).select("id").single(),
      "Saving the run",
    );
    return String((row as { id: string }).id);
  },
  async updateRun(id: string, patch: RunPatch) {
    must(await db().from("agent_runs").update(patch).eq("id", id), "Updating the run");
  },
  async addProposal(p) {
    const row = must(
      await db().from("agent_actions").insert({ run_id: p.runId, type: p.type, details: p.details, reason: p.reason }).select("*").single(),
      "Saving the proposal",
    );
    return toAction(row as Record<string, unknown>, new Map());
  },
};

function toAction(r: Record<string, unknown>, names: Map<string, string>): AgentActionView {
  const by = r.decided_by ? String(r.decided_by) : null;
  return {
    id: String(r.id),
    runId: String(r.run_id),
    type: r.type as ActionType,
    details: r.details as AgentActionView["details"],
    reason: String(r.reason),
    status: r.status as AgentActionView["status"],
    decidedBy: by,
    decidedByName: by ? (names.get(by) ?? by) : null,
    decidedAt: r.decided_at ? String(r.decided_at) : null,
    outcome: (r.outcome ?? null) as AgentActionView["outcome"],
    result: (r.result ?? null) as Record<string, unknown> | null,
  };
}

async function teamNames(): Promise<Map<string, string>> {
  const rows = must(await db().from("team").select("id, name"), "Reading the team") as { id: string; name: string }[];
  return new Map(rows.map((t) => [t.id, t.name]));
}

/** The people who can decide on this agent's proposals, from the team table, manager first (decidersFor). */
export async function getDeciders(agent: AgentKind = "pipeline"): Promise<Decider[]> {
  const rows = must(await db().from("team").select("id, name, role").order("id"), "Reading the team") as Decider[];
  return decidersFor(rows, agent);
}

/** The agent's newest run with its proposals, or null. missingMigration when the agent tables don't exist yet. */
export async function getLatestAgentRun(agent: AgentKind = "pipeline"): Promise<{ run: AgentRunView | null; missingMigration: boolean }> {
  const r = await db().from("agent_runs").select("*").eq("agent", agent).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (r.error) {
    if (isMissingAgentTables(r.error.message)) return { run: null, missingMigration: true };
    throw new Error(`Reading agent runs failed: ${r.error.message}`);
  }
  if (!r.data) return { run: null, missingMigration: false };
  return { run: await runView(r.data as Record<string, unknown>), missingMigration: false };
}

async function runView(row: Record<string, unknown>): Promise<AgentRunView> {
  const [acts, names] = await Promise.all([db().from("agent_actions").select("*").eq("run_id", String(row.id)).order("created_at"), teamNames()]);
  const actions = (must(acts, "Reading proposals") as Record<string, unknown>[]).map((a) => toAction(a, names));
  return {
    id: String(row.id),
    createdAt: String(row.created_at),
    asOfDate: String(row.as_of_date),
    goal: String(row.goal),
    status: row.status as AgentRunView["status"],
    stopReason: (row.stop_reason ?? null) as string | null,
    model: (row.model ?? null) as string | null,
    toolCalls: (row.tool_calls ?? []) as ToolCallRecord[],
    summary: (row.summary ?? null) as string | null,
    grounding: (row.grounding ?? null) as GroundingResult | null,
    claudeCalls: Number(row.claude_calls ?? 0),
    costUsd: Number(row.cost_usd ?? 0),
    actions,
  };
}

/** Approved / (approved + rejected) across every run of one agent. A reverted action is undecided: it counts as neither. */
export async function getAcceptance(agent: AgentKind = "pipeline"): Promise<AcceptanceStats> {
  const rows = must(await db().from("agent_actions").select("status, outcome, agent_runs!inner(agent)").eq("agent_runs.agent", agent), "Reading decisions") as { status: string; outcome: string | null }[];
  const approved = rows.filter((r) => r.status === "approved" && r.outcome !== "reverted").length; // "reverted" = undone before Revert put cards back to waiting
  const rejected = rows.filter((r) => r.status === "rejected").length;
  const waiting = rows.filter((r) => r.status === "proposed").length;
  return { approved, rejected, waiting, rate: approved + rejected ? approved / (approved + rejected) : null };
}

// --- Writes an approved action makes ---------------------------------------------

const CHUNK = 200;
const chunks = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));

/** HubSpot's default association from a task: 192 = task to company, 216 = task to deal. */
const TASK_ASSOCIATION = { company: 192, deal: 216 } as const;
const LUMEN_ID = { company: { object: "companies", property: "lumen_account_id" }, deal: { object: "deals", property: "lumen_opportunity_id" } } as const;

/** Finds the HubSpot record synced from a Cockpit account or deal (matched on its Lumen id, as the sync does). */
export async function findHubSpotRecord(object: "company" | "deal", lumenId: string): Promise<string> {
  const { object: o, property } = LUMEN_ID[object];
  const r = await hubspot<{ results: { id: string }[] }>("POST", `/crm/v3/objects/${o}/search`, {
    filterGroups: [{ filters: [{ propertyName: property, operator: "EQ", value: lumenId }] }],
    properties: [property],
    limit: 1,
  });
  if (!r.results.length) throw new Error(`No HubSpot ${object} has ${property} = ${lumenId}. Run the HubSpot sync first.`);
  return r.results[0].id;
}

/** Creates a HubSpot task on one company, or on one deal and that deal's company. Returns the task id. */
export async function createHubSpotTask(t: { object: "company" | "deal"; recordId: string; accountId: string; title: string; body: string; dueDate: string }): Promise<{ taskId: string; hubspotRecordId: string; hubspotCompanyId: string }> {
  const hubspotRecordId = await findHubSpotRecord(t.object, t.recordId);
  const hubspotCompanyId = t.object === "company" ? hubspotRecordId : await findHubSpotRecord("company", t.accountId);
  const link = (id: string, object: "company" | "deal") => ({ to: { id }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: TASK_ASSOCIATION[object] }] });
  const task = await hubspot<{ id: string }>("POST", "/crm/v3/objects/tasks", {
    properties: {
      hs_timestamp: `${t.dueDate}T12:00:00.000Z`, // the due date
      hs_task_subject: t.title,
      hs_task_body: t.body,
      hs_task_status: "NOT_STARTED",
      hs_task_priority: "MEDIUM",
      hs_task_type: "TODO",
    },
    associations: t.object === "deal" ? [link(hubspotRecordId, "deal"), link(hubspotCompanyId, "company")] : [link(hubspotRecordId, "company")],
  });
  return { taskId: task.id, hubspotRecordId, hubspotCompanyId };
}

/** Deletes a HubSpot task or deal the app created (HubSpot keeps it in its recycle bin for 90 days). Already gone is fine. */
export async function deleteCreatedRecord(object: "tasks" | "deals", id: string): Promise<void> {
  try {
    await hubspot("DELETE", `/crm/v3/objects/${object}/${encodeURIComponent(id)}`);
  } catch (e) {
    if (!(e instanceof HubSpotError && e.status === 404)) throw e;
  }
}

/** The fields the app sets on a task or deal it creates: if one differs later, someone edited the record. */
const CREATED_FIELDS = {
  tasks: ["hs_task_subject", "hs_task_body", "hs_task_status", "hs_timestamp"],
  deals: ["dealname", "pipeline", "dealstage", "amount", "closedate"],
} as const;

/** A HubSpot task's or deal's fields as they are now, or null when it no longer exists. */
export async function readCreatedRecord(object: "tasks" | "deals", id: string): Promise<Record<string, string | null> | null> {
  try {
    const r = await hubspot<{ properties: Record<string, string | null> }>("GET", `/crm/v3/objects/${object}/${encodeURIComponent(id)}?properties=${CREATED_FIELDS[object].join(",")}`);
    return Object.fromEntries(CREATED_FIELDS[object].map((f) => [f, r.properties[f] ?? null]));
  } catch (e) {
    if (e instanceof HubSpotError && e.status === 404) return null;
    throw e;
  }
}

const normTitle = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const HS_OBJECT = { company: "companies", deal: "deals" } as const;

/** Links a task to these records with HubSpot's default association (does nothing if already linked). */
export async function linkHubSpotTask(taskId: string, to: { object: "company" | "deal"; id: string }[]): Promise<void> {
  for (const t of to) {
    await hubspot("POST", `/crm/v4/associations/tasks/${HS_OBJECT[t.object]}/batch/associate/default`, { inputs: [{ from: { id: taskId }, to: { id: t.id } }] });
  }
}

/** An open task with this title on this HubSpot record (see ActionDb.findOpenHubSpotTask). */
export async function findOpenHubSpotTask(t: { object: "company" | "deal"; recordId: string; accountId: string; title: string }): Promise<{ taskId: string; hubspotRecordId: string; hubspotCompanyId: string } | null> {
  const hubspotRecordId = await findHubSpotRecord(t.object, t.recordId);
  const taskIds: string[] = [];
  for (let after: string | undefined; ; ) {
    const page = await hubspot<{ results: { toObjectId: string | number }[]; paging?: { next?: { after: string } } }>(
      "GET",
      `/crm/v4/objects/${HS_OBJECT[t.object]}/${hubspotRecordId}/associations/tasks?limit=500${after ? `&after=${after}` : ""}`,
    );
    taskIds.push(...page.results.map((r) => String(r.toObjectId)));
    after = page.paging?.next?.after;
    if (!after) break;
  }
  for (let i = 0; i < taskIds.length; i += 100) {
    const r = await hubspot<{ results: { id: string; properties: Record<string, string | null> }[] }>("POST", "/crm/v3/objects/tasks/batch/read", {
      properties: ["hs_task_subject", "hs_task_status"],
      inputs: taskIds.slice(i, i + 100).map((id) => ({ id })),
    });
    const hit = r.results.find((x) => normTitle(x.properties.hs_task_subject ?? "") === normTitle(t.title) && x.properties.hs_task_status !== "COMPLETED");
    if (hit) {
      const hubspotCompanyId = t.object === "company" ? hubspotRecordId : await findHubSpotRecord("company", t.accountId);
      await linkHubSpotTask(hit.id, t.object === "deal" ? [{ object: "deal", id: hubspotRecordId }, { object: "company", id: hubspotCompanyId }] : [{ object: "company", id: hubspotRecordId }]);
      return { taskId: hit.id, hubspotRecordId, hubspotCompanyId };
    }
  }
  return null;
}

// --- Renewal deals (Renewal agent) ---------------------------------------------------

const RENEWAL_PIPELINE = "Renewals & expansion";
/** HubSpot's default association from a deal to a company. */
const DEAL_TO_COMPANY = 5;

/** The Renewals & expansion pipeline's id and its first open stage (Discovery). */
async function renewalPipeline(): Promise<{ id: string; firstStageId: string }> {
  const r = await hubspot<{ results: { id: string; label: string; stages: { id: string; label: string; displayOrder: number }[] }[] }>("GET", "/crm/v3/pipelines/deals");
  const p = r.results.find((x) => x.label.trim().toLowerCase() === RENEWAL_PIPELINE.toLowerCase());
  if (!p) throw new Error(`HubSpot has no "${RENEWAL_PIPELINE}" pipeline. Run npm run hubspot:setup.`);
  const stage = p.stages.find((s) => s.label.trim().toLowerCase() === "discovery");
  if (!stage) throw new Error(`The "${RENEWAL_PIPELINE}" pipeline has no Discovery stage. Run npm run hubspot:setup.`);
  return { id: p.id, firstStageId: stage.id };
}

/** An open renewal deal (name ends "– Renewal") in the Renewals & expansion pipeline on this account's company. */
export async function findOpenRenewalDeal(t: { accountId: string }): Promise<{ dealId: string; hubspotCompanyId: string } | null> {
  const [hubspotCompanyId, pipeline] = await Promise.all([findHubSpotRecord("company", t.accountId), renewalPipeline()]);
  const r = await hubspot<{ results: { id: string; properties: Record<string, string | null> }[] }>("POST", "/crm/v3/objects/deals/search", {
    filterGroups: [{ filters: [
      { propertyName: "associations.company", operator: "EQ", value: hubspotCompanyId },
      { propertyName: "pipeline", operator: "EQ", value: pipeline.id },
      { propertyName: "hs_is_closed", operator: "EQ", value: "false" },
    ] }],
    properties: ["dealname", "dealstage"],
    limit: 100,
  });
  const hit = r.results.find((d) => /renewal\s*$/i.test(d.properties.dealname ?? ""));
  return hit ? { dealId: hit.id, hubspotCompanyId } : null;
}

/** Creates a renewal deal in the Renewals & expansion pipeline (Discovery), linked to the account's company. */
export async function createHubSpotRenewalDeal(t: { accountId: string; name: string; amount: number; closeDate: string; csm: string | null }): Promise<{ dealId: string; hubspotCompanyId: string }> {
  const [hubspotCompanyId, pipeline, dealType] = await Promise.all([
    findHubSpotRecord("company", t.accountId),
    renewalPipeline(),
    hubspot<{ options: { label: string; value: string }[] }>("GET", "/crm/v3/properties/deals/dealtype"),
  ]);
  const existingBusiness = dealType.options.find((o) => o.label === "Existing Business")?.value;
  const deal = await hubspot<{ id: string }>("POST", "/crm/v3/objects/deals", {
    properties: {
      dealname: t.name,
      pipeline: pipeline.id,
      dealstage: pipeline.firstStageId,
      amount: String(t.amount),
      closedate: `${t.closeDate}T00:00:00.000Z`,
      ...(existingBusiness ? { dealtype: existingBusiness } : {}),
      ...(t.csm ? { lumen_csm_name: t.csm } : {}),
    },
    associations: [{ to: { id: hubspotCompanyId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: DEAL_TO_COMPANY }] }],
  });
  return { dealId: deal.id, hubspotCompanyId };
}

export const supabaseActionDb: ActionDb = {
  async getAction(id) {
    const r = await db().from("agent_actions").select("*").eq("id", id).maybeSingle();
    const row = must(r, "Reading the proposal") as Record<string, unknown> | null;
    return row ? toAction(row, await teamNames()) : null;
  },
  async decide(id, d) {
    const r = await db()
      .from("agent_actions")
      .update({ status: d.status, decided_by: d.decidedBy, decided_at: d.decidedAt })
      .eq("id", id)
      .eq("status", "proposed")
      .select("id");
    return (must(r, "Saving the decision") as unknown[]).length === 1;
  },
  async setOutcome(id, o) {
    must(await db().from("agent_actions").update({ outcome: o.outcome, result: o.result }).eq("id", id), "Saving the outcome");
  },
  async saveResult(id, decidedAt, result) {
    must(await db().from("agent_actions").update({ result }).eq("id", id).eq("status", "approved").eq("decided_at", decidedAt), "Saving what changed");
  },
  async reopen(id, decidedAt, result) {
    const r = await db()
      .from("agent_actions")
      .update({ status: "proposed", decided_by: null, decided_at: null, outcome: null, result })
      .eq("id", id)
      .eq("status", "approved")
      .eq("decided_at", decidedAt)
      .select("id");
    return (must(r, "Reopening the proposal") as unknown[]).length === 1;
  },
  async teamMember(id) {
    const r = await db().from("team").select("id, name").eq("id", id).maybeSingle();
    return (must(r, "Reading the team") as { id: string; name: string } | null) ?? null;
  },
  async leadOwners(ids) {
    const out = new Map<string, string | null>();
    for (const part of chunks(ids)) {
      const rows = must(await db().from("leads").select("id, assigned_adr_id").in("id", part), "Reading leads") as { id: string; assigned_adr_id: string | null }[];
      for (const l of rows) out.set(l.id, l.assigned_adr_id);
    }
    return out;
  },
  async setLeadOwner(ids, adrId) {
    for (const part of chunks(ids)) must(await db().from("leads").update({ assigned_adr_id: adrId }).in("id", part), "Updating leads");
  },
  async enrollments(leadIds, adrId) {
    const out: { id: string; leadId: string }[] = [];
    for (const part of chunks(leadIds)) {
      let q = db().from("sequence_enrollments").select("id, lead_id").in("lead_id", part);
      q = adrId === null ? q.is("adr_id", null) : q.eq("adr_id", adrId);
      out.push(...(must(await q, "Reading enrollments") as { id: string; lead_id: string }[]).map((e) => ({ id: e.id, leadId: e.lead_id })));
    }
    return out;
  },
  async setEnrollmentAdr(ids, adrId) {
    for (const part of chunks(ids)) must(await db().from("sequence_enrollments").update({ adr_id: adrId }).in("id", part), "Updating enrollments");
  },
  async sequence(id) {
    const r = await db().from("sequences").select("status, paused_at").eq("id", id).maybeSingle();
    const row = must(r, "Reading the sequence") as { status: string; paused_at: string | null } | null;
    return row ? { status: row.status === "paused" ? "paused" : "active", pausedAt: row.paused_at } : null;
  },
  async setSequenceStatus(id, status, pausedAt) {
    must(await db().from("sequences").update({ status, paused_at: pausedAt }).eq("id", id), "Updating the sequence");
  },
  findOpenHubSpotTask,
  createHubSpotTask,
  findOpenRenewalDeal,
  createHubSpotRenewalDeal,
  readCreatedRecord,
  deleteCreatedRecord,
  leadOwnershipProperties,
  readLeadContacts,
  updateContacts,
  async approvedActions() {
    const r = await db().from("agent_actions").select("*").eq("status", "approved").or("outcome.is.null,outcome.neq.reverted").order("decided_at", { ascending: false });
    const names = await teamNames();
    return (must(r, "Reading approved actions") as Record<string, unknown>[]).map((a) => toAction(a, names));
  },
};
