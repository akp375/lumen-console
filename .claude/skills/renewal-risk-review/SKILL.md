---
name: renewal-risk-review
description: Reviews Lumen AI's at-risk renewals and drafts save plans for CSMs. Use when asked about renewal risk, at-risk renewals, or a renewal review.
version: 0.1.0
---

# Renewal risk review

Use the `lumen` MCP tools (`get_renewal_risk`, `get_account_health`). Never use shell commands, scripts or the database directly.

## Steps

1. **Get the data.** Call `get_renewal_risk`. If the user names a tier (enterprise, mid-market or SMB), pass it as `tier`.
2. **Explain each High-risk account** in plain words, one short paragraph each. Cover only the drivers that apply:
   - Health score: the score and how far it moved since last week.
   - Underwater margin: gross margin below 30%.
   - Sponsor gap: executive sponsor left, or never named.
   - Downsell: ARR on product lines whose adoption dropped, and its share.
   - NPS drop: how many points NPS fell since the previous survey.
   If you need more detail on one account, call `get_account_health` with its name.
3. **Flag accounts with no renewal deal** in a separate list (`noRenewalDeal`): account, renewal date, days left, ARR, owner.
4. **Draft a save plan** for each High-risk account: 2–3 lines, addressed to its CSM by name (use the owner if there is no CSM). Tie each action to a driver from step 2.
5. Close with a one-line summary: High and Medium counts, and the date the data is as of.

## Rules

- Read-only: never change data and never write to HubSpot. Save plans are drafts for a person to act on.
- Use only numbers returned by the tools. Do not estimate, round into new figures or add totals the tools did not give.
- If a tool returns an error or no accounts, say so plainly instead of guessing.
- Keep it short: headings, one paragraph per account, no tables wider than five columns.
