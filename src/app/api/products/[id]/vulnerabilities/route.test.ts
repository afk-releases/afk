import { describe, expect, it } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { recordVulnerabilityScan, triageVulnerability } from "@/lib/store/bound/vulnerabilities";
import { VULNERABILITIES_SHOWN, type VulnerabilitiesCardView, type VulnerabilityFinding, type VulnerabilityScan } from "@/lib/domain/sessions";
import { forgetReads } from "@/lib/read-memo";
import { GET } from "./route";

const tag = () => Math.random().toString(36).slice(2);

const get = async (id: string, query = "") => {
  forgetReads();
  return (await GET(new Request(`http://x/api/products/${id}/vulnerabilities${query}`), { params: Promise.resolve({ id }) })).json();
};

const reading = (i: number, severity: "CRITICAL" | "HIGH" = "HIGH") => ({ advisory: `CVE-2026-${1000 + i}`, package: `lib-${i}`, installedVersion: "1.0.0", severity });

/**
 * The Security lead's card reads only what it draws (AFK-3567): the open
 * count, the worst few with the fields it shows, and the scans summed up,
 * naming at most `VULNERABILITIES_SHOWN` failed sources. A tab on the
 * release before asks with no `view=` and is sent the old shape, cut to a
 * page.
 */
describe("GET /api/products/[id]/vulnerabilities", () => {
  it("sends the card the open count, the worst few in its order, and the scans summed up", async () => {
    const p = await createProduct(`Vulns ${tag()}`);
    await recordVulnerabilityScan(p.id, "repo:app", { readings: Array.from({ length: 12 }, (_, i) => reading(i)) });
    const [critical] = await recordVulnerabilityScan(p.id, "image:web", { readings: [reading(99, "CRITICAL")] });
    await triageVulnerability(critical.id, "filed", null);
    for (let i = 0; i < VULNERABILITIES_SHOWN + 3; i++) await recordVulnerabilityScan(p.id, `repo:broken-${String(i).padStart(2, "0")}`, { error: "unreachable" });
    const card = (await get(p.id, "?view=card")) as VulnerabilitiesCardView;
    expect(card.open).toBe(13);
    expect(card.findings).toHaveLength(VULNERABILITIES_SHOWN);
    expect(card.findings[0]).toEqual({ id: critical.id, severity: "CRITICAL", package: "lib-99", installedVersion: "1.0.0", advisory: "CVE-2026-1099", source: "image:web", triage: "filed" });
    expect(card.scans).toMatchObject({ sources: 2 + VULNERABILITIES_SHOWN + 3, failed: VULNERABILITIES_SHOWN + 3 });
    expect(card.scans.failedSources).toEqual(Array.from({ length: VULNERABILITIES_SHOWN }, (_, i) => `repo:broken-${String(i).padStart(2, "0")}`));
    expect(card.scans.newest).not.toBeNull();
  });

  it("sends a product with nothing scanned none of either", async () => {
    const p = await createProduct(`Vulns ${tag()}`);
    expect(await get(p.id, "?view=card")).toEqual({ open: 0, findings: [], scans: { sources: 0, newest: null, failed: 0, failedSources: [] } });
  });

  it("sends a tab on the release before every finding's fields and every scan, every finding whole (AFK-8997)", async () => {
    const p = await createProduct(`Vulns ${tag()}`);
    await recordVulnerabilityScan(p.id, "repo:app", { readings: Array.from({ length: 205 }, (_, i) => reading(i)) });
    const whole = (await get(p.id)) as { findings: VulnerabilityFinding[]; scans: VulnerabilityScan[] };
    expect(whole.findings).toHaveLength(205);
    expect(whole.findings[0]).toMatchObject({ productId: p.id, firstSeenAt: expect.any(String), resolvedAt: null });
    expect(whole.scans).toEqual([expect.objectContaining({ source: "repo:app", ok: true, findings: 205 })]);
  });
});
