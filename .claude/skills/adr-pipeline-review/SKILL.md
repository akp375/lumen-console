---
name: adr-pipeline-review
description: Reviews Lumen AI's ADR pipeline for this week's biggest leaks and drafts fixes for the ADR manager. Use when asked about ADR hygiene, overdue MQLs, speed to lead, unassigned leads, stale Qualifying deals, sequence bounce rates, or an ADR pipeline review.
version: 0.1.0
---

# ADR pipeline review

Use the `lumen` MCP tools named below. Never use shell commands, scripts or the database directly.

## Steps

1. **Start broad.** Call `get_hygiene_summary`, `get_speed_to_lead`, `get_adr_capacity` and `get_sequence_stats`.
2. **Drill into the problems.** Only where step 1 shows one:
   - Overdue MQLs: `list_overdue_mqls` with the ADR's name, or "Unassigned".
   - Unassigned leads: `list_unassigned_leads` with the ADR whose territory it is.
   - Stale Qualifying deals: `list_stale_qualifying` with the ADR's name.
3. **Explain the 2 to 3 biggest leaks**, one short paragraph each: the numbers, who or where it affects, and the cause the data shows. If the data shows no cause, say so.
4. **Draft up to 3 fixes**, each tied to a leak from step 3 and the numbers behind it:
   - Reassign leads: only to an ADR with fewer open MQLs and fewer overdue MQLs in `get_adr_capacity`. List each lead's contact and account, at most 25 per fix.
   - Pause a sequence: only an active one with `bounce_alert` true. Then remove the bounced addresses and verify the rest before re-enrolling anyone. Never suggest moving its contacts into another sequence.
   - Follow-up task: for work a person must do, such as qualifying or closing out a stale Qualifying deal. Name the deal or account and who should do it.
5. Close with a one-line summary: the total hygiene issues, and the date the data is as of.

## Terms

- Qualifying: the meeting was held, but the deal is not yet qualified as an opportunity.
- Leads with no ADR are counted by territory. Write "in [name]'s territory", never as that ADR's leads.
- "This week" is the date range the tools return, not the real calendar week.

## Rules

- Read-only: never change data and never write to HubSpot. Fixes are drafts for the ADR manager to act on. To approve and carry out fixes in the app, use the ADR Alert Agent on Cockpit's ADR Insights page.
- Use only numbers returned by the tools. Do not estimate, round into new figures or add totals the tools did not give.
- Lists show at most 25 rows. If `total` is higher than `shown`, say so.
- If a tool returns an error or no records, say so plainly instead of guessing.
- Keep it short: headings, one paragraph per leak, no tables wider than five columns.
