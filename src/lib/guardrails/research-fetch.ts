import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Where an off-cell research runner may fetch (AFK-1007; AFK-870's
 * correction of 19 Oct, from the ops manager's review). Off-cell, a research
 * turn runs as the M5's user, so the open web is all it may reach: never
 * loopback (afk's front door admits loopback with no identity), a private,
 * link-local, CGNAT (the tailnet) or metadata address, a local or cluster
 * name, or afk's own hosts. It mirrors the gateway's research rules
 * (`research_refused` in `cell-agent/gateway.mts`), and resolves the name
 * too, since a public name can point at a private address.
 *
 * In a pod none of this runs: the pod and its gateway are the boundary.
 * Guardrail code (`.afk/guardrails.yaml` lists `src/lib/guardrails/**`).
 */

const LOCAL_SUFFIXES = [".local", ".localhost", ".localdomain", ".internal", ".svc", ".cluster.local", ".invalid", ".home.arpa", ".lan", ".intranet", ".corp", ".ts.net"];

/** Whether an address is anywhere but the public internet. */
export function privateAddress(address: string): boolean {
  const a = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(a) === 4) {
    const [p, q] = a.split(".").map(Number);
    return (
      p === 0 ||
      p === 10 ||
      p === 127 ||
      (p === 100 && q >= 64 && q <= 127) ||
      (p === 169 && q === 254) ||
      (p === 172 && q >= 16 && q <= 31) ||
      (p === 192 && q === 168) ||
      (p === 198 && (q === 18 || q === 19)) ||
      p >= 224
    );
  }
  if (isIP(a) === 6) {
    if (a === "::" || a === "::1") return true;
    const carried = carriedIPv4(a);
    if (carried) return privateAddress(carried);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(a);
  }
  return true;
}

/** An IPv6 address as its eight 16-bit groups, or null where it isn't one. A dotted IPv4 tail counts as two. */
function ipv6Groups(address: string): number[] | null {
  let a = address.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (isIP(a) !== 6) return null;
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (tail) {
    const [p, q, r, t] = tail.slice(1).map(Number);
    a = a.slice(0, tail.index) + `${((p << 8) | q).toString(16)}:${((r << 8) | t).toString(16)}`;
  }
  const [head, rest] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = rest !== undefined && rest ? rest.split(":") : [];
  const fill = rest !== undefined ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array(fill).fill("0"), ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

/**
 * The IPv4 address an IPv6 one carries, where it carries one: IPv4-mapped
 * (::ffff:0:0/96), IPv4-translated (::ffff:0:0:0/96, SIIT) and
 * IPv4-compatible (::/96) in either written form, NAT64 (64:ff9b::/96 and
 * 64:ff9b:1::/48) and 6to4 (2002::/16). WHATWG URL writes
 * `[::ffff:127.0.0.1]` as `[::ffff:7f00:1]`, and Node's fetch reaches
 * 127.0.0.1 there, so the carried address is the one judged (AFK-2877,
 * AFK-5300). Grafana's address check shares it.
 */
export function carriedIPv4(address: string): string | null {
  const g = ipv6Groups(address);
  if (!g) return null;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zero(0, 5) && (g[5] === 0xffff || g[5] === 0)) return v4(g[6], g[7]);
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return v4(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && (zero(2, 6) || g[2] === 1)) return v4(g[6], g[7]);
  if (g[0] === 0x2002) return v4(g[1], g[2]);
  return null;
}

export type Resolve = (host: string) => Promise<string[]>;

const resolveAll: Resolve = async (host) => (await lookup(host, { all: true })).map((r) => r.address);

/**
 * Why a research fetch of this URL is refused, or null where it may go.
 * `ownHosts` are afk's own (its origin, the tier's, the board's).
 */
export async function researchFetchRefusal(url: string, ownHosts: string[] = [], resolve: Resolve = resolveAll): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "that is not a URL";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return `research fetches the web, not ${u.protocol} URLs`;
  if (u.username || u.password) return "research sends no credentials in a URL";
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || (isIP(host) === 0 && !host.includes("."))) return `${host || "that host"} is not on the open web`;
  if (isIP(host) !== 0) return privateAddress(host) ? `${host} is a private address, not the open web` : "research reaches sites by name, not by address";
  if (LOCAL_SUFFIXES.some((s) => host.endsWith(s))) return `${host} is a local name, not the open web`;
  for (const own of ownHosts.map((h) => h.toLowerCase())) {
    if (own && (host === own || host.endsWith(`.${own}`))) return `${host} is afk's own, which research never reaches`;
  }
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return `${host} does not resolve`;
  }
  const inside = addresses.find(privateAddress);
  if (inside) return `${host} resolves to ${inside}, a private address, not the open web`;
  return null;
}

/** afk's own hosts, as this server knows them: its origin and the board's, where named. */
export function afkOwnHosts(origins: (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const o of origins) {
    if (!o) continue;
    try {
      out.add(new URL(o).hostname.toLowerCase());
    } catch {
      // Not a URL: nothing to add.
    }
  }
  return [...out];
}
