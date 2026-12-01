// @vitest-environment jsdom
//
// AFK-7264. A todo's Runs on row: the pinned account by name, or "Same as
// <product>"; Change… for an Admin at All clients alone, opening the
// accounts the client may run on, and the value alone for anyone else.
// AFK-8575. Pinned to a Kiro seat, the value names the Kiro model chosen,
// and Model… opens the seat's own list under "Same as Settings (<ID>)".

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

let answer: unknown = null;
let failure: string | null = null;
const writes: unknown[] = [];
let seatReply: { ok: true; status: number; data: unknown } | { ok: false; status: number; line: string } = { ok: false, status: 502, line: "" };
const seatAsks: string[] = [];
vi.stubGlobal("fetch", async (url: string) => {
  seatAsks.push(url);
  return new Response();
});
// Where set, the read a press starts waits on it, and a write answers `refused` (AFK-11246).
let reread: Promise<void> | null = null;
let refused: { ok: false; status: number; data: object; line: string } | null = null;
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: answer, failure, refresh: async () => reread }),
  readReply: async () => seatReply,
  mutate: async (_url: string, opts: { body?: unknown }) => {
    writes.push(opts.body);
    return refused ?? { ok: true, status: 200, data: {} };
  },
}));

const { default: RunsOnLine } = await import("./RunsOnLine");

afterEach(() => {
  cleanup();
  writes.length = 0;
  seatAsks.length = 0;
  failure = null;
  reread = null;
  refused = null;
});

const adminAll: Sight = { all: "admin", clients: {}, products: {} };
const member: Sight = { all: null, clients: {}, products: { "fixture-product": "member" } };
const pinned = { account: { id: "acct-kiro", name: "Fixture seat" }, product: { name: "Fixture product" } };
const options = [
  { id: "acct-kiro", name: "Fixture seat" },
  { id: "acct-max", name: "Fixture subscription" },
];

describe("the Runs on row", () => {
  it("reads the pin and offers Change… to an Admin at All clients, accessibly", async () => {
    answer = { ...pinned, options };
    render(
      <SightProvider sight={adminAll}>
        <RunsOnLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("Fixture seat")).toBeTruthy();
    await expectAccessible(document.body, "RunsOnLine");
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Same as Fixture product" }));
    expect(writes).toEqual([{ accountId: null }]);
  });

  it("reads Same as its product when nothing is pinned", () => {
    answer = { account: null, product: { name: "Fixture product" }, options };
    render(
      <SightProvider sight={adminAll}>
        <RunsOnLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("Same as Fixture product")).toBeTruthy();
  });

  it("shows anyone else the value alone", () => {
    answer = pinned;
    render(
      <SightProvider sight={member}>
        <RunsOnLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("Fixture seat")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Change…" })).toBeNull();
  });

  it("names the Kiro model beside the account, and offers Model… to an Admin at All clients from the seat's own list (AFK-8575)", async () => {
    answer = { account: { id: "acct-kiro", name: "Fixture seat", kiro: true }, model: "auto", product: { name: "Fixture product" }, options };
    seatReply = {
      ok: true,
      status: 200,
      data: {
        models: [
          { id: "auto", name: "Auto" },
          { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
        ],
        settings: "claude-opus-5.5",
      },
    };
    render(
      <SightProvider sight={adminAll}>
        <RunsOnLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("Fixture seat · Auto")).toBeTruthy();
    await expectAccessible(document.body, "RunsOnLine with a Kiro model");
    fireEvent.click(screen.getByRole("button", { name: "Model…" }));
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Same as Settings (claude-opus-5.5)" })).toBeTruthy());
    expect(seatAsks).toEqual(["/api/todos/t1/account?models=1"]);
    // The chosen one can't be chosen again.
    expect(screen.getByRole("menuitem", { name: "Auto" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("menuitem", { name: /GPT-5\.6 Terra/ }));
    expect(writes).toEqual([{ model: "gpt-5.6-terra" }]);
  });

  it("says so in the menu when the seat's models can't be read", async () => {
    answer = { account: { id: "acct-kiro", name: "Fixture seat", kiro: true }, model: null, product: { name: "Fixture product" }, options };
    seatReply = { ok: false, status: 502, line: "Kiro answered 500" };
    render(
      <SightProvider sight={adminAll}>
        <RunsOnLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("Fixture seat")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Model…" }));
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Couldn't read the seat's models" })).toBeTruthy());
  });

  it("shows anyone else the Kiro model with no Model…, and an account that isn't Kiro's has none (AFK-8575)", () => {
    answer = { account: { id: "acct-kiro", name: "Fixture seat", kiro: true }, model: "gpt-5.6-terra", product: { name: "Fixture product" } };
    render(
      <SightProvider sight={member}>
        <RunsOnLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("Fixture seat · gpt-5.6-terra")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Model…" })).toBeNull();
    cleanup();
    answer = { account: { id: "acct-max", name: "Fixture subscription", kiro: false }, model: null, product: { name: "Fixture product" }, options };
    render(
      <SightProvider sight={adminAll}>
        <RunsOnLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.queryByRole("button", { name: "Model…" })).toBeNull();
  });

  it("says in afk's words when the pin couldn't be read, rather than waiting for good", () => {
    answer = null;
    failure = "afk couldn't be reached.";
    render(
      <SightProvider sight={member}>
        <RunsOnLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("Runs on couldn't be read. afk couldn't be reached.")).toBeTruthy();
    expect(screen.queryByText("…")).toBeNull();
  });
});

// AFK-11246. Change… and Model… read Changing… until the pin is read again,
// and a refusal reads beside its trigger, never in alert().
describe("the Runs on row's presses (AFK-11246)", () => {
  const kiro = { account: { id: "acct-kiro", name: "Fixture seat", kiro: true }, model: "auto", product: { name: "Fixture product" }, options };
  function drawn() {
    answer = kiro;
    seatReply = { ok: true, status: 200, data: { models: [{ id: "auto", name: "Auto" }, { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" }], settings: null } };
    render(
      <SightProvider sight={adminAll}>
        <RunsOnLine todoId="t1" />
      </SightProvider>,
    );
  }

  it("keeps Changing… on Change… until the pin is read again", async () => {
    let landed = () => {};
    reread = new Promise((r) => (landed = r));
    drawn();
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Same as Fixture product" }));
    await waitFor(() => expect(writes).toEqual([{ accountId: null }]));
    expect(screen.getByRole("button", { name: "Changing…" })).toBeTruthy();
    await act(async () => landed());
    expect(screen.getByRole("button", { name: "Change…" })).toBeTruthy();
  });

  it.each([
    ["Change…", "Same as Fixture product", "Couldn't change the account"],
    ["Model…", /GPT-5\.6 Terra/, "Couldn't change the model"],
  ] as const)("reads %s's refusal beside its trigger", async (trigger, item, words) => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    refused = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    drawn();
    fireEvent.click(screen.getByRole("button", { name: trigger }));
    fireEvent.click(await screen.findByRole("menuitem", { name: item }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe(`${words}: afk couldn't be reached.`);
    expect(line.previousElementSibling?.textContent).toBe(trigger);
    expect(said).not.toHaveBeenCalled();
    said.mockRestore();
  });
});
