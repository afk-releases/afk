// @vitest-environment jsdom
//
// AFK-14487. An artefact's Publish to Confluence… press, for an Admin of its
// product alone, and only while a version sent for review is newer than the
// one published: a 44px icon named Publish to Confluence on a phone. Its
// dialog shows the space, the parent page, the page title and the version,
// and sends that place with the press; a refusal shows as role="alert". The
// Confluence row names where the artefact goes before a publish, and after
// one the version, when, by whom, where and Open in Confluence.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import type { ArtefactPublishView } from "./ArtefactPublish";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

let view: ArtefactPublishView | null = null;
/** What the dialog's own read (`?parent=1`) answers on top of `view`, and the reads asked. */
let parentRead: Partial<ArtefactPublishView> | null = null;
const asked: string[] = [];
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => {
    asked.push(url);
    const data = url.endsWith("?parent=1") && view && parentRead ? { ...view, ...parentRead } : view;
    return { data, failure: null, missing: false, refresh: async () => {} };
  },
}));

const { ConfluenceFact, PublishPress, PublishRefusal } = await import("./ArtefactPublish");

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
  asked.length = 0;
  vi.unstubAllGlobals();
});

const ARCH = { space: "ARCH", parent: "123456" };
const inReview = (over: Partial<ArtefactPublishView> = {}): ArtefactPublishView => ({
  place: ARCH,
  target: { version: 4, title: "High-level design: order notifications", place: ARCH },
  published: null,
  refusal: null,
  publishing: false,
  use: true,
  edit: null,
  ...over,
});
const published = { version: 4, at: "2026-12-19T10:00:00.000Z", by: "Laurence Hartgill", words: null, place: ARCH, parentTitle: null, url: "https://acme.atlassian.net/wiki/spaces/ARCH/pages/90001" };

const as = (role: "admin" | "member"): Sight => ({ all: null, clients: {}, products: { p1: role } }) as Sight;
const pressFor = (role: "admin" | "member") =>
  render(
    <SightProvider sight={as(role)}>
      <PublishPress docId="a1" productId="p1" />
    </SightProvider>,
  );

describe("Publish to Confluence… (AFK-14487)", () => {
  it("is drawn for an Admin of the product, named Publish to Confluence, 44px below lg", async () => {
    view = inReview();
    const { container } = pressFor("admin");
    const press = screen.getByRole("button", { name: "Publish to Confluence" });
    expect(press.className).toContain("max-lg:size-11");
    expect(press.textContent).toBe("Publish to Confluence…");
    await expectAccessible(container, "ArtefactPublish press");
  });

  it("is not drawn for a Member, nor where nothing newer than the published version was sent", () => {
    view = inReview();
    pressFor("member");
    expect(screen.queryByRole("button", { name: "Publish to Confluence" })).toBeNull();
    cleanup();
    view = inReview({ target: null, published });
    pressFor("admin");
    expect(screen.queryByRole("button", { name: "Publish to Confluence" })).toBeNull();
  });

  it("opens a dialog naming the space, the parent page, the title and the version, and sends that place", async () => {
    view = inReview();
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ publish: { version: 4, at: published.at, by: "Laurence Hartgill", words: null } }), { status: 201 });
    });
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Publish version 4 to Confluence");
    expect([...dialog.querySelectorAll("dt")].map((dt) => `${dt.textContent}: ${dt.nextElementSibling?.textContent}`)).toEqual([
      "Space: ARCH",
      "Parent page: Page 123456",
      "Page title: High-level design: order notifications",
      "Version: 4",
    ]);
    await expectAccessible(dialog, "ArtefactPublish dialog");
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(sent).toEqual([{ version: 4, space: "ARCH", parent: "123456" }]));
  });

  it("says it writes over an edit made in Confluence that a person decided, naming whose and who decided it (AFK-14492)", async () => {
    const decision = { kind: "turned_down" as const, by: "Sam Hill", at: "2026-12-21T09:00:00.000Z", version: null };
    view = inReview({ published, edit: { pageVersion: 5, by: "Priya Shah", at: "2026-12-20T14:05:00.000Z", read: true, decision } });
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("This writes over Priya Shah’s edit of 20 Dec 2026 in Confluence, which Sam Hill turned down.");
    cleanup();
    view = inReview({ published, edit: { pageVersion: 5, by: "Priya Shah", at: "2026-12-20T14:05:00.000Z", read: true, decision: { ...decision, kind: "taken", version: 5 } } });
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    expect((await screen.findByRole("dialog")).textContent).toContain(
      "Version 4 doesn’t hold Priya Shah’s edit of 20 Dec 2026 in Confluence, which Sam Hill took in as version 5, so afk refuses to write over it. Send version 5 for review first.",
    );    cleanup();
    view = inReview({ published, edit: { pageVersion: 5, by: "Priya Shah", at: null, read: true, decision: null } });
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    expect((await screen.findByRole("dialog")).textContent).not.toContain("This writes over");
  });

  it("shows a refusal in its words as an alert, and holds the press where the version names no place", async () => {
    view = inReview();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "the dialog showed page 1 in space ARCH, and version 4 records page 2 in space ARCH, so nothing was published." }), { status: 409 }));
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The dialog showed page 1 in space ARCH, and version 4 records page 2 in space ARCH, so nothing was published.");
    cleanup();
    view = inReview({ target: { version: 4, title: "HLD", place: null } });
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("This version names no place in Confluence yet.");
    expect(screen.getByRole("button", { name: "Publish" }).getAttribute("aria-disabled")).toBe("true");
  });
});

describe("the Confluence row and the refusal (AFK-14487)", () => {
  it("names where the artefact goes before a publish, or that no place is set", () => {
    view = inReview();
    const { container } = render(<ConfluenceFact docId="a1" />);
    expect(container.textContent).toBe("Not published yet. It goes under page 123456, in space ARCH.");
    cleanup();
    view = inReview({ place: null });
    expect(render(<ConfluenceFact docId="a1" />).container.textContent).toBe("Not published yet, and no place in Confluence is set for it.");
  });

  it("gives the version, when, by whom and where after a publish, with Open in Confluence", async () => {
    view = inReview({ target: null, published });
    const { container } = render(<ConfluenceFact docId="a1" />);
    expect(container.textContent).toBe("Version 4, published on 19 Dec 2026 by Laurence Hartgill, under page 123456, in space ARCH. Open in Confluence");
    expect(screen.getByRole("link", { name: "Open in Confluence" }).getAttribute("href")).toBe(published.url);
    await expectAccessible(container, "ArtefactPublish row");
  });

  it("shows the newest refusal as an alert naming the version, until a later press", async () => {
    view = inReview({ published, target: { version: 5, title: "HLD", place: ARCH }, refusal: { version: 5, at: "2026-12-20T15:00:00.000Z", by: "Laurence Hartgill", words: "Priya Shah edited the page in Confluence on 20 Dec 2026 at 14:05 UTC, after afk published version 4, so afk left the page as it is" } });
    const { container } = render(<PublishRefusal docId="a1" />);
    expect(screen.getByRole("alert").textContent).toBe(
      "Version 5 wasn’t published. Priya Shah edited the page in Confluence on 20 Dec 2026 at 14:05 UTC, after afk published version 4, so afk left the page as it is. Open in Confluence",
    );
    await expectAccessible(container, "ArtefactPublish refusal");
    cleanup();
    view = inReview();
    expect(render(<PublishRefusal docId="a1" />).container.textContent).toBe("");
  });
});

/** The dialog's facts, each as `term: what it says`. */
const factsOf = (dialog: HTMLElement) => [...dialog.querySelectorAll("dt")].map((dt) => `${dt.textContent}: ${dt.nextElementSibling?.textContent}`);

describe("the parent page by title (AFK-14528)", () => {
  it("names the parent by the title the dialog's read found, and still sends its id", async () => {
    view = inReview();
    parentRead = { parentTitle: "Solution designs" };
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ publish: { version: 4, at: published.at, by: "Laurence Hartgill", words: null } }), { status: 201 });
    });
    pressFor("admin");
    expect(asked.some((u) => u.endsWith("?parent=1"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    const dialog = await screen.findByRole("dialog");
    expect(asked.filter((u) => u.endsWith("?parent=1"))[0]).toBe("/api/docs/a1/publish?parent=1");
    expect(factsOf(dialog)[1]).toBe("Parent page: Solution designs");
    await expectAccessible(dialog, "ArtefactPublish dialog with a title");
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(sent).toEqual([{ version: 4, space: "ARCH", parent: "123456" }]));
  });

  it("names the parent by id where the read failed, saying it couldn't read the title", async () => {
    view = inReview();
    parentRead = { parentUnread: "There is no page 123456 afk's account can see in ARCH." };
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    expect(factsOf(await screen.findByRole("dialog"))[1]).toBe("Parent page: Page 123456. afk couldn't read the title: There is no page 123456 afk's account can see in ARCH.");
  });

  it("names the parent by id while the read is on its way, and where it read another place", async () => {
    view = inReview();
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    expect(factsOf(await screen.findByRole("dialog"))[1]).toBe("Parent page: Page 123456");
    cleanup();
    parentRead = { target: { version: 4, title: "HLD", place: { space: "ARCH", parent: "999" } }, parentTitle: "Elsewhere" };
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    expect(factsOf(await screen.findByRole("dialog"))[1]).toBe("Parent page: Page 123456");
  });

  it("names a published page's parent on the row by the title its publish read, and by id where none did", () => {
    view = inReview({ target: null, published: { ...published, parentTitle: "Solution designs" } });
    expect(render(<ConfluenceFact docId="a1" />).container.textContent).toBe(
      "Version 4, published on 19 Dec 2026 by Laurence Hartgill, under Solution designs, in space ARCH. Open in Confluence",
    );
    expect(asked.some((u) => u.endsWith("?parent=1"))).toBe(false);
  });
});
