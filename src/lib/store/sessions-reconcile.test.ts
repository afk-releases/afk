import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

/**
 * `reconcileDeadSessions` (TODO-56): the boot-time correction for a row a
 * prior lifetime left `running` or `idle` with nobody left to finish it.
 */
describe("reconcileDeadSessions", () => {
  async function board() {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    return { store, product };
  }

  it("marks an idle row ended, with a session_ended event explaining why", async () => {
    const { store, product } = await board();
    const session = await store.createSession("product", product.id, "an exploration");
    await store.setSessionStatus(session.id, "idle");

    const result = await store.reconcileDeadSessions();
    expect(result.ended).toEqual([session.id]);
    expect(result.errored).toEqual([]);
    expect((await store.getSession(session.id))!.status).toBe("ended");

    const events = await store.listSessionEvents(session.id);
    const ended = events.find((e) => e.type === "session_ended");
    expect(ended?.payload).toEqual({ by: "afk" });
  });

  it.each(["starting", "running", "awaiting_permission", "retrying", "compacting"] as const)(
    "marks a %s row error, with an error event explaining why",
    async (status) => {
      const { store, product } = await board();
      const session = await store.createSession("product", product.id, "an exploration");
      await store.setSessionStatus(session.id, status);

      const result = await store.reconcileDeadSessions();
      expect(result.errored).toEqual([session.id]);
      expect(result.ended).toEqual([]);
      expect((await store.getSession(session.id))!.status).toBe("error");

      const events = await store.listSessionEvents(session.id);
      const error = events.find((e) => e.type === "error");
      expect(error?.payload).toEqual({
        message: "the platform restarted before this turn finished",
      });
    },
  );

  it("leaves ended and error rows alone — idempotent on a second boot", async () => {
    const { store, product } = await board();
    const ended = await store.createSession("product", product.id, "already ended");
    await store.setSessionStatus(ended.id, "ended");
    const errored = await store.createSession("product", product.id, "already errored");
    await store.setSessionStatus(errored.id, "error");

    expect(await store.reconcileDeadSessions()).toEqual({ ended: [], errored: [] });
    expect((await store.getSession(ended.id))!.status).toBe("ended");
    expect((await store.getSession(errored.id))!.status).toBe("error");
  });

  it("leaves a row alone that a live map claims, whatever its status says", async () => {
    const { store, product } = await board();
    const idle = await store.createSession("product", product.id, "genuinely idle, still live");
    await store.setSessionStatus(idle.id, "idle");
    const running = await store.createSession("product", product.id, "genuinely mid-turn");
    await store.setSessionStatus(running.id, "running");

    // Both would normally be swept — status alone can't tell them from a
    // corpse. Naming them in the live set is what a real caller does with
    // `liveSessions.listLive()`'s ids, and is the whole of what stops a
    // session this process is still running on from being marked dead out
    // from under it (e.g. on a dev recompile re-running the boot sweep).
    const result = await store.reconcileDeadSessions([idle.id, running.id]);
    expect(result).toEqual({ ended: [], errored: [] });
    expect((await store.getSession(idle.id))!.status).toBe("idle");
    expect((await store.getSession(running.id))!.status).toBe("running");
    expect(await store.listSessionEvents(idle.id)).toEqual([]);
    expect(await store.listSessionEvents(running.id)).toEqual([]);
  });

  it("still reconciles the rows a live map does not name", async () => {
    const { store, product } = await board();
    const live = await store.createSession("product", product.id, "live");
    await store.setSessionStatus(live.id, "idle");
    const dead = await store.createSession("product", product.id, "dead");
    await store.setSessionStatus(dead.id, "idle");

    const result = await store.reconcileDeadSessions([live.id]);
    expect(result.ended).toEqual([dead.id]);
    expect((await store.getSession(live.id))!.status).toBe("idle");
    expect((await store.getSession(dead.id))!.status).toBe("ended");
  });

  it("does nothing to a row already reconciled once", async () => {
    const { store, product } = await board();
    const session = await store.createSession("product", product.id, "an exploration");
    await store.setSessionStatus(session.id, "idle");

    await store.reconcileDeadSessions();
    const secondPass = await store.reconcileDeadSessions();
    expect(secondPass).toEqual({ ended: [], errored: [] });
    // One session_ended event, not two.
    expect(
      (await store.listSessionEvents(session.id)).filter((e) => e.type === "session_ended"),
    ).toHaveLength(1);
  });
});

/**
 * `sessionsLostMidWork` (AFK-658): which of those rows the boot sweep revives
 * instead, because their process went with work in hand.
 */
describe("sessionsLostMidWork", () => {
  async function board() {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const session = async (status: Parameters<typeof store.setSessionStatus>[1], cli: string | null = "cli-1") => {
      const s = await store.createSession("product", product.id, "an exploration");
      await store.setSessionStatus(s.id, status);
      if (cli) await store.setSessionCliId(s.id, cli);
      return s;
    };
    return { store, session };
  }

  it.each(["starting", "running", "awaiting_permission", "retrying", "compacting"] as const)(
    "names a dead %s row with a resume handle as mid-turn",
    async (status) => {
      const { store, session } = await board();
      const s = await session(status);
      expect(await store.sessionsLostMidWork()).toEqual([{ id: s.id, kind: "mid_turn" }]);
    },
  );

  it("passes over a mid-turn row with no resume handle, which can only be ended", async () => {
    const { store, session } = await board();
    await session("running", null);
    expect(await store.sessionsLostMidWork()).toEqual([]);
  });

  it("names an idle row whose last rest waited on a real task", async () => {
    const { store, session } = await board();
    const s = await session("idle");
    await store.appendSessionEvent(s.id, "rest", { state: "needs_you", line: "earlier" });
    await store.appendSessionEvent(s.id, "rest", { state: "waiting", line: "Waiting on the build", realTasks: 1 });
    expect(await store.sessionsLostMidWork()).toEqual([{ id: s.id, kind: "waiting_on_task" }]);
  });

  it("passes over an idle row waiting with no real task, or resting any other way", async () => {
    const { store, session } = await board();
    const noTask = await session("idle");
    await store.appendSessionEvent(noTask.id, "rest", { state: "waiting", line: "Waiting on a peer", realTasks: 0 });
    const finished = await session("idle");
    await store.appendSessionEvent(finished.id, "rest", { state: "waiting", line: "old", realTasks: 2 });
    await store.appendSessionEvent(finished.id, "rest", { state: "finished", line: "Done", realTasks: 0 });
    await session("idle");
    expect(await store.sessionsLostMidWork()).toEqual([]);
  });

  it("passes over rows a live map claims, and rows already over", async () => {
    const { store, session } = await board();
    const live = await session("running");
    await session("ended");
    await session("error");
    expect(await store.sessionsLostMidWork([live.id])).toEqual([]);
  });
});
