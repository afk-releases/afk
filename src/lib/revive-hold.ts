import type { Actor } from "./domain/jobs";
import { releaseTarget } from "./release-target";

/**
 * A restored board's hold on revives (AFK-3342): no session is resumed until
 * the switch's transcript carry (AFK-2539) has written its CLI transcript
 * where a revive reads it.
 *
 * A board restored from another's store boots with every resting session's
 * resume handle and none of their transcripts. Its clocks wake whatever is
 * due at once, and Claude Code answers "No conversation found" for each
 * handle it resumes, so `watchStart` forgets it (AFK-2212): the session is
 * cold for good, and a carry afterwards has no handle to carry to. So the
 * hold is a fence in code, not a step in the switch's runbook.
 *
 * **The mark is a `settings` row**, `revive_hold`, as JSON. Two things put
 * it there: the server at boot, where the release target the store last
 * booted under (`release_target_booted`, none on a Mac) is not this one's
 * and the store holds a session that could be resumed; and a rehearsal's
 * `deploy/hub/rehearsal-inert.sql`, whose copy keeps the fixture hub's
 * target. While it is `pending`, `revive` refuses every session with a
 * handle; a fresh start still goes, since it has no conversation to lose.
 * The ready sweep leaves due rests due and their cards say why, and role
 * wakes wait, as under the kill switch.
 *
 * **The carry's import clears it** (`settleAfterCarry`) once its stream came
 * whole. A session it was given and could not keep — refused at the hub, or
 * reported by the export as missing or too large — stays held by name with
 * why, and a later carry that keeps it lets it go.
 *
 * **A person may release it**, an Admin at All clients on Settings, which
 * is recorded as their decision. A board never restored has no row, and
 * AFK-2212's forgetting stands there as it was.
 */

export const REVIVE_HOLD_KEY = "revive_hold";
export const BOOTED_TARGET_KEY = "release_target_booted";

export interface UncarriedSession {
  session: string;
  why: string;
}

export interface ReviveHold {
  /** When the hold was put on. */
  since: string;
  /** Why, in a line: what put it on. */
  why: string;
  /** No carry has come whole yet: every session with a handle is held. */
  pending: boolean;
  /** Sessions a carry was given and did not keep, each held with why. */
  uncarried: UncarriedSession[];
}

/** What a held revive's refusal and a held card say while the carry is owed. */
export const PENDING_LINE = "this board was restored and its sessions' transcripts aren't carried yet";

function parse(value: string | null): ReviveHold | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value) as Partial<ReviveHold>;
    return {
      since: typeof v.since === "string" ? v.since : new Date(0).toISOString(),
      why: typeof v.why === "string" ? v.why : "",
      // Anything unreadable holds: a hold that can't be read is still a hold.
      pending: v.pending !== false,
      uncarried: Array.isArray(v.uncarried)
        ? v.uncarried.filter((u): u is UncarriedSession => !!u && typeof u.session === "string" && typeof u.why === "string")
        : [],
    };
  } catch {
    return { since: new Date(0).toISOString(), why: "", pending: true, uncarried: [] };
  }
}

/** The hold in force, or null where nothing is held. */
export async function reviveHold(): Promise<ReviveHold | null> {
  const { getSetting } = await import("./store/bound/settings");
  return parse(await getSetting(REVIVE_HOLD_KEY));
}

/** Why this session's revive is held, or null where it may go. */
export function heldWhy(hold: ReviveHold | null, sessionId: string): string | null {
  if (!hold) return null;
  if (hold.pending) return PENDING_LINE;
  const u = hold.uncarried.find((x) => x.session === sessionId);
  return u ? `its transcript wasn't carried to this board: ${u.why}` : null;
}

/**
 * For the ready sweep and a queued card: why a todo's resting Do is held,
 * read once per tick. Its newest Do is the one a rest revives.
 */
export async function reviveHeldOfTodo(): Promise<(todo: { id?: string }) => Promise<string | null>> {
  const hold = await reviveHold();
  if (!hold) return async () => null;
  if (hold.pending) return async () => PENDING_LINE;
  const { listSessionsFor } = await import("./store/bound/sessions");
  return async (todo) => {
    if (!todo.id) return null;
    const newest = (await listSessionsFor("todo", todo.id)).filter((s) => s.mode === "do").at(-1);
    return newest ? heldWhy(hold, newest.id) : null;
  };
}

/** Thrown where `revive` refuses on the hold, so a route can say 409 rather than 500. */
export class ReviveHeld extends Error {
  readonly reviveHeld = true;
}

/** Whether `e` is the hold's refusal, from whichever copy of this module threw it. */
export function isReviveHeld(e: unknown): e is ReviveHeld {
  return !!e && typeof e === "object" && (e as { reviveHeld?: unknown }).reviveHeld === true;
}

/** Throw where this session's revive is held. */
export async function refuseOnReviveHold(sessionId: string): Promise<void> {
  const why = heldWhy(await reviveHold(), sessionId);
  if (why) throw new ReviveHeld(`Reviving this session is held: ${why}. The carry clears it, or an Admin releases it on Settings.`);
}

async function write(hold: ReviveHold | null): Promise<void> {
  const { deleteSetting, setSetting } = await import("./store/bound/settings");
  if (hold) await setSetting(REVIVE_HOLD_KEY, JSON.stringify(hold));
  else await deleteSetting(REVIVE_HOLD_KEY);
}

/**
 * At boot, before anything can revive: hold revives where the store last
 * booted under another release target and holds a session that could be
 * resumed, then record this one. A store that never recorded one booted
 * under none, as the M5's board does. What it did, for the log, or null.
 */
export async function holdRevivesAtBoot(now = new Date()): Promise<string | null> {
  const settings = await import("./store/bound/settings");
  const { anyResumableSession } = await import("./store/bound/retention");
  const t = releaseTarget();
  const target = t ? `${t.product}/${t.target}` : "";
  const booted = (await settings.getSetting(BOOTED_TARGET_KEY)) ?? "";
  if (booted === target) return null;
  let line: string | null = null;
  if (!(await reviveHold()) && (await anyResumableSession())) {
    const why = `the store last booted under release target ${booted || "none"}, and this server's is ${target || "none"}`;
    await write({ since: now.toISOString(), why, pending: true, uncarried: [] });
    line = `revives are held until the transcripts are carried: ${why}`;
  }
  if (target) await settings.setSetting(BOOTED_TARGET_KEY, target);
  else await settings.deleteSetting(BOOTED_TARGET_KEY);
  return line;
}

export interface CarryOutcome {
  /** Whether the stream came whole, its end frame included. */
  complete: boolean;
  /** Sessions whose transcript the hub kept. */
  kept: string[];
  /** Sessions it was given and refused, or that the export could not send, each with why. */
  uncarried: UncarriedSession[];
}

/**
 * What a carry's import leaves held. A stream cut short changes nothing:
 * the carry is run again. A whole one ends the pending hold; the sessions
 * it could not keep stay held with why, beside any an earlier carry left
 * that this one didn't keep. Where none is left, the hold goes.
 */
export async function settleAfterCarry(out: CarryOutcome, now = new Date()): Promise<ReviveHold | null> {
  const before = await reviveHold();
  if (!out.complete) return before;
  const kept = new Set(out.kept);
  const fresh = new Map(out.uncarried.map((u) => [u.session, u]));
  const left = [
    ...(before?.uncarried ?? []).filter((u) => !kept.has(u.session) && !fresh.has(u.session)),
    ...fresh.values(),
  ];
  const after = left.length
    ? { since: before?.since ?? now.toISOString(), why: before?.why || "a transcript carry", pending: false, uncarried: left }
    : null;
  await write(after);
  return after;
}

/** Thrown where a release finds nothing held. */
export class ReviveHoldConflict extends Error {}

/**
 * A person lets every held revive go before the carry has cleared them,
 * recorded as their decision. A session revived without its transcript
 * then starts afresh, as AFK-2212 says.
 */
export async function releaseReviveHold(args: { person: Actor | null; why: string }): Promise<ReviveHold> {
  const why = args.why.trim();
  if (!why) throw new ReviveHoldConflict("say why you're releasing the hold on revives");
  const before = await reviveHold();
  if (!before) throw new ReviveHoldConflict("no revive is held");
  await write(null);
  const held = before.pending ? "every revive, before the transcripts were carried" : `${before.uncarried.length} session${before.uncarried.length === 1 ? "" : "s"} whose transcript wasn't carried`;
  const { recordDecision } = await import("./approvals");
  await recordDecision({ person: args.person, kind: "setting", what: `Released the hold on revives a restore put on (${held}): ${why}`, scope: { kind: "all" } });
  return before;
}

/**
 * The Settings card's reading: the hold, naming each uncarried session as
 * a person knows it, by its todo's ref and title where it is on one ("FIX-21
 * A fixture Do"), else by its own title.
 */
export async function reviveHoldView(): Promise<{ hold: (ReviveHold & { titles: Record<string, string> }) | null }> {
  const hold = await reviveHold();
  if (!hold) return { hold: null };
  const { getSession } = await import("./store/bound/sessions");
  const { getTodo } = await import("./store/bound/products");
  const titles: Record<string, string> = {};
  for (const u of hold.uncarried) {
    const s = await getSession(u.session).catch(() => undefined);
    if (!s) continue;
    const todo = s.altitude === "todo" ? await getTodo(s.attachId).catch(() => undefined) : undefined;
    titles[u.session] = todo ? `${todo.ref} ${todo.title}` : s.title;
  }
  return { hold: { ...hold, titles } };
}
