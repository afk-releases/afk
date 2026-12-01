/**
 * What a row of the UI usage record says (AFK-660): the route a page view
 * or an action happened on, and the action's name. Pure, so the rules that
 * keep content out of a row are tested rather than trusted.
 *
 * **Routes are patterns.** An id or a ref in the path becomes `[id]` or
 * `[ref]`; a query param that picks a view (`tab`, `list`, `by`, `show`,
 * `kind`) keeps its value when that value is a word, and any other param —
 * one naming a doc, a todo, a search — keeps only its key, as `doc=*`. So
 * `/products/<uuid>?tab=todos&todo=AFK-12` is `/products/[id]?tab=todos&todo=*`.
 *
 * **Action names are what the control says, scrubbed.** A control's own
 * `data-usage` wins; then its `aria-label`; then its visible text. Refs
 * become `<ref>`, runs of digits `#`, and a label longer than a control's
 * label ever is — six words, forty characters — is taken for content (a
 * title on a row) and recorded as the control's role alone. A control whose
 * label carries a name (a product's, an account's) sets `data-usage`. A
 * select and its options show a value rather than say what they do, so
 * they are named by their `aria-label` alone, or by their role.
 */

/** Path segments that are followed by an id, and what the id is called. */
const ID_AFTER: Record<string, string> = {
  // A scope's slug (AFK-829): a product's or a client's name, in effect.
  p: "[slug]",
  c: "[slug]",
  products: "[id]",
  clients: "[id]",
  docs: "[id]",
  sessions: "[id]",
  todos: "[ref]",
};

/** Query params whose value is a view, not a thing: kept when it is a word. */
const VIEW_PARAMS = new Set(["tab", "list", "by", "show", "kind"]);

const WORD = /^[a-z][a-z_-]{0,23}$/;

export function routePattern(pathname: string, search = ""): string {
  const segments = pathname.split("/").filter(Boolean);
  const path = segments.map((s, i) => {
    const after = ID_AFTER[segments[i - 1]];
    if (after) return after;
    // Anything else carrying a digit is an id this table has not met.
    return /\d/.test(s) ? "[id]" : s;
  });
  const params = new URLSearchParams(search);
  const keys = [...new Set(params.keys())].sort();
  const query = keys
    .map((k) => {
      const v = params.get(k) ?? "";
      return VIEW_PARAMS.has(k) && WORD.test(v) ? `${k}=${v}` : `${k}=*`;
    })
    .join("&");
  return "/" + path.join("/") + (query ? `?${query}` : "");
}

/** The controls a click is recorded on, nearest first. */
export const USAGE_TARGETS = [
  "[data-usage]",
  "[role=menuitem]",
  "[role=menuitemradio]",
  "[role=menuitemcheckbox]",
  "[role=tab]",
  "[role=switch]",
  "[role=checkbox]",
  "[role=option]",
  "[role=combobox]",
  "[data-slot=select-trigger]",
  "button",
  "[role=button]",
  "summary",
].join(",");

/** What kind of control it was, the prefix on every action name. */
export function controlRole(el: { tagName: string; getAttribute(n: string): string | null }): string {
  const role = el.getAttribute("role");
  if (role === "combobox" || el.getAttribute("data-slot") === "select-trigger") return "select";
  if (role?.startsWith("menuitem")) return "menu";
  if (role === "tab" || role === "switch" || role === "checkbox" || role === "option") return role;
  return "button";
}

const MAX_WORDS = 6;
const MAX_CHARS = 40;

/** Roles whose visible text is the value chosen, not the control's name. */
export const VALUE_ROLES = new Set(["select", "option"]);

/** Scrub a label: refs and numbers out, whitespace collapsed. */
export function scrubLabel(label: string): string {
  return label
    .replace(/\b[A-Z][A-Z0-9]*-\d+\b/g, "<ref>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * An action's name from what the control says. `explicit` is its
 * `data-usage`, recorded as written; `label` is its `aria-label` or visible
 * text, scrubbed, and dropped for the role alone where it reads as content.
 */
export function actionName(role: string, explicit: string | null, label: string | null): string {
  if (explicit?.trim()) return `${role}: ${explicit.trim()}`;
  const scrubbed = label ? scrubLabel(label) : "";
  if (!scrubbed) return role;
  if (scrubbed.length > MAX_CHARS || scrubbed.split(" ").length > MAX_WORDS) return role;
  return `${role}: ${scrubbed}`;
}

/** Phone below `md`, where the tab bar replaces the sidebar. */
export function viewportClass(): "phone" | "desktop" {
  return window.matchMedia("(min-width: 768px)").matches ? "desktop" : "phone";
}
