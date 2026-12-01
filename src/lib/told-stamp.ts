import type { AmendedDocument } from "./domain/amendments";
import type { DeliveryLeadState } from "./domain/delivery-chains";
import type { DeliveryLeadStamp } from "./store/delivery-lead";
import type { OpsWakeKind } from "./store/ops";
import type { OpsReferenceRead } from "./store/ops-reference";
import type { FindingStamp } from "./findings";
import { TOLD_EVENTS, type ToldEvent } from "./domain/told-events";
export { ROLE_WORDS_EVENTS, TOLD_EVENTS, type RoleWordsEvent, type ToldEvent } from "./domain/told-events";

/**
 * What a told-once teller stamped once its words were told or woken
 * (AFK-5305), carried as `told` on the event those words wrote into the
 * session: the ops wake sweep's rows, proposal marks and review; a told-once
 * reading's claim, by its role and time; the lander's raised setting; the
 * contract sweep's release (AFK-2660); a staging round held as couldn't
 * run, on the attempt that held it (AFK-5510), and a replay's slow steps,
 * on the replay (AFK-6238); the ask checks' daily claim,
 * the Delivery lead's wake, the egress suggestions marked asked, and a
 * role's saved words, deleted once woken with them, so carried whole
 * (AFK-5661), a guardrail hold's ask, by the time it was marked asked
 * (AFK-5993), a delivery verdict's ask of its judge and its tell to its
 * asker, each by the time it was claimed (AFK-9711), and a peer's message saved for a reader's next turn, by the
 * turn's claim (AFK-7385), and the answers to a signed document's
 * amendments, by the claim that took them (AFK-8435), and an exploration's
 * filings and changes handed on to the product manager, by the entries the
 * claim stamped (AFK-10210). The running server puts each back where the session's start fails
 * (`ifStartFails`, AFK-4905); a restart drops those closures, so the boot
 * sweep reads this off the event instead, and so does the lost-tells sweep
 * for a session that came up and then ended without acting on its words
 * (AFK-5650). A start that fails on an OpenBao outage puts nothing back in
 * the running server: the lost-tells sweep puts it back from here once
 * OpenBao is back (AFK-6122), so it outlives a restart in between.
 */
export type ToldStamp =
  | {
      kind: "ops-wake";
      wake: OpsWakeKind;
      subjects: (string | null)[];
      at: string;
      proposals: { target: string; commit: string }[];
      review: boolean;
    }
  | FindingStamp
  | { kind: "setting"; key: string; value: string }
  /** The contract sweep's wake of a consumer's architect for a provider's release (AFK-2660). */
  | { kind: "release"; relationship: string; release: string; at: string }
  /** A staging round held as couldn't run, on the attempt that held it (AFK-5510). */
  | { kind: "replay-round"; replay: string; at: string }
  /** A replay that passed with steps over Q2, told to Q2's owner, on the replay (AFK-6238). */
  | { kind: "replay-slow"; replay: string; at: string }
  | { kind: "ask-checks"; at: string; prev: string | null }
  | { kind: "delivery-lead"; stamp: DeliveryLeadStamp; at: string; before: DeliveryLeadBefore | null }
  | { kind: "egress-asked"; hosts: string[]; at: string }
  /** A guardrail hold's ask of the Security lead, marked asked at `at` (AFK-5993). */
  | { kind: "guardrail"; hold: string; at: string }
  /** A product's Security lead told of a client's click-op platform its hold wrote, stamped at `at` (AFK-11816). */
  | { kind: "platform-told"; hold: string; product: string; at: string }
  /** A delivery verdict's ask of its judge (`asked`) or its tell to the ops manager that asked (`told`), claimed at `at` (AFK-9711). */
  | { kind: "delivery-verdict"; verdict: string; leg: "asked" | "told"; at: string }
  | { kind: "role-words"; job: string; key: string; message: string; event: { type: string; payload: unknown }; wakeLabel: string }
  /** The Security lead's Ops reference wake (AFK-6984): the reference and the version it carried up to, at `at`, and the read that stood before it. */
  | { kind: "ops-reference"; document: string; to: number; at: string; before: Omit<OpsReferenceRead, "productId"> | null }
  /** A peer's message saved for a role's or an exploration's next turn, claimed by that turn at `at` (AFK-7385). */
  | { kind: "peer-saved"; id: string; at: string }
  /** Answered amendments of `document`, claimed told at `at` for the role that keeps it (AFK-8435). */
  | { kind: "amendments"; document: AmendedDocument; ids: string[]; at: string }
  /** A session told its own disk is filling or full (AFK-9717): the filling begun at `since`, and how far it had gone. */
  | { kind: "disk"; session: string; since: string; level: "filling" | "full" }
  /** An exploration's filings and changes handed on to the product manager at `at` (AFK-10210): each history entry, with the stamp the claim took over. */
  | { kind: "hand-on"; entries: { id: number; prev: string | null }[]; at: string };

/** What a Delivery lead wake's stamp put back returns to: the fields `stampDeliveryLead` writes. */
export type DeliveryLeadBefore = Pick<DeliveryLeadState, "seenAt" | "lastDailyAt" | "lastEventWakeAt" | "draftedAt">;

/**
 * Whether words carry a stamp for the lost-tells sweep to put back
 * (AFK-6122): typed to one of {@link TOLD_EVENTS}, with `told` on the
 * payload. The one reading of it, so what `RoleWakes` keeps through an
 * OpenBao outage and what the sweep's outage leg puts back never overlap.
 */
export function carriesStamp(event: { type: string; payload: unknown } | null | undefined): boolean {
  if (!event || !(TOLD_EVENTS as readonly string[]).includes(event.type)) return false;
  return !!(event.payload as { told?: unknown } | null)?.told;
}

/**
 * What a stamp is about (AFK-5650), never when it was written, since each
 * re-tell writes a fresh `at`: the wake's kind and subjects with its
 * proposals and review, the reading and role, the setting's key and value,
 * the replay that held a round or told its slow steps, the Delivery lead's kind of wake, the
 * hosts asked about, the hold asked about, the verdict and which of its
 * legs, the words' role and key, the
 * amended document and the amendments told, the session and filling of its disk,
 * the history entries handed on.
 * The lost-tells sweep's bound is one put-back a day per key {@link stampKeys} gives.
 */
export function stampKey(told: ToldStamp): string {
  if (told.kind === "ops-wake") {
    const proposals = told.proposals.map((p) => `${p.target}@${p.commit}`).join(",");
    return `ops-wake:${told.wake}:${JSON.stringify(told.subjects)}:${proposals}:${told.review ? "review" : ""}`;
  }
  if (told.kind === "finding") return `finding:${told.reading}:${told.role}`;
  if (told.kind === "setting") return `setting:${told.key}=${told.value}`;
  if (told.kind === "release") return `release:${told.relationship}@${told.release}`;
  if (told.kind === "replay-round") return `replay-round:${told.replay}`;
  if (told.kind === "replay-slow") return `replay-slow:${told.replay}`;
  if (told.kind === "ask-checks") return "ask-checks";
  if (told.kind === "delivery-lead") return `delivery-lead:${told.stamp.drafted ? "drafting" : told.stamp.daily ? "daily" : "events"}`;
  if (told.kind === "egress-asked") return `egress-asked:${[...told.hosts].sort().join(",")}`;
  if (told.kind === "guardrail") return `guardrail:${told.hold}`;
  if (told.kind === "platform-told") return `platform-told:${told.hold}:${told.product}`;
  if (told.kind === "delivery-verdict") return `delivery-verdict:${told.verdict}:${told.leg}`;
  if (told.kind === "role-words") return `role-words:${told.job}:${told.key}`;
  if (told.kind === "ops-reference") return `ops-reference:${told.document}@${told.to}`;
  if (told.kind === "peer-saved") return `peer-saved:${told.id}`;
  if (told.kind === "amendments") return `amendments:${told.document}:${[...told.ids].sort().join(",")}`;
  if (told.kind === "disk") return `disk:${told.session}:${told.since}:${told.level}`;
  if (told.kind === "hand-on") return `hand-on:${told.entries.map((e) => e.id).sort((a, b) => a - b).join(",")}`;
  // A new kind of stamp says here what it is about.
  const unkeyed: never = told;
  throw new Error(`no key for a ${(unkeyed as { kind: string }).kind} stamp`);
}

/**
 * The keys a stamp's put-backs are bounded under (AFK-9962): one per
 * amendment for an amendments stamp, since a combined re-tell names rows
 * its single tells already named, and an amendment whose tell stays lost is
 * never told again by anything else; one per history entry for a hand-on
 * stamp (AFK-10210), since nothing tells a change again either; the stamp's
 * own key for every other kind.
 */
export function stampKeys(told: ToldStamp): string[] {
  if (told.kind === "amendments") return told.ids.map((id) => `amendments:${told.document}:${id}`);
  if (told.kind === "hand-on") return told.entries.map((e) => `hand-on:${e.id}`);
  return [stampKey(told)];
}

/** The part of a stamp under `keys`, of those {@link stampKeys} gives it: an amendments stamp's ids or a hand-on stamp's entries narrowed to theirs, any other stamp whole. */
export function stampUnder(told: ToldStamp, keys: readonly string[]): ToldStamp {
  if (told.kind === "hand-on") return { ...told, entries: told.entries.filter((e) => keys.includes(`hand-on:${e.id}`)) };
  if (told.kind !== "amendments") return told;
  return { ...told, ids: told.ids.filter((id) => keys.includes(`amendments:${told.document}:${id}`)) };
}

/**
 * An event with its stamp beside what its payload already carries, typed to
 * one of {@link TOLD_EVENTS} so the lost-tells sweep reads it (AFK-5650).
 */
export const withStamp = <T extends ToldEvent>(type: T, payload: unknown, told: ToldStamp): { type: T; payload: unknown } => ({
  type,
  payload: { ...(payload as object), told },
});
