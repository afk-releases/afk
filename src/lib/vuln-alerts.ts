import { untriagedCriticals } from "./store/bound/vulnerabilities";
import { type InboxItem } from "./domain/activity";
import { VULN_CRITICAL_FALLBACK_MS, type VulnerabilityFinding } from "./domain/security-reviews";

/**
 * A CRITICAL the security lead has left untriaged for four hours, as a
 * platform alert in the Inbox (AFK-992): the role triages reachability and
 * noise, and this makes sure a CRITICAL reaches the user whatever it does.
 * It leaves the Inbox once the role triages it or a scan no longer reads it.
 */
export function vulnAlert(f: VulnerabilityFinding, productName: string): InboxItem {
  const fix = f.fixedVersion ? `Fixed in ${f.fixedVersion}.` : "No fixed version is published yet.";
  return {
    key: `alert:vuln-${f.id}`,
    kind: "alert",
    ref: null,
    title: `${f.advisory} in ${f.package} ${f.installedVersion} on ${productName}`,
    product: { id: f.productId, name: productName },
    client: null,
    from: { lead: "afk", trail: null },
    subject: `Critical vulnerability in ${f.package}`,
    snippet: `${f.advisory}, CRITICAL, in ${f.source}${f.target ? ` (${f.target})` : ""}. ${fix}`,
    count: 1,
    at: new Date(Date.parse(f.firstSeenAt) + VULN_CRITICAL_FALLBACK_MS).toISOString(),
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    alert: {
      id: `vuln-${f.id}`,
      body: [
        `The vulnerability monitor read ${f.advisory}, rated CRITICAL, in ${f.package} ${f.installedVersion} (${f.source}${f.target ? `, ${f.target}` : ""}). ${fix}`,
        `The security lead still had not triaged it ${Math.round(VULN_CRITICAL_FALLBACK_MS / 3_600_000)} hours after it was first seen, so afk put it here itself.`,
        "This leaves the Inbox once the security lead triages it, or once a scan no longer reads it.",
      ],
    },
  };
}

/** Every product's CRITICALs past the fallback, among the products the Inbox reads. */
export async function vulnAlerts(names: Map<string, string>, now: Date = new Date()): Promise<InboxItem[]> {
  const cutoff = new Date(now.getTime() - VULN_CRITICAL_FALLBACK_MS).toISOString();
  return (await untriagedCriticals(cutoff)).filter((f) => names.has(f.productId)).map((f) => vulnAlert(f, names.get(f.productId)!));
}
