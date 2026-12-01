import type { ParkedAhead } from "./domain/activity";

/**
 * How a park's work ahead of main is said (AFK-7028): on the line afk
 * appends to the todo, on the Inbox's card and in what Revive sends. Pure,
 * so the card's client bundle loads it without the store.
 */

/** The branches, as the line and the card both say them: "s/AFK-1/fix on afk at abc1234". */
export function sayBranches(a: ParkedAhead): string {
  return a.branches.map((b) => `${b.branch} on ${b.repo} at ${b.head.slice(0, 7)}`).join(", ");
}

/** The documents, as the line and the card both say them: "Testing (v12), E2E (v3) and 2 more". */
export function sayDocs(a: ParkedAhead): string {
  const named = a.docs.map((d) => `${d.title} (v${d.version})`);
  if (a.moreDocs > 0) named.push(`${a.moreDocs} more`);
  return named.length <= 1 ? (named[0] ?? "") : `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}`;
}

/** What the todo's line says after its date, which is what a second park at the same state would repeat. */
export function aheadWords(a: ParkedAhead): string {
  const branches = a.branches.length === 0 ? "" : `${a.branches.length === 1 ? "this branch waits" : "these branches wait"} unlanded on afk's remote: ${sayBranches(a)}.`;
  const docs =
    a.docs.length === 0
      ? ""
      : a.branches.length > 0
        ? ` Documents the todo's sessions wrote since the last landing describe that work, not main, until it lands: ${sayDocs(a)}.`
        : ` Documents the todo's sessions wrote since the last landing run ahead of main, and no branch on afk's remote carries a change for them: ${sayDocs(a)}.`;
  return `${branches}${docs}`.trim();
}

/** A piece of the card's sentence: words, or a branch tip the card shows short with its whole hash in a title. */
export type CardPart = string | { head: string };

/** The card's sentence under a parked Do, in parts: what Revive comes back to. */
export function aheadOnCardParts(a: ParkedAhead): CardPart[] {
  const many = a.docs.length + a.moreDocs > 1;
  if (a.branches.length === 0) return [`It left document edits ahead of main, and no branch on afk's remote carries a change for them: ${sayDocs(a)}.`];
  const parts: CardPart[] = ["It left work ahead of main: "];
  a.branches.forEach((b, i) => parts.push(`${i > 0 ? ", " : ""}${b.branch} on ${b.repo} at `, { head: b.head }));
  parts.push(` ${a.branches.length === 1 ? "waits" : "wait"} unlanded`);
  parts.push(a.docs.length === 0 ? "." : `, and ${sayDocs(a)} ${many ? "describe" : "describes"} that work rather than main until it lands.`);
  return parts;
}

/** The card's sentence as plain words, each tip at seven characters. */
export function aheadOnCard(a: ParkedAhead): string {
  return aheadOnCardParts(a)
    .map((p) => (typeof p === "string" ? p : p.head.slice(0, 7)))
    .join("");
}

/** What Revive adds for a parked Do that left work ahead of main. */
export function aheadOnRevive(a: ParkedAhead): string {
  const what = [a.branches.length > 0 ? `${sayBranches(a)} unlanded` : "", a.docs.length > 0 ? `document edits ahead of main (${sayDocs(a)})` : ""].filter(Boolean).join(", and ");
  return ` You left ${what}: land it, or put back what won't land.`;
}
