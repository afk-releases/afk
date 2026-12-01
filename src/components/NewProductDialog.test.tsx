// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sender } from "./useWrite";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/client-data", () => ({
  mutate: vi.fn(),
  useDetail: () => ({
    data: {
      clients: [
        { id: "personal", name: "Personal", slug: "personal" },
        { id: "c1", name: "Acme", slug: "acme" },
      ],
    },
    missing: false,
    refresh: () => {},
  }),
}));

const send = vi.fn(async () => ({ ok: true, status: 200, data: {} })) as unknown as import("./useWrite").Sender;
const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const { default: NewProductDialog } = await import("./NewProductDialog");

afterEach(() => cleanup());

describe("New product", () => {
  it("reads as accessible to axe, open with its client picker (Q8)", async () => {
    render(<NewProductDialog send={send} onClose={() => {}} onCreated={() => {}} />);
    expect(screen.getByRole("dialog", { name: "New product" })).toBeTruthy();
    expect(screen.getByRole("combobox")).toBeTruthy();
    await expectAccessible(document.body, "NewProductDialog");
  });

  it("reads as accessible to axe, open from a client's page (Q8)", async () => {
    render(<NewProductDialog send={send} clientId="c1" onClose={() => {}} onCreated={() => {}} />);
    expect(screen.getByRole("dialog", { name: "New product" })).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    await expectAccessible(document.body, "NewProductDialog on a client");
  });

  // AFK-2647: who runs it. afk is the dialog as it was; another team takes no goals and continues on its own page.
  it("asks who runs it, and Another team continues to a page of its own with the name", async () => {
    render(<NewProductDialog send={send} clientId="c1" onClose={() => {}} onCreated={() => {}} />);
    expect((screen.getByRole("radio", { name: /^afk/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByLabelText(/Goals/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Team API" } });
    fireEvent.click(screen.getByRole("radio", { name: /^Another team/ }));
    expect(screen.queryByLabelText(/Goals/)).toBeNull();
    await expectAccessible(document.body, "NewProductDialog for another team");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(push).toHaveBeenCalledWith("/c/acme/products/new?name=Team%20API");
  });

  // AFK-11246: Creating… stands until afk answers, and a failure reads inside the dialog as role="alert", never the browser's alert().
  it("says inside the dialog, as an alert, that afk couldn't be reached, with Creating… until afk answers", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    let answer: () => void = () => {};
    const failing = vi.fn(() => new Promise((r) => (answer = () => r({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." })))) as unknown as Sender;
    const onCreated = vi.fn();
    render(<NewProductDialog send={failing} clientId="c1" onClose={() => {}} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "fixture" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(screen.getByRole("button", { name: "Creating…" })).toHaveProperty("disabled", true);
    answer();
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(screen.getByRole("dialog", { name: "New product" }).contains(line)).toBe(true);
    expect(screen.getByRole("button", { name: "Create" })).toHaveProperty("disabled", false);
    expect(onCreated).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
    alert.mockRestore();
  });
});
