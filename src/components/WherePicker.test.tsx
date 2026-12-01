// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WhereClient } from "@/lib/domain/activity";
import { expectAccessible } from "./test-a11y";
import WherePicker from "./WherePicker";

afterEach(() => cleanup());

const places: WhereClient[] = [
  { id: "c1", name: "Acme", products: [{ id: "p1", name: "Fixture", meta: "3 open" }, { id: "p2", name: "Acme web" }] },
  { id: "c2", name: "Personal", products: [] },
];

describe("WherePicker", () => {
  it("reads as accessible to axe, open with its clients and products (Q8)", async () => {
    render(<WherePicker places={places} value={{ id: "p1", altitude: "product" }} onChange={() => {}} clients />);
    fireEvent.click(screen.getByRole("combobox", { name: "Where this exploration belongs" }));
    expect(await screen.findByRole("dialog", { name: "Where this exploration belongs" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Acme" })).toBeTruthy();
    expect(screen.getByRole("option", { name: /All of Acme/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /Fixture/, selected: true })).toBeTruthy();
    await expectAccessible(document.body, "WherePicker open");
  });

  it("moves through its options from the field with Down, across the clients, and picks with Enter", async () => {
    const onChange = vi.fn();
    render(<WherePicker places={places} value={null} onChange={onChange} clients />);
    fireEvent.click(screen.getByRole("combobox", { name: "Where this exploration belongs" }));
    const field = await screen.findByRole("combobox", { name: "Find a product or client" });
    // Base UI moves focus into the popup on an animation frame, after the
    // popup is in the document, so a loaded runner can look before it lands.
    await waitFor(() => expect(document.activeElement).toBe(field));
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /All of Personal/ }).hasAttribute("data-highlighted")).toBe(true);
    await expectAccessible(document.body, "WherePicker keys");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith({ id: "c2", altitude: "client" });
  });
});
