import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { privateAddress } from "../guardrails/research-fetch";
import { ConnectionRefused, HostUnresolved } from "./types";

/**
 * Whether afk may send a client's credential to a git host (AFK-9808's term
 * 4), for every git connection to call at each check and fetch: the host
 * resolves to no loopback, private, link-local or cluster address.
 *
 * Where git reaches the host itself, afk resolves the name, refuses an inside
 * address or no address at all, and pins git to the addresses it checked, so
 * a rebind can't move the credential inside. Where the installation's proxy
 * carries git there (`proxy.url`, AFK-2633: HTTPS_PROXY past NO_PROXY, as
 * curl reads them), the proxy resolves the name and afk's server may resolve
 * no outside name at all, so the rule is the Security lead's for a proxied
 * hub (AFK-9972, amendment AFK-10025): an inside address in any encoding and
 * a local or cluster name are refused, the server still resolves the name
 * and refuses an inside answer, a name it gets no answer for goes to the
 * proxy, whose egress rules decide it, and nothing is pinned.
 */

/** The environment variables the check reads, as `process.env` holds them. */
export type Env = Record<string, string | undefined>;

/**
 * What a host passed with: git's `http.curloptResolve` pin, or null; the
 * address checked, which ssh is pointed at (AFK-9811), or null where the
 * proxy resolves the name; and the proxy that carries git there, as
 * `host:port`, or null.
 */
export interface HostPass {
  pin: string | null;
  address: string | null;
  proxy: string | null;
}

/** Where the check reads the world: the process's environment, the name's addresses, and the pod's DNS search list. */
export interface HostWorld {
  env: Env;
  resolve: (host: string) => Promise<string[]>;
  resolvConf: () => string;
}

const realWorld: HostWorld = {
  env: process.env,
  resolve: async (host) => (await lookup(host, { all: true })).map((r) => r.address),
  resolvConf: () => {
    try {
      return readFileSync("/etc/resolv.conf", "utf8");
    } catch {
      return "";
    }
  },
};

/** Names that are never on the open web, whatever they resolve to. */
const LOCAL_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".svc", ".cluster.local", ".home.arpa", ".invalid", ".lan", ".intranet", ".corp"];

/**
 * A host as a URL's parser leaves it: an address in any encoding (`0x7f.1`,
 * `2130706433`, `[::ffff:7f00:1]`) as its plain form, lower case, with no
 * brackets and no trailing dot.
 */
export function plainHost(host: string): string {
  const bare = host.trim().replace(/^\[|\]$/g, "");
  let out = bare;
  try {
    out = new URL(`https://${isIP(bare) === 6 ? `[${bare}]` : bare}/`).hostname;
  } catch {
    // Not a host a URL takes: checked as written.
  }
  return out.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

/** The cluster's own domain, from the pod's search list (`<ns>.svc.<domain> svc.<domain> <domain>`), or null off a cluster. */
export function clusterDomain(resolvConf: string): string | null {
  for (const line of resolvConf.split("\n")) {
    const m = /^\s*search\s+(.+)$/.exec(line);
    const svc = m?.[1].split(/\s+/).find((d) => d.startsWith("svc."));
    if (svc) return svc.slice("svc.".length).replace(/\.$/, "").toLowerCase();
  }
  return null;
}

/** Whether a name is a local or cluster one: one label, `localhost`, a local suffix, or under the cluster's own domain. */
function localName(host: string, cluster: string | null): boolean {
  if (host === "localhost" || !host.includes(".")) return true;
  if (LOCAL_SUFFIXES.some((s) => host.endsWith(s))) return true;
  return cluster !== null && (host === cluster || host.endsWith(`.${cluster}`));
}

/**
 * The proxy git takes to `host` over HTTPS, as curl reads the environment:
 * `https_proxy`, `HTTPS_PROXY`, then `all_proxy` and `ALL_PROXY`, unless
 * `no_proxy` or `NO_PROXY` names the host, the whole of it or a domain it is
 * under, or is `*`. Null where git reaches the host itself.
 */
export function proxyFor(host: string, env: Env = process.env): URL | null {
  const raw = env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY;
  if (!raw?.trim()) return null;
  const h = plainHost(host);
  const no = (env.no_proxy ?? env.NO_PROXY ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  for (const entry of no) {
    if (entry === "*") return null;
    const name = plainHost(entry.replace(/^\*?\./, ""));
    if (h === name || h.endsWith(`.${name}`)) return null;
  }
  try {
    return new URL(raw.includes("://") ? raw : `http://${raw}`);
  } catch {
    return null;
  }
}

/** A proxy as afk names it, `host:port`, never its user name or password. */
export function proxyWords(proxy: URL): string {
  return proxy.port ? `${proxy.hostname}:${proxy.port}` : proxy.hostname;
}

/**
 * How long the server waits on a name it resolves for a proxied host,
 * before it leaves the name to the proxy. A resolver that answers at all
 * answers within a few hundred milliseconds, and one behind a proxy that
 * resolves nothing outside times out at its own 5 s; 2 s leaves the Check
 * three quarters of its 8 s bound (`GIT_CHECK_BOUND`) for git's own read.
 * An object so a test can shorten it.
 */
export const PROXIED_LOOKUP = { ms: 2_000 };

/** What a host check takes beside the host: a deadline, the refusal for missing it, and the world a test stands in. */
export interface HostCheckOptions {
  deadline?: number;
  late?: (who: string) => Error;
  world?: HostWorld;
  /**
   * The host is one git reaches itself whatever the environment says: SSH,
   * which never goes through the installation's proxy (AFK-9811).
   */
  direct?: boolean;
}

/**
 * Checks `host` before afk sends a credential to it on `port` (AFK-9808's
 * term 4), refusing in words a client's Admin reads, within `deadline` where
 * one is given.
 */
export async function checkGitHost(host: string, port: number, opts: HostCheckOptions = {}): Promise<HostPass> {
  const world = opts.world ?? realWorld;
  const h = plainHost(host);
  const inside = new ConnectionRefused(`afk sends a credential only to a host on the open web: ${h} resolves to a loopback, private, link-local or cluster address.`);
  const proxy = opts.direct ? null : proxyFor(h, world.env);
  const pin = (addresses: string[]) => `${h}:${port}:${addresses.map((a) => (isIP(a) === 6 ? `[${a}]` : a)).join(",")}`;
  if (isIP(h)) {
    if (privateAddress(h)) throw inside;
    // A literal is its own target, so nothing is pinned: curloptResolve's host field takes no IPv6 literal.
    return proxy ? { pin: null, address: null, proxy: proxyWords(proxy) } : { pin: null, address: h, proxy: null };
  }
  if (proxy && localName(h, clusterDomain(world.resolvConf()))) {
    throw new ConnectionRefused(`afk sends a credential only to a host on the open web: ${h} is a local or cluster name.`);
  }
  const late = opts.late ?? ((who: string) => new ConnectionRefused(`${who} didn't answer in time, so afk stopped waiting.`));
  // Through the proxy, a lookup that hangs leaves the name to the proxy rather than spending the Check's time.
  const deadline = proxy ? Math.min(opts.deadline ?? Infinity, Date.now() + PROXIED_LOOKUP.ms) : opts.deadline;
  let outran: Error | undefined;
  let addresses: string[];
  try {
    addresses = await within(world.resolve(h), deadline, () => (outran = late(h)));
  } catch (e) {
    if (e === outran && !proxy) throw e;
    addresses = [];
  }
  if (addresses.some(privateAddress)) throw inside;
  // The proxy resolves the name, so nothing is pinned, and its egress rules decide a name the server can't resolve.
  if (proxy) return { pin: null, address: null, proxy: proxyWords(proxy) };
  if (addresses.length === 0) throw new HostUnresolved(`${h} doesn't resolve, so afk can't reach it.`);
  return { pin: pin(addresses), address: addresses[0], proxy: null };
}

/**
 * git's words, where they say the proxy is why it couldn't reach the host
 * (the proxy refused the tunnel, or git couldn't reach the proxy itself), as
 * a sentence naming the proxy; else null.
 */
export function proxyRefusal(host: string, proxy: string | null, words: string): string | null {
  if (!proxy) return null;
  const at = proxy.replace(/:\d+$/, "");
  if (!/proxy|CONNECT tunnel/i.test(words) && !words.includes(`to ${at} port`)) return null;
  return `afk reaches ${plainHost(host)} through the installation's proxy at ${proxy}, which didn't let it through: ${words.replace(/[.!?]?$/, ".")}`;
}

/** `step` within what is left of `deadline`, or `late()`; with no deadline, `step` as it is. Git over HTTPS's Check bounds its steps by it too. */
export async function within<T>(step: Promise<T>, deadline: number | undefined, late: () => Error): Promise<T> {
  if (deadline === undefined || deadline === Infinity) return step;
  const left = deadline - Date.now();
  if (left <= 0) throw late();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([step, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(late()), left)))]);
  } finally {
    clearTimeout(timer);
  }
}
