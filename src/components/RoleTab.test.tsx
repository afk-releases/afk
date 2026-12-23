// @vitest-environment jsdom
//
// AFK-2052, Q8. A manager's place reads as accessible to axe with its lists
// filled: the product manager's (a ready Kick-off card, Waiting for you,
// Sessions, goals, Roadmap, since you last answered, past decks), the ops
// manager's (its policy, recommendations, release train with tool calls,
// expiries, where it woke you) and the tech lead's (its
// standard); and with a session open in place, a role's and the stage.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StagePayload } from "@/lib/domain/demo-deck";
import type { RoleJob } from "@/lib/domain/jobs";
import type { Product } from "@/lib/domain/products";
import type { ManagersPayload, OpsSectionPayload } from "@/lib/domain/role-pages";
import type { Exploration } from "@/lib/domain/sessions";
import { expectAccessible } from "./test-a11y";

const NOW = Date.parse("2026-10-22T10:00:00.000Z");
const at = "2026-10-22T08:00:00.000Z";

const session = (over: Partial<Exploration>): Exploration =>
  ({
    id: "s1",
    title: "Fixture wake",
    ref: null,
    status: "ended",
    rest: null,
    asks: 0,
    lastActivityAt: at,
    spendUsd: 1.25,
    ...over,
  }) as unknown as Exploration;

const doc = (id: string, title: string, acceptedAt: string | null = null) => ({
  id,
  title,
  content: `# ${title}\n\nWhat the role answers from, for Fixture.`,
  updatedAt: at,
  acceptedAt,
});

const managers: ManagersPayload = {
  roadmap: doc("r1", "Roadmap"),
  milestones: [
    { ref: "FIX-10", title: "Fixture timetable", stands: { kind: "reached", at: "2026-10-21T09:00:00.000Z" }, status: { done: 6, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 0 }, journeys: ["accepted"] },
    { ref: "FIX-11", title: "Fixture classes online", stands: { kind: "under_way" }, status: { done: 5, proof: 0, proofRunning: 0, running: 2, ready: 1, waiting: 1 }, journeys: ["being_built", "waiting"] },
    { ref: "FIX-12", title: "Fixture payments", stands: { kind: "waiting" }, status: null, journeys: ["being_built"] },
  ],
  otherRoles: [
    { role: "tech_lead", docs: [doc("d1", "Verification standard")] },
    { role: "ops_manager", docs: [doc("d2", "Ops policy", at), doc("d3", "Runbook")] },
  ],
  since: {
    at,
    placed: [{ ref: "FIX-1", title: "Fixture checkout", at, where: "front" }],
    movedBack: [
      { ref: "FIX-2", title: "Fixture export", at, why: "Waits on the checkout.", out: false },
      { ref: "", title: "2 epics on products you can't see", at, why: "", out: false, hidden: 2 },
    ],
    filed: [{ ref: "FIX-3", title: "Acme sign-in", at }],
    looseEnds: [{ ref: "FIX-4", title: "Fixture receipts", at, question: "Keep paper receipts?", answer: "Yes", why: null, taken: false }],
    journeysAdded: [{ ref: "FIX-5", title: "A guest books a table", at, productId: "p1" }],
  },
};

const ops: OpsSectionPayload = {
  policy: { status: "accepted", acceptedAt: at, scheduleErrors: ["line 3: no cadence"] },
  waiting: { item: null, sessionId: "s2", href: null, action: "edit", title: null },
  accepted: [{ at, kind: "edit", sessionTitle: "Fixture policy change", href: "/sessions/s3" }],
  train: {
    candidate: { build: "b58d676aaaabbbb", source: "stg", since: at },
    soakMs: 86_400_000,
    soakedAt: null,
    soaked: false,
    windows: ["Mon–Fri 09:00–17:00"],
    windowOpen: true,
    nextWindowAt: null,
    prodCommit: "e8d2c44aaaabbbb",
    prodCarries: false,
    woken: false,
    why: "Soaking on stg until 2026-10-23T08:00:00.000Z.",
  },
  toolCalls: [
    { id: "c1", tool: "fixture-promote", step: "prd", state: "ok", detail: "--build b58d676", exitCode: 0, startedAt: at, answered: false, who: "ops manager", href: "/sessions/s3" },
  ],
  expiries: [
    { id: 1, service: "Acme TLS", whatLapses: "certificate", expiresAt: "2026-11-30T00:00:00.000Z", leadDaysInForce: 14, wakeFrom: "2026-11-16T00:00:00.000Z", lapsed: false, due: false },
    { id: 2, service: "Fixture registry", whatLapses: "token", expiresAt: null, leadDaysInForce: null, wakeFrom: null, lapsed: false, due: false },
  ],
  wokeYou: [{ sessionId: "s3", title: "Fixture policy change", line: "Asked to accept a change.", at, href: "/sessions/s3" }],
  rehearsal: { cadenceMs: 7 * 86_400_000, last: { outcome: "passed", recordedAt: at, note: "" }, owedAt: "2026-10-29T08:00:00.000Z" },
};

const slide = (id: string, kind: string) => ({ id, kind, outcome: null, carriedFromSlideId: null });
const decks: StagePayload = {
  current: {
    id: "k1",
    productId: "p1",
    assembledAt: "2026-10-22T07:30:00.000Z",
    presentingSessionId: null,
    currentSlideId: null,
    endReachedAt: null,
    heldAt: null,
    createdAt: "2026-10-22T06:00:00.000Z",
    dueAt: "2026-10-22T09:00:00.000Z",
    assemblySessionId: "s4",
    assemblyFailedAt: null,
    assemblyFailedReason: null,
    slides: [slide("sl1", "journey"), slide("sl2", "proposal")],
    waiting: 0,
  },
  managerSessionId: null,
  feedback: [],
  past: [
    { id: "k0", heldAt: "2026-10-15T09:30:00.000Z", createdAt: "2026-10-15T07:00:00.000Z", slideCount: 4, counts: { accepted: 3, rejected: 0, redirected: 1, noted: 0, withdrawn: 0, waiting: 0, answered: 0 }, carriedCount: 0 },
  ],
  kickOffHeld: true,
} as unknown as StagePayload;

/** What the decks read answers, set per test; the ready kick-off above by default. */
let stage: StagePayload | null = decks;
/** Why the decks' first read failed, set per test (AFK-9161). */
let decksFailure: string | null = null;

/** The Inbox's lean read: one of this product manager's items, and items from others. */
const inboxItem = (key: string, kind: string, subject: string, lead: string, productId: string, settled: unknown = null) => ({
  key,
  kind,
  subject,
  snippet: null,
  unread: true,
  settled,
  product: { id: productId, name: productId === "p1" ? "Fixture" : "Other", slug: productId },
  from: { lead, trail: null },
});
const inbox = {
  items: [
    inboxItem("proposal:x1", "proposal", "Fixture bookings", "Fixture product manager", "p1"),
    inboxItem("place_next:x2", "place_next", "What to place next", "Fixture product manager", "p1", { how: "Placed", at }),
    inboxItem("question:x3", "question", "Which tier does Fixture's TLS renew on?", "Fixture ops manager", "p1"),
    inboxItem("proposal:x4", "proposal", "Other's loyalty card", "Other product manager", "p2"),
  ],
};

/**
 * A press's write and the read after it (AFK-11246): `refuse` answers every
 * write as unreachable, `held` keeps a write out, and `read` keeps the
 * reads a press starts out: the decks' refresh and the host's re-reads.
 */
const press = vi.hoisted(() => ({ refuse: false, held: null as Promise<void> | null, read: null as Promise<void> | null, opened: [] as string[] }));

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) => ({
    data: endpoint.endsWith("/managers/ops")
      ? ops
      : endpoint.includes("/managers?role=")
        ? managers
        : endpoint.endsWith("/decks")
          ? decksFailure === null ? stage : null
          : endpoint.startsWith("/api/inbox")
            ? inbox
            : null,
    // As the hook answers: afk's words for why where the decks' first read failed, null otherwise (AFK-9161).
    failure: endpoint.endsWith("/decks") ? decksFailure : null,
    missing: false,
    setData: () => {},
    refresh: async () => press.read ?? undefined,
  }),
  useDelayed: () => true,
  mutate: async () => ({ ok: true, status: 200, data: {} }),
}));
vi.mock("./useWrite", () => ({
  useWrite: () => async () => {
    await press.held;
    return press.refuse ? { ok: false, status: 0, data: {}, line: "afk couldn't be reached." } : { ok: true, status: 200, data: { id: "s-new" } };
  },
  useWriter: () => () => null,
}));
vi.mock("@/lib/session-pages-client", () => ({
  useOlderSessions: () => ({ merge: <T,>(s: T[]) => s, more: null }),
}));
vi.mock("@/lib/session-client", () => ({ useLiveSession: () => ({ status: "idle", loading: false, heard: true, failure: null }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => "/p/fixture/ops-manager",
  useSearchParams: () => new URLSearchParams(),
}));
// The transcript and the stage are their own components, with their own
// tests; their stand-ins draw the header RoleTab hands them.
vi.mock("./Explorations", () => ({
  SessionWithDetails: ({ header }: { header: (toggle: React.ReactNode) => React.ReactNode }) => <div>{header(null)}</div>,
  StageSession: ({ header }: { header: (toggle: React.ReactNode) => React.ReactNode }) => <div>{header(null)}</div>,
  explorationWord: () => "working",
}));
vi.mock("./SessionChrome", () => ({
  SessionHeader: ({ lead, actions }: { lead?: React.ReactNode; actions?: React.ReactNode }) => (
    <div>
      {lead}
      {actions}
    </div>
  ),
  SessionStatusDot: () => <span aria-hidden className="size-2 rounded-full" />,
  EndSessionDialog: () => null,
  endAsksFirst: () => false,
}));
vi.mock("./Screens", () => ({
  useSessionScreens: () => ({ screens: [], folded: true, toggle: () => {} }),
  ScreensButton: () => null,
  ScreenStrip: () => null,
}));

const { default: RoleTab } = await import("./RoleTab");
const { RefPrefixProvider } = await import("./RefPrefixProvider");

const product = {
  id: "p1",
  name: "Fixture",
  slug: "fixture",
  ask: "Fixture takes Acme's orders.\n\nIt runs on one tier.",
  rolesOn: ["product_manager", "ops_manager", "tech_lead"],
} as unknown as Product;

const sessions = (role: RoleJob) => ({
  role,
  sessions: [
    session({ id: "s5", title: "Fixture wake, live", status: "running", ref: "FIX-1" }),
    session({ id: "s6", title: "Fixture asks you", status: "idle", asks: 1 }),
    ...Array.from({ length: 7 }, (_, i) => session({ id: `s${10 + i}`, title: `Fixture wake ${i + 1}` })),
  ],
  more: null,
  total: 9,
  todayUsd: 3.5,
});

function view(role: RoleJob, sessionId: string | null = null, afterSessions?: React.ReactNode, lead?: React.ReactNode) {
  render(
    <RoleTab
      product={product}
      role={role}
      afterSessions={afterSessions}
      lead={lead}
      sessions={sessions(role)}
      sessionId={sessionId}
      onOpenSession={(id) => press.opened.push(id)}
      onSwitchSession={() => {}}
      onChanged={async () => press.read ?? undefined}
      onSessionsChanged={async () => press.read ?? undefined}
      doc={null}
      onSelectDoc={() => {}}
    />,
  );
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  stage = decks;
  decksFailure = null;
  press.refuse = false;
  press.held = null;
  press.read = null;
  press.opened.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a manager's place", () => {
  it("reads as accessible to axe: the product manager's, a kick-off ready (Q8)", async () => {
    view("product_manager");
    screen.getByText("Fixture checkout");
    screen.getByText("Fixture wake, live");
    screen.getByRole("button", { name: "Start the kick-off" });
    screen.getByText("Waiting for you");
    // Open the Inbox takes a 44pt box below lg from the card's padding (AFK-7794).
    const inbox = screen.getByRole("link", { name: "Open the Inbox" });
    expect(inbox.getAttribute("href")).toBe("/p/fixture/inbox");
    for (const c of ["-my-3", "min-h-11", "items-center", "lg:my-0", "lg:min-h-0"]) expect(inbox.classList).toContain(c);
    await expectAccessible(document.body, "RoleTab product manager");
  });

  it("draws a lead above the page's column at its whole width, in place of the role's line (AFK-14987)", () => {
    view("architect");
    expect(screen.getByText(/It keeps the product's shape in three views/)).toBeTruthy();
    cleanup();
    view("architect", null, undefined, <section aria-label="The drawing">drawn</section>);
    const lead = screen.getByRole("region", { name: "The drawing" });
    expect(screen.queryByText(/It keeps the product's shape in three views/)).toBeNull();
    // First, outside the centred column the cards sit in.
    const column = screen.getByText("Sessions").closest(".max-w-3xl")!;
    expect(column.contains(lead)).toBe(false);
    expect(lead.compareDocumentPosition(column) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says the product manager places epics in the Plan, keeping the roadmap for its document (AFK-5740)", () => {
    view("product_manager");
    screen.getByText("It proposes everything from the goals, places its epics in the Plan, and reaches you in the Inbox after a kick-off.");
    screen.getByRole("heading", { name: "Placed in your Plan" });
    expect(document.body.textContent).not.toContain("on the Roadmap");
  });

  it("lists the journeys a person's yes added, by ref and title, each opening its page (AFK-12525)", () => {
    view("product_manager");
    const section = screen.getByRole("heading", { name: "Journeys added" }).parentElement!;
    const link = within(section).getByRole("link", { name: /A guest books a table/ });
    expect(link.getAttribute("href")).toBe("/todos/FIX-5");
    expect(link.textContent).toContain("FIX-5");
  });

  it("gives every line of Since you last answered a box 44pt tall and wide below lg, by a minimum size, desk-sized from lg (AFK-13313)", () => {
    view("product_manager");
    for (const name of [/Fixture checkout/, /Fixture export/, /Acme sign-in/, /Fixture receipts/, /A guest books a table/]) {
      const link = screen.getByRole("link", { name });
      const classes = link.className.split(/\s+/);
      expect(classes).toEqual(expect.arrayContaining(["min-h-11", "min-w-11", "items-center", "lg:min-h-0", "lg:items-baseline"]));
      expect(classes.some((c) => /^(max-lg:)?p[ytb]?-/.test(c))).toBe(false);
    }
  });

  it("says work on products the reader can't see as a count, with nothing to open and no tag (AFK-3786)", () => {
    view("product_manager");
    const count = screen.getByText("2 epics on products you can't see");
    expect(count.closest("a")).toBeNull();
    expect(count.closest("li")!.textContent).toBe("2 epics on products you can't see");
    expect(screen.getAllByText("later in the order")).toHaveLength(1);
  });

  it("reads as accessible to axe: the ops manager's (Q8)", async () => {
    view("ops_manager");
    screen.getByText("fixture-promote");
    screen.getByText(/Acme TLS/);
    fireEvent.click(screen.getByRole("button", { name: "Show all 7" }));
    expect(screen.getByText("Fixture wake 7")).toBeTruthy();
    await expectAccessible(document.body, "RoleTab ops manager");
  });

  it("gives the ops manager's session links a box 44pt tall below lg, in flow (AFK-3681)", () => {
    view("ops_manager");
    const links = screen.getAllByRole("link", { name: "Fixture policy change" });
    expect(links.length).toBeGreaterThanOrEqual(2);
    for (const a of links) {
      expect(a.getAttribute("href")).toBe("/sessions/s3");
      expect(a.className.split(/\s+/)).toEqual(expect.arrayContaining(["truncate", "max-lg:min-h-11", "max-lg:py-3"]));
    }
  });

  it("names the team a product another team runs is for on its Working agreement, and on its empty state (AFK-14305)", () => {
    const own = managers.otherRoles[1].docs;
    ops.team = "Payments platform";
    try {
      managers.otherRoles[1].docs = [doc("d2", "Working agreement", at)];
      view("ops_manager");
      expect(screen.getByText("Working agreement for Payments platform")).toBeTruthy();
      cleanup();
      managers.otherRoles[1].docs = [];
      view("ops_manager");
      expect(screen.getByText("Working agreement for Payments platform")).toBeTruthy();
      expect(screen.queryByText("Ops policy")).toBeNull();
    } finally {
      managers.otherRoles[1].docs = own;
      delete ops.team;
    }
  });

  it("shows the ops manager's own cards under its sessions (AFK-2877)", () => {
    view("ops_manager", null, <p>Fixture watches card</p>);
    screen.getByText("Fixture watches card");
  });

  it("reads as accessible to axe: the tech lead's (Q8)", async () => {
    view("tech_lead");
    fireEvent.click(screen.getByRole("button", { name: "Read it" }));
    await expectAccessible(document.body, "RoleTab tech lead");
  });

  it("reads as accessible to axe with a session open in place (Q8)", async () => {
    view("ops_manager", "s5");
    await expectAccessible(document.body, "RoleTab session");
    cleanup();
    // s4 prepared the ready kick-off, so it alone opens beside the stage (AFK-12512).
    view("product_manager", "s4");
    screen.getByRole("button", { name: "End" });
    await expectAccessible(document.body, "RoleTab stage");
  });
});

/* AFK-1955: the product manager's page with the recurring deck retired —
   the Kick-off card until the first kick-off is held and while one is open,
   Hold a kick-off on the Roadmap after, and Waiting for you in place of the
   Demo card. */
/* AFK-9115: below lg a session's title takes its line whole, and what the row says about it goes beneath. */
describe("a manager's session rows", () => {
  const titled = "Questions from FIX-103 · 9 Nov 2026";
  function rows() {
    render(
      <RefPrefixProvider seed={["FIX"]}>
        <RoleTab
          product={product}
          role="tech_lead"
          sessions={{ ...sessions("tech_lead"), sessions: [session({ id: "s7", title: titled, status: "running", ref: "FIX-104" }), session({ id: "s8", title: titled })] }}
          sessionId={null}
          onOpenSession={() => {}}
          onSwitchSession={() => {}}
          onChanged={() => {}}
          onSessionsChanged={() => {}}
          doc={null}
          onSelectDoc={() => {}}
        />
      </RefPrefixProvider>,
    );
    return screen.getAllByTestId("session-row-title");
  }

  it("draws the whole title, wrapping below lg and giving way only from lg", () => {
    const titles = rows();
    expect(titles).toHaveLength(2);
    for (const t of titles) {
      expect(t.textContent).toBe(titled);
      const classes = t.className.split(/\s+/);
      expect(classes).toEqual(expect.arrayContaining(["wrap-anywhere", "lg:truncate"]));
      expect(classes).not.toContain("truncate");
    }
  });

  it("puts the time and spend on a line beneath below lg, and keeps one line from lg", () => {
    rows();
    const button = screen.getAllByTestId("session-row-title")[0].parentElement!;
    expect(button.className.split(/\s+/)).toEqual(expect.arrayContaining(["flex-wrap", "lg:flex-nowrap"]));
    for (const meta of screen.getAllByTestId("session-row-meta")) {
      expect(meta.className.split(/\s+/)).toContain("max-lg:basis-full");
      expect(meta.textContent).toContain("$1.25");
    }
  });

  it("leads the live row's title with its dot, never on a line alone", () => {
    const [live] = rows();
    expect(live.firstElementChild?.querySelector(".rounded-full")).not.toBeNull();
  });

  it("draws a ref in the title as a pill, whole or hidden whole", () => {
    const [title] = rows();
    const pill = title.querySelector(".ref-pill");
    expect(pill?.textContent).toBe("FIX-103");
  });
});

describe("the product manager's kick-off", () => {
  const never = (current: unknown) => ({ ...decks, current, past: [], kickOffHeld: false }) as unknown as StagePayload;

  it("shows the Kick-off card on a product never sat, with Start the kick-off once it is ready, and no Hold", () => {
    stage = never(decks.current);
    view("product_manager");
    screen.getByRole("button", { name: "Start the kick-off" });
    screen.getByText("Ready");
    expect(screen.queryByRole("button", { name: "Hold a kick-off" })).toBeNull();
    expect(screen.queryByText("Waiting for you")).toBeNull();
  });

  // AFK-12524: finishing puts the roadmap's milestones on Plan, and a rethink's changes them to match.
  it("says on a ready first kick-off that its milestones join Plan when you finish", () => {
    stage = never(decks.current);
    view("product_manager");
    screen.getByText("When you finish, its milestones join Plan and it places the first one's work. From then on, what it needs from you comes to your Inbox.");
  });

  it("says on a ready rethink that Plan's milestones change to match when you finish", () => {
    stage = { ...decks, kickOffHeld: true } as unknown as StagePayload;
    view("product_manager");
    screen.getByText("When you finish, Plan's milestones change to match, and new ones join it.");
  });

  it("offers to prepare it where nothing is prepared yet", () => {
    stage = never(null);
    view("product_manager");
    screen.getByRole("button", { name: "Prepare the kick-off" });
    expect(screen.queryByRole("button", { name: "Start the kick-off" })).toBeNull();
  });

  it("shows Hold a kick-off on the Roadmap card once one was held and none is open, with no Kick-off card", () => {
    stage = { ...decks, current: { ...decks.current!, heldAt: at } } as unknown as StagePayload;
    view("product_manager");
    screen.getByRole("button", { name: "Hold a kick-off" });
    expect(screen.queryByRole("button", { name: "Start the kick-off" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Prepare the kick-off/ })).toBeNull();
  });

  it("hides Hold a kick-off while one is open", () => {
    view("product_manager");
    expect(screen.queryByRole("button", { name: "Hold a kick-off" })).toBeNull();
  });

  it("lists in Waiting for you only what this product manager has open in the Inbox, each opening its item", () => {
    stage = { ...decks, current: { ...decks.current!, heldAt: at } } as unknown as StagePayload;
    view("product_manager");
    const link = screen.getByRole("link", { name: /Fixture bookings/ });
    expect(link.getAttribute("href")).toBe("/p/fixture/inbox?item=proposal%3Ax1");
    for (const other of ["What to place next", "Which tier does Fixture's TLS renew on?", "Other's loyalty card"]) {
      expect(screen.queryByText(other)).toBeNull();
    }
  });
});

/* AFK-12512: a product manager session opens beside the stage only while it
   prepares or presents the open kick-off, and for ?session=sitting; every
   other opens as any role's session does. */
describe("which product manager session opens beside the stage", () => {
  const stageShown = () => screen.queryByText("The kick-off") !== null;

  it("opens a session that holds no kick-off as any role's, with no stage", () => {
    view("product_manager", "s5");
    expect(stageShown()).toBe(false);
    screen.getByRole("link", { name: /Product manager/ });
  });

  it("opens the session preparing the open kick-off beside the stage", () => {
    view("product_manager", "s4");
    expect(stageShown()).toBe(true);
  });

  it("opens the session presenting it beside the stage", () => {
    stage = { ...decks, current: { ...decks.current!, currentSlideId: "sl1", presentingSessionId: "s5" } } as unknown as StagePayload;
    view("product_manager", "s5");
    expect(stageShown()).toBe(true);
  });

  it("opens a held kick-off's sessions as any role's", () => {
    stage = { ...decks, current: { ...decks.current!, currentSlideId: "sl1", presentingSessionId: "s5", heldAt: at } } as unknown as StagePayload;
    view("product_manager", "s5");
    expect(stageShown()).toBe(false);
    cleanup();
    view("product_manager", "s4");
    expect(stageShown()).toBe(false);
  });

  it("keeps the stage for Start the kick-off and Rejoin", () => {
    stage = { ...decks, managerSessionId: "s5" } as unknown as StagePayload;
    view("product_manager", "sitting");
    expect(stageShown()).toBe(true);
  });

  it("shows neither until the decks' read answers", () => {
    stage = null;
    view("product_manager", "s4");
    expect(stageShown()).toBe(false);
    expect(screen.queryByRole("link", { name: /Product manager/ })).toBeNull();
  });

  it("opens as any role's where the decks' read failed", () => {
    decksFailure = "afk couldn't be reached.";
    view("product_manager", "s4");
    expect(stageShown()).toBe(false);
    screen.getByRole("link", { name: /Product manager/ });
  });
});

/* AFK-12522: the Roadmap card lists the roadmap's milestones above its
   prose, or says none are filed yet, with Hold a kick-off under it as before. */
describe("the Roadmap card's milestones", () => {
  it("lists them in the order read, above the roadmap's prose", () => {
    view("product_manager");
    const list = screen.getByRole("list", { name: "Milestones, in the roadmap's order" });
    expect(within(list).getAllByRole("listitem").map((li) => li.getAttribute("data-milestone"))).toEqual(["FIX-10", "FIX-11", "FIX-12"]);
    expect(list.compareDocumentPosition(screen.getByTestId("roadmap-body")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(list).getByRole("link", { name: "Fixture payments" }).getAttribute("href")).toBe("/todos/FIX-12");
  });

  it("says no milestones are filed yet, with Hold a kick-off under it", () => {
    const listed = managers.milestones;
    managers.milestones = [];
    try {
      stage = { ...decks, current: { ...decks.current!, heldAt: at } } as unknown as StagePayload;
      view("product_manager");
      screen.getByText("No milestones yet. The product manager files the roadmap's milestones when you finish a kick-off.");
      expect(screen.queryByRole("list", { name: "Milestones, in the roadmap's order" })).toBeNull();
      screen.getByRole("button", { name: "Hold a kick-off" });
    } finally {
      managers.milestones = listed;
    }
  });
});

/* AFK-13313: the Roadmap card's words are true of each of its four states,
   with one line where it holds nothing. */
describe("the Roadmap card's four states", () => {
  const NO_MILESTONES = "No milestones yet. The product manager files the roadmap's milestones when you finish a kick-off.";
  const NO_ROADMAP = "No roadmap yet. The product manager proposes one from the goals at the kick-off.";
  const LIST = "Milestones, in the roadmap's order";
  const withCard = (over: Partial<ManagersPayload>, check: () => void) => {
    const kept = { roadmap: managers.roadmap, milestones: managers.milestones };
    Object.assign(managers, over);
    try {
      view("product_manager");
      check();
    } finally {
      Object.assign(managers, kept);
    }
  };

  it("milestones and a document: the list, then the document, and neither line", () =>
    withCard({}, () => {
      screen.getByRole("list", { name: LIST });
      screen.getByTestId("roadmap-body");
      expect(screen.queryByText(NO_MILESTONES)).toBeNull();
      expect(screen.queryByText(NO_ROADMAP)).toBeNull();
    }));

  it("milestones alone: the list, with no line saying there is no roadmap", () =>
    withCard({ roadmap: null }, () => {
      screen.getByRole("list", { name: LIST });
      expect(screen.queryByTestId("roadmap-body")).toBeNull();
      expect(screen.queryByText(NO_ROADMAP)).toBeNull();
      expect(screen.queryByText(NO_MILESTONES)).toBeNull();
    }));

  it("a document alone: no milestones yet, then the document", () =>
    withCard({ milestones: [] }, () => {
      screen.getByText(NO_MILESTONES);
      screen.getByTestId("roadmap-body");
      expect(screen.queryByText(NO_ROADMAP)).toBeNull();
    }));

  it("neither: one line, no roadmap yet, said once", () =>
    withCard({ roadmap: null, milestones: [] }, () => {
      expect(screen.getAllByText(NO_ROADMAP)).toHaveLength(1);
      expect(screen.queryByText(NO_MILESTONES)).toBeNull();
      expect(screen.queryByRole("list", { name: LIST })).toBeNull();
    }));
});

/* AFK-7857: the Roadmap folds to max-h-96, and a link under the fold opens
   it while it has keyboard focus, gradient hidden, so Tab never walks a link
   out of sight; Read it stays offered while the fold is open for focus. */
describe("the Roadmap's fold", () => {
  it("opens on keyboard focus within, hides its gradient then, and keeps Read it", () => {
    const tall = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(2000);
    const roadmap = managers.roadmap!;
    const content = roadmap.content;
    roadmap.content = "# Roadmap\n\nFirst, [the plan](doc:d9).\n\nLast, [the figures](doc:d8).";
    try {
      view("product_manager");
      const body = screen.getByTestId("roadmap-body");
      expect(body.className).toContain("max-h-96");
      expect(body.className).toContain("overflow-hidden");
      expect(body.className).toContain("has-[:focus-visible]:max-h-none");
      expect(body.className).toContain("has-[:focus-visible]:overflow-visible");
      const fade = body.nextElementSibling!;
      expect(fade.className).toContain("group-has-[:focus-visible]/roadmap:hidden");
      expect(body.parentElement!.className).toContain("group/roadmap");
      screen.getByRole("button", { name: "Read it" });
      fireEvent.click(screen.getByRole("button", { name: "Read it" }));
      expect(screen.getByTestId("roadmap-body").className).not.toContain("has-[:focus-visible]");
      screen.getByRole("button", { name: "Fold" });
    } finally {
      roadmap.content = content;
      tall.mockRestore();
    }
  });
});

/* AFK-1996: a role's document folds to its first block of prose, rendered —
   no heading, fence or mark shows, and its link is a link. */
describe("a role's folded document", () => {
  it("shows its first prose rendered, with its link a link, and Read it opens the whole", async () => {
    const standard = managers.otherRoles[0].docs[0];
    const content = standard.content;
    standard.content = [
      "# Verification standard",
      "",
      "```mermaid",
      "C4Context",
      "",
      "title Fixture",
      "```",
      "",
      "**Drafted** for Fixture, after [the plan](doc:d9) was decided.",
      "",
      "## Proof",
      "",
      "Every change carries one.",
    ].join("\n");
    try {
      view("tech_lead");
      const link = screen.getByRole("link", { name: "the plan" });
      expect(link.getAttribute("href")).toBe("/docs/d9");
      const fold = link.closest("div.line-clamp-2")!;
      expect(fold.textContent).toBe("Drafted for Fixture, after the plan was decided.");
      expect(fold.querySelector("strong")?.textContent).toBe("Drafted");
      expect(screen.queryByText("Every change carries one.")).toBeNull();
      expect(fold.className).toContain("has-[:focus-visible]:line-clamp-none");
      await expectAccessible(document.body, "RoleTab folded document");
      fireEvent.click(screen.getByRole("button", { name: "Read it" }));
      screen.getByRole("heading", { name: "Proof" });
      screen.getByText("Every change carries one.");
      fireEvent.click(screen.getByRole("button", { name: "Fold" }));
      expect(screen.queryByText("Every change carries one.")).toBeNull();
    } finally {
      standard.content = content;
    }
  });
});

// AFK-9161. Every kick-off card hangs on the decks' read; a first read that
// failed says so once, in the shared line, where the Kick-off card goes.
describe("the product manager's kick-off when the decks' read fails (AFK-9161)", () => {
  const kickOffLines = () => screen.queryAllByRole("status").filter((s) => s.textContent?.startsWith("The kick-off couldn't be read."));

  it("says once that the kick-off couldn't be read, and offers no kick-off press", async () => {
    decksFailure = "afk didn't answer in time (HTTP 504).";
    view("product_manager");
    const lines = kickOffLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].classList).toContain("text-muted-foreground");
    expect(lines[0].textContent).toBe("The kick-off couldn't be read. afk didn't answer in time (HTTP 504).");
    for (const name of [/Start the kick-off/, /Prepare the kick-off/, /Hold a kick-off/]) expect(screen.queryByRole("button", { name })).toBeNull();
    await expectAccessible(document.body, "RoleTab product manager decks failed");
  });

  it("says nothing of the kick-off while the decks' read is held", () => {
    stage = null;
    view("product_manager");
    expect(kickOffLines()).toHaveLength(0);
    expect(screen.queryByText(/The kick-off couldn't be read/)).toBeNull();
  });
});

// AFK-11246. A press's refusal reads in its card, beside the control, as
// `role="alert"`, never the browser's alert(); a press whose result is a read
// it starts holds its word until that read lands, and Start the kick-off,
// whose result is the stage it opens in the card's place, keeps its word
// there (AFK-11892).
describe("a press's refusal and the read after it (AFK-11246)", () => {
  const never = (current: unknown) => ({ ...decks, current, past: [], kickOffHeld: false }) as unknown as StagePayload;
  const held = () => ({ ...decks, current: { ...decks.current!, heldAt: at } }) as unknown as StagePayload;
  const holdRead = () => {
    let land = () => {};
    press.read = new Promise((resolve) => (land = resolve));
    return () => land();
  };

  for (const [name, setUp, words] of [
    ["Start the kick-off", () => (stage = never(decks.current)), "Could not start the kick-off"],
    ["Prepare the kick-off", () => (stage = never(null)), "Could not prepare the kick-off"],
    ["Hold a kick-off", () => (stage = held()), "Could not hold a kick-off"],
  ] as const) {
    it(`says ${name}'s refusal in its card, under the press`, async () => {
      const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
      setUp();
      press.refuse = true;
      view("product_manager");
      fireEvent.click(screen.getByRole("button", { name }));
      const line = await screen.findByRole("alert");
      expect(line.textContent).toBe(`${words}: afk couldn't be reached.`);
      // The press itself, or the row of the card's actions that holds it.
      expect(line.previousElementSibling?.textContent).toContain(name);
      expect(browserAlert).not.toHaveBeenCalled();
    });
  }

  it("says Start's refusal at the head of a role's Sessions card", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    press.refuse = true;
    view("tech_lead");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not start the role: afk couldn't be reached.");
    expect(within(line.closest("section")!).getByRole("heading", { name: "Sessions" })).toBeTruthy();
    expect(line.parentElement!.firstElementChild).toBe(line);
    expect(press.opened).toEqual([]);
    expect(browserAlert).not.toHaveBeenCalled();
  });

  it("holds Preparing… on the Kick-off card until the reads after Prepare land", async () => {
    stage = never(null);
    const land = holdRead();
    view("product_manager");
    fireEvent.click(screen.getByRole("button", { name: "Prepare the kick-off" }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Preparing…" })).toBeTruthy();
    await act(async () => land());
    expect(await screen.findByRole("button", { name: "Prepare the kick-off" })).toBeTruthy();
  });

  it("holds Hold a kick-off's Preparing… until the reads after it land", async () => {
    stage = held();
    const land = holdRead();
    view("product_manager");
    fireEvent.click(screen.getByRole("button", { name: "Hold a kick-off" }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Preparing…" })).toBeTruthy();
    await act(async () => land());
    expect(await screen.findByRole("button", { name: "Hold a kick-off" })).toBeTruthy();
  });

  it("holds Sessions' Starting… until the sessions read after the start lands", async () => {
    const land = holdRead();
    view("tech_lead");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Starting…" })).toBeTruthy();
    expect(press.opened).toEqual(["s-new"]);
    await act(async () => land());
    expect(await screen.findByRole("button", { name: "Start" })).toBeTruthy();
  });

  // AFK-11892: the stage takes the card's place, so Starting… stands at afk's answer rather than unlocking the card first.
  it("keeps Start the kick-off's Starting… at afk's answer, opening the stage in the card's place", async () => {
    stage = never(decks.current);
    let answer = () => {};
    press.held = new Promise((resolve) => (answer = resolve));
    press.read = new Promise(() => {});
    view("product_manager");
    fireEvent.click(screen.getByRole("button", { name: "Start the kick-off" }));
    expect(await screen.findByRole("button", { name: "Starting…" })).toBeTruthy();
    expect(press.opened).toEqual([]);
    await act(async () => answer());
    expect(press.opened).toEqual(["sitting"]);
    expect(screen.getByRole("button", { name: "Starting…" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start the kick-off" })).toBeNull();
  });
});
