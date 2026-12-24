// @vitest-environment jsdom
//
// AFK-14294. A team's record (the team record design, 9901a8d7 version 5):
// its presses for whoever steers at the client or holds the team, naming its
// holder for a steerer, tying products and removing it for an Admin, and a
// reader who may do none of it reads it with no press, as a Viewer's foot says.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TeamChoices, TeamPayload, TeamRecordView } from "@/lib/domain/teams";
import type { Sight } from "@/lib/sight";
import { expectAccessible } from "./test-a11y";
import { SightProvider } from "./SightProvider";

const page: { payload: TeamPayload | null } = { payload: null };
const sent: { url: string; method?: string; body?: unknown }[] = [];
/** What the record's dialogs' choices read answers, as one opens. */
let choices: TeamChoices | null = null;
const asked: string[] = [];
/** While set, every write waits on it, so a press's word and lock can be read while it is out. */
let held: PromiseWithResolvers<void> | null = null;
/** What each page of older notes answers, by its URL (`?before=`); a URL with none reads as still waiting. */
const older = new Map<string, TeamPayload>();
vi.mock("@/lib/client-data", async (actual) => ({
  // The rest as it is: Assign…'s kept answer reads the request deadline (AFK-14974).
  ...(await actual<typeof import("@/lib/client-data")>()),
  useReadOnce: (url: string | null) => {
    if (url?.includes("?before=")) asked.push(url);
    const data = url === null ? null : url.includes("?before=") ? (older.get(url) ?? null) : choices;
    return { data, missing: false, failure: data || url === null ? null : "afk couldn't be reached." };
  },
  useDetail: (url: string) => {
    // Assign…'s menu reads the client's team choices as it opens (AFK-14974).
    if (url.endsWith("/teams/choices")) return { data: choices, failure: null, missing: false, refresh: async () => {} };
    asked.push(url);
    return { data: page.payload, setData: (next: (had: TeamPayload | null) => TeamPayload | null) => (page.payload = next(page.payload)), refresh: async () => {}, failure: null, missing: false };
  },
  mutate: async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    sent.push({ url, ...opts });
    if (held) await held.promise;
    return { ok: true, status: 200, data: { team: page.payload!.team } };
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => "/c/acme/teams/t1", useSearchParams: () => new URLSearchParams() }));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "client", id: "c1", slug: "acme", name: "Acme Ltd" } }) }));
vi.mock("./PageHeader", () => ({
  default: ({ title, controls }: { title: string; controls?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {controls}
    </header>
  ),
}));

const { default: TeamRecord } = await import("./TeamRecord");

afterEach(() => {
  cleanup();
  sent.length = 0;
});

const note1 = { id: "n1", text: "Prefers requests batched for the Thursday sync.", by: { id: "jo", name: "Jo Bell" }, at: "2026-12-04T10:00:00.000Z" };

const payments: TeamRecordView = {
  id: "t1",
  clientId: "c1",
  name: "Payments platform",
  people: [{ name: "Dev Patel", role: "Tech lead" }, { name: "Hannah Webb", role: "Product owner" }],
  holder: { id: "jo", name: "Jo Bell" },
  products: [{ id: "p2", name: "payments-api", slug: "payments-api", opens: false }],
  nextConversationAt: null,
  notes: [{ id: "n1", text: "Prefers requests batched for the Thursday sync.", by: { id: "jo", name: "Jo Bell" }, at: "2026-12-04T10:00:00.000Z" }],
  notesOlder: 0,
  createdAt: "2026-11-27T10:00:00.000Z",
};

const record = (over: Partial<TeamPayload> = {}): TeamPayload => ({ client: { id: "c1", slug: "acme", name: "Acme Ltd" }, team: payments, apart: false, steers: false, admin: false, edits: false, holds: false, ...over });

/** As `sightIn` gives them: a Viewer at the client, Jo with a role only at acme-shop, and an Admin of the client. */
const VIEWER: Sight = { all: null, clients: { c1: "viewer" }, products: { p1: "viewer", p2: "viewer" } };
const JO: Sight = { all: null, clients: {}, products: { p1: "member" } };
const ADMIN: Sight = { all: null, clients: { c1: "admin" }, products: { p1: "admin", p2: "admin" } };

const show = (sight: Sight) =>
  render(
    <SightProvider sight={sight}>
      <TeamRecord teamId="t1" clientSlug="acme" />
    </SightProvider>,
  );

describe("a team's record (AFK-14294)", () => {
  it("draws no press for a reader who neither steers nor holds it, and says they can read it", async () => {
    page.payload = record();
    show(VIEWER);
    expect(screen.getByRole("heading", { name: "Payments platform" })).toBeTruthy();
    expect(screen.getByText("Jo Bell")).toBeTruthy();
    expect(screen.getByText("Prefers requests batched for the Thursday sync.")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("You can read this, not change it.")).toBeTruthy();
    await expectAccessible(document.body, "TeamRecord");
  });

  it("lets its holder edit the record and add a note, but neither name its holder, tie a product nor remove it", async () => {
    page.payload = record({ edits: true, holds: true });
    show(JO);
    expect(screen.getByText("Jo Bell (you)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Rename…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit…" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Tie a product…" })).toBeNull();
    // Who holds it is a steerer's to change, never the holder's as such.
    expect(screen.getAllByRole("button", { name: "Change…" })).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("A note on how they work"), { target: { value: "Dev answers anything about the API." } });
    fireEvent.click(screen.getByRole("button", { name: "Add a note" }));
    await waitFor(() => expect(sent).toEqual([{ url: "/api/teams/t1/notes", method: "POST", body: { text: "Dev answers anything about the API." } }]));
    expect(screen.queryByText("You can read this, not change it.")).toBeNull();
    await expectAccessible(document.body, "TeamRecord: its holder's");
  });

  it("gives an Admin of the client every press, the products they run with their Working agreements", async () => {
    page.payload = record({
      edits: true,
      steers: true,
      admin: true,
      team: { ...payments, products: [{ id: "p2", name: "payments-api", slug: "payments-api", opens: true, agreement: { docId: "d1", acceptedAt: "2026-11-03T10:00:00.000Z" } }] },
    });
    choices = { candidates: [{ id: "jo", name: "Jo Bell", role: "Member at acme-shop" }], unmanaged: [{ id: "p2", name: "payments-api", teamId: "t1" }, { id: "p4", name: "ledger", teamId: "t9" }] };
    show(ADMIN);
    expect(screen.getByRole("link", { name: "payments-api" }).getAttribute("href")).toBe("/p/payments-api");
    expect(screen.getByRole("link", { name: "Working agreement" }).getAttribute("href")).toBe("/docs/d1");
    expect(screen.getByText(/accepted 3 Nov/)).toBeTruthy();
    // Who holds it is the shared Assign…, beside the next conversation's Change… (AFK-14974).
    expect(screen.getAllByRole("button", { name: "Change…" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Assign…" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Tie a product…" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Tie it" }));
    await waitFor(() => expect(sent).toEqual([{ url: "/api/teams/t1/products", method: "POST", body: { productIds: ["p4"] } }]));
  });

  it("reads older notes a page at a time by the oldest shown, focuses the first drawn, and keeps them when a note is added", async () => {
    const note = (i: number) => ({ id: `n${i}`, text: `Note ${i}`, by: null, at: `2026-12-04T10:${String(i).padStart(2, "0")}:00.000Z` });
    const notes = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => note(from + k));
    // 45 notes: the newest 20 shown, then two pages before them, the second of 5.
    page.payload = record({ edits: true, steers: true, team: { ...payments, notes: notes(26, 45), notesOlder: 25 } });
    older.set("/api/teams/t1?before=n26", record({ team: { ...payments, notes: notes(6, 25), notesOlder: 5 } }));
    older.set("/api/teams/t1?before=n6", record({ team: { ...payments, notes: notes(1, 5), notesOlder: 0 } }));
    asked.length = 0;
    // The note that holds focus, by its text.
    const focused = () => (document.activeElement?.tagName === "LI" ? document.activeElement.querySelector("p")?.textContent : null);
    show(ADMIN);
    expect(asked).toEqual(["/api/teams/t1"]);
    fireEvent.click(screen.getByRole("button", { name: "Show older (25)" }));
    await waitFor(() => expect(focused()).toBe("Note 6"));
    expect(asked).toContain("/api/teams/t1?before=n26");
    fireEvent.click(screen.getByRole("button", { name: "Show older (5)" }));
    await waitFor(() => expect(focused()).toBe("Note 1"));
    expect(screen.queryByRole("button", { name: /Show older/ })).toBeNull();
    const shown = () => screen.getAllByText(/^Note \d+$/).map((p) => p.textContent);
    expect(shown()).toEqual(notes(1, 45).map((n) => n.text));
    // A note added answers with the newest page alone, and the older ones stay above it.
    page.payload = { ...page.payload!, team: { ...payments, notes: notes(27, 46), notesOlder: 26 } };
    fireEvent.change(screen.getByLabelText("A note on how they work"), { target: { value: "Note 46" } });
    fireEvent.click(screen.getByRole("button", { name: "Add a note" }));
    await waitFor(() => expect(shown()).toEqual(notes(1, 46).map((n) => n.text)));
  });

  it("says why older notes couldn't be read", async () => {
    page.payload = record({ team: { ...payments, notes: [note1], notesOlder: 3 } });
    show(VIEWER);
    fireEvent.click(screen.getByRole("button", { name: "Show older (3)" }));
    expect((await screen.findByRole("status")).textContent).toMatch(/Older notes couldn't be read/);
    expect(screen.getByRole("button", { name: "Reading older notes…" })).toBeTruthy();
  });
});

// AFK-14296: the record's Conversations list reads the conversation record.
describe("a team's conversations (AFK-14296)", () => {
  it("says when the last conversation was, lists each conversation, and opens one onto what it gave", async () => {
    page.payload = record({
      team: {
        ...payments,
        conversations: [
          { id: "c2", at: "2026-12-11T10:00:00.000Z", how: "teams", title: null, notes: null, recorded: "typed", by: { id: "jo", name: "Jo Bell" }, teams: [{ id: "t1", name: "Payments platform" }], gave: [{ kind: "answer", requestId: "r1", requestTitle: "Can one refund be split across two cards?", productId: "p1", words: "Yes, up to two cards.", saidBy: "Hannah Webb" }] },
          { id: "c1", at: "2026-12-04T10:00:00.000Z", how: "meeting", title: null, notes: null, recorded: "typed", by: { id: "jo", name: "Jo Bell" }, teams: [{ id: "t1", name: "Payments platform" }], gave: [{ kind: "raise", requestId: "r2", requestTitle: "Which refund API version stays after March?", productId: "p1", words: null, saidBy: null }] },
        ],
      },
    });
    show(VIEWER);
    expect(screen.getByText("Last conversation 11 Dec, on Teams")).toBeTruthy();
    const rows = screen.getAllByRole("button", { expanded: false });
    expect(rows.map((r) => r.textContent)).toEqual(["11 DecTeamsTyped in afk by Jo Bell1 answer", "4 DecMeetingTyped in afk by Jo Bell1 raised"]);
    fireEvent.click(rows[0]);
    expect(screen.getByText(/Yes, up to two cards\./)).toBeTruthy();
    await expectAccessible(document.body, "TeamRecord: its conversations");
  });

  it("says a team never met has had no conversation yet", () => {
    page.payload = record({ team: { ...payments, conversations: [] } });
    show(VIEWER);
    expect(document.body.textContent).toContain("No conversation yet. A conversation shows here once one is filed");
  });
});

// AFK-14297: a conversation filed from its transcript, read by afk, and File a conversation… on the record.
describe("a filed conversation (AFK-14297)", () => {
  const filed = (over: object) => ({ id: "c3", at: "2026-12-16T10:00:00.000Z", how: "meeting" as const, title: "Weekly sync", notes: null, recorded: "filed" as const, transcriptDocId: "d1", by: { id: "jo", name: "Jo Bell" }, teams: [{ id: "t1", name: "Payments platform" }], gave: [], ...over });

  it("says what afk recorded from it, links its transcript for a reader of the client's documents, and names the conversation a note came from", async () => {
    page.payload = record({
      readsDocs: true,
      team: {
        ...payments,
        notes: [{ ...note1, text: "Hannah checks card questions with the card scheme.", from: { id: "c3", at: "2026-12-16T10:00:00.000Z", how: "meeting" } }],
        conversations: [
          filed({
            read: "read",
            gave: [
              { kind: "answer", requestId: "r2", requestTitle: "Which refund API version stays after March?", productId: "p1", words: "v2 stays until 30 June.", saidBy: "Dev Patel, tech lead" },
              { kind: "answer", requestId: "r3", requestTitle: "Allow the staging callback", productId: "p1", words: "I allowed it yesterday.", saidBy: "Dev Patel, tech lead" },
              { kind: "raise", requestId: "r1", requestTitle: "Can one refund be split across two cards?", productId: "p1", words: "I need to check with the card scheme.", saidBy: "Hannah Webb" },
            ],
          }),
        ],
      },
    });
    show(VIEWER);
    expect(screen.getByText("From the 16 Dec meeting")).toBeTruthy();
    const [row] = screen.getAllByRole("button", { expanded: false });
    expect(row.textContent).toBe("16 DecMeeting · Weekly syncTranscript · filed by Jo Bell2 answers recorded · 1 request raised");
    fireEvent.click(row);
    const link = screen.getByRole("link", { name: "Open the transcript" });
    expect(link.getAttribute("href")).toBe("/docs/d1");
    // Underlined at rest, among the line's words.
    expect(link.className.split(" ")).toContain("underline");
    expect(screen.getByText(/I need to check with the card scheme\./)).toBeTruthy();
    await expectAccessible(document.body, "TeamRecord: a filed conversation");
  });

  it("names no transcript link for a reader who can't open the client's documents", () => {
    page.payload = record({ readsDocs: false, team: { ...payments, conversations: [filed({ read: "read" })] } });
    show(JO);
    fireEvent.click(screen.getAllByRole("button", { expanded: false })[0]);
    expect(screen.queryByRole("link", { name: "Open the transcript" })).toBeNull();
  });

  it("says afk is reading one, and one its reader left reads Not read yet, with Read it again for whoever may file", async () => {
    page.payload = record({ edits: true, holds: true, team: { ...payments, conversations: [filed({ id: "c4", read: "reading" }), filed({ read: "not_read" })] } });
    show(JO);
    const rows = screen.getAllByRole("button", { expanded: false });
    expect(rows.map((r) => r.textContent?.split("Jo Bell")[1])).toEqual(["afk is reading it…", "Not read yet"]);
    fireEvent.click(rows[1]);
    fireEvent.click(screen.getByRole("button", { name: "Read it again" }));
    await waitFor(() => expect(sent.at(-1)).toMatchObject({ url: "/api/teams/t1/conversations/c3/read", method: "POST" }));
    expect(screen.getByRole("button", { name: "Starting…" })).toBeTruthy();
  });

  it("offers a Viewer no Read it again and no File a conversation…", () => {
    page.payload = record({ team: { ...payments, conversations: [filed({ read: "not_read" })] } });
    show(VIEWER);
    fireEvent.click(screen.getAllByRole("button", { expanded: false })[0]);
    expect(screen.queryByRole("button", { name: "Read it again" })).toBeNull();
    expect(screen.queryByRole("button", { name: /File a conversation/ })).toBeNull();
  });

  it("files a conversation from the record: the transcript pasted, the team there, and Filing… until afk answers", async () => {
    page.payload = record({ edits: true, holds: true, team: { ...payments, conversations: [] } });
    show(JO);
    fireEvent.click(screen.getByRole("button", { name: "File a conversation…" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "File it" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.change(within(dialog).getByLabelText("Title (optional)"), { target: { value: "Weekly sync" } });
    fireEvent.change(within(dialog).getByLabelText("The transcript or notes"), { target: { value: "Dev Patel: v2 stays until 30 June." } });
    expect(within(dialog).getByText(/afk reads it against Payments platform’s open requests/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "File it" }));
    await waitFor(() => expect(sent.at(-1)?.url).toBe("/api/teams/t1/conversations"));
    expect(sent.at(-1)!.body).toMatchObject({ how: "meeting", teams: ["t1"], title: "Weekly sync", text: "Dev Patel: v2 stays until 30 June." });
  });
});

// AFK-14974: the team page's presses in line with afk's: the header's as JourneyView draws its own, each box's action outline, and Who holds it the shared Assign….
describe("a team's page in line with the Inbox (AFK-14974)", () => {
  /** Whether a press is the system's outline button. */
  const outline = (b: HTMLElement) => /(^|\s)border-border(\s|$)/.test(b.className) && !/(^|\s)bg-primary(\s|$)/.test(b.className);

  it("draws Rename… and Remove… as outline presses with icons, and every box's action in the one outline look", () => {
    page.payload = record({ edits: true, steers: true, admin: true });
    choices = { candidates: [] };
    show(ADMIN);
    for (const name of ["Rename…", "Remove…"]) {
      const press = screen.getByRole("button", { name });
      expect([outline(press), !!press.querySelector("svg")]).toEqual([true, true]);
    }
    for (const name of ["Assign…", "Edit…", "Tie a product…", "Change…"]) expect(outline(screen.getByRole("button", { name }))).toBe(true);
  });

  it("shows who holds it with an avatar, and its Assign… opens the menu a Team's foot opens, writing the pick with what it saw", async () => {
    page.payload = record({ edits: true, steers: true, admin: true });
    choices = {
      candidates: [
        { id: "jo", name: "Jo Bell", role: "Member at acme-shop" },
        { id: "priya", name: "Priya Shah", role: "Member at Acme Ltd" },
      ],
      guests: [{ id: "maria", name: "Maria Costa", role: "Guest at Acme Ltd" }],
      namesPending: true,
    };
    show(ADMIN);
    const box = screen.getByRole("heading", { name: "Who holds it" }).closest("section")!;
    expect(box.textContent).toContain("JBJo Bell");
    fireEvent.click(within(box).getByRole("button", { name: "Assign…" }));
    const rows = (await screen.findAllByRole("menuitem")).map((i) => i.textContent);
    expect(rows).toEqual(["JBJo BellMember at acme-shopHolds it", "PSPriya ShahMember at Acme Ltd", "MCMaria CostaGuest at Acme Ltd", "Nobody: back to Acme Ltd's Admins", "Someone not in afk yet…"]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Priya Shah/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ url: "/api/teams/t1/holder", method: "PUT", body: { holderId: "priya", from: "jo" } });
    await expectAccessible(document.body, "TeamRecord: Who holds it");
  });

  it("names nobody yet with no avatar, and one named before sign-in as a Guest who hasn't signed in yet", () => {
    page.payload = record({ team: { ...payments, holder: null } });
    show(VIEWER);
    const box = () => screen.getByRole("heading", { name: "Who holds it" }).closest("section")!;
    // No initials before the words: nobody holds it, so no face.
    expect(box().textContent?.startsWith("Who holds itNobody yetRaises")).toBe(true);
    cleanup();
    page.payload = record({ team: { ...payments, holder: null, seats: [{ name: "Maria Costa", rowName: null, personId: null, pendingId: "e1", asHolder: true }] } });
    show(VIEWER);
    expect(box().textContent).toContain("Maria Costa · Guest · hasn't signed in yet");
  });


});

// AFK-15002: a press on each row of Their people is a link, as Correct it… on a Team's Answered rows, and Show older the outline small press Releases and Deployments draw.
describe("the team page's row presses and Show older (AFK-15002)", () => {
  const cls = (el: Element) => el.className.split(/\s+/);
  /** The link look with its 44pt floor below `lg`, and none of ghost's hover fill. */
  const rowLink = (b: HTMLElement) => {
    expect(cls(b)).toEqual(expect.arrayContaining(["underline-offset-4", "h-auto", "min-h-11", "lg:min-h-0", "ml-auto"]));
    expect(cls(b)).not.toContain("hover:bg-muted");
  };
  const seated = (): TeamPayload =>
    record({
      edits: true,
      steers: true,
      admin: true,
      team: { ...payments, seats: [{ name: "Dev Patel", rowName: "Dev Patel", personId: "dev", pendingId: null, asHolder: false }] },
    });

  it("draws Give a Guest seat… as a link that opens its dialog", async () => {
    page.payload = seated();
    choices = { candidates: [], guests: [] };
    show(ADMIN);
    const give = screen.getByRole("button", { name: "Give a Guest seat…" });
    rowLink(give);
    fireEvent.click(give);
    expect((await screen.findByRole("dialog")).textContent).toContain("A Guest seat for Hannah Webb");
  });

  it("draws Take the seat back as a link that sends the take-back, reading Taking back… and locked while it is out", async () => {
    page.payload = seated();
    show(ADMIN);
    const back = screen.getByRole("button", { name: "Take the seat back" });
    rowLink(back);
    held = Promise.withResolvers<void>();
    fireEvent.click(back);
    const taking = await screen.findByRole("button", { name: "Taking back…" });
    expect(taking.getAttribute("aria-disabled")).toBe("true");
    expect(sent).toEqual([{ url: "/api/teams/t1/guests", method: "DELETE", body: { personId: "dev" } }]);
    held.resolve();
    held = null;
    await expectAccessible(document.body, "TeamRecord: its row presses");
  });

  it("draws Show older as an outline small press", () => {
    page.payload = record({ team: { ...payments, notes: [note1], notesOlder: 3 } });
    show(VIEWER);
    const older = cls(screen.getByRole("button", { name: "Show older (3)" }));
    expect(older).toEqual(expect.arrayContaining(["border-border", "lg:h-7"]));
    expect(older).not.toContain("bg-primary");
    expect(older).not.toContain("text-primary");
  });
});

// AFK-14739: jsdom lays nothing out, so the classes that keep the record in a phone's column are held here.
describe("the record in a narrow column (AFK-14739)", () => {
  const cls = (el: Element) => el.className.split(/\s+/);
  it("keeps one track no wider than the column, wraps a section's head above its press, and a conversation's row grows from lg with the title yielding last", async () => {
    page.payload = record({
      edits: true,
      steers: true,
      admin: true,
      team: {
        ...payments,
        products: [{ id: "p2", name: "payments-api", slug: "payments-api", opens: true }],
        conversations: [{ id: "c1", at: "2026-12-04T10:00:00.000Z", how: "meeting", title: "Refund questions", notes: null, recorded: "typed", by: { id: "jo", name: "Jo Bell" }, teams: [{ id: "t1", name: "Payments platform" }], gave: [{ kind: "raise", requestId: "r2", requestTitle: "Which refund API version stays after March?", productId: "p1", words: null, saidBy: null }] }],
      },
    });
    show(ADMIN);
    const head = screen.getByRole("heading", { name: "Conversations" });
    expect(cls(head.closest("section")!.parentElement!.parentElement!)).toContain("grid-cols-[minmax(0,1fr)]");
    // The box is a Settings card (AFK-14974): its head wraps above its press, which keeps to the right.
    expect(cls(head.parentElement!)).toContain("flex-wrap");
    expect(cls(screen.getByRole("button", { name: "File a conversation…" }).parentElement!)).toContain("ml-auto");
    expect(cls(head)).toContain("min-w-0");
    const row = cls(screen.getByRole("button", { name: /Refund questions/ }));
    expect(row).toEqual(expect.arrayContaining(["flex-wrap", "justify-start", "h-auto", "lg:h-auto", "whitespace-normal"]));
    expect(row).not.toContain("lg:h-8");
    const title = cls(screen.getByText("Typed in afk by Jo Bell").parentElement!);
    expect(title).toEqual(expect.arrayContaining(["min-w-0", "flex-[1_1_10rem]"]));
    const gave = cls(screen.getByText("1 raised"));
    expect(gave).toEqual(expect.arrayContaining(["ml-auto", "min-w-0"]));
    const product = screen.getByRole("link", { name: "payments-api" });
    expect(cls(product)).toEqual(expect.arrayContaining(["inline-flex", "min-h-11", "min-w-11", "lg:min-h-6", "lg:min-w-6"]));
    expect(cls(product.parentElement!)).toContain("items-start");
    await expectAccessible(document.body, "TeamRecord: an Admin's, in a narrow column");
  });
});
