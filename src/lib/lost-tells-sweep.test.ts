import { afterEach, describe, expect, it, vi } from "vitest";
import * as sessionsStore from "@/lib/store/bound/sessions";
import { appendSessionEvent, createSession, recordSessionStatus, setSessionCliId } from "@/lib/store/bound/sessions";
import { createProduct } from "@/lib/store/bound/products";
import { claimBoardFlags, clearBoardFlags, noteBoardFlag } from "@/lib/store/bound/board-flags";
import type { SessionStatus } from "./domain/sessions";
import { log } from "./log";
import { platformPutBack } from "./lost-tells";
import { LOST_TELLS, sweepLostTells } from "./lost-tells-sweep";
import { KiroConverter } from "./kiro-convert";

/**
 * The lost-tells sweep's day bound over a told-once reading's tells
 * (AFK-9605): a put-back that restored nothing still standing arms nothing,
 * words written before a key's first put-back of the day go back whatever
 * their session, and words written since it stay stamped and are logged
 * once (AFK-5650).
 */

afterEach(() => vi.restoreAllMocks());

let n = 0;
const pause = () => new Promise((r) => setTimeout(r, 5));

/** A board count told to the tech lead at a time of its own, and the words that carried it. */
async function told(cleared = false) {
  const f = { count: `lostTells${++n}`, real: 5, held: 6 };
  const at = new Date(Date.now() + n).toISOString();
  await noteBoardFlag(f, at);
  await claimBoardFlags([f], "tech_lead", at);
  if (cleared) await clearBoardFlags([f], at);
  return { f, event: { type: "board_outgrown", payload: { told: { kind: "finding", reading: "board", role: "tech_lead", at } } } };
}

/** A tech lead session told `words`, a few milliseconds apart, that came up and died before hearing them. */
async function dies(productId: string, ...words: { event: { type: string; payload: unknown } }[]) {
  const row = await createSession("product", productId, "Tech lead", "tech_lead");
  for (const w of words) {
    await appendSessionEvent(row.id, w.event.type, w.event.payload);
    await pause();
  }
  await recordSessionStatus(row.id, "starting");
  await setSessionCliId(row.id, "cli-1");
  await appendSessionEvent(row.id, "sdk", { type: "system", subtype: "status", status: "requesting" });
  await recordSessionStatus(row.id, "error");
  await pause();
  return row.id;
}

/** One tick past the grace, with `running` still mid-turn. */
async function tick(running: string[] = []) {
  await sweepLostTells(new Date(Date.now() + LOST_TELLS.graceMs + 60_000), {
    ...sessionsStore,
    ...platformPutBack,
    liveStatus: (id: string): SessionStatus | null => (running.includes(id) ? "running" : null),
    reviving: () => false,
    adoptionSettled: () => true,
    openBao: () => null,
  });
  await pause();
}

/** How many of the session's events the sweep wrote `told_lost` for. */
const lostOn = async (sessionId: string) => (await sessionsStore.toldLostSince(new Date(Date.now() - 3_600_000).toISOString())).filter((l) => l.sessionId === sessionId).length;
/** Whether the count's stamp went back: untold, it is claimed again. */
const back = async (f: { count: string; real: number }) => (await claimBoardFlags([f], "tech_lead", new Date().toISOString())).length === 1;

/** The sweep's `lost-tells` warnings, through a recorder of the test's own. */
function warnings() {
  const lines: string[] = [];
  vi.spyOn(log, "warn").mockImplementation((from: string, line: string) => {
    if (from === "lost-tells") lines.push(line);
  });
  return lines;
}

describe("the lost-tells bound over a told-once reading (AFK-9605)", () => {
  it("counts a put-back of only cleared findings as none, so a later real loss of the key goes back", async () => {
    const product = (await createProduct(`Lost tells sweep ${++n}`)).id;
    const moot = await dies(product, await told(true));
    await tick();
    expect(await lostOn(moot)).toBe(0);
    const real = await told();
    const later = await dies(product, real);
    await tick();
    expect(await lostOn(later)).toBe(1);
    expect(await back(real.f)).toBe(true);
  });

  it("puts back each of one dead session's tells of a key, not the first alone", async () => {
    const product = (await createProduct(`Lost tells sweep ${++n}`)).id;
    const [one, two] = [await told(), await told()];
    const dead = await dies(product, one, two);
    await tick();
    expect(await lostOn(dead)).toBe(2);
    expect(await back(one.f)).toBe(true);
    expect(await back(two.f)).toBe(true);
  });

  it("puts back a tell written before the key's first put-back, and keeps one written between that and the last", async () => {
    const product = (await createProduct(`Lost tells sweep ${++n}`)).id;
    const first = await dies(product, await told());
    // Written before the first put-back, into a session still mid-turn at it.
    const early = await told();
    const slow = await dies(product, early);
    await tick([slow]);
    expect(await lostOn(first)).toBe(1);
    // Written after the first put-back; the slow session's goes back after it.
    const between = await told();
    const lost = await dies(product, between);
    const lines = warnings();
    await tick();
    expect(await lostOn(slow)).toBe(1);
    expect(await back(early.f)).toBe(true);
    expect(await lostOn(lost)).toBe(0);
    expect(await back(between.f)).toBe(false);
    expect(lines.filter((l) => l.startsWith(lost))).toHaveLength(1);
  });

  it("keeps another session's loss written after the put-back stamped for the day, and logs it once", async () => {
    const product = (await createProduct(`Lost tells sweep ${++n}`)).id;
    await dies(product, await told());
    await tick();
    const again = await told();
    const second = await dies(product, again);
    const lines = warnings();
    await tick();
    await tick();
    expect(await lostOn(second)).toBe(0);
    expect(await back(again.f)).toBe(false);
    expect(lines.filter((l) => l.startsWith(second))).toEqual([expect.stringContaining(`${product}:finding:board:tech_lead`)]);
  });
});

/**
 * A Kiro session's turn, as its engine writes one (AFK-9960): the
 * converter's `init`, the `requesting` status `turn` in `kiro-engine.ts`
 * writes before its prompt, the answer and its `result`.
 */
function kiroTurn(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const conv = new KiroConverter({ emit: (m) => out.push(m), processKey: "kiro:p1", creditPrice: 0.04, cwd: "/w", mcpServers: [] });
  conv.sessionId = "sess_00000000-0000-0000-0000-000000000009";
  conv.model = "claude-opus-5.5";
  conv.beginTurn();
  conv.status("requesting");
  conv.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Heard." } });
  conv.endTurn("end_turn");
  return out;
}

describe("a Kiro session's stamped words (AFK-9960)", () => {
  /** A role on Kiro told a saved peer message and answered amendments, then, where `turns`, a turn, and then ended. */
  async function kiroSession(turns: boolean) {
    const product = (await createProduct(`Lost tells Kiro ${++n}`)).id;
    const row = await createSession("product", product, "Tech lead", "tech_lead");
    await recordSessionStatus(row.id, "starting");
    await setSessionCliId(row.id, "sess_00000000-0000-0000-0000-000000000009");
    const at = new Date().toISOString();
    await appendSessionEvent(row.id, "peer_message_saved", { from: "afk/do/AFK-1", text: "Landed.", told: { kind: "peer-saved", id: `m${n}`, at } });
    await appendSessionEvent(row.id, "amendments_answered", { told: { kind: "amendments", document: "security_lead", ids: [`a${n}`], at } });
    if (turns) for (const m of kiroTurn()) await appendSessionEvent(row.id, "sdk", m);
    await recordSessionStatus(row.id, "ended");
    await pause();
    return row.id;
  }

  /** One tick past the grace, counting which stamps the sweep put back. */
  async function putBack() {
    const put: string[] = [];
    await sweepLostTells(new Date(Date.now() + LOST_TELLS.graceMs + 60_000), {
      ...sessionsStore,
      ...platformPutBack,
      unclaimSavedPeerMessage: async () => (put.push("peer-saved"), 1),
      unclaimAmendmentsTold: async () => (put.push("amendments"), 1),
      liveStatus: () => null,
      reviving: () => false,
      adoptionSettled: () => true,
      openBao: () => null,
    });
    return put.sort();
  }

  it("puts back neither stamp where a Kiro turn heard them, and both where the session ended before one began", async () => {
    const heard = await kiroSession(true);
    expect(await putBack()).toEqual([]);
    expect(await lostOn(heard)).toBe(0);
    const cut = await kiroSession(false);
    expect(await putBack()).toEqual(["amendments", "peer-saved"]);
    expect(await lostOn(cut)).toBe(2);
  });
});
