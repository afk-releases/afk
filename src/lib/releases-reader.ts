import { isWaiting, type ReleaseGate, type ReleaseMoveSheet, type ReleasesPayload, type ReleasesWaiting } from "./domain/releases";
import type { Delivery, EvidenceItem } from "./domain/declared-tools";
import { approvalWorded } from "./approval-words";
import { onHub } from "./hub";
import { groupsAt, keptRoleWorld } from "./roles";
import { personFrom, personIdOf } from "./sign-in";
import { PRODUCTION_APPROVERS, whoseOf } from "./waiting-on";
import { DOOR_LOGOUT } from "./you";

/**
 * Whose approval Releases and a move's sheet name, read for each reader
 * (AFK-14586, AFK-14591): the kept reading words a Production approver's
 * approval as *your approval*, a step's `changes` gate included, and marks
 * each such line (`approval`, `onApproval`), and this cut words it as the
 * group's for anyone who isn't one of them. Moved out of `releases-read.ts`,
 * which `releasesSeenBy` calls it from.
 */

/** "your", as the kept reading words a Production approver's approval before any reader's cut. */
export const YOUR = "your";

/** The words of a Production approver's approval, `whose` being "your" or the group's (AFK-14586). */
export const APPROVAL_WORDS = {
  stored: (whose: string) => `${whose} approval`,
  asked: (whose: string) => `${whose} approval, once it is asked for`,
  step: (whose: string) => `moves on ${whose} approval`,
  rollback: (whose: string) => `waits on the ops manager's call and ${whose} approval`,
};

/**
 * Who reads Releases' cut (AFK-14586): the reader as `whoseOf` takes them,
 * and whether they are one of the Production approvers at the product, the
 * people a stored Delivery's Inbox item is addressed to (`addresseesOf`).
 */
export interface ReleasesReader {
  id: string | null;
  signOut: string | null;
  approves: boolean;
}

/**
 * The reader a request names, at a product (AFK-14586): on a hub, the person
 * the proxy named, one of its Production approvers where a group they hold
 * reaches it, read from the role world once; a machine, which names no
 * person, is none. A Mac's one person approves everything there is.
 */
export async function releasesReaderOf(req: Request, productId: string, hub = onHub()): Promise<ReleasesReader> {
  const id = personIdOf(personFrom(req));
  if (!hub) return { id, signOut: null, approves: true };
  const approves = !!id && groupsAt(await keptRoleWorld(), id, { kind: "product", id: productId }).some((g) => g.role === "production");
  return { id, signOut: DOOR_LOGOUT, approves };
}

/** Releases' answer as the request's reader reads whose approval (AFK-14586); a reading still under way as it is. */
export async function releasesReadBy(payload: ReleasesPayload | ReleasesWaiting, req: Request): Promise<ReleasesPayload | ReleasesWaiting> {
  if (isWaiting(payload)) return payload;
  return approvalsSeenBy(payload, await releasesReaderOf(req, payload.productId));
}

/**
 * The kept reading as one reader reads whose approval each line waits on
 * (AFK-14586): a Production approver reads *your approval*, as the reading
 * has it, and anyone else the group's, *the Production approvers'
 * approval*, under way rather than theirs, still opening its Inbox item. So
 * a row waits on its reader only where some gate is still theirs.
 */
export function approvalsSeenBy(payload: ReleasesPayload, reader: ReleasesReader): ReleasesPayload {
  const whose = whoseFor(reader);
  if (whose === YOUR) return payload;
  const gate = (g: ReleaseGate) => gateSeen(g, whose);
  return {
    ...payload,
    groups: payload.groups.map((g) => ({
      ...g,
      places: g.places.map((p) => (p.onApproval ? { ...p, line: APPROVAL_WORDS.step(whose) } : p)),
      rows: g.rows.map((r) => {
        const moves = r.moves.map((m) => ({ ...m, gates: m.gates.map(gate) }));
        return { ...r, moves, waitsOnYou: moves.some((m) => m.gates.some((x) => x.mark === "you")) };
      }),
    })),
  };
}

/** Whose approval a reader reads: "your" to a Production approver at the product, a Mac's one person and a machine, the group's to anyone else. */
function whoseFor(reader: ReleasesReader): string {
  return whoseOf(reader.approves ? { ...PRODUCTION_APPROVERS, you: true } : PRODUCTION_APPROVERS, reader);
}

/**
 * A gate as `whose` reads it: a stored or asked approval in `APPROVAL_WORDS`,
 * a `changes` gate's own label with its approval worded (AFK-14591), and a
 * gate on the reader's hand under way rather than theirs. Any other as it is.
 */
function gateSeen<G extends ReleaseGate>(g: G, whose: string): G {
  if (!g.approval) return g;
  const mark = g.mark === "you" ? { mark: "under-way" as const } : {};
  if (g.approval !== "changes") return { ...g, label: APPROVAL_WORDS[g.approval](whose), ...mark };
  return { ...g, label: approvalWorded(g.label, whose), ...(g.detail ? { detail: approvalWorded(g.detail, whose) } : {}), ...(g.lines ? { lines: g.lines.map((l) => approvalWorded(l, whose)) } : {}), ...mark };
}

/** A move's sheet as the request's reader reads whose approval (AFK-14591); a reading still under way as it is. */
export async function moveReadBy(sheet: ReleaseMoveSheet | ReleasesWaiting, req: Request, productId: string): Promise<ReleaseMoveSheet | ReleasesWaiting> {
  if (isWaiting(sheet)) return sheet;
  return moveSeenBy(sheet, await releasesReaderOf(req, productId));
}

/**
 * A move's sheet as one reader reads whose approval its gates and rollbacks
 * wait on (AFK-14591), as `approvalsSeenBy` reads Releases: a gate's reading
 * and the lines under it too, and an evaluated rollback's state.
 */
export function moveSeenBy(sheet: ReleaseMoveSheet, reader: ReleasesReader): ReleaseMoveSheet {
  const whose = whoseFor(reader);
  if (whose === YOUR) return sheet;
  return {
    ...sheet,
    gates: sheet.gates.map((g) => {
      const seen = gateSeen(g, whose);
      return seen === g ? g : { ...seen, reading: g.approval === "changes" ? approvalWorded(g.reading, whose) : seen.label };
    }),
    rollbacks: sheet.rollbacks.map((r) => (r.onApproval ? { ...r, state: APPROVAL_WORDS.rollback(whose) } : r)),
  };
}

/**
 * A `changes` gate worded as the kept reading words a Production approver's
 * approval, *your approval*, whether its judgement was stored naming no
 * reader or, before AFK-14591, as *your approval*: marked by its key, never
 * its words, so each reader's cut words it (`approvalsSeenBy`). Any other
 * line as it is.
 */
export function yourWords(e: EvidenceItem): EvidenceItem {
  if (e.key !== "changes") return e;
  return { ...e, label: approvalWorded(e.label, YOUR), ...(e.detail ? { detail: e.detail.map((l) => approvalWorded(l, YOUR)) } : {}) };
}

/** A step's `changes` gate marked as a Production approver's approval, so each reader's cut words it (AFK-14591); any other gate unmarked. */
export const approvalMark = (e: EvidenceItem): Pick<ReleaseGate, "approval"> => (e.key === "changes" ? { approval: "changes" } : {});

/** An evaluated rollback, marked as waiting on a Production approver's approval for each reader's cut (AFK-14591). */
export const onApprovalOf = (d: Delivery): Pick<ReleaseMoveSheet["rollbacks"][number], "onApproval"> => (d.state === "evaluated" ? { onApproval: true } : {});
