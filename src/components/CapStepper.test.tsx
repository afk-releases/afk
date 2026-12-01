// @vitest-environment jsdom
//
// AFK-2804, Q8. The Do-session ceiling's stepper, at both sizes, reads as
// accessible to axe. AFK-11245: a press afk only records, it draws its
// number at once and never locks.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

// Each write answers when the test lets it, so a press can be held out.
const writes: { body: unknown; answer: (refused?: boolean) => void }[] = [];
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  mutate: (_url: string, opts: { body: unknown }) =>
    new Promise((resolve) =>
      writes.push({
        body: opts.body,
        answer: (refused) => resolve(refused ? { ok: false, status: 0, data: {}, line: "afk couldn't be reached." } : { ok: true, status: 200, data: {} }),
      }),
    ),
}));
// The status poll's ceiling, which a test moves as a poll landing would.
const poll = vi.hoisted(() => ({ ceiling: 3 }));
vi.mock("./StatusProvider", () => ({
  useAppStatus: () => ({ queue: { cells: [{ kind: "local", ceiling: poll.ceiling }] } }),
  useStatusRefresh: () => () => {},
}));

const { default: CapStepper } = await import("./CapStepper");

afterEach(() => {
  cleanup();
  writes.length = 0;
  poll.ceiling = 3;
});

const group = () => screen.getByRole("group", { name: "Do sessions at once" });
const raise = () => screen.getByRole("button", { name: "One more Do session at once" }) as HTMLButtonElement;
const lower = () => screen.getByRole("button", { name: "One fewer Do session at once" }) as HTMLButtonElement;

describe("the cap stepper", () => {
  it("reads as accessible to axe at both sizes (Q8)", async () => {
    render(
      <>
        <CapStepper size="menu" />
        <CapStepper size="row" />
      </>,
    );
    expect(screen.getAllByRole("group", { name: "Do sessions at once" }).map((g) => g.textContent)).toEqual(["3", "3"]);
    await expectAccessible(document.body, "CapStepper");
  });

  it("draws a press at once and greys neither end while its write is out (AFK-11245)", () => {
    render(<CapStepper size="row" />);
    raise().focus();
    fireEvent.click(raise());
    expect(group().textContent).toBe("4");
    expect(writes.map((w) => w.body)).toEqual([{ ceiling: 4 }]);
    expect(raise().disabled).toBe(false);
    expect(lower().disabled).toBe(false);
    expect(group().getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(raise());
  });

  it("draws a second press and sends it once the first returns, so afk ends on the figure shown (AFK-11245)", async () => {
    render(<CapStepper size="row" />);
    fireEvent.click(raise());
    fireEvent.click(raise());
    expect(group().textContent).toBe("5");
    expect(writes.map((w) => w.body)).toEqual([{ ceiling: 4 }]);
    await act(async () => writes[0].answer());
    expect(writes.map((w) => w.body)).toEqual([{ ceiling: 4 }, { ceiling: 5 }]);
    await act(async () => writes[1].answer());
    expect(group().textContent).toBe("5");
  });

  it("keeps the drawn figure over a poll that lands with the old one (AFK-11245)", async () => {
    const { rerender } = render(<CapStepper size="row" />);
    fireEvent.click(raise());
    rerender(<CapStepper size="row" />);
    expect(group().textContent).toBe("4");
    await act(async () => writes[0].answer());
    rerender(<CapStepper size="row" />);
    expect(group().textContent).toBe("4");
    poll.ceiling = 4;
    rerender(<CapStepper size="row" />);
    expect(group().textContent).toBe("4");
  });

  it("goes back to the stored figure on a refusal and says why beside the stepper (AFK-11245)", async () => {
    render(<CapStepper size="row" />);
    fireEvent.click(raise());
    await act(async () => writes[0].answer(true));
    expect(group().textContent).toBe("3");
    expect(screen.getByRole("alert").textContent).toBe("Couldn't change the ceiling: afk couldn't be reached.");
    await expectAccessible(document.body, "CapStepper refused");
  });
});
