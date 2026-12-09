// Approving, rejecting and reverting the Pipeline agent's proposed actions. Server-side only.
//
// - Reject records who decided and when, and changes nothing else.
// - Approve records the decision first (only if the action is still "proposed"), then executes it:
//   reassign_leads sets the leads' ADR (and their sequence enrollments' ADR); pause_sequence sets the
//   sequence to paused; create_hubspot_task writes a task on the HubSpot company or deal. A reassignment
//   also updates ADR owner and the Unassigned / MQL past SLA flags on those leads' HubSpot contacts; if
//   HubSpot fails, the reassignment in Cockpit stands (Supabase is the source) and the error is saved. What
//   changed (each lead's previous ADR, the HubSpot task id) is saved with the action, or the error.
//   Before creating a task it looks for an open task with the same title on the same record; if there is
//   one, nothing is created and the action is done with that task's id (existing_task: true).
//   create_renewal_deal (Renewal agent) creates a deal in HubSpot's Renewals & expansion pipeline on the
//   company, unless an open renewal deal is already there (then it is reused: existing_deal: true).
// - Revert (npm run agent:reset) undoes approved reassignments and pauses. Renewal agent tasks are
//   deleted in HubSpot (unless the agent reused a task that already existed) and marked reverted; if the
//   delete fails the action stays "done" so a rerun tries again. Renewal deals are marked reverted but stay
//   in HubSpot. Pipeline agent tasks stay "done" and stay in HubSpot.
//
// The database and HubSpot are passed in (ActionDb), so all of this can be tested with fakes.
import type { AgentActionView, PauseDetails, ReassignDetails, RenewalDealDetails, TaskDetails } from "./pipeline-agent-shared.ts";

export type ActionDb = {
  getAction(id: string): Promise<AgentActionView | null>;
  /** Sets the decision only if the action is still "proposed". Returns false if someone already decided. */
  decide(id: string, d: { status: "approved" | "rejected"; decidedBy: string; decidedAt: string }): Promise<boolean>;
  setOutcome(id: string, o: { outcome: "done" | "failed" | "reverted"; result: Record<string, unknown>; revertedAt?: string }): Promise<void>;
  teamMember(id: string): Promise<{ id: string; name: string } | null>;
  /** Each lead's current ADR (null = unassigned). Leads that don't exist are missing from the map. */
  leadOwners(ids: string[]): Promise<Map<string, string | null>>;
  setLeadOwner(ids: string[], adrId: string | null): Promise<void>;
  /** Enrollments of these leads whose adr_id is `adrId` (null = none). */
  enrollmentIds(leadIds: string[], adrId: string | null): Promise<string[]>;
  setEnrollmentAdr(ids: string[], adrId: string | null): Promise<void>;
  sequenceStatus(id: string): Promise<"active" | "paused" | null>;
  setSequenceStatus(id: string, status: "active" | "paused", pausedAt: string | null): Promise<void>;
  /**
   * An open (not completed) HubSpot task with this title on this record, or null. When one is found it is
   * also linked to the record (and, for a deal, the deal's company), so it ends up where a new task would.
   */
  findOpenHubSpotTask(t: { object: "company" | "deal"; recordId: string; accountId: string; title: string }): Promise<{ taskId: string; hubspotRecordId: string; hubspotCompanyId: string } | null>;
  /** A deal task is also linked to the deal's company. */
  createHubSpotTask(t: { object: "company" | "deal"; recordId: string; accountId: string; title: string; body: string; dueDate: string }): Promise<{ taskId: string; hubspotRecordId: string; hubspotCompanyId: string }>;
  /** An open deal in HubSpot's Renewals & expansion pipeline on this account's company, or null. */
  findOpenRenewalDeal(t: { accountId: string }): Promise<{ dealId: string; hubspotCompanyId: string } | null>;
  /** Creates a deal in the Renewals & expansion pipeline (first stage), linked to the account's company. */
  createHubSpotRenewalDeal(t: { accountId: string; name: string; amount: number; closeDate: string; csm: string | null }): Promise<{ dealId: string; hubspotCompanyId: string }>;
  /** Deletes a HubSpot task (it goes to HubSpot's recycle bin). "already_gone" if HubSpot no longer has it. */
  deleteHubSpotTask(taskId: string): Promise<"deleted" | "already_gone">;
  /** Sends ADR owner and the two hygiene flags (from lib/metrics.ts) to these leads' HubSpot contacts. */
  updateLeadContacts(leadIds: string[]): Promise<{ updated: number; notInHubSpot: string[] }>;
  /** Approved actions that executed, newest first (for revert). */
  doneActions(): Promise<AgentActionView[]>;
};

export type HubSpotLeadResult = { updated: number; not_in_hubspot: string[] } | { error: string };

/** Updates the leads' HubSpot contacts; never throws (a HubSpot problem is recorded, not fatal). */
async function updateHubSpotLeads(db: ActionDb, leadIds: string[]): Promise<HubSpotLeadResult> {
  try {
    const r = await db.updateLeadContacts(leadIds);
    return { updated: r.updated, not_in_hubspot: r.notInHubSpot };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

export type DecisionResult = { ok: true; action: AgentActionView } | { ok: false; error: string };

const nowIso = () => new Date().toISOString();

export async function rejectAction(db: ActionDb, id: string, deciderId: string): Promise<DecisionResult> {
  const who = await db.teamMember(deciderId);
  if (!who) return { ok: false, error: "Pick who is deciding." };
  const a = await db.getAction(id);
  if (!a) return { ok: false, error: "That proposal doesn't exist." };
  if (a.status !== "proposed") return { ok: false, error: `Already ${a.status}.` };
  if (!(await db.decide(id, { status: "rejected", decidedBy: who.id, decidedAt: nowIso() }))) return { ok: false, error: "Someone decided this one already." };
  return { ok: true, action: (await db.getAction(id))! };
}

export async function approveAction(db: ActionDb, id: string, deciderId: string, decidedOn: string): Promise<DecisionResult> {
  const who = await db.teamMember(deciderId);
  if (!who) return { ok: false, error: "Pick who is deciding." };
  const a = await db.getAction(id);
  if (!a) return { ok: false, error: "That proposal doesn't exist." };
  if (a.status !== "proposed") return { ok: false, error: `Already ${a.status}.` };
  if (!(await db.decide(id, { status: "approved", decidedBy: who.id, decidedAt: nowIso() }))) return { ok: false, error: "Someone decided this one already." };

  try {
    const result = await execute(db, a, who.name, decidedOn);
    await db.setOutcome(id, { outcome: "done", result });
  } catch (e) {
    await db.setOutcome(id, { outcome: "failed", result: { error: e instanceof Error ? e.message : String(e) } });
  }
  return { ok: true, action: (await db.getAction(id))! };
}

async function execute(db: ActionDb, a: AgentActionView, deciderName: string, decidedOn: string): Promise<Record<string, unknown>> {
  if (a.type === "reassign_leads") {
    const d = a.details as ReassignDetails;
    const ids = d.leads.map((l) => l.id);
    // Nothing changes unless every lead is still where the proposal found it.
    const owners = await db.leadOwners(ids);
    const moved = ids.filter((id) => !owners.has(id) || owners.get(id) !== d.from_adr_id);
    if (moved.length) throw new Error(`Nothing changed: ${moved.length} of ${ids.length} leads aren't ${d.from_adr_id ? `owned by ${d.from_adr}` : "unassigned"} any more (${moved.slice(0, 5).join(", ")}).`);
    const enrollments = await db.enrollmentIds(ids, d.from_adr_id);
    await db.setLeadOwner(ids, d.to_adr_id);
    await db.setEnrollmentAdr(enrollments, d.to_adr_id);
    const hubspot = await updateHubSpotLeads(db, ids);
    return { previous_adr_id: d.from_adr_id, new_adr_id: d.to_adr_id, lead_ids: ids, enrollment_ids: enrollments, hubspot };
  }
  if (a.type === "pause_sequence") {
    const d = a.details as PauseDetails;
    const status = await db.sequenceStatus(d.sequence_id);
    if (status === null) throw new Error(`Sequence ${d.sequence_id} doesn't exist.`);
    if (status === "paused") throw new Error(`${d.sequence} is already paused.`);
    const pausedAt = nowIso();
    await db.setSequenceStatus(d.sequence_id, "paused", pausedAt);
    return { sequence_id: d.sequence_id, previous_status: status, paused_at: pausedAt };
  }
  if (a.type === "create_hubspot_task") {
    const d = a.details as TaskDetails;
    // Due dates are on the real calendar: don't create a task that is already overdue.
    const today = new Date().toISOString().slice(0, 10);
    if (d.due_date < today) throw new Error(`Nothing created: the due date (${d.due_date}) has passed. Run the agent again for a fresh proposal.`);
    // Work state only: no Cockpit numbers go to HubSpot.
    // No duplicates: an open task with the same title on the same record is linked instead.
    const existing = await db.findOpenHubSpotTask({ object: d.object, recordId: d.record_id, accountId: d.account_id, title: d.title });
    if (existing) return { hubspot_task_id: existing.taskId, hubspot_record_id: existing.hubspotRecordId, hubspot_company_id: existing.hubspotCompanyId, object: d.object, existing_task: true };
    const body = d.agent === "renewal" ? renewalTaskBody(d, deciderName, decidedOn) : `Proposed by Cockpit's ADR Alert Agent and approved by ${deciderName} on ${decidedOn}. The numbers behind it are on ADR Insights in Cockpit.`;
    const t = await db.createHubSpotTask({ object: d.object, recordId: d.record_id, accountId: d.account_id, title: d.title, body, dueDate: d.due_date });
    return { hubspot_task_id: t.taskId, hubspot_record_id: t.hubspotRecordId, hubspot_company_id: t.hubspotCompanyId, object: d.object };
  }
  if (a.type === "create_renewal_deal") {
    const d = a.details as RenewalDealDetails;
    // No duplicates: an open renewal deal already on the company is reused.
    const existing = await db.findOpenRenewalDeal({ accountId: d.account_id });
    if (existing) return { hubspot_deal_id: existing.dealId, hubspot_company_id: existing.hubspotCompanyId, existing_deal: true };
    const deal = await db.createHubSpotRenewalDeal({ accountId: d.account_id, name: d.deal_name, amount: d.amount, closeDate: d.close_date, csm: d.csm });
    return { hubspot_deal_id: deal.dealId, hubspot_company_id: deal.hubspotCompanyId };
  }
  throw new Error(`Unknown action type "${String(a.type)}".`);
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A Renewal agent task's notes: who it's for, the drafted customer email, and where it came from. */
export function renewalTaskBody(d: TaskDetails, deciderName: string, decidedOn: string): string {
  const email = escapeHtml(d.email_draft ?? "").replace(/\n/g, "<br>");
  return [
    `<p><strong>Save plan for ${escapeHtml(d.csm ?? "the CSM")}</strong></p>`,
    `<p><strong>Draft email to the customer</strong> (edit before sending):</p>`,
    `<p>${email}</p>`,
    `<p>Proposed by Cockpit's Renewal Agent and approved by ${escapeHtml(deciderName)} on ${escapeHtml(decidedOn)}. The numbers behind it are on Renewals in Cockpit.</p>`,
  ].join("");
}

/** Renewal agent actions: reset marks them reverted and leaves the HubSpot task or deal in place. */
const isRenewalAction = (a: AgentActionView) => a.type === "create_renewal_deal" || (a.type === "create_hubspot_task" && (a.details as TaskDetails).agent === "renewal");

export type RevertLine = { id: string; type: string; status: "reverted" | "skipped" | "kept"; note: string };

/**
 * Undoes approved reassignments and pauses, newest first, and marks them reverted. Renewal agent
 * tasks are deleted in HubSpot and marked reverted; renewal deals are marked reverted but stay in HubSpot. Pipeline agent HubSpot tasks are
 * kept (and stay "done"). A lead that has changed hands since is left alone and reported.
 */
export async function revertApprovedActions(db: ActionDb): Promise<RevertLine[]> {
  const out: RevertLine[] = [];
  for (const a of await db.doneActions()) {
    if (isRenewalAction(a)) {
      const r = { ...(a.result ?? {}) } as Record<string, unknown>;
      if (a.type === "create_renewal_deal") {
        await db.setOutcome(a.id, { outcome: "reverted", result: r, revertedAt: nowIso() });
        out.push({ id: a.id, type: a.type, status: "reverted", note: "Marked reverted; HubSpot deal left in place" });
        continue;
      }
      // A save-plan task: delete it in HubSpot, unless the agent reused a task someone else made.
      const taskId = r.hubspot_task_id as string | undefined;
      if (!taskId || r.existing_task) {
        await db.setOutcome(a.id, { outcome: "reverted", result: r, revertedAt: nowIso() });
        out.push({ id: a.id, type: a.type, status: "reverted", note: taskId ? `Marked reverted; HubSpot task ${taskId} left in place (it existed before the agent)` : "Marked reverted; no HubSpot task recorded" });
        continue;
      }
      let gone: "deleted" | "already_gone";
      try {
        gone = await db.deleteHubSpotTask(taskId);
      } catch (e) {
        // Left as done, so the next agent:reset tries again.
        out.push({ id: a.id, type: a.type, status: "skipped", note: `HubSpot task ${taskId} not deleted: ${e instanceof Error ? e.message : String(e)}` });
        continue;
      }
      await db.setOutcome(a.id, { outcome: "reverted", result: { ...r, hubspot_task_deleted: gone }, revertedAt: nowIso() });
      out.push({ id: a.id, type: a.type, status: "reverted", note: gone === "deleted" ? `HubSpot task ${taskId} deleted (in HubSpot's recycle bin for 90 days)` : `HubSpot task ${taskId} was already gone` });
      continue;
    }
    if (a.type === "create_hubspot_task") {
      out.push({ id: a.id, type: a.type, status: "kept", note: "HubSpot task left in place" });
      continue;
    }
    const r = (a.result ?? {}) as Record<string, unknown>;
    if (a.type === "reassign_leads") {
      const ids = (r.lead_ids as string[] | undefined) ?? [];
      const prev = (r.previous_adr_id as string | null | undefined) ?? null;
      const now = r.new_adr_id as string;
      const owners = await db.leadOwners(ids);
      const back = ids.filter((id) => owners.get(id) === now);
      const skipped = ids.filter((id) => owners.get(id) !== now);
      await db.setLeadOwner(back, prev);
      const enr = ((r.enrollment_ids as string[] | undefined) ?? []);
      const enrNow = await db.enrollmentIds(back, now);
      await db.setEnrollmentAdr(enr.filter((e) => enrNow.includes(e)), prev);
      const hubspot = await updateHubSpotLeads(db, back);
      await db.setOutcome(a.id, { outcome: "reverted", result: { ...r, reverted_leads: back, not_reverted_leads: skipped, hubspot_revert: hubspot }, revertedAt: nowIso() });
      const hs = "error" in hubspot ? `HubSpot not updated: ${hubspot.error}` : `HubSpot: ${hubspot.updated} contact(s) updated${hubspot.not_in_hubspot.length ? `, ${hubspot.not_in_hubspot.length} not in HubSpot` : ""}`;
      out.push({ id: a.id, type: a.type, status: "reverted", note: `${back.length} lead(s) back to ${prev ?? "unassigned"}${skipped.length ? `; ${skipped.length} left alone (changed hands since)` : ""}. ${hs}` });
      continue;
    }
    if (a.type === "pause_sequence") {
      const id = r.sequence_id as string;
      if ((await db.sequenceStatus(id)) === "paused") await db.setSequenceStatus(id, "active", null);
      await db.setOutcome(a.id, { outcome: "reverted", result: r, revertedAt: nowIso() });
      out.push({ id: a.id, type: a.type, status: "reverted", note: `${id} active again` });
      continue;
    }
    out.push({ id: a.id, type: a.type, status: "skipped", note: "Unknown type" });
  }
  return out;
}
