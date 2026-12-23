// @vitest-environment jsdom
//
// AFK-14492. The Confluence edit row of an artefact's facts: whose edit and
// when, read back from Confluence, with Show the edit, and Take it in and
// Turn it down for a person who steers on the product; decided, who decided
// it and how. Show the edit opens the person's change drawn as History draws
// one version against another. Its footer opens with its dismiss press and
// ends with its act, and it says in words of its own where the edit is gone
// or afk holds no base version (AFK-14973). Its decision's presses stay
// locked until the read lands (AFK-14986), and it then names and decides the
// edit the read shows, a newer one than the row's included (AFK-14994).

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import type { DiffPart } from "@/lib/domain/documents";
import type { ConfluenceEditView } from "./ArtefactConfluenceEdit";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";
import { pressWords } from "./test-press-words";
import { footerPresses } from "./test-footer";
import { expectFailureLine } from "./test-failures";

let parts: DiffPart[] | null = null;
let diffFailure: string | null = null;
/** The edit read's answer where a case sets one: `undefined` reads the edit with `parts`, `null` is still reading. */
let diffRead: { edit: unknown } | null | undefined;
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => ({
    data: url.endsWith("/confluence-edit") && !diffFailure ? (diffRead !== undefined ? diffRead : { edit: { ...EDIT, base: 4, parts, cut: false } }) : null,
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
  diffRead = undefined;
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
    expect(container.textContent).toBe("Priya Shah’s edit of 20 Dec 2026, read back from Confluence. Show the edit · Take it in · Turn it down");
    await expectAccessible(container, "ArtefactConfluenceEdit row");
  });

  it("offers a Viewer only Show the edit", () => {
    const { container } = rowFor("viewer");
    expect(container.textContent).toBe("Priya Shah’s edit of 20 Dec 2026, read back from Confluence. Show the edit");
  });

  it("offers no Show the edit or Take it in where afk couldn't read the page back", () => {
    const { container } = rowFor("member", { ...EDIT, read: false });
    expect(container.textContent).toBe("Priya Shah’s edit of 20 Dec 2026, which afk couldn't read back from Confluence. Turn it down");
  });

  it("says who decided it and how, and that the next Publish writes over the page", () => {
    const taken = { kind: "taken" as const, by: "Sam Hill", at: "2026-12-21T09:00:00.000Z", version: 6 };
    expect(rowFor("member", { ...EDIT, decision: taken }).container.textContent).toBe(
      "Priya Shah’s edit of 20 Dec 2026, taken in as version 6 by Sam Hill on 21 Dec 2026. The next Publish writes over the page.",
    );
    cleanup();
    expect(rowFor("member", { ...EDIT, decision: { ...taken, kind: "turned_down", version: null } }).container.textContent).toBe(
      "Priya Shah’s edit of 20 Dec 2026, turned down by Sam Hill on 21 Dec 2026. The next Publish writes over the page.",
    );
  });

  it("sends the page version the row showed with the decision, and shows a refusal as an alert", async () => {
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ error: "afk couldn't read the page back, so nothing was taken in" }), { status: 409 });
    });
    rowFor("member");
    fireEvent.click(screen.getByRole("button", { name: "Take it in" }));
    // A full sentence through the shared sentence(), afk kept in lower case (AFK-14973).
    expect((await screen.findByRole("alert")).textContent).toBe("afk couldn't read the page back, so nothing was taken in.");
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

/** Show the edit opened from the row, as `role` sees it. */
async function opened(role: "admin" | "member" | "viewer" = "member") {
  rowFor(role);
  fireEvent.click(screen.getByRole("button", { name: "Show the edit" }));
  return screen.findByRole("dialog");
}

const TITLE = "Priya Shah’s edit of 20 Dec 2026 in Confluence";

describe("Show the edit (AFK-14492)", () => {
  it("keeps the row's title while the edit is read and once it reads the same edit, and names the version the edit is set beside once read (AFK-14973)", async () => {
    diffRead = null;
    const dialog = await opened();
    expect(within(dialog).getByRole("heading").textContent).toBe(TITLE);
    expect(dialog.textContent).toContain("set beside the version afk published.");
    expect(dialog.textContent).not.toContain("…");
    cleanup();
    diffRead = undefined;
    parts = [];
    const read = await opened();
    expect(within(read).getByRole("heading").textContent).toBe(TITLE);
    expect(read.textContent).toContain("set beside version 4 as afk published it.");
  });

  it("says in muted words, as a status, where the edit couldn't be read, in afk's failure words, in a box a keyboard can scroll", async () => {
    diffFailure = "afk didn't answer.";
    const dialog = await opened("viewer");
    expect(within(dialog).getByRole("status").textContent).toBe("The edit couldn't be read. afk didn't answer.");
    expectFailureLine(within(dialog).getByRole("status"));
    expect(within(dialog).queryByRole("alert")).toBeNull();
    // ScrollRegion names the box and takes focus once it overflows, which jsdom never lays out.
    expect(dialog.querySelectorAll("[data-scroll-region]")).toHaveLength(1);
  });

  it("draws the person's change as History does, behind ghost Cancel, outline Turn it down and filled Take it in", async () => {
    parts = [{ kind: "hunk", heading: "Context", lines: [{ kind: "del", text: "Plain words." }, { kind: "add", text: "Plain words, and a reviewer's sentence." }] }];
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ edit: {} }), { status: 201 });
    });
    const dialog = await opened();
    expect(dialog.textContent).toContain(TITLE);
    expect(dialog.textContent).toContain("Plain words, and a reviewer's sentence.");
    expect(footerPresses(dialog)).toEqual(["ghost Cancel", "outline Turn it down", "default Take it in"]);
    await expectAccessible(dialog, "ArtefactConfluenceEdit dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn it down" }));
    await waitFor(() => expect(sent).toEqual([{ pageVersion: 5, decision: "turn_down" }]));
  });

  it("offers a reader who can't decide Done alone, with a muted line saying why, and the description's first sentence", async () => {
    parts = [];
    const dialog = await opened("viewer");
    expect(footerPresses(dialog)).toEqual(["ghost Done"]);
    expect(dialog.textContent).toContain("Only a Member or an Admin of the product decides an edit made in Confluence.");
    expect(dialog.textContent).not.toContain("Take it in to write");
  });

  it("says where the edit is gone, with Done alone, never Loading for good", async () => {
    diffRead = { edit: null };
    const dialog = await opened();
    expect(dialog.textContent).toContain("No edit made in Confluence waits on this artefact now.");
    expect(footerPresses(dialog)).toEqual(["ghost Done"]);
  });

  it("says where afk holds no base version, offering Turn it down alone as the one filled press", async () => {
    diffRead = { edit: { ...EDIT, base: 4, parts: null, cut: false } };
    const dialog = await opened();
    expect(dialog.textContent).toContain("afk holds no version 4 of this artefact to set the edit beside.");
    expect(footerPresses(dialog)).toEqual(["ghost Cancel", "default Turn it down"]);
  });

  it("keeps Cancel live while a press is out, the pressed one reading its work and the other locked at its name", async () => {
    parts = [];
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    const dialog = await opened();
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn it down" }));
    await within(dialog).findByRole("button", { name: "Turning it down…" });
    expect(within(dialog).getByRole("button", { name: "Take it in" }).getAttribute("aria-disabled")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(false);
    expect(within(dialog).getByRole("button", { name: "Cancel" }).getAttribute("aria-disabled")).toBeNull();
  });

  it("says a refusal as a full sentence, afk in lower case", async () => {
    parts = [];
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "afk couldn't read the page back" }), { status: 409 }));
    const dialog = await opened();
    fireEvent.click(within(dialog).getByRole("button", { name: "Take it in" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("afk couldn't read the page back.");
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

describe("Show the edit's decision before the edit is read (AFK-14986)", () => {
  const DECIDE = ["Turn it down", "Take it in"];
  /** Each decision press, found by its name, locked and still focusable, and sending nothing when pressed. */
  async function expectLocked(dialog: HTMLElement) {
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") sent.push(url);
      return new Response(JSON.stringify({ edit: {} }), { status: 201 });
    });
    for (const name of DECIDE) {
      const press = within(dialog).getByRole("button", { name });
      expect(press.getAttribute("aria-disabled")).toBe("true");
      expect(press.hasAttribute("disabled")).toBe(false);
      fireEvent.click(press);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual([]);
    expect(DECIDE.map((name) => within(dialog).getByRole("button", { name }).textContent)).toEqual(DECIDE);
  }

  it("draws Turn it down and Take it in locked while the edit is still being read, and pressing either sends nothing", async () => {
    diffRead = null;
    const dialog = await opened();
    expect(footerPresses(dialog)).toEqual(["ghost Cancel", "outline Turn it down", "default Take it in"]);
    await expectLocked(dialog);
  });

  it("keeps both locked under the failure line once the read has failed", async () => {
    diffFailure = "afk didn't answer.";
    const dialog = await opened();
    const line = within(dialog).getByRole("status");
    expect(line.textContent).toBe("The edit couldn't be read. afk didn't answer.");
    for (const name of DECIDE) expect(line.compareDocumentPosition(within(dialog).getByRole("button", { name })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await expectLocked(dialog);
  });

  it("keeps both locked where the answer shown is an earlier edit's, kept from before, while the read of the row's edit is out", async () => {
    diffRead = { edit: { ...EDIT, pageVersion: 4, base: 3, parts: [], cut: false } };
    const dialog = await opened();
    await expectLocked(dialog);
  });

  it("frees both once the read lands, and Turn it down alone where afk holds no base version", async () => {
    parts = [];
    const read = await opened();
    for (const name of DECIDE) expect(within(read).getByRole("button", { name }).getAttribute("aria-disabled")).toBe("false");
    cleanup();
    diffRead = { edit: { ...EDIT, base: 4, parts: null, cut: false } };
    const unbased = await opened();
    expect(within(unbased).getByRole("button", { name: "Turn it down" }).getAttribute("aria-disabled")).toBe("false");
    expect(within(unbased).queryByRole("button", { name: "Take it in" })).toBeNull();
  });
});

describe("Show the edit where a newer edit was made in Confluence after the row was read (AFK-14994)", () => {
  const NEWER = { ...EDIT, pageVersion: 7, by: "Sam Hill", at: "2026-12-22T10:00:00.000Z", base: 4, parts: [], cut: false };

  it("names the newer edit, frees both presses, and posts the newer page version", async () => {
    diffRead = { edit: NEWER };
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ edit: {} }), { status: 201 });
    });
    const dialog = await opened();
    expect(within(dialog).getByRole("heading").textContent).toBe("Sam Hill’s edit of 22 Dec 2026 in Confluence");
    for (const name of ["Turn it down", "Take it in"]) expect(within(dialog).getByRole("button", { name }).getAttribute("aria-disabled")).toBe("false");
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn it down" }));
    await waitFor(() => expect(sent).toEqual([{ pageVersion: 7, decision: "turn_down" }]));
    // The decision done, the row is read again and the dialog closes.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the row's title while the read is out, and where it has failed", async () => {
    diffRead = null;
    expect(within(await opened()).getByRole("heading").textContent).toBe(TITLE);
    cleanup();
    diffRead = undefined;
    diffFailure = "afk didn't answer.";
    expect(within(await opened()).getByRole("heading").textContent).toBe(TITLE);
  });
});
