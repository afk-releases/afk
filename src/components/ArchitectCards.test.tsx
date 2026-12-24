// @vitest-environment jsdom
//
// AFK-2427, Q8. The architect's page reads as accessible to axe: its first
// drawing waiting on you, and once accepted, what waits on you and the
// architecture with its view switch, parts and weekly check.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { format } from "date-fns/format";
import type { ArchitectPayload } from "@/lib/domain/sessions";
import { expectAccessible } from "./test-a11y";
import { expectHere } from "./test-link-marks";

const view: { data: ArchitectPayload | null } = { data: null };
// What a press answers, and the card's read back after it (AFK-11246).
const press: { answer: () => Promise<unknown>; refresh: () => unknown } = { answer: async () => ({ ok: true, status: 200, data: {} }), refresh: () => {} };
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: view.data, refresh: () => press.refresh() }),
}));
vi.mock("./useWrite", () => ({ useWrite: () => () => press.answer() }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(search.value) }));
const search = { value: "" };

const { ArchitectBeforeBaseline, ArchitectNotice, ArchitectPageDrawing, ArchitectWaiting, FirstDrawingBar, RelationshipsCard, WhileFirstDrawingWaits } = await import("./ArchitectCards");

const INTRO = "It keeps the product's shape in three views.";
/** The Architect page's drawing and what sits beneath it, as `ManagerView` gives them. */
const Drawing = ({ onOpenDoc = () => {} }: { onOpenDoc?: (id: string) => void }) => (
  <ArchitectPageDrawing productId="p1" productSlug="fixture" productName="Fixture shop" intro={INTRO} onOpenDoc={onOpenDoc} />
);

afterEach(() => {
  cleanup();
  press.answer = async () => ({ ok: true, status: 200, data: {} });
  press.refresh = () => {};
  vi.restoreAllMocks();
});

const at = "2026-10-20T08:00:00.000Z";
const CONTENT = [
  "## Containers",
  "```mermaid",
  "C4Container",
  '  Container(server, "Server", "Next.js", "the back office")',
  '  ContainerDb(db, "Postgres", "Postgres", "sales")',
  '  Rel(server, db, "reads and writes")',
  "```",
  "| Alias | Name | What it is | Evidence |",
  "|---|---|---|---|",
  "| server | Server | The app | `image:app/Dockerfile` |",
  "## Context",
  "```mermaid",
  "C4Context",
  '  System(shop, "Fixture shop", "the till")',
  "```",
].join("\n");

const payload = (over: Partial<ArchitectPayload>): ArchitectPayload => ({
  doc: { id: "doc-1", content: CONTENT, acceptedAt: at },
  baseline: null,
  changes: [],
  checkIntervalDays: 7,
  checkedAt: at,
  drift: null,
  relationships: [],
  kickedOffAt: at,
  live: false,
  lane: null,
  pairs: [],
  ...over,
});

describe("the architect's cards", () => {
  const waiting = { item: "amendment:a-1", ref: "FIX-9", content: CONTENT, at, answered: false, why: "I read the **till** repo.\n\n- Nothing draws the kitchen yet.", repos: 2, read: [{ repo: "app", commit: "ebf1f0d" }, { repo: "ops", commit: "c692c0f" }] };

  it("reviews its first drawing, waiting on you, at full size, and reads as accessible (Q8, AFK-3549)", async () => {
    view.data = payload({ doc: { id: "doc-1", content: CONTENT, acceptedAt: null }, baseline: waiting, live: true });
    render(
      <>
        <ArchitectWaiting productId="p1" productSlug="fixture" />
        <Drawing />
        <ArchitectNotice productId="p1" productSlug="fixture" productName="Fixture shop" />
        <ArchitectBeforeBaseline productId="p1" productName="Fixture shop" does={["keeps three views", "checks each week"]} />
        <FirstDrawingBar productId="p1" productName="Fixture shop" />
      </>,
    );
    // The header says it waits, and the page draws it as its own drawing, the role's line beneath (AFK-14987).
    expect(screen.getAllByText("First drawing · waiting for you").length).toBeGreaterThan(0);
    expect(screen.getByRole("region", { name: "Diagram" })).toBeTruthy();
    expect(screen.getByText(INTRO)).toBeTruthy();
    // What it read: the repos, and main when it was filed.
    expect(screen.getByText(/The architect read Fixture shop's two repos and drew Fixture shop as it stands\. Drawn at/)).toBeTruthy();
    expect(screen.getByText("ebf1f0d").tagName).toBe("CODE");
    cleanup();
    // A repo git couldn't answer for still counts as read; only the commits leave it out.
    view.data = payload({ doc: null, baseline: { ...waiting, repos: 3, read: [] } });
    render(<Drawing />);
    const line = screen.getByText(/read Fixture shop's three repos and drew Fixture shop as it stands\. Drawn at/);
    expect(line.textContent).not.toContain("when main was");
    cleanup();
    view.data = payload({ doc: { id: "doc-1", content: CONTENT, acceptedAt: null }, baseline: waiting, live: true });
    render(
      <>
        <Drawing />
        <ArchitectNotice productId="p1" productSlug="fixture" productName="Fixture shop" />
        <ArchitectBeforeBaseline productId="p1" productName="Fixture shop" does={["keeps three views", "checks each week"]} />
        <FirstDrawingBar productId="p1" productName="Fixture shop" />
      </>,
    );
    // It opens at the first view, each named with its count of parts, and lists every part.
    expect(screen.getByRole("button", { name: /^Context\s*1\s*part$/ }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /^Containers\s*2\s*parts$/ }));
    expect(screen.getByText("Postgres")).toBeTruthy();
    // What it found is the draft's why, and the text is folded beneath.
    expect(screen.getByRole("heading", { name: "What it found" })).toBeTruthy();
    expect(screen.getByText("Nothing draws the kitchen yet.")).toBeTruthy();
    expect(screen.getByText("The text, line by line")).toBeTruthy();
    // The bar answers it here: Accept, Change it… and Decline… (AFK-3547's route and gate).
    const bar = screen.getByRole("region", { name: "Answer the first drawing" });
    expect(bar.textContent).toContain("Accept makes this Fixture shop's Architecture, signed by you.");
    expect(screen.getAllByRole("button", { name: /Accept/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /Change it…/ }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: /in the Inbox/ })).toBeNull();
    // Its first drawing is the architecture to read while it waits.
    expect(screen.queryByText("Nothing accepted yet.")).toBeNull();
    expect(screen.getByText(/None recorded yet\. Once you accept the architecture/)).toBeTruthy();
    await expectAccessible(document.body, "ArchitectCards");
  });

  it("carries the bar only while its first drawing waits (AFK-3549)", () => {
    const seen: boolean[] = [];
    const probe = (foot?: React.ReactNode) => {
      seen.push(!!foot);
      return null;
    };
    view.data = payload({ doc: null, baseline: waiting });
    render(<WhileFirstDrawingWaits productId="p1" productName="Fixture shop">{probe}</WhileFirstDrawingWaits>);
    cleanup();
    view.data = payload({ doc: null, baseline: { ...waiting, answered: true } });
    render(<WhileFirstDrawingWaits productId="p1" productName="Fixture shop">{probe}</WhileFirstDrawingWaits>);
    cleanup();
    view.data = payload({});
    render(<WhileFirstDrawingWaits productId="p1" productName="Fixture shop">{probe}</WhileFirstDrawingWaits>);
    expect(seen).toEqual([true, false, false]);
  });

  it("draws its first drawing at the view an Inbox tile named (AFK-3547)", () => {
    search.value = "view=containers";
    view.data = payload({ doc: null, baseline: waiting, live: false });
    render(<Drawing />);
    expect(screen.getByRole("button", { name: /^Containers\s*2\s*parts$/ }).getAttribute("aria-pressed")).toBe("true");
    search.value = "";
  });

  it("opens Deployment at the place ?place= names, and keeps the place chosen in the address (AFK-14990)", async () => {
    const DEPLOYMENT = [
      "## Deployment",
      "```mermaid",
      "C4Deployment",
      '  Deployment_Node(cloud, "A cloud region") {',
      '    Container(server_c, "Server")',
      "  }",
      '  Deployment_Node(shop, "The shop") {',
      '    Container(till, "Till")',
      "  }",
      "```",
    ].join("\n");
    search.value = "view=deployment&place=shop";
    window.history.replaceState(null, "", "/p/fixture/architect?view=deployment&place=shop");
    view.data = payload({ doc: { id: "doc-1", content: `${CONTENT}\n${DEPLOYMENT}`, acceptedAt: at } });
    render(<Drawing />);
    const menu = screen.getByRole("combobox", { name: "Place" });
    expect(menu.textContent).toContain("The shop");
    const pick = async (name: RegExp) => {
      await act(async () => {
        fireEvent.click(menu);
      });
      const option = await screen.findByRole("option", { name });
      // Base UI's select picks an option on the pointer's press and release, not a bare click.
      await act(async () => {
        fireEvent.pointerDown(option, { pointerType: "mouse" });
        fireEvent.mouseDown(option);
        fireEvent.pointerUp(option, { pointerType: "mouse" });
        fireEvent.mouseUp(option);
        fireEvent.click(option);
      });
    };
    await pick(/^All places/);
    expect(window.location.search).toBe("?view=deployment");
    await pick(/^A cloud region/);
    expect(window.location.search).toBe("?view=deployment&place=cloud");
    cleanup();
    // A link naming a place the view lacks draws All places, and the address drops it.
    search.value = "view=deployment&place=gone";
    window.history.replaceState(null, "", "/p/fixture/architect?view=deployment&place=gone");
    render(<Drawing />);
    expect(screen.getByRole("combobox", { name: "Place" }).textContent).toContain("All places");
    expect(window.location.search).toBe("?view=deployment");
    search.value = "";
    window.history.replaceState(null, "", "/");
  });

  it("says a first drawing you answered waits on a person, with no answers to give again (AFK-3547)", () => {
    view.data = payload({ doc: null, baseline: { ...waiting, answered: true }, live: false });
    render(<ArchitectNotice productId="p1" productSlug="fixture" productName="Fixture shop" />);
    expect(screen.getByText(/It waits for a person before it draws again/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Accept/ })).toBeNull();
    expectHere(screen.getByRole("link", { name: /Open FIX-9 in the Inbox/ }));
  });

  it("reads the accepted architecture, its changes and drift, as accessible, and switches views (Q8)", async () => {
    view.data = payload({ changes: [{ ref: "FIX-7", title: "Containers: a website beside the server", at }], drift: { gone: [], undrawn: ["image:app/site/Dockerfile"] } });
    render(
      <>
        <ArchitectWaiting productId="p1" productSlug="fixture" />
        <Drawing />
        <ArchitectNotice productId="p1" productSlug="fixture" productName="Fixture shop" />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "1 drifted" }));
    expect(screen.getByText("not drawn: image:app/site/Dockerfile")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Containers\s*2\s*parts$/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Server")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Context/ }));
    expect(screen.getByRole("button", { name: /^Context/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Check now" })).toBeTruthy();
    await expectAccessible(document.body, "ArchitectCards");
  });

  it("says what waits for you as one link to the Inbox, and draws no section for it (AFK-14987)", () => {
    view.data = payload({ changes: [{ ref: "FIX-7", title: "Containers: a website beside the server", at }, { ref: "FIX-8", title: "Move the worker", at }] });
    render(
      <>
        <ArchitectWaiting productId="p1" productSlug="fixture" />
        <Drawing />
        <ArchitectNotice productId="p1" productSlug="fixture" productName="Fixture shop" />
      </>,
    );
    // The header's link and the phone's strip, each to the Inbox.
    const links = screen.getAllByRole("link", { name: "2 changes wait for you" });
    expect(links).toHaveLength(2);
    for (const l of links) {
      expect(l.getAttribute("href")).toBe("/p/fixture/inbox");
      expectHere(l);
    }
    expect(screen.queryByText("Waiting for you")).toBeNull();
    expect(screen.queryByText("Containers: a website beside the server")).toBeNull();
    cleanup();
    view.data = payload({ changes: [{ ref: "FIX-7", title: "Containers: a website beside the server", at }] });
    render(<ArchitectWaiting productId="p1" productSlug="fixture" />);
    expect(screen.getByRole("link", { name: "1 change waits for you" })).toBeTruthy();
    cleanup();
    view.data = payload({});
    render(<ArchitectWaiting productId="p1" productSlug="fixture" />);
    expect(document.body.textContent).toBe("");
    cleanup();
    // Before an Architecture is accepted a change has nothing to amend, so none is counted.
    view.data = payload({ doc: null, changes: [{ ref: "FIX-7", title: "Containers: a website beside the server", at }] });
    render(<ArchitectWaiting productId="p1" productSlug="fixture" />);
    expect(document.body.textContent).toBe("");
  });

  it("puts beneath the drawing the role's line, Accepted with History, the check and its interval, in that order (AFK-14987)", () => {
    const opened: string[] = [];
    view.data = payload({ checkedAt: new Date().toISOString(), drift: { gone: ["image:app/old/Dockerfile"], undrawn: ["image:app/site/Dockerfile"] } });
    render(<Drawing onOpenDoc={(id) => opened.push(id)} />);
    const text = document.body.textContent!;
    // The day is the reader's own, as the page words it in the browser's zone.
    // A phone's rows of the parts lead, before the role's line (AFK-14989).
    const order = ["Parts · 2", INTRO, `Accepted ${format(new Date(at), "d MMM")}`, "History", "Open the document", "Checked ", "2 drifted", "Checks the views against the repos every"];
    const where = order.map((w) => text.indexOf(w));
    expect(where.every((n) => n >= 0)).toBe(true);
    expect([...where].sort((a, b) => a - b)).toEqual(where);
    expect(screen.getByRole("link", { name: "History" }).getAttribute("href")).toBe("/docs/doc-1?history=all");
    fireEvent.click(screen.getByRole("button", { name: "Open the document" }));
    expect(opened).toEqual(["doc-1"]);
    // The drift count opens what drifted, and closes it again.
    const count = screen.getByRole("button", { name: "2 drifted" });
    expect(count.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("gone: image:app/old/Dockerfile")).toBeNull();
    fireEvent.click(count);
    expect(count.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("gone: image:app/old/Dockerfile")).toBeTruthy();
    fireEvent.click(count);
    expect(screen.queryByText("gone: image:app/old/Dockerfile")).toBeNull();
    // The key sits in the frame.
    expect(screen.getByRole("region", { name: "Diagram" }).querySelector('[aria-label="What the outlines mean"]')).toBeTruthy();
  });

  it("draws no parts table beneath an accepted Architecture, its parts rows a phone alone shows (AFK-14989)", () => {
    view.data = payload({});
    render(<Drawing />);
    expect(screen.queryByRole("table")).toBeNull();
    const rows = screen.getByRole("heading", { name: "Parts · 2" }).closest("section")!;
    expect(rows.parentElement!.className).toContain("lg:hidden");
    expect(within(rows).getAllByRole("button", { name: /^(Server|Postgres)/ })).toHaveLength(2);
  });

  it("keeps every part listed beneath a first drawing under review (AFK-14989)", () => {
    view.data = payload({ doc: { id: "doc-1", content: CONTENT, acceptedAt: null }, baseline: { item: "amendment:a-1", ref: "FIX-9", content: CONTENT, at, answered: false, why: "", repos: 1, read: [] } });
    render(<Drawing />);
    const table = screen.getByRole("table");
    // It opens at the first view, Context, and lists its every part.
    expect(within(table).getAllByRole("row").slice(1).map((r) => r.firstElementChild!.textContent)).toEqual(["Fixture shop"]);
    fireEvent.click(screen.getByRole("button", { name: /^Containers/ }));
    expect(within(screen.getByRole("table")).getAllByRole("row").slice(1).map((r) => r.firstElementChild!.textContent)).toEqual(["Server", "Postgres"]);
    expect(screen.queryByRole("heading", { name: /^Parts · / })).toBeNull();
  });

  it("says nothing drifted, or that it hasn't checked, as plain words (AFK-14987)", () => {
    view.data = payload({ checkedAt: "2026-10-20T08:00:00.000Z" });
    render(<Drawing />);
    expect(screen.getByText("nothing drifted")).toBeTruthy();
    expect(screen.getByText(`Checked ${format(new Date("2026-10-20T08:00:00.000Z"), "d MMM")}`)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /drifted/ })).toBeNull();
    cleanup();
    view.data = payload({ checkedAt: null });
    render(<Drawing />);
    expect(screen.getByText("Not checked yet")).toBeTruthy();
  });

  it("draws only the role's line where nothing is drawn yet, and the cards say the rest (AFK-14987)", () => {
    view.data = payload({ doc: null, baseline: null, live: true });
    render(
      <>
        <Drawing />
        <ArchitectNotice productId="p1" productSlug="fixture" productName="Fixture shop" />
      </>,
    );
    expect(screen.getByText(INTRO)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Diagram" })).toBeNull();
    expect(screen.getByText(/The architect is reading Fixture shop's repos/)).toBeTruthy();
  });

  it("reads a refused Save or Check now under the weekly check, never in the browser's alert (AFK-11246)", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    press.answer = async () => ({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." });
    view.data = payload({});
    render(<Drawing />);
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not run the check: afk couldn't be reached.");
    expect(screen.getByRole("button", { name: "Check now" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Checks the views against the repos every/), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Could not set the weekly check's interval: afk couldn't be reached."));
    expect(alert).not.toHaveBeenCalled();
  });

  it("says Checking… until the card has read the check back, then what it found (AFK-11246)", async () => {
    let landed = () => {};
    press.refresh = () => new Promise<void>((done) => (landed = done));
    press.answer = async () => ({ ok: true, status: 200, data: { drift: { gone: [], undrawn: [] }, told: false } });
    view.data = payload({});
    render(<Drawing />);
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect(await screen.findByText("Nothing drifted.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Checking…" })).toBeTruthy();
    landed();
    expect(await screen.findByRole("button", { name: "Check now" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says Saving… until the card has read the interval back (AFK-11246)", async () => {
    let landed: (() => void) | null = null;
    press.refresh = () => new Promise<void>((done) => (landed = done));
    view.data = payload({});
    render(<Drawing />);
    fireEvent.change(screen.getByLabelText(/Checks the views against the repos every/), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(landed).not.toBeNull());
    expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();
    landed!();
    await waitFor(() => expect(screen.queryByRole("button", { name: /Sav/ })).toBeNull());
  });

  it("says the last check found no edges marked, where the tables have no Edge column, as accessible (AFK-3331)", async () => {
    view.data = payload({ drift: { gone: [], undrawn: [], unmarked: true } });
    render(<Drawing />);
    fireEvent.click(screen.getByRole("button", { name: "1 drifted" }));
    expect(screen.getByText("The last check found the views and the repos apart.")).toBeTruthy();
    expect(screen.getByText("no edges marked: the tables have no Edge column")).toBeTruthy();
    await expectAccessible(document.body, "ArchitectCards");
  });

  it("breaks a key anywhere inside the drift box, so the page's column never scrolls sideways (AFK-13313)", () => {
    const key = "compose:fixture/.devcontainer/compose.yml#workspace";
    view.data = payload({ drift: { gone: [], undrawn: [key] } });
    render(<Drawing />);
    fireEvent.click(screen.getByRole("button", { name: "1 drifted" }));
    const line = screen.getByText(`not drawn: ${key}`);
    expect(line.closest("ul")!.className.split(" ")).toContain("wrap-anywhere");
  });

  it("says a full lane with no clean boundary calls for the cheaper relief first, and the repos that change together (AFK-2434)", async () => {
    const lane = { repo: "app", busyHours: 20, over: 8, peak: 14, holdMs: 7.3 * 60_000, queue: null, pressed: true };
    view.data = payload({ lane: { at: new Date().toISOString(), lane, changes: 120, split: [], relief: true, parts: [] }, pairs: [{ a: "app", b: "ops", either: 30, both: 12 }] });
    render(<Drawing />);
    expect(screen.getByText(/The app lane was over in 8 of the 20 busy hours in the last 7 days\. No part's boundary is clean enough to split along, so the cheaper relief comes first/)).toBeTruthy();
    expect(screen.getByText(/app and ops changed together in 12 of the 30 recent changes to either/)).toBeTruthy();
    await expectAccessible(document.body, "ArchitectCards");
  });

  it("says nothing of a lane that isn't under pressure", () => {
    const lane = { repo: "app", busyHours: 20, over: 2, peak: 3, holdMs: 60_000, queue: null, pressed: false };
    view.data = payload({ lane: { at: new Date().toISOString(), lane, changes: 0, split: [], relief: false, parts: [] } });
    render(<Drawing />);
    expect(screen.queryByText(/busy hours/)).toBeNull();
  });

  it("lists what the product uses and gives, each with its kind, as accessible (AFK-2428)", async () => {
    const end = (id: string, name: string) => ({ id, name, slug: name.toLowerCase().replace(/ /g, "-") });
    const rel = (id: string, provider: ReturnType<typeof end>, consumer: ReturnType<typeof end>, kind: "hosting" | "access", crosses: string) => ({
      id,
      providerId: provider.id,
      consumerId: consumer.id,
      provider,
      consumer,
      kind,
      crosses,
      contract: "",
      evidence: [],
      roles: ["architect" as const],
      recordedBy: provider.id,
      amendmentId: null,
      acceptedAt: at,
      acceptedBy: null,
      release: null,
      pin: null,
      watch: null,
      releaseRead: null,
    });
    const shop = end("p1", "Fixture shop");
    view.data = payload({ relationships: [rel("r1", end("p2", "Acme platform"), shop, "hosting", "Its cluster and its names")] });
    render(<RelationshipsCard productId="p1" productName="Fixture shop" />);
    const list = screen.getByRole("list", { name: "Relationships" });
    expect(list.textContent).toContain("Acme platform");
    expect(list.textContent).toContain("Hosting");
    expect(list.textContent).toContain("Its cluster and its names");
    expect(list.textContent).toContain("No other product uses Fixture shop.");
    await expectAccessible(document.body, "ArchitectCards");
    cleanup();
    view.data = payload({ relationships: [rel("r2", shop, end("p3", "Globex app"), "access", "A read-only login")] });
    render(<RelationshipsCard productId="p1" productName="Fixture shop" />);
    expect(screen.getByRole("list", { name: "Relationships" }).textContent).toContain("Fixture shop uses nothing from another product.");
    expect(screen.getByText("Globex app")).toBeTruthy();
  });

  it("says the consumer's pin and the newest release on a watched contract, as board 3 draws it (AFK-2660)", async () => {
    const payments = { id: "p2", name: "Payments API", slug: "payments-api" };
    const checkout = { id: "p1", name: "checkout", slug: "checkout" };
    const out = new Date(Date.now() - 86_400_000).toISOString();
    view.data = payload({
      relationships: [
        {
          id: "r1",
          providerId: payments.id,
          consumerId: checkout.id,
          provider: payments,
          consumer: checkout,
          kind: "api" as const,
          crosses: "Its OpenAPI spec, api/openapi.yaml",
          contract: "api/openapi.yaml",
          evidence: [],
          roles: ["architect" as const],
          recordedBy: payments.id,
          amendmentId: null,
          acceptedAt: out,
          acceptedBy: null,
          release: { repo: "payments-api", ref: "tags" as const, pattern: "v*" },
          pin: { release: "v4.2.0", commit: null, file: null, at: out },
          watch: { newest: "v4.3.0", newestAt: out, between: [], past: true, contractChanged: true, wokeFor: "v4.3.0", wokeAt: out },
          releaseRead: { release: "v4.3.0", finding: "found nothing to change", at: out },
        },
      ],
    });
    render(<RelationshipsCard productId="p1" productName="checkout" />);
    expect(screen.getByRole("list", { name: "Relationships" }).textContent).toContain(
      "Its OpenAPI spec, api/openapi.yaml. checkout is on v4.2.0. v4.3.0 came out yesterday, and the checkout architect found nothing to change.",
    );
    await expectAccessible(document.body, "ArchitectCards");
  });
});
