// @vitest-environment jsdom
//
// AFK-13838. Settings › People's Default owner row at a product: what it
// reads with nobody named and with a person, Change… for an Admin alone,
// the confirmation that counts the open work nobody owns before the press,
// and Nobody, which moves nothing and asks nothing.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sent } from "@/lib/write-gate";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

const fx = vi.hoisted(() => ({
  answer: null as Promise<Sent<unknown>> | null,
  sent: [] as { url: string; method?: string; body?: unknown }[],
  unowned: { todos: 3, sessions: 1 },
  held: null as { sessions: number; why: string } | null,
  read: [] as string[],
}));
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) =>
    fx.read.push(endpoint) && endpoint.includes("/default-owner")
      ? { data: { owner: null, unowned: fx.unowned, held: fx.held }, failure: null, refresh: async () => {} }
      : {
          data: { people: [{ person: { id: "u2", name: "Acme Fixture" }, role: { role: "member" }, pending: false }] },
          failure: null,
          refresh: async () => {},
        },
  mutate: (url: string, opts: { method?: string; body?: unknown }) => {
    fx.sent.push({ url, ...opts });
    return fx.answer;
  },
}));

const { DefaultOwnerRow, heldWords, movesWords } = await import("./DefaultOwnerRow");

afterEach(() => {
  cleanup();
  fx.sent = [];
  fx.unowned = { todos: 3, sessions: 1 };
  fx.held = null;
  fx.read = [];
  vi.restoreAllMocks();
});

const admin: Sight = { all: null, clients: {}, products: { p1: "admin" } };
const member: Sight = { all: null, clients: {}, products: { p1: "member" } };
const ada = { id: "u1", name: "Ada Fixture" };
const NOBODY = "Nobody: anyone who steers sees agents’ work, and the first to answer owns it";

function row(sight: Sight, owner: typeof ada | null, onChanged: () => Promise<unknown> = async () => {}) {
  return render(
    <SightProvider sight={sight}>
      <DefaultOwnerRow productId="p1" name="Fixture product" owner={owner} onChanged={onChanged} />
    </SightProvider>,
  );
}

describe("the Default owner row", () => {
  it("reads Nobody's words with nobody named, and offers a Member no Change…", () => {
    row(member, null);
    expect(screen.getByText("Default owner")).toBeTruthy();
    expect(screen.getByText(NOBODY)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Change…" })).toBeNull();
  });

  it("names the default owner to a Member too", () => {
    row(member, ada);
    expect(screen.getByText("Ada Fixture")).toBeTruthy();
    expect(screen.queryByText(NOBODY)).toBeNull();
  });

  it("confirms the count of open work nobody owns before it sets a person, then sets them", async () => {
    let answer!: (s: Sent<unknown>) => void;
    fx.answer = new Promise((r) => (answer = r));
    let read = 0;
    row(admin, null, async () => void read++);
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Acme Fixture" }));
    const dialog = await screen.findByRole("dialog");
    expect(screen.getByRole("heading", { name: "Make Acme Fixture the default owner of Fixture product?" })).toBeTruthy();
    expect(dialog.textContent).toContain("3 open todos and 1 session that nobody owns move to Acme Fixture now, recorded on each todo as your change.");
    // Nothing is sent until the press.
    expect(fx.sent).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Make default owner" }));
    expect(screen.getByRole("button", { name: "Setting…" })).toBeTruthy();
    expect(fx.sent).toEqual([{ url: "/api/products/p1/default-owner", method: "PUT", body: { personId: "u2" } }]);
    answer({ ok: true, status: 200, data: { owner: { id: "u2", name: "Acme Fixture" }, moved: { todos: 3, sessions: 1 } } });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(read).toBe(1);
  });

  it("says nothing moves where nothing is open without an owner", async () => {
    fx.unowned = { todos: 0, sessions: 0 };
    row(admin, null);
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Acme Fixture" }));
    expect((await screen.findByRole("dialog")).textContent).toContain("Nothing here is open without an owner, so nothing moves now.");
  });

  it("says the sessions that would wait for an account where the product's subscription won't serve the pick (AFK-1053)", async () => {
    fx.held = { sessions: 2, why: "Seat is Ada Fixture's subscription, and Acme Fixture owns this work" };
    row(admin, null);
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Acme Fixture" }));
    expect((await screen.findByRole("dialog")).textContent).toContain(
      "2 sessions running here would wait for an account, and so would each new session on work Acme Fixture owns here: Seat is Ada Fixture's subscription, and Acme Fixture owns this work.",
    );
    expect(fx.read).toContain("/api/products/p1/default-owner?personId=u2");
  });

  it("words a hold with no session running in the singular's place", () => {
    expect(heldWords({ sessions: 0, why: "Seat is Ada's subscription, and Sam owns this work" }, "Sam")).toBe(
      "Each new session on work Sam owns here would wait for an account: Seat is Ada's subscription, and Sam owns this work.",
    );
    expect(heldWords({ sessions: 1, why: "w" }, "Sam")).toBe("1 session running here would wait for an account, and so would each new session on work Sam owns here: w.");
  });

  it("reads a refused set inside the confirmation", async () => {
    fx.answer = Promise.resolve({ ok: false, status: 400, data: {}, line: "Acme Fixture can't steer here, so couldn't answer its questions" });
    row(admin, null);
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Acme Fixture" }));
    fireEvent.click(await screen.findByRole("button", { name: "Make default owner" }));
    expect((await screen.findByRole("alert")).textContent).toContain("can't steer here");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("clears to Nobody at the pick, asking nothing, and says Changing… until afk answers", async () => {
    let answer!: (s: Sent<unknown>) => void;
    fx.answer = new Promise((r) => (answer = r));
    row(admin, ada);
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Nobody" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByRole("button", { name: "Changing…" })).toBeTruthy();
    expect(fx.sent).toEqual([{ url: "/api/products/p1/default-owner", method: "PUT", body: { personId: null } }]);
    answer({ ok: true, status: 200, data: { owner: null, moved: { todos: 0, sessions: 0 } } });
    expect(await screen.findByRole("button", { name: "Change…" })).toBeTruthy();
  });

  it("counts one of each in the singular", () => {
    expect(movesWords({ todos: 1, sessions: 0 })).toBe("1 open todo and 0 sessions");
  });

  it("reads as accessible to axe, with the confirmation open (Q8)", async () => {
    row(admin, null);
    await expectAccessible(document.body, "DefaultOwnerRow");
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Acme Fixture" }));
    await screen.findByRole("dialog");
    await expectAccessible(document.body, "DefaultOwnerRow");
  });
});
