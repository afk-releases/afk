import type { AmendedDocument } from "./domain/amendments";

/*
 * The rule on a trust todo's title (AFK-11188), as the roles are told it and
 * their tools describe and check it, apart from `trust-titles.ts`'s judge so
 * a briefing reads it without the store. See `trust-titles.ts` for why.
 */

/** The verbs a trust todo's title opens with, by the document its amendment edits. */
export const TRUST_TITLE_VERBS: Record<AmendedDocument, readonly string[]> = {
  ops_manager: ["Let", "Prevent", "Require", "Reword"],
  security_lead: ["Let", "Prevent", "Require", "Reword"],
  tech_lead: ["Add", "Drop", "Raise", "Lower", "Reword"],
  delivery_lead: ["Add", "Drop", "Raise", "Lower", "Reword"],
  architect: ["Draw", "Remove", "Move", "Reword"],
};

/** What a policy's verbs say Accept does: the Ops policy's, a Working agreement's and the Security standard's. */
const POLICY_MEANING =
  '"Let X do Y" where something becomes allowed, "Prevent X from doing Y" where something stops being allowed, "Require X before Y" where it stays allowed with a new condition, or "Reword …" where nothing any session may do changes';

/** What each verb says Accept does, as the descriptions give it. */
const VERB_MEANINGS: Record<AmendedDocument, string> = {
  ops_manager: POLICY_MEANING,
  security_lead: POLICY_MEANING,
  tech_lead: "Add, Drop, Raise or Lower for a row or target that is added, dropped, raised or lowered, or Reword where no row or target changes",
  delivery_lead: "Add, Drop, Raise or Lower for a rule or weight that is added, dropped, raised or lowered, or Reword where no rule changes",
  architect: "Draw, Remove or Move for a part or line that is drawn, removed or moved, or Reword where nothing drawn changes",
};

/** Every signed document's name, which a trust todo's title leaves out. */
const DOCUMENT_NAMES = ["Ops policy", "Security standard", "Quality register", "Balance standard", "Architecture", "Working agreement"];

/** A title opening with a document's name, as "Ops policy: …" or "afk's Security standard …" did. */
const OPENS_WITH_NAME = new RegExp(`^\\W*(?:\\S+'s\\s+)?(?:${DOCUMENT_NAMES.join("|")})\\b`, "i");

/** The title's first word, stripped of what wraps it. */
function firstWord(title: string): string {
  return /^[^\p{L}]*(\p{L}+)/u.exec(title)?.[1] ?? "";
}

/** Whether a title opens with Reword, the verb afk's judge reads behind. */
export function opensWithReword(title: string): boolean {
  return firstWord(title).toLowerCase() === "reword";
}

/** The verbs as a description says them: "Let, Prevent, Require or Reword". */
export function verbList(document: AmendedDocument): string {
  const verbs = TRUST_TITLE_VERBS[document];
  return `${verbs.slice(0, -1).join(", ")} or ${verbs.at(-1)}`;
}

/** `file_trust`'s `title`, described for the document it amends. */
export function trustTitleDescription(document: AmendedDocument, name: string): string {
  return `The Inbox line for it, saying what the person's Accept does: open with the verb, ${VERB_MEANINGS[document]}; name who or what it reaches; and leave out "${name}", which the Inbox and Audit already give. Where one change widens and narrows, lead with the widening. A title opening with Reword is refused where afk's judge finds the edit changes what any rule allows, forbids, requires or measures`;
}

/**
 * Why a trust todo's title breaks the rule, as a line for the call's voice
 * note, or null where it keeps it. The call still writes the title.
 */
export function trustTitleNote(title: string, document: AmendedDocument): string | null {
  const opens = OPENS_WITH_NAME.test(title)
    ? "a document's name"
    : TRUST_TITLE_VERBS[document].some((v) => v.toLowerCase() === firstWord(title).toLowerCase())
      ? null
      : "no verb of what Accept does";
  if (!opens) return null;
  return `"${title}" opens with ${opens}. A trust todo's title opens with the verb of what Accept does (${verbList(document)}), names who or what it reaches, and leaves out the document's name, which the Inbox and Audit already give. Retitle it with update_todo.`;
}

/** What a role that files trust todos on this document is told of their titles (Verification standard 2.10). */
export function trustTitleRule(document: AmendedDocument, name: string): string {
  return `A trust todo you file is titled by what the user's Accept does: its verb (${verbList(document)}), then who or what the change reaches, without the words "${name}". file_trust, draft_amendment and update_todo refuse a title opening with Reword where afk's judge, reading the edit with the whole ${name}, finds it changes what any rule allows, forbids, requires or measures.`;
}
