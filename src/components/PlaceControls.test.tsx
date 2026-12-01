// @vitest-environment jsdom
//
// AFK-2804, Q8. A place's control on Releases reads as accessible to axe:
// Override asking why.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReleaseGate } from "@/lib/domain/releases";
import { REASON_MAX, tooLongWords } from "@/lib/typed-bounds";
import { expectAccessible } from "./test-a11y";

// A write answers when `held` lets it, or at once.
// Unreached, it goes through the real sender to a fetch that rejects (AFK-4706).
const held: { answer: (() => void) | null; hold: boolean; unreached: boolean } = { answer: null, hold: false, unreached: false };
// Each write's URL and body, as it is sent (AFK-8984).
const sent: { url: string; body: unknown }[] = [];
vi.mock("@/lib/client-data", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/client-data")>();
  return {
    ...real,
    mutate: (url: string, opts: Parameters<typeof real.mutate>[1]) => {
      sent.push({ url, body: opts?.body });
      if (held.unreached) {
        vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
        return real.mutate(url, opts);
      }
      return held.hold
        ? new Promise((resolve) => (held.answer = () => resolve({ ok: true, status: 200, data: {} })))
        : Promise.resolve({ ok: true, status: 200, data: {} });
    },
  };
});

const { GateOverride } = await import("./PlaceControls");

afterEach(() => {
  cleanup();
  held.unreached = false;
  vi.unstubAllGlobals();
});

const gate: ReleaseGate = { key: "soak", label: "soak: 17h of 24h", mark: "not-yet", overridable: true };

describe("a place's controls", () => {
  it("reads as accessible to axe with Override asking why (Q8)", async () => {
    render(<GateOverride productId="fixture-app" deliveryId="del-1" gate={gate} onChanged={() => {}} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Override" }));
    });
    expect(screen.getByPlaceholderText("Why this version may go past it")).toBeTruthy();
    await expectAccessible(document.body, "PlaceControls");
  });

  it("reads Overriding… while its write is out, and closes once afk answers (AFK-4707)", async () => {
    held.hold = true;
    const changed = vi.fn();
    render(<GateOverride productId="fixture-app" deliveryId="del-1" gate={gate} onChanged={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    fireEvent.change(screen.getByPlaceholderText("Why this version may go past it"), { target: { value: "Hotfix" } });
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    expect(screen.getByRole("button", { name: "Overriding…" }).getAttribute("aria-disabled")).toBe("true");
    await act(async () => held.answer?.());
    expect(changed).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Overriding…" })).toBeNull();
    held.hold = false;
  });

  it("keeps Overriding… until the read onChanged starts has landed, then closes (AFK-11246)", async () => {
    let landed!: () => void;
    const changed = vi.fn(() => new Promise<void>((r) => (landed = r)));
    render(<GateOverride productId="fixture-app" deliveryId="del-1" gate={gate} onChanged={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    fireEvent.change(screen.getByPlaceholderText("Why this version may go past it"), { target: { value: "Hotfix" } });
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Overriding…" })).toBeTruthy();
    await act(async () => landed());
    expect(screen.queryByRole("button", { name: "Overriding…" })).toBeNull();
    expect(screen.queryByPlaceholderText("Why this version may go past it")).toBeNull();
  });

  it("unlocks Override and says so in afk's words, in the form, when its request never reaches afk (AFK-4706, AFK-11246)", async () => {
    held.unreached = true;
    const said = vi.fn();
    vi.stubGlobal("alert", said);
    const changed = vi.fn();
    render(<GateOverride productId="fixture-app" deliveryId="del-1" gate={gate} onChanged={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    fireEvent.change(screen.getByPlaceholderText("Why this version may go past it"), { target: { value: "Hotfix" } });
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Couldn't override the gate: afk couldn't be reached.");
    expect(line.closest("form")).toBeTruthy();
    await vi.waitFor(() => expect((screen.getByRole("button", { name: "Override" }) as HTMLButtonElement).disabled).toBe(false));
    expect(changed).not.toHaveBeenCalled();
    expect(said).not.toHaveBeenCalled();
  });

  it("says at the reason when it runs past its most, and overrides nothing until it doesn't (AFK-8984)", async () => {
    sent.length = 0;
    const changed = vi.fn();
    render(<GateOverride productId="fixture-app" deliveryId="del-1" gate={gate} onChanged={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    const reason = screen.getByPlaceholderText("Why this version may go past it") as HTMLInputElement;
    expect(reason.maxLength).toBe(-1);
    fireEvent.change(reason, { target: { value: "x".repeat(REASON_MAX + 1) } });
    expect(screen.getByText(tooLongWords(REASON_MAX + 1, REASON_MAX)!)).toBeTruthy();
    const override = screen.getByRole("button", { name: "Override" });
    // Locked but focusable (AFK-10591), so it says so by aria-disabled rather than disabled.
    expect(override.getAttribute("aria-disabled")).toBe("true");
    await expectAccessible(document.body, "PlaceControls");
    // Enter submits the form however the button reads; it sends nothing.
    fireEvent.submit(reason.closest("form")!);
    expect(sent).toEqual([]);
    fireEvent.change(reason, { target: { value: "Hotfix" } });
    expect(screen.queryByText(/Shorten it to send it/)).toBeNull();
    fireEvent.click(override);
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(sent).toEqual([{ url: "/api/products/fixture-app/deliveries/del-1/override", body: { gate: "soak", reason: "Hotfix" } }]);
  });
});

// AFK-10591. Override turns to Overriding… while its write is out, locked
// but keeping focus, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("Override while its write is out (AFK-10591)", () => {
  afterEach(() => {
    held.hold = false;
    held.answer = null;
  });
  it("reads Overriding… on Override, and Enter in the field sends nothing more", async () => {
    render(<GateOverride productId="fixture-app" deliveryId="del-1" gate={gate} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    const reason = screen.getByPlaceholderText("Why this version may go past it");
    fireEvent.change(reason, { target: { value: "Hotfix" } });
    const before = sent.length;
    held.hold = true;
    const button = screen.getByRole("button", { name: "Override" });
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe("Overriding…");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    fireEvent.submit(reason.closest("form")!);
    expect(sent.length).toBe(before + 1);
    await expectAccessible(document.body, "PlaceControls Overriding…");
    await act(async () => held.answer?.());
  });
});
