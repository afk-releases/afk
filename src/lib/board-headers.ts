/**
 * What every response from the board's origin says about who may frame it,
 * and where its URLs go (AFK-1154). A card's answer reaches the classifier
 * as the user's own words, and on the Mac a framed board is signed in from
 * any origin, so nothing frames it: the board frames designs from their own
 * origin (`design-origin.ts`, a listener of its own with its own CSP), and
 * nothing of afk's frames the board. `X-Frame-Options` is for a browser that
 * predates `frame-ancestors`.
 *
 * The proxy sends these on every response it makes or passes. A header it
 * sends replaces the one a route sets, and so does one from `next.config.ts`
 * `headers()`, so the CSP is left off the routes that serve stored bytes
 * ({@link OWN_CSP}): their sandbox (`stored-file-headers.ts`, AFK-843) names
 * `frame-ancestors 'none'` itself.
 *
 * Script runs only where the response's own nonce says so (AFK-1245), so
 * HTML injected into a page can't run script with the whole API behind it.
 * The proxy makes a nonce per request and puts the CSP on the request as well
 * as the response: Next reads the nonce from the request's
 * `content-security-policy` and stamps it on every script it renders, and
 * `'strict-dynamic'` trusts what those scripts load. Reading the header makes
 * every page dynamic, which the root layout's cookie made them already. A
 * worker is named apart (`sw.js`): `'strict-dynamic'` covers scripts, and a
 * worker's script would otherwise fall back to `script-src`'s nonce, which
 * `register()` can't carry.
 */
export function boardCsp(nonce: string): string {
  return `script-src 'nonce-${nonce}' 'strict-dynamic'; worker-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`;
}

/** A fresh nonce for one request: 128 random bits, base64. */
export function newNonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

export const BOARD_HEADERS: Record<string, string> = {
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
};

/** The routes that send `storedFileHeaders`' CSP of their own. */
export const OWN_CSP =
  /^\/api\/(assets\/[^/]+|designs\/[^/]+\/(stills\/[^/]+\/.+|pdf\/[^/]+)|slides\/[^/]+\/clip|products\/[^/]+\/journeys\/[^/]+\/recordings\/[^/]+|products\/[^/]+\/stills\/[^/]+\/image|sessions\/[^/]+\/(question-image|attachments\/[^/]+)|questions\/[^/]+\/image)$/;

/** The headers for a response to `path`, whose CSP is `csp` unless its route sends its own. */
export function boardHeaders(path: string, csp: string): Record<string, string> {
  return OWN_CSP.test(path) ? BOARD_HEADERS : { ...BOARD_HEADERS, "content-security-policy": csp };
}
