import { format } from "date-fns/format";
import type { MirrorView } from "./mirror";
import { gibWords } from "./size-words";

function hostOf(upstream: string): string {
  try {
    return new URL(upstream).host;
  } catch {
    return upstream;
  }
}

/**
 * How the Connections card says one mirror of a code connection (AFK-2651):
 * "payments-api: fetched 4 Nov 10:12, 0.3 GiB", or why it isn't. Pure and
 * in the browser's bundle.
 */
export function mirrorWords(m: Pick<MirrorView, "name" | "fetchedAt" | "bytes" | "over" | "error" | "bound" | "held" | "refused" | "hostKey" | "upstream">): { text: string; trouble: boolean } {
  if (m.held) return { text: `${m.name}: a fetch ended with afk's server mid-way, so afk stopped fetching it until the fetch's memory bound changes`, trouble: true };
  if (m.over) {
    const size = m.bytes !== null ? ` at ${gibWords(m.bytes)}` : "";
    return { text: `${m.name}: past afk's ${gibWords(m.bound)} bound for a mirror${size}, so afk stopped fetching it`, trouble: true };
  }
  // A Git over HTTPS connection's token the host refused (AFK-9786): the fix is a new token, so the line says where.
  if (m.error && m.refused) {
    // A deploy key the host refused was removed or never added there: no renewal mends it (AFK-10066).
    if (/^ssh:/i.test(m.upstream)) return { text: `${m.name}: ${hostOf(m.upstream)} refused the deploy key, which may have been removed from the repo: add it there again, or change the key in Settings › Connections`, trouble: true };
    return { text: `${m.name}: ${hostOf(m.upstream)} refused the token, which may have lapsed or been revoked: renew it in Settings › Connections`, trouble: true };
  }
  // A deploy key's host whose key changed, or isn't pinned yet (AFK-10066): the error is already in the host-key states' words.
  if (m.error && m.hostKey) return { text: `${m.name}: ${m.error}`, trouble: true };
  if (m.error) return { text: `${m.name}: the last fetch failed: ${m.error}`, trouble: true };
  if (!m.fetchedAt) return { text: `${m.name}: not fetched yet`, trouble: false };
  const size = m.bytes !== null ? `, ${gibWords(m.bytes)}` : "";
  return { text: `${m.name}: fetched ${format(new Date(m.fetchedAt), "d MMM HH:mm")}${size}`, trouble: false };
}
