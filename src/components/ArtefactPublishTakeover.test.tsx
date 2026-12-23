// @vitest-environment jsdom
//
// AFK-14937. The Publish dialog where the version takes over a page someone
// made in Confluence by hand: the page by its title, who made it and who
// last edited it and when, and what Replace changes, drawn as History draws
// a change; Replace as outline and Merge first as primary, each sending the
// place with the page's version or Merge first; Publish alone where the page
// already reads as the version, reading the stage while afk checks as the
// plain Publish does (AFK-14973); why afk can't take it over as
// role="alert", and a read that failed muted, in afk's failure words.
// The Confluence row names the page it goes in place of, and a Read for
// merging row says whose Merge first and when. Show the page keeps its title
// from first draw, and ends with a ghost Done (AFK-14973).

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import type { ArtefactPublishView, TakeoverView } from "./ArtefactPublish";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";
import { expectFailureLine } from "./test-failures";
import { footerPresses } from "./test-footer";

let view: ArtefactPublishView | null = null;
/** What the dialog's own read (`?parent=1`) answers on top of `view`. */
let parentRead: Partial<ArtefactPublishView> | null = null;
/** Where set, the dialog's own read failed, in these words. */
let parentFailure: string | null = null;
/** Where set, Show the page's read (`?merge=1`) failed, in these words. */
let mergeFailure: string | null = null;
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => {
    const own = url.endsWith("?parent=1");
    if (own && parentFailure) return { data: null, failure: parentFailure, missing: false, refresh: async () => {} };
    if (url.endsWith("?merge=1") && mergeFailure) return { data: null, failure: mergeFailure, missing: false, refresh: async () => {} };
    const data = own && view && parentRead ? { ...view, ...parentRead } : view;
    return { data, failure: null, missing: false, refresh: async () => {} };
  },
}));

const { ConfluenceFact, PageReadFact, PublishPress } = await import("./ArtefactPublish");
const { readPress } = await import("@/lib/review-send");

/** What a press sent: its header, less the diagrams it drew, which a takeover's version here has none of. */
const pressed = (body: unknown) => {
  const read = readPress(body as Uint8Array);
  if ("refused" in read) throw new Error(read.refused);
  const { diagrams: _diagrams, ...header } = read.header;
  return header;
};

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
  cleanup();
  view = null;
  parentRead = null;
  parentFailure = null;
  mergeFailure = null;
  vi.unstubAllGlobals();
});

const TAKE = { space: "ARCH", parent: "123456", page: "55501" };
const taking = (): ArtefactPublishView => ({
  place: TAKE,
  target: { version: 2, title: "High-level design: order notifications", place: TAKE, draw: [] },
  published: null,
  refusal: null,
  publishing: false,
  use: true,
  edit: null,
  pageRead: null,
});
const PAGE = { id: "55501", title: "HLD (pasted)", version: 4, createdBy: "Sam Okafor", editedBy: "Priya Shah", editedAt: "2026-11-02T09:30:00.000Z", url: "https://acme.atlassian.net/wiki/spaces/ARCH/pages/55501" };
const differs = (over: Partial<TakeoverView> = {}): TakeoverView => ({
  page: PAGE,
  refusal: null,
  unread: null,
  same: false,
  parts: [{ kind: "hunk", heading: null, lines: [{ kind: "del", text: "Words pasted by hand." }, { kind: "add", text: "Plain words." }] }],
  cut: false,
  ...over,
});

const admin = { all: null, clients: {}, products: { p1: "admin" } } as unknown as Sight;
async function opened(takeover: Partial<ArtefactPublishView>) {
  view = taking();
  parentRead = { parentTitle: "Solution designs", ...takeover };
  render(
    <SightProvider sight={admin}>
      <PublishPress docId="a1" productId="p1" />
    </SightProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
  return await screen.findByRole("dialog");
}
const footer = (dialog: HTMLElement) => [...dialog.querySelectorAll("button")].map((b) => b.textContent).filter((t) => t !== "Close");
/** Each press's body, answered as the route answers it. */
function sending(answer: Record<string, unknown>, status = 201) {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(pressed(init.body));
    return new Response(JSON.stringify(answer), { status });
  });
  return sent;
}

describe("taking over a page someone made by hand (AFK-14937)", () => {
  it("names the page, who made it and who last edited it, shows what Replace changes, and offers Replace and Merge first", async () => {
    const dialog = await opened({ takeover: differs() });
    expect(dialog.textContent).toContain(
      "This artefact takes over a page someone made in Confluence. Replace writes version 2 over it, under the artefact’s title, and Confluence keeps the page’s earlier versions. Merge first keeps the page as afk read it, for a session to write a version with both, and publishes nothing.",
    );
    expect([...dialog.querySelectorAll("dt")].map((dt) => `${dt.textContent}: ${dt.nextElementSibling?.textContent}`)).toEqual([
      "Space: ARCH",
      "Parent page: Solution designs",
      "Page: HLD (pasted)",
      "Made by: Sam Okafor",
      "Last edited: Priya Shah, on 2 Nov 2026",
      "Page title: High-level design: order notifications",
      "Version: 2",
    ]);
    expect(dialog.querySelector("[data-scroll-region]")?.textContent).toContain("Words pasted by hand.");
    expect(footer(dialog)).toEqual(["Cancel", "Replace", "Merge first"]);
    expect(screen.getByRole("button", { name: "Replace" }).getAttribute("data-variant") ?? screen.getByRole("button", { name: "Replace" }).className).toMatch(/outline|border/);
    await expectAccessible(dialog, "ArtefactPublish takeover dialog");
  });

  it("sends Replace with the page's version the dialog showed, and Merge first as its own press", async () => {
    let sent = sending({ publish: { version: 2, at: "2026-12-23T10:00:00.000Z", by: "Jo Bloggs", words: null } });
    await opened({ takeover: differs() });
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(sent).toEqual([{ version: 2, ...TAKE, replaces: 4 }]));
    cleanup();
    sent = sending({ read: { pageId: "55501", pageVersion: 4, by: "Jo Bloggs", at: "2026-12-23T10:00:00.000Z" } });
    await opened({ takeover: differs() });
    fireEvent.click(screen.getByRole("button", { name: "Merge first" }));
    await waitFor(() => expect(sent).toEqual([{ version: 2, ...TAKE, merge: true }]));
  });

  it("offers Publish alone where the page already reads as this version", async () => {
    const sent = sending({ publish: { version: 2, at: "2026-12-23T10:00:00.000Z", by: "Jo Bloggs", words: null } });
    const dialog = await opened({ takeover: differs({ same: true, parts: [] }) });
    expect(dialog.textContent).toContain("The page in Confluence already reads as version 2.");
    expect(footer(dialog)).toEqual(["Cancel", "Publish"]);
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(sent).toEqual([{ version: 2, ...TAKE, replaces: 4 }]));
  });

  it("offers Replace alone where afk couldn't read the page's text, saying so", async () => {
    const dialog = await opened({ takeover: differs({ same: null, parts: null, unread: "Page 55501 answered with 3000000 bytes, past the 2097152 afk reads back, so afk didn't read it." }) });
    expect(dialog.textContent).toContain("afk couldn’t read the page in Confluence: Page 55501 answered with 3000000 bytes, past the 2097152 afk reads back, so afk didn't read it. Replace writes over it unseen, and Confluence keeps the page’s earlier versions.");
    expect(footer(dialog)).toEqual(["Cancel", "Replace"]);
  });

  it("says why afk can't take the page over as an alert, offering no press, and why it couldn't read it", async () => {
    let dialog = await opened({ takeover: differs({ refusal: "the page is under page 777, not page 123456, so afk can't take it over. The session writing the artefact names its real parent.", parts: null, same: null }) });
    expect(screen.getByRole("alert").textContent).toBe("The page is under page 777, not page 123456, so afk can't take it over. The session writing the artefact names its real parent.");
    expect(footer(dialog)).toEqual(["Cancel"]);
    cleanup();
    dialog = await opened({ takeoverUnread: "the connection's key can't be read" });
    // A read Confluence refused is muted, never a red refusal (AFK-14973).
    expect(screen.queryByRole("alert")).toBeNull();
    const line = screen.getAllByRole("status").find((l) => l.textContent?.startsWith("The page in Confluence"))!;
    expect(line.textContent).toBe("The page in Confluence couldn't be read. The connection's key can't be read.");
    expectFailureLine(line);
    expect(footer(dialog)).toEqual(["Cancel"]);
  });

  it("says in afk's failure words, muted, where the dialog's own read of the page failed, offering no press", async () => {
    parentFailure = "afk couldn't be reached.";
    const dialog = await opened({});
    expect(screen.queryByRole("alert")).toBeNull();
    const line = screen.getAllByRole("status").find((l) => l.textContent?.startsWith("The page in Confluence"))!;
    expect(line.textContent).toBe("The page in Confluence couldn't be read. afk couldn't be reached. Close this and open Publish to Confluence… again.");
    expectFailureLine(line);
    expect(footer(dialog)).toEqual(["Cancel"]);
  });

  it("reads the stage on the lone Publish while afk checks for secrets, as the plain Publish does (AFK-14973)", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ checking: true }), { status: 202 })));
    const dialog = await opened({ takeover: differs({ same: true, parts: [] }) });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    const press = await screen.findByRole("button", { name: "Checking for secrets…" });
    expect(press.getAttribute("aria-disabled")).toBe("true");
    expect(footerPresses(dialog)).toEqual(["ghost Cancel", "default Checking for secrets…"]);
  });

  it("shows Merge first's refusal in its words, and keeps the dialog open", async () => {
    sending({ error: "the page is in space OPS, not ARCH, so nothing was read for merging." }, 422);
    await opened({ takeover: differs() });
    fireEvent.click(screen.getByRole("button", { name: "Merge first" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The page is in space OPS, not ARCH, so nothing was read for merging.");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("names the page it takes over on the Confluence row, by title once a Merge first read it, and whose Merge first on its own row", () => {
    view = taking();
    expect(render(<ConfluenceFact docId="a1" />).container.textContent).toBe("Not published yet. It takes over page 55501 in space ARCH.");
    cleanup();
    const read = { pageId: "55501", pageVersion: 4, title: "HLD (pasted)", by: "Jo Bloggs", at: "2026-12-23T10:00:00.000Z" };
    view = { ...taking(), pageRead: read };
    expect(render(<ConfluenceFact docId="a1" />).container.textContent).toBe("Not published yet. It takes over HLD (pasted) in space ARCH.");
    cleanup();
    const row = render(<PageReadFact docId="a1" read={read} />);
    expect(row.container.textContent).toBe("The page in Confluence was read for merging by Jo Bloggs on 23 Dec 2026. Show the page");
  });

  it("opens the page Merge first read beside the newest version at Show the page", async () => {
    view = { ...taking(), pageReadDiff: { version: 3, parts: differs().parts!, cut: false } };
    const read = { pageId: "55501", pageVersion: 4, title: "HLD (pasted)", by: "Jo Bloggs", at: "2026-12-23T10:00:00.000Z" };
    render(<PageReadFact docId="a1" read={read} />);
    fireEvent.click(screen.getByRole("button", { name: "Show the page" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector("h2")?.textContent).toBe("The page in Confluence");
    expect(dialog.textContent).toContain("The page as afk read it for merging, set beside version 3:");
    expect(dialog.querySelector("[data-scroll-region]")?.textContent).toContain("Words pasted by hand.");
    expect(footerPresses(dialog)).toEqual(["ghost Done"]);
    await expectAccessible(dialog, "ArtefactPublish Show the page dialog");
  });

  it("keeps Show the page's title while it reads, and says in words of its own where the read failed or no page read waits (AFK-14973)", async () => {
    const read = { pageId: "55501", pageVersion: 4, title: "HLD (pasted)", by: "Jo Bloggs", at: "2026-12-23T10:00:00.000Z" };
    const show = async () => {
      render(<PageReadFact docId="a1" read={read} />);
      fireEvent.click(screen.getByRole("button", { name: "Show the page" }));
      return screen.findByRole("dialog");
    };
    view = null;
    let dialog = await show();
    expect(dialog.querySelector("h2")?.textContent).toBe("The page in Confluence");
    expect(dialog.textContent).toContain("set beside the newest version:");
    cleanup();
    view = taking();
    dialog = await show();
    expect(dialog.querySelector("h2")?.textContent).toBe("The page in Confluence");
    expect(dialog.querySelector("[data-scroll-region]")?.textContent).toBe("No page read for merging waits on this artefact now.");
    expect(footerPresses(dialog)).toEqual(["ghost Done"]);
    cleanup();
    mergeFailure = "afk couldn't be reached.";
    dialog = await show();
    expect(dialog.querySelector("h2")?.textContent).toBe("The page in Confluence");
    const line = dialog.querySelector<HTMLElement>('[role="status"]')!;
    expect(line.textContent).toBe("The page in Confluence couldn't be read. afk couldn't be reached.");
    expectFailureLine(line);
  });
});
