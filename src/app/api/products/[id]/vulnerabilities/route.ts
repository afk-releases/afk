import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { listVulnerabilityFindings, listVulnerabilityScans, vulnerabilityScanSummary, worstVulnerabilityFindings } from "@/lib/store/bound/vulnerabilities";
import { VULNERABILITIES_SHOWN, type VulnerabilitiesCardView } from "@/lib/domain/security-reviews";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** The `view=` the Security lead's card asks with, for only what it draws (AFK-3567). */
const CARD = "card";

/**
 * What the security lead's vulnerability monitor found on this product
 * (AFK-992): its open findings, the worst first, and each source's last
 * scan — what the Security lead's page shows beside its sessions. With
 * `view=card`, how many are open, the worst few with what the card draws,
 * and the scans summed up (AFK-3567). The role reads every finding with
 * `read_vulnerabilities`.
 */
export const GET = readRoute(
  async (req: Request, { params }: Params) => {
    const { id } = await params;
    if (!(await getProduct(id))) return NextResponse.json({ error: "not found" }, { status: 404 });
    if (new URL(req.url).searchParams.get("view") === CARD) {
      const [{ open, findings }, scans] = await Promise.all([worstVulnerabilityFindings(id, VULNERABILITIES_SHOWN), vulnerabilityScanSummary(id, VULNERABILITIES_SHOWN)]);
      return NextResponse.json({ open, findings, scans } satisfies VulnerabilitiesCardView);
    }
    // Every open finding, uncut: a tab from before `view=card` counts what it is sent, so a cut told it a wrong count (AFK-8997).
    const [findings, scans] = await Promise.all([listVulnerabilityFindings(id), listVulnerabilityScans(id)]);
    return NextResponse.json({ findings, scans });
  },
  { memo: true },
);
