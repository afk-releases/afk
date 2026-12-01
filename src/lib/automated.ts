/**
 * Whether a request is software's rather than a person's (AFK-2470): the
 * one rule route timings and the UI usage record both read, so a session's
 * walk of the board neither moves a route's judged readings nor shows in
 * `ui_usage` as somebody's visit.
 *
 * It is read off the user agent:
 * - **None, or one that isn't a browser's.** Every browser's starts
 *   `Mozilla/`. curl, Wget, Python's `urllib` and `requests`, Node's `fetch`
 *   (undici sends `node`), Go and the other HTTP libraries don't.
 * - **A headless Chromium**, which says `HeadlessChrome/<n>`: a script's
 *   Playwright, a cell pod's session browser, afk's own design stills and
 *   accessibility check.
 * - **A session's own browser on the board's machine**, which sends Chrome's
 *   headed agent (`screens.ts`, for Cloudflare's sake) with
 *   `SESSION_AGENT_MARK` on its end, so that no session's browser passes
 *   for a person's anywhere it goes.
 * afk's own agents, `afk-probe` (a place's probes, `probes.ts`) and `afk`
 * (`git-of-record.ts`), are none of a browser's, so the first rule has them.
 *
 * A script that sends a person's agent passes for one: nothing a request
 * carries tells it apart.
 */

/** What a session's browser adds to the end of the agent it sends (AFK-2470). */
export const SESSION_AGENT_MARK = "afk-session";

/** Whether a request with this user agent is software's rather than a person's. */
export function isAutomated(userAgent: string | string[] | null | undefined): boolean {
  const ua = (Array.isArray(userAgent) ? userAgent.join(" ") : (userAgent ?? "")).trim();
  if (!ua.startsWith("Mozilla/")) return true;
  if (/\bHeadlessChrome\//.test(ua)) return true;
  return ua.split(/\s+/).includes(SESSION_AGENT_MARK);
}
