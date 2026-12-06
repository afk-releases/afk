import { describe, expect, it, vi } from "vitest";
import { createAccount } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { PERSONAL_CLIENT_ID } from "./store/clients";
import { recordLimitReading } from "./store/bound/limit-readings";
import { setPool } from "./store/bound/pools";
import { createProduct } from "./store/bound/products";
import { appendSessionEvent, createSession, setSessionSpawnAccount } from "./store/bound/sessions";
import { accountAtLevel, accountForSession, isScopeUnread, ownCallAccount, pickForSession, readSpawnWorld } from "./session-pick";
import { markHolds } from "./limit-marks";
import { readPools } from "./pool-read";
import * as storeSessions from "./store/bound/sessions";
import { sessionAccountHold } from "./account-holds";
import { countStatements } from "./store/connection";
import { connection } from "./store/bound/connection";

/**
 * The pick for one session's next spawn (AFK-2754): its level's pool, and
 * the warm rule, read from when it last called the model.
 */
describe("the pick for a session's next spawn", () => {
  async function aSession() {
    const n = Math.random().toString(36).slice(2);
    const soon = await createAccount(`A soon ${n}`, `/tokens/soon-${n}`, { provider: "anthropic" });
    const last = await createAccount(`Z last ${n}`, `/tokens/last-${n}`, { provider: "anthropic" });
    const client = await createClient(`Warm ${n}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: soon.id }, { accountId: last.id }]);
    const product = await createProduct(`Warm ${n}`, { clientId: client.id });
    const session = await createSession("product", product.id, "Explore");
    return { soon, last, session };
  }

  async function stampedAt(seq: number, at: number) {
    await connection.db.prepare(`UPDATE session_events SET created_at = ?::timestamptz WHERE seq = ?`).run(new Date(at).toISOString(), seq);
  }

  it("keeps a session revived within the hour of its last turn on the account it ran on", async () => {
    const { last, session } = await aSession();
    await setSessionSpawnAccount(session.id, last.id);
    await appendSessionEvent(session.id, "sdk", { type: "result", subtype: "success" });
    expect((await pickForSession(session.id)).account?.id).toBe(last.id);
    // An hour and more after it, the rule decides again.
    const cold = await pickForSession(session.id, { now: Date.now() + 61 * 60_000 });
    expect(cold.account?.id).not.toBe(last.id);
  });

  it("never counts a revive's own wake as a turn: only a turn that ended", async () => {
    const { last, session } = await aSession();
    await setSessionSpawnAccount(session.id, last.id);
    await appendSessionEvent(session.id, "user_input", { text: "woken" });
    expect((await pickForSession(session.id)).account?.id).not.toBe(last.id);
  });

  it("keeps a session whose runner was lost mid-turn on its account, from its last model call (AFK-12431)", async () => {
    const { last, session } = await aSession();
    await setSessionSpawnAccount(session.id, last.id);
    const end = await appendSessionEvent(session.id, "sdk", { type: "result", subtype: "success" });
    const call = await appendSessionEvent(session.id, "sdk", { type: "assistant", message: { model: "claude-opus-5-5", content: [] } });
    await appendSessionEvent(session.id, "runner_lost", {});
    // Its last turn ended 70 minutes before the revive, its last call 10.
    const now = Date.now() + 60 * 60_000;
    await stampedAt(end.seq, now - 70 * 60_000);
    await stampedAt(call.seq, now - 10 * 60_000);
    expect((await pickForSession(session.id, { now })).account?.id).toBe(last.id);
  });

  it("keeps a session that never ended a turn on its account where it called the model within the hour (AFK-12431)", async () => {
    const { last, session } = await aSession();
    await setSessionSpawnAccount(session.id, last.id);
    await appendSessionEvent(session.id, "sdk", { type: "assistant", message: { model: "claude-opus-5-5", content: [] } });
    await appendSessionEvent(session.id, "runner_lost", {});
    expect((await pickForSession(session.id)).account?.id).toBe(last.id);
  });

  it("picks by the pool's order once the last call is over an hour old, whatever the revive's wake wrote since (AFK-12431)", async () => {
    const { last, session } = await aSession();
    await setSessionSpawnAccount(session.id, last.id);
    const call = await appendSessionEvent(session.id, "sdk", { type: "assistant", message: { model: "claude-opus-5-5", content: [] } });
    // The wake's own events, and an API error's stand-in, are no call.
    await appendSessionEvent(session.id, "user_input", { text: "woken" });
    await appendSessionEvent(session.id, "sdk", { type: "system", subtype: "init" });
    await appendSessionEvent(session.id, "sdk", { type: "assistant", message: { model: "<synthetic>", content: [] } });
    await stampedAt(call.seq, Date.now() - 61 * 60_000);
    expect((await pickForSession(session.id)).account?.id).not.toBe(last.id);
  });

  it("gives two picks at once a subscription added since boot, whichever gave it its holder (AFK-5584)", async () => {
    const n = Math.random().toString(36).slice(2);
    const added = await createAccount(`Added ${n}`, `/tokens/added-${n}`);
    const product = await createProduct(`Added ${n}`, { clientId: PERSONAL_CLIENT_ID });
    await setPool({ kind: "product", id: product.id }, [{ accountId: added.id }]);
    const level = { kind: "product" as const, id: product.id };
    const picks = await Promise.all([pickForSession(null, { level, warm: false }), pickForSession(null, { level, warm: false })]);
    expect(picks.map((p) => p.account?.id)).toEqual([added.id, added.id]);
  });

  it("passes over a member that doesn't map the spawn's model", async () => {
    const n = Math.random().toString(36).slice(2);
    const mapped = await createAccount(`Mapped ${n}`, `/tokens/mapped-${n}`, { provider: "bedrock", providerSettings: { region: "eu-west-2" }, modelMap: { "claude-opus-5-5": "eu.opus" } });
    const bare = await createAccount(`Bare ${n}`, `/tokens/bare-${n}`, { provider: "bedrock", providerSettings: { region: "eu-west-2" } });
    await recordLimitReading({ accountId: bare.id, window: "seven_day", resetsAt: new Date(Date.now() + 3_600_000).toISOString(), utilization: 0.1 });
    const client = await createClient(`Models ${n}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: bare.id }, { accountId: mapped.id }]);
    const product = await createProduct(`Models ${n}`, { clientId: client.id });
    const session = await createSession("product", product.id, "Explore");
    const pick = await pickForSession(session.id, { model: "claude-opus-5-5" });
    expect(pick.account?.id).toBe(mapped.id);
    expect(pick.passed).toEqual([expect.objectContaining({ accountId: bare.id, kind: "model" })]);
  });

  it("judges the holder and picks from one read of the pools, given what the spawn read (AFK-3417)", async () => {
    const { soon, session } = await aSession();
    const world = await readSpawnWorld(session.id);
    const counted = await countStatements(async () => {
      expect(await sessionAccountHold(session.id, world)).toBeNull();
      return (await pickForSession(session.id, { world, warm: false })).account?.id;
    });
    expect(counted.value).toBe(soon.id);
    expect(counted.statements.filter((t) => /\bFROM accounts\b|account_pool_members/.test(t))).toEqual([]);
    // Given nothing, each reads the pools for itself.
    const alone = await countStatements(() => pickForSession(session.id, { warm: false }));
    expect(alone.statements.some((t) => /\bFROM accounts\b|account_pool_members/.test(t))).toBe(true);
  });
});

/*
 * AFK-6738: a Kiro account in a pool. A spawn takes one that maps its model
 * (AFK-6741) and passes over one that doesn't, as it would a Bedrock
 * account; research picks a Claude Code account, never a Kiro one, and finds
 * none in a pool of only Kiro ones; afk's own one-turn calls run on the Kiro
 * account the pick gives, and borrow no Claude account (AFK-7009).
 */
describe("a Kiro account in a pool (AFK-6738)", () => {
  async function aPool(withClaude: boolean) {
    const n = Math.random().toString(36).slice(2);
    const kiro = await createAccount(`Kiro ${n}`, `/tokens/kiro-${n}`, {
      provider: "kiro",
      providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
      modelMap: { "claude-opus-5-5": "claude-opus-5.5", sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-5.5" },
    });
    const claude = withClaude ? await createAccount(`Claude ${n}`, `/tokens/claude-${n}`, { provider: "anthropic" }) : null;
    const client = await createClient(`Kiro pool ${n}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: kiro.id }, ...(claude ? [{ accountId: claude.id }] : [])]);
    const product = await createProduct(`Kiro pool ${n}`, { clientId: client.id });
    const session = await createSession("product", product.id, "Explore");
    return { kiro, claude, product, session };
  }

  it("gives a session's spawn a pool's only Kiro account where it maps the job's model, and passes it over where it doesn't (AFK-6741)", async () => {
    const { kiro, session } = await aPool(false);
    const mapped = await pickForSession(session.id, { model: "claude-opus-5-5", warm: false });
    expect(mapped.account?.id).toBe(kiro.id);
    expect(mapped.passed).toEqual([]);
    const unmapped = await pickForSession(session.id, { model: "claude-fable-5-1", warm: false });
    expect(unmapped.account).toBeNull();
    expect(unmapped.passed).toEqual([expect.objectContaining({ accountId: kiro.id, kind: "model", why: expect.stringContaining("doesn't map claude-fable-5-1") })]);
  });

  it("gives research under a Do on a Kiro account, and afk's own calls, the Kiro account it runs on (AFK-7049)", async () => {
    const { kiro, claude, product, session } = await aPool(true);
    // The parent ran on the Kiro account within the hour, so the warm rule would keep it there.
    await setSessionSpawnAccount(session.id, kiro.id);
    await appendSessionEvent(session.id, "sdk", { type: "result", subtype: "success" });
    expect((await pickForSession(session.id)).account?.id).toBe(kiro.id);
    expect(claude).not.toBeNull();
    // A Kiro seat is windowed, so the pick puts it ahead of a paid account, as it does a subscription.
    expect(await accountAtLevel({ kind: "product", id: product.id }, { model: "sonnet" })).toMatchObject({ id: kiro.id });
    expect(await ownCallAccount(session.id)).toMatchObject({ id: kiro.id });
  });

  it("gives afk's own calls and research a pool's only Kiro account (AFK-7009, AFK-7049)", async () => {
    const { kiro, product, session } = await aPool(false);
    expect(await accountAtLevel({ kind: "product", id: product.id }, { model: "sonnet" })).toMatchObject({ id: kiro.id });
    // A session not yet spawned: its calls take the pick for its next spawn.
    expect(await ownCallAccount(session.id)).toMatchObject({ id: kiro.id });
    expect((await pickForSession(session.id)).account?.id).toBe(kiro.id);
  });

  it("borrows no Claude account from the client for a product whose own pool is Kiro alone (AFK-7009)", async () => {
    const { kiro, product } = await aPool(true);
    await setPool({ kind: "product", id: product.id }, [{ accountId: kiro.id }]);
    const at = { kind: "product" as const, id: product.id };
    expect(await accountAtLevel(at, { model: "sonnet" })).toMatchObject({ id: kiro.id });
    // A model the seat doesn't map leaves the call with no account, as a held pool does, rather than the client's Claude.
    const none = await accountAtLevel(at, { model: "claude-fable-5-1" });
    expect(none).toBeNull();
  });
});

/*
 * AFK-13269: a session whose scope can't be read, by a store error or a todo
 * that isn't there, has nothing picked for it, where it once took All
 * clients' pool; a pick naming no session still takes All clients'.
 */
describe("a session whose scope can't be read (AFK-13269)", () => {
  async function aWorld() {
    const n = Math.random().toString(36).slice(2);
    const own = await createAccount(`Own ${n}`, `/tokens/own-${n}`, { provider: "anthropic" });
    const everyone = await createAccount(`Everyone ${n}`, `/tokens/everyone-${n}`, { provider: "anthropic" });
    await setPool({ kind: "all" }, [{ accountId: everyone.id }]);
    const client = await createClient(`Unread ${n}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: own.id }]);
    const product = await createProduct(`Unread ${n}`, { clientId: client.id });
    return { own, everyone, product, n };
  }

  /** The store failing to read this one session's row, every other read as it is. */
  function failingRead(sessionId: string) {
    const real = storeSessions.getSession;
    return vi.spyOn(storeSessions, "getSession").mockImplementation(async (id: string) => {
      if (id === sessionId) throw new Error("the store went away");
      return await real(id);
    });
  }

  it("refuses the pick, the spawn's account and afk's own calls where the scope read throws", async () => {
    const { product } = await aWorld();
    const session = await createSession("product", product.id, "Explore");
    const read = failingRead(session.id);
    try {
      const refused = await pickForSession(session.id, { warm: false }).catch((e: unknown) => e);
      expect(isScopeUnread(refused)).toBe(true);
      expect((refused as Error).message).toMatch(/scope couldn't be read.*the store went away/);
      expect(isScopeUnread(await accountForSession(session.id).catch((e: unknown) => e))).toBe(true);
      expect(isScopeUnread(await readSpawnWorld(session.id).catch((e: unknown) => e))).toBe(true);
      expect(await ownCallAccount(session.id)).toBeNull();
    } finally {
      read.mockRestore();
    }
  });

  it("refuses the pick for a Do whose todo isn't there", async () => {
    const { n } = await aWorld();
    const session = await createSession("todo", `gone-${n}`, "Do", "do");
    const refused = await pickForSession(session.id, { warm: false }).catch((e: unknown) => e);
    expect(isScopeUnread(refused)).toBe(true);
    expect((refused as Error).message).toMatch(/isn't there/);
    expect(await ownCallAccount(session.id)).toBeNull();
  });

  it("keeps a usage window's mark holding rather than moving it onto All clients' pool", async () => {
    const { own, product } = await aWorld();
    const session = await createSession("product", product.id, "Explore");
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const read = failingRead(session.id);
    try {
      const mark = { id: session.id, limitedUntil: until, limitedAccountId: own.id };
      expect(await markHolds(mark, await readPools(), Date.now())).toEqual({ holds: true, moved: false, accountNow: null, backAt: null });
    } finally {
      read.mockRestore();
    }
  });

  it("still picks from All clients' pool where no session is named, and from the client's where the read passes", async () => {
    const { own, everyone, product } = await aWorld();
    expect((await pickForSession(null, { warm: false })).account?.id).toBe(everyone.id);
    const session = await createSession("product", product.id, "Explore");
    expect((await pickForSession(session.id, { warm: false })).account?.id).toBe(own.id);
  });
});
