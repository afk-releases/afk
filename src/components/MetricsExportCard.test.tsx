// @vitest-environment jsdom
//
// AFK-2223. Health metrics in Settings: on and failing, with its collector
// fields and credential, the dialog that confirms turning it off, and a
// change waiting for another approver, each read as accessible to axe; and a
// reader the route manifest refuses is offered no control.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

const hourAgo = () => new Date(Date.now() - 3600_000).toISOString();
const payload = () => ({
  hub: true,
  on: true,
  endpoint: "https://otel-collector.example.com:4318",
  installation: "afk-fixture",
  header: "Authorization",
  hasCredential: true,
  status: {
    sends: 1200,
    lastSentAt: hourAgo(),
    lastError: "the collector did not answer: connect ECONNREFUSED",
    lastErrorAt: hourAgo(),
    failingSince: hourAgo(),
    refused: 2,
    lastRefusal: "afk.clock.failing: afk.clock carries a secret",
  },
  canEdit: true,
  held: null as { id: string; to: string | null; askedByName: string; mine: boolean } | null,
});
const view = { data: payload(), writes: true };
vi.mock("@/lib/client-data", () => ({ useDetail: () => ({ data: view.data, refresh: () => reading() }) }));
vi.mock("./useWrite", () => ({
  useWrite: () =>
    view.writes
      ? async () => {
          await held;
          return { ok: true, status: 200, data: {} };
        }
      : null,
}));

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** The card's read of its own URL: where set, refresh() waits on it. */
let reading: () => unknown = () => {};

const { MetricsExportCard } = await import("./MetricsExportCard");

afterEach(() => {
  cleanup();
  held = null;
  reading = () => {};
});

describe("the health metrics card", () => {
  it("reads as accessible to axe, failing and with its dialog open", async () => {
    view.data = payload();
    view.writes = true;
    render(<MetricsExportCard />);
    expect(document.body.textContent).toContain("Failing since");
    expect(document.body.textContent).toContain("2 figures were held back");
    await expectAccessible(document.body, "MetricsExportCard");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    });
    await screen.findByRole("dialog");
    expect(document.body.textContent).toContain("Turn the health metrics off?");
    await expectAccessible(document.body, "MetricsExportCard");
  });

  it("reads as accessible to axe while a change waits for another approver", async () => {
    view.data = { ...payload(), held: { id: "held-1", to: "https://otel.example.com", askedByName: "Example Approver", mine: false } };
    render(<MetricsExportCard />);
    expect(document.body.textContent).toContain("Example Approver asked to send them to https://otel.example.com");
    await expectAccessible(document.body, "MetricsExportCard");
  });

  it("offers no control to a reader the route refuses", () => {
    view.data = payload();
    view.writes = false;
    render(<MetricsExportCard />);
    expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Collector endpoint" })).toHaveProperty("disabled", true);
  });
});

// AFK-10591. Each press that sends turns to the act's own word while its
// write is out, locked but keeping focus, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("the health metrics card while its write is out (AFK-10591)", () => {
  let answer = () => {};
  const hold = () => {
    held = new Promise((resolve) => (answer = resolve));
  };
  async function press(target: string | HTMLElement, word: string) {
    const button = typeof target === "string" ? screen.getByRole("button", { name: target }) : target;
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, `MetricsExportCard ${word}`);
    await act(async () => answer());
  }

  it("reads Saving… on Save", async () => {
    hold();
    view.data = payload();
    view.writes = true;
    render(<MetricsExportCard />);
    await press("Save", "Saving…");
  });

  it("reads Asking… on Ask the Guardrail approvers", async () => {
    hold();
    view.data = payload();
    view.writes = true;
    render(<MetricsExportCard />);
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await screen.findByRole("dialog");
    await press("Ask the Guardrail approvers", "Asking…");
  });

  it("reads Turning off… on Turn off away from a hub", async () => {
    hold();
    view.data = { ...payload(), hub: false };
    view.writes = true;
    render(<MetricsExportCard />);
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    const dialog = await screen.findByRole("dialog");
    await press(within(dialog).getByRole("button", { name: "Turn off" }), "Turning off…");
  });
});

// AFK-11892. Turning off… stands past the write's answer until the setting is read back.
it("keeps Turning off… until the read after the write lands, then draws the metrics off (AFK-11892)", async () => {
  view.data = { ...payload(), hub: false };
  view.writes = true;
  let land = () => {};
  reading = () => new Promise<void>((resolve) => (land = resolve));
  render(<MetricsExportCard />);
  fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
  const dialog = await screen.findByRole("dialog");
  await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" })));
  // The write has answered; its read is out.
  expect(within(dialog).getByRole("button", { name: "Turning off…" }).getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByRole("textbox", { name: "Collector endpoint", hidden: true })).toHaveProperty("disabled", true);
  await act(async () => {
    view.data = { ...view.data, on: false, endpoint: null as unknown as string, status: null as unknown as ReturnType<typeof payload>["status"] };
    land();
  });
  expect(screen.queryByRole("button", { name: "Turning off…" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
  expect(screen.getByRole("button", { name: "Turn on" })).toBeTruthy();
});
