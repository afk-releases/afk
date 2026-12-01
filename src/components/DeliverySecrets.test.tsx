// @vitest-environment jsdom
//
// AFK-2052, Q8. A client's delivery secrets read as accessible to axe with
// rows, and with the add dialog open.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

let check: { holders: string[]; born: "identity" | "key" | null } = { holders: [], born: null };
const mutate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/client-data", () => ({
  failureWords: () => "failed",
  useDetail: (url: string) => ({
    // The Remove dialog's read of one secret (AFK-8310).
    data: /\/delivery-secrets\/[^/]+$/.test(url) ? check : {
      secrets: [
        { name: "hub-deliverer", ref: "delivery-secret:acme/hub-deliverer" },
        { name: "fixture-registry", ref: "delivery-secret:acme/fixture-registry" },
      ],
    },
    setData: () => {},
    refresh: () => {},
    missing: false,
    failure: null,
  }),
  mutate,
}));

const { default: DeliverySecrets } = await import("./DeliverySecrets");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const UNREACHED = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };

describe("the delivery secrets", () => {
  it("reads as accessible to axe with secrets listed (Q8)", async () => {
    render(<DeliverySecrets clientId="acme" />);
    screen.getByText("hub-deliverer");
    await expectAccessible(document.body, "DeliverySecrets");
  });

  it("reads as accessible to axe with the add dialog open (Q8)", async () => {
    render(<DeliverySecrets clientId="acme" />);
    fireEvent.click(screen.getByRole("button", { name: "+ Delivery secret" }));
    await screen.findByRole("dialog");
    await expectAccessible(document.body, "DeliverySecrets open");
  });

  // AFK-9817, `client-delivery-secrets.html`: a Vercel team is the client's connection, so nothing of Vercel shows here.
  it("shows no Vercel parts: no Connect Vercel, no line about the integration, no team", () => {
    render(<DeliverySecrets clientId="acme" />);
    expect(screen.queryByRole("button", { name: /Connect Vercel/ })).toBeNull();
    expect(screen.queryByText(/Vercel/)).toBeNull();
  });

  // AFK-8310: a row's Remove, through a dialog that names the secret and says what holds it.
  it("removes a secret nothing names from its row's menu, by its own route (Q8)", async () => {
    check = { holders: [], born: null };
    mutate.mockResolvedValue({ ok: true, status: 200, data: { secrets: [] } });
    render(<DeliverySecrets clientId="acme" />);
    fireEvent.click(screen.getByRole("button", { name: "More for hub-deliverer" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    screen.getByText("Remove hub-deliverer?");
    await expectAccessible(document.body, "DeliverySecrets remove");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(mutate).toHaveBeenCalledWith("/api/clients/acme/delivery-secrets/hub-deliverer", expect.objectContaining({ method: "DELETE" })));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
  });

  it("holds Remove while something names the secret, and warns where afk made its key", async () => {
    check = { holders: ["the target hub on Shop"], born: "identity" };
    render(<DeliverySecrets clientId="acme" />);
    fireEvent.click(screen.getByRole("button", { name: "More for hub-deliverer" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    await screen.findByRole("dialog");
    screen.getByText("It can't be removed while the target hub on Shop names it. Change or remove that first.");
    screen.getByText(/Revoke the certificate at Apple first/);
    expect((screen.getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

// AFK-11246: a press afk never got reads in its dialog, as role="alert", and the dialog stays.
describe("the delivery secrets' presses that failed (AFK-11246)", () => {
  it("reads an add afk never got in the add dialog, never in the browser's alert()", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    mutate.mockResolvedValueOnce(UNREACHED);
    render(<DeliverySecrets clientId="acme" />);
    fireEvent.click(screen.getByRole("button", { name: "+ Delivery secret" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(screen.getByPlaceholderText("Name, e.g. hub-deliverer"), { target: { value: "fixture-key" } });
    fireEvent.change(screen.getByPlaceholderText("Paste the value"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(dialog.contains(line)).toBe(true);
    expect(screen.getByRole("button", { name: "Add" })).toBeTruthy();
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads a removal afk never got in the remove dialog, never in the browser's alert()", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    check = { holders: [], born: null };
    mutate.mockResolvedValueOnce(UNREACHED);
    render(<DeliverySecrets clientId="acme" />);
    fireEvent.click(screen.getByRole("button", { name: "More for hub-deliverer" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(dialog.contains(line)).toBe(true);
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(alert).not.toHaveBeenCalled();
  });
});
