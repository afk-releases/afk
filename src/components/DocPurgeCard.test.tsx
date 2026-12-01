// @vitest-environment jsdom
//
// AFK-6802. Purge a deleted document in Settings at All clients: the id's
// lookup, what it found, and the dialog that confirms the purge, each read
// as accessible to axe, and the purge is sent only on the dialog's Purge.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

const sent: unknown[] = [];
const ANSWERED = async () => ({ ok: true, status: 200, data: { ok: true, title: "Copied rows", purged: 3 } as unknown });
const state = { admin: true, answer: ANSWERED };
vi.mock("./useWrite", () => ({
  useWrite: () =>
    state.admin
      ? async (opts: { body?: unknown }) => {
          sent.push(opts.body);
          return state.answer();
        }
      : null,
}));

const { DocPurgeCard } = await import("./DocPurgeCard");
// The real sender, for a purge whose `fetch` is stubbed rather than its answer (AFK-4706).
const { mutate } = await import("@/lib/client-data");

afterEach(() => {
  cleanup();
  state.answer = ANSWERED;
  vi.unstubAllGlobals();
  sent.length = 0;
});

const found = (body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })));

async function lookUp(id: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "Deleted document's id" }), { target: { value: id } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Look up" }));
  });
}

describe("the Purge a deleted document card", () => {
  it("looks a deleted document up, confirms, and purges it, accessible to axe throughout", async () => {
    state.admin = true;
    found({ found: { state: "deleted", title: "Copied rows", owner: "AFK-1", versions: 3, deletedAt: "2026-11-12T10:52:00Z" } });
    render(<DocPurgeCard />);
    await expectAccessible(document.body, "DocPurgeCard");
    await lookUp("doc-1");
    expect(document.body.textContent).toContain("“Copied rows”, last owned by AFK-1");
    expect(document.body.textContent).toContain("3 versions kept");
    await expectAccessible(document.body, "DocPurgeCard");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Purge…" }));
    });
    await screen.findByRole("dialog");
    expect(document.body.textContent).toContain("All 3 versions are removed for good");
    expect(sent).toEqual([]);
    await expectAccessible(document.body, "DocPurgeCard");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Purge" }));
    });
    expect(sent).toEqual([{ id: "doc-1" }]);
    expect(screen.getByRole("status").textContent).toBe("Purged 3 versions of “Copied rows”.");
  });

  async function pressPurge() {
    found({ found: { state: "deleted", title: "Copied rows", owner: "AFK-1", versions: 3, deletedAt: "2026-11-12T10:52:00Z" } });
    render(<DocPurgeCard />);
    await lookUp("doc-1");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Purge…" }));
    });
    await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Purge" }));
    });
  }

  it("says what it is doing while the purge is under way", async () => {
    state.admin = true;
    let answer: (v: Awaited<ReturnType<typeof ANSWERED>>) => void = () => {};
    state.answer = () => new Promise((r) => (answer = r));
    await pressPurge();
    const pressed = screen.getByRole("button", { name: "Purging…" });
    expect(pressed.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("button", { name: "Cancel" }).getAttribute("aria-disabled")).toBe("true");
    await act(async () => answer({ ok: true, status: 200, data: { ok: true, title: "Copied rows", purged: 3 } }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Purged 3 versions of “Copied rows”.");
  });

  it("unlocks and says so in afk's words when the purge never reaches afk", async () => {
    state.admin = true;
    state.answer = () => {
      vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
      return mutate("/api/doc-purge", { method: "DELETE", body: { id: "doc-1" } });
    };
    await pressPurge();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("afk couldn't be reached. Look it up again to see whether it was purged.");
    expect(screen.getByRole("button", { name: "Look up" }).getAttribute("aria-disabled")).not.toBe("true");
  });

  it("reads a reply that isn't afk's JSON in afk's words, a 504 saying it may still go through", async () => {
    state.admin = true;
    state.answer = () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } })));
      return mutate("/api/doc-purge", { method: "DELETE", body: { id: "doc-1" } });
    };
    await pressPurge();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("afk answered 504: upstream request timeout. It may still go through. Look it up again to see whether it was purged.");
  });

  it("reads a lookup that never reaches afk in afk's words", async () => {
    state.admin = true;
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    render(<DocPurgeCard />);
    await lookUp("doc-3");
    expect(screen.getByRole("status").textContent).toBe("afk couldn't be reached.");
    expect(screen.getByRole("button", { name: "Look up" })).toBeTruthy();
  });

  it("offers no purge for a document that still exists", async () => {
    state.admin = true;
    found({ found: { state: "exists", title: "Live notes" } });
    render(<DocPurgeCard />);
    await lookUp("doc-2");
    expect(document.body.textContent).toContain("“Live notes” still exists. Delete it first");
    expect(screen.queryByRole("button", { name: "Purge…" })).toBeNull();
  });

  it("is drawn disabled, saying who may, for anyone but an Admin at All clients", async () => {
    state.admin = false;
    render(<DocPurgeCard />);
    expect(screen.getByRole("textbox", { name: "Deleted document's id" })).toHaveProperty("disabled", true);
    expect(document.body.textContent).toContain("Only an Admin at All clients purges a document.");
    await expectAccessible(document.body, "DocPurgeCard");
  });
});
