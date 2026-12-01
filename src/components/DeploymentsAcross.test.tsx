// @vitest-environment jsdom
//
// AFK-5512. Deployments at a client and at All clients: a row per product,
// what its rungs hold and where it stands, each opening its Deployments.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeploymentsAcrossPayload, DeploymentsAcrossRow } from "@/lib/domain/deployments";
import { expectAccessible } from "./test-a11y";

const page: { payload: DeploymentsAcrossPayload | null; url: string | null } = { payload: null, url: null };
vi.mock("@/lib/client-data", () => ({
  useDetail: (endpoint: string) => {
    page.url = endpoint;
    return { data: page.payload, refresh: () => {} };
  },
}));
vi.mock("./PageHeader", () => ({ default: ({ title, meta }: { title: string; meta: React.ReactNode }) => <header><h1>{title}</h1>{meta}</header> }));

const { default: DeploymentsAcross } = await import("./DeploymentsAcross");

afterEach(cleanup);

const row = (over: Partial<DeploymentsAcrossRow>): DeploymentsAcrossRow => ({
  productId: "p1",
  slug: "shop",
  name: "Shop",
  clientName: "Acme",
  rungs: [
    { rung: "staging", places: 1, version: "7c21d4e", commit: true, tone: "moving" },
    { rung: "production", places: 3, version: "a3f9e10", commit: true, tone: "current" },
  ],
  outside: 2,
  unplaced: 0,
  line: "Delivering to stg",
  tone: "moving",
  movedAt: "2026-11-08T09:00:00Z",
  ...over,
});

describe("DeploymentsAcross", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    page.payload = { rows: [row({}), row({ productId: "p2", slug: "site", name: "Site", rungs: [], outside: 0, unplaced: 0, line: "Declares no places", tone: "waiting", movedAt: null })] };
    render(<DeploymentsAcross scope={{ kind: "all" }} />);
    await expectAccessible(document.body, "DeploymentsAcross");
  });

  it("draws a row per product that opens its Deployments, with what each rung holds", () => {
    page.payload = { rows: [row({}), row({ productId: "p2", slug: "site", name: "Site", rungs: [], outside: 0, unplaced: 1, line: "Nothing delivered yet", tone: "waiting", movedAt: null })] };
    render(<DeploymentsAcross scope={{ kind: "all" }} />);
    expect(page.url).toBe("/api/deployments");
    expect(screen.getAllByRole("link", { name: /Shop/ }).every((a) => a.getAttribute("href") === "/p/shop/deployments")).toBe(true);
    expect(screen.getAllByText("7c21d4e · 1 place").length).toBeGreaterThan(0);
    expect(screen.getAllByText("a3f9e10 · 3 places").length).toBeGreaterThan(0);
    expect(screen.getAllByText("2 places outside the ladder").length).toBeGreaterThan(0);
    expect(screen.getAllByText("1 target with no place yet").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Acme").length).toBeGreaterThan(0);
    expect(screen.getAllByText("All clients · 2 products").length).toBeGreaterThan(0);
    // A phone's row is named by the words it shows, the product then its client (AFK-6858).
    expect(screen.getByRole("link", { name: "Shop Acme" }).getAttribute("aria-label")).toBeNull();
  });

  it("reads a client's products at its scope, without naming the client on each row", () => {
    page.payload = { rows: [row({})] };
    render(<DeploymentsAcross scope={{ kind: "client", id: "c1", slug: "acme", name: "Acme" }} />);
    expect(page.url).toBe("/api/deployments?client=c1");
    expect(screen.queryAllByText("Acme")).toEqual([]);
  });

  it("draws its table only where the column holds every column at its floor, and stacks below (AFK-9678)", () => {
    page.payload = { rows: [row({})] };
    render(<DeploymentsAcross scope={{ kind: "all" }} />);
    const table = screen.getByRole("table");
    const list = screen.getByRole("list");
    const from = Number(/(?:^|\s)lg:@min-\[(\d+)px\]:table(?:\s|$)/.exec(table.className)?.[1]);
    // Tailwind's w-40 is 160px; Where it stands keeps 10rem, and the border 1px a side.
    const fixed = screen.getAllByRole("columnheader").map((th) => /(?:^|\s)w-(\d+)(?:\s|$)/.exec(th.className)?.[1]);
    expect(fixed.pop()).toBeUndefined();
    expect(from).toBe(fixed.reduce((sum, w) => sum + Number(w) * 4, 0) + 160 + 2);
    expect(table.closest(".\\@container")).not.toBeNull();
    expect(list.className.split(" ")).toContain(`lg:@min-[${from}px]:hidden`);
  });
});
