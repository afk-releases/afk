// @vitest-environment jsdom
//
// AFK-1856. The Journeys page: rows grouped by the role each journey starts
// with, each a real link to its page, and the strip of roles filtering them.
// It reads as accessible to axe (Q8).

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JourneysPayload } from "@/lib/domain/journeys";
import { expectAccessible } from "./test-a11y";

const list: JourneysPayload = {
  productName: "fixture",
  productSlug: "fixture",
  journeys: [
    {
      ref: "FIX-10",
      title: "A guest orders and pays from their table",
      roles: ["Guest"],
      standing: { kind: "being_built" },
      inFlight: 1,
      retried: false,
      fix: null,
      lastChange: { ref: "FIX-11", title: "Build it", closedAt: null, inFlight: true },
      runsOn: ["Phone"],
      replayFailed: null,
    },
    {
      ref: "FIX-12",
      title: "Prices changed from a phone reach the till",
      roles: ["Manager", "Server"],
      standing: { kind: "accepted", at: "2026-10-21T08:00:00.000Z" },
      inFlight: 0,
      retried: true,
      fix: "FIX-15",
      lastChange: { ref: "FIX-13", title: "The band", closedAt: "2026-10-20T08:00:00.000Z", inFlight: false },
      runsOn: ["Phone", "Till"],
      replayFailed: null,
    },
    {
      ref: "FIX-14",
      title: "An old way to set the menu",
      roles: ["Manager"],
      standing: { kind: "retired", at: "2026-10-22T08:00:00.000Z" },
      inFlight: 0,
      retried: false,
      fix: null,
      lastChange: null,
      runsOn: [],
      replayFailed: null,
    },
  ],
};

let search = "";

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: list, missing: false, refresh: () => Promise.resolve() }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/p/fixture/journeys",
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));
vi.mock("./PageHeader", () => ({
  default: ({ title, meta }: { title: string; meta?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
    </header>
  ),
}));
afterEach(() => {
  cleanup();
  search = "";
});

const { default: JourneysView, JOURNEYS_FLOOR } = await import("./JourneysView");
const { RefPrefixProvider } = await import("./RefPrefixProvider");

describe("the Journeys page", () => {
  it("groups by the role each starts with, a retired journey last, each row a real link to its page", async () => {
    render(
      <RefPrefixProvider seed={["FIX"]}>
        <JourneysView productId="p1" />
      </RefPrefixProvider>,
    );
    const groups = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(groups).toEqual(["Guest 1", "Manager 2"]);
    const links = screen.getAllByRole("link").filter((a) => a.getAttribute("href")?.startsWith("/p/fixture/journeys/"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/p/fixture/journeys/FIX-10", "/p/fixture/journeys/FIX-12", "/p/fixture/journeys/FIX-14"]);
    // Each row's link is an anchor of its own over the row, named by its title (AFK-3575).
    for (const j of list.journeys) {
      const link = screen.getByRole("link", { name: j.title });
      expect(link.getAttribute("href")).toBe(`/p/fixture/journeys/${j.ref}`);
      expect(link.className).toContain("absolute inset-0");
    }
    expect(screen.getAllByText("with Server").length).toBe(1);
    expect(screen.getAllByText("builds it").length).toBe(1);
    // Passed on a retry, with the open todo that fixes it, opening that todo rather than the journey (AFK-3504).
    // On a phone it follows the standing, a pill in its sentence (AFK-3575); at a desk it is the last change, as
    // board 1 draws it.
    const pill = document.querySelector("a.ref-pill")!;
    expect(pill.getAttribute("href")).toBe("/todos/FIX-15");
    expect(pill.parentElement!.parentElement!.textContent).toBe("· passed on a retry, FIX-15 fixes it");
    expect(screen.getAllByText("· passed on a retry").length).toBe(1);
    expect(screen.getAllByText("fixes it").length).toBe(1);
    expect(screen.getAllByRole("link").filter((a) => a.getAttribute("href") === "/todos/FIX-15").length).toBe(2);
    // Each ref in a Last change cell is drawn over the row's link, so its box keeps 24px at desk rather than
    // dropping to its words, without moving them (AFK-7755). jsdom measures no box, so the classes stand for it.
    for (const href of ["/todos/FIX-11", "/todos/FIX-15"]) {
      const chip = screen.getAllByRole("link").find((a) => a.getAttribute("href") === href && !a.classList.contains("ref-pill"))!;
      expect(chip.className.split(" ")).toEqual(expect.arrayContaining(["inline-flex", "items-center", "lg:min-h-6", "lg:min-w-6", "lg:-my-1"]));
      expect(chip.className).not.toMatch(/lg:(inline|min-h-0|my-0)\b/);
    }
    await expectAccessible(document.body, "JourneysView");
  });

  it("says where a journey's newest replay failed, on its row and in the header (AFK-1867)", async () => {
    const before = list.journeys;
    list.journeys = before.map((j) => (j.ref === "FIX-12" ? { ...j, replayFailed: { place: "stg", step: 7 } } : j));
    try {
      render(
        <RefPrefixProvider seed={["FIX"]}>
          <JourneysView productId="p1" />
        </RefPrefixProvider>,
      );
      expect(screen.getAllByText("Failed on stg at step 7").length).toBe(2);
      expect(screen.getByText(/1 failed on stg/)).toBeTruthy();
      await expectAccessible(document.body, "JourneysView");
    } finally {
      list.journeys = before;
    }
  });

  it("filters by a role on the strip, counting the journeys that include each", () => {
    search = "role=Server";
    render(
      <RefPrefixProvider seed={["FIX"]}>
        <JourneysView productId="p1" />
      </RefPrefixProvider>,
    );
    const strip = screen.getByRole("group", { name: "Show journeys that include" });
    expect(within(strip).getAllByRole("button").map((b) => b.textContent)).toEqual(["All 3", "Manager 2", "Guest 1", "Server 1"]);
    expect(within(strip).getByRole("button", { name: "Server 1" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("A guest orders and pays from their table")).toBeNull();
    expect(screen.getByText("Prices changed from a phone reach the till")).toBeTruthy();
  });
});

describe("Journeys at a desk (AFK-14586)", () => {
  async function cssOf(classes: string[]): Promise<string> {
    const { compile } = await import("tailwindcss");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const theme = fs.readFileSync(path.join(process.cwd(), "node_modules/tailwindcss/index.css"), "utf8");
    return (await compile(theme.replace(/@import[^;]*;/g, ""), {})).build(classes);
  }
  const draw = () =>
    render(
      <RefPrefixProvider seed={["FIX"]}>
        <JourneysView productId="p1" />
      </RefPrefixProvider>,
    );
  /** A track's floor in px: a fixed width, or a `minmax`'s least, a rem at 16px. */
  const floorOf = (track: string) => {
    const least = /^minmax\(([^,]+),/.exec(track)?.[1] ?? track;
    const n = parseFloat(least);
    return least.endsWith("rem") ? n * 16 : n;
  };

  it("draws its grid only where the column keeps every track's floor, from the same tracks the grid uses", () => {
    draw();
    const head = screen.getByText("Runs on").parentElement!;
    const cols = [...head.classList].find((c) => c.includes("grid-cols-["))!;
    const tracks = /grid-cols-\[(.+)\]$/.exec(cols)![1].split("_");
    expect(tracks[0]).toBe("minmax(10rem,1fr)");
    // Three 16px gaps (`gap-x-4`) and 32px of padding (`px-4`).
    expect(tracks.reduce((sum, t) => sum + floorOf(t), 0) + 3 * 16 + 32).toBe(JOURNEYS_FLOOR);
    const at = `lg:@min-[${JOURNEYS_FLOOR}px]/journeys:`;
    expect([...head.classList]).toEqual(expect.arrayContaining(["hidden", `${at}grid`, `${at}grid-cols-[${tracks.join("_")}]`]));
    // Each row switches with the head: its desk cells drawn, and the standing under its title dropped, at that width alone.
    const row = screen.getByRole("link", { name: list.journeys[1].title }).closest("li")!;
    expect(row.className).toContain(`${at}grid-cols-[${tracks.join("_")}]`);
    expect(row.className).not.toMatch(/(^|\s)lg:(grid|block|flex|hidden|grid-cols-)/);
    const cells = [...row.children].filter((c) => c.tagName === "SPAN");
    expect(cells.map((c) => [...c.classList].filter((k) => k.startsWith("lg:")))).toEqual([[], [`${at}block`], [`${at}block`], [`${at}flex`]]);
    expect(cells[0].lastElementChild!.classList).toContain(`${at}hidden`);
    // The container sits inside the scroller, so a scrollbar counts; narrower, the list stands at `max-w-3xl`, centred.
    const box = head.parentElement!;
    expect(box.className.split(" ")).toEqual([`lg:@max-[${JOURNEYS_FLOOR}px]/journeys:mx-auto`, `lg:@max-[${JOURNEYS_FLOOR}px]/journeys:max-w-3xl`]);
    expect(box.parentElement!.className).toBe("@container/journeys");
    expect(box.parentElement!.parentElement!.getAttribute("aria-label")).toBe("Journeys by role");
  });

  it("compiles the switch as a container query on the column's own width, inside the desk breakpoint", async () => {
    const css = await cssOf(["@container/journeys", `lg:@min-[${JOURNEYS_FLOOR}px]/journeys:grid`, `lg:@max-[${JOURNEYS_FLOOR}px]/journeys:max-w-3xl`]);
    expect(css).toMatch(/container-type: inline-size;\s*container-name: journeys;/);
    expect(css).toMatch(/@media \(width >= 64rem\) \{[\s\S]*@container journeys \(width >= 830px\) \{[\s\S]*display: grid;/);
    expect(css).toMatch(/@media \(width >= 64rem\) \{[\s\S]*@container journeys \(width < 830px\) \{[\s\S]*max-width: var\(--container-3xl\);/);
  });

  it("sets the state picker and the search in one box that wraps whole beside the strip, never squeezed", () => {
    draw();
    const strip = screen.getByRole("group", { name: "Show journeys that include" });
    const row = strip.parentElement!;
    expect(row.className.split(" ")).toEqual(expect.arrayContaining(["flex-col", "lg:flex-row", "lg:flex-wrap"]));
    expect(strip.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "overflow-x-auto"]));
    const controls = screen.getByRole("combobox", { name: "Where it stands" }).parentElement!;
    expect(controls.parentElement).toBe(row);
    expect(controls.className.split(" ")).toEqual(expect.arrayContaining(["lg:ml-auto", "lg:shrink-0"]));
    expect(within(controls).getByRole("searchbox", { name: "Find a journey" })).toBeTruthy();
  });
});
