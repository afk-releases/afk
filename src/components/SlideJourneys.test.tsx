// @vitest-environment jsdom
//
// AFK-12525. The journeys a milestone brings, as a roadmap slide draws them:
// each with who does it and why, a ref as a link where it has one, and New
// or Changed, or the line a milestone that brings none shows.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import SlideJourneys from "./SlideJourneys";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("SlideJourneys", () => {
  it("reads as accessible to axe, naming each journey's people, mark and ref (Q8)", async () => {
    render(
      <SlideJourneys
        journeys={[
          { title: "A member books a class and pays", roles: ["Member"], why: "A class fills without a phone call." },
          { ref: "FIX-205", title: "A studio owner takes a first booking", roles: ["Studio owner", "Member", "Instructor"], why: "The first booking.", changed: true },
          { ref: "FIX-206", title: "A studio owner sees the takings", roles: ["Studio owner"], why: "The money, without asking." },
        ]}
      />,
    );
    const part = screen.getByRole("region", { name: "Journeys it brings" });
    expect(part.textContent).toContain("3");
    const [added, changed, kept] = within(part).getAllByRole("listitem");
    expect(within(added).getByText("New")).toBeTruthy();
    expect(added.textContent).toContain("Who: Member. A class fills without a phone call.");
    expect(within(changed).getByText("Changed")).toBeTruthy();
    expect(changed.textContent).toContain("Who: Studio owner with Member and Instructor. The first booking.");
    expect(within(kept).queryByText("New")).toBeNull();
    expect(within(kept).queryByText("Changed")).toBeNull();
    expect(within(kept).getByRole("link", { name: /FIX-206/ }).getAttribute("href")).toBe("/todos/FIX-206");
    await expectAccessible(document.body, "SlideJourneys");
  });

  it("says a milestone that brings none, and where any later one comes from", () => {
    render(<SlideJourneys journeys={[]} />);
    screen.getByText("No journey comes with this milestone. Any it gains later come to you on What to place next, or at a kick-off you hold.");
    expect(screen.queryByRole("list")).toBeNull();
  });
});
