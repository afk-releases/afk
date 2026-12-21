import { describe, expect, it, vi } from "vitest";
import type { TodoReadingRow, InboxItem } from "./domain/activity";
import type { TodoReferences } from "./domain/references";
import type { ExplorationDetails, ProductTodoMaps } from "./domain/route-contracts";
import type { Exploration } from "./domain/sessions";
import type { ProductEpic, TodoNeed, TodoWait } from "./domain/todos";
import { detailsFor, epicFor, incidentWaitFor, needRefsFor, explorationFor, hiddenSessions, inboxItemsFor, listedIdsFor, mapsFor, needsFor, readingFor, placeMenuItemFor, referencesFor, rowFor, sessionFor, unhiddenKey, todoRowsFor, waitsFor } from "./ref-sight";
import { TODO_WAIT_KINDS, type TodoWaitKind, type WaitOf } from "./wait-kinds";
import { hiddenLine } from "./hidden-line";
import { needsLine, needsLineRefs, standingWait } from "./incident-wait";
import { HIDDEN_TODO } from "./wait-loops";
import { EVERYTHING, type Sight } from "./sight";

/* Work a reader can't see shows only as a count (AFK-1131). */

// What a wait names, as the store reads it: FIX-1 is Fixture's, OTH-1 Other's.
vi.mock("./store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store/bound/products")>()),
  todosByIds: async (ids: string[]) =>
    new Map(ids.map((id) => [id, { id, productId: id.startsWith("id-FIX") ? "fixture" : "other" }])),
  todosByRefs: async (refs: string[]) =>
    new Map(refs.map((ref) => [ref, { ref, productId: ref.startsWith("FIX") ? "fixture" : "other" }])),
  listProductNames: async () => [{ id: "fixture", slug: "fixture", name: "Fixture" }, { id: "other", slug: "other", name: "Other" }],
}));
vi.mock("./scope-of", () => ({
  scopesOfSessions: async (ids: string[]) => new Map(ids.map((id) => [id, { kind: "product", id: id === "s-fix" ? "fixture" : "other" }])),
}));

const tom: Sight = { all: null, clients: {}, products: { other: "viewer" } };

const need = (ref: string, productId: string, state: "open" | "closed" = "open"): TodoNeed => ({
  ref,
  id: `id-${ref}`,
  title: `${ref}'s title`,
  state,
  outcome: state === "closed" ? "done" : null,
  productId,
  productName: productId === "other" ? "Other" : "Fixture",
});

/** Everything Tom must never read of Fixture's work. */
const SECRETS = ["FIX-1", "FIX-2", "FIX-3", "FIX-1's title", "FIX-2's title", "Fixture", "fixture's exploration", "Fixture epic"];
const leaks = (value: unknown) => SECRETS.filter((s) => JSON.stringify(value).includes(s));

describe("a need on a product the reader can't see", () => {
  it("keeps whether it's met and loses everything that names it", () => {
    const cut = needsFor({ needs: [need("OTH-1", "other"), need("FIX-1", "fixture")], neededBy: [need("FIX-2", "fixture", "closed")] }, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.needs[0]).toMatchObject({ ref: "OTH-1", title: "OTH-1's title" });
    expect(cut.needs[1]).toMatchObject({ ref: "", title: "", productId: "", productName: "", hidden: true, state: "open" });
    expect(cut.neededBy[0]).toMatchObject({ hidden: true, state: "closed", outcome: "done" });
    // An opaque key, the same for the same todo, different for another.
    expect(cut.needs[1].id).toMatch(/^hidden:/);
    expect(needsFor({ needs: [need("FIX-1", "fixture")], neededBy: [] }, tom).needs[0].id).toBe(cut.needs[1].id);
    expect(cut.neededBy[0].id).not.toBe(cut.needs[1].id);
  });

  it("loses a linked todo's issue too: its key, link, state and replies name the other team's tracker (AFK-2656)", () => {
    const linked: TodoNeed = {
      ...need("FIX-3", "fixture"),
      issue: { key: "PAY-1482", url: "https://example.atlassian.net/browse/PAY-1482", tool: "Jira", raw: "In Review", movedAt: null, restricted: false, gone: "deleted", replies: [{ author: "Dana", body: "secret words", at: "2026-11-09T10:00:00.000Z", byAfk: false, forRef: null }] },
    };
    const cut = needsFor({ needs: [linked], neededBy: [] }, tom);
    expect(cut.needs[0]).toMatchObject({ hidden: true, state: "open" });
    expect(cut.needs[0].issue).toBeUndefined();
    expect(JSON.stringify(cut)).not.toMatch(/PAY-1482|secret words|Dana|atlassian|In Review/);
    // Seen, it stays whole.
    expect(needsFor({ needs: [linked], neededBy: [] }, { ...tom, products: { fixture: "viewer" } }).needs[0].issue).toEqual(linked.issue);
  });

  it("is left whole for someone who reads everything", () => {
    const needs = { needs: [need("FIX-1", "fixture")], neededBy: [] };
    expect(needsFor(needs, EVERYTHING)).toBe(needs);
  });
});

describe("a row's filer and epic", () => {
  const row = {
    todo: { ref: "OTH-1" },
    product: { id: "other", name: "Other" },
    filedBy: { ref: "FIX-3", sessionId: "s1", title: "fixture's exploration", href: "/p/fixture/explorations?session=s1", scope: { kind: "product", id: "fixture" } },
    epic: { ref: "FIX-2", title: "Fixture epic", productId: "fixture", label: null, colour: "red", href: "/todos/FIX-2", members: 3, done: 1, acceptance: "Fixture epic's words" },
    needs: { needs: [need("FIX-1", "fixture")], neededBy: [] },
    placing: { row: null, queued: false, stopped: false, marks: [need("FIX-1", "fixture")], blockedBy: [], stalled: false },
  } as unknown as TodoReadingRow;

  it("says a session on a product you can't see filed it, and that it is in an epic, naming neither", () => {
    const cut = readingFor(row, tom);
    expect(leaks(cut)).toEqual([]);
    expect(JSON.stringify(cut)).not.toContain("Fixture epic's words");
    expect(cut.filedBy).toMatchObject({ hidden: true, ref: null, title: "", href: null });
    expect(cut.epic).toBeNull();
    expect(cut.epicHidden).toBe(true);
    expect(cut.placing.marks[0].hidden).toBe(true);
  });

  it("cuts the Todos tab's need leaves and epic the same way", () => {
    const maps = {
      todoSessions: {},
      todoNeeds: { [row.todo.ref]: { needs: [{ ref: "FIX-1", state: "open", outcome: null, productId: "fixture" }] } },
      todoEpic: { [row.todo.ref]: row.epic },
      todoPlacing: {},
    } as unknown as ProductTodoMaps;
    const cut = mapsFor(maps, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.todoNeeds[row.todo.ref].needs[0]).toMatchObject({ ref: "", productId: "", hidden: true, state: "open" });
    expect(cut.todoEpic[row.todo.ref]).toBeUndefined();
    expect(cut.todoEpicHidden).toEqual([row.todo.ref]);
    expect(mapsFor(maps, EVERYTHING)).toBe(maps);
  });

  /* AFK-3785: the row beside the reading names its epic and filer by id, so those go with what the reading cut. */
  it("sends the row's todo no id of the epic or the filer its reading cut, and keeps those the reader sees", () => {
    const withIds = { ...row, todo: { ref: "OTH-1", epicId: "epic-fix", creatorSessionId: "s1" } } as unknown as TodoReadingRow;
    expect(readingFor(withIds, tom).todo).toMatchObject({ epicId: null, creatorSessionId: null });
    const seen = {
      ...withIds,
      filedBy: { ...row.filedBy!, scope: { kind: "product" as const, id: "other" } },
      epic: { ...row.epic!, productId: "other" },
    } as TodoReadingRow;
    expect(readingFor(seen, tom).todo).toBe(seen.todo);
    expect(readingFor(withIds, EVERYTHING).todo).toMatchObject({ epicId: "epic-fix", creatorSessionId: "s1" });
  });

  it("sends a list's rows no id of a hidden epic or filer, worked out from the maps and one read of the filers", async () => {
    const rows = [
      { ref: "OTH-1", epicId: "epic-fix", creatorSessionId: "s-fix" },
      { ref: "OTH-2", epicId: "epic-oth", creatorSessionId: "s-oth" },
      { ref: "OTH-3", epicId: null, creatorSessionId: null },
    ];
    const cut = await listedIdsFor(rows, ["OTH-1"], tom);
    expect(cut[0]).toMatchObject({ epicId: null, creatorSessionId: null });
    expect(cut[1]).toBe(rows[1]);
    expect(cut[2]).toBe(rows[2]);
    expect(await listedIdsFor(rows, ["OTH-1"], EVERYTHING)).toBe(rows);
    expect([...(await hiddenSessions(["s-fix", "s-oth", null, "s-fix"], tom))]).toEqual(["s-fix"]);
  });

  it("names a filer the reader can see", () => {
    const seen = { ...row.filedBy!, scope: { kind: "product" as const, id: "other" } };
    expect(sessionFor(seen, tom)).toBe(seen);
  });

  /* AFK-1836: a Do is named by its todo's ref, which is cut as the rest is. */
  it("cuts a Do filer's todo ref by its scope", () => {
    const doer = { ref: null, todoRef: "FIX-1", sessionId: "s2", title: "FIX-1's title", href: "/todos/FIX-1", scope: { kind: "product" as const, id: "fixture" } };
    const cut = sessionFor(doer, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut).toMatchObject({ hidden: true, ref: null, todoRef: null });
    const seen = { ...doer, todoRef: "OTH-1", scope: { kind: "product" as const, id: "other" } };
    expect(sessionFor(seen, tom)).toBe(seen);
  });

  it("cuts a Todos tab's maps the same way", () => {
    const cut = mapsFor<ProductTodoMaps>(
      {
        todoSessions: {},
        todoDocs: {},
        todoNeeds: { "OTH-1": { needs: [{ ref: "FIX-1", state: "open", outcome: null, productId: "fixture" }] } },
        todoPlacing: { "OTH-1": { row: null, queued: false, stopped: false, stalled: false } },
        todoFiledBy: { "OTH-1": row.filedBy! },
        todoEpic: { "OTH-1": row.epic! },
        todosClassifying: [],
      },
      tom,
    );
    expect(leaks(cut)).toEqual([]);
    expect(cut.todoEpicHidden).toEqual(["OTH-1"]);
  });
});

describe("what names a todo", () => {
  it("counts the mentions on products the reader can't see", () => {
    const refs = {
      mentions: [
        { kind: "todo", id: "todo:FIX-1", token: "FIX-1", title: "FIX-1's title", meta: "Fixture", href: "/todos/FIX-1", external: false, at: null, scope: { kind: "product", id: "fixture" } },
        { kind: "todo", id: "todo:OTH-2", token: "OTH-2", title: "Next door", meta: "", href: "/todos/OTH-2", external: false, at: null, scope: { kind: "product", id: "other" } },
      ],
      work: [{ kind: "commit", id: "commit:a", token: "abc1234", title: "A commit", meta: "", href: null, external: false, at: null }],
      scan: "settled",
      gaps: [],
      multiRepo: false,
    } as TodoReferences;
    const cut = referencesFor(refs, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.mentions.map((m) => m.token)).toEqual(["OTH-2"]);
    expect(cut.work).toHaveLength(1);
    expect(cut.hidden).toEqual({ mentions: 1, work: 0 });
  });
});

describe("an epic's members, an exploration's yield, and the Inbox", () => {
  const yieldRow = (ref: string, productId: string, waitOn: TodoWait | null = null, restWhy: string | null = null) => ({
    todo: { ref, id: `id-${ref}`, waitOn, restWhy },
    product: { id: productId, name: productId === "other" ? "Other" : "Fixture" },
    href: `/todos/${ref}`,
    line: null,
    live: false,
    needs: [],
    placing: { row: null, queued: false, stopped: false, stalled: false, comes: 0, blocked: false, waitsOn: { decision: false, day: false } },
  });
  const NO_PLACE = { count: 0, steps: [], extra: [], blockedBy: [] };

  it("counts an epic's members on products the reader can't see", async () => {
    const epic = {
      ref: "OTH-9",
      members: { open: ["OTH-1", "FIX-1"], closed: ["FIX-2"] },
      createdBy: null,
      todos: [yieldRow("OTH-1", "other"), yieldRow("FIX-1", "fixture"), yieldRow("FIX-2", "fixture")],
      // Who drew it (AFK-1318): one session Tom sees, one he doesn't.
      drawnBy: [
        { ref: "OTH-3", sessionId: "s-other", title: "Other's exploration", href: "/sessions/s-other", scope: { kind: "product", id: "other" }, plans: [{ id: "p1", title: "Other's plan" }], designs: [] },
        { ref: "FIX-3", sessionId: "s-fix", title: "fixture's exploration", href: "/sessions/s-fix", scope: { kind: "product", id: "fixture" }, plans: [{ id: "p2", title: "Fixture plan" }], designs: [] },
      ],
      place: NO_PLACE,
    } as unknown as ProductEpic;
    const cut = await epicFor(epic, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.members).toEqual({ open: ["OTH-1"], closed: [] });
    expect(cut.hiddenTodos).toBe(2);
    expect(cut.drawnBy[0]).toMatchObject({ ref: "OTH-3", plans: [{ title: "Other's plan" }] });
    expect(cut.drawnBy[1]).toMatchObject({ hidden: true, plans: [], designs: [] });
  });

  // AFK-1773: the epic's one Place, read on the server, cut as a row's is.
  it("cuts an epic's Place to the members and needs the reader can see", async () => {
    const epic = {
      ref: "OTH-9",
      members: { open: ["OTH-1", "FIX-1"], closed: [] },
      createdBy: null,
      todos: [{ ...yieldRow("OTH-1", "other"), todo: { ref: "OTH-1", id: "id-OTH-1", state: "open", onActivityAt: null, icedAt: null, surfacesOn: null } }, { ...yieldRow("FIX-1", "fixture"), todo: { ref: "FIX-1", id: "id-FIX-1", state: "open", onActivityAt: null, icedAt: null, surfacesOn: null } }],
      drawnBy: [],
      place: {
        count: 2,
        steps: [
          { ref: "OTH-1", with: ["OTH-2", "FIX-7"] },
          { ref: "FIX-1", with: [] },
        ],
        extra: [need("OTH-2", "other"), need("FIX-7", "fixture")],
        blockedBy: [],
      },
    } as unknown as ProductEpic;
    const cut = await epicFor(epic, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.place.count).toBe(1);
    expect(cut.place.steps).toEqual([{ ref: "OTH-1", with: ["OTH-2"] }]);
    expect(cut.place.extra.map((n) => n.hidden ?? false)).toEqual([false, true]);
  });

  it("counts what an exploration made on products the reader can't see", async () => {
    const details = {
      created: [{ id: "fixture", name: "Fixture" }],
      epics: [{ ref: "FIX-2", title: "Fixture epic", productId: "fixture" }],
      todos: [yieldRow("FIX-1", "fixture"), yieldRow("OTH-1", "other")],
      // Its yield by epic (AFK-1592): the epic it made, one on Fixture it only
      // filed into, and one Tom sees.
      groups: [
        { epic: { ref: "FIX-2", title: "Fixture epic", productId: "fixture" }, created: true, filed: [] },
        { epic: { ref: "FIX-5", title: "Fixture's other epic", productId: "fixture" }, created: false, filed: ["FIX-1"] },
        { epic: { ref: "OTH-9", title: "Other epic", productId: "other" }, created: false, filed: ["OTH-1"] },
      ],
      documents: [],
      designs: [],
      trust: [],
      spend: null,
    } as unknown as ExplorationDetails;
    const cut = await detailsFor(details, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.groups.map((g) => g.epic.ref)).toEqual(["OTH-9"]);
    expect(cut.hidden).toEqual({ created: 1, epics: 2, todos: 1 });
  });

  it("keeps an Inbox item's unblocks and behind as counts", async () => {
    const item = { key: "ask:1", unblocks: [need("OTH-1", "other")], behind: 1 } as unknown as InboxItem;
    const [cut] = await inboxItemsFor([item], tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.unblocks).toHaveLength(1);
    expect(cut.behind).toBe(1);
  });

  /* A wait in those rows (AFK-1269): a Do on Other waiting on Fixture's work. */
  const onFixture: TodoWait = { kind: "todo", todoId: "id-FIX-1", ref: "FIX-1" };
  const onOther: TodoWait = { kind: "todo", todoId: "id-OTH-2", ref: "OTH-2" };
  const fromFixture: TodoWait = { kind: "session", name: "fixture/do/FIX-2" };
  const askedFixture: TodoWait = { kind: "origin", sessionId: "s-fix", name: "fixture/explore/FIX-3" };

  it("cuts a wait on work the reader can't see in an epic's members", async () => {
    const epic = {
      ref: "OTH-9",
      members: { open: ["OTH-1", "OTH-3"], closed: [] },
      createdBy: null,
      todos: [yieldRow("OTH-1", "other", onFixture), yieldRow("OTH-3", "other", onOther)],
      drawnBy: [],
      place: NO_PLACE,
    } as unknown as ProductEpic;
    const cut = await epicFor(epic, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.todos[0].todo.waitOn).toMatchObject({ kind: "todo", ref: "work on a product you can't see" });
    expect(cut.todos[1].todo.waitOn).toEqual(onOther);
    // Someone who reads everything is sent what they were.
    expect(await epicFor(epic, EVERYTHING)).toBe(epic);
  });

  it("cuts a cut wait's why with it, and keeps a seen one's (AFK-1455)", async () => {
    const epic = {
      ref: "OTH-9",
      members: { open: ["OTH-1", "OTH-3", "OTH-5"], closed: [] },
      createdBy: null,
      todos: [
        yieldRow("OTH-1", "other", onFixture, "waiting for FIX-1 to land"),
        yieldRow("OTH-3", "other", askedFixture, "fixture/explore/FIX-3's answer to: Scope"),
        yieldRow("OTH-5", "other", onOther, "waiting for OTH-2 to land"),
      ],
      drawnBy: [],
      place: NO_PLACE,
    } as unknown as ProductEpic;
    const cut = await epicFor(epic, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.todos[0].todo).toMatchObject({ restWhy: null });
    expect(cut.todos[1].todo).toMatchObject({ restWhy: null });
    expect(cut.todos[2].todo).toMatchObject({ waitOn: onOther, restWhy: "waiting for OTH-2 to land" });
    expect(await epicFor(epic, EVERYTHING)).toBe(epic);
  });

  it("leaves a delivery wait's carrier unnamed where the reader can't see it (AFK-1724)", async () => {
    const { waitLabel } = await import("./wait-kinds");
    const release = { kind: "delivery", target: "prd", repo: "infra", commit: "a".repeat(40) } as const;
    const byFixture: TodoWait = { ...release, by: "FIX-1" };
    const byOther: TodoWait = { ...release, by: "OTH-2" };
    const epic = {
      ref: "OTH-9",
      members: { open: ["OTH-1", "OTH-3"], closed: [] },
      createdBy: null,
      todos: [yieldRow("OTH-1", "other", byFixture, "waiting for FIX-1 to deliver prd"), yieldRow("OTH-3", "other", byOther, "waiting for OTH-2")],
      drawnBy: [],
      place: NO_PLACE,
    } as unknown as ProductEpic;
    const cut = await epicFor(epic, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.todos[0].todo).toMatchObject({ waitOn: release, restWhy: null });
    expect(waitLabel(cut.todos[0].todo.waitOn!)).toBe(`prd carrying infra ${"a".repeat(7)}`);
    expect(cut.todos[1].todo).toMatchObject({ waitOn: byOther, restWhy: "waiting for OTH-2" });
    expect(await epicFor(epic, EVERYTHING)).toBe(epic);
  });

  it("cuts a wait on a session the reader can't see in an exploration's todos", async () => {
    const details = {
      created: [],
      epics: [],
      todos: [yieldRow("OTH-1", "other", fromFixture), yieldRow("OTH-3", "other", askedFixture)],
      groups: [],
      documents: [],
      designs: [],
      trust: [],
      spend: null,
    } as unknown as ExplorationDetails;
    const cut = await detailsFor(details, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.todos[0].todo.waitOn).toEqual({ kind: "session", name: "a session on a product you can't see" });
    expect(cut.todos[1].todo.waitOn).toEqual({ kind: "origin", sessionId: "", name: "a session on a product you can't see" });
    expect(cut.hidden).toBeUndefined();
  });

  /* What a Backlog todo can wait on, on a parked Do (AFK-2247): a check or a written condition names what its own product holds. */
  const vault: TodoWait = { kind: "check", check: { kind: "key_vault_secret", vault: "kv-fixture", secret: "fixture-stripe-key" }, recheckOn: "2026-11-02" };
  const credential: TodoWait = { kind: "check", check: { kind: "credential", scope: "client", name: "FIXTURE_GOOGLE_KEY" } };
  const written: TodoWait = { kind: "written", condition: "Fixture's quota is raised by Google", recheckOn: "2026-11-02" };
  const ownRow = (ref: string, productId: string, waitOn: TodoWait, restWhy: string) => ({
    ...yieldRow(ref, productId, waitOn, restWhy),
    todo: { ref, id: `id-${ref}`, productId, waitOn, restWhy },
  });
  const OWN_SECRETS = ["kv-fixture", "fixture-stripe-key", "FIXTURE_GOOGLE_KEY", "quota", "2026-11-02"];

  for (const [kind, wait, said] of [
    ["a Key Vault check", vault, { kind: "check", check: { kind: "credential", scope: "product", name: "" } }],
    ["a credential check", credential, { kind: "check", check: { kind: "credential", scope: "product", name: "" } }],
    ["a written condition", written, { kind: "written", condition: "a written condition" }],
  ] as const) {
    it(`cuts ${kind} on a product the reader can't see to its kind, and its why with it`, async () => {
      const details = {
        created: [],
        epics: [],
        todos: [ownRow("FIX-7", "fixture", wait, "waiting on fixture-stripe-key and the quota"), ownRow("OTH-7", "other", wait, "waiting on it")],
        groups: [],
        documents: [],
        designs: [],
        trust: [],
        spend: null,
      } as unknown as ExplorationDetails;
      const cut = await detailsFor(details, tom);
      // A row on a product the reader can't see drops out to a count, wait and all.
      expect(cut.todos.find((t) => t.todo.ref === "FIX-7")).toBeUndefined();
      expect(cut.hidden).toMatchObject({ todos: 1 });
      // Where a row on a seen product carries one (an epic's member homed elsewhere), its wait says only its kind.
      const [row] = (await epicFor({ ref: "OTH-9", members: { open: ["FIX-7"], closed: [] }, createdBy: null, todos: [{ ...ownRow("FIX-7", "fixture", wait, "waiting on fixture-stripe-key"), product: { id: "other", name: "Other" } }], drawnBy: [], place: NO_PLACE } as unknown as ProductEpic, tom)).todos;
      expect(row.todo.waitOn).toEqual(said);
      expect(row.todo).toMatchObject({ restWhy: null });
      expect(OWN_SECRETS.filter((x) => JSON.stringify(row).includes(x))).toEqual([]);
      // Its own product's reader sees it whole.
      expect(cut.todos.find((t) => t.todo.ref === "OTH-7")!.todo).toMatchObject({ waitOn: wait, restWhy: "waiting on it" });
      expect(await detailsFor(details, EVERYTHING)).toBe(details);
    });
  }

  it("cuts a check or written wait on an Inbox ask of a product the reader can't see, and says it as its kind", async () => {
    const { waitLabel } = await import("./wait-kinds");
    for (const [wait, label] of [[vault, "a credential check"], [credential, "a credential check"], [written, "a written condition"]] as const) {
      const ask = {
        todo: { ref: "FIX-8", id: "id-FIX-8", productId: "fixture", waitOn: wait, restWhy: "waiting on fixture-stripe-key" },
        product: { id: "other", name: "Other" },
        filedBy: null,
        epic: null,
        needs: { needs: [], neededBy: [] },
        placing: { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false },
      };
      const [cut] = await inboxItemsFor([{ key: "ask:8", unblocks: [], behind: 0, ask } as unknown as InboxItem], tom);
      expect(OWN_SECRETS.filter((x) => JSON.stringify(cut.ask!.todo).includes(x))).toEqual([]);
      expect(waitLabel(cut.ask!.todo.waitOn!)).toBe(label);
    }
  });

  it("passes an install and Colima's restart as they are: afk's commit is published, and a restart names nothing", async () => {
    for (const wait of [{ kind: "install", commit: "0123456789abcdef0123456789abcdef01234567" }, { kind: "colima_restart", after: "2026-10-23T20:00:00.000Z" }] as TodoWait[]) {
      const ask = {
        todo: { ref: "FIX-9", id: "id-FIX-9", productId: "fixture", waitOn: wait, restWhy: "the install" },
        product: { id: "other", name: "Other" },
        filedBy: null,
        epic: null,
        needs: { needs: [], neededBy: [] },
        placing: { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false },
      };
      const [cut] = await inboxItemsFor([{ key: "ask:9", unblocks: [], behind: 0, ask } as unknown as InboxItem], tom);
      expect(cut.ask!.todo.waitOn).toEqual(wait);
    }
  });

  it("passes a landing wait's repo and branch, and cuts what its Do hears of a failed check outside its product (AFK-2290)", async () => {
    const wait: TodoWait = { kind: "landing", landingId: "l-1", repo: "fixture-app", branch: "fix-thing", outcome: "failed", said: "suite failed: FIXTURE_GOOGLE_KEY=abc in the output" };
    const ask = {
      todo: { ref: "FIX-10", id: "id-FIX-10", productId: "fixture", waitOn: wait, restWhy: "its landing" },
      product: { id: "other", name: "Other" },
      filedBy: null,
      epic: null,
      needs: { needs: [], neededBy: [] },
      placing: { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false },
    };
    const [cut] = await inboxItemsFor([{ key: "ask:10", unblocks: [], behind: 0, ask } as unknown as InboxItem], tom);
    expect(cut.ask!.todo.waitOn).toEqual({ kind: "landing", landingId: "l-1", repo: "fixture-app", branch: "fix-thing", outcome: "failed" });
    // Its own product's reader hears it whole.
    const [own] = await inboxItemsFor([{ key: "ask:10", unblocks: [], behind: 0, ask: { ...ask, todo: { ...ask.todo, productId: "other" } } } as unknown as InboxItem], tom);
    expect(own.ask!.todo.waitOn).toEqual(wait);
  });

  it("cuts an Inbox ask's wait", async () => {
    const ask = {
      todo: { ref: "OTH-4", id: "id-OTH-4", waitOn: onFixture, restWhy: "waiting for FIX-1 to land" },
      product: { id: "other", name: "Other" },
      filedBy: null,
      epic: null,
      needs: { needs: [], neededBy: [] },
      placing: { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false },
    };
    const item = { key: "ask:2", unblocks: [], behind: 0, ask } as unknown as InboxItem;
    const [cut] = await inboxItemsFor([item], tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.ask!.todo.waitOn).toMatchObject({ kind: "todo", ref: "work on a product you can't see" });
    expect(cut.ask!.todo.waitOn).not.toMatchObject({ todoId: "id-FIX-1" });
    expect(await inboxItemsFor([item], EVERYTHING)).toEqual([item]);
  });

  it("passes a lean ask's raising as it is, which names no work to cut (AFK-2116)", async () => {
    const lean = { key: "ask:3", unblocks: [], behind: 0, ask: { raisedAt: "2026-10-25T20:00:00.000Z" } } as unknown as InboxItem;
    const [cut] = await inboxItemsFor([lean], tom);
    expect(cut.ask).toEqual({ raisedAt: "2026-10-25T20:00:00.000Z" });
  });
});

describe("the words in place", () => {
  it("says one and many", () => {
    expect(hiddenLine(1)).toBe("1 item on a product you can't see");
    expect(hiddenLine(3, ["member", "members"])).toBe("3 members on products you can't see");
  });
});

/*
 * Every wait kind says what it hides (AFK-2033): `waitsFor` is one
 * exhaustive switch, and this table is typed over every kind, so a kind
 * added to `TodoWait` fails the typecheck here as it does there. Each row
 * is a wait on a todo of Fixture's, a product Tom can't see, naming
 * Fixture's work or Fixture's own things where its kind can, and what Tom
 * is sent of it; Fixture's own reader is sent it whole.
 */
const SHA = "0123456789abcdef0123456789abcdef01234567";
const EVERY_KIND: { [K in TodoWaitKind]: { wait: WaitOf<K>; tom: TodoWait } } = {
  todo: { wait: { kind: "todo", todoId: "id-FIX-1", ref: "FIX-1" }, tom: { kind: "todo", todoId: expect.stringMatching(/^hidden:/) as unknown as string, ref: "work on a product you can't see" } },
  session: { wait: { kind: "session", name: "fixture/do/FIX-1" }, tom: { kind: "session", name: "a session on a product you can't see" } },
  origin: { wait: { kind: "origin", sessionId: "s-fix", name: "fixture/explore/FIX-3" }, tom: { kind: "origin", sessionId: "", name: "a session on a product you can't see" } },
  delivery: { wait: { kind: "delivery", target: "prd", repo: "infra", commit: SHA, by: "FIX-1" }, tom: { kind: "delivery", target: "prd", repo: "infra", commit: SHA } },
  health: { wait: { kind: "health", url: "https://stg.fixture.example/health", commit: SHA, impossible: "stg.fixture.example never answered" }, tom: { kind: "health", url: "a tier on a product you can't see", commit: SHA } },
  check: { wait: { kind: "check", check: { kind: "key_vault_secret", vault: "kv-fixture", secret: "fixture-stripe-key" } }, tom: { kind: "check", check: { kind: "credential", scope: "product", name: "" } } },
  written: { wait: { kind: "written", condition: "Fixture's quota is raised" }, tom: { kind: "written", condition: "a written condition" } },
  occurrence: {
    wait: { kind: "occurrence", occurrence: { on: "judgement", target: "prd", state: "refused", words: "Fixture's rollback" }, after: "2026-11-29T10:00:00.000Z" },
    tom: { kind: "occurrence", occurrence: { on: "judgement", target: "", state: "refused" }, after: "2026-11-29T10:00:00.000Z" },
  },
  landing: { wait: { kind: "landing", landingId: "l-1", repo: "app", branch: "b", outcome: "failed", said: "Fixture's suite failed" }, tom: { kind: "landing", landingId: "l-1", repo: "app", branch: "b", outcome: "failed" } },
  accepted: { wait: { kind: "accepted", repo: "app", branch: "b", head: "0123456", outcome: "needs_you", lines: ["AFK-1 was redirected at step 2"] }, tom: { kind: "accepted", repo: "app", branch: "b", head: "0123456", outcome: "needs_you" } },
  room: { wait: { kind: "room", cellId: "cell-1", holder: "session:s1", since: "2026-11-16T15:00:00.000Z", need: 5 }, tom: { kind: "room", cellId: "", holder: "", since: "2026-11-16T15:00:00.000Z", need: 5 } },
  copy: { wait: { kind: "copy", group: "afk-tw-fix-1-kind", name: "kind", state: "queued", place: 2 }, tom: { kind: "copy", group: "", name: "kind", state: "queued", place: 2 } },
  verify: { wait: { kind: "verify", verificationId: "v-1", repo: "app", branch: "b", round: 2, outcome: "sent_back", said: "F1: Fixture's checkout leaks" }, tom: { kind: "verify", verificationId: "v-1", repo: "app", branch: "b", round: 2, outcome: "sent_back" } },
  guardrail: { wait: { kind: "guardrail", holdId: "h-1", amendment: { ref: "FIX-2", title: "FIX-2's title" } }, tom: { kind: "guardrail", holdId: "" } },
  sitting: { wait: { kind: "sitting" }, tom: { kind: "sitting" } },
  card: { wait: { kind: "card" }, tom: { kind: "card" } },
  role: { wait: { kind: "role", role: "ops manager" }, tom: { kind: "role", role: "ops manager" } },
  install: { wait: { kind: "install", commit: SHA }, tom: { kind: "install", commit: SHA } },
  colima_restart: { wait: { kind: "colima_restart", after: "2026-10-23T20:00:00.000Z" }, tom: { kind: "colima_restart", after: "2026-10-23T20:00:00.000Z" } },
  needs: { wait: { kind: "needs" }, tom: { kind: "needs" } },
  verdicts: { wait: { kind: "verdicts", repo: "app", through: SHA, roles: [] }, tom: { kind: "verdicts", repo: "app", through: SHA, roles: [] } },
};

describe("a wait of every kind (AFK-2033)", () => {
  it("has a row for every kind", () => {
    expect(Object.keys(EVERY_KIND).sort()).toEqual([...TODO_WAIT_KINDS].sort());
  });

  for (const kind of TODO_WAIT_KINDS) {
    const { wait, tom: said } = EVERY_KIND[kind];
    it(`says of a ${kind} wait on work Tom can't see only what it may, and drops its why where it cuts`, async () => {
      // An epic's member homed on Fixture, on a page Tom reads: the row he is sent, wait and all.
      const todo = { ref: "FIX-7", id: "id-FIX-7", productId: "fixture", waitOn: wait as TodoWait, restWhy: "waiting on FIX-1 and fixture-stripe-key" };
      const cut = (await waitsFor([todo], tom))(todo);
      expect(cut.waitOn).toEqual(said);
      expect(cut.restWhy).toBe(JSON.stringify(said) === JSON.stringify(wait) ? todo.restWhy : null);
      expect(leaks(cut.waitOn)).toEqual([]);
      // Fixture's own reader is sent it whole.
      const fixtureReader: Sight = { all: null, clients: {}, products: { fixture: "viewer" } };
      expect((await waitsFor([todo], fixtureReader))(todo)).toBe(todo);
      expect((await waitsFor([todo], EVERYTHING))(todo)).toBe(todo);
    });
  }

  it("blanks a route occurrence's route and method outside its product (AFK-11768)", async () => {
    // The route is free text a session writes, so it can carry Fixture's words.
    const wait: TodoWait = { kind: "occurrence", occurrence: { on: "route", route: "/fixture/stripe-keys", method: "POST" }, after: "2026-11-29T10:00:00.000Z" };
    const todo = { ref: "FIX-7", id: "id-FIX-7", productId: "fixture", waitOn: wait, restWhy: "a look at Fixture's key page" };
    const cut = (await waitsFor([todo], tom))(todo);
    expect(cut.waitOn).toEqual({ kind: "occurrence", occurrence: { on: "route", route: "" }, after: "2026-11-29T10:00:00.000Z" });
    expect(cut.restWhy).toBeNull();
    const fixtureReader: Sight = { all: null, clients: {}, products: { fixture: "viewer" } };
    expect((await waitsFor([todo], fixtureReader))(todo)).toBe(todo);
  });

  it("keeps only the kind of a wait a later release wrote, outside its product", async () => {
    const later = { kind: "a_later_kind", secret: "fixture-stripe-key" } as unknown as TodoWait;
    const todo = { ref: "FIX-7", id: "id-FIX-7", productId: "fixture", waitOn: later, restWhy: "fixture-stripe-key" };
    expect((await waitsFor([todo], tom))(todo)).toEqual({ ...todo, waitOn: { kind: "a_later_kind" }, restWhy: null });
    expect((await waitsFor([{ ...todo, productId: "other" }], tom))({ ...todo, productId: "other" }).waitOn).toBe(later);
  });
});

describe("a row's reading and its wait, cut together (AFK-2033)", () => {
  it("cuts both halves of every row, as Activity's cards read them", async () => {
    const byFixture: TodoWait = { kind: "delivery", target: "prd", repo: "infra", commit: SHA, by: "FIX-1" };
    const row = {
      todo: { ref: "OTH-1", id: "id-OTH-1", productId: "other", waitOn: byFixture, restWhy: "waiting for FIX-1 to deliver prd" },
      product: { id: "other", name: "Other" },
      filedBy: { ref: "FIX-3", todoRef: null, sessionId: "s-fix", title: "fixture's exploration", href: "/sessions/s-fix", scope: { kind: "product", id: "fixture" } },
      epic: { ref: "FIX-2", title: "Fixture epic", productId: "fixture" },
      needs: { needs: [need("FIX-1", "fixture")], neededBy: [] },
      placing: { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false },
    } as unknown as TodoReadingRow;
    const [cut] = await todoRowsFor([row], tom, readingFor);
    expect(leaks(cut)).toEqual([]);
    expect(cut.todo).toMatchObject({ waitOn: { kind: "delivery", target: "prd" }, restWhy: null });
    expect(cut.epic).toBeNull();
    expect(await todoRowsFor([row], EVERYTHING, readingFor)).toEqual([row]);
  });
});

describe("a Place row named by work elsewhere (AFK-2033)", () => {
  const epicRow = { key: "epic:e-fix", name: "FIX-2 Fixture epic", ref: "FIX-2", state: "placed" as const, place: 1, owner: { kind: "product" as const, id: "fixture" } };
  const milestoneRow = { key: "milestone:id-FIX-4", name: "FIX-4 Fixture's launch", ref: "FIX-4", state: "placed" as const, place: 2, owner: { kind: "product" as const, id: "fixture" } };

  it("says only what kind of row it is, under an opaque key, where the reader can't see its epic or milestone", () => {
    const cut = [rowFor(epicRow, tom), rowFor(milestoneRow, tom)];
    expect(leaks(cut)).toEqual([]);
    expect(JSON.stringify(cut)).not.toMatch(/e-fix|FIX-4|launch|fixture/);
    expect(cut[0]).toMatchObject({ name: "An epic on a product you can't see", state: "placed", place: 1 });
    expect(cut[0].key).toMatch(/^hidden:/);
    expect(cut[1]).toMatchObject({ name: "A milestone on a product you can't see", place: 2 });
    // Its ref names what its name hid (AFK-13320).
    expect(cut.map((r) => "ref" in r)).toEqual([false, false]);
  });

  it("keeps a row whose epic the reader sees, and one named by nothing elsewhere, as it is but for its owner", () => {
    const fixtureReader: Sight = { all: null, clients: {}, products: { fixture: "viewer" } };
    const { owner: _owner, ...seen } = epicRow;
    expect(rowFor(epicRow, fixtureReader)).toEqual(seen);
    expect(rowFor(epicRow, fixtureReader).ref).toBe("FIX-2");
    const own = { key: "todo:t-1", name: "OTH-1, filed by hand", ref: "OTH-1", state: "placed" as const, place: 3 };
    expect(rowFor(own, tom)).toBe(own);
  });

  it("cuts the row on a todo's pane and the Todos tab's placing", async () => {
    const reading = {
      todo: { ref: "OTH-1", id: "id-OTH-1", productId: "other", waitOn: null, restWhy: null },
      product: { id: "other", name: "Other" },
      filedBy: null,
      epic: { ref: "FIX-2", title: "Fixture epic", productId: "fixture" },
      needs: { needs: [], neededBy: [] },
      placing: { row: epicRow, queued: true, stopped: false, marks: [], blockedBy: [], stalled: false },
    } as unknown as TodoReadingRow;
    const [pane] = await todoRowsFor([reading], tom, readingFor);
    expect(leaks(pane)).toEqual([]);
    expect(pane.placing.row!.name).toBe("An epic on a product you can't see");
    const maps = mapsFor({ todoSessions: {}, todoNeeds: {}, todoEpic: {}, todoPlacing: { "OTH-1": { row: epicRow, queued: true, stopped: false, stalled: false } } } as unknown as ProductTodoMaps, tom);
    expect(leaks(maps)).toEqual([]);
    expect(maps.todoPlacing["OTH-1"].row!.key).toMatch(/^hidden:/);
  });
});

describe("an exploration's row (AFK-2033)", () => {
  const row = {
    where: { id: "other", name: "Other", altitude: "product" },
    filed: ["OTH-5", "FIX-5"],
    epics: ["FIX-2"],
    created: [{ id: "fixture", name: "Fixture" }],
    elsewhere: { "FIX-5": "fixture", "FIX-2": "fixture" },
    wake: { kind: "question", ref: "FIX-1", on: { kind: "product", id: "fixture" }, at: "2026-10-30T04:00:00.000Z" },
    wokenBy: { kind: "message", ref: "FIX-3", from: "fixture/explore/FIX-3", on: { kind: "product", id: "fixture" }, at: "2026-10-30T04:00:00.000Z" },
  } as unknown as Exploration;

  it("keeps only what it made and was woken by on products the reader sees, and drops what it decided by", async () => {
    const { wakeLine } = await import("./domain/activity");
    const cut = explorationFor(row, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut).toMatchObject({ filed: ["OTH-5"], epics: [], created: [] });
    expect(cut.elsewhere).toBeUndefined();
    expect(wakeLine(cut.wake!)).toBe("Answering a question from a Do");
    expect(wakeLine(cut.wokenBy!)).toBe("Reading a message from a Do");
  });

  it("keeps a wake the reader can see, and reads a client's exploration's refs by their own products", () => {
    const fixtureReader: Sight = { all: null, clients: {}, products: { fixture: "viewer", other: "viewer" } };
    const cut = explorationFor(row, fixtureReader);
    expect(cut).toMatchObject({ filed: ["OTH-5", "FIX-5"], epics: ["FIX-2"], wake: { ref: "FIX-1" } });
    expect(cut.wake).not.toHaveProperty("on");
    const atClient = { ...row, where: { id: "c-1", name: "A client", altitude: "client" }, filed: ["FIX-5", "OTH-6"], elsewhere: { "FIX-5": "fixture", "OTH-6": "other" } } as unknown as Exploration;
    expect(explorationFor(atClient, tom).filed).toEqual(["OTH-6"]);
    expect(explorationFor(row, EVERYTHING)).toBe(row);
  });

  it("keeps in a details block only the refs its cut rows keep", async () => {
    const details = {
      created: [],
      epics: [],
      todos: [
        { todo: { ref: "OTH-1", id: "id-OTH-1", waitOn: null }, product: { id: "other", name: "Other" }, needs: [], placing: { row: null } },
        { todo: { ref: "FIX-1", id: "id-FIX-1", waitOn: null }, product: { id: "fixture", name: "Fixture" }, needs: [], placing: { row: null } },
      ],
      groups: [{ epic: { ref: "OTH-9", title: "Other epic", productId: "other" }, progress: {}, created: true, filed: ["OTH-1", "FIX-1"] }],
      documents: [],
      designs: [],
      trust: [],
      spend: null,
    } as unknown as ExplorationDetails;
    const cut = await detailsFor(details, tom);
    expect(leaks(cut)).toEqual([]);
    expect(cut.groups[0].filed).toEqual(["OTH-1"]);
  });
});

/* AFK-3594: Place's menu names an item through rowFor's one decider, an epic and a milestone each in its own words, and reads its opaque key back. */
describe("placeMenuItemFor", () => {
  const member: Sight = { all: null, clients: {}, products: { here: "member" } };
  const elsewhere = { kind: "product" as const, id: "there" };

  it("cuts an epic and a milestone on a product the reader can't see, each in its words, under an opaque key it reads back", () => {
    const epic = placeMenuItemFor({ key: "epic:e1", kind: "epic", ref: "AFK-1", title: "Their epic" }, elsewhere, member);
    const milestone = placeMenuItemFor({ key: "milestone:m1", kind: "milestone", ref: "AFK-2", title: "Their milestone" }, elsewhere, member);
    expect(epic).toEqual({ key: expect.stringMatching(/^hidden:/), kind: "epic", ref: null, title: "An epic on a product you can't see" });
    expect(milestone).toEqual({ key: expect.stringMatching(/^hidden:/), kind: "milestone", ref: null, title: "A milestone on a product you can't see" });
    expect(unhiddenKey(epic.key, ["epic:e0", "epic:e1"])).toBe("epic:e1");
    expect(unhiddenKey("hidden:nothing", ["epic:e1"])).toBeNull();
    expect(unhiddenKey("epic:e9", ["epic:e1"])).toBe("epic:e9");
  });

  it("leaves an item of this product, or one the reader sees, as it is", () => {
    const item = { key: "epic:e1", kind: "epic", ref: "AFK-1", title: "Docs" };
    expect(placeMenuItemFor(item, undefined, member)).toBe(item);
    expect(placeMenuItemFor(item, elsewhere, EVERYTHING)).toBe(item);
  });
});

/* AFK-14634: a need's bare ref in an incident's wait line or a held card's heldBy, said as read_todo's needs say it. */
describe("need refs a line prints bare", () => {
  const needs = [{ ref: "FIX-1", productId: "fixture" }, { ref: "OTH-1", productId: "other" }];
  const sees = (productId: string) => productId === "fixture";

  it("names a need only where the reader sees its product, and fails closed on a ref no row names", () => {
    expect(needRefsFor(["FIX-1", "OTH-1", "FIX-9"], needs, sees)).toEqual(["FIX-1", HIDDEN_TODO, HIDDEN_TODO]);
    expect(needRefsFor(["FIX-1", "OTH-1"], needs, () => true)).toEqual(["FIX-1", "OTH-1"]);
    expect(needRefsFor(["FIX-9"], needs, () => true)).toEqual([HIDDEN_TODO]);
  });

  it("reads back the line standingWait writes, and cuts only a needs wait", () => {
    const todo = { state: "open" as const, stoppedAt: null, stoppedBy: null, icedAt: null, surfacesOn: null, hold: null, awaits: null };
    const wait = standingWait(todo, needs)!;
    expect(needsLineRefs(wait.line)).toEqual(["FIX-1", "OTH-1"]);
    expect(incidentWaitFor(wait, needs, sees)).toEqual({ kind: "needs", line: needsLine(["FIX-1", HIDDEN_TODO]) });
    expect(incidentWaitFor(wait, needs, () => true)).toEqual(wait);
    const slots = { kind: "slots", line: "all 2 of OTH-1's slots are in use" };
    expect(incidentWaitFor(slots, needs, sees)).toBe(slots);
  });

  it("says a needs line it can't read back as naming nothing it could leak", () => {
    expect(incidentWaitFor({ kind: "needs", line: "OTH-1 first" }, needs, sees).line).toBe(needsLine([HIDDEN_TODO]));
  });
});
