import { describe, expect, it, vi } from "vitest";

/**
 * A correction that reopens a closed request and an Admin's Remove of its
 * team at once (AFK-14665): the press holds the team (`lockTeam`) before it
 * locks the request, so the race ends with the removal refused or the
 * correction refused, never an open request on a removed team.
 */
const hooks = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-team-press-removal-"));
  return { afterGetTeam: null as null | ((id: string) => Promise<void>), afterLockRequest: null as null | ((id: string) => Promise<void>) };
});

// The press's own reads, with a hook after each: after `teamOf` reads the team, outside the press's
// transaction, and after the request is locked, inside it.
vi.mock("../store/bound/teams", async (importOriginal) => {
  const real = await importOriginal<typeof import("../store/bound/teams")>();
  return {
    ...real,
    getTeam: async (id: string) => {
      const team = await real.getTeam(id);
      const hook = hooks.afterGetTeam;
      hooks.afterGetTeam = null;
      if (hook) await hook(id);
      return team;
    },
    lockRequest: async (id: string) => {
      const r = await real.lockRequest(id);
      const hook = hooks.afterLockRequest;
      hooks.afterLockRequest = null;
      if (hook) await hook(id);
      return r;
    },
  };
});

const { createClient } = await import("../store/bound/clients");
const { createProduct } = await import("../store/bound/products");
const { createTodo, fileHold, setTodoState } = await import("../store/bound/todo-writes");
const { createTeam, getRequest, getTeam, removeTeam, requestEvents } = await import("../store/bound/teams");
const { connection } = await import("../store/bound/connection");
const { postgresDriver } = await import("../store/driver");
const { BY_HUMAN, BY_PLATFORM } = await import("../domain/todos");
const { answerRequest } = await import("./team-press");
const { reopenRequest } = await import("./close");
const { POST: bulkTodos } = await import("@/app/api/todos/bulk/route");
import type { TodoRequest } from "../domain/requests";

const tag = () => Math.random().toString(36).slice(2, 8);
const tell = { doOnTodo: async () => true };

/** Team Ledger with one request, closed on an answer in full, and nothing else naming it, so it may be removed. */
async function closedOnly() {
  const acme = await createClient(`Acme ${tag()}`);
  const shop = await createProduct(`Shop ${tag()}`, { clientId: acme.id });
  const team = await createTeam({ clientId: acme.id, name: `Ledger ${tag()}`, people: [], holderPersonId: null, productIds: [], by: null });
  const work = await createTodo(shop.id, "Take refunds after 30 days as store credit", BY_HUMAN, "");
  const request = { teamId: team.id, kind: "know", need: "Can one refund be split?", why: "The work needs it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null } satisfies TodoRequest;
  const { hold: r } = await fileHold({ productId: shop.id, hold: "request", title: "Can one refund be split?", body: "", action: null, check: null, request, filedBy: { creator: "agent", sessionId: null }, forTodos: [work.ref] });
  await answerRequest(team.id, { request: r.id, words: "Yes.", saidBy: "Hannah Webb", at: new Date().toISOString(), how: "teams", fullness: "full" }, null, tell);
  const first = (await requestEvents([r.id])).get(r.id)!.answers[0];
  expect((await getRequest(r.id))!.state).toBe("closed");
  const correct = () => answerRequest(team.id, { request: r.id, words: "Only up to two cards.", saidBy: "Hannah Webb", at: new Date().toISOString(), how: "teams", fullness: "part", corrects: first.id }, null, tell);
  return { team, r, correct };
}

/** Each row naming the team that a press writes beside its events. */
async function rowsNaming(teamId: string): Promise<number[]> {
  const counts = [];
  for (const table of ["request_events", "conversation_teams"]) counts.push(Number(((await connection.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE team_id = ?`).get(teamId)) as { n: number | string }).n));
  return counts;
}

describe("a correction and its team's removal at once (AFK-14665)", () => {
  it("refuses a correction whose team was removed after the press read it, writing nothing and leaving the request closed", async () => {
    const { team, r, correct } = await closedOnly();
    const before = await rowsNaming(team.id);
    let removed: boolean | null = null;
    hooks.afterGetTeam = async (id) => {
      removed = await removeTeam(id);
    };
    await expect(correct()).rejects.toMatchObject({ status: 404, message: "That team isn't there." });
    expect(removed).toBe(true);
    expect(await getTeam(team.id)).toBeNull();
    expect((await getRequest(r.id))!.state).toBe("closed");
    expect(await rowsNaming(team.id)).toEqual(before);
  });
});

describe("Backlog's reopen of a request and its team's removal at once (AFK-14676)", () => {
  it("refuses a selection's reopen whose team was removed after the route checked it, leaving the request closed", async () => {
    const { team, r } = await closedOnly();
    hooks.afterGetTeam = async (id) => {
      expect(await removeTeam(id)).toBe(true);
    };
    const res = await bulkTodos(new Request("http://x", { method: "POST", body: JSON.stringify({ ids: [r.ref], state: "open" }) }));
    expect([res.status, (await res.json()).error]).toEqual([409, `${r.ref} was a request to a team that has since been removed, so it stays closed. Raise what it asked with another team in a new request.`]);
    expect(await getTeam(team.id)).toBeNull();
    expect((await getRequest(r.id))!).toMatchObject({ state: "closed", request: { closed: { how: "answered" } } });
  });
});

/**
 * The other order, on a real Postgres (`AFK_TEST_STORE=postgres`), since
 * PGlite has one connection: a removal that starts while the press's
 * transaction is open. Every store transaction takes one advisory lock, so
 * the removal stands for a writer outside it, as in `teams.test.ts`'s
 * AFK-14504 cases: on another connection it takes `removeTeam`'s FOR UPDATE,
 * then reads whether the team still has an open request, as
 * `removalRefusals` does, and deletes the team only where it has none.
 */
describe.runIf(process.env.AFK_TEST_STORE === "postgres")("a correction and its team's removal at once, on a real Postgres (AFK-14665)", () => {
  it("refuses a removal that waited behind a correction reopening the team's request", async () => {
    const { team, r, correct } = await closedOnly();
    const schema = (await (await connection.db.driver).query("SELECT current_schema() AS s", [])).rows[0].s as string;
    const other = await postgresDriver((process.env.AFK_TEST_PG_URL ?? "").replace(/search_path=[^&]*/, `search_path=${schema}`));
    let removal: Promise<string> | null = null;
    hooks.afterLockRequest = async () => {
      let ended = false;
      removal = other
        .begin(async (tx) => {
          await tx.query("SELECT id FROM teams WHERE id = $1 FOR UPDATE", [team.id]);
          const open = (await tx.query("SELECT 1 FROM todos WHERE id = $1 AND state = 'open'", [r.id])).rows.length > 0;
          if (open) return "refused";
          await tx.query("DELETE FROM teams WHERE id = $1", [team.id]);
          return "removed";
        })
        .finally(() => (ended = true));
      for (let i = 0; i < 100 && !ended; i++) {
        if ((await other.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FROM teams WHERE id = %FOR UPDATE%'", [])).rows.length > 0) break;
        await new Promise((res) => setTimeout(res, 50));
      }
    };
    expect(await correct()).toEqual({ answered: r.ref, state: "open" });
    expect(await removal).toBe("refused");
    expect((await getRequest(r.id))!.state).toBe("open");
    expect(await getTeam(team.id)).not.toBeNull();
  });
});

/**
 * A reopen of a closed request and its team's removal at once, on a real
 * Postgres (AFK-14676): `reopenRequest` holds the team (`lockTeamIn`) in
 * the transaction that reopens the todo, so a removal that starts first
 * leaves the reopen writing nothing, and one that starts after waits and
 * is refused by the request the reopen left open. The removal stands for
 * `removeTeam` on another connection, as above.
 */
describe.runIf(process.env.AFK_TEST_STORE === "postgres")("a request's reopen and its team's removal at once, on a real Postgres (AFK-14676)", () => {
  /** A removal on another connection, as `removeTeam` takes it, held open until `release` before it commits; `locked` once it holds the team. */
  async function removalOn(teamId: string, requestId: string, release: Promise<void> = Promise.resolve()) {
    const schema = (await (await connection.db.driver).query("SELECT current_schema() AS s", [])).rows[0].s as string;
    const other = await postgresDriver((process.env.AFK_TEST_PG_URL ?? "").replace(/search_path=[^&]*/, `search_path=${schema}`));
    const waiting = async (sql: string) => {
      for (let i = 0; i < 100; i++) {
        if ((await other.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1", [sql])).rows.length > 0) return;
        await new Promise((res) => setTimeout(res, 50));
      }
    };
    let held = () => {};
    const locked = new Promise<void>((res) => (held = res));
    const removal = other.begin(async (tx) => {
      await tx.query("SELECT id FROM teams WHERE id = $1 FOR UPDATE", [teamId]);
      held();
      if ((await tx.query("SELECT 1 FROM todos WHERE id = $1 AND state = 'open'", [requestId])).rows.length > 0) return "refused";
      await tx.query("DELETE FROM teams WHERE id = $1", [teamId]);
      await release;
      return "removed";
    });
    return { removal, waiting, locked };
  }

  it("refuses a removal that waited behind a reopen of the team's request", async () => {
    const { team, r } = await closedOnly();
    let removal: Promise<string> | null = null;
    const reopened = await reopenRequest((await getRequest(r.id))!, async () => {
      const started = await removalOn(team.id, r.id);
      removal = started.removal;
      await started.waiting("%FROM teams WHERE id = %FOR UPDATE%");
      return setTodoState(BY_PLATFORM, r.id, "open", undefined, null, null, false);
    });
    expect({ reopened: reopened.todo?.state, refused: reopened.refused, removal: await removal, team: !!(await getTeam(team.id)), closed: (await getRequest(r.id))!.request.closed }).toEqual({ reopened: "open", refused: null, removal: "refused", team: true, closed: null });
  });

  it("refuses a reopen that waited behind its team's removal, writing nothing", async () => {
    const { team, r } = await closedOnly();
    let release = () => {};
    const { removal, waiting, locked } = await removalOn(team.id, r.id, new Promise<void>((res) => (release = res)));
    await locked;
    let wrote = false;
    const reopening = reopenRequest((await getRequest(r.id))!, async () => {
      wrote = true;
      return setTodoState(BY_PLATFORM, r.id, "open", undefined, null, null, false);
    });
    await waiting("%FROM teams WHERE id = %FOR SHARE%");
    release();
    expect({ removal: await removal, reopening: await reopening, wrote, request: (await getRequest(r.id))! }).toMatchObject({
      removal: "removed",
      reopening: { todo: null, refused: `${r.ref} was a request to a team that has since been removed, so it stays closed. Raise what it asked with another team in a new request.` },
      wrote: false,
      request: { state: "closed", request: { closed: { how: "answered" } } },
    });
  });
});
