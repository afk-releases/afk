// @vitest-environment jsdom
//
// AFK-3547: Accept, Change it… and Decline… on a signed document's amendment
// or first draft, answered through its route. A first draft's order is board
// 1's, and on a phone its Decline is an icon named "Decline" (board 4).

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

const sent: unknown[] = [];
const may = { value: true };
// Held, an answer waits for `open` (AFK-4707).
const gate: { held: boolean; open: () => void } = { held: false, open: () => {} };
// An answer the route refuses, where one is set (AFK-3935).
const refused: { value: { error: string; people?: string } | null } = { value: null };
const unreached = { value: false };
vi.mock("./useWrite", () => ({
  useWrite: () =>
    may.value
      ? async (opts: { body?: unknown }) => {
          sent.push(opts.body);
          if (gate.held) await new Promise<void>((resolve) => (gate.open = resolve));
          if (refused.value) return { ok: false, status: 403, data: refused.value, line: refused.value.error };
          // An answer that never reaches afk, through the real sender (AFK-4706).
          if (unreached.value) {
            vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
            const { mutate } = await vi.importActual<typeof import("@/lib/client-data")>("@/lib/client-data");
            return mutate("/api/amendments/a1", { method: "POST", body: opts.body });
          }
          return { ok: true, status: 200, data: { amendment: { outcome: "accepted", note: null } } };
        }
      : null,
}));

const { AmendmentAnswers } = await import("./AmendmentAnswer");

afterEach(() => {
  cleanup();
  sent.length = 0;
  may.value = true;
  gate.held = false;
  refused.value = null;
  unreached.value = false;
  vi.unstubAllGlobals();
});

describe("an amendment's answers", () => {
  it("offers a first draft's Accept, Change it… and Decline…, and sends Accept, as accessible", async () => {
    const acted = vi.fn();
    render(<AmendmentAnswers productId="p1" productName="Fixture shop" amendmentId="a1" document="security_lead" firstDraft onActed={acted} />);
    expect(screen.getByRole("button", { name: "Decline" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Decline…" })).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: /Accept/ })[0]);
    await vi.waitFor(() => expect(acted).toHaveBeenCalled());
    expect(sent).toEqual([{ outcome: "accepted" }]);
    await expectAccessible(document.body, "AmendmentAnswer");
  });

  it("holds each growing press at its words' width on a phone, so a narrow row breaks between presses (AFK-8488)", async () => {
    const { unmount } = render(<AmendmentAnswers productId="p1" productName="Fixture shop" amendmentId="a1" document="security_lead" onActed={() => {}} />);
    for (const name of ["Accept", "Change it…"]) expect(screen.getByRole("button", { name }).className).toMatch(/max-sm:min-w-min max-sm:flex-1/);
    await expectAccessible(document.body, "AmendmentAnswer");
    unmount();
    render(<AmendmentAnswers productId="p1" productName="Fixture shop" amendmentId="a1" document="architect" firstDraft review={{ href: "/p/p1/architect" }} onActed={() => {}} />);
    expect(screen.getAllByRole("link", { name: "Review it" })[0].className).toMatch(/max-sm:min-w-min max-sm:flex-1/);
    expect(screen.getByRole("button", { name: "Change it…" }).className).toMatch(/max-sm:min-w-min max-sm:flex-1/);
    await expectAccessible(document.body, "AmendmentAnswer");
  });

  it("links People under a refusal for an empty group, and only there (AFK-3935)", async () => {
    refused.value = { error: "Nobody is a Policy approver at Fixture shop yet, so nobody can answer it.", people: "/p/fixture-shop/settings#people" };
    render(<AmendmentAnswers productId="p1" productName="Fixture shop" amendmentId="a1" document="security_lead" onActed={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(await screen.findByText(/Nobody is a Policy approver at Fixture shop yet/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open People" }).getAttribute("href")).toBe("/p/fixture-shop/settings#people");
    refused.value = { error: "Only Policy approvers at Fixture shop can answer it: Sam Okafor." };
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(await screen.findByText(/Sam Okafor/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open People" })).toBeNull();
  });

  it("unlocks and says so in afk's words when its answer never reaches afk (AFK-4706)", async () => {
    unreached.value = true;
    const acted = vi.fn();
    render(<AmendmentAnswers productId="p1" productName="Fixture shop" amendmentId="a1" document="security_lead" onActed={acted} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(await screen.findByText(/afk couldn't be reached\./)).toBeTruthy();
    expect(screen.queryByText(/Load failed/)).toBeNull();
    expect((screen.getByRole("button", { name: "Accept" }) as HTMLButtonElement).disabled).toBe(false);
    expect(acted).not.toHaveBeenCalled();
  });

  it("asks why before a decline, and sends the words", async () => {
    render(<AmendmentAnswers productId="p1" productName="Fixture shop" amendmentId="a1" document="architect" firstDraft onActed={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Decline…" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Why you decline it" }), { target: { value: "Draw the cell too" } });
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await vi.waitFor(() => expect(sent).toEqual([{ outcome: "rejected", note: "Draw the cell too" }]));
  });

  it("reads Declining… and Sending… while its answer is out (AFK-4707)", async () => {
    gate.held = true;
    const acted = vi.fn();
    render(<AmendmentAnswers productId="p1" productName="Fixture shop" amendmentId="a1" document="architect" onActed={acted} />);
    fireEvent.click(screen.getByRole("button", { name: "Decline…" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Why you decline it" }), { target: { value: "Not yet" } });
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect((screen.getByRole("button", { name: "Declining…" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => gate.open());
    expect(acted).toHaveBeenCalledTimes(1);
    cleanup();
    render(<AmendmentAnswers productId="p1" productName="Fixture shop" amendmentId="a1" document="architect" onActed={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Change it…" }));
    fireEvent.change(screen.getByRole("textbox", { name: "What to change" }), { target: { value: "Name the cell" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((screen.getByRole("button", { name: "Sending…" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => gate.open());
    expect(screen.queryByRole("button", { name: "Sending…" })).toBeNull();
  });

  it("says who answers it, and offers nothing, where the reader may not", () => {
    may.value = false;
    render(<AmendmentAnswers productId="p1" productName="Fixture shop" amendmentId="a1" document="ops_manager" onActed={() => {}} />);
    expect(screen.getByText("An Admin of Fixture shop accepts, declines or changes it.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
