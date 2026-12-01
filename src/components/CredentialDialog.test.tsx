// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CredentialView } from "@/lib/domain/credentials";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/client-data", () => ({ mutate: vi.fn() }));

const { mutate } = await import("@/lib/client-data");
const { default: CredentialDialog } = await import("./CredentialDialog");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const credential: CredentialView = {
  id: "cr1",
  envVar: "KUBECONFIG",
  jobs: ["do", "verify"],
  todos: ["FXC-12"],
  writtenAt: "2026-10-20T10:00:00.000Z",
  createdAt: "2026-10-01T10:00:00.000Z",
  retiredAt: null,
  retired: false,
};

describe("A credential's dialog", () => {
  it("reads as accessible to axe, open to add one on a product (Q8)", async () => {
    render(<CredentialDialog base="/api/products/p1/credentials" mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Add a credential" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Handed to" })).toBeTruthy();
    expect(screen.getByPlaceholderText("Paste the file's contents")).toBeTruthy();
    await expectAccessible(document.body, "CredentialDialog");
  });

  it("reads as accessible to axe, open to change a credential's reach (Q8)", async () => {
    render(<CredentialDialog base="/api/products/p1/credentials" mode={{ kind: "jobs", credential }} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Change reach · KUBECONFIG" })).toBeTruthy();
    expect(screen.getByDisplayValue("FXC-12")).toBeTruthy();
    await expectAccessible(document.body, "CredentialDialog jobs");
  });

  it("reads as accessible to axe, open to remove a credential (Q8)", async () => {
    render(<CredentialDialog base="/api/clients/c1/credentials" mode={{ kind: "remove", credential }} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Remove credential · KUBECONFIG" })).toBeTruthy();
    await expectAccessible(document.body, "CredentialDialog remove");
  });
});

// AFK-11246: a press afk never got reads in the dialog, as role="alert", and the dialog stays.
describe("A credential's dialog whose press failed (AFK-11246)", () => {
  it("reads a removal afk never got in the dialog, never in the browser's alert()", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    vi.mocked(mutate).mockResolvedValueOnce({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." } as never);
    const saved = vi.fn();
    render(<CredentialDialog base="/api/clients/c1/credentials" mode={{ kind: "remove", credential }} onClose={() => {}} onSaved={saved} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    });
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(screen.getByRole("dialog").contains(line)).toBe(true);
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(saved).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });
});
