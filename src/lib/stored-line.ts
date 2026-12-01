/**
 * The first line of what a call through `afk-tool` returns once it stored
 * or handed something off (AFK-7504, on AFK-7489's Screens row): true
 * whether it is later answered, forwarded or withdrawn. Apart from
 * `call-via.ts`, which holds the call's mark on the server, so the
 * transcript reads it in the browser.
 */
export const STORED_LINE = "Stored. Whatever comes of it reaches this session as a message.";

/** Whether a tool's result, as the transcript holds it, is a stored one of a call through `afk-tool`. */
export function isStoredResult(result: string | undefined): boolean {
  return !!result && result.startsWith(STORED_LINE);
}
