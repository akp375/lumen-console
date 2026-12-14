// npm run agent:reset: undoes the agents' approved actions so a demo can be rehearsed again.
//   - Reassigned leads go back to their previous ADR (and their sequence enrollments with them).
//   - Those leads' HubSpot contacts get their ADR owner and Unassigned / MQL past SLA flags back.
//   - Paused sequences go back to active.
//   - Those actions are marked "reverted" (the decision log stays: who approved, when).
//   - Renewal agent save-plan tasks are deleted in HubSpot (they sit in HubSpot's recycle bin for 90 days)
//     and marked "reverted". A task the agent reused rather than created is left in HubSpot. If a delete
//     fails, that action stays "done" so running this again retries it.
//   - Renewal agent renewal deals are marked "reverted", but the deal stays in HubSpot (delete it by hand).
// Left alone: rejected and waiting proposals, Pipeline agent HubSpot tasks (they stay in HubSpot and stay "done"),
// and everything else. No reseed needed. Add --dry-run to list what would change without changing it.
// Add --action <id> to revert only that one action (its full ID, as the dry run lists it); the rest are left alone.
//   npm run agent:reset -- --action 524991e9-176b-45a0-af25-9e1c16889816 --dry-run
import { revertApprovedActions, type ActionDb } from "../src/lib/agent-actions.ts";
import { supabaseActionDb } from "../src/lib/agent-db.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const actionAt = args.indexOf("--action");
const actionId = actionAt === -1 ? null : args[actionAt + 1];
if (actionAt !== -1 && (!actionId || actionId.startsWith("--"))) {
  console.error("--action needs an action ID, e.g. --action 524991e9-176b-45a0-af25-9e1c16889816 (run with --dry-run to list them).");
  process.exit(1);
}

// With --action, only that action is offered to the revert; every other done action is untouched.
const base: ActionDb = actionId
  ? {
      ...supabaseActionDb,
      doneActions: async () => {
        const all = await supabaseActionDb.doneActions();
        const one = all.filter((a) => a.id === actionId);
        if (one.length === 0) {
          console.error(`No approved, done action with ID ${actionId}. It may already be reverted, or not approved. Nothing changed.`);
          process.exit(1);
        }
        return one;
      },
    }
  : supabaseActionDb;

// In a dry run, every write is skipped and only the plan is printed.
const noWrites: ActionDb = {
  ...base,
  setOutcome: async () => {},
  setLeadOwner: async () => {},
  setEnrollmentAdr: async () => {},
  setSequenceStatus: async () => {},
  updateLeadContacts: async (ids) => ({ updated: ids.length, notInHubSpot: [] }),
  deleteHubSpotTask: async () => "deleted",
  createHubSpotTask: async () => {
    throw new Error("agent:reset never creates HubSpot tasks");
  },
  createHubSpotRenewalDeal: async () => {
    throw new Error("agent:reset never creates HubSpot deals");
  },
};

const lines = await revertApprovedActions(dryRun ? noWrites : base);
if (lines.length === 0) console.log("No approved agent actions to revert.");
for (const l of lines) console.log(`${l.status.padEnd(8)} ${l.type.padEnd(20)} ${l.id}  ${l.note}`);
const reverted = lines.filter((l) => l.status === "reverted").length;
console.log(
  dryRun
    ? `\nDry run: ${reverted} action(s) would be reverted. Nothing changed.`
    : actionId
      ? `\n${reverted} action(s) reverted (only ${actionId}; every other action was left alone).`
      : `\n${reverted} action(s) reverted. Renewal agent HubSpot tasks were deleted; renewal deals and Pipeline agent tasks are left in place.`,
);
