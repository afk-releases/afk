import { getSetting, setSetting } from "./store/bound/settings";
import { storedCards } from "./deferred-questions";
import type { DeferredQuestion } from "./domain/cards";
import { storedRewriteMessage } from "./wakes";
import { adoptionSettled } from "./adoption-grace";
import { sessionTells } from "./session-tells";
import { liveSessions } from "./live-sessions";
import { askerKey } from "./store/inbox-cutover";
import { log } from "./log";

/**
 * The cards already in the Inbox, rewritten once (AFK-764, M5 of AFK-759's
 * plan). Cards stored before AFK-762's rule carry no context for someone
 * arriving cold, some repeat their ref in the header, and some have gone
 * stale. So the first boot of the release carrying AFK-761's chain and
 * AFK-762's rule wakes each asker with an open card, once, to ask again or
 * withdraw. This is a one-off, not the recheck the user put off.
 *
 * Who it reaches is snapshotted at that boot and kept under one setting.
 * Each asker leaves it only once reached, or once nothing ever will reach it,
 * so a wake that fails is tried again rather than lost. That advice came from
 * afk's ops manager (AFK-780): a start dies at once while OpenBao is down, and
 * a landing on 11 Oct took OpenBao out for a minute. The wakes are spaced out,
 * because each is a CLI on the Mac beside the running line. A second boot
 * finds the setting and claims no new askers.
 */
export const STORED_REWRITE_KEY = "stored_card_rewrite";

/** Between one asker's wake and the next, so they don't all spawn at once. */
export const REWRITE_SPACING_MS = 15_000;
/** Between passes over the askers not yet reached. */
export const REWRITE_RETRY_MS = 120_000;
/** How many failed wakes an asker gets before it is given up on. */
export const REWRITE_MAX_TRIES = 10;
/** How long a revived asker has to come up before this pass counts it failed. */
const START_WAIT_MS = 120_000;

/** One asker still owed the message. */
export interface OwedAsker {
  todoId: string | null;
  sessionId: string;
  tries: number;
}

/** The setting's value: when it was claimed, and who is still owed it, by Inbox key. */
export interface RewriteState {
  at: string;
  owed: Record<string, OwedAsker>;
}

/** Each asker of these open cards, once, by its Inbox key: a Do's todo, anyone else's session. */
export function askersOf(cards: readonly Pick<DeferredQuestion, "todoId" | "sessionId">[]): Record<string, OwedAsker> {
  const owed: Record<string, OwedAsker> = {};
  for (const q of cards) owed[askerKey(q)] ??= { todoId: q.todoId, sessionId: q.sessionId, tries: 0 };
  return owed;
}

function readState(): Promise<RewriteState | null> {
  return getSetting(STORED_REWRITE_KEY).then((v) => (v ? (JSON.parse(v) as RewriteState) : null));
}

async function writeState(state: RewriteState): Promise<void> {
  await setSetting(STORED_REWRITE_KEY, JSON.stringify(state));
}

/**
 * Claim the rewrite on its first boot: snapshot who has open cards, under
 * one setting written only where it is absent. Every later boot reads it
 * back, with only the askers not yet reached.
 */
export async function claimRewrite(now = new Date()): Promise<RewriteState> {
  const existing = await readState();
  if (existing) return existing;
  const state: RewriteState = { at: now.toISOString(), owed: askersOf(await storedCards()) };
  if (await setSetting(STORED_REWRITE_KEY, JSON.stringify(state), { ifAbsent: true })) {
    log.info("stored-card-rewrite", `${Object.keys(state.owed).length} asker(s) to wake, once`);
    return state;
  }
  return (await readState())!;
}

/** How one asker's wake went. */
export type RewriteOutcome = "told" | "gone" | "settled" | "failed" | "given up";

/**
 * One pass over the askers not yet reached: each told, in turn, spaced out,
 * and dropped from the setting once told, once it no longer has an open card,
 * or once nothing will ever reach it. A failed wake stays, with its count.
 * What became of each, by key.
 */
export async function rewritePass(
  opts: { spacingMs?: number; startWaitMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Record<string, RewriteOutcome>> {
  const spacing = opts.spacingMs ?? REWRITE_SPACING_MS;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const outcomes: Record<string, RewriteOutcome> = {};
  const start = await readState();
  if (!start) return outcomes;
  let woke = false;
  for (const key of Object.keys(start.owed)) {
    const asker = start.owed[key]!;
    const cards = (await storedCards()).filter((q) => askerKey(q) === key);
    let outcome: RewriteOutcome;
    if (cards.length === 0) outcome = "settled";
    else if (asker.tries >= REWRITE_MAX_TRIES) outcome = "given up";
    else {
      if (woke && spacing > 0) await sleep(spacing);
      woke = true;
      outcome = await wake(asker, cards, opts.startWaitMs ?? START_WAIT_MS);
    }
    outcomes[key] = outcome;
    const state = (await readState())!;
    if (outcome === "failed") state.owed[key] = { ...asker, tries: asker.tries + 1 };
    else delete state.owed[key];
    await writeState(state);
    if (outcome === "given up") log.error("stored-card-rewrite", `gave up on ${key} after ${asker.tries} failed wakes`);
  }
  return outcomes;
}

async function wake(asker: OwedAsker, cards: DeferredQuestion[], startWaitMs: number): Promise<RewriteOutcome> {
  const event = { type: "stored_card_rewrite", payload: { questions: cards.map((q) => q.id) } };
  try {
    const reached = await sessionTells.tellAsker(
      asker,
      (ref) => storedRewriteMessage(ref, cards, asker.todoId !== null),
      event,
    );
    // A parked Do has it saved for its revive (AFK-1649), which tells it.
    if (reached === "saved") return "told";
    if (reached === "told" || reached === "gone") return reached;
    const outcome = await Promise.race([
      reached.startOutcome,
      new Promise<null>((r) => setTimeout(() => r(null), startWaitMs).unref?.()),
    ]);
    return outcome?.up ? "told" : "failed";
  } catch (e) {
    log.error("stored-card-rewrite", `could not wake ${asker.todoId ?? asker.sessionId}`, e);
    return "failed";
  }
}

const running = globalThis as unknown as { __afkStoredRewrite?: boolean };

/**
 * Start the rewrite at boot: once adoption has settled, so a runner still
 * coming back is heard as live rather than revived twice, claim it, then
 * pass over the askers not yet reached until none are left. On `globalThis`,
 * so a dev recompile re-running `register()` never starts a second.
 */
export async function startStoredRewrite(): Promise<void> {
  if (running.__afkStoredRewrite) return;
  running.__afkStoredRewrite = true;
  try {
    while (!adoptionSettled(liveSessions.listLive().map((s) => s.id))) {
      await new Promise((r) => setTimeout(r, 1000));
    }
    let state = await claimRewrite();
    while (Object.keys(state.owed).length > 0) {
      const outcomes = await rewritePass();
      if (Object.keys(outcomes).length > 0) log.info("stored-rewrite", `stored-card rewrite pass: ${JSON.stringify(outcomes)}`);
      state = (await readState())!;
      if (Object.keys(state.owed).length > 0) await new Promise((r) => setTimeout(r, REWRITE_RETRY_MS));
    }
  } finally {
    running.__afkStoredRewrite = false;
  }
}
