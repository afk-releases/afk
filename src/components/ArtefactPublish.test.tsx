// @vitest-environment jsdom
//
// AFK-14487. An artefact's Publish to Confluence… press, for an Admin of its
// product alone, and only while its newest version is newer than the one
// published, sent for review or not (AFK-14935): a 44px icon named Publish
// to Confluence on a phone. Its dialog shows the space, the parent page, the
// page title and the version, and sends that place with the press, with the
// version's diagrams drawn where afk holds none; a refusal shows as
// role="alert". The Confluence row names where the artefact goes before a
// publish, and after one the version, when, by whom, where and Open in
// Confluence. While afk checks the version for secrets, Publish reads
// Checking for secrets… from afk's first answer that it is, never
// Publishing… again until afk answers that it is writing the page
// (AFK-14964). The dialog's footer opens with a ghost Cancel, live while a
// write is out, and ends with Publish; a read that fails reads in afk's
// failure words, muted; a refusal is a full sentence with afk in lower case;
// Open in Confluence is drawn as afk's other links to an outside page
// (AFK-14973).

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import type { ArtefactPublishView } from "./ArtefactPublish";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";
import { pressWords } from "./test-press-words";
import { footerPresses } from "./test-footer";
import { expectFailureLine } from "./test-failures";
import { expectNewTab } from "./test-link-marks";

let view: ArtefactPublishView | null = null;
/** What the dialog's own read (`?parent=1`) answers on top of `view`, and the reads asked. */
let parentRead: Partial<ArtefactPublishView> | null = null;
const asked: string[] = [];
/** Where set, every read failed, in these words; `parentFailure`, the dialog's own read alone. */
let readFailure: string | null = null;
let parentFailure: string | null = null;
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => {
    asked.push(url);
    const failed = readFailure ?? (url.endsWith("?parent=1") ? parentFailure : null);
    if (failed) return { data: null, failure: failed, missing: false, refresh: async () => {} };
    const data = url.endsWith("?parent=1") && view && parentRead ? { ...view, ...parentRead } : view;
    return { data, failure: null, missing: false, refresh: async () => {} };
  },
}));

const drawn: string[] = [];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
/** How drawing ends: drawn at once, held until `release`, or failing as a fence mermaid won't draw. */
const drawing = { held: null as Promise<void> | null, fails: false };
vi.mock("./diagram-png", () => ({
  fencePngs: async (fences: { source: string; alt: string }[], words: (n: number, alt: string, why: string) => string) => {
    if (drawing.held) await drawing.held;
    if (drawing.fails) throw new Error(words(1, fences[0].alt, "Parse error on line 2"));
    return fences.map((f) => {
      drawn.push(f.source);
      return PNG;
    });
  },
}));

const { ConfluenceFact, PublishPress, PublishRefusal } = await import("./ArtefactPublish");
const { readPress } = await import("@/lib/review-send");

/** What a press sent: its header, and the PNGs' sizes by hash. */
const pressed = (body: unknown) => {
  const read = readPress(body as Uint8Array);
  if ("refused" in read) throw new Error(read.refused);
  const { version, space, parent } = read.header;
  return read.diagrams.length > 0 ? { version, space, parent, diagrams: read.diagrams.map((d) => [d.hash, d.bytes.length]) } : { version, space, parent };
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
  readFailure = null;
  parentFailure = null;
  asked.length = 0;
  drawn.length = 0;
  drawing.held = null;
  drawing.fails = false;
  vi.unstubAllGlobals();
});

const ARCH = { space: "ARCH", parent: "123456" };
const inReview = (over: Partial<ArtefactPublishView> = {}): ArtefactPublishView => ({
  place: ARCH,
  target: { version: 4, title: "High-level design: order notifications", place: ARCH, draw: [] },
  published: null,
  refusal: null,
  publishing: false,
  use: true,
  edit: null,
  pageRead: null,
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
      sent.push(pressed(init.body));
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

  it("draws the version's diagrams in the print colours where afk holds none, and sends them with the press (AFK-14935)", async () => {
    const fence = { hash: "a".repeat(64), source: "flowchart LR\n  a --> b", alt: "Diagram 1" };
    view = inReview({ target: { ...inReview().target!, draw: [fence] } });
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(pressed(init.body));
      return new Response(JSON.stringify({ publish: { version: 4, at: published.at, by: "Laurence Hartgill", words: null } }), { status: 201 });
    });
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
    await waitFor(() => expect(sent).toEqual([{ version: 4, space: "ARCH", parent: "123456", diagrams: [[fence.hash, PNG.length]] }]));
    expect(drawn).toEqual([fence.source]);
  });

  it("reads Drawing the diagrams… while the browser draws them, and words a diagram that won't draw as the plan's Written screens do (AFK-14935)", async () => {
    const fence = { hash: "c".repeat(64), source: "flowchart LR\n  a -->", alt: "Diagram 1" };
    view = inReview({ target: { ...inReview().target!, draw: [fence] } });
    let release = () => {};
    drawing.held = new Promise((done) => (release = done));
    drawing.fails = true;
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(init.body);
      return new Response("{}", { status: 500 });
    });
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
    expect(await screen.findByRole("button", { name: "Drawing the diagrams…" })).toBeTruthy();
    release();
    expect((await screen.findByRole("alert")).textContent).toBe("Diagram 1 wouldn't draw in this browser, so nothing was published. Check the diagram's mermaid in the artefact.");
    expect(sent).toEqual([]);
  });

  it("sends the same drawing again while afk checks the version for secrets, drawing it once (AFK-14935)", async () => {
    const fence = { hash: "b".repeat(64), source: "flowchart TD\n  c --> d", alt: "Diagram 1" };
    view = inReview({ target: { ...inReview().target!, draw: [fence] } });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(pressed(init.body));
      const body = sent.length === 1 ? { checking: true } : { publish: { version: 4, at: published.at, by: "Laurence Hartgill", words: null } };
      return new Response(JSON.stringify(body), { status: sent.length === 1 ? 202 : 201 });
    });
    try {
      pressFor("admin");
      fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
      fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
      await waitFor(() => expect(sent).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(3_000);
      await waitFor(() => expect(sent).toHaveLength(2));
    } finally {
      vi.useRealTimers();
    }
    expect(sent[1]).toEqual(sent[0]);
    expect(drawn).toEqual([fence.source]);
  });

  it("reads Publishing… until afk first answers that it is checking, then Checking for secrets… until it publishes (AFK-14964)", async () => {
    const fence = { hash: "d".repeat(64), source: "flowchart LR\n  e --> f", alt: "Diagram 1" };
    view = inReview({ target: { ...inReview().target!, draw: [fence] } });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const release: (() => void)[] = [];
    const answers = [{ checking: true }, { checking: true }, { publish: { version: 4, at: published.at, by: "Sam Sender", words: null } }];
    let asks = 0;
    vi.stubGlobal("fetch", async () => {
      const body = answers[asks++];
      if (asks <= 2) await new Promise<void>((done) => release.push(done));
      return new Response(JSON.stringify(body), { status: body.checking ? 202 : 201 });
    });
    const press = pressWords(["Publish", "Drawing the diagrams…", "Publishing…", "Checking for secrets…"]);
    try {
      pressFor("admin");
      fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
      fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
      // The first ask out, after the drawing: the press's own word.
      await screen.findByRole("button", { name: "Publishing…" });
      release[0]();
      await screen.findByRole("button", { name: "Checking for secrets…" });
      // The second ask out, after afk answered that it is checking: still checking.
      await vi.advanceTimersByTimeAsync(3_000);
      await waitFor(() => expect(asks).toBe(2));
      expect(screen.getByRole("button", { name: "Checking for secrets…" })).toBeTruthy();
      release[1]();
      await vi.advanceTimersByTimeAsync(3_000);
      await waitFor(() => expect(asks).toBe(3));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Checking for secrets…" })).toBeNull());
    } finally {
      press.stop();
      vi.useRealTimers();
    }
    expect(press.seen).toEqual(["Publish", "Drawing the diagrams…", "Publishing…", "Checking for secrets…"]);
  });

  it("reads Publishing… again once afk answers that it is writing the page, and keeps the three-minute bound across both waits (AFK-14964)", async () => {
    view = inReview();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let asks = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(JSON.stringify(inReview({ publishing: true })), { status: 200 });
      asks++;
      return new Response(JSON.stringify(asks < 31 ? { checking: true } : { publishing: true }), { status: 202 });
    });
    const press = pressWords(["Publish", "Publishing…", "Checking for secrets…"]);
    try {
      pressFor("admin");
      fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
      fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
      await screen.findByRole("button", { name: "Checking for secrets…" });
      await vi.advanceTimersByTimeAsync(90_000);
      await screen.findByRole("button", { name: "Publishing…" });
      expect(screen.queryByRole("alert")).toBeNull();
      await vi.advanceTimersByTimeAsync(93_000);
      expect((await screen.findByRole("alert")).textContent).toBe("afk was still writing the page after three minutes. Close this, and the Confluence row says how it ended.");
    } finally {
      press.stop();
      vi.useRealTimers();
    }
    expect(press.seen).toEqual(["Publish", "Publishing…", "Checking for secrets…", "Publishing…", "Publish"]);
  });

  it("keeps its three-minute bound while afk checks, and says so past it (AFK-14964)", async () => {
    view = inReview();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ checking: true }), { status: 202 }));
    try {
      pressFor("admin");
      fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
      fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
      await screen.findByRole("button", { name: "Checking for secrets…" });
      await vi.advanceTimersByTimeAsync(177_000);
      expect(screen.queryByRole("alert")).toBeNull();
      await vi.advanceTimersByTimeAsync(6_000);
      expect((await screen.findByRole("alert")).textContent).toBe("afk was still checking the version for secrets after three minutes. Publish again.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks nothing more once the dialog closes while afk is checking (AFK-14964)", async () => {
    view = inReview();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let asks = 0;
    vi.stubGlobal("fetch", async () => {
      asks++;
      return new Response(JSON.stringify(asks === 1 ? { checking: true } : { publish: { version: 4, at: published.at, by: "Sam Sender", words: null } }), { status: asks === 1 ? 202 : 201 });
    });
    try {
      pressFor("admin");
      fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
      fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
      await screen.findByRole("button", { name: "Checking for secrets…" });
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await vi.advanceTimersByTimeAsync(6_000);
    } finally {
      vi.useRealTimers();
    }
    expect(asks).toBe(1);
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
      "Version 4 doesn’t hold Priya Shah’s edit of 20 Dec 2026 in Confluence, which Sam Hill took in as version 5, so afk refuses to write over it. Close this and open Publish to Confluence… again to publish version 5.",
    );
    cleanup();
    view = inReview({ published, edit: { pageVersion: 5, by: "Priya Shah", at: null, read: true, decision: null } });
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    expect((await screen.findByRole("dialog")).textContent).not.toContain("This writes over");
  });

  it("opens its footer with a ghost Cancel, live while a write is out, and ends with Publish, the one filled press, keeping its title (AFK-14973)", async () => {
    view = inReview();
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    const dialog = await screen.findByRole("dialog");
    expect(footerPresses(dialog)).toEqual(["ghost Cancel", "default Publish"]);
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await screen.findByRole("button", { name: "Publishing…" });
    expect(dialog.querySelector("h2")?.textContent).toBe("Publish version 4 to Confluence");
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect([cancel.hasAttribute("disabled"), cancel.getAttribute("aria-disabled")]).toEqual([false, null]);
    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says a refusal opening with afk's name as a full sentence, afk in lower case (AFK-14973)", async () => {
    view = inReview();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "afk couldn't reach Confluence" }), { status: 502 }));
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
    expect((await screen.findByRole("alert")).textContent).toBe("afk couldn't reach Confluence.");
  });

  it("shows a refusal in its words as an alert, and holds the press where the version names no place", async () => {
    view = inReview();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "the dialog showed page 1 in space ARCH, and version 4 records page 2 in space ARCH, so nothing was published." }), { status: 409 }));
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The dialog showed page 1 in space ARCH, and version 4 records page 2 in space ARCH, so nothing was published.");
    cleanup();
    view = inReview({ target: { version: 4, title: "HLD", place: null, draw: [] } });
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
    const link = screen.getByRole("link", { name: "Open in Confluence" });
    expect(link.getAttribute("href")).toBe(published.url);
    // Drawn as afk's other links to an outside page: underlined at rest, 44pt below lg (AFK-14973).
    expectNewTab(link);
    expect(link.className.split(" ")).toEqual(expect.arrayContaining(["underline", "min-h-11", "lg:min-h-0"]));
    await expectAccessible(container, "ArtefactPublish row");
  });

  it("waits with Loading and says a read that failed in afk's failure words, muted (AFK-14973)", () => {
    view = null;
    expect(render(<ConfluenceFact docId="a1" />).container.textContent).toBe("");
    cleanup();
    readFailure = "afk couldn't be reached.";
    const line = render(<ConfluenceFact docId="a1" />).container.querySelector<HTMLElement>('[role="status"]')!;
    expect(line.textContent).toBe("Publishing to Confluence couldn't be read. afk couldn't be reached.");
    expectFailureLine(line);
  });

  it("shows the newest refusal as an alert naming the version, until a later press", async () => {
    view = inReview({ published, target: { version: 5, title: "HLD", place: ARCH, draw: [] }, refusal: { version: 5, at: "2026-12-20T15:00:00.000Z", by: "Laurence Hartgill", words: "Priya Shah edited the page in Confluence on 20 Dec 2026 at 14:05 UTC, after afk published version 4, so afk left the page as it is" } });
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
      sent.push(pressed(init.body));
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
    expect(factsOf(await screen.findByRole("dialog"))[1]).toBe("Parent page: Page 123456. Its title couldn't be read. There is no page 123456 afk's account can see in ARCH.");
  });

  it("names the parent by id where afk's own read failed, in afk's failure words, never dropping it (AFK-14973)", async () => {
    view = inReview();
    parentFailure = "afk couldn't be reached.";
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    const dialog = await screen.findByRole("dialog");
    expect(factsOf(dialog)[1]).toBe("Parent page: Page 123456. Its title couldn't be read. afk couldn't be reached.");
    expectFailureLine(dialog.querySelector("dd [role=\"status\"]")!);
  });

  it("names the parent by id while the read is on its way, and where it read another place", async () => {
    view = inReview();
    pressFor("admin");
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    expect(factsOf(await screen.findByRole("dialog"))[1]).toBe("Parent page: Page 123456");
    cleanup();
    parentRead = { target: { version: 4, title: "HLD", place: { space: "ARCH", parent: "999" }, draw: [] }, parentTitle: "Elsewhere" };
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
