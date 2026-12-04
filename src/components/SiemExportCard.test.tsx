// @vitest-environment jsdom
//
// AFK-2052, Q8. SIEM export in Settings — on and failing, with its collector
// fields, credential and buttons, and the dialog that confirms turning it
// off — reads as accessible to axe.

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
  waiting: 42,
  oldestWaitingAt: hourAgo(),
  behind: true,
  status: {
    sent: 1200,
    rejected: 3,
    lost: 1,
    lastSentAt: hourAgo(),
    lastError: "503 Service Unavailable",
    lastErrorAt: hourAgo(),
    failingSince: hourAgo(),
  },
  canEdit: true,
  held: null as { id: string; to: string | null; askedByName: string; mine: boolean } | null,
});
const view = { data: payload() };
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: view.data, refresh: () => reading() }),
  mutate: async () => {
    await held;
    return { ok: true, status: 200, data: {} };
  },
}));

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** The card's read of its own URL: where set, refresh() waits on it. */
let reading: () => unknown = () => {};

const { SiemExportCard } = await import("./SiemExportCard");

afterEach(() => {
  cleanup();
  held = null;
  reading = () => {};
});

describe("the SIEM export card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    view.data = payload();
    render(<SiemExportCard url="/api/siem-export" name="All clients" scopeLabel="the record at All clients" />);
    expect(document.body.textContent).toContain("Failing since");
    await expectAccessible(document.body, "SiemExportCard");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    });
    await screen.findByRole("dialog");
    expect(document.body.textContent).toContain("Turn the SIEM export off?");
    await expectAccessible(document.body, "SiemExportCard");
  });

  it("names why the collector didn't answer while the sink fails", () => {
    view.data = { ...payload(), status: { ...payload().status, lastError: "the collector did not answer: ECONNREFUSED" } };
    render(<SiemExportCard url="/api/siem-export" name="All clients" scopeLabel="the record at All clients" />);
    expect(document.body.textContent).toContain(": the collector did not answer: ECONNREFUSED. 42 records waiting.");
  });

  it("reads as accessible to axe while a change waits for another approver (Q8)", async () => {
    view.data = { ...payload(), held: { id: "held-1", to: null, askedByName: "Example Approver", mine: false } };
    render(<SiemExportCard url="/api/clients/fixture-client/siem-export" name="Fixture client" scopeLabel="Fixture client’s record" />);
    expect(document.body.textContent).toContain("Example Approver asked to turn it off");
    await expectAccessible(document.body, "SiemExportCard");
  });
});

// AFK-10591. Each press that sends turns to the act's own word while its
// write is out, locked but keeping focus, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("the SIEM export card while its write is out (AFK-10591)", () => {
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
    await expectAccessible(document.body, `SiemExportCard ${word}`);
    await act(async () => answer());
  }

  it("reads Saving… on Save", async () => {
    hold();
    view.data = payload();
    render(<SiemExportCard url="/api/siem-export" name="All clients" scopeLabel="the record at All clients" />);
    await press("Save", "Saving…");
  });

  it("reads Asking… on Ask the Guardrail approvers", async () => {
    hold();
    view.data = payload();
    render(<SiemExportCard url="/api/siem-export" name="All clients" scopeLabel="the record at All clients" />);
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await screen.findByRole("dialog");
    await press("Ask the Guardrail approvers", "Asking…");
  });

  it("reads Turning off… on Turn off away from a hub", async () => {
    hold();
    view.data = { ...payload(), hub: false };
    render(<SiemExportCard url="/api/siem-export" name="All clients" scopeLabel="the record at All clients" />);
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    const dialog = await screen.findByRole("dialog");
    await press(within(dialog).getByRole("button", { name: "Turn off" }), "Turning off…");
  });
});

// AFK-11892. Turning off… stands past the write's answer until the setting is read back.
it("keeps Turning off… until the read after the write lands, then draws the export off (AFK-11892)", async () => {
  view.data = { ...payload(), hub: false };
  let land = () => {};
  reading = () => new Promise<void>((resolve) => (land = resolve));
  render(<SiemExportCard url="/api/siem-export" name="All clients" scopeLabel="the record at All clients" />);
  fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
  const dialog = await screen.findByRole("dialog");
  await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" })));
  // The write has answered; its read is out.
  expect(within(dialog).getByRole("button", { name: "Turning off…" }).getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByRole("button", { name: "Turn off", hidden: true })).toHaveProperty("disabled", true);
  await act(async () => {
    view.data = { ...view.data, on: false, endpoint: null as unknown as string, behind: false, waiting: 0 };
    land();
  });
  expect(screen.queryByRole("button", { name: "Turning off…" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
  expect(screen.getByRole("button", { name: "Turn on" })).toBeTruthy();
});
