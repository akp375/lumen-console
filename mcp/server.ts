/**
 * Lumen MCP server (read-only) for Cockpit, built for Lumen AI.
 *
 *   npm run mcp     starts it on stdio (an MCP client such as Claude Code launches it via .mcp.json)
 *
 * Tools are thin wrappers around loaders in src/lib/metrics.ts; the ADR tools reuse the ADR Hygiene
 * Agent's read-only tools (src/lib/pipeline-agent.ts). No new math, no writes
 * to Supabase or HubSpot, no LLM calls. stdout carries MCP messages only; logs go to stderr.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Anything that tries to log to stdout would corrupt the MCP stream: send it to stderr.
console.log = console.error;
console.info = console.error;

// Load .env.local from the project folder, wherever the server is started from.
process.loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../.env.local"));

const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = await import("zod");
const { AS_OF_DATE } = await import("../src/lib/as-of-date.ts");
const { getAccountPageData, getHealth, getRenewalDeals, getRenewalRisk, loadAdrInputs } = await import("../src/lib/metrics.ts");
const { AGENT_TOOLS, runReadTool } = await import("../src/lib/pipeline-agent.ts");

const TIERS = ["enterprise", "mid-market", "SMB"] as const;
const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

const server = new McpServer({ name: "lumen", version: "0.1.0" });

server.registerTool(
  "get_renewal_risk",
  {
    description:
      "Renewal risk for Lumen AI customers renewing inside their segment window (read-only). Returns High and Medium accounts with " +
      "their reasons and drivers (health score, margin, sponsor, downsell, NPS), the CSM, and contracts renewing with no open renewal deal.",
    inputSchema: { tier: z.enum(TIERS).optional().describe("Only this segment: enterprise, mid-market or SMB") },
  },
  async ({ tier }) => {
    const [risk, deals, health] = await Promise.all([getRenewalRisk(AS_OF_DATE), getRenewalDeals(AS_OF_DATE), getHealth(AS_OF_DATE)]);
    const csm = new Map(health.rows.map((r) => [r.accountId, r.csm]));
    const inTier = (segment: string) => !tier || segment === tier;
    const rows = risk.rows.filter((r) => inTier(r.segment));
    return json({
      asOf: AS_OF_DATE,
      tier: tier ?? "all",
      byLevel: tier
        ? Object.fromEntries((["High", "Medium"] as const).map((l) => [l, { count: rows.filter((r) => r.level === l).length }]))
        : risk.byLevel,
      accounts: rows.map((r) => ({
        accountId: r.accountId,
        name: r.name,
        segment: r.segment,
        level: r.level,
        reasons: r.reasons,
        arr: r.arr,
        renewalDate: r.renewalDate,
        daysToRenewal: r.daysToRenewal,
        owner: r.owner,
        csm: csm.get(r.accountId) ?? null,
        healthScore: r.healthScore,
        healthChange: r.healthChange,
        grossMargin: r.grossMargin,
        sponsorStatus: r.sponsorStatus,
        downsellArr: r.downsellArr,
        downsellShare: r.downsellShare,
        npsChange: r.npsChange,
        conditions: r.conditions,
      })),
      noRenewalDeal: deals.missingRenewalDeals.rows.filter((r) => inTier(r.segment)),
    });
  },
);

server.registerTool(
  "get_account_health",
  {
    description: "Health score, its drivers and renewal-risk detail for one Lumen AI customer, looked up by account name (read-only).",
    inputSchema: { account_name: z.string().min(1).describe("Account name, or a unique part of it") },
  },
  async ({ account_name }) => {
    const health = await getHealth(AS_OF_DATE);
    const q = account_name.trim().toLowerCase();
    const exact = health.rows.filter((r) => r.name.toLowerCase() === q);
    const matches = exact.length ? exact : health.rows.filter((r) => r.name.toLowerCase().includes(q));
    if (matches.length !== 1) {
      return json({ error: matches.length ? "More than one customer matches; be more specific." : "No customer matches that name.", matches: matches.map((r) => r.name) });
    }
    const page = await getAccountPageData(matches[0].accountId, AS_OF_DATE);
    return json({
      asOf: AS_OF_DATE,
      health: matches[0],
      executiveSponsor: page?.account.executiveSponsor ?? null,
      renewalRisk: page?.renewalRisk ?? null,
      renewalDealCoverage: page?.renewalDealCoverage ?? null,
    });
  },
);

// --- ADR tools: the ADR Hygiene Agent's own read-only tools, so the skill and the agent see the same data.
// propose_action is left out on purpose: nothing here records or executes anything.
const adrName = z.string().min(1);
const ADR_READ_TOOLS = {
  get_hygiene_summary: {},
  get_speed_to_lead: {},
  get_adr_capacity: {},
  get_sequence_stats: {},
  list_overdue_mqls: { adr: adrName.describe('The ADR\'s name or team id, or "Unassigned"') },
  list_unassigned_leads: { territory: adrName.describe("The ADR whose territory it is (name or team id)") },
  list_stale_qualifying: { adr: adrName.describe("The ADR's name or team id") },
};

for (const [name, inputSchema] of Object.entries(ADR_READ_TOOLS)) {
  const tool = AGENT_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`The ADR Hygiene Agent has no tool "${name}".`);
  server.registerTool(name, { description: `${tool.description} (read-only)`, inputSchema }, async (input: Record<string, unknown>) => {
    const inputs = await loadAdrInputs();
    // today is only used for proposals, which this server doesn't offer.
    const ctx = { inputs, asOf: AS_OF_DATE, today: AS_OF_DATE, seenLeads: new Set<string>(), seenSequences: new Set<string>() };
    return json({ asOf: AS_OF_DATE, ...(runReadTool(name, input, ctx).result as object) });
  });
}

await server.connect(new StdioServerTransport());
console.error("lumen MCP server running on stdio (read-only)");
