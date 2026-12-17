import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { A11Y_PLACES, A11Y_TRIES, CARD_LEADS, MIN_TARGET, Settling, WIDTHS, checkAccessibility, checkAccessibilityOnHub, judged, placesAt, placesLeft, drewInstead, findingsOf, laterPage, mayRequest, inboxOwner, inboxThings, newSince, pageName, pageScript, pagesOf, undrawnOf, undrawnWords, unreadOf, unsettledWords, type A11yCheckWorld, type A11yHubWorld, type InboxOwnerFacts } from "./a11y-check";
import { type InboxItem } from "./domain/activity";
import { INBOX_KINDS, INBOX_LEADS, type A11yCheck, type A11yFinding, type A11yPlace, type A11yThings, type InboxKind } from "./domain/delivery-chains";
import { type RoleJob } from "./domain/jobs";
import { type Product } from "./domain/products";
import { type RoleWakeResult } from "./domain/sessions";
import { platformText } from "./platform-text";
import { STORABLE_CARDS } from "./session-cards";
import { DECLARED_TOOL_CARD, DELIVERY_TOOL, DRAFTED_TODO_CARD, REPO_GUARDS_CARD, UPSTREAM_ISSUE_CARD } from "./transcript";

/** One of each thing a page of one thing or a pane is read at, as a board holding them all gives. */
const ALL: A11yThings = {
  client: "dev-squad",
  todo: "AFK-1",
  session: "s-1",
  design: "d-1",
  designBoard: "screens/desk.html",
  landing: "l-1",
  doc: "doc-1",
  epic: "AFK-2",
  card: "AFK-3",
  attached: "doc-2",
  attachedTo: "AFK-4",
  journey: "AFK-9",
  exploration: "s-2",
  kept: "doc-3",
  keptBy: "s-2",
  unmanaged: "fixture-api",
  team: "t-1",
  inbox: { ...Object.fromEntries(INBOX_KINDS.map((k) => [k, `${k === "question" ? "questions" : k}:i-1`])), ...Object.fromEntries(INBOX_LEADS.map((l) => [l, `questions:${l}-1`])) },
};

/**
 * The accessibility check's clock (AFK-2045): it reads the running install's
 * pages once, past the warm-up, records why where it can't, and wakes Q8's
 * owner once for what this install broke that the last didn't.
 */

const NOW = new Date("2026-10-23T10:00:00.000Z");
const finding = (rule: string, page = "/", width = 1280): A11yFinding => ({ rule, impact: "serious", help: rule, page, width, nodes: 1, sample: ["button"] });

function world(given: Partial<A11yCheckWorld> & { rolesOn?: RoleJob[]; checks?: A11yCheck[]; found?: A11yFinding[]; unsettled?: A11yPlace[] } = {}) {
  const { rolesOn, checks: had, found, unsettled, ...over } = given;
  const checks = new Map((had ?? []).map((c) => [c.version, c]));
  const product = { id: "afk-id", slug: "afk", rolesOn: rolesOn ?? ["ux_manager", "tech_lead"] } as unknown as Product;
  const readPages = vi.fn<A11yCheckWorld["readPages"]>(async () => ({ findings: found ?? [], unsettled: unsettled ?? [], undrawn: [], left: [], failed: [] }));
  // Its words reach the owner by a wake here, refused where the role is live or paused.
  const wakeRole = vi.fn<(productId: string, job: RoleJob, unsettled: number, cut: number, failed: number) => Promise<RoleWakeResult>>(async () => ({ ok: true, sessionId: "s" }));
  const base: A11yCheckWorld = {
    version: () => "tier-b",
    warm: () => true,
    browser: () => "/bin/chrome",
    origin: () => "http://127.0.0.1:2351",
    readPages,
    a11yCheckOf: async (v) => checks.get(v) ?? null,
    latestA11yChecks: async (n) => [...checks.values()].sort((a, b) => b.checkedAt.localeCompare(a.checkedAt)).slice(0, n),
    recordA11yCheck: async (c) => void checks.set(c.version, { ...c, wokenRole: null, wokenAt: null }),
    claimA11yCheck: async (v, role, at) => {
      const c = checks.get(v);
      if (!c || c.wokenAt) return false;
      checks.set(v, { ...c, wokenRole: role, wokenAt: at });
      return true;
    },
    unclaimA11yCheck: async (v, role, at) => {
      const c = checks.get(v);
      if (c && c.wokenRole === role && c.wokenAt === at) checks.set(v, { ...c, wokenRole: null, wokenAt: null });
    },
    pruneA11yChecks: async () => {},
    afkProduct: async () => product,
    thingsOf: async () => ({ ...ALL, design: null, doc: null }),
    tell: async (productId, job, say, untell) => {
      const said = await say();
      if (!said) return "dropped";
      const { unsettled, cut, failed } = said.event.payload as { unsettled: number; cut: number; failed: number };
      const r = await wakeRole(productId, job, unsettled, cut, failed);
      if (!r.ok) {
        await untell();
        return "refused";
      }
      return "woke";
    },
    words: (unsettled, cut, failed) => platformText(`unsettled ${unsettled}, cut ${cut}, failed ${failed}`),
  };
  return { ...base, readPages, wakeRole, ...over, checks };
}

const read = (version: string, findings: A11yFinding[], at = "2026-10-22T10:00:00.000Z", unsettled: A11yPlace[] = []): A11yCheck => ({
  version,
  checkedAt: at,
  outcome: "read",
  detail: null,
  findings,
  unsettled,
  undrawn: [],
  left: [],
  wokenRole: null,
  wokenAt: null,
  tries: 1,
});

describe("the accessibility check", () => {
  it("reads afk's pages once per install, past the warm-up, on its own origin", async () => {
    const w = world({ found: [finding("color-contrast")] });
    const cold = world({ warm: () => false });
    await checkAccessibility(cold, NOW);
    expect(cold.readPages).not.toHaveBeenCalled();
    expect(cold.checks.size).toBe(0);

    await checkAccessibility(w, NOW);
    expect(w.readPages).toHaveBeenCalledWith("http://127.0.0.1:2351", placesAt(pagesOf("afk", { ...ALL, design: null, doc: null })), "/bin/chrome");
    expect(vi.mocked(w.readPages).mock.calls[0][1]).toEqual(expect.arrayContaining(WIDTHS.flatMap((x) => ["/c/dev-squad", "/todos/AFK-1", "/sessions/s-1"].map((page) => ({ page, width: x.width })))));
    expect(w.checks.get("tier-b")).toMatchObject({ outcome: "read", findings: [finding("color-contrast")] });

    await checkAccessibility(w, NOW);
    expect(w.readPages).toHaveBeenCalledTimes(1);
  });

  it("names each place it couldn't draw, with why, in its record and its logged line (AFK-2722)", async () => {
    // The board holds no design and no document of afk's own, and a list drew another in its place.
    const drew = { name: "afk's Icebox", page: "/p/afk/todos?todos=iced", why: "drew /p/afk/todos in its place" };
    const w = world({ readPages: async () => ({ findings: [], unsettled: [], undrawn: [drew], left: [], failed: [] }) });
    const logged = vi.spyOn(log, "info").mockImplementation(() => {});
    try {
      await checkAccessibility(w, NOW);
      expect(w.checks.get("tier-b")!.undrawn).toEqual([
        { name: "a design's page", page: null, why: "afk holds no design, on itself or one of its todos" },
        { name: "a design's board full screen", page: null, why: "afk holds no design, on itself or one of its todos" },
        { name: "a document in afk's Docs", page: null, why: "afk holds no document of its own" },
        { name: "a document's History in afk's Docs", page: null, why: "afk holds no document of its own" },
        drew,
      ]);
      expect(logged).toHaveBeenCalledWith("a11y-check", expect.stringContaining("; 5 place(s) not drawn: a design's page (afk holds no design, on itself or one of its todos), a design's board full screen (afk holds no design, on itself or one of its todos), a document in afk's Docs"));
    } finally {
      logged.mockRestore();
    }
  });

  it("names a page of one thing the board holds none of not drawn, and none where it holds one of each (AFK-2722)", () => {
    expect(undrawnOf("afk", { ...ALL, session: null })).toEqual([
      { name: "a session's page", page: null, why: "no Do has run on any of afk's todos" },
    ]);
    expect(undrawnOf("afk", ALL)).toEqual([]);
    expect(undrawnWords([])).toBe("");
  });

  it("tells a page that drew another place from the URL it ended on (AFK-2722)", () => {
    const o = "http://127.0.0.1:2351";
    // A list that fell back to its default has dropped the key it was asked for.
    expect(drewInstead(`${o}/p/afk/todos?todos=iced`, `${o}/p/afk/todos`)).toBe("/p/afk/todos");
    expect(drewInstead(`${o}/p/afk/todos?todos=iced`, `${o}/p/afk/todos?todos=open`)).toBe("/p/afk/todos?todos=open");
    // A document that is gone drops ?doc=, and a redirect moves the path.
    expect(drewInstead(`${o}/p/afk/docs?doc=x`, `${o}/p/afk/docs`)).toBe("/p/afk/docs");
    expect(drewInstead(`${o}/c/dev-squad`, `${o}/`)).toBe("/");
    // What a page adds by itself, such as a selection, draws the place asked for.
    expect(drewInstead(`${o}/p/afk/todos?todos=iced`, `${o}/p/afk/todos?todos=iced&todo=AFK-2`)).toBeNull();
    expect(drewInstead(`${o}/`, `${o}/`)).toBeNull();
  });

  it("records why where it can't read, and wakes nobody", async () => {
    const none = world({ browser: () => null });
    await checkAccessibility(none, NOW);
    expect(none.checks.get("tier-b")).toMatchObject({ outcome: "no browser", findings: [], tries: 1 });
    // A missing browser stands at once: only a restart, a new install, brings one.
    expect(await checkAccessibility(none, NOW)).toEqual({ read: false, woken: false });
    expect(unreadOf(none.checks.get("tier-b")!)).toMatchObject({ outcome: "no browser" });

    const failing = world({ readPages: async () => Promise.reject(new Error("reading /inbox at 390 took longer than 30s")) });
    await checkAccessibility(failing, NOW);
    expect(failing.checks.get("tier-b")).toMatchObject({ outcome: "failed", detail: "reading /inbox at 390 took longer than 30s", tries: 1 });
    expect(failing.wakeRole).not.toHaveBeenCalled();
  });

  it("tries a failed read again on later ticks, up to its tries, before it stands (AFK-2094)", async () => {
    const readPages = vi.fn<A11yCheckWorld["readPages"]>(async () => Promise.reject(new Error("axe is not defined")));
    const w = world({ readPages });
    for (let i = 1; i <= A11Y_TRIES; i++) {
      expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false });
      expect(w.checks.get("tier-b")).toMatchObject({ outcome: "failed", tries: i });
      expect(unreadOf(w.checks.get("tier-b")!)).toEqual(i < A11Y_TRIES ? null : { outcome: "failed", detail: "axe is not defined", tries: A11Y_TRIES });
    }
    expect(await checkAccessibility(w, NOW)).toEqual({ read: false, woken: false });
    expect(readPages).toHaveBeenCalledTimes(A11Y_TRIES);
    expect(w.wakeRole).not.toHaveBeenCalled();
  });

  it("reads as any first read does once a try succeeds", async () => {
    const readPages = vi.fn<A11yCheckWorld["readPages"]>().mockRejectedValueOnce(new Error("reading / at 1280 took longer than 30s")).mockResolvedValue({ findings: [finding("color-contrast")], unsettled: [], undrawn: [], left: [], failed: [] });
    const w = world({ readPages });
    await checkAccessibility(w, NOW);
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: true });
    expect(w.checks.get("tier-b")).toMatchObject({ outcome: "read", detail: null, tries: 2, findings: [finding("color-contrast")] });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: false, woken: false });
  });

  it("wakes the UX manager once for a rule broken on a page and width the last install didn't break", async () => {
    const w = world({ checks: [read("tier-a", [finding("color-contrast")])], found: [finding("color-contrast"), finding("target-44", "/inbox", 390)] });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: true });
    expect(w.wakeRole).toHaveBeenCalledWith("afk-id", "ux_manager", 0, 0, 0);
    expect(w.checks.get("tier-b")).toMatchObject({ wokenRole: "ux_manager", wokenAt: expect.any(String) });

    expect(await checkAccessibility(w, NOW)).toEqual({ read: false, woken: false });
    expect(w.wakeRole).toHaveBeenCalledTimes(1);
  });

  it("keeps the places it read before they settled, and says how many in the wake (AFK-2195)", async () => {
    const w = world({ found: [finding("color-contrast")], unsettled: [{ page: "/", width: 390 }] });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: true });
    expect(w.checks.get("tier-b")).toMatchObject({ unsettled: [{ page: "/", width: 390 }] });
    expect(w.wakeRole).toHaveBeenCalledWith("afk-id", "ux_manager", 1, 0, 0);
  });

  it("says apart in the wake the places it couldn't scroll through in time (AFK-2511)", async () => {
    const cut = { page: "/explorations", width: 1280, rules: ["target-size", "color-contrast"] };
    // Its scrolling runs out at every try, so it stands cut once its tries are spent (AFK-2750).
    const at = (places: A11yPlace[], p: A11yPlace) => places.some((q) => q.page === p.page && q.width === p.width);
    const w = world({
      readPages: async (_o, places) => ({
        findings: at(places, { page: "/", width: 1280 }) ? [finding("color-contrast")] : [],
        unsettled: [{ page: "/", width: 390 }, cut].filter((p) => at(places, p)),
        undrawn: [],
        left: [],
        failed: [],
      }),
    });
    for (let leg = 1; leg < A11Y_TRIES; leg++) expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false, againInMs: 0 });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: true });
    expect(w.wakeRole).toHaveBeenCalledWith("afk-id", "ux_manager", 1, 1, 0);
  });

  it("reads in legs: one that leaves places asks for the next at once, and tells nobody until the read is whole (AFK-2750)", async () => {
    const all = placesAt(pagesOf("afk", { ...ALL, design: null, doc: null }));
    const rest = all.slice(100);
    const readPages = vi
      .fn<A11yCheckWorld["readPages"]>()
      .mockResolvedValueOnce({ findings: [finding("color-contrast")], unsettled: [{ page: "/", width: 390 }], undrawn: [], left: rest, failed: [] })
      .mockResolvedValueOnce({ findings: [finding("target-44", rest[0].page, rest[0].width)], unsettled: [], undrawn: [], left: [], failed: [] });
    const w = world({ readPages, checks: [read("tier-a", [])] });
    const logged = vi.spyOn(log, "info").mockImplementation(() => {});
    try {
      expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false, againInMs: 0 });
      expect(w.checks.get("tier-b")).toMatchObject({ outcome: "reading", left: rest, tries: 1, findings: [finding("color-contrast")] });
      expect(logged).toHaveBeenCalledWith("a11y-check", `accessibility check of tier-b: read 100 of ${all.length} place(s), ${rest.length} left for the next leg`);
      // Still reading: no row on Worth a look, and nothing unread.
      expect(unreadOf(w.checks.get("tier-b")!)).toBeNull();

      const later = new Date(NOW.getTime() + 60_000);
      expect(await checkAccessibility(w, later)).toEqual({ read: true, woken: true });
      expect(readPages).toHaveBeenLastCalledWith("http://127.0.0.1:2351", rest, "/bin/chrome");
      expect(w.checks.get("tier-b")).toMatchObject({
        outcome: "read",
        left: [],
        tries: 1,
        // The read's time is its first leg's.
        checkedAt: NOW.toISOString(),
        findings: [finding("color-contrast"), finding("target-44", rest[0].page, rest[0].width)],
        unsettled: [{ page: "/", width: 390 }],
      });
      expect(w.wakeRole).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it("puts a place it fails to read back for a later leg, and after its tries names it a place it couldn't read (AFK-2750)", async () => {
    const slow = { page: "/audit", width: 1280 };
    const why = "reading /audit at 1280 took longer than 30s";
    const readPages = vi.fn<A11yCheckWorld["readPages"]>(async (_o, places) => ({
      findings: [],
      unsettled: [],
      undrawn: [],
      left: [],
      failed: places.filter((p) => p.page === slow.page && p.width === slow.width).map((p) => ({ ...p, failed: why })),
    }));
    const w = world({ readPages, checks: [read("tier-a", [])] });
    const logged = vi.spyOn(log, "info").mockImplementation(() => {});
    try {
      for (let leg = 1; leg < A11Y_TRIES; leg++) {
        expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false, againInMs: 0 });
        expect(w.checks.get("tier-b")).toMatchObject({ outcome: "reading", left: [{ ...slow, tries: leg }] });
      }
      expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false });
      expect(readPages).toHaveBeenLastCalledWith("http://127.0.0.1:2351", [{ ...slow, tries: A11Y_TRIES - 1 }], "/bin/chrome");
      const c = w.checks.get("tier-b")!;
      expect(c).toMatchObject({ outcome: "read", left: [], unsettled: [{ ...slow, failed: why }] });
      expect(placesLeft(c.unsettled)).toEqual({ unsettled: [], cut: [], failed: [{ ...slow, failed: why }] });
      expect(logged).toHaveBeenLastCalledWith("a11y-check", `accessibility check of tier-b: 0 finding(s), every page and width settled; 1 place(s) it couldn't read, first Audit at 1280 (${why}); 4 place(s) not drawn: a design's page (afk holds no design, on itself or one of its todos), a design's board full screen (afk holds no design, on itself or one of its todos), a document in afk's Docs (afk holds no document of its own), a document's History in afk's Docs (afk holds no document of its own)`);
      // The next install calls nothing new where this one couldn't read.
      expect(newSince([c], [finding("target-size", "/audit", 1280)])).toEqual([]);
    } finally {
      logged.mockRestore();
    }
  });

  it("keeps with a place it couldn't read the requests its last try still waited on (AFK-6723)", async () => {
    const slow = { page: "/spend", width: 390 };
    const why = "reading /spend at 390 took longer than 30s";
    const readPages = vi.fn<A11yCheckWorld["readPages"]>(async (_o, places) => ({
      findings: [],
      unsettled: [],
      undrawn: [],
      left: [],
      failed: places.filter((p) => p.page === slow.page && p.width === slow.width).map((p) => ({ ...p, failed: why, waiting: [{ url: "/api/spend", ms: 29_000 + (p.tries ?? 0) }] })),
    }));
    const w = world({ readPages, checks: [read("tier-a", [])] });
    const logged = vi.spyOn(log, "info").mockImplementation(() => {});
    try {
      for (let leg = 1; leg <= A11Y_TRIES; leg++) await checkAccessibility(w, NOW);
      // A try that goes back keeps only its count; the last one's wait stands.
      expect(w.checks.get("tier-b")!.unsettled).toEqual([{ ...slow, failed: why, waiting: [{ url: "/api/spend", ms: 29_000 + A11Y_TRIES - 1 }] }]);
      expect(logged).toHaveBeenLastCalledWith("a11y-check", expect.stringContaining(`(${why}, waiting on /api/spend for 29.0 s)`));
    } finally {
      logged.mockRestore();
    }
  });

  it("reads a place whose scrolling ran out again in a later leg, and stands it cut only after its tries (AFK-2750)", async () => {
    const cut = { page: "/explorations", width: 1280, rules: ["target-size", "color-contrast"] };
    const partial = finding("color-contrast", "/explorations", 1280);
    const whole = { ...finding("color-contrast", "/explorations", 1280), nodes: 4 };
    const once = vi
      .fn<A11yCheckWorld["readPages"]>()
      .mockResolvedValueOnce({ findings: [finding("target-44"), partial], unsettled: [cut], undrawn: [], left: [], failed: [] })
      .mockResolvedValueOnce({ findings: [whole], unsettled: [], undrawn: [], left: [], failed: [] });
    const w = world({ readPages: once });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false, againInMs: 0 });
    expect(w.checks.get("tier-b")).toMatchObject({ outcome: "reading", findings: [finding("target-44")], unsettled: [], left: [{ page: "/explorations", width: 1280, tries: 1 }] });
    await checkAccessibility(w, NOW);
    expect(once).toHaveBeenLastCalledWith("http://127.0.0.1:2351", [{ page: "/explorations", width: 1280, tries: 1 }], "/bin/chrome");
    // The whole read replaces the cut one: its findings, once, and no cut place.
    expect(w.checks.get("tier-b")).toMatchObject({ outcome: "read", findings: [finding("target-44"), whole], unsettled: [] });

    const always = vi.fn<A11yCheckWorld["readPages"]>(async (_o, places) => ({
      findings: places.filter((p) => p.page === cut.page && p.width === cut.width).map(() => partial),
      unsettled: places.filter((p) => p.page === cut.page && p.width === cut.width).map(() => cut),
      undrawn: [],
      left: [],
      failed: [],
    }));
    const v = world({ readPages: always });
    for (let leg = 1; leg <= A11Y_TRIES; leg++) await checkAccessibility(v, NOW);
    expect(always).toHaveBeenCalledTimes(A11Y_TRIES);
    expect(v.checks.get("tier-b")).toMatchObject({ outcome: "read", left: [], findings: [partial], unsettled: [cut] });
    expect(placesLeft(v.checks.get("tier-b")!.unsettled)).toEqual({ unsettled: [], cut: [cut], failed: [] });
  });

  it("says apart in the wake the places it couldn't read (AFK-2750)", async () => {
    const w = world({ found: [finding("color-contrast")], unsettled: [{ page: "/audit", width: 1280, failed: "reading /audit at 1280 took longer than 30s" }] });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: true });
    expect(w.wakeRole).toHaveBeenCalledWith("afk-id", "ux_manager", 0, 0, 1);
  });

  it("drops what an earlier leg found on a page a later leg found drew another place (AFK-2750)", async () => {
    const page = "/p/afk/todos?todos=iced";
    const drew = { name: "afk's Icebox", page, why: "drew /p/afk/todos in its place" };
    const readPages = vi
      .fn<A11yCheckWorld["readPages"]>()
      .mockResolvedValueOnce({ findings: [finding("target-44", page, 1280)], unsettled: [{ page, width: 1280 }], undrawn: [], left: [{ page, width: 1024 }], failed: [] })
      .mockResolvedValueOnce({ findings: [], unsettled: [], undrawn: [drew], left: [], failed: [] });
    const w = world({ readPages });
    await checkAccessibility(w, NOW);
    await checkAccessibility(w, NOW);
    expect(w.checks.get("tier-b")).toMatchObject({ outcome: "read", findings: [], unsettled: [] });
    expect(w.checks.get("tier-b")!.undrawn).toContainEqual(drew);
  });

  it("goes on from the places a failed leg was given, keeping what earlier legs found (AFK-2750)", async () => {
    const rest = [{ page: "/inbox", width: 390 }];
    const readPages = vi
      .fn<A11yCheckWorld["readPages"]>()
      .mockResolvedValueOnce({ findings: [finding("color-contrast")], unsettled: [], undrawn: [], left: rest, failed: [] })
      .mockRejectedValueOnce(new Error("the browser closed"))
      .mockResolvedValueOnce({ findings: [], unsettled: [], undrawn: [], left: [], failed: [] });
    const w = world({ readPages });
    await checkAccessibility(w, NOW);
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false });
    expect(w.checks.get("tier-b")).toMatchObject({ outcome: "failed", left: rest, tries: 1 });
    await checkAccessibility(w, NOW);
    expect(readPages).toHaveBeenLastCalledWith("http://127.0.0.1:2351", rest, "/bin/chrome");
    expect(w.checks.get("tier-b")).toMatchObject({ outcome: "read", tries: 2, findings: [finding("color-contrast")] });
  });

  it("calls nothing new at a page and width the last read left unsettled (AFK-2195)", async () => {
    const w = world({
      checks: [read("tier-a", [], undefined, [{ page: "/", width: 390 }])],
      found: [finding("target-44", "/", 390)],
    });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false });
    expect(w.wakeRole).not.toHaveBeenCalled();
  });

  it("wakes nobody for what the last install broke too", async () => {
    const w = world({ checks: [read("tier-a", [finding("color-contrast")])], found: [finding("color-contrast")] });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false });
    expect(w.wakeRole).not.toHaveBeenCalled();
  });

  it("tries a refused wake again next tick, and wakes the tech lead where the UX manager is off", async () => {
    const w = world({ rolesOn: ["tech_lead"], found: [finding("color-contrast")] });
    vi.mocked(w.wakeRole).mockResolvedValueOnce({ ok: false, reason: "already-live" });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: false, woken: true });
    expect(w.wakeRole).toHaveBeenLastCalledWith("afk-id", "tech_lead", 0, 0, 0);
  });

  it("wakes nobody where neither role is on", async () => {
    const w = world({ rolesOn: [], found: [finding("color-contrast")] });
    expect(await checkAccessibility(w, NOW)).toEqual({ read: true, woken: false });
    expect(w.wakeRole).not.toHaveBeenCalled();
  });
});

describe("what the check's browser may send", () => {
  it("reads only, and never a session's stream or the Inbox's seen marker", () => {
    expect(mayRequest("GET", "http://127.0.0.1:2351/api/overview")).toBe(true);
    expect(mayRequest("HEAD", "http://127.0.0.1:2351/")).toBe(true);
    expect(mayRequest("POST", "http://127.0.0.1:2351/api/todos")).toBe(false);
    expect(mayRequest("PATCH", "http://127.0.0.1:2351/api/todos/AFK-1")).toBe(false);
    expect(mayRequest("GET", "http://127.0.0.1:2351/api/sessions/s-1/stream?from=0")).toBe(false);
    expect(mayRequest("GET", "http://127.0.0.1:2351/api/inbox/seen")).toBe(false);
  });

  it("never an install's callback, which acts on a GET (AFK-4511)", () => {
    expect(mayRequest("GET", "http://127.0.0.1:2351/api/connections/github/callback?installation_id=1")).toBe(false);
    expect(mayRequest("GET", "http://127.0.0.1:2351/api/connections/github-app/callback?installation_id=1")).toBe(false);
    expect(mayRequest("GET", "http://127.0.0.1:2351/api/vercel/callback?code=c")).toBe(false);
    expect(mayRequest("GET", "http://127.0.0.1:2351/api/connections/github")).toBe(true);
  });

  it("holds a paged list's later pages, by the token they share, and never its first (AFK-2572)", () => {
    expect(laterPage("GET", "http://127.0.0.1:2351/api/products/p-1/todos?half=closed&cursor=abc")).toBe(true);
    expect(laterPage("GET", "http://127.0.0.1:2351/api/explorations?scope=done&before=abc")).toBe(true);
    expect(laterPage("GET", "http://127.0.0.1:2351/api/products/p-1/todos?half=closed&limit=50")).toBe(false);
    expect(laterPage("GET", "http://127.0.0.1:2351/p/afk/todos?todos=closed")).toBe(false);
    expect(laterPage("POST", "http://127.0.0.1:2351/api/x?cursor=abc")).toBe(false);
  });
});

describe("newSince", () => {
  it("is the same place whichever thing a pane or a page of one thing drew (AFK-2794)", () => {
    const before = { findings: [finding("target-44", "/c/acme/activity?todo=AFK-1", 390), finding("target-44", "/todos/AFK-1", 390)], unsettled: [{ page: "/c/acme/inbox?item=ask%3Aa-1", width: 320 }] };
    const now = [
      finding("target-44", "/c/acme/activity?todo=AFK-9", 390),
      finding("target-44", "/todos/AFK-9", 390),
      finding("target-44", "/c/acme/inbox?item=ask%3Aa-2", 320),
      finding("target-44", "/c/acme/inbox?item=questions%3Aq-1", 320),
    ];
    expect(newSince([before], now)).toEqual([finding("target-44", "/c/acme/inbox?item=questions%3Aq-1", 320)]);
  });

  it("is a rule on a page at a width the last install didn't break", () => {
    const before = { findings: [finding("color-contrast", "/", 1280)], unsettled: [] };
    expect(newSince([before], [finding("color-contrast", "/", 1280), finding("color-contrast", "/", 390)])).toEqual([finding("color-contrast", "/", 390)]);
    expect(newSince([], [finding("x")])).toEqual([finding("x")]);
  });

  it("isn't a finding at a page and width the last read left unsettled (AFK-2195)", () => {
    const before = { findings: [], unsettled: [{ page: "/", width: 390 }] };
    const now = [finding("target-44", "/", 390), finding("target-44", "/", 320)];
    expect(newSince([before], now)).toEqual([finding("target-44", "/", 320)]);
  });

  it("excuses only the rules it left partial where the last read's scrolling was cut short (AFK-2511)", () => {
    const before = { findings: [], unsettled: [{ page: "/explorations", width: 1280, rules: ["target-size", "color-contrast"] }] };
    const now = [finding("target-size", "/explorations", 1280), finding("color-contrast", "/explorations", 1280), finding("aria-meter-name", "/explorations", 1280)];
    expect(newSince([before], now)).toEqual([finding("aria-meter-name", "/explorations", 1280)]);
  });

  // AFK-3028: three reads in order, the second passing the place over.
  const pane = "/c/acme/inbox?item=amendment%3Aa-1";
  const later = "/c/acme/inbox?item=amendment%3Aa-2";
  const undrawn = { name: "an amendment in the Inbox", page: null, why: "the Inbox holds no open amendment" };
  const at = (version: string, hour: number, over: Partial<A11yCheck> = {}): A11yCheck => ({ ...read(version, [], `2026-10-22T${String(hour).padStart(2, "0")}:00:00.000Z`), ...over });

  it("judges a place the read before didn't draw by the newest read that did (AFK-3028)", () => {
    expect(pageName(pane)).toBe(undrawn.name);
    const first = at("tier-a", 10, { findings: [finding("meta-viewport", pane, 390)] });
    const second = at("tier-b", 11, { undrawn: [undrawn] });
    const third = at("tier-c", 12, { findings: [finding("meta-viewport", later, 390), finding("target-44", later, 390)] });
    expect(judged(third, [third, second, first])).toEqual({
      before: second,
      newSince: [finding("target-44", later, 390)],
      judgedBy: [{ place: undrawn.name, width: 390, rules: ["meta-viewport", "target-44"], by: "tier-a" }],
    });
  });

  it("calls everything new at a place no earlier read drew, and nothing where the one that drew it left it unsettled (AFK-3028)", () => {
    const second = at("tier-b", 11, { undrawn: [undrawn] });
    const third = at("tier-c", 12, { findings: [finding("meta-viewport", later, 390), finding("target-44", later, 390)] });
    expect(judged(third, [third, second]).newSince).toEqual(third.findings);
    const unsettled = at("tier-a", 10, { unsettled: [{ page: pane, width: 390 }] });
    expect(judged(third, [third, second, unsettled]).newSince).toEqual([]);
  });

  it("judges the rules a cut read left partial by the newest read that read the place through (AFK-3028)", () => {
    const first = at("tier-a", 10, { findings: [finding("color-contrast", "/audit", 390)] });
    const second = at("tier-b", 11, { unsettled: [{ page: "/audit", width: 390, rules: ["target-size", "color-contrast"] }] });
    const third = at("tier-c", 12, { findings: [finding("color-contrast", "/audit", 390), finding("target-size", "/audit", 390), finding("aria-meter-name", "/audit", 390)] });
    expect(judged(third, [third, second, first])).toEqual({
      before: second,
      newSince: [finding("target-size", "/audit", 390), finding("aria-meter-name", "/audit", 390)],
      judgedBy: [{ place: "Audit", width: 390, rules: ["color-contrast", "target-size"], by: "tier-a" }],
    });
    // With no read that read it through, the partial rules stay excused.
    expect(judged(third, [third, second]).newSince).toEqual([finding("aria-meter-name", "/audit", 390)]);
  });
});

describe("Settling", () => {
  const asked = (s: Settling, id: string, url: string, at: number, extra: { type?: string; headers?: Record<string, string> } = {}) =>
    s.asked({ requestId: id, type: extra.type, request: { url, headers: extra.headers } }, at);

  it("settles once each URL has answered once, a second has gone quiet and the page has had a moment to draw", () => {
    const s = new Settling();
    asked(s, "1", "http://x/", 0);
    s.done("1", 100);
    asked(s, "2", "http://x/api/overview", 200);
    expect(s.settled(1_500)).toBe(false);
    s.done("2", 4_000);
    expect(s.settled(4_100)).toBe(false);
    expect(s.settled(4_250)).toBe(true);
  });

  it("isn't held by a URL polled again, a refused request, a stream, a socket or a prefetch", () => {
    const s = new Settling();
    asked(s, "1", "http://x/api/poll", 0);
    s.done("1", 50);
    asked(s, "2", "http://x/api/usage", 60);
    s.done("2", 70); // refused: loadingFailed
    asked(s, "3", "http://x/api/poll", 900);
    asked(s, "4", "http://x/api/sessions/a/stream", 950, { type: "EventSource" });
    asked(s, "5", "ws://x/ws/live", 950, { type: "WebSocket" });
    asked(s, "6", "http://x/p/afk?_rsc=1", 950, { headers: { "Next-Router-Prefetch": "1" } });
    expect(s.settled(1_100)).toBe(true);
  });

  it("follows a redirect to the URL it lands on", () => {
    const s = new Settling();
    asked(s, "1", "http://x/a", 0);
    asked(s, "1", "http://x/b", 100);
    expect(s.settled(2_000)).toBe(false);
    s.done("1", 2_000);
    expect(s.settled(3_100)).toBe(true);
  });

  it("names the URLs still unanswered, longest waiting first, by path on the page's origin, at most five (AFK-6723)", () => {
    const s = new Settling();
    asked(s, "1", "http://x/", 0);
    s.done("1", 100);
    asked(s, "2", "http://x/api/spend?days=7", 200);
    asked(s, "3", "https://elsewhere.example/font.woff2", 300);
    asked(s, "4", "http://x/api/inbox", 150);
    // Polled again, it keeps the time it was first asked for.
    asked(s, "5", "http://x/api/inbox", 900);
    expect(s.stillWaiting(15_150, "http://x/inbox")).toEqual([
      { url: "/api/inbox", ms: 15_000 },
      { url: "/api/spend?days=7", ms: 14_950 },
      { url: "https://elsewhere.example/font.woff2", ms: 14_850 },
    ]);
    for (let i = 0; i < 8; i++) asked(s, `m${i}`, `http://x/api/more/${i}`, 1_000 + i);
    expect(s.stillWaiting(15_150, "http://x/").map((w) => w.url)).toEqual(["/api/inbox", "/api/spend?days=7", "https://elsewhere.example/font.woff2", "/api/more/0", "/api/more/1"]);
    s.done("4", 2_000);
    s.done("5", 2_000);
    expect(s.stillWaiting(15_150, "http://x/")[0].url).toBe("/api/spend?days=7");
  });

  it("says whether a new URL went out since the page was asked to go idle, but not a URL polled again (AFK-2239)", () => {
    const s = new Settling();
    asked(s, "1", "http://x/api/poll", 0);
    s.done("1", 50);
    asked(s, "2", "http://x/api/poll", 1_500);
    expect(s.askedSince(1_200)).toBe(false);
    asked(s, "3", "http://x/api/sessions", 1_600);
    expect(s.askedSince(1_200)).toBe(true);
  });
});

describe("how the check names an unsettled place", () => {
  it("names the page as the nav does, and the first place", () => {
    expect(pageName("/")).toBe("Overview");
    expect(pageName("/inbox")).toBe("Inbox");
    expect(pageName("/p/afk")).toBe("afk's Overview");
    expect(pageName("/p/afk/todos")).toBe("afk's Todos");
    expect(pageName("/p/afk/releases")).toBe("afk's Releases");
    expect(pageName("/p/afk/plan")).toBe("afk's Plan");
    expect(pageName("/p/afk/docs")).toBe("afk's Docs");
    expect(pageName("/p/afk/todos?todos=closed")).toBe("afk's closed todos");
    expect(unsettledWords([])).toBe("every page and width settled");
    expect(unsettledWords([{ page: "/", width: 390 }, { page: "/inbox", width: 320 }])).toBe("2 page-and-width place(s) unsettled, first Overview at 390");
    // The first place's longest wait is named, unsettled or unread (AFK-6723).
    expect(unsettledWords([{ page: "/spend", width: 390, waiting: [{ url: "/api/spend", ms: 14_960 }, { url: "/api/usage", ms: 2_000 }] }])).toBe(
      "1 page-and-width place(s) unsettled, first Spend at 390, waiting on /api/spend for 15.0 s",
    );
    expect(unsettledWords([{ page: "/metrics", width: 1280, failed: "reading /metrics at 1280 took longer than 30s", waiting: [{ url: "/api/metrics", ms: 29_400 }] }])).toBe(
      "every page and width settled; 1 place(s) it couldn't read, first Metrics at 1280 (reading /metrics at 1280 took longer than 30s, waiting on /api/metrics for 29.4 s)",
    );
    // A place it couldn't scroll through in time is said apart (AFK-2511).
    expect(unsettledWords([{ page: "/explorations", width: 390, rules: ["target-size", "color-contrast"] }])).toBe(
      "every page and width settled; 1 place(s) not scrolled through in time, first Explorations at 390",
    );
  });
});

/**
 * Run the page script against a page holding one 24px button, with an axe
 * that fails the read if it is ever run: what a place read at that width
 * records.
 */
async function readFake(w: { width: number; axe: boolean; targets: boolean; overflow: boolean }) {
  const button = { id: "", tagName: "BUTTON", textContent: "X", parentElement: null, getAttribute: () => null, getBoundingClientRect: () => ({ width: 24, height: 24, right: 24 }) };
  const page = {
    document: { querySelectorAll: () => [button], documentElement: { scrollWidth: w.width }, body: { querySelectorAll: () => [] } },
    window: { innerWidth: w.width },
    getComputedStyle: () => ({ visibility: "visible", display: "inline-block" }),
    axe: { run: async () => { throw new Error("axe ran"); } },
  };
  const read = JSON.parse(await runInNewContext(pageScript(w), page));
  return findingsOf("/spend", w.width, { violations: read.violations, settled: true });
}

describe("the widths the check reads (AFK-2351)", () => {
  it("reads md's narrowest width for 44pt controls and overflow, and lg's for overflow alone (AFK-9678)", async () => {
    expect(WIDTHS.map(({ width, axe, targets, overflow }) => ({ width, axe, targets, overflow }))).toEqual([
      { width: 1280, axe: true, targets: false, overflow: false },
      { width: 1024, axe: false, targets: false, overflow: true },
      { width: 768, axe: false, targets: true, overflow: true },
      { width: 390, axe: true, targets: true, overflow: false },
      { width: 320, axe: false, targets: true, overflow: true },
    ]);
    const tablet = WIDTHS.find((w) => w.width === 768)!;
    const found = await readFake({ ...tablet, overflow: false });
    expect(found.map((f) => f.rule)).toEqual(["target-44"]);
    expect(found[0]).toMatchObject({ page: "/spend", width: 768, sample: [`button "X" 24×24`] });
    expect(MIN_TARGET).toBe(44);
  });

  it("holds controls to 44pt at every width below lg, and at none above it", () => {
    for (const w of WIDTHS) expect(w.targets).toBe(w.width < 1024);
  });

  it("reads a product's own Releases, where a release's controls are, and its Plan and Docs, which All doesn't draw", () => {
    expect(pagesOf("afk")).toEqual(expect.arrayContaining(["/releases", "/p/afk/releases", "/p/afk/plan", "/p/afk/docs"]));
    expect(pagesOf("afk")).toContain("/p/afk/todos?todos=closed");
    expect(pagesOf("afk")).not.toContain("/plan");
    expect(pagesOf("afk")).not.toContain("/docs");
  });
});

describe("inboxThings", () => {
  const item = (key: string, kind: InboxKind, at: string, settled: null | { how: string } = null) => ({ key, kind, at, settled: settled as InboxItem["settled"] });

  it("is the oldest open item of each kind whose owner is afk's client or nobody (AFK-2794)", async () => {
    const owners: Record<string, string | null | undefined> = {
      "ask:new": "c-afk",
      "ask:old": "c-afk",
      "ask:settled": "c-afk",
      "questions:theirs": "c-other",
      "questions:sibling": "c-afk",
      "limit:acct": null,
      "amendment:a": undefined,
    };
    const items = [
      item("ask:new", "ask", "2026-10-25T10:00:00Z"),
      item("ask:old", "ask", "2026-10-25T09:00:00Z"),
      item("ask:settled", "ask", "2026-10-25T08:00:00Z", { how: "Answered" }),
      item("questions:theirs", "question", "2026-10-25T07:00:00Z"),
      item("questions:sibling", "question", "2026-10-25T09:30:00Z"),
      item("limit:acct", "limit", "2026-10-25T09:00:00Z"),
      item("amendment:a", "amendment", "2026-10-25T09:00:00Z"),
    ];
    expect(await inboxThings(items, "c-afk", async (i) => owners[i.key])).toEqual({ ask: "ask:old", question: "questions:sibling", limit: "limit:acct" });
  });

  it("reads a question's item once for each card that can lead it, at the oldest that card leads (AFK-3532)", async () => {
    const asked = (key: string, at: string, lead: { command?: unknown; card?: { tool: string } | null }) => ({ ...item(key, "question", at), question: { card: null, ...lead } });
    const cards: [string, string][] = [
      [DELIVERY_TOOL, "delivery"],
      [DECLARED_TOOL_CARD, "tool"],
      [DRAFTED_TODO_CARD, "loose_end"],
      [REPO_GUARDS_CARD, "repo_guards"],
      [UPSTREAM_ISSUE_CARD, "issue"],
    ];
    // Each card leads an older item and a newer one, and the command the oldest of all, so a place that took
    // the oldest question's item whatever led it, as the check did before, reads the command everywhere.
    const items = [
      asked("questions:cmd-old", "2026-10-25T01:00:00Z", { command: { command: "ls", why: "look" } }),
      asked("questions:cmd-new", "2026-10-25T09:00:00Z", { command: { command: "pwd", why: "look" } }),
      asked("questions:ask-new", "2026-10-25T09:00:00Z", {}),
      asked("questions:ask-old", "2026-10-25T03:00:00Z", {}),
      // A retired card's tool (AFK-1010) leads nothing, as any tool no place reads.
      asked("questions:docs-mode", "2026-10-25T02:30:00Z", { card: { tool: "mcp__docs__set_auto_mode" } }),
      asked("questions:unknown", "2026-10-25T01:30:00Z", { card: { tool: "mcp__harness__never_stored" } }),
      ...cards.flatMap(([tool, lead]) => [asked(`questions:${lead}-new`, "2026-10-25T08:00:00Z", { card: { tool } }), asked(`questions:${lead}-old`, "2026-10-25T02:00:00Z", { card: { tool } })]),
    ];
    expect(await inboxThings(items, "c-afk", async () => "c-afk")).toEqual({
      question: "questions:ask-old",
      command: "questions:cmd-old",
      ...Object.fromEntries(cards.map(([, lead]) => [lead, `questions:${lead}-old`])),
    });
  });

  it("has a place for every card a session stores, and a loose end's (AFK-3532)", () => {
    const tools = [...STORABLE_CARDS, DRAFTED_TODO_CARD];
    expect(tools.filter((t) => !CARD_LEADS[t]), "give each a lead in CARD_LEADS").toEqual([]);
    const read = A11Y_PLACES.flatMap((p) => ("read" in p ? [p.read] : []));
    expect(INBOX_LEADS.filter((l) => !read.some((r) => r.includes(`{inbox.${l}}`))), "give each lead a place in A11Y_PLACES").toEqual([]);
    expect([...new Set(Object.values(CARD_LEADS))].sort()).toEqual(INBOX_LEADS.filter((l) => l !== "command").sort());
  });
});

describe("inboxOwner", () => {
  const facts: InboxOwnerFacts = {
    productClient: (id) => ({ "p-afk": "c-afk", "p-other": "c-other" })[id],
    sessionClient: async (id) => ({ "s-afk-client": "c-afk", "s-other-client": "c-other" })[id],
    accountClients: (id) => ({ "a-afk": ["c-afk"], "a-shared": ["c-afk", "c-other"], "a-other": ["c-other"] })[id] ?? [],
    heldScope: async (id) => ({ "h-all": { kind: "all" as const }, "h-other": { kind: "client" as const, id: "c-other" } })[id],
  };
  const owner = (key: string, kind: InboxKind, more: Partial<Pick<InboxItem, "product">> & { question?: { sessionId: string } } = {}) =>
    inboxOwner({ key, kind, product: null, ...more }, facts);

  it("is the client of an item's product where afk reads it, and of its session, account or scope where it names none (AFK-2794)", async () => {
    expect(await owner("ask:1", "ask", { product: { id: "p-afk", name: "afk" } })).toBe("c-afk");
    expect(await owner("ask:2", "ask", { product: { id: "p-unread", name: "x" } })).toBeUndefined();
    // A client-level session's stuck item and question are its client's.
    expect(await owner("stuck:s-afk-client", "stuck")).toBe("c-afk");
    expect(await owner("stuck:s-other-client", "stuck")).toBe("c-other");
    expect(await owner("questions:s-other-client", "question", { question: { sessionId: "s-other-client" } })).toBe("c-other");
    // An account's items are the one client it runs, nobody's where it runs none, and can't be told where it runs several.
    expect(await owner("limit:a-afk", "limit")).toBe("c-afk");
    expect(await owner("limit:a-other", "limit")).toBe("c-other");
    expect(await owner("alert:credential:a-shared", "alert")).toBeUndefined();
    expect(await owner("limit:a-idle", "limit")).toBeNull();
    expect(await owner("held:h-all", "held")).toBeNull();
    expect(await owner("held:h-other", "held")).toBe("c-other");
    expect(await owner("alert:vuln-1", "alert")).toBeUndefined();
  });

  it("passes over another client's client-level item and takes afk's client's own", async () => {
    const items = [
      { key: "stuck:s-other-client", kind: "stuck" as const, at: "2026-10-25T08:00:00Z", settled: null, product: null },
      { key: "stuck:s-afk-client", kind: "stuck" as const, at: "2026-10-25T09:00:00Z", settled: null, product: null },
      { key: "limit:a-other", kind: "limit" as const, at: "2026-10-25T08:00:00Z", settled: null, product: null },
    ];
    expect(await inboxThings(items, "c-afk", (i) => inboxOwner(i, facts))).toEqual({ stuck: "stuck:s-afk-client" });
  });
});

/**
 * A hub's read (AFK-4511): the copy's own clock writes its read for the hub
 * and tells nobody; the hub records what its copy came to as its install's,
 * on afk's real board alone, and tells Q8's owner once.
 */
describe("the accessibility check on a hub", () => {
  it("in a copy, hands its read on once it stands, and tells nobody", async () => {
    const report = vi.fn<NonNullable<A11yCheckWorld["report"]>>(async () => {});
    const w = world({ found: [finding("color-contrast")], report });
    await checkAccessibility(w, NOW);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ version: "tier-b", outcome: "read", findings: [finding("color-contrast")] });
    expect(w.wakeRole).not.toHaveBeenCalled();
    await checkAccessibility(w, NOW);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("in a copy, hands on no failed read while it has tries left, and one that stands", async () => {
    const report = vi.fn<NonNullable<A11yCheckWorld["report"]>>(async () => {});
    const w = world({ report, readPages: async () => Promise.reject(new Error("the browser wouldn't start")) });
    for (let i = 1; i < A11Y_TRIES; i++) {
      await checkAccessibility(w, NOW);
      expect(report).not.toHaveBeenCalled();
    }
    await checkAccessibility(w, NOW);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ outcome: "failed", tries: A11Y_TRIES });
  });

  function hub(given: Partial<A11yHubWorld> & { checks?: A11yCheck[] } = {}) {
    const { checks: had, ...over } = given;
    const { readPages: _r, browser: _b, origin: _o, thingsOf: _t, checks, wakeRole, ...rest } = world({ checks: had });
    const readCopy = vi.fn<A11yHubWorld["readCopy"]>(async () => ({ outcome: "read", detail: null, findings: [finding("color-contrast")], unsettled: [], undrawn: [], tries: 1 }));
    const base: A11yHubWorld = { ...rest, version: () => "4a5b6c7d", realBoard: () => true, readCopy };
    return { ...base, readCopy, ...over, checks, wakeRole };
  }

  it("records its copy's read as the install's, once, and tells Q8's owner what it newly broke", async () => {
    const w = hub({ checks: [read("1a2b3c4d", [])] });
    const logged = vi.spyOn(log, "info").mockImplementation(() => {});
    try {
      expect(await checkAccessibilityOnHub(w, NOW)).toEqual({ read: true, woken: true });
      expect(w.readCopy).toHaveBeenCalledWith(expect.objectContaining({ slug: "afk" }), "4a5b6c7d");
      expect(w.checks.get("4a5b6c7d")).toMatchObject({ outcome: "read", findings: [finding("color-contrast")], left: [], tries: 1, checkedAt: NOW.toISOString() });
      expect(logged).toHaveBeenCalledWith("a11y-check", "accessibility check of 4a5b6c7d: 1 finding(s), every page and width settled");
      expect(w.wakeRole).toHaveBeenCalledTimes(1);
      expect(await checkAccessibilityOnHub(w, NOW)).toEqual({ read: false, woken: false });
      expect(w.readCopy).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it("waits out the warm-up", async () => {
    const w = hub({ warm: () => false });
    expect(await checkAccessibilityOnHub(w, NOW)).toEqual({ read: false, woken: false });
    expect(w.readCopy).not.toHaveBeenCalled();
    expect(w.checks.size).toBe(0);
  });

  it("reads nothing off afk's real board, and says so as not here, which stands", async () => {
    const w = hub({ realBoard: () => false });
    await checkAccessibilityOnHub(w, NOW);
    await checkAccessibilityOnHub(w, NOW);
    expect(w.readCopy).not.toHaveBeenCalled();
    const c = w.checks.get("4a5b6c7d")!;
    expect(c).toMatchObject({ outcome: "not here", detail: expect.stringContaining("only afk's real board reads Q8") });
    expect(unreadOf(c)).toBeNull();
    expect(w.wakeRole).not.toHaveBeenCalled();
  });

  it("records a pod that handed back no read as failed, tries again, and lets it stand after its tries", async () => {
    const readCopy = vi.fn<A11yHubWorld["readCopy"]>(async () => ({ failed: "the copy's pod failed with no read (the check wrote no report)" }));
    const w = hub({ readCopy });
    for (let i = 1; i <= A11Y_TRIES + 1; i++) await checkAccessibilityOnHub(w, NOW);
    expect(readCopy).toHaveBeenCalledTimes(A11Y_TRIES);
    const c = w.checks.get("4a5b6c7d")!;
    expect(c).toMatchObject({ outcome: "failed", tries: A11Y_TRIES, detail: expect.stringContaining("with no read") });
    expect(unreadOf(c)).toMatchObject({ outcome: "failed", tries: A11Y_TRIES });
    expect(w.wakeRole).not.toHaveBeenCalled();
  });

  it("records a read that threw as failed, with why", async () => {
    const w = hub({ readCopy: async () => Promise.reject(new Error("the cell is gone")) });
    await checkAccessibilityOnHub(w, NOW);
    expect(w.checks.get("4a5b6c7d")).toMatchObject({ outcome: "failed", tries: 1, detail: "afk's read of its copy failed: the cell is gone" });
  });

  it("lets a copy's read that didn't stand as read stand as failed at once", async () => {
    const readCopy = vi.fn<A11yHubWorld["readCopy"]>(async () => ({ outcome: "no browser", detail: "no browser afk may launch is on this machine", findings: [], unsettled: [], undrawn: [], tries: 1 }));
    const w = hub({ readCopy });
    await checkAccessibilityOnHub(w, NOW);
    await checkAccessibilityOnHub(w, NOW);
    expect(readCopy).toHaveBeenCalledTimes(1);
    expect(w.checks.get("4a5b6c7d")).toMatchObject({ outcome: "failed", tries: A11Y_TRIES, detail: "its copy's read stood as no browser: no browser afk may launch is on this machine" });
  });

  it("records a board with no afk product as failed, never not here", async () => {
    const w = hub({ afkProduct: async () => null });
    await checkAccessibilityOnHub(w, NOW);
    expect(w.readCopy).not.toHaveBeenCalled();
    expect(w.checks.get("4a5b6c7d")).toMatchObject({ outcome: "failed", detail: "there is no active afk product on this board" });
  });
});
