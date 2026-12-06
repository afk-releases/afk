// @vitest-environment jsdom
//
// *Where it stands* on a milestone's page (AFK-2905): what's left with its
// sparkline, its date from the schedule and what that date is (AFK-3146), the needs that joined this week
// with who added each, five at first, and the amendments and asks counted
// apart behind Show them.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { format } from "date-fns/format";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MilestoneStanding, NeedRow } from "@/lib/milestones";
import WhereItStands from "./WhereItStands";
import { RefKindsProvider } from "./RefKindsProvider";
import { RefPrefixProvider } from "./RefPrefixProvider";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/live-client", () => ({ useLive: () => true }));

const row = (n: number, over: Partial<NeedRow> = {}): NeedRow => ({
  ref: `FIX-${n}`,
  title: `Need number ${n}`,
  state: "open",
  at: new Date(Date.UTC(2026, 9, 26, 9, 12 - n)).toISOString(),
  adder: null,
  ...over,
});

const STANDING: MilestoneStanding = {
  ref: "FIX-40",
  title: "The fixture opens to the public",
  row: "placed",
  left: 11,
  spark: ["2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25"].map((day, i) => ({ day, left: [6, 3, 16, 7, 5, 9, 10][i] })),
  movement: { became: null, was: 6, closed: 31, joined: 36 },
  date: { kind: "none", why: { ref: "FIX-12", more: 0, itself: false, words: "is on Other, outside this schedule" } },
  pace: { perDay: 1700, chosen: true },
  inFlight: 9,
  iced: 0,
  questions: 0,
  asks: 0,
  next: null,
  joined: [
    row(1, { adder: { session: { ref: null, todoRef: "FIX-7", sessionId: "s1", title: "Do", href: "/s/1" } } }),
    row(2, { state: "on Activity", adder: { person: { id: "person:ada", name: "Ada" } } }),
    row(3, { ref: null, title: null, adder: { session: { ref: null, todoRef: null, sessionId: "", title: "", href: null, scope: null, hidden: true } } }),
    row(4, { state: "done" }),
    row(5),
    row(6),
    row(7),
  ],
  apart: [row(8, { title: "Grant the fixture's DNS key", state: "done" }), row(9, { title: "Tap the test card" })],
};

function draw(standing = STANDING) {
  return render(
    <RefPrefixProvider seed={["FIX"]}>
      <RefKindsProvider>
        <WhereItStands standing={standing} />
      </RefKindsProvider>
    </RefPrefixProvider>,
  );
}

afterEach(cleanup);

describe("WhereItStands", () => {
  it("says what's left, why there's no date, then the first five needs that joined with who added each", async () => {
    const { container } = draw();
    const text = container.textContent ?? "";
    expect(text).toMatch(/11 left.*No date yet.*FIX-12 is on Other, outside this schedule/);
    expect(text).toMatch(
      /Up from 6 a week ago\. The schedule never reaches it at \$1,700 a day: FIX-12 is on Other, outside this schedule\. 9 are in flight, and nothing needs you\./,
    );
    expect(text).toMatch(/Joined in the last 7 days · 7/);
    const rows = [...container.querySelectorAll("section > ul > li")].map((li) => li.textContent);
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatch(/FIX-1.*Need number 1.*open.*added by.*FIX-7.*Do/);
    expect(rows[1]).toMatch(/on Activity.*added by Ada/);
    expect(rows[2]).toMatch(/a todo on another product.*added by a session on a product you can't see/);
    expect(screen.getByRole("img", { name: /^Left at the end of each day: Mon 19 Oct 6, Tue 20 Oct 3/ })).toBeTruthy();
    await expectAccessible(container, "WhereItStands");
  });

  it("shows the rest on Show 2 more, and the amendments and asks on Show them", async () => {
    const { container } = draw();
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(container.querySelectorAll("section > ul > li")).toHaveLength(7);
    expect(container.textContent).toMatch(/2 Ops policy amendments and asks are under it, 1 still open\. They're left out of every count here\./);
    expect(container.textContent).not.toMatch(/Tap the test card/);
    fireEvent.click(screen.getByRole("button", { name: "Show them" }));
    expect(container.textContent).toMatch(/Grant the fixture's DNS key.*Tap the test card/);
    await expectAccessible(container, "WhereItStands opened");
  });

  it("names an amendment or ask added seven days back with its date (AFK-4754)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const added = new Date(STANDING.apart[0].at);
      vi.setSystemTime(new Date(added.getFullYear(), added.getMonth(), added.getDate() + 7, 12));
      const { container } = draw();
      fireEvent.click(screen.getByRole("button", { name: "Show them" }));
      const dns = [...container.querySelectorAll("li")].find((li) => li.textContent?.includes("Grant the fixture's DNS key"))!;
      expect(dns.textContent).toContain(`· ${format(added, "EEE d MMM")}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when it became a milestone where that is this week, and the schedule's date at last week's rate", () => {
    const { container } = draw({
      ...STANDING,
      left: 4,
      movement: { became: { day: "2026-10-25", daysAgo: 1 }, was: 6, closed: 3, joined: 1 },
      date: { kind: "at", at: new Date(2026, 10, 6, 15).toISOString(), yours: { ref: "FIX-13", more: 0 } },
      pace: { perDay: 160, chosen: false },
      inFlight: 1,
      asks: 1,
      joined: [row(1)],
      apart: [],
    });
    expect(container.textContent).toMatch(/Down from 6 yesterday, when it became a milestone\./);
    expect(container.textContent).toMatch(/Fri 6 Nov, 15:00.*Counts on you for FIX-13/);
    expect(container.textContent).toMatch(/That is when the schedule finishes it at \$160 a day, last week's rate\. 1 is in flight, and 1 thing needs you\./);
    expect(container.textContent).toMatch(/Joined since it became a milestone · 1/);
    expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
  });

  it("says the product's pace where someone chose it, and that there's no pace yet where there's none", () => {
    const at = draw({ ...STANDING, date: { kind: "at", at: new Date(2026, 10, 6, 15).toISOString(), yours: null } });
    expect(at.container.textContent).toMatch(/That is when the schedule finishes it at \$1,700 a day, this product's pace\./);
    cleanup();
    const none = draw({ ...STANDING, date: { kind: "none", why: null }, pace: { perDay: 0, chosen: false } });
    expect(none.container.textContent).toMatch(/No date yet.*no pace yet/);
    expect(none.container.textContent).toMatch(/There's no pace yet, so the schedule gives it no date\./);
  });
});
