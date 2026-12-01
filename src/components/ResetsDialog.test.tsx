// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountWithClients } from "@/lib/domain/clients";
import { expectAccessible } from "./test-a11y";

/* AFK-10638: a Claude subscription's resets in hand, recorded off its ⋯ menu. */

const sent: unknown[] = [];
const OK = { ok: true, status: 200, data: { accounts: [] } } as { ok: boolean; status: number; data: unknown; line?: string };
/** What afk answers a save; a test sets a failure. */
let answer = OK;
vi.mock("@/lib/client-data", async (original) => ({
  ...(await original<typeof import("@/lib/client-data")>()),
  mutate: async (_url: string, opts: { body?: unknown }) => {
    sent.push(opts.body);
    return answer;
  },
}));

const { default: ResetsDialog } = await import("./ResetsDialog");

afterEach(() => {
  cleanup();
  sent.length = 0;
  answer = OK;
  vi.restoreAllMocks();
});

const account = (over: Partial<AccountWithClients> = {}): AccountWithClients =>
  ({
    id: "a1",
    name: "ops@acme",
    provider: "subscription",
    tokenPath: "",
    providerSettings: {},
    modelMap: {},
    isDefault: false,
    tokenRefusedAt: null,
    holder: { id: "p1", name: "Jo" },
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    clients: [],
    products: [],
    inheriting: [],
    ...over,
  }) as AccountWithClients;

describe("a subscription's resets", () => {
  it("reads as accessible to axe, in the Words table's words", async () => {
    render(<ResetsDialog account={account()} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Resets for ops@acme" })).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).toContain(
      "Resets Anthropic has given this subscription that haven’t been used. afk counts them as room, so new work starts rather than waiting for the week to reset, and tells Jo when using one gains most. A reset is used on claude.ai, signed in as ops@acme.",
    );
    expect((screen.getByLabelText("Resets held") as HTMLInputElement).placeholder).toBe("None");
    expect((screen.getByLabelText("Usable until") as HTMLInputElement).type).toBe("date");
    expect(screen.getByLabelText("Usable until").getAttribute("aria-describedby")).toBe("resets-until-help");
    await expectAccessible(document.body, "ResetsDialog");
  });

  it("tells the Admins where nobody holds it, and fills what is recorded", () => {
    render(<ResetsDialog account={account({ holder: null, resets: { held: 2, until: "2026-12-10", recordedAt: null, usedAt: null } })} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByRole("dialog").textContent).toContain("and tells the Admins when using one gains most");
    expect((screen.getByLabelText("Resets held") as HTMLInputElement).value).toBe("2");
    expect((screen.getByLabelText("Usable until") as HTMLInputElement).value).toBe("2026-12-10");
  });

  it("sends the count and the day as typed", async () => {
    const saved = vi.fn();
    render(<ResetsDialog account={account()} onClose={() => {}} onSaved={saved} />);
    fireEvent.change(screen.getByLabelText("Resets held"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Usable until"), { target: { value: "2026-12-10" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(sent).toEqual([{ resets: { held: "1", until: "2026-12-10" } }]);
    expect(saved).toHaveBeenCalledWith([]);
  });

  // AFK-11246: a save afk never got reads in the dialog, as role="alert", and the dialog stays.
  it("reads a save that failed in the dialog, never in the browser's alert()", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    answer = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    const saved = vi.fn();
    render(<ResetsDialog account={account()} onClose={() => {}} onSaved={saved} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(screen.getByRole("dialog").contains(line)).toBe(true);
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(saved).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });
});
