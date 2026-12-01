/**
 * What a report of an error thrown in a person's browser says (AFK-2872),
 * and how one fault is told from another. Pure, so the browser's recorder
 * (`BrowserErrorRecorder`), the route that takes a report in and the store
 * share the same rules, and the rules are tested rather than trusted.
 *
 * **A report carries the error and nothing of the person.** How it was
 * caught, the error's name, message and stack, Next's digest where it gave
 * one, the route as `routePattern` writes it, the build baked into the page,
 * the server's build the page last saw, the viewport class, and whether the
 * page has been hidden since it loaded. No user, no agent, no address, and
 * no page content beyond what the error itself carries.
 *
 * **A fault is its fingerprint**, never its text: the error's name, its top
 * stack frame with the origin taken off, and its message with URLs, UUIDs,
 * quoted strings, hex runs and digits normalised out. So one fault naming
 * ten different ids is one group, and the table grows with distinct faults,
 * not with traffic.
 */

/** How a throw was caught: a page's error page, the app's, `window`'s `error`, or an unhandled rejection. */
export const BROWSER_ERROR_KINDS = ["page", "app", "window", "rejection"] as const;
export type BrowserErrorKind = (typeof BROWSER_ERROR_KINDS)[number];

/** The largest body the route reads; past it, 413 before parsing. */
export const BROWSER_ERROR_BODY_MAX = 16 * 1024;
export const BROWSER_ERROR_MESSAGE_MAX = 1000;
export const BROWSER_ERROR_STACK_MAX = 8000;
export const BROWSER_ERROR_NAME_MAX = 120;
export const BROWSER_ERROR_ROUTE_MAX = 300;
/** A build or a digest: a short token, never a sentence. */
export const BROWSER_ERROR_TOKEN = /^[A-Za-z0-9._-]{1,64}$/;
/** At most this many reports leave one page load. */
export const BROWSER_ERROR_REPORTS_PER_LOAD = 5;
/** At most this many groups a build holds; past it, a throw counts in the build's overflow row. */
export const BROWSER_ERROR_GROUPS_PER_BUILD = 500;

/** What the browser sends. */
export interface BrowserErrorReport {
  kind: BrowserErrorKind;
  name: string;
  message: string;
  stack: string;
  /** Next's digest for a throw on the server, where the error page got one. */
  digest: string | null;
  route: string;
  /** The build baked into the page. */
  build: string;
  /** The server's build the page last saw, where it has seen one. */
  serverBuild: string | null;
  viewport: "phone" | "desktop";
  /** Whether the page has been hidden since it loaded. */
  hidden: boolean;
}

/** The message with what varies between throws of one fault taken out. */
export function normaliseMessage(message: string): string {
  return message
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`)]+/gi, "<url>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g, "<str>")
    .replace(/\b(?:0x)?(?=[0-9a-f]*\d)[0-9a-f]{6,}\b/gi, "<hex>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The stack's first frame, with its origin taken off: Chrome's `at f (url)`
 * and Firefox's and Safari's `f@url` alike. Empty where the stack has none.
 */
export function topFrame(stack: string): string {
  for (const raw of stack.split("\n")) {
    const line = raw.trim();
    // Chrome's frames start `at `; Firefox's and Safari's end `@url:line:col`.
    // The line naming the error itself is neither.
    if (!/^at\s/.test(line) && !/@\S*:\d+(?::\d+)?$/.test(line)) continue;
    return line.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^/\s)]+/gi, "").slice(0, 300);
  }
  return "";
}

/** One fault's key: the same for every throw of it, whatever ids it names. */
export function faultKey(e: { name: string; message: string; stack: string }): string {
  return `${e.name}\n${topFrame(e.stack)}\n${normaliseMessage(e.message)}`;
}
