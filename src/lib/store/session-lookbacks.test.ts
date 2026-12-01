import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";
import { READ_DETAIL_MAX, READ_WHAT_MAX } from "./reach";
import { turnReadWhole } from "../inbox/stuck-history";

/**
 * Reads over a session's events past the count one statement reads
 * (AFK-8984): each once stopped at its newest or first N events and
 * answered "none" for what lay beyond, and now pages on, seeks by type, or
 * says it was cut. Each test puts the event sought behind more than the
 * old count.
 */
const conn = openConnection(TEST_DB);
const store = storeOver(conn);

/** `n` events of one type and payload, in one statement, after whatever the session has. */
async function filler(sessionId: string, n: number, type: string, payload: object) {
  await conn.db.prepare("INSERT INTO session_events (session_id, type, payload) SELECT ?, ?, ?::json FROM generate_series(1, ?)").run(sessionId, type, JSON.stringify(payload), n);
}

let n = 0;
async function aSession(job: "do" | "ops_manager" = "ops_manager") {
  const product = await store.createProduct(`Lookbacks ${(n += 1)}`);
  return store.createSession("product", product.id, "Look-backs", job);
}

const said = (text: string) => ({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text }], usage: { input_tokens: 7 } } });
const toolOnly = { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", name: "Bash" }] } };

describe("session look-backs past the old counts (AFK-8984)", () => {
  it("routeHoldOf reads a route's wake behind 1,000 later routed questions", async () => {
    const s = await aSession();
    await store.appendSessionEvent(s.id, "status", { status: "starting" });
    await store.appendSessionEvent(s.id, "route_woken", {});
    await filler(s.id, 1_200, "questions_routed", { todo: "AFK-1" });
    expect(await store.routeHoldOf(s.id)).toEqual({ wokenByRoute: true, askingTodos: ["AFK-1"] });
  });

  it("toldHeard finds the turn that took the words up behind 2,000 sdk events, and no longer counts that many as heard", async () => {
    const s = await aSession();
    const told = await store.appendSessionEvent(s.id, "user_input", { text: "told" });
    await store.appendSessionEvent(s.id, "sdk", { type: "system", subtype: "status", status: "requesting" });
    await filler(s.id, 2_100, "sdk", toolOnly);
    expect(await store.toldHeard(s.id, told.seq)).toBe(false);
    await store.appendSessionEvent(s.id, "sdk", { type: "result", is_error: false });
    expect(await store.toldHeard(s.id, told.seq)).toBe(true);
  });

  it("toldHeard reads a Kiro turn as heard, by the `requesting` its engine writes before the prompt (AFK-9960)", async () => {
    const s = await aSession("do");
    const told = await store.appendSessionEvent(s.id, "user_input", { text: "told" });
    await store.appendSessionEvent(s.id, "sdk", { type: "system", subtype: "init", afk_engine: "kiro", session_id: "sess_1" });
    await store.appendSessionEvent(s.id, "sdk", { type: "system", subtype: "status", status: "requesting", session_id: "sess_1" });
    await store.appendSessionEvent(s.id, "sdk", said("Heard."));
    await store.appendSessionEvent(s.id, "sdk", { type: "result", is_error: false, session_id: "sess_1" });
    expect(await store.toldHeard(s.id, told.seq)).toBe(true);
  });

  it("lastTurnSaidNothing reads a turn's words behind 2,000 of its wordless rows", async () => {
    const s = await aSession();
    await store.appendSessionEvent(s.id, "sdk", { type: "result", is_error: false });
    await filler(s.id, 2_100, "sdk", toolOnly);
    await store.appendSessionEvent(s.id, "sdk", said("Done, and here is why."));
    await store.appendSessionEvent(s.id, "sdk", { type: "result", is_error: false });
    expect(await store.lastTurnSaidNothing(s.id)).toBe(false);
  });

  it("sessionWarmth and lastSaidBySession find the newest turn behind 2,000 later events", async () => {
    const s = await aSession();
    await store.appendSessionEvent(s.id, "sdk", said("The last thing I said."));
    await filler(s.id, 2_100, "status", { status: "idle" });
    const warmth = await store.sessionWarmth(s.id);
    expect(warmth.lastAt).not.toBeNull();
    expect(warmth.contextTokens).toBe(7);
    expect((await store.lastSaidBySession([s.id])).get(s.id)?.text).toBe("The last thing I said.");
    // Words behind 200 more wordless turns, past the first page of turns, too.
    const t = await aSession();
    await store.appendSessionEvent(t.id, "sdk", said("Older words."));
    await filler(t.id, 2_300, "sdk", toolOnly);
    expect((await store.lastSaidBySession([t.id])).get(t.id)?.text).toBe("Older words.");
  });

  it("parkedEndsBySession reads why a Do parked behind 50 later events, and an error after it", async () => {
    const s = await aSession("do");
    await store.appendSessionEvent(s.id, "session_ended", { by: "afk", parked: "waiting on AFK-1" });
    await filler(s.id, 60, "status", { status: "idle" });
    expect((await store.parkedEndsBySession([s.id]))[s.id]).toMatchObject({ parked: "waiting on AFK-1", error: null });
    await store.appendSessionEvent(s.id, "error", { message: "the runner was lost", lost: true });
    await filler(s.id, 60, "status", { status: "idle" });
    expect((await store.parkedEndsBySession([s.id]))[s.id].error).toMatchObject({ message: "the runner was lost", lost: true });
    // An error before the newest end is no error now.
    await store.appendSessionEvent(s.id, "session_ended", { by: "afk", parked: "again" });
    expect((await store.parkedEndsBySession([s.id]))[s.id]).toMatchObject({ parked: "again", error: null });
  });

  it("wakesSince reads back past its page until the caller's turn is whole, and no further", async () => {
    const s = await aSession();
    const since = new Date(Date.now() - 60_000).toISOString();
    const types = ["status", "peer_message_revived", "questions_routed"];
    await store.appendSessionEvent(s.id, "peer_message_revived", { from: "afk/do/AFK-1" });
    await store.appendSessionEvent(s.id, "status", { status: "running" });
    // The turn's start falls first in the second page, so only reading one more finds what woke it.
    await filler(s.id, 39, "questions_routed", { todo: "AFK-2" });
    const read = (await store.wakesSince([{ sessionId: s.id, since }], types, turnReadWhole)).get(s.id)!;
    expect(read.map((e) => e.type).slice(0, 2)).toEqual(["peer_message_revived", "status"]);
    expect(read).toHaveLength(41);
    // A turn whole within the newest page reads that page alone.
    const t = await aSession();
    await filler(t.id, 30, "questions_routed", { todo: "AFK-2" });
    await store.appendSessionEvent(t.id, "peer_message_revived", { from: "afk/do/AFK-1" });
    await store.appendSessionEvent(t.id, "status", { status: "running" });
    expect((await store.wakesSince([{ sessionId: t.id, since }], types, turnReadWhole)).get(t.id)).toHaveLength(20);
  });
});

describe("a client's log of afk's reads (AFK-8984)", () => {
  it("keeps a long what and detail cut, saying how much it left out", async () => {
    const client = await store.createClient(`Reads ${(n += 1)}`);
    const s = await aSession();
    await store.recordAfkRead({ sessionId: s.id, clientId: client.id, kind: "history", what: "w".repeat(READ_WHAT_MAX + 3), detail: "d".repeat(READ_DETAIL_MAX + 12_345) });
    const [row] = await store.afkReadsOf(client.id);
    expect(row.what).toBe(`${"w".repeat(READ_WHAT_MAX)}… (cut: 3 more characters not kept)`);
    expect(row.detail).toBe(`${"d".repeat(READ_DETAIL_MAX)}… (cut: 12,345 more characters not kept)`);
    await store.recordAfkRead({ sessionId: s.id, clientId: client.id, kind: "history", what: "short", detail: "short" });
    expect((await store.afkReadsOf(client.id))[0]).toMatchObject({ what: "short", detail: "short" });
  });
});
