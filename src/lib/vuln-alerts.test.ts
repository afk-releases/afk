import { describe, expect, it } from "vitest";
import { VULN_CRITICAL_FALLBACK_MS, type VulnerabilityFinding } from "./domain/security-reviews";
import { vulnAlert } from "./vuln-alerts";

const finding: VulnerabilityFinding = {
  id: 7,
  productId: "p1",
  source: "repo:app",
  advisory: "CVE-2026-0001",
  package: "left-pad",
  installedVersion: "1.0.0",
  fixedVersion: "1.0.1",
  severity: "CRITICAL",
  target: "pnpm-lock.yaml",
  firstSeenAt: "2026-10-30T08:12:44.123Z",
  lastSeenAt: "2026-10-30T09:12:44.123Z",
  resolvedAt: null,
  wokenAt: null,
  triage: null,
  triageNote: null,
  triagedAt: null,
};

// Words built on the server name a duration, never a moment: the server's
// zone isn't the reader's (the UX standard's "Dates are afk's own", AFK-4389).
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const CLOCK = /\d{1,2}:\d{2}/;

describe("a CRITICAL's Inbox alert", () => {
  it("names no moment in any words it shows", () => {
    const item = vulnAlert(finding, "Shop");
    const words = [item.title, item.subject, item.snippet, ...item.alert!.body];
    for (const w of words) {
      expect(w).not.toMatch(ISO);
      expect(w).not.toMatch(CLOCK);
    }
  });

  it("says how long it went untriaged, and reads otherwise as it always has", () => {
    const item = vulnAlert(finding, "Shop");
    expect(item).toMatchObject({
      kind: "alert",
      from: { lead: "afk", trail: null },
      title: "CVE-2026-0001 in left-pad 1.0.0 on Shop",
      subject: "Critical vulnerability in left-pad",
      snippet: "CVE-2026-0001, CRITICAL, in repo:app (pnpm-lock.yaml). Fixed in 1.0.1.",
      at: new Date(Date.parse(finding.firstSeenAt) + VULN_CRITICAL_FALLBACK_MS).toISOString(),
    });
    expect(item.alert!.body).toEqual([
      "The vulnerability monitor read CVE-2026-0001, rated CRITICAL, in left-pad 1.0.0 (repo:app, pnpm-lock.yaml). Fixed in 1.0.1.",
      "The security lead still had not triaged it 4 hours after it was first seen, so afk put it here itself.",
      "This leaves the Inbox once the security lead triages it, or once a scan no longer reads it.",
    ]);
  });
});
