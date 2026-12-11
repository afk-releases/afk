// @vitest-environment jsdom
//
// AFK-11246. Change…'s press says Changing… until afk answers with the new
// owner, and a refusal reads beside the trigger as role="alert", never in
// the browser's alert(). AFK-13835: the line draws that new owner as afk
// answers, until the page's own read moves.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sent } from "@/lib/write-gate";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";

const fx = vi.hoisted(() => ({ answer: null as Promise<Sent<unknown>> | null }));
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({
    data: { people: [{ person: { id: "u2", name: "Acme Fixture" }, role: { role: "member" }, pending: false }] },
    failure: null,
    refresh: async () => {},
  }),
  mutate: () => fx.answer,
}));

const { default: OwnerLine } = await import("./OwnerLine");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const admin: Sight = { all: null, clients: {}, products: { p1: "admin" } };
const owner = { kind: "person" as const, id: "u1", name: "Ada Fixture" };

const line = (read: typeof owner | null) => (
  <SightProvider sight={admin}>
    <p data-testid="owner-row">
      <OwnerLine owner={read as never} scope={{ kind: "product", id: "p1" }} endpoint="/api/todos/t1/owner" />
    </p>
  </SightProvider>
);

function pick() {
  const view = render(line(owner));
  fireEvent.click(screen.getByRole("button", { name: "Change…" }));
  return view;
}

/** The owner the line names, its press's word and any refusal left out. */
const named = () => screen.getByTestId("owner-row").querySelector(".truncate")?.textContent;

describe("Change…'s press", () => {
  it("reads a refusal beside the trigger, never in alert()", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    fx.answer = Promise.resolve({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." });
    pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Acme Fixture" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't change the owner: afk couldn't be reached.");
    expect(screen.getByRole("button", { name: "Change…" })).toBeTruthy();
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads its refusal as a span, so it can sit in Details' Owner paragraph (AFK-11246)", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    fx.answer = Promise.resolve({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." });
    render(
      <SightProvider sight={admin}>
        <p data-testid="owner-row">
          <span>Owner</span>
          <OwnerLine owner={owner as never} scope={{ kind: "product", id: "p1" }} endpoint="/api/todos/t1/owner" />
        </p>
      </SightProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Acme Fixture" }));
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      tag: line.tagName,
      host: line.closest("p")?.dataset.testid,
      beside: line.previousElementSibling?.textContent,
      alerted: alert.mock.calls.length,
    }).toEqual({ words: "Couldn't change the owner: afk couldn't be reached.", tag: "SPAN", host: "owner-row", beside: "Change…", alerted: 0 });
  });

  it("says Changing… until afk answers, then draws its owner at once", async () => {
    let answer!: (s: Sent<unknown>) => void;
    fx.answer = new Promise((r) => (answer = r));
    pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Acme Fixture" }));
    expect(await screen.findByRole("button", { name: "Changing…" })).toBeTruthy();
    expect(named()).toBe("Ada Fixture");
    answer({ ok: true, status: 200, data: { owner: { kind: "person", id: "u2", name: "Acme Fixture" } } });
    expect(await screen.findByRole("button", { name: "Change…" })).toBeTruthy();
    expect({ named: named(), alert: screen.queryByRole("alert") }).toEqual({ named: "Acme Fixture", alert: null });
  });

  it("gives way to the page's own read once it moves (AFK-13835)", async () => {
    fx.answer = Promise.resolve({ ok: true, status: 200, data: { owner: { kind: "person", id: "u2", name: "Acme Fixture" } } });
    const view = pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Acme Fixture" }));
    await waitFor(() => expect(named()).toBe("Acme Fixture"));
    view.rerender(line({ kind: "person", id: "u3", name: "Globex Fixture" }));
    expect(named()).toBe("Globex Fixture");
  });

  it("names nobody where afk answers that nobody owns it", async () => {
    fx.answer = Promise.resolve({ ok: true, status: 200, data: { owner: null } });
    pick();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Nobody: the first to answer owns it" }));
    await waitFor(() => expect(screen.getByTestId("owner-row").textContent).toContain("Unowned · the first to answer owns it"));
  });
});
