// @vitest-environment jsdom
//
// AFK-2052, Q8. Settings' Approvals needed and Sign-in cards read as
// accessible to axe on a hub: the steppers by group, a lowering held for
// another approver, and the Sign-in lock's switch.

import { act as actOn, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NeededRow } from "@/lib/approvals";
import { expectAccessible } from "./test-a11y";

const rows: NeededRow[] = [
  { group: "production", needed: 2, setHere: true, above: 1, aboveLabel: "All clients", fromLabel: "this product", holders: 3 },
  { group: "policy", needed: 1, setHere: false, above: 1, aboveLabel: null, fromLabel: "All clients", holders: 2 },
  { group: "guardrail", needed: 2, setHere: false, above: 2, aboveLabel: null, fromLabel: null, holders: 2 },
];

const payloads: Record<string, unknown> = {
  "/api/approvals-needed": {
    others: ["Example Approver"],
    hub: true,
    canEdit: true,
    scope: "Fixture product",
    rows,
    held: [{ id: "held-1", group: "guardrail", value: 1, askedBy: null, askedByName: "Example Person", mine: false }],
  },
  "/api/sign-in-lock": {
    hub: true,
    provider: "Entra ID",
    on: false,
    canEdit: true,
    held: { id: "held-2", value: "on", askedByName: "Example Person", mine: false },
  },
};

// A read a test sets failed answers as useDetail does: no data, afk's words for why.
const failures: Record<string, string> = {};

vi.mock("@/lib/client-data", () => ({
  useDetail: (endpoint: string) => {
    const path = endpoint.split("?")[0];
    const failure = failures[path] ?? null;
    return { data: failure === null ? (payloads[path] ?? null) : null, failure, missing: false, setData: () => {}, refresh: () => reading() };
  },
  useDelayed: () => true,
  mutate: async () => {
    await held;
    return { ok: true, status: 200, data: {} };
  },
}));

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** The card's read of its own URL: where set, refresh() waits on it. */
let reading: () => unknown = () => {};

const { ApprovalsNeededCard, SignInCard } = await import("./ApprovalsCards");

afterEach(() => {
  cleanup();
  for (const key of Object.keys(failures)) delete failures[key];
  held = null;
  reading = () => {};
});

describe("the approvals cards", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <>
        <ApprovalsNeededCard scopeKey="product:fixture" name="Fixture product" />
        <SignInCard />
      </>,
    );
    expect(screen.getByRole("button", { name: "Lower Production approvals" })).toBeTruthy();
    expect(screen.getByRole("switch")).toBeTruthy();
    await expectAccessible(document.body, "ApprovalsCards");
  });
});

// AFK-9161. The Sign-in card is drawn only on a hub; a first read that
// failed says so in the shared line where the card goes.
describe("the Sign-in card when its read fails (AFK-9161)", () => {
  const failure = "afk didn't answer in time (HTTP 504).";

  it("says Sign-in couldn't be read, in afk's words", async () => {
    failures["/api/sign-in-lock"] = failure;
    const { container } = render(<SignInCard />);
    const line = screen.getByRole("status");
    expect(line.classList).toContain("text-muted-foreground");
    expect(line.textContent).toBe(`Sign-in couldn't be read. ${failure}`);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(container.textContent).toBe(line.textContent);
    await expectAccessible(document.body, "ApprovalsCards");
  });

  it("draws nothing while its read is held", () => {
    const held = payloads["/api/sign-in-lock"];
    delete payloads["/api/sign-in-lock"];
    try {
      const { container } = render(<SignInCard />);
      expect(container.textContent).toBe("");
    } finally {
      payloads["/api/sign-in-lock"] = held;
    }
  });
});

// AFK-10591. Each press that sends says so while its write is out, locked but
// keeping focus, as the UX standard's *A press says what it is doing until afk
// answers* has it: a button by its own word, an icon-only stepper by its name
// and a spinning glyph, and the Sign-in switch by an Asking… beside it.
describe("the approvals cards while a write is out (AFK-10591)", () => {
  let answer = () => {};
  const hold = () => {
    held = new Promise((resolve) => (answer = resolve));
  };
  /** Enter on the focused control, then the click a browser fires for it, which jsdom doesn't. */
  async function pressByKey(control: HTMLElement) {
    control.focus();
    await actOn(async () => {
      fireEvent.keyDown(control, { key: "Enter" });
      fireEvent.click(control);
      fireEvent.keyUp(control, { key: "Enter" });
    });
  }

  it("reads Raising… on a Raise, by its name and a spinning glyph", async () => {
    hold();
    render(<ApprovalsNeededCard scopeKey="product:fixture" name="Fixture product" />);
    const button = screen.getByRole("button", { name: "Raise Production approvals" });
    await pressByKey(button);
    expect(button.getAttribute("aria-label")).toBe("Raising Production approvals…");
    expect(button.querySelector(".animate-spin")).not.toBeNull();
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    // Only the pressed row says so; another row's Raise is locked but keeps its name.
    expect(screen.getByRole("button", { name: "Raise Policy approvals" }).getAttribute("aria-disabled")).toBe("true");
    await expectAccessible(document.body, "ApprovalsNeededCard Raising…");
    await actOn(async () => answer());
  });

  it("reads Asking… on the lowering's Ask", async () => {
    hold();
    render(<ApprovalsNeededCard scopeKey="product:fixture" name="Fixture product" />);
    fireEvent.click(screen.getByRole("button", { name: "Lower Production approvals" }));
    await screen.findByRole("dialog");
    const button = screen.getByRole("button", { name: "Ask Example Approver" });
    await pressByKey(button);
    expect(button.textContent).toBe("Asking…");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, "ApprovalsNeededCard Asking…");
    await actOn(async () => answer());
  });

  it("reads Asking… beside the Sign-in switch, read-only and focused, its name unchanged", async () => {
    hold();
    const lock = payloads["/api/sign-in-lock"];
    payloads["/api/sign-in-lock"] = { ...(lock as object), held: null };
    try {
      render(<SignInCard />);
      /** The switch's accessible name, as Testing Library computes it. */
      const nameOf = () => {
        let name = "";
        screen.getByRole("switch", { name: (n) => ((name = n), true) });
        return name;
      };
      const sw = screen.getByRole("switch");
      const before = nameOf();
      expect(before).toMatch(/^Roles from Entra ID only\s*When on, every role comes from a Entra ID group/);
      await pressByKey(sw);
      expect(screen.getByRole("status").textContent).toBe("Asking…");
      expect(sw.getAttribute("aria-readonly")).toBe("true");
      expect(sw.getAttribute("aria-checked")).toBe("false");
      expect(document.activeElement).toBe(sw);
      expect(nameOf()).toBe(before);
      expect(before).not.toContain("Asking");
      await expectAccessible(document.body, "SignInCard Asking…");
      await actOn(async () => answer());
    } finally {
      payloads["/api/sign-in-lock"] = lock;
    }
  });
});

// AFK-11892. Raising… stands past the write's answer until the count is read back.
it("keeps Raising… until the read after the write lands, then shows the raised count (AFK-11892)", async () => {
  const needed = payloads["/api/approvals-needed"] as { rows: NeededRow[] };
  let land = () => {};
  reading = () => new Promise<void>((resolve) => (land = resolve));
  try {
    render(<ApprovalsNeededCard scopeKey="product:fixture" name="Fixture product" />);
    await actOn(async () => fireEvent.click(screen.getByRole("button", { name: "Raise Production approvals" })));
    // The write has answered; its read is out.
    const button = screen.getByRole("button", { name: "Raising Production approvals…" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("group", { name: "Production approvals" }).textContent).toBe("2");
    await actOn(async () => {
      payloads["/api/approvals-needed"] = { ...needed, rows: [{ ...rows[0], needed: 3 }, ...rows.slice(1)] };
      land();
    });
    expect(screen.queryByRole("button", { name: "Raising Production approvals…" })).toBeNull();
    expect(screen.getByRole("button", { name: "Raise Production approvals" }).getAttribute("aria-disabled")).not.toBe("true");
    expect(screen.getByRole("group", { name: "Production approvals" }).textContent).toBe("3");
  } finally {
    payloads["/api/approvals-needed"] = needed;
  }
});
