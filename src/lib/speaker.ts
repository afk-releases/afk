import type { Actor } from "./domain/jobs";

/**
 * Who said a typed message, as the model reads it (AFK-1038, P4 of the
 * multi-user plan).
 *
 * Every message a person types reaches the CLI inside a block afk owns:
 *
 * ```
 * <afk-message from="Sam Okafor" role="Member">
 * Preset it to 10%. Most venues do.
 * </afk-message>
 * ```
 *
 * On a Mac too, where the speaker is always its one person: one shape on
 * every board, and a Mac's history moves to a hub at the cutover with its
 * speakers already named. A slash command stays bare, or it would stop being
 * a command. Anything in the typed text that looks like afk's own tags is
 * escaped, so a person can't speak as somebody else by typing a header.
 *
 * So is everything else a session hears as a user turn that came from
 * another session (AFK-1722): a peer's relayed words, a Do's questions and
 * loose ends routed to its origin, the answers routed back, a wake's task.
 * Those reach the CLI through `sendPlatformMessage` or a speakerless first
 * prompt, and both escape afk's tags, so a session (or a page or repo
 * speaking through one) can't forge a person's block or a peer's wrapper.
 *
 * The transcript keeps the typed text as it was typed: the block is what the
 * CLI hears, never what a viewer reads.
 */

/**
 * The tags afk owns in what the model reads: a person's message, a platform
 * note about people, and the wrapper a relayed peer message arrives in.
 * Opening or closing, in any case, with space anywhere before the name.
 */
const OWN_TAGS = /<(\s*\/?\s*)(afk-message|afk-note|cross-session-message)/gi;

/** A speaker as the header names them: their name now, and their role at the session's scope where they hold one. */
export interface Speaker extends Actor {
  role?: string | null;
}

/** An attribute's value, with what would end it or open a tag taken out. */
function attr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\r\n]+/g, " ");
}

/** Typed text with every lookalike of afk's own tags escaped: `<afk-message` reads `&lt;afk-message`. */
export function escapeOwnTags(text: string): string {
  return text.replace(OWN_TAGS, (_m, between: string, tag: string) => `&lt;${between}${tag}`);
}

/** Whether the text is a slash command the CLI runs, which a header would turn into words. */
export function isSlashCommand(text: string): boolean {
  return /^\/[a-z]/i.test(text.trimStart());
}

/**
 * The typed text as the CLI hears it: inside its speaker's block, or without
 * one for a command or no speaker, a wake's task among them. Escaped either
 * way: a slash command's arguments and a wake's words can carry another
 * session's text as well as a header can.
 */
export function withSpeaker(text: string, speaker: Speaker | null | undefined, event?: number): string {
  if (!speaker || isSlashCommand(text)) return escapeOwnTags(text);
  const role = speaker.role ? ` role="${attr(speaker.role)}"` : "";
  // The message's own event, where the session cites it (AFK-12525): a product manager's record of an answer in words.
  const seq = event === undefined ? "" : ` event="${event}"`;
  return `<afk-message from="${attr(speaker.name)}"${role}${seq}>\n${escapeOwnTags(text)}\n</afk-message>`;
}

/**
 * A platform note that a person not named in the briefing is reading
 * (AFK-1022's answer on AFK-1038): ridden on the session's next turn, never a
 * wake of its own.
 */
export function readingNote(people: readonly Speaker[]): string {
  const names = people.map((p) => (p.role ? `${p.name} (${p.role})` : p.name));
  const who = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `<afk-note>${escapeOwnTags(`${who} ${people.length === 1 ? "is" : "are"} reading this session now.`)}</afk-note>`;
}

/**
 * A platform note that the work changed owner (AFK-1040): ridden on the
 * session's next turn, like a reader's, so the agent asks the right person
 * and sends a disagreement to them.
 */
export function ownerNote(owner: Actor | null, how: "reassigned" | "answered", by?: Actor | null): string {
  const said = !owner
    ? `This work has no owner now${by ? `, by ${by.name}'s change` : ""}: the first person to answer owns it.`
    : how === "answered"
      ? `${owner.name} answered first, so ${owner.name} owns this work now: ask them, and take a disagreement to them.`
      : `${owner.name} owns this work now${by ? `, reassigned by ${by.name}` : ""}: ask them, and take a disagreement to them.`;
  return `<afk-note>${escapeOwnTags(said)}</afk-note>`;
}
