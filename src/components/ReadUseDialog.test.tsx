// @vitest-environment jsdom
//
// AFK-9816. ⋯ › Read by every session… on a client's Confluence connection:
// the spaces every session of the client reads, saved as a `read` body, and
// emptied on a connection that reads some, a stop.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientConnectionView } from "@/lib/connections/connect";
import { expectAccessible } from "./test-a11y";
import ReadUseDialog from "./ReadUseDialog";

afterEach(cleanup);

const connection = (scope: string | null): ClientConnectionView => ({
  id: "c1",
  clientId: "acme",
  tool: "confluence",
  toolName: "Confluence",
  reach: "acme.atlassian.net",
  name: "acme.atlassian.net on Confluence",
  signIn: "A service account",
  identity: { kind: "service", name: "afk-wiki" },
  identityLine: "afk-wiki, a service account",
  lapsesAt: null,
  checkedAt: "2026-11-24T09:00:00.000Z",
  kinds: ["wiki"],
  uses: scope ? [{ id: "u1", productId: null, productName: null, productSlug: null, purpose: "read", scope, words: "reads spaces PAY and OPS" }] : [],
  inUse: null,
  deployKey: false,
  hostKey: null,
  lands: false,
});

describe("Read by every session… (AFK-9816)", () => {
  it("reads as accessible to axe, and saves the spaces typed (Q8)", async () => {
    const send = vi.fn(async () => ({ ok: true, line: "" }));
    const done = vi.fn();
    render(<ReadUseDialog clientName="Acme" connection={connection(null)} send={send as never} onClose={() => {}} onDone={done} />);
    expect(screen.getByRole("dialog", { name: "What every session of Acme reads" })).toBeTruthy();
    expect(screen.getByText("Every session on Acme’s products reads these, and none of them writes through it. No session holds the key.")).toBeTruthy();
    await expectAccessible(document.body, "ReadUseDialog");
    fireEvent.change(screen.getByLabelText("Spaces"), { target: { value: "PAY, OPS" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(send).toHaveBeenCalledWith({ body: { read: { spaces: "PAY, OPS" } } });
  });

  it("stops the reading where the spaces are emptied, and shows a refusal on the dialog", async () => {
    const send = vi.fn(async () => ({ ok: false, line: "afk-wiki can't see space HR (Confluence said 404): its admin adds it to the space." }));
    render(<ReadUseDialog clientName="Acme" connection={connection("PAY, OPS")} send={send as never} onClose={() => {}} onDone={() => {}} />);
    expect((screen.getByLabelText("Spaces") as HTMLInputElement).value).toBe("PAY, OPS");
    fireEvent.change(screen.getByLabelText("Spaces"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Stop reading" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("can't see space HR"));
    expect(send).toHaveBeenCalledWith({ body: { read: null } });
  });
});

// AFK-9815. The same item on a token's or the reader App's code connection: every repo under its GitHub owner, or the
// repos named, which every session reads through the gateway; on another git host, the repos alone.
const code = (reach: string, scope: string | null, tool: "git" | "github" = "git"): ClientConnectionView => ({
  ...connection(null),
  tool,
  toolName: "GitHub",
  reach,
  name: "acme on GitHub",
  signIn: "A token",
  identity: { kind: "user", name: "laurence-fixture" },
  identityLine: "laurence-fixture, a GitHub user",
  kinds: ["code"],
  uses: scope ? [{ id: "u1", productId: null, productName: null, productSlug: null, purpose: "read", scope, words: "reads every repo" }] : [],
});

describe("Read by every session… on code (AFK-9815)", () => {
  it("reads as accessible to axe, and saves every repo under the owner, as the board draws it (Q8)", async () => {
    const send = vi.fn(async () => ({ ok: true, line: "" }));
    const done = vi.fn();
    render(<ReadUseDialog clientName="Acme" connection={code("https://github.com/acme", null)} send={send as never} onClose={() => {}} onDone={done} />);
    expect(screen.getByRole("dialog", { name: "What every session of Acme reads" })).toBeTruthy();
    expect((screen.getByRole("radio", { name: /Every repo/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("Whatever the token reaches under acme, now and later.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop reading" })).toBeNull();
    await expectAccessible(document.body, "ReadUseDialog");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(send).toHaveBeenCalledWith({ body: { read: { repos: "*" } } });
  });

  it("saves the repos named under the owner, shows them again, and stops the reading", async () => {
    const send = vi.fn(async () => ({ ok: true, line: "" }));
    render(<ReadUseDialog clientName="Acme" connection={code("https://github.com/acme", null)} send={send as never} onClose={() => {}} onDone={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: /These repos/ }));
    fireEvent.change(screen.getByLabelText("Repos"), { target: { value: "payments-api, ledger" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith({ body: { read: { repos: "acme/payments-api, acme/ledger" } } }));
    cleanup();
    render(<ReadUseDialog clientName="Acme" connection={code("https://github.com/acme", "https://github.com/acme/payments-api, https://github.com/acme/ledger")} send={send as never} onClose={() => {}} onDone={() => {}} />);
    expect((screen.getByRole("radio", { name: /These repos/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Repos") as HTMLInputElement).value).toBe("payments-api, ledger");
    await expectAccessible(document.body, "ReadUseDialog");
    fireEvent.click(screen.getByRole("button", { name: "Stop reading" }));
    await waitFor(() => expect(send).toHaveBeenLastCalledWith({ body: { read: null } }));
  });

  it("asks only for the repos on another git host, and names the reader App's reach on its own connection", () => {
    render(<ReadUseDialog clientName="Acme" connection={code("https://gitlab.acme.dev", null)} send={vi.fn() as never} onClose={() => {}} onDone={() => {}} />);
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByLabelText("Repos")).toBeTruthy();
    cleanup();
    render(<ReadUseDialog clientName="Acme" connection={code("acme", null, "github")} send={vi.fn() as never} onClose={() => {}} onDone={() => {}} />);
    expect(screen.getByText("Whatever afk’s reader App reaches under acme.")).toBeTruthy();
  });
});
