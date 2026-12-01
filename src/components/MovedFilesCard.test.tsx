// @vitest-environment jsdom
//
// AFK-10955. Secret files left on afk-home in Settings at All clients: each
// file the move into OpenBao left, a Delete only where it reads back, and
// the dialog that confirms it, each read as accessible to axe, and the
// delete is sent only on the dialog's Delete.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

const sent: unknown[] = [];
const state = { admin: true, reads: true };
vi.mock("./useWrite", () => ({
  useReadsAtAll: () => state.reads,
  useWrite: () =>
    state.admin
      ? async (opts: { body?: unknown }) => {
          sent.push(opts.body);
          return { ok: true, status: 200, data: { ok: true, what: "delivery secret registry of Acme" } as unknown };
        }
      : null,
}));

const { MovedFilesCard } = await import("./MovedFilesCard");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sent.length = 0;
  state.admin = true;
  state.reads = true;
});

const LEFT = [
  { file: "/data/secrets/delivery/acme/registry.json", what: "delivery secret registry of Acme", movedAt: "2026-11-26T22:24:38Z", deletable: true, why: null },
  { file: "/data/secrets/delivery/acme/rotated.json", what: "delivery secret rotated of Acme", movedAt: "2026-11-26T22:24:38Z", deletable: false, why: "OpenBao holds a different value from the file's" },
];
const listed = (files: unknown[]) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ files }), { status: 200, headers: { "content-type": "application/json" } })));

describe("the Secret files left on afk-home card", () => {
  it("lists each file, offers Delete only where it reads back, confirms, and deletes, accessible to axe throughout", async () => {
    listed(LEFT);
    render(<MovedFilesCard />);
    await screen.findByText(LEFT[0].file);
    await expectAccessible(document.body, "MovedFilesCard");
    expect(document.body.textContent).toContain("Held delivery secret registry of Acme");
    expect(document.body.textContent).toContain("afk won’t delete it: OpenBao holds a different value from the file's.");
    expect(screen.getAllByRole("button", { name: "Delete…" })).toHaveLength(1);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    });
    await screen.findByRole("dialog");
    expect(sent).toEqual([]);
    await expectAccessible(document.body, "MovedFilesCard");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    });
    expect(sent).toEqual([{ file: LEFT[0].file }]);
    expect(screen.getByRole("status").textContent).toBe(`Deleted ${LEFT[0].file}.`);
  });

  it("says when none is left", async () => {
    listed([]);
    render(<MovedFilesCard />);
    await screen.findByText(/None: afk’s home holds no file/);
    await expectAccessible(document.body, "MovedFilesCard");
  });

  it("offers no Delete to anyone but an Admin, and reads nothing for one who may not see the list", async () => {
    listed(LEFT);
    state.admin = false;
    render(<MovedFilesCard />);
    await screen.findByText(LEFT[0].file);
    expect(screen.queryByRole("button", { name: "Delete…" })).toBeNull();
    cleanup();
    state.reads = false;
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(<MovedFilesCard />);
    expect(document.body.textContent).toContain("Only an Admin at All clients sees the secret files left on afk-home.");
    expect(fetch).not.toHaveBeenCalled();
  });
});
