/**
 * What a git host answered a push with, read for its own fault rather than
 * the change's (AFK-4946): the lander tries a push again where the server
 * failed, and ends at once where the host refused what was pushed.
 */

/**
 * The server's own fault in what a git host answered a push with, as a short
 * reason, or null where the answer is about what was pushed (AFK-4946): a
 * `[remote rejected]` whose reason is the server's (GitHub's `Internal Server
 * Error`, `failure`, `fatal error in commit_refs_rules`), or an HTTP 5xx. A
 * non-fast-forward, `fetch first`, a ruleset's or a hook's refusal, and any
 * reason not named here are never a fault, so they end a landing at once.
 */
export function serverFaultOf(text: string): string | null {
  const rejected = /\[remote rejected\][^\n(]*\(((?:internal server error|failure|fatal error[^)\n]*|internal error[^)\n]*|service unavailable|bad gateway|gateway time-?out)[^)\n]*)\)/i.exec(text);
  if (rejected) return rejected[1].trim();
  const http = /(?:returned error:|RPC failed; HTTP|HTTP\/[\d.]+)\s*(5\d\d)\b/i.exec(text);
  return http ? `HTTP ${http[1]}` : null;
}

/** The Request ID GitHub gave an answer, where it gave one: what its support reads. */
export function requestIdOf(text: string): string | null {
  return /request id:?\s*([\w:.-]+)/i.exec(text)?.[1] ?? null;
}
