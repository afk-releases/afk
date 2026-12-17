// @vitest-environment jsdom
//
// AFK-2052, Q8. The security lead's vulnerability monitor, with open findings
// and a source whose scan failed, reads as accessible to axe. It draws only
// what its `view=card` answer sends (AFK-3567).

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VulnerabilitiesCardView, VulnerabilityCardFinding } from "@/lib/domain/security-reviews";
import { expectAccessible } from "./test-a11y";

const view: VulnerabilitiesCardView = { open: 0, findings: [], scans: { sources: 0, newest: null, failed: 0, failedSources: [], gone: 0, goneSources: [] } };
const asked: string[] = [];
vi.mock("@/lib/client-data", () => ({
  useDetail: (url: string) => {
    asked.push(url);
    return { data: view, refresh: () => {} };
  },
  mutate: async () => {},
}));

const { default: VulnerabilitiesCard } = await import("./VulnerabilitiesCard");

afterEach(cleanup);

const finding = (over: Partial<VulnerabilityCardFinding>): VulnerabilityCardFinding => ({
  id: 1,
  source: "repo:fixture-app",
  advisory: "GHSA-0000-0000-0001",
  package: "example-lib",
  installedVersion: "1.2.3",
  severity: "HIGH",
  triage: null,
  ...over,
});

describe("the Vulnerabilities card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    view.open = 10;
    view.findings = [
      finding({ id: 1, severity: "CRITICAL", triage: "filed" }),
      finding({ id: 2, advisory: "CVE-2026-0002", package: "other-lib", source: "image:fixture/web" }),
      ...Array.from({ length: 6 }, (_, i) => finding({ id: 10 + i, severity: "LOW", advisory: `CVE-2026-1${i}` })),
    ];
    view.scans = { sources: 2, newest: new Date(Date.now() - 3600_000).toISOString(), failed: 1, failedSources: ["image:fixture/web"], gone: 1, goneSources: ["image:fixture/old"] };
    render(<VulnerabilitiesCard productId="fixture-product" />);
    expect(asked.at(-1)).toBe("/api/products/fixture-product/vulnerabilities?view=card");
    expect(document.body.textContent).toContain("GHSA-0000-0000-0001");
    expect(document.body.textContent).toContain("10 open.");
    expect(document.body.textContent).toContain("and 2 more");
    expect(document.body.textContent).toContain("2 sources.");
    expect(document.body.textContent).toContain("1 source could not be scanned: image:fixture/web.");
    expect(document.body.textContent).toContain("1 source's image is gone from the registry: image:fixture/old.");
    await expectAccessible(document.body, "VulnerabilitiesCard");
  });

  it("names the failed sources it was sent, and says how many more failed", () => {
    view.open = 0;
    view.findings = [];
    view.scans = { sources: 30, newest: new Date().toISOString(), failed: 11, failedSources: Array.from({ length: 8 }, (_, i) => `repo:failed-${i}`), gone: 2, goneSources: [] };
    render(<VulnerabilitiesCard productId="fixture-product" />);
    expect(document.body.textContent).toContain("Nothing open at HIGH or above.");
    expect(document.body.textContent).toContain("11 sources could not be scanned: repo:failed-0,");
    expect(document.body.textContent).toContain("repo:failed-7, and 3 more.");
    expect(document.body.textContent).toContain("2 sources' images are gone from the registry.");
  });

  it("names the sources whose image is gone apart from the failed, and how many more (AFK-14347)", () => {
    view.scans = { sources: 12, newest: new Date().toISOString(), failed: 0, failedSources: [], gone: 10, goneSources: Array.from({ length: 8 }, (_, i) => `image:gone-${i}`) };
    render(<VulnerabilitiesCard productId="fixture-product" />);
    expect(document.body.textContent).not.toContain("could not be scanned");
    expect(document.body.textContent).toContain("10 sources' images are gone from the registry: image:gone-0,");
    expect(document.body.textContent).toContain("image:gone-7, and 2 more.");
  });
});
