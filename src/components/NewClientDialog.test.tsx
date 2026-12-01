// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sender } from "./useWrite";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/client-data", () => ({ mutate: vi.fn() }));

const send = vi.fn(async () => ({ ok: true, status: 200, data: {} })) as unknown as import("./useWrite").Sender;
const { default: NewClientDialog } = await import("./NewClientDialog");

afterEach(() => cleanup());

describe("New client", () => {
  it("reads as accessible to axe, open with a name and prefix typed (Q8)", async () => {
    render(<NewClientDialog send={send} onClose={() => {}} onCreated={() => {}} />);
    expect(screen.getByRole("dialog", { name: "New client" })).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("Name, e.g. Acme Corp"), { target: { value: "Acme Corp" } });
    fireEvent.change(screen.getByPlaceholderText("Todo prefix, e.g. ACME — optional"), { target: { value: "acme" } });
    expect(screen.getByDisplayValue("ACME")).toBeTruthy();
    await expectAccessible(document.body, "NewClientDialog");
  });

  // AFK-11246: Creating… stands until afk answers, and a failure reads inside the dialog as role="alert", never the browser's alert().
  it("says inside the dialog, as an alert, that afk couldn't be reached, with Creating… until afk answers", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    let answer: () => void = () => {};
    const failing = vi.fn(() => new Promise((r) => (answer = () => r({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." })))) as unknown as Sender;
    const onCreated = vi.fn();
    render(<NewClientDialog send={failing} onClose={() => {}} onCreated={onCreated} />);
    fireEvent.change(screen.getByPlaceholderText("Name, e.g. Acme Corp"), { target: { value: "Acme Corp" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(screen.getByRole("button", { name: "Creating…" })).toHaveProperty("disabled", true);
    answer();
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(screen.getByRole("dialog", { name: "New client" }).contains(line)).toBe(true);
    expect(screen.getByRole("button", { name: "Create" })).toHaveProperty("disabled", false);
    expect(onCreated).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
    alert.mockRestore();
  });
});
