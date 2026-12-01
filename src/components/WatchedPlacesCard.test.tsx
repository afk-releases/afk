// @vitest-environment jsdom
//
// AFK-2877. The ops manager's "What watches each place" card, in the UX
// standard's words for what watches a place: a probe line per URL (up, down,
// unread, stale), each source line's readings in their order, a place
// nothing watches, every other source apart, and the lines it shows where
// the policy names no place.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WatchedPlaces } from "@/lib/watched-places";
import { expectAccessible } from "./test-a11y";

const NOW = Date.parse("2026-11-03T10:30:00.000Z");
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

let view: WatchedPlaces;
vi.mock("@/lib/client-data", () => ({ useDetail: () => ({ data: view, refresh: () => {} }) }));

const { default: WatchedPlacesCard } = await import("./WatchedPlacesCard");

const url = (over: object) => ({ url: "https://shop.example.com/", status: "200", at: minutesAgo(1), failures: 0, failingSince: null, ...over });
const source = (over: object) => ({ kind: "grafana" as const, label: "Checkout rules", enabled: true, needs: [], readAt: minutesAgo(2), reachable: true, failing: 0, returned: 3, ...over });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the What watches each place card", () => {
  it("shows each place's probe lines and sources beside their last readings (Q8)", async () => {
    view = {
      policy: "accepted",
      places: [
        {
          place: "prd",
          label: "prd",
          probe: [url({}), url({ url: "https://shop.example.com/health", status: "503", failures: 12, failingSince: minutesAgo(12) })],
          sources: [source({ failing: 2 }), source({ kind: "uptimerobot", label: "Site", reachable: false })],
        },
        { place: "stg", label: "stg", probe: [url({ url: "https://stg.shop.example.com/", at: minutesAgo(120) }), url({ url: "https://stg.shop.example.com/new", at: null })], sources: [source({ kind: "healthchecks", label: "Cron", returned: 0 }), source({ label: "Old rules", readAt: minutesAgo(60) })] },
        { place: "board", label: "this board", probe: null, sources: [] },
      ],
      unplaced: [
        source({ kind: "healthchecks", label: "Nightly jobs", enabled: false, readAt: null }),
        source({ label: "Payments", needs: ["GRAFANA_API_TOKEN", "GRAFANA_URL"], readAt: null }),
        source({ kind: "cell_disk", label: "Cells' Zot disks", readAt: null }),
      ],
    };
    render(<WatchedPlacesCard productId="p" productName="Shop" />);
    expect(screen.getByText("What watches each place")).toBeTruthy();
    expect(screen.getByText(/what wakes the ops manager when one is down or failing/)).toBeTruthy();
    expect(screen.getByText("afk's probe · shop.example.com/")).toBeTruthy();
    expect(screen.getByText("Up")).toBeTruthy();
    expect(screen.getByText("Down for 12m")).toBeTruthy();
    expect(screen.getByText("2 failing")).toBeTruthy();
    expect(screen.getByText("Can't read it")).toBeTruthy();
    expect(screen.getByText("Not read for 2h")).toBeTruthy();
    expect(screen.getByText("Not read for 1h")).toBeTruthy();
    expect(screen.getAllByText("Not read yet").length).toBe(2);
    expect(screen.getByText("Watches nothing")).toBeTruthy();
    expect(screen.getByText("Healthchecks.io · Cron")).toBeTruthy();
    expect(screen.getByText("this board")).toBeTruthy();
    expect(screen.getByText("Nothing watches this place.")).toBeTruthy();
    expect(screen.getByText("Not tied to a place")).toBeTruthy();
    expect(screen.getByText("Off")).toBeTruthy();
    expect(screen.getByText("GRAFANA_URL")).toBeTruthy();
    expect(screen.getByText("afk · Cells' Zot disks")).toBeTruthy();
    await expectAccessible(document.body, "WatchedPlacesCard");
  });

  it("says when places will show where the policy names none", () => {
    for (const [policy, said] of [
      ["unaccepted", "Places show here once you accept the Ops policy."],
      ["serves_none", "Under the Ops policy, Shop serves nobody. Places show here once the policy names one."],
      ["none_named", "Places show here once the Ops policy names one Shop serves people from."],
    ] as const) {
      view = { policy, places: [], unplaced: [] };
      render(<WatchedPlacesCard productId="p" productName="Shop" />);
      expect(screen.getByText(said)).toBeTruthy();
      cleanup();
    }
  });
});
