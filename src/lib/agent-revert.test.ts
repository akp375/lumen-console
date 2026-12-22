// Tests for undoing approvals (agent-actions.ts) for both agents: the card's Revert button and npm run
// agent:reset. An in-memory Cockpit database and HubSpot stand in for the real ones: nothing leaves this process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { approveAction, rejectAction, revertAction, revertApprovedActions, type ActionDb } from "./agent-actions.ts";
import { revertHistory, type ActionDetails, type ActionType, type AgentActionView, type UndoRecord } from "./pipeline-agent-shared.ts";

type Props = Record<string, string | null>;
const ON = "22 Dec 2026";

function fakeWorld(actions: AgentActionView[]) {
  const w = {
    actions: new Map(actions.map((a) => [a.id, structuredClone(a)])),
    leads: new Map<string, string | null>([["L1", "d1"], ["L2", "d1"]]),
    enrollments: new Map([["en1", { lead: "L1", adr: "d1" as string | null }], ["en2", { lead: "L2", adr: "d1" as string | null }]]),
    contacts: new Map<string, { lead: string; props: Props }>([
      ["c1", { lead: "L1", props: { lumen_adr_owner: "Ada", lumen_mql_past_sla: "true", lumen_unassigned: null } }],
      ["c2", { lead: "L2", props: { lumen_adr_owner: "Ada", lumen_mql_past_sla: "false", lumen_unassigned: "false" } }],
    ]),
    sequence: { status: "active" as "active" | "paused", pausedAt: null as string | null },
    tasks: new Map<string, Props>(),
    deals: new Map<string, Props>(),
    openTask: null as string | null,
    openDeal: null as string | null,
    /** Name of the db call that should fail, once set. */
    fail: null as keyof ActionDb | null,
    /** updateContacts updates only this many, then reports an error. */
    contactLimit: Infinity,
    deleted: [] as string[],
  };
  const names: Record<string, string> = { d1: "Ada", d2: "Dan" };
  let next = 1;
  const records = (o: "tasks" | "deals") => w[o];
  const real: ActionDb = {
    getAction: async (id) => (w.actions.has(id) ? structuredClone(w.actions.get(id)!) : null),
    decide: async (id, d) => {
      const a = w.actions.get(id)!;
      if (a.status !== "proposed") return false;
      Object.assign(a, { status: d.status, decidedBy: d.decidedBy, decidedByName: "Mia Cole", decidedAt: d.decidedAt });
      return true;
    },
    setOutcome: async (id, o) => void Object.assign(w.actions.get(id)!, structuredClone(o)),
    saveResult: async (id, at, result) => {
      const a = w.actions.get(id)!;
      if (a.status === "approved" && a.decidedAt === at) a.result = structuredClone(result);
    },
    reopen: async (id, at, result) => {
      const a = w.actions.get(id)!;
      if (a.status !== "approved" || a.decidedAt !== at) return false;
      Object.assign(a, { status: "proposed", decidedBy: null, decidedByName: null, decidedAt: null, outcome: null, result: structuredClone(result) });
      return true;
    },
    teamMember: async (id) => (id === "m1" ? { id, name: "Mia Cole" } : null),
    leadOwners: async (ids) => new Map(ids.filter((i) => w.leads.has(i)).map((i) => [i, w.leads.get(i)!])),
    setLeadOwner: async (ids, adr) => ids.forEach((i) => w.leads.set(i, adr)),
    enrollments: async (ids, adr) => [...w.enrollments].filter(([, e]) => ids.includes(e.lead) && e.adr === adr).map(([id, e]) => ({ id, leadId: e.lead })),
    setEnrollmentAdr: async (ids, adr) => ids.forEach((i) => (w.enrollments.get(i)!.adr = adr)),
    sequence: async () => ({ ...w.sequence }),
    setSequenceStatus: async (_id, status, pausedAt) => void (w.sequence = { status, pausedAt }),
    findOpenHubSpotTask: async () => (w.openTask ? { taskId: w.openTask, hubspotRecordId: "r", hubspotCompanyId: "co" } : null),
    createHubSpotTask: async (t) => {
      const taskId = `task${next++}`;
      w.tasks.set(taskId, { hs_task_subject: t.title, hs_task_body: t.body, hs_task_status: "NOT_STARTED", hs_timestamp: `${t.dueDate}T12:00:00Z` });
      return { taskId, hubspotRecordId: "r", hubspotCompanyId: "co" };
    },
    findOpenRenewalDeal: async () => (w.openDeal ? { dealId: w.openDeal, hubspotCompanyId: "co" } : null),
    createHubSpotRenewalDeal: async (t) => {
      const dealId = `deal${next++}`;
      w.deals.set(dealId, { dealname: t.name, amount: String(t.amount), dealstage: "discovery" });
      return { dealId, hubspotCompanyId: "co" };
    },
    readCreatedRecord: async (o, id) => (records(o).has(id) ? { ...records(o).get(id)! } : null),
    deleteCreatedRecord: async (o, id) => {
      records(o).delete(id);
      w.deleted.push(id);
    },
    leadOwnershipProperties: async (ids) => new Map(ids.map((i) => [i, { lumen_adr_owner: names[w.leads.get(i) ?? ""] ?? "", lumen_mql_past_sla: "false", lumen_unassigned: "false" }])),
    readLeadContacts: async (ids) => [...w.contacts].filter(([, c]) => ids.includes(c.lead)).map(([contactId, c]) => ({ contactId, leadId: c.lead, properties: { ...c.props } })),
    updateContacts: async (cs) => {
      const done = cs.slice(0, w.contactLimit);
      for (const c of done) Object.assign(w.contacts.get(c.contactId)!.props, c.properties);
      return { updated: done.map((c) => c.contactId), error: done.length < cs.length ? "HubSpot reported 1 error(s)" : null };
    },
    approvedActions: async () => structuredClone([...w.actions.values()].filter((a) => a.status === "approved" && a.outcome !== "reverted").reverse()),
  };
  const db = new Proxy(real, {
    get: (target, name: keyof ActionDb) =>
      w.fail === name
        ? async () => {
            throw new Error(`${name} is down`);
          }
        : target[name],
  });
  return { w, db };
}

const action = (id: string, type: ActionType, details: ActionDetails): AgentActionView => ({ id, runId: "run1", type, details, reason: "Why.", status: "proposed", decidedBy: null, decidedByName: null, decidedAt: null, outcome: null, result: null });
const REASSIGN = action("reassign", "reassign_leads", { from_adr_id: "d1", from_adr: "Ada", to_adr_id: "d2", to_adr: "Dan", leads: [{ id: "L1", contact: "One", account: "Alpha" }, { id: "L2", contact: "Two", account: "Alpha" }] });
const PAUSE = action("pause", "pause_sequence", { sequence_id: "S1", sequence: "Bought list" });
const taskDetails = { object: "company" as const, record_id: "A1", record: "Acme", account_id: "A1", title: "Call Acme", due_date: "2099-01-01" };
const ADR_TASK = action("adr_task", "create_hubspot_task", taskDetails);
const RENEWAL_TASK = action("renewal_task", "create_hubspot_task", { ...taskDetails, agent: "renewal", csm: "Cara Diaz", email_draft: "Hi there,\nCould we talk?" });
const DEAL = action("deal", "create_renewal_deal", { account_id: "A1", account: "Acme", contract_id: "C1", deal_name: "Acme – Renewal", amount: 120000, close_date: "2026-12-20", pipeline: "Renewals & expansion", stage: "Discovery", csm: "Cara Diaz" });
const ALL = [REASSIGN, PAUSE, ADR_TASK, RENEWAL_TASK, DEAL];

const approve = (db: ActionDb, id: string) => approveAction(db, id, "m1", ON);
const snapshot = (w: ReturnType<typeof fakeWorld>["w"]) =>
  structuredClone({ leads: w.leads, enrollments: w.enrollments, contacts: new Map([...w.contacts].map(([k, c]) => [k, Object.fromEntries(Object.entries(c.props).map(([f, v]) => [f, v ?? ""]))])), sequence: w.sequence, tasks: w.tasks, deals: w.deals });

for (const a of ALL) {
  test(`Revert ${a.id}: approve, revert, approve and revert again; everything ends as it started`, async () => {
    const { w, db } = fakeWorld([a]);
    const before = snapshot(w);
    for (const round of [1, 2]) {
      const ok = await approve(db, a.id);
      assert.ok(ok.ok && ok.action.outcome === "done");
      assert.notDeepEqual(snapshot(w), before);
      const r = await revertAction(db, a.id, "m1");
      assert.ok(r.ok);
      assert.deepEqual(snapshot(w), before);
      const now = w.actions.get(a.id)!;
      assert.deepEqual([now.status, now.decidedBy, now.decidedAt, now.outcome], ["proposed", null, null, null]);
      // The history keeps every round: who reverted, when, what was undone, and the approval itself.
      const log = revertHistory(now);
      assert.equal(log.length, round);
      assert.deepEqual([log[round - 1].by, log[round - 1].by_name, log[round - 1].complete, log[round - 1].skipped.length], ["m1", "Mia Cole", true, 0]);
      assert.ok(log[round - 1].undone.length > 0 && log[round - 1].at);
      assert.deepEqual([log[round - 1].approval.by, log[round - 1].approval.outcome], ["m1", "done"]);
    }
  });
}

test("Revert: a reverted proposal can be rejected, and the history stays", async () => {
  const { w, db } = fakeWorld([PAUSE]);
  await approve(db, "pause");
  await revertAction(db, "pause", "m1");
  assert.ok((await rejectAction(db, "pause", "m1")).ok);
  assert.equal(w.actions.get("pause")!.status, "rejected");
  assert.equal(revertHistory(w.actions.get("pause")!).length, 1);
});

test("Revert: a lead that changed hands since is left alone, with its enrollment and contact, and listed", async () => {
  const { w, db } = fakeWorld([REASSIGN]);
  await approve(db, "reassign");
  w.leads.set("L2", "d3");
  const r = await revertAction(db, "reassign", "m1");
  assert.ok(r.ok);
  assert.deepEqual([w.leads.get("L1"), w.leads.get("L2")], ["d1", "d3"]);
  assert.deepEqual([w.enrollments.get("en1")!.adr, w.enrollments.get("en2")!.adr], ["d1", "d2"]);
  assert.deepEqual([w.contacts.get("c1")!.props.lumen_adr_owner, w.contacts.get("c2")!.props.lumen_adr_owner], ["Ada", "Dan"]);
  assert.deepEqual(revertHistory(w.actions.get("reassign")!)[0].skipped.map((i) => i.id).sort(), ["L2", "c2", "en2"]);
});

test("Revert: a contact edited in HubSpot since is not overwritten", async () => {
  const { w, db } = fakeWorld([REASSIGN]);
  await approve(db, "reassign");
  w.contacts.get("c1")!.props.lumen_adr_owner = "Someone else";
  assert.ok((await revertAction(db, "reassign", "m1")).ok);
  assert.equal(w.contacts.get("c1")!.props.lumen_adr_owner, "Someone else");
  assert.equal(w.contacts.get("c2")!.props.lumen_adr_owner, "Ada");
  assert.equal(w.leads.get("L1"), "d1");
});

test("Revert: a sequence someone resumed, or paused again, since is left alone", async () => {
  for (const later of [{ status: "active" as const, pausedAt: null }, { status: "paused" as const, pausedAt: "2030-01-01T00:00:00Z" }]) {
    const { w, db } = fakeWorld([PAUSE]);
    await approve(db, "pause");
    w.sequence = { ...later };
    assert.ok((await revertAction(db, "pause", "m1")).ok);
    assert.deepEqual(w.sequence, later);
    assert.equal(revertHistory(w.actions.get("pause")!)[0].skipped.length, 1);
  }
});

test("Revert: a task or deal that's already gone counts as undone; one someone edited is left and listed", async () => {
  for (const [a, records, field] of [[ADR_TASK, "tasks", "hs_task_status"], [RENEWAL_TASK, "tasks", "hs_task_body"], [DEAL, "deals", "amount"]] as const) {
    const gone = fakeWorld([a]);
    await approve(gone.db, a.id);
    gone.w[records].clear();
    assert.ok((await revertAction(gone.db, a.id, "m1")).ok);
    assert.match(revertHistory(gone.w.actions.get(a.id)!)[0].undone[0].note!, /already gone/);

    const edited = fakeWorld([a]);
    await approve(edited.db, a.id);
    const [id, props] = [...edited.w[records]][0];
    props[field] = "changed by a person";
    assert.ok((await revertAction(edited.db, a.id, "m1")).ok);
    assert.ok(edited.w[records].has(id));
    assert.deepEqual(revertHistory(edited.w.actions.get(a.id)!)[0].skipped.map((i) => i.id), [id]);
  }
});

test("Revert: a HubSpot task or deal the approval reused is never deleted", async () => {
  const { w, db } = fakeWorld([ADR_TASK, DEAL]);
  w.openTask = "old_task";
  w.openDeal = "old_deal";
  for (const id of ["adr_task", "deal"]) {
    await approve(db, id);
    assert.ok((await revertAction(db, id, "m1")).ok);
  }
  assert.deepEqual(w.deleted, []);
});

test("Partly failed approval: what succeeded is on record, and Revert undoes just that", async () => {
  // Leads moved, then the enrollments fail.
  const { w, db } = fakeWorld([REASSIGN]);
  const before = snapshot(w);
  w.fail = "setEnrollmentAdr";
  const r = await approve(db, "reassign");
  assert.ok(r.ok && r.action.outcome === "failed");
  const undo = w.actions.get("reassign")!.result!.undo as UndoRecord;
  assert.deepEqual([undo.leads?.length, undo.enrollments, undo.contacts], [2, undefined, undefined]);
  w.fail = null;
  assert.ok((await revertAction(db, "reassign", "m1")).ok);
  assert.deepEqual(snapshot(w), before);

  // HubSpot updates one of two contacts: only that one is on record.
  const g = fakeWorld([REASSIGN]);
  const start = snapshot(g.w);
  g.w.contactLimit = 1;
  await approve(g.db, "reassign");
  assert.deepEqual((g.w.actions.get("reassign")!.result!.undo as UndoRecord).contacts?.map((c) => c.id), ["c1"]);
  g.w.contactLimit = Infinity;
  assert.ok((await revertAction(g.db, "reassign", "m1")).ok);
  assert.deepEqual(snapshot(g.w), start);
});

test("Approve: each change is saved before the next step, even if the server stops halfway", async () => {
  const { w, db } = fakeWorld([REASSIGN]);
  const seen: (number | undefined)[] = [];
  const spy = new Proxy(db, { get: (t, name: keyof ActionDb) => (name === "setEnrollmentAdr" ? async () => void seen.push((w.actions.get("reassign")!.result?.undo as UndoRecord)?.leads?.length) : t[name]) });
  await approve(spy, "reassign");
  assert.deepEqual(seen, [2]);
  // Stopped with no outcome: too recent to touch, then revertable.
  const a = w.actions.get("reassign")!;
  a.outcome = null;
  assert.equal((await revertAction(db, "reassign", "m1")).ok, false);
  a.decidedAt = "2026-12-01T00:00:00.000Z";
  assert.ok((await revertAction(db, "reassign", "m1")).ok);
  assert.equal(w.leads.get("L1"), "d1");
});

test("Revert that fails halfway: stays approved, logs what it did, and pressing it again finishes", async () => {
  const { w, db } = fakeWorld([REASSIGN]);
  const before = snapshot(w);
  await approve(db, "reassign");
  w.fail = "readLeadContacts"; // HubSpot goes down after Cockpit is restored
  const r = await revertAction(db, "reassign", "m1");
  assert.equal(r.ok, false);
  assert.equal(w.actions.get("reassign")!.status, "approved");
  assert.equal(w.leads.get("L1"), "d1");
  w.fail = null;
  assert.ok((await revertAction(db, "reassign", "m1")).ok);
  assert.deepEqual(snapshot(w), before);
  assert.deepEqual(revertHistory(w.actions.get("reassign")!).map((h) => h.complete), [false, true]);
});

test("Revert: needs a person, and only works on an approved action", async () => {
  const { w, db } = fakeWorld([PAUSE]);
  assert.equal((await revertAction(db, "pause", "m1")).ok, false); // still proposed
  await approve(db, "pause");
  assert.equal((await revertAction(db, "pause", "nobody")).ok, false);
  assert.equal(w.sequence.status, "paused");
});

test("Revert: an approval from before undo records deletes its task by the id saved then, unless it was edited", async () => {
  const old: AgentActionView = { ...ADR_TASK, status: "approved", decidedBy: "m1", decidedByName: "Mia Cole", decidedAt: "2026-12-01T00:00:00Z", outcome: "done", result: { hubspot_task_id: "t_old" } };
  for (const status of ["NOT_STARTED", "COMPLETED"]) {
    const { w, db } = fakeWorld([old]);
    w.tasks.set("t_old", { hs_task_subject: "Call Acme", hs_task_body: "…", hs_task_status: status, hs_timestamp: "2099-01-01T12:00:00Z" });
    assert.ok((await revertAction(db, "adr_task", "m1")).ok);
    assert.equal(w.tasks.has("t_old"), status === "COMPLETED");
  }
});

test("agent:reset: reverts every approved action of both agents the same way, and leaves waiting ones", async () => {
  const { w, db } = fakeWorld([...ALL, action("waiting", "pause_sequence", PAUSE.details)]);
  const before = snapshot(w);
  for (const a of ALL) await approve(db, a.id);
  const lines = await revertApprovedActions(db);
  assert.deepEqual(lines.map((l) => l.status), ALL.map(() => "reverted"));
  assert.deepEqual(snapshot(w), before);
  assert.ok([...w.actions.values()].every((a) => a.status === "proposed"));
  assert.equal(revertHistory(w.actions.get("deal")!)[0].by_name, "npm run agent:reset");
  assert.equal(w.actions.get("waiting")!.result, null);
});
