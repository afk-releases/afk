// @vitest-environment jsdom
//
// AFK-11246. The owner's press says its word until afk answers with the new
// owner, and a refusal reads beside the trigger as role="alert", never in
// the browser's alert(). AFK-13835: the line draws that new owner as afk
// answers, until the page's own read moves. AFK-13841: the press is
// Assign…, its menu reads afk's own list of who can act, "Assign to me"
// first, and the answer it keeps is keyed on the owner's id and the press's
// time, so a read that started before the press never brings the old owner
// back.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sent } from "@/lib/write-gate";
import type { Sight } from "@/lib/sight";
import type { AssignMenu } from "@/lib/assign";
import { SightProvider } from "./SightProvider";
import { YouProvider } from "./you-context";

const MENU: AssignMenu = {
  current: { id: "u1", name: "Ada Fixture" },
  heading: "People who can answer it",
  people: [
    { id: "u1", name: "Ada Fixture", role: "Admin at All clients" },
    { id: "u2", name: "Acme Fixture", role: "Member at shop", holds: "Its session would wait: Max is Ada Fixture's subscription" },
    { id: "u4", name: "Jo Fixture", role: "Member at shop" },
  ],
};

const fx = vi.hoisted(() => ({ answer: null as Promise<Sent<unknown>> | null, sent: [] as unknown[] }));
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: MENU, failure: null, refresh: async () => {} }),
  mutate: (_url: string, opts: { body?: unknown }) => {
    fx.sent.push(opts.body);
    return fx.answer;
  },
}));

const { default: OwnerLine } = await import("./OwnerLine");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  fx.sent = [];
});

const member: Sight = { all: null, clients: {}, products: { p1: "member" } };
const owner = { id: "u1", name: "Ada Fixture" };
const jo = { id: "u4", name: "Jo Fixture", signIn: "jo@fixture.test", signOut: null };

const line = (read: { id: string; name: string } | null) => (
  <YouProvider you={jo}>
    <SightProvider sight={member}>
      <p data-testid="owner-row">
        <OwnerLine owner={read} scope={{ kind: "product", id: "p1" }} endpoint="/api/todos/t1/owner" />
      </p>
    </SightProvider>
  </YouProvider>
);

function pick() {
  const view = render(line(owner));
  fireEvent.click(screen.getByRole("button", { name: "Assign…" }));
  return view;
}

/** The owner the line names, its press's word and any refusal left out. */
const named = () => screen.getByTestId("owner-row").querySelector(".truncate")?.textContent;

const answered = (o: { id: string; name: string } | null) => Promise.resolve({ ok: true as const, status: 200, data: { owner: o } });

describe("Assign…'s press", () => {
  it("is drawn for a Member, who steers (AFK-13841)", () => {
    render(line(owner));
    expect(screen.getByRole("button", { name: "Assign…" })).toBeTruthy();
  });

  it("lists Assign to me first, then who can answer it with their role and hold, the owner marked, and Nobody last", async () => {
    pick();
    const items = (await screen.findAllByRole("menuitem")).map((i) => i.textContent);
    expect(items).toEqual([
      // Each row leads with its avatar's initials.
      "JFAssign to meMember at shop",
      "AFAda FixtureAdmin at All clientsOwner",
      "AFAcme FixtureMember at shopIts session would wait: Max is Ada Fixture's subscription",
      "JFJo FixtureMember at shop",
      "Nobody: the first to answer owns it",
    ]);
    expect(screen.getByRole("menuitem", { name: /Ada FixtureAdmin/ }).getAttribute("aria-disabled")).toBe("true");
  });

  it("sends the pick with the owner the press saw, so a change made meanwhile is refused", async () => {
    fx.answer = answered({ id: "u4", name: "Jo Fixture" });
    pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Assign to me/ }));
    await waitFor(() => expect(named()).toBe("Jo Fixture (you)"));
    expect(fx.sent).toEqual([{ personId: "u4", from: "u1" }]);
  });

  it("reads a refusal beside the trigger, never in alert()", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    fx.answer = Promise.resolve({ ok: false, status: 400, data: {}, line: "Tom Fixture can only read shop" });
    pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Acme FixtureMember/ }));
    const refusal = await screen.findByRole("alert");
    expect({ words: refusal.textContent, tag: refusal.tagName, beside: refusal.previousElementSibling?.textContent, named: named() }).toEqual({
      words: "Couldn't assign: Tom Fixture can only read shop",
      tag: "SPAN",
      beside: "Assign…",
      named: "Ada Fixture",
    });
    expect(alert).not.toHaveBeenCalled();
  });

  it("draws whom afk says has it where someone assigned it first, with who did beside the press", async () => {
    fx.answer = Promise.resolve({ ok: false, status: 409, data: { owner: { id: "u2", name: "Acme Fixture" } }, line: "Ada Fixture has just assigned it to Acme Fixture." });
    pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Jo FixtureMember/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't assign: Ada Fixture has just assigned it to Acme Fixture.");
    expect(named()).toBe("Acme Fixture");
  });

  it("says Assigning… until afk answers, then draws its owner at once", async () => {
    let answer!: (s: Sent<unknown>) => void;
    fx.answer = new Promise((r) => (answer = r));
    pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Acme FixtureMember/ }));
    expect(await screen.findByRole("button", { name: "Assigning…" })).toBeTruthy();
    expect(named()).toBe("Ada Fixture");
    answer({ ok: true, status: 200, data: { owner: { id: "u2", name: "Acme Fixture" } } });
    expect(await screen.findByRole("button", { name: "Assign…" })).toBeTruthy();
    expect({ named: named(), alert: screen.queryByRole("alert") }).toEqual({ named: "Acme Fixture", alert: null });
  });

  it("keeps afk's answer over a read that started before the press, a new object naming the old owner (AFK-13841)", async () => {
    fx.answer = answered({ id: "u2", name: "Acme Fixture" });
    const view = pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Acme FixtureMember/ }));
    await waitFor(() => expect(named()).toBe("Acme Fixture"));
    view.rerender(line({ id: "u1", name: "Ada Fixture" }));
    expect(named()).toBe("Acme Fixture");
    // The read that names the answer lets it go; a later change back is drawn.
    view.rerender(line({ id: "u2", name: "Acme Fixture" }));
    view.rerender(line({ id: "u1", name: "Ada Fixture" }));
    expect(named()).toBe("Ada Fixture");
  });

  it("gives way to a read naming anyone else, which is newer than the press (AFK-13835)", async () => {
    fx.answer = answered({ id: "u2", name: "Acme Fixture" });
    const view = pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Acme FixtureMember/ }));
    await waitFor(() => expect(named()).toBe("Acme Fixture"));
    view.rerender(line({ id: "u3", name: "Globex Fixture" }));
    expect(named()).toBe("Globex Fixture");
  });

  it("gives way to the old owner once a request's deadline has passed since the press", async () => {
    fx.answer = answered({ id: "u2", name: "Acme Fixture" });
    const view = pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Acme FixtureMember/ }));
    await waitFor(() => expect(named()).toBe("Acme Fixture"));
    const later = Date.now() + 21_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    view.rerender(line({ id: "u1", name: "Ada Fixture" }));
    expect(named()).toBe("Ada Fixture");
  });

  it("names nobody where afk answers that nobody owns it", async () => {
    fx.answer = answered(null);
    pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Nobody: the first to answer owns it" }));
    await waitFor(() => expect(screen.getByTestId("owner-row").textContent).toContain("Unowned · the first to answer owns it"));
  });
});
