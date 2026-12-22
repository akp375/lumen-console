import { Suspense } from "react";
import type { Metadata } from "next";
import { connection } from "next/server";
import { headers } from "next/headers";
import { ADOPTION_DROP_BELOW, getRenewalDeals, getUpcomingRenewals, RENEWAL_RISK_RULES } from "@/lib/metrics";
import { PAGES, tabTitle } from "@/lib/pages";
import { segmentLabel } from "@/lib/format";
import { RenewalRiskPanel } from "@/components/RenewalRiskPanel";
import { PipelineAgentPanel } from "@/components/PipelineAgentPanel";
import { getAcceptance, getDeciders, getLatestAgentRun } from "@/lib/agent-db";
import { isLocalDev, LOCAL_ONLY_NOTE } from "@/lib/local-only";
import { RENEWAL_AGENT_GOAL, RENEWAL_AGENT_LIMITS } from "@/lib/renewal-agent-shared";
import { PageHeader } from "@/components/PageHeader";
import { SectionSkeleton } from "@/components/Skeleton";

export const metadata: Metadata = { title: tabTitle(PAGES.renewals.title) };

const R = RENEWAL_RISK_RULES;
const WINDOWS = Object.entries(R.windowDays)
  .map(([segment, days]) => `${segmentLabel(segment)} ${days} days`)
  .join(", ");
const RULES =
  `How levels work, for renewals inside the window: High = health below ${R.highHealthBelow}, or health ${R.highHealthBelow}–${R.mediumHealthBelow - 1} ` +
  `with underwater margin (below ${R.underwaterMarginBelow * 100}%), health down ${R.healthDropOf}+ points on last week, or ${R.downsellShareFrom * 100}%+ of ` +
  `contract ARR at downsell risk. Medium = health ${R.highHealthBelow}–${R.mediumHealthBelow - 1}, or health ${R.mediumHealthBelow}+ with underwater margin ` +
  `or any line at downsell risk (usage down more than ${Math.abs(ADOPTION_DROP_BELOW * 100)}%, last 30 days vs prior 30), or NPS down ` +
  `${R.npsDropOf}+ points since the previous survey. Enterprise and mid-market with no executive sponsor, or one who left: ` +
  `Medium on its own, High when health is below ${R.mediumHealthBelow}. Otherwise NPS and usage count inside the health score.`;

export default function RenewalsPage() {
  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
      <Suspense fallback={<Loading />}>
        <RenewalsContent />
      </Suspense>
    </main>
  );
}

// Reads live data on each request (server-side only).
async function RenewalsContent() {
  await connection();
  const [upcoming, renewalDeals, agent, deciders] = await Promise.all([getUpcomingRenewals(), getRenewalDeals(), getLatestAgentRun("renewal"), getDeciders("renewal")]);
  const acceptance = agent.missingMigration ? { approved: 0, rejected: 0, waiting: 0, rate: null } : await getAcceptance("renewal");
  const canDecide = isLocalDev((await headers()).get("host"));
  return (
    <RenewalRiskPanel
      windows={WINDOWS}
      rules={RULES}
      upcoming={upcoming}
      renewalDeals={renewalDeals}
      adoptionDropPct={Math.abs(ADOPTION_DROP_BELOW * 100)}
      agent={
        <PipelineAgentPanel
          agent="renewal"
          title="Renewal Risk Agent"
          endpoint="/api/renewal-agent"
          migration="supabase/migrations/20261207000000_renewal_agent.sql"
          info={`Claude Sonnet investigates this quarter's at-risk renewals with read-only tools (up to ${RENEWAL_AGENT_LIMITS.maxToolCalls} calls), then proposes up to ${RENEWAL_AGENT_LIMITS.maxProposals} save actions. Nothing changes until someone approves a proposal.`}
          initial={agent.run}
          acceptance={acceptance}
          deciders={deciders}
          canDecide={canDecide}
          unavailableNote={LOCAL_ONLY_NOTE}
          missingMigration={agent.missingMigration}
          goal={RENEWAL_AGENT_GOAL}
        />
      }
    />
  );
}

function Loading() {
  return (
    <>
      <PageHeader title={PAGES.renewals.title} description={PAGES.renewals.description} />
      <div className="space-y-8">
        <SectionSkeleton columns={4} rows={2} />
        <SectionSkeleton columns={4} rows={10} />
        <SectionSkeleton columns={4} rows={10} />
      </div>
    </>
  );
}
