// @vitest-environment jsdom
//
// AFK-13841, AFK-13843. An approval's or an ask's pane ends with Assign…, for
// anyone who steers at its scope: it names who it waits on, who of them has
// opened it and how long it has waited, or whom it is assigned to, from
// afk's answer at once, and sends the item's key with whom the press saw.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sent } from "@/lib/write-gate";
import type { Sight } from "@/lib/sight";
import type { AssignMenu } from "@/lib/assign";
import type { LeanInboxItem } from "@/lib/domain/activity";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

const MENU: AssignMenu = { current: null, heading: "Admins who can do it", people: [{ id: "u1", name: "Ada Fixture", role: "Admin at shop" }] };
const fx = vi.hoisted(() => ({ answer: null as Promise<Sent<unknown>> | null, sent: [] as { url: string; body: unknown }[] }));
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: MENU, failure: null, refresh: async () => {} }),
  mutate: (url: string, opts: { body?: unknown }) => {
    fx.sent.push({ url, body: opts.body });
    return fx.answer;
  },
}));

const { default: InboxAssign } = await import("./InboxAssign");

afterEach(() => {
  cleanup();
  fx.sent = [];
});

const at = (role: "member" | "viewer"): Sight => ({ all: null, clients: {}, products: { p1: role } });
const ask = (to: Partial<NonNullable<LeanInboxItem["to"]>>) =>
  ({
    kind: "ask",
    key: "ask:t1",
    product: { id: "p1", name: "shop" },
    client: null,
    settled: null,
    at: new Date(Date.now() - 2 * 60 * 60_000 - 60_000).toISOString(),
    why: "Waiting on Admins of shop: Ada Fixture, Bo Fixture",
    to: { kind: "admins", owner: null, group: null, scope: "shop", unowned: false, people: ["u1", "u2"], who: [{ id: "u1", name: "Ada Fixture" }, { id: "u2", name: "Bo Fixture" }], seenBy: [{ id: "u2", name: "Bo Fixture" }], ...to },
  }) as unknown as LeanInboxItem;

describe("Assign… on an approval's or an ask's pane", () => {
  it("assigns it by its key at its scope, and names the assignee from afk's answer at once", async () => {
    fx.answer = Promise.resolve({ ok: true, status: 200, data: { assigned: { id: "u1", name: "Ada Fixture" } } });
    render(
      <SightProvider sight={at("member")}>
        <InboxAssign item={ask({})} />
      </SightProvider>,
    );
    expect(screen.getByText("Waiting on Admins of shop: Ada Fixture, Bo Fixture. Seen by Bo Fixture; waiting 2 hours.")).toBeTruthy();
    await expectAccessible(document.body, "InboxAssign");
    fireEvent.click(screen.getByRole("button", { name: "Assign…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Ada Fixture/ }));
    await waitFor(() => expect(screen.getByText("Assigned to Ada Fixture. Anyone it waits on can still act on it.")).toBeTruthy());
    expect(fx.sent).toEqual([{ url: "/api/inbox/assigned?scope=product%3Ap1", body: { key: "ask:t1", personId: "u1", from: null } }]);
  });

  it("draws nothing for a Viewer, or on an item nobody assigns", () => {
    const { container, rerender } = render(
      <SightProvider sight={at("viewer")}>
        <InboxAssign item={ask({})} />
      </SightProvider>,
    );
    expect(container.textContent).toBe("");
    rerender(
      <SightProvider sight={at("member")}>
        <InboxAssign item={ask({ kind: "owner" })} />
      </SightProvider>,
    );
    expect(container.textContent).toBe("");
  });
});
