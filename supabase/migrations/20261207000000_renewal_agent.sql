-- Renewal agent: runs can belong to the Renewal agent, and it can propose a new renewal deal.
-- Additive only: two check constraints get one more allowed value each. No existing row changes.
-- Run in the Supabase SQL Editor of the Cockpit project (ID starts with htvo).

alter table agent_runs drop constraint if exists agent_runs_agent_check;
alter table agent_runs add constraint agent_runs_agent_check check (agent in ('pipeline', 'renewal'));

alter table agent_actions drop constraint if exists agent_actions_type_check;
alter table agent_actions add constraint agent_actions_type_check
  check (type in ('reassign_leads', 'pause_sequence', 'create_hubspot_task', 'create_renewal_deal'));

notify pgrst, 'reload schema';
