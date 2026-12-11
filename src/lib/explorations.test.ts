import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { createProduct, setProductRole, setProductStatus, setTodoIced, setTodoOwner } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, lastEventAtBySession, setSessionCliId, setSessionPresence, setSessionTitle } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { vi } from "vitest";
import { CONVERSATION_KEPT_DAYS, explorationPlace, explorationResumability, type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import {
  ENDED_PAGE,
  explorationPlaces,
  endEndedExploration,
  explorationsPage,
  listExplorations,
  listRoleSessions,
  listRolesSessions,
  orderExplorations,
  sessionRow,
} from "@/lib/explorations";
import { countExplorationsWaiting } from "@/lib/explorations-waiting";
import { liveSessions } from "@/lib/live-sessions";
import { liveStatus } from "@/lib/live-status";
import { ROLE_JOBS, type RoleJob } from "@/lib/domain/jobs";
import { pagedSessions, SESSION_PAGE } from "@/lib/session-pages";
import { recordTurnSpend } from "@/lib/store/bound/spend";
import { measure } from "@/lib/statement-budget";
import { deferQuestion } from "@/lib/store/bound/deferred-questions";
import { storedCardCounts } from "@/lib/deferred-questions";

/** This product's rows, out of the one list every product's are now in. */
async function forProduct(productId: string, openId?: string) {
  return (await listExplorations(openId)).filter(
    (e) => e.where.altitude === "product" && e.where.id === productId,
  );
}

async function forClient(clientId: string) {
  return (await listExplorations()).filter(
    (e) => e.where.altitude === "client" && e.where.id === clientId,
  );
}

describe("an exploration's row", () => {
  /* AFK-175: the row carries the prompt whole, so a session that has named
     itself can still show what it was asked. */
  it("carries the prompt beside a name the session gave itself", async () => {
    const product = await createProduct(`Named ${Math.random().toString(36).slice(2)}`);
    const session = await createSession("product", product.id, "Why do yielding explorations feel …");
    await appendSessionEvent(session.id, "user_input", {
      text: "Why do yielding explorations feel like a square peg?",
    });
    await setSessionTitle(session.id, "Explorations as containers");

    expect(await forProduct(product.id)).toMatchObject([
      {
        id: session.id,
        title: "Explorations as containers",
        prompt: "Why do yielding explorations feel like a square peg?",
      },
    ]);
  });

  it("carries no prompt where no typed turn was stored", async () => {
    const client = await createClient(`Named ${Math.random().toString(36).slice(2)}`);
    await createSession("client", client.id, "What is a preamble?");
    expect(await forClient(client.id)).toMatchObject([{ prompt: null }]);
  });
});

/**
 * AFK-380, AFK-701: a standing role's sessions are not explorations. The
 * product manager's left first; every role's leaves now, since each has its
 * own tab on the product page — even one linked by `openId`, which the
 * screen sends on to that tab.
 */
describe("role sessions", () => {
  it("are excluded from the list, every role's", async () => {
    const product = await createProduct(`Managed ${Math.random().toString(36).slice(2)}`);
    const roles = ["product_manager", "ux_manager", "tech_lead", "ops_manager"] as const;
    const ids: string[] = [];
    for (const role of roles) {
      await setProductRole(product.id, role, true);
      ids.push((await createSession("product", product.id, "A wake", role)).id);
    }
    const exploration = await createSession("product", product.id, "Explore");

    const rows = (await forProduct(product.id)).map((e) => e.id);
    for (const id of ids) expect(rows).not.toContain(id);
    expect(rows).toContain(exploration.id);
  });

  it("stay excluded even when linked by openId", async () => {
    const product = await createProduct(`Managed ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "ops_manager", true);
    const ops = await createSession("product", product.id, "Readiness check", "ops_manager");

    expect((await listExplorations(ops.id)).map((e) => e.id)).not.toContain(ops.id);
  });
});

/* AFK-701: a role tab lists its own role's sessions, newest first. */
describe("listRoleSessions", () => {
  it("lists one role's sessions on one product, newest first", async () => {
    const product = await createProduct(`Roles ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "ops_manager", true);
    const first = await createSession("product", product.id, "First wake", "ops_manager");
    await new Promise((r) => setTimeout(r, 5));
    const second = await createSession("product", product.id, "Second wake", "ops_manager");
    await createSession("product", product.id, "Tech lead wake", "tech_lead");
    await createSession("product", product.id, "Explore");

    expect((await listRoleSessions(product.id, "ops_manager")).sessions.map((s) => s.id)).toEqual([
      second.id,
      first.id,
    ]);
  });
});

/*
 * AFK-3825: a role's page lists every role's sessions with one `assemble`
 * over all their rows, split back by id, so a look's statements grow with
 * the roles switched on only by each role's page read.
 */
describe("listRolesSessions", () => {
  /** A product with every role on, each role's sessions carrying a prompt, a wake, a routed question, a filed todo and spend. */
  async function rolesBoard(extra: Partial<Record<RoleJob, number>> = {}) {
    const product = await createProduct(`Every role ${Math.random().toString(36).slice(2)}`);
    const asked = await createTodo(product.id, "A todo a role is asked about", BY_HUMAN);
    for (const role of ROLE_JOBS) {
      await setProductRole(product.id, role, true);
      for (let i = 0; i < 3 + (extra[role] ?? 0); i++) {
        const s = await createSession("product", product.id, `${role} wake ${i}`, role);
        await appendSessionEvent(s.id, "user_input", { text: `Wake ${role} ${i}` });
        await appendSessionEvent(s.id, "questions_routed", { todo: asked.ref, looseEnd: i % 2 === 0 });
        await appendSessionEvent(s.id, "turn_woken", { from: `afk/do/${asked.ref}` });
        await createTodo(product.id, `Filed by ${role} ${i}`, { creator: "agent", sessionId: s.id });
        const r = await appendSessionEvent(s.id, "sdk", { type: "result", total_cost_usd: i + 1 });
        await recordTurnSpend({
          accountId: "default",
          sessionId: s.id,
          eventSeq: r.seq,
          at: new Date().toISOString(),
          cumUsd: i + 1,
          cliProcess: `/tmp/cc-socks/${s.id}.sock`,
        });
      }
    }
    return product;
  }

  it("adds at most a seventh role's page read to a look of six", async () => {
    const product = await rolesBoard();
    const six = ROLE_JOBS.filter((r) => r !== "architect");
    // Once first, so what the process keeps for good (each session's first prompt) is read for both looks alike.
    await listRolesSessions(product.id, ROLE_JOBS.map((role) => ({ role })));
    const ofSix = await measure(() => listRolesSessions(product.id, six.map((role) => ({ role }))));
    const ofSeven = await measure(() => listRolesSessions(product.id, ROLE_JOBS.map((role) => ({ role }))));
    const page = await measure(() =>
      pagedSessions({ kind: "role", productId: product.id, job: "architect" }, new URLSearchParams()),
    );
    expect(page.count).toBeGreaterThan(0);
    expect(ofSeven.count - ofSix.count).toBeLessThanOrEqual(page.count);
  });

  /* AFK-10422: each role session's rows are kept, so a look seeks no event. */
  it("reads no event of a role session, each of which has a kept row", async () => {
    const product = await rolesBoard();
    const look = await measure(() => listRolesSessions(product.id, ROLE_JOBS.map((role) => ({ role }))));
    const sent = look.statements.map((text) => text.replace(/\s+/g, " "));
    expect(sent.filter((text) => text.includes("session_events"))).toEqual([]);
    const [ops] = (await listRolesSessions(product.id, [{ role: "ops_manager" }]))[0].sessions;
    expect(ops).toMatchObject({ prompt: expect.any(String), wokenBy: { kind: expect.any(String), ref: expect.any(String) } });
  });

  it("answers every role's page, an older one included, as that page alone answers it", async () => {
    const product = await rolesBoard({ ops_manager: SESSION_PAGE });
    const latest = await listRoleSessions(product.id, "ops_manager");
    expect(latest.more).not.toBeNull();
    const older = new URLSearchParams({ before: latest.more! });
    const pages = ROLE_JOBS.map((role) => ({ role, params: role === "ops_manager" ? older : new URLSearchParams() }));

    const together = await listRolesSessions(product.id, pages);
    for (const [i, { role, params }] of pages.entries()) {
      expect(together[i].sessions.length).toBeGreaterThan(0);
      expect(JSON.stringify(together[i])).toBe(JSON.stringify(await listRoleSessions(product.id, role, params)));
    }
    expect(together[ROLE_JOBS.indexOf("ops_manager")].sessions[0]).toMatchObject({
      prompt: expect.any(String),
      filed: [expect.any(String)],
      spendUsd: expect.any(Number),
      wokenBy: { kind: expect.any(String), ref: expect.any(String) },
    });
  });
});

/* AFK-206: the epics an exploration created are its yield too, named by ref
   before what it filed. */
describe("an exploration's stored cards", () => {
  /* AFK-8839: the list counts only its explorations' cards, and a link's
     row's, by the Inbox's own rule, where it counted every session's. */
  it("are counted for each row as the Inbox counts them, a linked row's included", async () => {
    const product = await createProduct(`Cards ${Math.random().toString(36).slice(2)}`);
    const ask = (sessionId: string, todoId: string | null, batch?: { id: string; index: number }) =>
      deferQuestion({
        productId: product.id,
        todoId,
        sessionId,
        question: "A or B?",
        options: [{ label: "A", recommended: true }, { label: "B" }],
        ...(batch ? { batchId: batch.id, position: batch.index } : {}),
      });
    const one = await createSession("product", product.id, "One card");
    await ask(one.id, null);
    const two = await createSession("product", product.id, "Two cards, and one held behind them");
    await ask(two.id, null);
    await ask(two.id, null, { id: `batch-${two.id}`, index: 0 });
    await ask(two.id, null, { id: `batch-${two.id}`, index: 1 });
    const none = await createSession("product", product.id, "No card");
    const todo = await createTodo(product.id, "A Do's", BY_HUMAN);
    const doer = await createSession("todo", todo.id, "A Do", "do");
    await ask(doer.id, todo.id);
    const shut = await createTodo(product.id, "A Do's, closed", BY_HUMAN);
    const done = await createSession("todo", shut.id, "A Do whose todo closed", "do");
    await ask(done.id, shut.id);
    await setTodoState(BY_PLATFORM, shut.id, "closed");

    const elsewhere = await createProduct(`Cards elsewhere ${Math.random().toString(36).slice(2)}`);

    const inbox = await storedCardCounts();
    const rows = (await explorationsPage({ products: [product.id] })).sessions;
    const asks = new Map(rows.map((r) => [r.id, r.asks]));
    for (const s of [one, two, none]) expect({ id: s.id, asks: asks.get(s.id) }).toEqual({ id: s.id, asks: inbox.get(s.id) ?? 0 });
    expect([asks.get(one.id), asks.get(two.id), asks.get(none.id)]).toEqual([1, 2, 0]);
    expect([inbox.get(doer.id), inbox.get(done.id)]).toEqual([1, undefined]);
    // The page reads its own sessions' rows once, no todo's whole row, and no
    // event of an exploration, each of which has a kept row (AFK-8839).
    const look = await measure(() => explorationsPage({ products: [product.id] }));
    const sent = look.statements.map((text) => text.replace(/\s+/g, " "));
    expect(sent.filter((text) => text.startsWith("SELECT * FROM sessions WHERE id IN"))).toHaveLength(1);
    expect(sent.filter((text) => text.startsWith("SELECT * FROM todos"))).toEqual([]);
    expect(sent.filter((text) => text.includes("session_events"))).toEqual([]);
    // A link's row, outside the filter's scope, is counted too.
    const linked = (await explorationsPage({ products: [elsewhere.id], openId: two.id })).sessions;
    expect(linked.map((r) => [r.id, r.asks])).toEqual([[two.id, 2]]);
  });
});

describe("an exploration's epics", () => {
  it("are read beside what it filed, on the Explorations screen", async () => {
    const product = await createProduct(`With an epic ${++n}`);
    const session = await createSession("product", product.id, "Plan refunds");
    const epic = await createEpic({ productId: product.id, title: "Refunds", creatorSessionId: session.id });
    await createEpic({ productId: product.id, title: "Someone else's" });

    const row = (await forProduct(product.id)).find((e) => e.id === session.id);
    expect(row?.epics).toEqual([epic.ref]);
  });
});

let n = 0;

/* AFK-301: birth order, so a working session's row holds still. */
describe("orderExplorations", () => {
  const row = (id: string, createdAt: string, lastActivityAt = "2026-09-17T12:00:00.000Z") => ({
    id,
    createdAt,
    lastActivityAt,
  });

  it("puts the newest-born first, whatever each has been doing since", () => {
    const ordered = orderExplorations([
      row("born-second", "2026-09-09T12:00:00.000Z", "2026-09-18T12:00:00.000Z"),
      row("born-first", "2026-09-01T12:00:00.000Z", "2026-09-18T11:00:00.000Z"),
      row("born-last", "2026-09-10T12:00:00.000Z", "2026-09-02T12:00:00.000Z"),
    ]);
    expect(ordered.map((r) => r.id)).toEqual(["born-last", "born-second", "born-first"]);
  });

  /* The defect this replaced: two sessions working at once each wrote an event
     per tool call, so every poll found a different one newest and the rows
     leapfrogged. Activity moving now moves nothing. */
  it("leaves the order alone when activity moves under it", () => {
    const rows = [
      row("older", "2026-09-01T12:00:00.000Z", "2026-09-18T12:00:00.001Z"),
      row("newer", "2026-09-09T12:00:00.000Z", "2026-09-18T12:00:00.000Z"),
    ];
    expect(orderExplorations(rows).map((r) => r.id)).toEqual(["newer", "older"]);
    rows[1].lastActivityAt = "2026-09-18T12:00:00.002Z";
    expect(orderExplorations(rows).map((r) => r.id)).toEqual(["newer", "older"]);
  });

  /* One rule for both halves: ending a session does not lift its row to the
     top of Ended, because the column only ever shows one half at a time. */
  it("orders an ended row among the open ones by its birth all the same", () => {
    const ordered = orderExplorations([
      { id: "open-old", status: "running" as SessionStatus, createdAt: "2026-09-01T12:00:00.000Z" },
      { id: "ended-new", status: "ended" as SessionStatus, createdAt: "2026-09-10T12:00:00.000Z" },
    ]);
    expect(ordered.map((r) => r.id)).toEqual(["ended-new", "open-old"]);
  });
});

describe("listExplorations", () => {
  it("yields the todos a session filed and the products it created, and nothing of its neighbours'", async () => {
    const client = await createClient(`Explorer ${++n}`);
    const made = await createSession("client", client.id, "Please create a new product");
    const quiet = await createSession("client", client.id, "What is a preamble?");
    const product = await createProduct(`Explored ${n}`, {
      clientId: client.id,
      creatorSessionId: made.id,
    });
    const todo = await createTodo(product.id, "Its first todo", {
      creator: "agent",
      sessionId: made.id,
    });

    const rows = await forClient(client.id);
    const byId = new Map(rows.map((r) => [r.id, r]));

    expect(byId.get(made.id)?.created).toEqual([{ id: product.id, name: product.name }]);
    expect(byId.get(made.id)?.filed).toEqual([todo.ref]);
    expect(byId.get(quiet.id)?.created).toEqual([]);
    expect(byId.get(quiet.id)?.filed).toEqual([]);
  });

  it("dates a row by its newest event, and by its birth when it has none", async () => {
    const product = await createProduct(`Dated ${++n}`);
    const spoke = await createSession("product", product.id, "Did I see this twice?");
    const silent = await createSession("product", product.id, "Nothing said yet");
    await appendSessionEvent(spoke.id, "sdk", { type: "assistant" });

    const rows = await forProduct(product.id);
    const byId = new Map(rows.map((r) => [r.id, r]));

    // Asked of the store rather than compared with the birth: a session and
    // its first event are routinely stamped in the same millisecond.
    const stamped = await lastEventAtBySession([spoke.id, silent.id]);
    expect(stamped[spoke.id]).toBeDefined();
    expect(byId.get(spoke.id)?.lastActivityAt).toBe(stamped[spoke.id]);
    expect(stamped[silent.id]).toBeUndefined();
    expect(byId.get(silent.id)?.lastActivityAt).toBe(silent.createdAt);
    // Not this server's to run, so both read ended — the live map's answer.
    expect(rows.every((r) => r.status === "ended")).toBe(true);
  });
});

/* AFK-323: the screen lists every place at once, so each row has to say
   which, and an archived product's rows leave the list without leaving the
   app. */
describe("where a row belongs", () => {
  it("names the product a product-altitude exploration is attached to", async () => {
    const product = await createProduct(`Banded ${++n}`);
    const session = await createSession("product", product.id, "Where am I?");

    expect((await forProduct(product.id)).find((e) => e.id === session.id)?.where).toEqual({
      id: product.id,
      name: product.name,
      altitude: "product",
    });
  });

  it("names the client a client-altitude exploration is attached to", async () => {
    const client = await createClient(`Banded ${++n}`);
    const session = await createSession("client", client.id, "Where am I?");

    expect((await listExplorations()).find((e) => e.id === session.id)?.where).toEqual({
      id: client.id,
      name: client.name,
      altitude: "client",
    });
  });

  it("drops an archived product's explorations from the list", async () => {
    const product = await createProduct(`Archived ${++n}`);
    const session = await createSession("product", product.id, "Before the archive");
    expect((await listExplorations()).some((e) => e.id === session.id)).toBe(true);

    await setProductStatus(product.id, "archived");
    expect((await listExplorations()).some((e) => e.id === session.id)).toBe(false);
  });

  /* Hidden from the list is not gone: the header, the band and the details
     pane all read the row out of this payload, so a link that landed without
     it would open a finished transcript under the word "Starting…". */
  it("keeps the one an old link names, archived product and all", async () => {
    const product = await createProduct(`Linked ${++n}`);
    const named = await createSession("product", product.id, "The one linked to");
    const other = await createSession("product", product.id, "Its neighbour");
    await setProductStatus(product.id, "archived");

    const rows = await listExplorations(named.id);
    expect(rows.find((e) => e.id === named.id)?.where.name).toBe(product.name);
    expect(rows.some((e) => e.id === other.id)).toBe(false);
  });

  /* A client cannot be archived — its row is id, name, prefix, birth — so
     there is nothing to hide one by. */
  it("lists a client's explorations whatever became of its products", async () => {
    const client = await createClient(`Whole ${++n}`);
    const product = await createProduct(`Under it ${n}`, { clientId: client.id });
    const session = await createSession("client", client.id, "About the portfolio");
    await setProductStatus(product.id, "archived");

    expect((await listExplorations()).some((e) => e.id === session.id)).toBe(true);
  });
});

describe("explorationPlaces", () => {
  it("groups the live products under their client, and keeps a client with none", async () => {
    const client = await createClient(`Grouped ${++n}`);
    const live = await createProduct(`Live ${n}`, { clientId: client.id });
    const gone = await createProduct(`Gone ${n}`, { clientId: client.id });
    await setProductStatus(gone.id, "archived");
    const empty = await createClient(`Empty ${++n}`);

    const places = await explorationPlaces();
    expect(places.find((c) => c.id === client.id)?.products).toEqual([
      { id: live.id, name: live.name },
    ]);
    // A client that owns nothing is still a place: a client-level exploration
    // is how a first product gets captured.
    expect(places.find((c) => c.id === empty.id)?.products).toEqual([]);
  });
});

/* AFK-1268: a session's own page reads its row whatever list leaves it out,
   so its Details can say who owns the work and where that is changed. */
describe("a session's own row", () => {
  it("names a Do's owner and scope by its todo", async () => {
    const product = await createProduct(`Own row ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "Its work", BY_HUMAN);
    const jo = { id: "p-jo", name: "Jo Park" };
    await setTodoOwner(BY_PLATFORM, todo.id, jo);
    const session = await createSession("todo", todo.id, "Its work");

    expect(await sessionRow(session)).toMatchObject({
      id: session.id,
      owner: jo,
      scope: { kind: "product", id: product.id },
      asks: 0,
      status: "ended",
    });
  });

  it("is an exploration's listed row, at its product", async () => {
    const product = await createProduct(`Own row ${Math.random().toString(36).slice(2)}`);
    const session = await createSession("product", product.id, "What is a preamble?");
    const row = await sessionRow(session);
    expect(row).toMatchObject({ scope: { kind: "product", id: product.id }, lastActivityAt: session.createdAt });
    const { scope: _scope, ...listed } = row;
    expect((await forProduct(product.id))[0]).toEqual(listed);
  });
});

/* AFK-2460: where an exploration sits follows the conversation, not the
   process, nor who started its last turn. */
describe("explorationPlace", () => {
  const now = Date.parse("2026-10-26T12:00:00Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  type Standing = Parameters<typeof explorationPlace>[0];
  const quiet: Standing = {
    lastRest: null,
    endedByYou: false,
    openWork: false,
    handle: true,
    kiro: false,
    writtenAt: null,
    endedSinceWritten: false,
    lastTurnAt: ago(HOUR),
  };
  const at = (standing: Partial<Standing>, asks = 0) => explorationPlace({ ...quiet, ...standing }, asks, now);

  it("keeps one a person wrote to in the last 24 hours in Open, whatever its rest", () => {
    expect(at({ writtenAt: ago(5 * 60_000), lastRest: "finished" })).toBe("open");
    expect(at({ writtenAt: ago(23 * HOUR), lastRest: "waiting" })).toBe("open");
    expect(at({ writtenAt: ago(5 * 60_000) })).toBe("open");
  });

  it("lets it go once 24 hours have passed, to Delivering or Done by its work", () => {
    expect(at({ writtenAt: ago(DAY + 60_000), lastRest: "finished", openWork: true })).toBe("delivering");
    expect(at({ writtenAt: ago(DAY + 60_000), lastRest: "finished" })).toBe("done");
  });

  it("takes it out of Open once a person presses End, until they write again", () => {
    expect(at({ writtenAt: ago(HOUR), lastRest: "finished", endedSinceWritten: true, endedByYou: true })).toBe("done");
    // Written to again: the End is older than the message.
    expect(at({ writtenAt: ago(60_000), lastRest: "finished", endedSinceWritten: false, endedByYou: true })).toBe("open");
  });

  it("keeps one waiting on you in Open however long ago anyone wrote, whoever started its turn", () => {
    expect(at({ lastRest: "needs_you", lastTurnAt: ago(20 * DAY) })).toBe("open");
    expect(at({ lastRest: "stalled" })).toBe("open");
    expect(at({}, 1)).toBe("open");
    expect(at({ lastRest: "needs_you", endedByYou: true })).toBe("done");
  });

  it("is Delivering while work it filed is open, and Done after", () => {
    expect(at({ lastRest: "finished", openWork: true })).toBe("delivering");
    expect(at({ lastRest: "finished" })).toBe("done");
    expect(at({ lastRest: "waiting" })).toBe("done");
  });

  it("never holds one Claude Code can no longer resume in Open", () => {
    // Its newest turn is older than Claude Code keeps a conversation.
    expect(at({ lastRest: "needs_you", lastTurnAt: ago(31 * DAY), openWork: true })).toBe("delivering");
    expect(at({ lastRest: "needs_you", lastTurnAt: ago(31 * DAY) }, 1)).toBe("done");
    // afk saw Claude Code lose it, after a turn came to rest.
    expect(at({ writtenAt: ago(60_000), lastRest: "finished", handle: false })).toBe("done");
  });

  /* AFK-9143: the hub keeps a Kiro conversation, so no age takes one out of Open. */
  it("keeps a Kiro exploration waiting on you in Open past Claude Code's 30 days", () => {
    expect(at({ kiro: true, lastRest: "needs_you", lastTurnAt: ago(31 * DAY) })).toBe("open");
    expect(at({ kiro: true, lastRest: "finished", lastTurnAt: ago(90 * DAY) }, 1)).toBe("open");
  });

  /* AFK-3679: Claude Code reports the handle only once the first turn is under way. */
  it("keeps one making its first turn in Open before it holds a handle", () => {
    expect(at({ writtenAt: ago(5_000), handle: false, lastRest: null, lastTurnAt: ago(5_000) })).toBe("open");
    expect(at({ handle: false, lastRest: null }, 1)).toBe("open");
    // One that died before any rest leaves Open once its opening prompt is a day old.
    expect(at({ writtenAt: ago(DAY + 60_000), handle: false, lastRest: null })).toBe("done");
  });
});

/* AFK-2460: the too-old check, at Claude Code's default of 30 days. */
describe("explorationResumability", () => {
  const now = Date.parse("2026-10-26T12:00:00Z");
  const turned = (days: number) => new Date(now - days * 86_400_000).toISOString();

  it("is resumable with a handle and a turn inside 30 days", () => {
    expect(explorationResumability({ handle: true, kiro: false, lastTurnAt: turned(29.9) }, now)).toEqual({ resumable: true, tooOld: false });
  });

  it("is too old past 30 days", () => {
    expect(CONVERSATION_KEPT_DAYS).toBe(30);
    expect(explorationResumability({ handle: true, kiro: false, lastTurnAt: turned(30.1) }, now)).toEqual({ resumable: false, tooOld: true });
  });

  /* AFK-9143: the hub keeps a Kiro conversation's store, so no age cuts it. */
  it("is resumable past 30 days where the handle is Kiro's", () => {
    expect(explorationResumability({ handle: true, kiro: true, lastTurnAt: turned(31) }, now)).toEqual({ resumable: true, tooOld: false });
    expect(explorationResumability({ handle: true, kiro: true, lastTurnAt: turned(400) }, now)).toEqual({ resumable: true, tooOld: false });
    expect(explorationResumability({ handle: false, kiro: false, lastTurnAt: turned(31) }, now)).toEqual({ resumable: false, tooOld: false });
  });

  it("is lost, not too old, without a handle", () => {
    expect(explorationResumability({ handle: false, kiro: false, lastTurnAt: turned(1) }, now)).toEqual({ resumable: false, tooOld: false });
  });
});

describe("Open, Delivering and Done", () => {
  async function seeded() {
    const product = await createProduct(`Places ${Math.random().toString(36).slice(2)}`);
    const make = async (title: string) => {
      const session = await createSession("product", product.id, title);
      await setSessionCliId(session.id, `cli-${session.id}`);
      return session;
    };
    const rest = (id: string, state: string, extra: object = {}) =>
      appendSessionEvent(id, "rest", { state, line: `${state} line`, ...extra });
    // Ended by a restart, its last rest after your turn needing you.
    const restarted = await make("Ended by a restart");
    await rest(restarted.id, "needs_you");
    await appendSessionEvent(restarted.id, "session_ended", { by: "afk" });
    await setSessionPresence(restarted.id, { presentFor: 0, typedIntoTurn: false, lastTurnUsers: true });
    // Ended by you: over, whatever its rest said.
    const endedByYou = await make("Ended by you");
    await rest(endedByYou.id, "needs_you");
    await appendSessionEvent(endedByYou.id, "session_ended", { by: "you" });
    // Its own todo done, but an epic it made still open: Done (AFK-1618).
    const epicOpen = await make("Made an epic");
    await rest(epicOpen.id, "finished");
    const epic = await createEpic({ productId: product.id, title: "Its epic", creatorSessionId: epicOpen.id });
    const own = await createTodo(product.id, "Its own todo", { creator: "agent", sessionId: epicOpen.id });
    await setTodoEpic(BY_PLATFORM, own.id, epic.id);
    await setTodoState(BY_PLATFORM, own.id, "closed");
    const someoneElses = await createTodo(product.id, "Someone else's", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, someoneElses.id, epic.id);
    // Its own todo iced: still open, so Delivering.
    const iced = await make("Filed one that was iced");
    await rest(iced.id, "finished");
    const icedTodo = await createTodo(product.id, "Iced", { creator: "agent", sessionId: iced.id });
    await setTodoIced(BY_PLATFORM, icedTodo.id, true);
    // Filed nothing and finished.
    const finished = await make("Finished");
    await rest(finished.id, "finished");
    await appendSessionEvent(finished.id, "session_ended", { by: "finished" });
    // Live, and in your turn.
    const talking = await make("Talking with you");
    await appendSessionEvent(talking.id, "user_input", { text: "What about this?" });
    // Talked to, then a Do's plan announcement rested finished and the
    // finish hold ended it (AFK-2460): still yours.
    const announced = await make("Told a Do's plan");
    await appendSessionEvent(announced.id, "user_input", { text: "Weigh it" });
    await rest(announced.id, "finished");
    await appendSessionEvent(announced.id, "peer_message_relayed", { from: "afk/do/AFK-1" });
    await rest(announced.id, "finished", { startedBy: "peer" });
    await appendSessionEvent(announced.id, "session_ended", { by: "finished" });
    // Answered one of its cards, then a person pressed End.
    const answeredThenEnded = await make("Answered, then ended");
    await appendSessionEvent(answeredThenEnded.id, "question_answered", { question: "A or B?", labels: ["A"] });
    await rest(answeredThenEnded.id, "finished");
    await appendSessionEvent(answeredThenEnded.id, "session_ended", { by: "you" });
    // Woken by a Do, working, and its last rest finished with a todo open.
    const woken = await make("Woken by a Do");
    await rest(woken.id, "finished");
    await createTodo(product.id, "What it filed", { creator: "agent", sessionId: woken.id });
    return { product, restarted, endedByYou, epicOpen, iced, finished, talking, woken, announced, answeredThenEnded };
  }

  function liveAs(rows: { id: string; status: SessionStatus; userTurn: boolean }[]) {
    return vi.spyOn(liveSessions, "listLive").mockReturnValue(
      rows.map((r) => ({ ...r, statusSince: new Date().toISOString(), rest: null, wokenByRoute: false, asksFirst: false, known: null })),
    );
  }

  it("sorts each, counts them at the scope and says the ended one in Open still needs you", async () => {
    const s = await seeded();
    const listLive = liveAs([
      { id: s.talking.id, status: "running", userTurn: true },
      { id: s.woken.id, status: "running", userTurn: false },
    ]);
    try {
      const page = await explorationsPage({ products: [s.product.id] });
      const place = new Map(page.sessions.map((r) => [r.id, r.place]));
      expect(place.get(s.talking.id)).toBe("open");
      expect(place.get(s.restarted.id)).toBe("open");
      expect(place.get(s.woken.id)).toBe("delivering");
      expect(place.get(s.iced.id)).toBe("delivering");
      expect(place.get(s.epicOpen.id)).toBe("done");
      expect(place.get(s.finished.id)).toBe("done");
      expect(place.get(s.endedByYou.id)).toBe("done");
      expect(place.get(s.announced.id)).toBe("open");
      expect(place.get(s.answeredThenEnded.id)).toBe("done");
      expect(page.counts[`product:${s.product.id}`]).toEqual({ open: 3, delivering: 2, done: 4 });
      expect(page.sessions.find((r) => r.id === s.restarted.id)).toMatchObject({
        status: "ended",
        lastRest: "needs_you",
      });
      // Its own page reads the same.
      expect(await sessionRow(s.restarted)).toMatchObject({ place: "open", lastRest: "needs_you" });
    } finally {
      listLive.mockRestore();
    }
  });

  /* AFK-3679: the header counts a new one in Open before Claude Code reports its handle. */
  it("counts one just started in Open before it holds a handle", async () => {
    const product = await createProduct(`Starting ${Math.random().toString(36).slice(2)}`);
    const starting = await createSession("product", product.id, "Just started");
    await appendSessionEvent(starting.id, "user_input", { text: "Look into this" });
    const listLive = liveAs([{ id: starting.id, status: "starting", userTurn: true }]);
    try {
      const page = await explorationsPage({ products: [product.id] });
      expect(page.counts[`product:${product.id}`]).toEqual({ open: 1, delivering: 0, done: 0 });
      expect(page.sessions.find((r) => r.id === starting.id)?.place).toBe("open");
    } finally {
      listLive.mockRestore();
    }
  });

  it("counts the ended one on the rail, once", async () => {
    const s = await seeded();
    const listLive = liveAs([]);
    try {
      const before = await countExplorationsWaiting();
      expect(before).toBeGreaterThanOrEqual(1);
      expect(await countExplorationsWaiting(new Set([s.restarted.id]))).toBe(before - 1);
    } finally {
      listLive.mockRestore();
    }
  });

  it("lets a quiet one go after 24 hours, and one Claude Code dropped after 30 days", async () => {
    const s = await seeded();
    const listLive = liveAs([]);
    const start = Date.now();
    const inDays = (days: number) => vi.useFakeTimers({ toFake: ["Date"], now: start + days * 86_400_000 });
    const places = async () => new Map((await explorationsPage({ products: [s.product.id] })).sessions.map((r) => [r.id, r.place]));
    try {
      inDays(1.01);
      const tomorrow = await places();
      expect(tomorrow.get(s.announced.id)).toBe("done");
      // Waiting on you never drops out after a quiet spell...
      expect(tomorrow.get(s.restarted.id)).toBe("open");
      expect(await countExplorationsWaiting(new Set([s.restarted.id]))).toBe((await countExplorationsWaiting()) - 1);
      // ...until Claude Code can no longer resume it, and then the rail leaves it out.
      inDays(31);
      expect((await places()).get(s.restarted.id)).toBe("done");
      expect(await countExplorationsWaiting(new Set([s.restarted.id]))).toBe(await countExplorationsWaiting());
    } finally {
      vi.useRealTimers();
      listLive.mockRestore();
    }
  });

  it("writes a person's End on an ended one in Open, and nothing on one already out of it", async () => {
    const s = await seeded();
    const listLive = liveAs([]);
    try {
      expect(await endEndedExploration(s.announced.id, { id: "p-jo", name: "Jo Park" })).toBe(true);
      expect(await sessionRow(s.announced)).toMatchObject({ place: "done" });
      expect(await endEndedExploration(s.finished.id, null)).toBe(false);
      // Writing to it again puts it back.
      await appendSessionEvent(s.announced.id, "user_input", { text: "One more thing" });
      expect(await sessionRow(s.announced)).toMatchObject({ place: "open" });
    } finally {
      listLive.mockRestore();
    }
  });

  it("keeps the row you have open in the payload once it moves to a page that lacks it", async () => {
    const product = await createProduct(`Held ${Math.random().toString(36).slice(2)}`);
    const first = await createSession("product", product.id, "The one you are in");
    for (let i = 0; i < ENDED_PAGE + 1; i++) await createSession("product", product.id, `Newer ${i}`);
    const without = await explorationsPage({ products: [product.id] });
    expect(without.sessions.some((r) => r.id === first.id)).toBe(false);
    const withIt = await explorationsPage({ products: [product.id], openId: first.id });
    expect(withIt.sessions.find((r) => r.id === first.id)).toMatchObject({ place: "done" });
  });

  it("pages Done by birth, a page at a time", async () => {
    const product = await createProduct(`Paged ${Math.random().toString(36).slice(2)}`);
    for (let i = 0; i < ENDED_PAGE + 2; i++) await createSession("product", product.id, `Done ${i}`);
    const first = await explorationsPage({ products: [product.id] });
    expect(first.sessions.filter((r) => r.place === "done")).toHaveLength(ENDED_PAGE);
    expect(first.more.delivering).toBeNull();
    expect(first.more.done).not.toBeNull();
    const second = await explorationsPage({ products: [product.id], place: "done", before: first.more.done });
    expect(second.sessions).toHaveLength(2);
    expect(second.more.done).toBeNull();
    const seen = new Set([...first.sessions, ...second.sessions].map((r) => r.id));
    expect(seen.size).toBe(ENDED_PAGE + 2);
  });
});

/* AFK-1594: the search under the chips, answered over the whole scope. */
describe("searching explorations", () => {
  async function seeded() {
    const product = await createProduct(`Search ${Math.random().toString(36).slice(2)}`);
    const make = async (title: string, prompt: string) => {
      const s = await createSession("product", product.id, title);
      await appendSessionEvent(s.id, "user_input", { text: prompt });
      return s;
    };
    // Open: a needs-you rest after your turn. The others hold no resume
    // handle, so their prompts just now don't keep them in Open (AFK-2460).
    const open = await make("Roadmap ergonomics", "Revisiting the columns");
    await setSessionCliId(open.id, `cli-${open.id}`);
    await appendSessionEvent(open.id, "rest", { state: "needs_you", line: "asks" });
    // Delivering: a todo it filed is open.
    const delivering = await make("Bars within the cell", "The roadmap shows everything ending today");
    await appendSessionEvent(delivering.id, "rest", { state: "finished", line: "done" });
    const filed = await createTodo(product.id, "What it filed", { creator: "agent", sessionId: delivering.id });
    // Done: filed nothing, finished.
    const done = await make("Managers tab loads slowly", "The Roadmap takes over the page");
    await appendSessionEvent(done.id, "rest", { state: "finished", line: "done" });
    // Done, matching nothing.
    const other = await make("Tips on the till", "A preset, or none");
    await appendSessionEvent(other.id, "rest", { state: "finished", line: "done" });
    // Done, with an epic and a product it made.
    const maker = await make("Shaping a new line", "Start somewhere");
    await appendSessionEvent(maker.id, "rest", { state: "finished", line: "done" });
    const epic = await createEpic({ productId: product.id, title: "Its epic", creatorSessionId: maker.id });
    const made = await createProduct(`Kettle ${Math.random().toString(36).slice(2)}`, { creatorSessionId: maker.id });
    return { product, open, delivering, filed, done, other, maker, epic, made };
  }

  const ids = (page: { sessions: { id: string }[]; unmatched: string[] }) =>
    page.sessions.map((s) => s.id).filter((id) => !page.unmatched.includes(id));

  it("narrows every list by title or prompt, and counts the matches beside the scope's", async () => {
    const s = await seeded();
    const page = await explorationsPage({ products: [s.product.id], words: ["roadmap"] });
    expect(new Set(ids(page))).toEqual(new Set([s.open.id, s.delivering.id, s.done.id]));
    expect(page.found?.[`product:${s.product.id}`]).toEqual({ open: 1, delivering: 1, done: 1 });
    expect(page.counts[`product:${s.product.id}`]).toEqual({ open: 1, delivering: 1, done: 3 });
  });

  it("ANDs its words, case-blind", async () => {
    const s = await seeded();
    const page = await explorationsPage({ products: [s.product.id], words: ["roadmap", "PAGE"] });
    expect(ids(page)).toEqual([s.done.id]);
  });

  it("finds one by its own ref, and by the refs of what it filed or made", async () => {
    const s = await seeded();
    const find = async (word: string) => ids(await explorationsPage({ products: [s.product.id], words: [word] }));
    expect(await find(s.other.ref!.toLowerCase())).toEqual([s.other.id]);
    expect(await find(s.filed.ref)).toEqual([s.delivering.id]);
    expect(await find(s.epic.ref)).toEqual([s.maker.id]);
    expect(await find(s.made.name)).toEqual([s.maker.id]);
  });

  it("matches a whole ref whole, not the longer refs it begins", async () => {
    const prefix = `S${Math.random().toString(36).slice(2, 7)}`.toUpperCase().replace(/[^A-Z]/g, "Q");
    const product = await createProduct(`Refs ${prefix}`, { todoPrefix: prefix });
    const first = await createSession("product", product.id, "Filed the first");
    const later = await createSession("product", product.id, "Filed the tenth");
    const one = await createTodo(product.id, "One", { creator: "agent", sessionId: first.id });
    // File from the other until a ref begins with this one's (-3, then -30).
    let last = "";
    for (let i = 0; i < 100 && last !== `${one.ref}0`; i++) {
      last = (await createTodo(product.id, `Later ${i}`, { creator: "agent", sessionId: later.id })).ref;
    }
    expect(last).toBe(`${one.ref}0`);
    const page = await explorationsPage({ products: [product.id], words: [one.ref.toLowerCase()] });
    expect(ids(page)).toEqual([first.id]);
    // A part of a ref is still a substring.
    expect(new Set(ids(await explorationsPage({ products: [product.id], words: [`${prefix}-`] })))).toEqual(
      new Set([first.id, later.id]),
    );
  });

  it("sends Open whole, naming the rows the search leaves out", async () => {
    const s = await seeded();
    const page = await explorationsPage({ products: [s.product.id], words: ["till"] });
    expect(page.sessions.map((r) => r.id)).toContain(s.open.id);
    expect(page.unmatched).toEqual([s.open.id]);
    expect(page.found?.[`product:${s.product.id}`]).toEqual({ open: 0, delivering: 0, done: 1 });
  });

  it("takes a percent or underscore literally", async () => {
    const s = await seeded();
    expect(ids(await explorationsPage({ products: [s.product.id], words: ["%"] }))).toEqual([]);
  });

  it("counts nothing as found with no search", async () => {
    const s = await seeded();
    const page = await explorationsPage({ products: [s.product.id] });
    expect(page.found).toBeNull();
    expect(page.unmatched).toEqual([]);
  });
});

/**
 * AFK-1593: the row says why it woke while that turn runs, and Details names
 * the last question, loose end or review that woke it, never a peer's message.
 */
describe("why an exploration woke", () => {
  async function woken(events: [string, Record<string, unknown>][], status: SessionStatus = "running") {
    const product = await createProduct(`Woken ${Math.random().toString(36).slice(2)}`);
    const session = await createSession("product", product.id, "Weigh the routes");
    for (const [type, payload] of events) await appendSessionEvent(session.id, type, payload);
    const spy = vi.spyOn(liveStatus, "withLiveStatus").mockImplementation(async (rows) =>
      rows.map((s) => ({ ...s, status: s.id === session.id ? status : "ended", rest: null, asks: 0, askee: null })),
    );
    try {
      return (await forProduct(product.id))[0]!;
    } finally {
      spy.mockRestore();
    }
  }

  it("reads a Do's question while its turn runs, and names it in Woken by", async () => {
    const row = await woken([
      ["user_input", { text: "Weigh the routes" }],
      ["questions_routed", { todo: "AFK-1497", questions: ["Which?"] }],
    ]);
    expect(row.wake).toMatchObject({ kind: "question", ref: "AFK-1497" });
    expect(row.wokenBy).toMatchObject({ kind: "question", ref: "AFK-1497" });
  });

  it("reads a batch of loose ends as one", async () => {
    const row = await woken([["questions_routed", { todo: "AFK-1497", questions: ["Found"], looseEnd: true }]]);
    expect(row.wake).toMatchObject({ kind: "loose_end", ref: "AFK-1497" });
  });

  it("reads a peer's message on the row, and leaves Woken by to the last question", async () => {
    const row = await woken([
      ["questions_routed", { todo: "AFK-1497", questions: ["Which?"] }],
      ["rest", { state: "finished", line: "answered" }],
      ["turn_woken", { turn: 9, from: "afk/do/AFK-1173", text: "My plan: …" }],
    ]);
    expect(row.wake).toMatchObject({ kind: "message", ref: "AFK-1173", from: "afk/do/AFK-1173" });
    expect(row.wokenBy).toMatchObject({ kind: "question", ref: "AFK-1497" });
  });

  it("carries where its asker is, and what it filed off its own product, for a reader's cut (AFK-2033)", async () => {
    const elsewhere = await createProduct(`Asker ${Math.random().toString(36).slice(2)}`);
    const asker = await createTodo(elsewhere.id, "Asks across products", BY_HUMAN);
    const row = await woken([["questions_routed", { todo: asker.ref, questions: ["Which?"] }]]);
    expect(row.wake).toMatchObject({ kind: "question", ref: asker.ref, on: { kind: "product", id: elsewhere.id } });
    // A wake whose ref names nothing afk holds can't be placed, so a reader who doesn't read All clients is told only "a Do".
    expect((await woken([["questions_routed", { todo: "NOPE-1", questions: ["Which?"] }]])).wake).toMatchObject({ ref: "NOPE-1", on: null });
    expect(row.elsewhere).toBeUndefined();
  });

  it("says nothing once the wake's turn has rested, a person has spoken, or it is not running", async () => {
    expect(
      (await woken([["questions_routed", { todo: "AFK-1497", questions: [] }], ["rest", { state: "finished", line: "done" }]])).wake,
    ).toBeNull();
    expect(
      (await woken([["questions_routed", { todo: "AFK-1497", questions: [] }], ["user_input", { text: "And?" }]])).wake,
    ).toBeNull();
    expect((await woken([["questions_routed", { todo: "AFK-1497", questions: [] }]], "idle")).wake).toBeNull();
  });

  it("reads a background task's own turn as no wake", async () => {
    expect((await woken([["turn_woken", { turn: 3, task: "build" }]])).wake).toBeNull();
  });

  it("carries a review's delivered epic, and none for a plain review", async () => {
    expect((await woken([["work_review", { revived: true, delivered: "AFK-1314" }]])).wake).toMatchObject({
      kind: "review",
      ref: "AFK-1314",
    });
    expect((await woken([["work_review", { revived: false }]])).wokenBy).toMatchObject({ kind: "review", ref: null });
  });
});
