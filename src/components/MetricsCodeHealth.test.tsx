// @vitest-environment jsdom
//
// AFK-11279: Metrics' Code health section at a product that has adopted Code
// health, at one that hasn't, and at All, in the design's words, and
// accessible to axe (Q8).

import { cleanup, render, screen, within } from "@testing-library/react";
import { format } from "date-fns/format";
import { afterEach, describe, expect, it } from "vitest";
import type { MetricsScreen } from "@/lib/domain/chrome-status";
import type { CodeHealthMetrics } from "@/lib/domain/metrics-code-health";
import { adoptedProduct, allClients, notAdoptedProduct } from "@/lib/metrics-code-health.fixture";
import { CodeHealthSection } from "./MetricsCodeHealth";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const draw = (codeHealth: CodeHealthMetrics, kind: "product" | null) =>
  render(<CodeHealthSection screen={{ codeHealth, scope: kind && { kind, name: "Fixture" } } as MetricsScreen} />);
const tile = (label: string) => within(screen.getByRole("region", { name: label }));
const readOn = format(new Date("2027-01-07T03:00:00.000Z"), "EEE d MMM");

describe("Code health at a product that has adopted it", () => {
  it("shows the share against its target, set aside, refused and past a limit at main, anchored #code-health", async () => {
    const { container } = draw(adoptedProduct(), "product");
    expect(container.querySelector("#code-health")).toBeTruthy();
    expect(tile("Without a smell").getByText("99.6%")).toBeTruthy();
    expect(tile("Without a smell").getByText("Up 0.1 points on last week")).toBeTruthy();
    expect(tile("Without a smell").getByText("7,381 of 7,412 new or changed functions landed. The Quality register's target is 98%.")).toBeTruthy();
    expect(tile("Set aside with a reason").getByText("19")).toBeTruthy();
    expect(tile("Refused for code health").getByText("64 of 1,180 asks for a Verify: a function past a limit that no commit body explains.")).toBeTruthy();
    expect(tile("Past a limit at main").getByText("Down 143 on last week")).toBeTruthy();
    expect(tile("Past a limit at main").getByText(`Read ${readOn}, across 4,688 files and 113,902 functions.`)).toBeTruthy();
    expect(screen.getByText("This week 2 landings had no reading, and 14 changed files are in languages the reading doesn't measure. Neither counts as clean.")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Hotspots at main" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "By product" })).toBeNull();
    await expectAccessible(document.body, "MetricsCodeHealth");
  });

  it("leaves the change line out in the first week with a figure", () => {
    const s = adoptedProduct();
    draw({ ...s, weeks: s.weeks.slice(0, 2) }, "product");
    expect(tile("Without a smell").queryByText(/on last week/)).toBeNull();
    expect(tile("Past a limit at main").queryByText(/on last week/)).toBeNull();
  });
});

describe("Code health at a product that hasn't adopted it", () => {
  it("shows no target, a dash for refused, and 100% only where no function missed", async () => {
    draw(notAdoptedProduct(), "product");
    expect(tile("Without a smell").getByText("100%")).toBeTruthy();
    expect(tile("Without a smell").getByText("225 of 225 new or changed functions landed. The product's Quality register sets no Code health target.")).toBeTruthy();
    expect(tile("Refused for code health").getByText("—")).toBeTruthy();
    expect(tile("Refused for code health").getByText("Nothing refuses a function past a limit here: this product's Verification standard has no Code health section.")).toBeTruthy();
    expect(tile("Set aside with a reason").getByText("Functions landed past a limit, with a reason in a commit body. None this week.")).toBeTruthy();
    expect(screen.getByText("No file past a limit changed in the last four weeks. 31 files past a limit sit untouched at main.")).toBeTruthy();
    await expectAccessible(document.body, "MetricsCodeHealth not adopted");
  });

  it("leaves the change line out in a week after one with nothing landed", () => {
    const s = notAdoptedProduct();
    draw({ ...s, weeks: s.weeks.slice(0, 5) }, "product");
    expect(tile("Without a smell").getByText("99.0%")).toBeTruthy();
    expect(tile("Without a smell").queryByText(/on last week/)).toBeNull();
  });
});

describe("Code health at All", () => {
  it("shows By product in the hotspots' place, and says which products' mains were read", async () => {
    draw(allClients(), null);
    expect(screen.queryByRole("region", { name: "Hotspots at main" })).toBeNull();
    expect(screen.getByRole("region", { name: "By product" })).toBeTruthy();
    expect(tile("Without a smell").getByText("7,381 of 7,412 new or changed functions landed, across 4 products. Each product's target is on its row.")).toBeTruthy();
    expect(tile("Refused for code health").getByText("64 of 1,180 asks for a Verify, in the 2 products that have adopted Code health.")).toBeTruthy();
    expect(tile("Past a limit at main").getByText(`Read by ${readOn}, in 3 of 4 products. Globex Portal's main wasn't read this week.`)).toBeTruthy();
    // The products read this week differ from last week's, so the tile at main draws no change line.
    expect(tile("Past a limit at main").queryByText(/on last week/)).toBeNull();
    await expectAccessible(document.body, "MetricsCodeHealth all");
  });
});
