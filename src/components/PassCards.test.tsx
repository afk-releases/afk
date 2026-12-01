// @vitest-environment jsdom
//
// AFK-2052, Q8. The passes' cards read as accessible to axe: a pass's
// schedule with its interval stepper, the codebase pass's commit meter,
// and the UX pass run by hand.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/lib/domain/products";
import { expectAccessible } from "./test-a11y";

/** What a write answers: at once, unless a test holds it to see the press while it is out. */
let answer: () => Promise<unknown> = async () => ({ ok: true, status: 200, data: {} });
const mutate = vi.fn((..._args: unknown[]) => answer());
// `useDelayed` passes Loading's 200 ms wait at once.
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  mutate: (...args: unknown[]) => mutate(...args),
  useDelayed: () => true,
}));

/** A write the test answers when it chooses. */
function held(): { release: (res?: object) => void } {
  let release: (res?: object) => void = () => {};
  answer = () => new Promise((r) => (release = (res) => r(res ?? { ok: true, status: 200, data: {} })));
  return { release: (res) => release(res) };
}

const { ArchPassCard, PassScheduleCard, UxPassCard } = await import("./PassCards");

afterEach(() => {
  cleanup();
  answer = async () => ({ ok: true, status: 200, data: {} });
});

// Only the fields the cards read.
const product = {
  id: "fixture-product",
  name: "Fixture product",
  archPassIntervalDays: 5,
  archPassIntervalCommits: 200,
  uxPassIntervalDays: null,
  securityPassIntervalDays: 7,
  lastArchPassAt: "2026-10-20T08:00:00.000Z",
  lastUxPassAt: null,
  lastSecurityPassAt: "2026-10-18T08:00:00.000Z",
  operationsPassIntervalDays: 28,
  lastOperationsPassAt: null,
  lastOperationsPassPlaces: [],
  rolesOn: ["tech_lead", "ux_manager", "security_lead", "ops_manager"],
} as unknown as Product;

describe("the passes' cards", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <>
        <PassScheduleCard product={product} pass="architecture" commitsSinceArchPass={394} onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} />
        <PassScheduleCard product={product} pass="security" onChanged={() => {}} onRunPass={() => {}} runPassBusy="security" />
        <PassScheduleCard product={product} pass="operations" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} notDue="Not due until the Ops policy names a place that serves people" />
        <ArchPassCard commitsSinceArchPass={34} everRun onArchPass={() => {}} archPassBusy={false} />
        <UxPassCard lastUxPassAt="2026-10-15T08:00:00.000Z" onUxPass={() => {}} uxPassBusy={false} />
      </>,
    );
    await expectAccessible(document.body, "PassCards");
  });

  it("shows the codebase pass's commit count and sets it in steps of 50 (AFK-2561)", async () => {
    mutate.mockClear();
    const onChanged = vi.fn();
    render(
      <PassScheduleCard product={product} pass="architecture" commitsSinceArchPass={394} onChanged={onChanged} onRunPass={() => {}} runPassBusy={null} />,
    );
    expect(screen.getByText("200 commits")).toBeTruthy();
    expect(screen.getByText(/394 commits/)).toBeTruthy();
    const group = screen.getByRole("group", { name: "Codebase pass commit count" });
    fireEvent.click(group.querySelector('[aria-label="Raise the commits between passes"]')!);
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(mutate).toHaveBeenCalledWith("/api/products/fixture-product", expect.objectContaining({ method: "PATCH", body: { archPassIntervalCommits: 250 } }));
    // afk holds 250 now, though the page's product still reads 200: the stepper steps from what it shows (AFK-11245).
    expect(group.textContent).toContain("250 commits");
    fireEvent.click(group.querySelector('[aria-label="Lower the commits between passes"]')!);
    await vi.waitFor(() => expect(mutate).toHaveBeenCalledTimes(2));
    expect(mutate).toHaveBeenLastCalledWith("/api/products/fixture-product", expect.objectContaining({ body: { archPassIntervalCommits: 200 } }));
  });

  describe("a schedule's stepper, a press afk only records (AFK-11245)", () => {
    const card = (p: Product, onChanged: () => unknown = () => {}) => (
      <PassScheduleCard product={p} pass="security" onChanged={onChanged} onRunPass={() => {}} runPassBusy={null} />
    );
    const days = () => screen.getByRole("group", { name: "Security pass schedule" });
    const raise = () => days().querySelector('[aria-label="Raise the days between passes"]') as HTMLButtonElement;

    it("draws the new figure and its caption at once, greys nothing and keeps focus while the write is out", () => {
      const out = held();
      mutate.mockClear();
      render(card(product));
      raise().focus();
      fireEvent.click(raise());
      expect(days().textContent).toContain("8d");
      expect(document.body.textContent).toContain("every 8 days");
      expect({ disabled: raise().disabled, focused: document.activeElement === raise() }).toEqual({ disabled: false, focused: true });
      out.release();
    });

    it("draws a second press and sends it after the first, so afk ends on the figure shown", async () => {
      const out = held();
      mutate.mockClear();
      render(card(product));
      fireEvent.click(raise());
      fireEvent.click(raise());
      expect(days().textContent).toContain("9d");
      expect(mutate).toHaveBeenCalledTimes(1);
      await act(async () => out.release());
      await vi.waitFor(() => expect(mutate).toHaveBeenCalledTimes(2));
      expect(mutate.mock.calls.map((c) => (c[1] as { body: unknown }).body)).toEqual([{ securityPassIntervalDays: 8 }, { securityPassIntervalDays: 9 }]);
      await act(async () => out.release());
      expect(days().textContent).toContain("9d");
    });

    it("keeps the drawn figure over a read that lands while the write is out, or began before afk answered", async () => {
      const out = held();
      let landRead = () => {};
      const onChanged = () => new Promise<void>((r) => (landRead = r));
      const { rerender } = render(card(product, onChanged));
      fireEvent.click(raise());
      rerender(card({ ...product }, onChanged));
      expect(days().textContent).toContain("8d");
      await act(async () => out.release());
      rerender(card({ ...product }, onChanged));
      expect(days().textContent).toContain("8d");
      rerender(card({ ...product, securityPassIntervalDays: 8 } as Product, onChanged));
      await act(async () => landRead());
      expect(days().textContent).toContain("8d");
    });

    it("goes back to what afk holds on a refusal, and says why under the steppers", async () => {
      const out = held();
      render(card(product));
      fireEvent.click(raise());
      await act(async () => out.release({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." }));
      expect(days().textContent).toContain("7d");
      expect(screen.getByRole("alert").textContent).toBe("Couldn't change the security pass's schedule: afk couldn't be reached.");
      await expectAccessible(document.body, "PassCards refused");
    });
  });

  it("says while its due pass waits for money, and nothing otherwise (AFK-1948)", () => {
    const { rerender } = render(
      <PassScheduleCard product={product} pass="security" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} moneyWait="Waits for money: the last 7 days spent $1,050, a week at $150 a day." />,
    );
    expect(screen.getByText("Waits for money: the last 7 days spent $1,050, a week at $150 a day.")).toBeTruthy();
    rerender(<PassScheduleCard product={product} pass="security" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} />);
    expect(screen.queryByText(/Waits for money/)).toBeNull();
  });

  it("reads Loading… in the money line's place until the money-wait read answers (AFK-8506)", () => {
    render(<PassScheduleCard product={product} pass="security" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} moneyWaitRead={{ failure: null }} />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(/Waits for money/)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says the money-wait read failed in the shared line, muted, and claims no wait (AFK-8506)", async () => {
    render(
      <PassScheduleCard product={product} pass="security" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} moneyWaitRead={{ failure: "afk couldn't be reached." }} />,
    );
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("What this pass waits for couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText(/Waits for money/)).toBeNull();
    await expectAccessible(document.body, "PassCards money-wait failed");
  });

  it("reads Loading… in the not-due line's place until the /watched read answers (AFK-8506)", () => {
    render(<PassScheduleCard product={product} pass="operations" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} notDueRead={{ failure: null }} />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(/Not due until/)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says the /watched read failed in the shared line, muted, and claims neither due nor not (AFK-8506)", async () => {
    render(
      <PassScheduleCard product={product} pass="operations" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} notDueRead={{ failure: "afk couldn't be reached." }} />,
    );
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("When this pass is next due couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText(/Not due until/)).toBeNull();
    await expectAccessible(document.body, "PassCards watched failed");
  });

  it("shows the operations pass's last run and interval, and why it isn't due while nothing serves people (AFK-2878)", async () => {
    mutate.mockClear();
    const onRunPass = vi.fn();
    const { rerender } = render(
      <PassScheduleCard product={product} pass="operations" onChanged={() => {}} onRunPass={onRunPass} runPassBusy={null} notDue="Not due until the Ops policy names a place that serves people" />,
    );
    expect(screen.getByText("Operations pass")).toBeTruthy();
    expect(screen.getByText("Never run")).toBeTruthy();
    expect(screen.getByText("28d")).toBeTruthy();
    expect(screen.getByText("The ops manager runs this on its own every 28 days. Run now starts it any time.")).toBeTruthy();
    expect(screen.getByText("Not due until the Ops policy names a place that serves people")).toBeTruthy();
    // Run now still runs it.
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    expect(onRunPass).toHaveBeenCalledWith("operations");
    fireEvent.click(screen.getByRole("group", { name: "Operations pass schedule" }).querySelector('[aria-label="Raise the days between passes"]')!);
    await vi.waitFor(() => expect(mutate).toHaveBeenCalledWith("/api/products/fixture-product", expect.objectContaining({ body: { operationsPassIntervalDays: 29 } })));
    const run = { ...product, lastOperationsPassAt: new Date(Date.now() - 3 * 86_400_000).toISOString() } as unknown as Product;
    rerender(<PassScheduleCard product={run} pass="operations" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} />);
    expect(screen.getByText("3 days since the last pass")).toBeTruthy();
    expect(screen.queryByText(/Not due until/)).toBeNull();
  });

  it("shows the interval stepper on a product with a product manager (AFK-1906, AFK-1955)", () => {
    const managed = { ...product, rolesOn: [...product.rolesOn, "product_manager"] } as unknown as Product;
    render(<PassScheduleCard product={managed} pass="ux" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} />);
    expect(screen.getByRole("group", { name: "UX pass schedule" })).toBeTruthy();
    expect(screen.queryByText(/Runs with every demo/)).toBeNull();
  });

  it("gives no other pass a commit count", () => {
    render(<PassScheduleCard product={product} pass="security" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} />);
    expect(screen.queryByRole("group", { name: /commit count/ })).toBeNull();
  });

  it("captions the schedule truly, scheduled or not, with the role's article (AFK-1991)", () => {
    render(<PassScheduleCard product={product} pass="security" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} />);
    expect(screen.getByText("The security lead runs this on its own every 7 days. Run now starts it any time.")).toBeTruthy();
    cleanup();
    render(<PassScheduleCard product={product} pass="ux" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} />);
    expect(screen.getByText("The UX manager runs this only when someone presses Run now.")).toBeTruthy();
    cleanup();
    render(<PassScheduleCard product={product} pass="architecture" onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} />);
    expect(
      screen.getByText("The tech lead runs this on its own every 5 days or after 200 commits, whichever comes first. Run now starts it any time."),
    ).toBeTruthy();
  });
});
