// @vitest-environment jsdom
//
// AFK-14492. The Confluence edit row of an artefact's facts: whose edit and
// when, read back from Confluence, with Show the edit, and Take it in and
// Turn it down for a person who steers on the product; decided, who decided
// it and how. Show the edit opens the person's change drawn as History draws
// one version against another.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import type { DiffPart } from "@/lib/domain/documents";
import type { ConfluenceEditView } from "./ArtefactConfluenceEdit";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";
import { pressWords } from "./test-press-words";

let parts: DiffPart[] | null = null;
let diffFailure: string | null = null;
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => ({
    data: url.endsWith("/confluence-edit") && !diffFailure ? { edit: { ...EDIT, base: 4, parts, cut: false } } : null,
    failure: url.endsWith("/confluence-edit") ? diffFailure : null,
    missing: false,
    refresh: async () => {},
  }),
}));

const { ConfluenceEditFact } = await import("./ArtefactConfluenceEdit");

let zone: string | undefined;
beforeAll(() => {
  zone = process.env.TZ;
  process.env.TZ = "Europe/London";
});
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});
afterEach(() => {
  diffFailure = null;
  cleanup();
  vi.unstubAllGlobals();
});

const EDIT: ConfluenceEditView = { pageVersion: 5, by: "Priya Shah", at: "2026-12-20T14:05:00.000Z", read: true, decision: null };
const as = (role: "admin" | "member" | "viewer"): Sight => ({ all: null, clients: {}, products: { p1: role } }) as Sight;
const rowFor = (role: "admin" | "member" | "viewer", edit: ConfluenceEditView = EDIT) =>
  render(
    <SightProvider sight={as(role)}>
      <ConfluenceEditFact docId="a1" productId="p1" edit={edit} />
    </SightProvider>,
  );

describe("the Confluence edit row (AFK-14492)", () => {
  it("names whose edit and when, with Show the edit, Take it in and Turn it down for a Member", async () => {
    const { container } = rowFor("member");
    expect(container.textContent).toBe("Priya Shah's edit of 20 Dec 2026, read back from Confluence. Show the edit · Take it in · Turn it down");
    await expectAccessible(container, "ArtefactConfluenceEdit row");
  });

  it("offers a Viewer only Show the edit", () => {
    const { container } = rowFor("viewer");
    expect(container.textContent).toBe("Priya Shah's edit of 20 Dec 2026, read back from Confluence. Show the edit");
  });

  it("offers no Show the edit or Take it in where afk couldn't read the page back", () => {
    const { container } = rowFor("member", { ...EDIT, read: false });
    expect(container.textContent).toBe("Priya Shah's edit of 20 Dec 2026, which afk couldn't read back from Confluence. Turn it down");
  });

  it("says who decided it and how, and that the next Publish writes over the page", () => {
    const taken = { kind: "taken" as const, by: "Sam Hill", at: "2026-12-21T09:00:00.000Z", version: 6 };
    expect(rowFor("member", { ...EDIT, decision: taken }).container.textContent).toBe(
      "Priya Shah's edit of 20 Dec 2026, taken in as version 6 by Sam Hill on 21 Dec 2026. The next Publish writes over the page.",
    );
    cleanup();
    expect(rowFor("member", { ...EDIT, decision: { ...taken, kind: "turned_down", version: null } }).container.textContent).toBe(
      "Priya Shah's edit of 20 Dec 2026, turned down by Sam Hill on 21 Dec 2026. The next Publish writes over the page.",
    );
  });

  it("sends the page version the row showed with the decision, and shows a refusal as an alert", async () => {
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ error: "Priya Shah's edit and version 6 both change line 3, so nothing was taken in." }), { status: 409 });
    });
    rowFor("member");
    fireEvent.click(screen.getByRole("button", { name: "Take it in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Priya Shah's edit and version 6 both change line 3, so nothing was taken in.");
    expect(sent).toEqual([{ pageVersion: 5, decision: "take" }]);
  });
});

describe("a decision under way (AFK-14492)", () => {
  it("locks each press at once and keeps it focusable, saying what it is doing", async () => {
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    rowFor("member");
    fireEvent.click(screen.getByRole("button", { name: "Take it in" }));
    const pressed = await screen.findByRole("button", { name: "Taking it in…" });
    const other = screen.getByRole("button", { name: "Turn it down" });
    expect([pressed, other].map((b) => [b.getAttribute("aria-disabled"), b.hasAttribute("disabled")])).toEqual([
      ["true", false],
      ["true", false],
    ]);
  });
});

describe("a take while afk checks for secrets (AFK-14964)", () => {
  it("reads Taking it in… until afk first answers that it is checking, then Checking for secrets… until it is taken", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const release: (() => void)[] = [];
    let asks = 0;
    vi.stubGlobal("fetch", async () => {
      asks++;
      if (asks <= 2) await new Promise<void>((done) => release.push(done));
      return new Response(JSON.stringify(asks <= 2 ? { checking: true } : { edit: {} }), { status: asks <= 2 ? 202 : 200 });
    });
    rowFor("member");
    const press = pressWords(["Take it in", "Taking it in…", "Checking for secrets…"]);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Take it in" }));
      await screen.findByRole("button", { name: "Taking it in…" });
      release[0]();
      await screen.findByRole("button", { name: "Checking for secrets…" });
      await vi.advanceTimersByTimeAsync(3_000);
      await waitFor(() => expect(asks).toBe(2));
      expect(screen.getByRole("button", { name: "Checking for secrets…" })).toBeTruthy();
      release[1]();
      await vi.advanceTimersByTimeAsync(3_000);
      await screen.findByRole("button", { name: "Take it in" });
    } finally {
      press.stop();
      vi.useRealTimers();
    }
    expect(asks).toBe(3);
    expect(press.seen).toEqual(["Take it in", "Taking it in…", "Checking for secrets…", "Take it in"]);
  });
});

describe("Show the edit (AFK-14492)", () => {
  it("says in muted words, as a status, where the edit couldn't be read, in a box a keyboard can scroll", async () => {
    diffFailure = "HTTP 500";
    rowFor("viewer");
    fireEvent.click(screen.getByRole("button", { name: "Show the edit" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("status").textContent).toBe("The edit couldn’t be read.");
    // ScrollRegion names the box and takes focus once it overflows, which jsdom never lays out.
    expect(dialog.querySelectorAll("[data-scroll-region]")).toHaveLength(1);
  });

  it("draws the person's change as History does, with the decision's presses", async () => {
    parts = [{ kind: "hunk", heading: "Context", lines: [{ kind: "del", text: "Plain words." }, { kind: "add", text: "Plain words, and a reviewer's sentence." }] }];
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ edit: {} }), { status: 201 });
    });
    rowFor("member");
    fireEvent.click(screen.getByRole("button", { name: "Show the edit" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Priya Shah's edit of 20 Dec 2026 in Confluence");
    expect(dialog.textContent).toContain("set beside version 4 as afk published it");
    expect(dialog.textContent).toContain("Plain words, and a reviewer's sentence.");
    await expectAccessible(dialog, "ArtefactConfluenceEdit dialog");
    fireEvent.click(screen.getAllByRole("button", { name: "Turn it down" }).find((b) => dialog.contains(b))!);
    await waitFor(() => expect(sent).toEqual([{ pageVersion: 5, decision: "turn_down" }]));
  });
  it("asks nothing more once the dialog closes while afk is checking (AFK-14964)", async () => {
    parts = [];
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let asks = 0;
    vi.stubGlobal("fetch", async () => {
      asks++;
      return new Response(JSON.stringify(asks === 1 ? { checking: true } : { edit: {} }), { status: asks === 1 ? 202 : 201 });
    });
    try {
      rowFor("member");
      fireEvent.click(screen.getByRole("button", { name: "Show the edit" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Take it in" }));
      await within(dialog).findByRole("button", { name: "Checking for secrets…" });
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await vi.advanceTimersByTimeAsync(6_000);
    } finally {
      vi.useRealTimers();
    }
    expect(asks).toBe(1);
  });
});
