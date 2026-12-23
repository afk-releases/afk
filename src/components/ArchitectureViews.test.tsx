// @vitest-environment jsdom
//
// AFK-2427, Q8. An Architecture change drawn: each changed view before and
// after, what changed in words and what shows it, the text folded beneath;
// and a baseline drawn with After alone.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ArchitectureChange, ArchitectureDrawing, TextFold } from "./ArchitectureViews";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const BEFORE = [
  "## Containers",
  "```mermaid",
  "C4Container",
  '  Container(server, "Server", "Next.js", "the back office")',
  '  ContainerDb(db, "Postgres", "Postgres", "sales")',
  "```",
  "| Alias | Name | What it is | Evidence |",
  "|---|---|---|---|",
  "| server | Server | The app | `image:app/Dockerfile` |",
].join("\n");
const AFTER = BEFORE.replace('  ContainerDb(db, "Postgres", "Postgres", "sales")', '  ContainerDb(db, "Postgres", "Postgres 18", "sales")\n  Container(site, "Website", "nginx", "static pages")\n  Rel(site, server, "sign-up")')
  .concat("\n| site | Website | Static pages | `image:app/site/Dockerfile` |");

describe("an Architecture change, drawn", () => {
  it("says what it adds and changes and what shows it, with a Before and After toggle, as accessible (Q8)", async () => {
    render(
      <>
        <ArchitectureChange before={BEFORE} after={AFTER} productName="Fixture shop" />
        <TextFold>
          <p>the text</p>
        </TextFold>
      </>,
    );
    expect(screen.getByText("Adds Website.")).toBeTruthy();
    expect(screen.getByText("Changes Postgres.")).toBeTruthy();
    expect(screen.getByText("Draws Website → Server (sign-up).")).toBeTruthy();
    expect(screen.getByText("Website:")).toBeTruthy();
    // AFK-3548: a change shows the After view's parts too, and its key is a key, outside the product it draws.
    expect(screen.getByText("What shows it exists")).toBeTruthy();
    expect(screen.getByText("Outside Fixture shop")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Diagram, after" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Before" }));
    expect(screen.getByRole("button", { name: "Before" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("The text, line by line")).toBeTruthy();
    await expectAccessible(document.body, "ArchitectureViews");
  });

  it("opens on Only what changed, with the view's name and how many parts it touches, and the switch puts the whole view back (AFK-14992)", async () => {
    render(<ArchitectureChange before={BEFORE} after={AFTER} productName="Fixture shop" />);
    const only = screen.getByRole("switch", { name: "Only what changed" });
    expect(only.getAttribute("aria-checked")).toBe("true");
    // One view changed, so no view switch: its name stands beside the switch.
    expect(screen.getByText("Containers")).toBeTruthy();
    // Website added, Postgres changed, and Server at the other end of the line it draws.
    expect(screen.getByText("The 3 parts this change touches, and the lines between them.")).toBeTruthy();
    await expectAccessible(document.body, "ArchitectureViews");
    fireEvent.click(only);
    expect(screen.getByRole("switch", { name: "Only what changed" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText(/this change touches/)).toBeNull();
  });

  it("counts a part the change removes, and a boundary that only holds a part not at all (AFK-14992)", () => {
    const boxed = (body: string[]) => ["## Containers", "```mermaid", "C4Container", '  System_Boundary(shop, "Fixture shop") {', ...body, "  }", "```"].join("\n");
    const was = boxed(['    Container(server, "Server", "Next.js", "the back office")', '    ContainerDb(db, "Postgres", "Postgres", "sales")']);
    render(<ArchitectureChange before={was} after={boxed(['    Container(server, "Server", "Next.js", "the back office")'])} productName="Fixture shop" />);
    expect(screen.getByText("The 1 part this change touches, and the lines between them.")).toBeTruthy();
  });

  it("offers no Only what changed where the change touches no part, as where it changes only the title (AFK-14992)", () => {
    const titled = BEFORE.replace("C4Container\n", "C4Container\n  title Fixture shop\n");
    render(<ArchitectureChange before={BEFORE} after={titled} />);
    expect(screen.getByRole("region", { name: "Diagram, after" })).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText(/this change touches/)).toBeNull();
  });

  it("draws a baseline's views with After alone, and its parts", async () => {
    render(<ArchitectureChange before={null} after={AFTER} />);
    expect(screen.queryByRole("button", { name: "Before" })).toBeNull();
    // A first drawing doesn't offer Only what changed (AFK-14992).
    expect(screen.queryByRole("switch")).toBeNull();
    // Nor does it say in words what it adds, though it shows what shows each part.
    expect(screen.queryByText("What changes")).toBeNull();
    expect(screen.getByText("What shows it")).toBeTruthy();
    expect(screen.getByText("What shows it exists")).toBeTruthy();
    await expectAccessible(document.body, "ArchitectureViews");
  });
});

const CONTEXT = ["## Context", "```mermaid", "C4Context", '  Person(owner, "Owner", "runs the shop")', '  System(shop, "Fixture shop", "sells things")', '  Rel(owner, shop, "sells through")', "```"].join("\n");

describe("the view switch", () => {
  it("wraps its views below sm, none narrower than its word, and stays one line from sm (AFK-8423, Q8)", async () => {
    render(<ArchitectureDrawing content={`${CONTEXT}\n\n${BEFORE}`} productName="Fixture shop" />);
    const group = screen.getByRole("group", { name: "Which view" });
    // A track that wraps, never equal shares that a word overruns.
    expect(group.className).toContain("flex-wrap");
    expect(group.className).toContain("sm:flex-nowrap");
    expect(group.className).not.toContain("auto-cols-fr");
    for (const name of ["Context", "Containers"]) {
      // Named with its count of parts, which every view switch on the page shows (AFK-14987).
      const button = screen.getByRole("button", { name: new RegExp(`^${name}\\s`) });
      // Grows from a 44pt basis below sm; no minimum width, so its word is its minimum.
      expect(button.className).toMatch(/(^| )grow( |$)/);
      expect(button.className).toContain("basis-11");
      expect(button.className).toContain("sm:basis-auto");
      expect(button.className).toContain("min-h-11");
      expect(button.className).not.toMatch(/(^| )min-w-/);
    }
    await expectAccessible(document.body, "ArchitectureViews");
  });
});
