/**
 * A Confluence page's address, as `read_wiki_page` takes one by `url`
 * (AFK-10334): any form Confluence gives a page, and the link targets
 * AFK-10318 writes into page text. Parsing reads no network: a short link is
 * decoded here, never followed, since a redirect from the site can't be
 * followed on a service account's route through `api.atlassian.com`. Pure,
 * so the transcript draws a row's path with it too.
 */

/** Which page an address names: its site where it has one, and the page by id or by space and title. */
export interface WikiAddress {
  /** The site's host, lowercase; null for a `confluence:` target, which names none. */
  site: string | null;
  which: { id: string } | { space: string; title: string };
  /** The address from the space key on, decoded, as the row draws it. */
  path: string;
}

/** The forms `read_wiki_page` takes, as its words name them. */
export const URL_FORMS =
  "/wiki/spaces/KEY/pages/ID, /wiki/pages/viewpage.action?pageId=ID, a /wiki/x/CODE short link, /wiki/display/KEY/Title, or a link target from page text, confluence:SPACE/Title or confluence:ID";

const PAGE_ID = /^\d{1,19}$/;
const SHORT_CODE = /^[A-Za-z0-9_-]{1,11}$/;

/**
 * A `/x/CODE` short link's page id, or null where the code doesn't decode to
 * one. The code is the id as eight little-endian bytes in base64, in
 * Confluence's own alphabet (`-` for `/`, `_` for `+`, the reverse of RFC
 * 4648's base64url), with trailing `A`s and `=` dropped: `Fc1bBw` is
 * 123456789.
 */
export function shortLinkId(written: string): string | null {
  const code = written.replace(/=+$/, "");
  if (!SHORT_CODE.test(code)) return null;
  // atob rather than Buffer, since the transcript draws a row's path with this in the browser.
  const bytes = atob(`${(code.replace(/-/g, "/").replace(/_/g, "+") + "A".repeat(11)).slice(0, 11)}=`);
  if (bytes.length !== 8) return null;
  let id = BigInt(0);
  for (let i = 7; i >= 0; i--) id = (id << BigInt(8)) | BigInt(bytes.charCodeAt(i));
  if (id === BigInt(0) || id > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return id.toString();
}

/** A path segment decoded as Confluence writes one, `+` standing for a space; null where it isn't valid. */
function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

/**
 * The address as given, trimmed, and out of the one pair of angle brackets
 * a Markdown link target holding a space is written in, as page text writes
 * `[Desk guides](<confluence:TWD/Desk guides>)` (AFK-12391).
 */
function unwrapped(url: string): string {
  const said = url.trim();
  return /^<[^<>]*>$/.test(said) ? said.slice(1, -1).trim() : said;
}

/** The address `url` names, or the words refusing it. */
export function wikiAddress(url: string): WikiAddress | { refused: string } {
  const said = unwrapped(url);
  const refused = { refused: `${said} is not the address of a Confluence page: read_wiki_page takes ${URL_FORMS}.` };
  const target = /^confluence:(.+)$/i.exec(said)?.[1];
  if (target !== undefined) {
    if (PAGE_ID.test(target)) return { site: null, which: { id: target }, path: target };
    const slash = target.indexOf("/");
    const space = target.slice(0, slash).trim();
    const title = target.slice(slash + 1).trim();
    if (slash < 1 || !space || !title) return refused;
    return { site: null, which: { space, title }, path: `${space}/${title}` };
  }
  let parsed: URL;
  try {
    // A path alone, as `/wiki/x/CODE`, names no site, so the call's `site`, or the only one read, picks it.
    parsed = new URL(said.startsWith("/") ? `https://site.invalid${said}` : /^[a-z][a-z0-9+.-]*:\/\//i.test(said) ? said : `https://${said}`);
  } catch {
    return refused;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return refused;
  const site = said.startsWith("/") ? null : parsed.hostname.toLowerCase();
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts[0] === "wiki") parts.shift();
  const [head, key, kind, id] = parts;
  if (head === "spaces" && key && kind === "pages" && id && PAGE_ID.test(id)) {
    const slug = parts.slice(4).map(decoded);
    if (slug.some((s) => s === null)) return refused;
    return { site, which: { id }, path: [decoded(key) ?? key, "pages", id, ...slug].join("/") };
  }
  if (head === "pages" && key === "viewpage.action" && parts.length === 2) {
    const pageId = parsed.searchParams.get("pageId") ?? "";
    if (!PAGE_ID.test(pageId)) return refused;
    return { site, which: { id: pageId }, path: `pages/viewpage.action?pageId=${pageId}` };
  }
  if (head === "x" && key && parts.length === 2) {
    const short = shortLinkId(key);
    if (!short) return { refused: `${said} is a short link whose code ${key} doesn't decode to a page's id, so afk didn't follow it.` };
    return { site, which: { id: short }, path: `x/${key}` };
  }
  if (head === "display" && key && kind) {
    const space = decoded(key);
    const title = decoded(parts.slice(2).join("/"));
    if (!space || !title) return refused;
    return { site, which: { space, title }, path: `${space}/${title}` };
  }
  return refused;
}

/**
 * The path a row draws for `url` before a title comes back: from the space
 * key on, decoded. Where the address names no page, its path after `/wiki/`
 * (`x/AAAA` for a short link that doesn't decode), or the address as given.
 */
export function wikiAddressPath(url: string): string {
  const address = wikiAddress(url);
  if ("path" in address) return address.path;
  const said = unwrapped(url);
  const rest = /^(?:https?:\/\/[^/?#\s]+|[^/:?#\s]+)\/(?:wiki\/)?([^#\s]+)$/i.exec(said)?.[1];
  return (rest && decoded(rest)) || said;
}
