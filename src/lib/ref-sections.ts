/**
 * A ref's sections on a phone (AFK-3454, P4 of AFK-3411's plan): below `lg`
 * a todo's or an epic's page is a summary, and each of these is a row on it
 * that opens a page of its own at `/todos/<ref>/<section>`. At `lg` and up
 * the ref's page draws every section, so a section's URL replaces itself
 * with the ref's.
 */
export const REF_SECTIONS = ["description", "path", "done-when", "needs", "mentions", "work", "attachments", "todos", "drawn-by"] as const;

export type RefSection = (typeof REF_SECTIONS)[number];

/** Which sections each kind of ref has: an epic has no path, needs, mentions, work or attachments of its own, and a todo no members or drawers. */
export const EPIC_SECTIONS: readonly RefSection[] = ["description", "done-when", "todos", "drawn-by"];
export const TODO_SECTIONS: readonly RefSection[] = ["description", "path", "done-when", "needs", "mentions", "work", "attachments"];

export function isRefSection(s: string): s is RefSection {
  return (REF_SECTIONS as readonly string[]).includes(s);
}

/** A section's name, as its row and its page's header say it. */
export const SECTION_NAME: Record<RefSection, string> = {
  description: "Description",
  path: "Path",
  "done-when": "Done when",
  needs: "Needs",
  mentions: "Mentioned in",
  work: "Work",
  attachments: "Attachments",
  todos: "Todos",
  "drawn-by": "Drawn by",
};

/** A section's own page. */
export function sectionHref(ref: string, section: RefSection): string {
  return `/todos/${encodeURIComponent(ref)}/${section}`;
}

/**
 * A body's opening words as plain text, for the Description row's two lines:
 * a link reads as its words, and emphasis, code, heading and list marks go.
 */
export function bodyPreview(body: string): string {
  return body
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/^#+\s*/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** How many items a criteria list holds: its list items, or 1 for prose. */
export function criteriaCount(text: string): number {
  const items = text.split("\n").filter((l) => /^\s*(?:[-*+]|\d+\.)\s+/.test(l) && !/^\s{2,}/.test(l)).length;
  return items > 0 ? items : 1;
}
