import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { privateAddress } from "../guardrails/research-fetch";

/**
 * Where afk's server may send a product's Grafana token (AFK-2877). The
 * base URL is the product's Credentials card entry `GRAFANA_URL`, which the
 * person who pastes `GRAFANA_API_TOKEN` enters beside it, never a session's
 * input: a prompt-injected or cell session that chose the address could
 * send the token anywhere, or have this server read the hub's own network.
 *
 * The same check runs when the ops manager sets a source and again before
 * each poll's fetch, so a person's change on the card takes effect at the
 * next poll, and a name that resolves elsewhere later is caught then. The
 * fetch refuses redirects, so a public address can't hand the token on to
 * a private one.
 */

/** Names that never reach the open web: a cluster's, a LAN's, a tailnet's. */
const LOCAL_SUFFIXES = [".local", ".localhost", ".localdomain", ".internal", ".svc", ".cluster.local", ".invalid", ".home.arpa", ".lan", ".intranet", ".corp", ".ts.net"];

export type Resolve = (host: string) => Promise<string[]>;

const resolveAll: Resolve = async (host) => (await lookup(host, { all: true })).map((r) => r.address);

/**
 * Why `GRAFANA_URL` can't be where the token goes, or null where it can.
 * It never quotes the address back. `ownHosts` are afk's own hosts.
 */
export async function grafanaUrlRefusal(raw: string | null | undefined, ownHosts: string[] = [], resolve: Resolve = resolveAll): Promise<string | null> {
  const text = raw?.trim();
  if (!text) return "GRAFANA_URL isn't on the product's Credentials card";
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return "GRAFANA_URL isn't a URL";
  }
  if (u.protocol !== "https:") return "GRAFANA_URL isn't an https URL";
  if (u.username || u.password) return "GRAFANA_URL carries a user, which the token never travels with";
  if (u.search || u.hash || text.includes("?") || text.includes("#")) return "GRAFANA_URL carries a query or a fragment; it is a base URL alone";
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || (isIP(host) === 0 && !host.includes("."))) return "GRAFANA_URL names a local host, not one on the open web";
  if (isIP(host) !== 0) return privateAddress(host) ? "GRAFANA_URL names a loopback, private, link-local or cluster address" : null;
  if (LOCAL_SUFFIXES.some((s) => host.endsWith(s))) return "GRAFANA_URL names a local or cluster name, not one on the open web";
  for (const own of ownHosts.map((h) => h.toLowerCase())) {
    if (own && (host === own || host.endsWith(`.${own}`))) return "GRAFANA_URL names afk's own host";
  }
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return "GRAFANA_URL's host doesn't resolve";
  }
  if (addresses.length === 0) return "GRAFANA_URL's host doesn't resolve";
  if (addresses.some(privateAddress)) return "GRAFANA_URL's host resolves to a loopback, private, link-local or cluster address";
  return null;
}
