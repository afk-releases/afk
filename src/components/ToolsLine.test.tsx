// @vitest-environment jsdom
//
// AFK-7507. A todo's Tools row, as its Runs on row is drawn: Same as the
// account or As a shell command; Change… for an Admin at All clients alone,
// opening the two ways with the current one disabled; the value alone for
// anyone else; and afk's words where the read failed.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

let answer: unknown = null;
let failure: string | null = null;
const writes: unknown[] = [];
// Where set, the read a press starts waits on it, and a write answers `refused` (AFK-11246).
let reread: Promise<void> | null = null;
let refused: { ok: false; status: number; data: object; line: string } | null = null;
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: answer, failure, refresh: async () => reread }),
  mutate: async (_url: string, opts: { body?: unknown }) => {
    writes.push(opts.body);
    return refused ?? { ok: true, status: 200, data: {} };
  },
}));

const { default: ToolsLine } = await import("./ToolsLine");

afterEach(() => {
  cleanup();
  writes.length = 0;
  failure = null;
  reread = null;
  refused = null;
  vi.restoreAllMocks();
});

const adminAll: Sight = { all: "admin", clients: {}, products: {} };
const member: Sight = { all: null, clients: {}, products: { "fixture-product": "member" } };

describe("the Tools row", () => {
  it("reads Same as the account and offers an Admin at All clients Change…, with the current way disabled, accessibly", async () => {
    answer = { toolsByCommand: false };
    render(
      <SightProvider sight={adminAll}>
        <ToolsLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("Same as the account")).toBeTruthy();
    await expectAccessible(document.body, "ToolsLine");
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    expect((await screen.findByRole("menuitem", { name: "Same as the account" })).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(await screen.findByRole("menuitem", { name: "As a shell command" }));
    expect(writes).toEqual([{ toolsByCommand: true }]);
  });

  it("reads a failed change beside Change…, in the Screens table's words, never in alert() (AFK-11246)", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    answer = { toolsByCommand: false };
    refused = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    render(
      <SightProvider sight={adminAll}>
        <ToolsLine todoId="t1" />
      </SightProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "As a shell command" }));
    const line = await screen.findByRole("alert");
    // A span, since the row's host is inline (a <p> may not sit in it).
    expect({ words: line.textContent, tag: line.tagName, beside: line.previousElementSibling?.textContent, alerted: said.mock.calls.length }).toEqual({
      words: "Couldn't change how this todo's Do reaches afk's tools: afk couldn't be reached.",
      tag: "SPAN",
      beside: "Change…",
      alerted: 0,
    });
  });

  it("keeps Changing… until the row is read again (AFK-11246)", async () => {
    let landed = () => {};
    reread = new Promise((r) => (landed = r));
    answer = { toolsByCommand: false };
    render(
      <SightProvider sight={adminAll}>
        <ToolsLine todoId="t1" />
      </SightProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "As a shell command" }));
    await waitFor(() => expect(writes).toEqual([{ toolsByCommand: true }]));
    expect(screen.getByRole("button", { name: "Changing…" })).toBeTruthy();
    await act(async () => landed());
    expect(screen.getByRole("button", { name: "Change…" })).toBeTruthy();
  });

  it("reads As a shell command where the todo is set", () => {
    answer = { toolsByCommand: true };
    render(
      <SightProvider sight={adminAll}>
        <ToolsLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("As a shell command")).toBeTruthy();
  });

  it("shows anyone else the value alone", () => {
    answer = { toolsByCommand: true };
    render(
      <SightProvider sight={member}>
        <ToolsLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("As a shell command")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Change…" })).toBeNull();
  });

  it("says in afk's words when it couldn't be read, rather than waiting for good", () => {
    answer = null;
    failure = "afk couldn't be reached.";
    render(
      <SightProvider sight={member}>
        <ToolsLine todoId="t1" />
      </SightProvider>,
    );
    expect(screen.getByText("Tools couldn't be read. afk couldn't be reached.")).toBeTruthy();
  });

  it("keeps its value inside its cell: the wrapper takes max-w-full and the value truncates", () => {
    answer = { toolsByCommand: true };
    render(
      <SightProvider sight={member}>
        <ToolsLine todoId="t1" />
      </SightProvider>,
    );
    const value = screen.getByText("As a shell command");
    expect(value.className).toContain("truncate");
    expect(value.parentElement?.className).toContain("max-w-full");
  });
});
