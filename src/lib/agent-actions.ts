// Approving, rejecting and reverting the agents' proposed actions. Server-side only.
//
// - Reject records who decided and when, and changes nothing else.
// - Approve records the decision first (only if the action is still "proposed"), then executes it:
//   reassign_leads sets the leads' ADR (and their sequence enrollments' ADR), then ADR owner and the
//   Unassigned / MQL past SLA flags on their HubSpot contacts (if HubSpot fails, the reassignment in
//   Cockpit stands and the error is saved); pause_sequence pauses the sequence; create_hubspot_task and
//   create_renewal_deal create a HubSpot record, unless a matching open one exists (then it is reused).
// - Each thing an approval changes goes into result.undo as soon as it succeeds (UndoRecord), so a
//   partly failed approval still has a record of what it changed.
// - Revert (the card's button, or npm run agent:reset) undoes exactly what that record holds, for both
//   agents: owners and sequence status go back, tasks and deals the approval created are deleted. An item
//   someone changed since is left alone and listed as skipped; one that's already gone counts as undone.
//   Then the action is "proposed" again, with the revert and the approval it undid in result.history.
//   If a step fails, the action stays approved with what is left to undo, and Revert can be pressed again.
//
// The database and HubSpot are passed in (ActionDb), so all of this can be tested with fakes.
import { revertHistory, type AgentActionView, type PauseDetails, type ReassignDetails, type RenewalDealDetails, type RevertLog, type TaskDetails, type UndoItem, type UndoRecord } from "./pipeline-agent-shared.ts";

type Props = Record<string, string | null>;
type Result = Record<string, unknown>;

export type ActionDb = {
  getAction(id: string): Promise<AgentActionView | null>;
  /** Sets the decision only if the action is still "proposed". Returns false if someone already decided. */
  decide(id: string, d: { status: "approved" | "rejected"; decidedBy: string; decidedAt: string }): Promise<boolean>;
  setOutcome(id: string, o: { outcome: "done" | "failed"; result: Result }): Promise<void>;
  /** Saves the result of this approval (decidedAt) while it is being executed or reverted. */
  saveResult(id: string, decidedAt: string, result: Result): Promise<void>;
  /** Back to "proposed", only if this approval (decidedAt) still stands. Returns false if it doesn't. */
  reopen(id: string, decidedAt: string, result: Result): Promise<boolean>;
  teamMember(id: string): Promise<{ id: string; name: string } | null>;
  /** Each lead's current ADR (null = unassigned). Leads that don't exist are missing from the map. */
  leadOwners(ids: string[]): Promise<Map<string, string | null>>;
  setLeadOwner(ids: string[], adrId: string | null): Promise<void>;
  /** Enrollments of these leads whose adr_id is `adrId` (null = none). */
  enrollments(leadIds: string[], adrId: string | null): Promise<{ id: string; leadId: string }[]>;
  setEnrollmentAdr(ids: string[], adrId: string | null): Promise<void>;
  sequence(id: string): Promise<{ status: "active" | "paused"; pausedAt: string | null } | null>;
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
  /** The fields the app set on a HubSpot task or deal, as they are now; null when it no longer exists. */
  readCreatedRecord(object: "tasks" | "deals", id: string): Promise<Props | null>;
  /** Deletes a HubSpot task or deal (it goes to HubSpot's recycle bin). */
  deleteCreatedRecord(object: "tasks" | "deals", id: string): Promise<void>;
  /** ADR owner and the two hygiene flags for these leads' contacts, from lib/metrics.ts. */
  leadOwnershipProperties(leadIds: string[]): Promise<Map<string, Record<string, string>>>;
  /** These leads' HubSpot contacts with those fields as they are now. */
  readLeadContacts(leadIds: string[]): Promise<{ contactId: string; leadId: string; properties: Props }[]>;
  updateContacts(contacts: { contactId: string; properties: Record<string, string> }[]): Promise<{ updated: string[]; error: string | null }>;
  /** Every approved action that hasn't been reverted, newest first (for agent:reset). */
  approvedActions(): Promise<AgentActionView[]>;
};

export type HubSpotLeadResult = { updated: number; not_in_hubspot: string[] } | { error: string };
/** On a failed revert, action is what the card should now show. */
export type DecisionResult = { ok: true; action: AgentActionView } | { ok: false; error: string; action?: AgentActionView };

const nowIso = () => new Date().toISOString();
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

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
  const decidedAt = nowIso();
  if (!(await db.decide(id, { status: "approved", decidedBy: who.id, decidedAt }))) return { ok: false, error: "Someone decided this one already." };

  const history = revertHistory(a);
  const kept: Result = history.length ? { history } : {};
  const undo: UndoRecord = {};
  const save = () => db.saveResult(id, decidedAt, { ...kept, undo });
  try {
    const result = await execute(db, a, who.name, decidedOn, undo, save);
    await db.setOutcome(id, { outcome: "done", result: { ...kept, ...result, undo } });
  } catch (e) {
    await db.setOutcome(id, { outcome: "failed", result: { ...kept, error: message(e), undo } });
  }
  return { ok: true, action: (await db.getAction(id))! };
}

/** Does what was approved. Each change goes into `undo`, and is saved, as soon as it has succeeded. */
async function execute(db: ActionDb, a: AgentActionView, deciderName: string, decidedOn: string, undo: UndoRecord, save: () => Promise<void>): Promise<Result> {
  if (a.type === "reassign_leads") {
    const d = a.details as ReassignDetails;
    const ids = d.leads.map((l) => l.id);
    const change = { previous_adr_id: d.from_adr_id, new_adr_id: d.to_adr_id };
    // Nothing changes unless every lead is still where the proposal found it.
    const owners = await db.leadOwners(ids);
    const moved = ids.filter((id) => !owners.has(id) || owners.get(id) !== d.from_adr_id);
    if (moved.length) throw new Error(`Nothing changed: ${moved.length} of ${ids.length} leads aren't ${d.from_adr_id ? `owned by ${d.from_adr}` : "unassigned"} any more (${moved.slice(0, 5).join(", ")}).`);
    const enrollments = await db.enrollments(ids, d.from_adr_id);
    await db.setLeadOwner(ids, d.to_adr_id);
    undo.leads = ids.map((id) => ({ id, ...change }));
    await save();
    await db.setEnrollmentAdr(enrollments.map((e) => e.id), d.to_adr_id);
    undo.enrollments = enrollments.map((e) => ({ id: e.id, lead_id: e.leadId, ...change }));
    await save();
    return { hubspot: await updateHubSpotLeads(db, ids, undo, save) };
  }
  if (a.type === "pause_sequence") {
    const d = a.details as PauseDetails;
    const s = await db.sequence(d.sequence_id);
    if (s === null) throw new Error(`Sequence ${d.sequence_id} doesn't exist.`);
    if (s.status === "paused") throw new Error(`${d.sequence} is already paused.`);
    const pausedAt = nowIso();
    await db.setSequenceStatus(d.sequence_id, "paused", pausedAt);
    undo.sequence = { id: d.sequence_id, previous_status: s.status, paused_at: pausedAt };
    await save();
    return {};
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
    const body = d.agent === "renewal" ? renewalTaskBody(d, deciderName, decidedOn) : `Proposed by Cockpit's ADR Hygiene Agent and approved by ${deciderName} on ${decidedOn}. The numbers behind it are on ADR Insights in Cockpit.`;
    const t = await db.createHubSpotTask({ object: d.object, recordId: d.record_id, accountId: d.account_id, title: d.title, body, dueDate: d.due_date });
    undo.task = await recordCreated(db, "tasks", t.taskId, (task) => ((undo.task = task), save()));
    return { hubspot_task_id: t.taskId, hubspot_record_id: t.hubspotRecordId, hubspot_company_id: t.hubspotCompanyId, object: d.object };
  }
  if (a.type === "create_renewal_deal") {
    const d = a.details as RenewalDealDetails;
    // No duplicates: an open renewal deal already on the company is reused.
    const existing = await db.findOpenRenewalDeal({ accountId: d.account_id });
    if (existing) return { hubspot_deal_id: existing.dealId, hubspot_company_id: existing.hubspotCompanyId, existing_deal: true };
    const deal = await db.createHubSpotRenewalDeal({ accountId: d.account_id, name: d.deal_name, amount: d.amount, closeDate: d.close_date, csm: d.csm });
    undo.deal = await recordCreated(db, "deals", deal.dealId, (x) => ((undo.deal = x), save()));
    return { hubspot_deal_id: deal.dealId, hubspot_company_id: deal.hubspotCompanyId };
  }
  throw new Error(`Unknown action type "${String(a.type)}".`);
}

type Created = { id: string; stored: Props | null };
/** Saves the new record's id at once, then its fields as HubSpot stored them, so a revert can tell if someone edited it. */
async function recordCreated(db: ActionDb, object: "tasks" | "deals", id: string, save: (c: Created) => Promise<void>): Promise<Created> {
  await save({ id, stored: null });
  const stored = await db.readCreatedRecord(object, id).catch(() => null);
  return { id, stored };
}

/** Updates the leads' HubSpot contacts; never throws (a HubSpot problem is recorded, not fatal). */
async function updateHubSpotLeads(db: ActionDb, leadIds: string[], undo: UndoRecord, save: () => Promise<void>): Promise<HubSpotLeadResult> {
  try {
    const contacts = await db.readLeadContacts(leadIds);
    const wanted = await db.leadOwnershipProperties(leadIds);
    const changes = contacts.filter((c) => wanted.has(c.leadId)).map((c) => ({ contactId: c.contactId, properties: wanted.get(c.leadId)! }));
    const r = await db.updateContacts(changes);
    undo.contacts = contacts.filter((c) => r.updated.includes(c.contactId)).map((c) => ({ id: c.contactId, lead_id: c.leadId, before: c.properties, after: wanted.get(c.leadId)! }));
    await save();
    if (r.error) return { error: r.error };
    const inHubSpot = new Set(contacts.map((c) => c.leadId));
    return { updated: r.updated.length, not_in_hubspot: leadIds.filter((id) => !inHubSpot.has(id)) };
  } catch (e) {
    return { error: message(e) };
  }
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A Renewal agent task's notes: who it's for, the drafted customer email, and where it came from. */
export function renewalTaskBody(d: TaskDetails, deciderName: string, decidedOn: string): string {
  const email = escapeHtml(d.email_draft ?? "").replace(/\n/g, "<br>");
  return [
    `<p><strong>Save plan for ${escapeHtml(d.csm ?? "the CSM")}</strong></p>`,
    `<p><strong>Draft email to the customer</strong> (edit before sending):</p>`,
    `<p>${email}</p>`,
    `<p>Proposed by Cockpit's Renewal Risk Agent and approved by ${escapeHtml(deciderName)} on ${escapeHtml(decidedOn)}. The numbers behind it are on Renewals in Cockpit.</p>`,
  ].join("");
}

// --- Revert ------------------------------------------------------------------------------

/** An approval with no outcome yet is still being executed, unless it's older than this (the server stopped). */
const STILL_RUNNING_MS = 120_000;

/** Text without HTML tags or extra spaces; dates as one format; empty and missing are the same. */
const normal = (v: string | null | undefined) => {
  const s = v ?? "";
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return new Date(s).toISOString();
  return s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
};
const sameFields = (now: Props, saved: Props) => Object.keys(saved).every((k) => normal(now[k]) === normal(saved[k]));

/** What there is to undo. Approvals from before undo records (22 Dec 2026) hold the HubSpot id only; null = nothing usable. */
function undoRecord(a: AgentActionView): UndoRecord | null {
  const r = a.result ?? {};
  if (r.undo) return structuredClone(r.undo) as UndoRecord;
  if (a.outcome !== "done" || r.existing_task || r.existing_deal) return {};
  if (r.hubspot_task_id) {
    const d = a.details as TaskDetails;
    return { task: { id: String(r.hubspot_task_id), stored: { hs_task_subject: d.title, hs_task_status: "NOT_STARTED", hs_timestamp: `${d.due_date}T12:00:00.000Z` } } };
  }
  if (r.hubspot_deal_id) return { deal: { id: String(r.hubspot_deal_id), stored: { dealname: (a.details as RenewalDealDetails).deal_name } } };
  return null;
}

/** Undoes what `left` holds, removing each part once it's done. Throws if a step fails; undone and skipped say how far it got. */
async function undoChanges(db: ActionDb, left: UndoRecord, save: () => Promise<void>, undone: UndoItem[], skipped: UndoItem[]): Promise<void> {
  if (left.leads?.length) {
    const { previous_adr_id: previous, new_adr_id: current } = left.leads[0];
    const owners = await db.leadOwners(left.leads.map((l) => l.id));
    const back = left.leads.filter((l) => owners.get(l.id) === current).map((l) => l.id);
    // Enrollments first: they follow the lead, so they're only touched while the lead is still where the approval put it.
    const saved = (left.enrollments ?? []).filter((e) => back.includes(e.lead_id)).map((e) => e.id);
    const still = new Set((await db.enrollments(back, current)).map((e) => e.id));
    const enrollments = saved.filter((id) => still.has(id));
    await db.setEnrollmentAdr(enrollments, previous);
    undone.push(...enrollments.map((id): UndoItem => ({ kind: "sequence enrollment", id })));
    skipped.push(...(left.enrollments ?? []).filter((e) => !enrollments.includes(e.id)).map((e): UndoItem => ({ kind: "sequence enrollment", id: e.id, note: "changed since" })));
    left.enrollments = [];
    await save();
    await db.setLeadOwner(back, previous);
    undone.push(...back.map((id): UndoItem => ({ kind: "lead", id })));
    for (const l of left.leads) {
      if (back.includes(l.id)) continue;
      const note = !owners.has(l.id) ? "no longer exists" : owners.get(l.id) === previous ? "already back with its previous owner" : "changed hands since";
      skipped.push({ kind: "lead", id: l.id, note });
    }
    // A lead someone else has moved keeps its HubSpot contact as it is, too.
    const ours = new Set(left.leads.filter((l) => owners.has(l.id) && [current, previous].includes(owners.get(l.id)!)).map((l) => l.id));
    skipped.push(...(left.contacts ?? []).filter((c) => !ours.has(c.lead_id)).map((c): UndoItem => ({ kind: "HubSpot contact", id: c.id, note: "its lead changed hands since" })));
    left.contacts = left.contacts?.filter((c) => ours.has(c.lead_id));
    left.leads = [];
    await save();
  }
  if (left.contacts?.length) {
    const now = new Map((await db.readLeadContacts(left.contacts.map((c) => c.lead_id))).map((c) => [c.contactId, c.properties]));
    const untouched = left.contacts.filter((c) => now.has(c.id) && sameFields(now.get(c.id)!, c.after));
    const others = left.contacts.filter((c) => !untouched.includes(c));
    const r = await db.updateContacts(untouched.map((c) => ({ contactId: c.id, properties: Object.fromEntries(Object.entries(c.before).map(([k, v]) => [k, v ?? ""])) })));
    undone.push(...r.updated.map((id): UndoItem => ({ kind: "HubSpot contact", id })));
    skipped.push(...others.map((c): UndoItem => ({ kind: "HubSpot contact", id: c.id, note: now.has(c.id) ? "changed in HubSpot since" : "no longer in HubSpot" })));
    left.contacts = untouched.filter((c) => !r.updated.includes(c.id));
    await save();
    if (r.error) throw new Error(r.error);
  }
  if (left.sequence) {
    const q = left.sequence;
    const now = await db.sequence(q.id);
    if (now?.status === "paused" && now.pausedAt && Date.parse(now.pausedAt) === Date.parse(q.paused_at)) {
      await db.setSequenceStatus(q.id, q.previous_status, null);
      undone.push({ kind: "sequence", id: q.id, note: `${q.previous_status} again` });
    } else skipped.push({ kind: "sequence", id: q.id, note: now ? "changed since" : "no longer exists" });
    delete left.sequence;
    await save();
  }
  for (const [key, object, kind] of [["task", "tasks", "HubSpot task"], ["deal", "deals", "HubSpot deal"]] as const) {
    const created = left[key];
    if (!created) continue;
    const now = await db.readCreatedRecord(object, created.id);
    if (now === null) undone.push({ kind, id: created.id, note: "was already gone" });
    else if (created.stored && !sameFields(now, created.stored)) skipped.push({ kind, id: created.id, note: "edited in HubSpot since, so it was left there" });
    else {
      await db.deleteCreatedRecord(object, created.id);
      undone.push({ kind, id: created.id, note: "deleted" });
    }
    delete left[key];
    await save();
  }
}

async function undoApproval(db: ActionDb, a: AgentActionView, by: { id: string | null; name: string }): Promise<DecisionResult & { log?: RevertLog }> {
  if (a.status !== "approved" || a.outcome === "reverted" || !a.decidedAt) return { ok: false, error: "Only an approved action can be reverted." };
  if (a.outcome === null && Date.now() - Date.parse(a.decidedAt) < STILL_RUNNING_MS) return { ok: false, error: "This approval is still running. Try again in a couple of minutes." };
  const left = undoRecord(a);
  if (!left) return { ok: false, error: "This approval has no record of what it changed, so it can't be reverted." };

  const approvalResult: Result = { ...a.result };
  delete approvalResult.history;
  const history = revertHistory(a);
  const undone: UndoItem[] = [];
  const skipped: UndoItem[] = [];
  const log = (error?: string): RevertLog => ({
    event: "revert", by: by.id, by_name: by.name, at: nowIso(), complete: !error, undone, skipped, ...(error ? { error } : {}),
    approval: { by: a.decidedBy, by_name: a.decidedByName, at: a.decidedAt, outcome: a.outcome, result: approvalResult },
  });
  const save = (h = history) => db.saveResult(a.id, a.decidedAt!, { ...approvalResult, undo: left, ...(h.length ? { history: h } : {}) });
  try {
    await undoChanges(db, left, save, undone, skipped);
  } catch (e) {
    const entry = log(message(e));
    await save([...history, entry]);
    return { ok: false, error: `Not fully reverted: ${message(e)} Press Revert again to finish.`, action: (await db.getAction(a.id)) ?? undefined, log: entry };
  }
  const entry = log();
  if (!(await db.reopen(a.id, a.decidedAt, { history: [...history, entry] }))) return { ok: false, error: "Someone else reverted this one at the same time. Reload the page." };
  return { ok: true, action: (await db.getAction(a.id))!, log: entry };
}

/** Undoes one approval, finished or partly failed, and puts the action back to "proposed". */
export async function revertAction(db: ActionDb, id: string, deciderId: string): Promise<DecisionResult> {
  const who = await db.teamMember(deciderId);
  if (!who) return { ok: false, error: "Pick who is deciding." };
  const a = await db.getAction(id);
  if (!a) return { ok: false, error: "That proposal doesn't exist." };
  const r = await undoApproval(db, a, who);
  return r.ok ? { ok: true, action: r.action } : { ok: false, error: r.error, action: r.action };
}

export type RevertLine = { id: string; type: string; status: "reverted" | "failed"; note: string };

const listItems = (items: UndoItem[]) => items.map((i) => `${i.kind} ${i.id}${i.note ? ` (${i.note})` : ""}`).join(", ");

/** Reverts every approved action of both agents, newest first (npm run agent:reset), the same way as the card's button. */
export async function revertApprovedActions(db: ActionDb): Promise<RevertLine[]> {
  const out: RevertLine[] = [];
  for (const a of await db.approvedActions()) {
    const r = await undoApproval(db, a, { id: null, name: "npm run agent:reset" });
    const did = r.log ? `Undone: ${listItems(r.log.undone) || "nothing"}.${r.log.skipped.length ? ` Skipped: ${listItems(r.log.skipped)}.` : ""}` : "";
    out.push({ id: a.id, type: a.type, status: r.ok ? "reverted" : "failed", note: r.ok ? did : `${r.error} ${did}`.trim() });
  }
  return out;
}
