// @vitest-environment jsdom
//
// AFK-11279: the tile, sparkline and section head every Metrics section
// draws with, accessible to axe (Q8).

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SectionHead, Tile } from "./MetricsTile";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("Metrics' tile", () => {
  it("names its section, gives the desk's and the phone's words, and stubs a week with nothing", async () => {
    const { container } = render(
      <>
        <SectionHead title="Fixture section" blurb="What the section shows." />
        <Tile
          label="Fixture figure"
          shortLabel="Figure"
          value="12"
          unit="things"
          spark={[null, 1, 2, 3, 4, 12]}
          delta={{ long: "Up 8 on last week", short: "Up 8" }}
          better={true}
          detail={{ long: "Twelve things this week.", short: "Twelve." }}
        />
      </>,
    );
    expect(screen.getByRole("heading", { level: 2, name: "Fixture section" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Fixture figure" })).toBeTruthy();
    expect(screen.getByText("Up 8 on last week").parentElement!.className).toContain("text-success");
    expect(screen.getByText("Twelve.").className).toContain("sm:hidden");
    // A week with nothing is a stub, never a bar of nought.
    expect(container.querySelectorAll(".bg-border")).toHaveLength(1);
    await expectAccessible(document.body, "MetricsTile");
  });
});
