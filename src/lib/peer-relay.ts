/**
 * afk's own relay for `ListAgents` and `SendMessage` between sessions that
 * do not share a machine (AFK-961, part H8 of AFK-805's plan).
 *
 * The CLI's peer tools read one registry, `~/.claude/sessions`, on the
 * machine the CLI runs on. On the M5 that is every session, so they need
 * nothing. In a cell each session is a Sandbox of its own (adr/0071), and the
 * registry in its pod holds only itself: `ListAgents` lists nobody and
 * `SendMessage` reaches nobody.
 *
 * The hub already holds every session's link, and a pod's hooks are answered
 * on the hub over it (`/api/runner/<id>/call`). So the relay is two hooks
 * there, and nothing in the pod:
 * - `ListAgents`: its result gains the hub's other live sessions, named as
 *   `session-name.ts` names them, so a scratch instance's `dev-<port>/`
 *   scoping holds as it does for the CLI's own list;
 * - `SendMessage`: a message to one of them is put into that session as a
 *   platform message, and the deny is how the sender hears it landed, as
 *   the parked-Do delivery (AFK-472) already tells it.
 *
 * It rides the runner's link, never Remote Control, which needs a claude.ai
 * sign-in, so it works on every provider (AFK-837). The relay engages only
 * where one side's runner pulls: two sessions on one Mac keep the CLI's own
 * delivery, with afk's own tags escaped in the message (`cliOwnSend`).
 *
 * A session's relay lists and reaches only its own client's sessions: a hub
 * serves several clients, and they are kept apart (AFK-805's decision 8).
 */

import { PEER_DELIVERED, PEER_HELD } from "./domain/peer-outcomes";
import { escapeOwnTags } from "./speaker";

/** A live session as the relay sees it. */
export interface RelayPeer {
  id: string;
  /** Its name, as `session-name.ts` makes it. */
  name: string;
  /** The client it belongs to, or null where it belongs to none. */
  clientId: string | null;
  /** Whether its runner pulls, i.e. it runs in a cell's pod. */
  pull: boolean;
  /** Mid-turn rather than waiting for its next one. */
  busy: boolean;
}

/** The `[ref]` the relay shows beside a name two live sessions share. */
export function relayRef(id: string): string {
  return id.slice(0, 6);
}

/** A `to` split into its name and the `[ref]` after it, where it has one. */
function parseTo(to: string): { name: string; ref: string | null } {
  const m = /^(.*?)\s*\[([^\]]*)\]\s*$/.exec(to);
  return m ? { name: m[1].trim(), ref: m[2].trim() || null } : { name: to.trim(), ref: null };
}

/** The peers a sender's relay names: live, its own client's, never itself. */
export function relayPeers(sender: RelayPeer, all: readonly RelayPeer[]): RelayPeer[] {
  return all.filter((p) => p.id !== sender.id && p.clientId !== null && p.clientId === sender.clientId);
}

/** What `ListAgents`' result gains for a session in a pod, or null when it gains nothing. */
export function relayRoster(sender: RelayPeer, all: readonly RelayPeer[], asTool = false): string | null {
  if (!sender.pull) return null;
  const peers = relayPeers(sender, all).sort((a, b) => a.name.localeCompare(b.name));
  // A Kiro session's `list_agents` (AFK-6743) is the whole list, with no CLI's list above it.
  const head = asTool
    ? "afk's relay (AFK-961) lists this client's live sessions on the hub other than this one."
    : "afk's relay (AFK-961): this session runs in a pod of its own, so the list above holds only this session.";
  if (peers.length === 0) return `${head} No other session of this client is live on the hub now.`;
  const count = new Map<string, number>();
  for (const p of peers) count.set(p.name, (count.get(p.name) ?? 0) + 1);
  const rows = peers.map((p) => {
    const name = count.get(p.name)! > 1 ? `${p.name} [${relayRef(p.id)}]` : p.name;
    return `- ${name} — ${p.busy ? "busy" : "idle"}`;
  });
  return [
    asTool
      ? `${head} send_message reaches each by the name shown:`
      : `${head} These are this client's other live sessions on the hub, and SendMessage reaches each by the name shown, exactly as it would on one machine:`,
    ...rows,
  ].join("\n");
}

export type RelayTarget =
  | { kind: "peer"; peer: RelayPeer }
  | { kind: "ambiguous"; names: string[] }
  | { kind: "none" };

/**
 * Which live session a `SendMessage` names, where the relay carries it. The
 * relay carries it only where the sender or the target pulls; a name that
 * matches nothing is `none`, and the caller decides whether that is the
 * CLI's to answer (a sender on a Mac) or the relay's (one in a pod, whose
 * CLI can only fail).
 */
export function relayTarget(sender: RelayPeer, to: string, all: readonly RelayPeer[]): RelayTarget {
  const { name, ref } = parseTo(to);
  const named = relayPeers(sender, all).filter((p) => p.name === name);
  // A [ref] the relay never showed (one the CLI minted, say) still finds a
  // name only one live session has.
  const byRef = ref ? named.filter((p) => relayRef(p.id) === ref || p.id === ref) : [];
  const matches = byRef.length > 0 ? byRef : named;
  const carried = matches.filter((p) => sender.pull || p.pull);
  if (carried.length === 1) return { kind: "peer", peer: carried[0] };
  if (carried.length > 1) return { kind: "ambiguous", names: carried.map((p) => `${p.name} [${relayRef(p.id)}]`) };
  return { kind: "none" };
}

/** What the sender's `SendMessage` is told when the relay delivered it. */
export function relayDeliveredReason(to: string): string {
  return `${PEER_DELIVERED} ${to} runs in another pod, so afk's relay delivered your message; it reaches them at their next turn, and their reply comes back to you the same way. Do not resend.`;
}

/**
 * What the sender is told where the session it named was finishing and had
 * not ended by the hook's deadline (AFK-4416): the message waits for that
 * end, then goes as one to a session that has ended.
 */
export function relayHeldForEndReason(to: string): string {
  return `${PEER_HELD} ${to} is finishing, so afk's relay holds your message until it has ended. Then it is saved for that session's revive where it is a Do still on Activity, or heard by its role where it is a standing role's, and otherwise reaches nobody. Do not resend.`;
}

/** What a sender in a pod is told when its `to` names no live peer the relay reaches. */
export function relayNoPeerReason(to: string): string {
  return `Not delivered. No live session of this client is named ${to}. Run ListAgents for the names afk's relay reaches, and send again by one of them.`;
}

/** What the sender is told when its `to` names two live sessions. */
export function relayAmbiguousReason(to: string, names: readonly string[]): string {
  return `Not delivered. ${to} names more than one live session: ${names.join(", ")}. Send again with the [ref] of the one you mean.`;
}

/**
 * The `SendMessage` input the CLI's own delivery sends, where afk carries the
 * message nowhere (AFK-2516): to `named` where a stale address resolved to
 * one, and with afk's own tags escaped in the message, as the relay escapes
 * them (AFK-1722). The CLI puts the words raw inside its
 * `<cross-session-message>` envelope, so without this a session could forge
 * a person's `<afk-message>` block to a peer on its own Mac. Null where the
 * input goes as it is.
 */
export function cliOwnSend(input: Record<string, unknown>, named: string | null): Record<string, unknown> | null {
  const message = typeof input.message === "string" ? escapeOwnTags(input.message) : input.message;
  if (!named && message === input.message) return null;
  return { ...input, ...(named ? { to: named } : {}), message };
}
