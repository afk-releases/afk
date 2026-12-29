/**
 * The cell's egress gateway (AFK-1000, part T4 of AFK-988's plan; why it is
 * Envoy is AFK-990's verdict and ADR 0072): Envoy's dynamic config, written by
 * the cell agent from the gateway orders its hub sends at every poll.
 *
 * A session's pod reaches nothing but the gateway, the cluster's DNS and the
 * agent's runner forwarder (its NetworkPolicy), so whatever ignores the proxy
 * fails closed. Through the gateway:
 *
 * - **`:3128`, the explicit proxy.** Each request carries the session's own
 *   token as its `Proxy-Authorization` password. A Lua filter checks the
 *   hub's signature on it, sets the session, client, product and job as
 *   headers and as filter state the logs read, and looks up what that
 *   product's variant does with the host Envoy matched (`Routing`), setting
 *   it as the verdict the routes act on (AFK-1887). A request with no valid
 *   token is refused with 407.
 * - **Tunnel or inspect, per host.** A tunnelled host's CONNECT goes to a
 *   dynamic forward proxy and its bytes are never read. An inspected host's
 *   CONNECT goes to an internal listener, one per distinct entry (every
 *   variant with the same entry shares it), which terminates TLS with a
 *   certificate afk's CA issued for that host, injects the entry's
 *   credentials, re-signs SigV4, applies its method and path rules, and
 *   re-encrypts upstream (presenting a client certificate where named). Each
 *   listener's injections are static: a product's credential is only ever in
 *   the filters of the entries that name it.
 * - **Any other host** is tunnelled for an open variant (`open`: research
 *   alone, since every other list is enforced from AFK-1008) and refused
 *   with 403 for the rest.
 * - **`:8080`, the model listener,** for `ANTHROPIC_BASE_URL`: the session's
 *   token is its API key (`x-api-key`) or bearer, and an internal listener
 *   swaps in its Claude account's real one: the slot of the account its
 *   token names (AFK-2758), or its client's one slot for a token that names
 *   none. A token naming an account with no slot here is refused with 403.
 * - **`:4318`, the Kiro telemetry listener** (AFK-7065), for the
 *   `OTEL_EXPORTER_OTLP_ENDPOINT` of a Kiro session's or research pod's
 *   engine, whose exporter ignores the proxy: the session's token is its
 *   bearer, as on the model listener, and only a token naming a Kiro account
 *   whose slot is here, never an eval's or unreviewed code's, has its
 *   `POST /v1/metrics` and `/v1/traces` sent on, through an internal
 *   listener per account that puts its key in, to the exact
 *   `telemetry.<region>.kiro.dev` its orders name. Anything else is 403.
 *
 * Every request is logged as one JSON line on stdout, never a body; the agent
 * ships them to the hub (`gatewayLog`). Envoy reads these files through
 * `path_config_source` with a watched directory, so a change is picked up
 * without a restart (the ConfigMap's atomic swap is what it watches).
 *
 * Standalone, like the agent: no dependency but Node's.
 */

// ---------------------------------------------------------------------------
// What the hub sends (`src/lib/gateway/orders.ts` builds it), as the hub
// declares it (AFK-1096): erased by node's type stripping, so this file still
// runs on its own.

import { createHash, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { LookupFunction, Socket } from "node:net";
import { request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { connect as tlsConnect, rootCertificates } from "node:tls";
import type { AccountModelRoute, EgressEntry, GatewayClient, GatewayCredential, GatewayOrders, GatewayPending, GatewayProduct, GatewayRequest, ModelRoute } from "../src/lib/cells/types.ts";
import type { GATEWAY_PORTS } from "../src/lib/cells/pod-boot.ts";
import type { KIRO_TELEMETRY_PATHS as HUB_TELEMETRY_PATHS } from "../src/lib/kiro-fence.ts";
import type { EVAL_JOB as HUB_EVAL_JOB, GATEWAY_ACCOUNT_TOKEN_PREFIX, GATEWAY_TOKEN_PREFIX, REPLAY_JOB as HUB_REPLAY_JOB, SESSION_PLAN as HUB_SESSION_PLAN } from "../src/lib/gateway/token.ts";
import type { EVAL_REVOCATION as HUB_EVAL_REVOCATION } from "../src/lib/gateway/revocations.ts";
import type { VERSION_SUFFIX as HUB_VERSION_SUFFIX } from "../src/lib/gateway/writer.ts";
import type { UNREAD_TUNNEL_PORTS } from "../src/lib/gateway/allow-list.ts";
export type { AccountModelRoute, EgressEntry, GatewayClient, GatewayCredential, GatewayOrders, GatewayPending, GatewayProduct, ModelRoute };

// ---------------------------------------------------------------------------
// Where things are in the gateway's pod (the chart's `gateway.yaml`).

export const GATEWAY = {
  config: "/etc/afk/config",
  credentials: "/etc/afk/creds",
  certificates: "/etc/afk/certs",
  // The hour's credentials the agent trades each Roles Anywhere certificate for (AFK-3892), and each CodeArtifact
  // domain's token (AFK-2149): Secret `afk-gateway-sessions`.
  sessions: "/etc/afk/sessions",
  // The revocations (AFK-7821): ConfigMap `afk-gateway-revoked`, apart from the config.
  revoked: "/etc/afk/revoked",
  // Where the hub tells a pod its gateway listens (`GATEWAY_PORTS`).
  proxyPort: 3128 satisfies (typeof GATEWAY_PORTS)["proxy"],
  modelPort: 8080 satisfies (typeof GATEWAY_PORTS)["model"],
  telemetryPort: 4318 satisfies (typeof GATEWAY_PORTS)["telemetry"],
} as const;

/**
 * A gateway that chains through another (AFK-1562): afk-integration's slim
 * cell's, inside a Do's own environment, whose pods leave only through the
 * outer cell's gateway. Its tunnels are CONNECTs forwarded there, and its
 * own upstream TLS (the model, inspected hosts) rides a CONNECT tunnel
 * there, each with the environment's own token, which Envoy reads from its
 * environment (`AFK_EGRESS_AUTH`, `id:token` in base64, from the
 * environment's Secret `afk-egress`). Its upstream TLS trusts the system's
 * roots and the outer gateway's CA, gathered into `bundle` at its start.
 */
export const UPSTREAM = { auth: "AFK_EGRESS_AUTH", bundle: "/etc/afk/upstream/bundle.crt" } as const;

/**
 * Where a gateway sends what leaves it, where something stands between it
 * and the internet: an outer afk gateway (AFK-1562), whose CONNECTs carry
 * the environment's token, or an installation's own proxy (AFK-2633), a
 * corporate one that may inspect TLS with its own CA, which takes no token
 * and reads plain HTTP in absolute form. Hosts its `noProxy` names (a
 * name, or a suffix as `.corp.example` or `*.corp.example`) go direct.
 */
export interface Outer {
  address: string;
  token: boolean;
  noProxy: string[];
}

/** Whether `host` is one of `noProxy`'s: the name itself, or under a suffix it names. */
export function bypasses(noProxy: string[], host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return noProxy.some((n) => {
    const s = n.trim().toLowerCase().replace(/^\*/, "");
    if (!s) return false;
    if (s.startsWith(".")) return h.endsWith(s) || h === s.slice(1);
    return h === s || h.endsWith(`.${s}`);
  });
}

export const TOKEN_PREFIX = "afkgw1." satisfies typeof GATEWAY_TOKEN_PREFIX;
/** A token that names its session's Claude account too (AFK-2758). */
export const ACCOUNT_TOKEN_PREFIX = "afkgw2." satisfies typeof GATEWAY_ACCOUNT_TOKEN_PREFIX;
/**
 * The job an eval pod's token names (AFK-4320): its session's own, on its
 * session's account, so the model listener serves it as it serves the
 * session. On the proxy it reaches only afk's base list and its account's
 * own model host, never the hub, the cell or a private address.
 */
export const EVAL_JOB = "eval" satisfies typeof HUB_EVAL_JOB;
/** The engine's two OTLP requests (AFK-7065), as the hub declares them. */
const KIRO_TELEMETRY_PATHS = ["/v1/metrics", "/v1/traces"] as const satisfies typeof HUB_TELEMETRY_PATHS;
/** A journey replay's pod on a staging place (AFK-6584): unreviewed, but its variant names that place's host. */
export const REPLAY_JOB = "replay" satisfies typeof HUB_REPLAY_JOB;
/** A click op's driver and its device-code run, the job their tokens name. */
export const CLICK_OP_JOB = "click_op";
/**
 * Where a credential's version sits beside it in the credentials Secret (AFK-11195), as the hub writes a slim
 * cell's: `<key>.version`, synced in the same read as its value where the orders carry one.
 */
export const VERSION_SUFFIX = ".version" satisfies typeof HUB_VERSION_SUFFIX;

// ---------------------------------------------------------------------------
// The token check, in Lua.

const hex = (b: Buffer) => b.toString("hex");

/** The public key as the Lua filter imports it: SubjectPublicKeyInfo DER, hex. */
export function spkiHex(pem: string): string {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return hex(Buffer.from(body, "base64"));
}

const luaString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
const luaSet = (xs: Iterable<string>) => `{${[...new Set(xs)].map((x) => `[${luaString(x)}]=true`).join(",")}}`;

/**
 * What the proxy does with a host, for each profile (AFK-1887): `tunnel`,
 * `pending` (inspected, its certificate or credential not here yet), or the
 * name of the inspecting listener that terminates it. The Lua looks a
 * request's verdict up here, so the route table is one fixed set per host,
 * and the config grows as hosts plus entries, never hosts × profiles: at a
 * route pair per host per profile, afk-integration's passed 1 MiB.
 *
 * - `base` is each host the base list names.
 * - `plans` is each product's variants by job (`""` for its own), each with
 *   the hosts whose verdict isn't the base list's. A job's variant is matched
 *   before its product's. A host neither names is tunnelled only where the
 *   variant is a job's and open, or else where the request's product is open
 *   (`OPEN`, or research), and refused otherwise. A `closed` variant (a
 *   click op's driver, AFK-10220) names every verdict it has, and the base
 *   list is never read beneath it.
 * - `accounts` is each `<client>/<account>`'s own Bedrock slot (AFK-3059):
 *   its runtime host's verdict, met ahead of its product's for a token
 *   naming that account.
 * - `claude` is each inspecting listener that signs a Bedrock host with a
 *   client's one Claude slot, or with an account's: a token naming an account
 *   is refused one, other than its own account's.
 * - `kiro` is each host a Kiro account's slot names (AFK-6740), in `accounts`
 *   too: only a token naming that account meets it, through its own slot, a
 *   research pod's included (AFK-7049), and never an eval or unreviewed one,
 *   whatever a product's list says.
 */
export interface Routing {
  base: Record<string, string>;
  plans: Record<string, Record<string, { open: boolean; job: boolean; closed?: boolean; own: Record<string, string> }>>;
  accounts?: Record<string, Record<string, string>>;
  claude?: string[];
  kiro?: string[];
}

const luaMap = (m: Record<string, string>) => `{${Object.entries(m).map(([k, v]) => `[${luaString(k)}]=${luaString(v)}`).join(",")}}`;

/** In a table's delta: this host has no verdict of the variant's own, so the base list's applies. */
const UNSET = "-";
/** How many tables a lookup walks at most, so a request's cost stays bounded. */
const MAX_DEPTH = 4;

/**
 * The Lua's tables, as it reads them: each variant's own verdicts written as
 * the difference from a table written before it, where that is smaller, so
 * siblings' entries every product of a client names, and the variants of one
 * product (an ops manager's differs from its product's only where its
 * credential goes in), are written once. A variant equal to an earlier one
 * shares its table. Every session's own variant (AFK-3726) is written after
 * every other, from table `shared` on, so a session starting or ending moves
 * no table below it (AFK-8921): those are the Lua's, and the rest are in
 * {@link SESSIONS_FILE}.
 */
export function encodeRouting(r: Routing): {
  tables: { delta: Record<string, string>; parent: number | null }[];
  plans: Record<string, Record<string, { open: boolean; job: boolean; closed?: boolean; table: number }>>;
  shared: number;
} {
  const tables: { delta: Record<string, string>; parent: number | null; full: Record<string, string>; depth: number }[] = [];
  const deltaOf = (own: Record<string, string>, from: Record<string, string>) => {
    const d: Record<string, string> = {};
    for (const [k, v] of Object.entries(own)) if (from[k] !== v) d[k] = v;
    for (const k of Object.keys(from)) if (!(k in own)) d[k] = UNSET;
    return d;
  };
  const tableOf = (own: Record<string, string>): number => {
    let best: { delta: Record<string, string>; parent: number | null } = { delta: own, parent: null };
    let size = Object.keys(own).length;
    for (const [i, t] of tables.entries()) {
      if (t.depth >= MAX_DEPTH) continue;
      const d = deltaOf(own, t.full);
      const n = Object.keys(d).length;
      if (n === 0) return i;
      if (n < size) [best, size] = [{ delta: d, parent: i }, n];
    }
    const depth = best.parent === null ? 1 : tables[best.parent].depth + 1;
    tables.push({ ...best, full: own, depth });
    return tables.length - 1;
  };
  const plans: Record<string, Record<string, { open: boolean; job: boolean; closed?: boolean; table: number }>> = {};
  const encode = (session: boolean) => {
    for (const [product, jobs] of Object.entries(r.plans)) {
      for (const [job, p] of Object.entries(jobs)) {
        if (job.startsWith(SESSION_PLAN) !== session) continue;
        (plans[product] ??= {})[job] = { open: p.open, job: p.job, ...(p.closed ? { closed: true } : {}), table: tableOf(p.own) };
      }
    }
  };
  encode(false);
  const shared = tables.length;
  encode(true);
  return { tables: tables.map(({ delta, parent }) => ({ delta, parent })), plans, shared };
}

const luaPlans = (plans: Record<string, Record<string, { open: boolean; job: boolean; closed?: boolean; table: number }>>, table: (i: number) => string, session: boolean) =>
  Object.entries(plans).flatMap(([product, jobs]) => {
    const mine = Object.entries(jobs).filter(([job]) => job.startsWith(SESSION_PLAN) === session);
    return mine.length ? [`[${luaString(product)}]={${mine.map(([job, p]) => `[${luaString(job)}]={open=${p.open},job=${p.job},${p.closed ? "closed=true," : ""}own=${table(p.table)}}`).join(",")}}`] : [];
  });

function routingLua(r: Routing): string {
  const { tables, plans, shared } = encodeRouting(r);
  const own = tables.slice(0, shared).map((t, i) => `OWN[${i + 1}] = {d=${luaMap(t.delta)}${t.parent === null ? "" : `,p=OWN[${t.parent + 1}]`}}`);
  const byProduct = luaPlans(plans, (i) => `OWN[${i + 1}]`, false);
  const accounts = Object.entries(r.accounts ?? {}).map(([slot, m]) => `[${luaString(slot)}]=${luaMap(m)}`);
  return [
    `local BASE = ${luaMap(r.base)}`,
    "local OWN = {}",
    ...own,
    `local PLANS = {${byProduct.join(",")}}`,
    `local ACCOUNTS = {${accounts.join(",")}}`,
    `local CLAUDE = ${luaSet(r.claude ?? [])}`,
    `local KIRO = ${luaSet(r.kiro ?? [])}`,
  ].join("\n");
}

/**
 * The sessions' own variants (AFK-3726), apart from the proxy's Lua (AFK-8921):
 * a session holding a pinned copy, a throwaway's routes or a proof's lease
 * has one from when it takes it until it ends, and a Lua that carried them
 * changed the proxy listener as each came and went, so Envoy cut every
 * tunnel still open through it once the old one's drain ended. The Lua reads
 * this file as it reads the revocations: its first line, a Lua comment
 * naming its digest, at every verdict, and the whole file only when that
 * line changes. The rest is Lua returning the variants by product and
 * `@<session>`, each on the Lua's own tables or its own, and runs with
 * nothing but the Lua's tables in reach.
 */
export const SESSIONS_FILE = "sessions.lua";

export function sessionsFile(r: Routing): string {
  const { tables, plans, shared } = encodeRouting(r);
  const table = (i: number) => (i < shared ? `OWN[${i + 1}]` : `S[${i - shared + 1}]`);
  const body = [
    "local OWN = ...",
    "local S = {}",
    ...tables.slice(shared).map((t, i) => `S[${i + 1}] = {d=${luaMap(t.delta)}${t.parent === null ? "" : `,p=${table(t.parent)}`}}`),
    `return {${luaPlans(plans, table, true).join(",")}}`,
  ].join("\n");
  return `-- ${createHash("sha256").update(body).digest("hex").slice(0, 16)}\n${body}\n`;
}

/**
 * The revocations' own file in the ConfigMap (AFK-6321), which both
 * listeners' Lua read while they run (AFK-7170). Written once rather than into each
 * listener's Lua, and compact, since every session that ended in a token's
 * life is in it and it outgrew the rest of the config: 4,708 of them were
 * about 480 KB of Dev Squad's 991 KB on 10 Nov 2026.
 */
export const REVOKED_FILE = "revoked.txt";
/**
 * The ConfigMap the revocations are written to (AFK-7821), apart from
 * `afk-gateway`: the window's revocations were a fifth of that one's 1 MiB
 * and grew with every session's end, so they have one of their own. The Lua
 * reads the file there, and in `afk-gateway` where a replica from before it
 * doesn't mount it, which the agent writes there too until every replica does.
 */
export const REVOKED_CONFIGMAP = "afk-gateway-revoked";
/** How many characters of a session's id, its dashes taken out, key its revocation: 64 bits of a UUID. */
const REVOKED_KEY = 16;
/** How many base-36 digits say when, in seconds after the file's base: about 700 days. */
const REVOKED_AT = 5;
const REVOKED_SPAN = 36 ** REVOKED_AT - 1;

/** What the hub's orders name an eval's revocation by, before its session's id (AFK-7672). */
const EVAL_REVOCATION = "eval:" satisfies typeof HUB_EVAL_REVOCATION;
/** What an eval's key starts with in the file, in place of its session key's last character: never in a session's id. */
const EVAL_KEY = "~";

/**
 * A session's key in the revocations' file, as the Lua makes it: its id
 * without dashes, cut or padded with `-` to 16. An eval's (AFK-7672), which
 * the orders name `eval:<session>`, is `~` and the first 15 of its session's.
 */
export function revokedKey(session: string): string {
  if (session.startsWith(EVAL_REVOCATION)) return EVAL_KEY + revokedKey(session.slice(EVAL_REVOCATION.length)).slice(0, REVOKED_KEY - 1);
  return session.replace(/-/g, "").slice(0, REVOKED_KEY).padEnd(REVOKED_KEY, "-");
}

/**
 * The revocations' file: a line of its digest and its base second (base 36),
 * then every revocation as 21 characters, its key and its second after the
 * base. Two sessions sharing a key both take the later revocation, and a
 * revocation older than the span is moved up to its start: either only
 * refuses more, never less. The Lua reads the file again when its first
 * line, the digest and base, changes, and refuses every token while the file
 * is missing or malformed.
 */
export function revokedFile(revoked: Record<string, number>): { text: string; digest: string } {
  const by = new Map<string, number>();
  for (const [session, at] of Object.entries(revoked)) {
    const k = revokedKey(session);
    by.set(k, Math.max(by.get(k) ?? 0, Math.floor(at)));
  }
  const ats = [...by.values()];
  const base = ats.length ? Math.max(Math.min(...ats), Math.max(...ats) - REVOKED_SPAN) : 0;
  const body = [...by.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, at]) => k + Math.max(0, at - base).toString(36).padStart(REVOKED_AT, "0"))
    .join("");
  const digest = createHash("sha256").update(`${base}\n${body}`).digest("hex").slice(0, 16);
  return { text: `${digest} ${base.toString(36)}\n${body}\n`, digest };
}

/** How far the cut that stands in for dropped revocations moves at a time: an hour, so the listeners it is in are rewritten at most hourly. */
const REVOKED_CUT_STEP = 3600;
/** Each revocation's bytes in the file, and room for its first line and its key in the ConfigMap. */
const REVOKED_LINE = REVOKED_KEY + REVOKED_AT;
const REVOKED_HEAD = 64;

/**
 * The revocations as they fit their ConfigMap (AFK-8986). Past
 * {@link CONFIGMAP_LIMIT}, the oldest are dropped and `revokedBefore` is
 * raised to the newest dropped one, rounded up to the hour but never past
 * the newest revocation, and kept at the kill switch's where that is later:
 * every token issued at or before the cut is refused, so a dropped
 * revocation only refuses more, never less. `cut` says what was dropped,
 * and is null where everything fits.
 */
export function fitRevocations<O extends Pick<GatewayOrders, "revoked" | "revokedBefore">>(
  orders: O,
  limit = CONFIGMAP_LIMIT,
): { orders: O; cut: { dropped: number; before: number } | null } {
  const sessions = Object.entries(orders.revoked);
  if (Buffer.byteLength(REVOKED_FILE) + Buffer.byteLength(revokedFile(orders.revoked).text) <= limit) return { orders, cut: null };
  // Counted a line a session, though sessions sharing a key share one: only ever fewer bytes than counted.
  const keep = Math.max(0, Math.floor((limit - Buffer.byteLength(REVOKED_FILE) - REVOKED_HEAD) / REVOKED_LINE));
  const ats = sessions.map(([, at]) => Math.floor(at)).sort((a, b) => b - a);
  const needed = ats[Math.min(keep, ats.length - 1)];
  const at = Math.min(Math.ceil(needed / REVOKED_CUT_STEP) * REVOKED_CUT_STEP, ats[0]);
  const revoked = Object.fromEntries(sessions.filter(([, t]) => Math.floor(t) > at));
  const before = Math.max(Math.floor(orders.revokedBefore ?? 0), at);
  return { orders: { ...orders, revoked, revokedBefore: before }, cut: { dropped: sessions.length - Object.keys(revoked).length, before: at } };
}

/** What a session's own variant is keyed by in its product's plans (AFK-3726): never a job's name, which has no `@`. */
const SESSION_PLAN = "@" satisfies typeof HUB_SESSION_PLAN;

/** The metadata key a proxy virtual host carries its host and port under, for the Lua (under the Lua filter's name). */
const VHOST_KEY = "key";
const LUA_FILTER = "envoy.filters.http.lua";
/** The rule Lua's filter (AFK-9815), named apart from every other Lua. */
const RULE_LUA_FILTER = "afk.rule-lua";

/**
 * The Lua filter both listeners run first. A token is
 * `afkgw1.<session>.<client>.<product or ->.<job>.<issued>.<expiry>.<signature hex>`,
 * or `afkgw2.` with the session's Claude account after its job (AFK-2758),
 * signed by the hub with ECDSA P-256 over everything before the last dot.
 * One issued at or before its session's revocation is refused, so a resumed
 * session's new token works and its old one doesn't. An eval's token is
 * checked against the eval's own revocation in place of its session's
 * (AFK-7672), so the run outlives the suspension of the Do that started it.
 * The kill switch's `revokedBefore` refuses it as it refuses every token. Checked tokens are
 * cached per worker until they expire. On the model listener, `slots` is
 * each `<client>/<account>` it has a slot for: a token naming any other
 * account is refused, naming it. The Kiro telemetry listener (`"telemetry"`,
 * AFK-7065) reads its token as the model listener does, with `slots` its
 * Kiro accounts', and refuses an eval's too.
 */
export function tokenLua(
  orders: Pick<GatewayOrders, "publicKey" | "revoked" | "clients" | "revokedBefore" | "stopped">,
  model: boolean | "telemetry",
  hub: string[] = [],
  routing: Routing = { base: {}, plans: {} },
  slots: Iterable<string> = [],
): string {
  // A product is open by its own variant, the one with no job: its research variant is always open (AFK-1007)
  // and shares its id, so counting every variant would leave an enforced product open (AFK-1432).
  // A session's own variant is never one (AFK-8921), so its coming and going leaves this list as it was.
  const open = orders.clients.flatMap((c) => c.products.filter((p) => p.open && !p.job && !p.session).map((p) => p.id));
  const domains = hubDomains(hub);
  return `
local MODEL = ${model ? "true" : "false"}
local TELEMETRY = ${model === "telemetry" ? "true" : "false"}
local HUB = ${luaSet(domains)}
local REPLAY = ${luaString(REPLAY_JOB)}
local REPLAY_HOSTS = ${luaSet(replayHosts(orders))}
local CLICK_OP = ${luaString(CLICK_OP_JOB)}
local STAND_INS = ${luaSet(standInHosts(orders))}
local KEY_HEX = ${luaString(spkiHex(orders.publicKey))}
local REVOKED_FILE = ${luaString(`${GATEWAY.revoked}/${REVOKED_FILE}`)}
local REVOKED_IN_CONFIG = ${luaString(`${GATEWAY.config}/${REVOKED_FILE}`)}
local REVOKED_BEFORE = ${Math.floor(orders.revokedBefore ?? 0)}
local STOPPED = ${orders.stopped ? "true" : "false"}
local OPEN = ${luaSet(["-", ...open])}
local UNREVIEWED = ${luaSet(["check", "build", "environment", REPLAY_JOB])}
local EVAL = ${luaString(EVAL_JOB)}
local SLOTS = ${luaSet(slots)}
${model ? "" : routingLua(routing)}
local B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local cache, cached = {}, 0
local KEY_DER = nil

-- The revocations (AFK-6321), from their own file, which this Lua reads
-- itself rather than naming it in its config (AFK-7170): a config that
-- changed with every session's end rewrote both listeners, and Envoy cut
-- every stream still open on the old ones once their drain ended. Each
-- worker reads the file's first line at every token check, and the whole
-- file only when that line changes, so a new revocation takes effect at the
-- first request after kubelet's swap, before Envoy would have loaded a new
-- config. A file that is missing or malformed refuses every token until a
-- good one is read. A replica from before the revocations had a ConfigMap
-- of their own (AFK-7821) mounts none there, and reads the copy the agent
-- still writes beside the config for it.
-- An eval's token (AFK-7672) is checked against its eval's own key, never
-- its session's, so the run outlives its Do's suspension.
local function rkey(session, job)
  local k = (session:gsub("-", "")):sub(1, ${REVOKED_KEY})
  k = k .. string.rep("-", ${REVOKED_KEY} - #k)
  if job == EVAL then return ${luaString(EVAL_KEY)} .. k:sub(1, ${REVOKED_KEY - 1}) end
  return k
end
local REVOKED, REVOKED_OK, REVOKED_HEAD = {}, false, nil
local function revocations()
  local f = io.open(REVOKED_FILE, "r") or io.open(REVOKED_IN_CONFIG, "r")
  if not f then
    REVOKED, REVOKED_OK, REVOKED_HEAD = {}, false, nil
    return
  end
  local head = f:read("*l")
  if head ~= nil and head == REVOKED_HEAD then
    f:close()
    return
  end
  local body = f:read("*a") or ""
  f:close()
  local base = head and head:match("^%x+ (%w+)$")
  body = body:gsub("\\n$", "")
  local w = ${REVOKED_KEY + REVOKED_AT}
  local t, ok = {}, base ~= nil and #body % w == 0
  if ok then
    base = tonumber(base, 36)
    for i = 1, #body, w do
      local at = tonumber(body:sub(i + ${REVOKED_KEY}, i + w - 1), 36)
      if not at then ok = false break end
      t[body:sub(i, i + ${REVOKED_KEY - 1})] = base + at
    end
  end
  if ok then
    REVOKED, REVOKED_OK, REVOKED_HEAD = t, true, head
  else
    REVOKED, REVOKED_OK, REVOKED_HEAD = {}, false, nil
  end
end

${
  model
    ? ""
    : `
-- The sessions' own variants (AFK-8921), from their own file beside the
-- config, which this Lua reads itself rather than carrying them, so a
-- session starting or ending changes no listener: read as the revocations
-- are, its first line at every verdict and the whole file only when that
-- line changes, run with nothing but the variants' tables in reach. A file
-- that is missing or malformed refuses every request until a good one is read.
local SESSIONS_FILE = ${luaString(`${GATEWAY.config}/${SESSIONS_FILE}`)}
local SESSIONS, SESSIONS_OK, SESSIONS_HEAD = {}, false, nil
local function sessions()
  local f = io.open(SESSIONS_FILE, "r")
  if not f then
    SESSIONS, SESSIONS_OK, SESSIONS_HEAD = {}, false, nil
    return
  end
  local head = f:read("*l")
  if head ~= nil and head == SESSIONS_HEAD then
    f:close()
    return
  end
  local body = f:read("*a") or ""
  f:close()
  local chunk = head and head:match("^%-%- %x+$") and loadstring(body, "sessions")
  local ok, t = false, nil
  if chunk then
    setfenv(chunk, {})
    ok, t = pcall(chunk, OWN)
  end
  if ok and type(t) == "table" then
    SESSIONS, SESSIONS_OK, SESSIONS_HEAD = t, true, head
  else
    SESSIONS, SESSIONS_OK, SESSIONS_HEAD = {}, false, nil
  end
end
`
}
local function unhex(s)
  return (s:gsub("..", function(c) return string.char(tonumber(c, 16)) end))
end

local function unbase64(s)
  s = s:gsub("[^%w%+/=]", "")
  return (s:gsub(".", function(x)
    if x == "=" then return "" end
    local r, f = "", (B64:find(x, 1, true) - 1)
    for i = 6, 1, -1 do r = r .. (f % 2 ^ i - f % 2 ^ (i - 1) > 0 and "1" or "0") end
    return r
  end):gsub("%d%d%d?%d?%d?%d?%d?%d?", function(x)
    if #x ~= 8 then return "" end
    local c = 0
    for i = 1, 8 do c = c + (x:sub(i, i) == "1" and 2 ^ (8 - i) or 0) end
    return string.char(c)
  end))
end

-- A research session (AFK-1007) reaches the open web, and never the hub, the
-- cell, a private address or a metadata service: no IP literal, no name
-- without a dot, no local or cluster name, and nothing under the hub's own
-- domain. A public name that resolves to a private address is the cell's
-- egress policy's to stop.
local LOCAL_SUFFIXES = { ".local", ".localhost", ".localdomain", ".internal", ".svc", ".cluster.local", ".invalid", ".home.arpa", ".lan", ".intranet", ".corp" }
local function host_of(authority)
  local host = (authority or ""):lower()
  if host:sub(1, 1) == "[" then return nil end
  return (host:gsub(":%d+$", ""):gsub("%.$", ""))
end
-- Every session (AFK-1560) is kept off the cell and private addresses: its
-- pod's own policy lets it reach only the gateway, so the gateway must not
-- reach them for it. The hub's domain is public ingress, its environments'
-- included, so only research and unreviewed code are kept off that too.
local function private_refused(authority)
  local host = host_of(authority)
  if not host then return true end
  if host == "" or host == "localhost" or not host:find(".", 1, true) then return true end
  if host:match("^[%d%.]+$") then return true end
  if host:match("^[%x:]+$") then return true end
  for _, s in ipairs(LOCAL_SUFFIXES) do
    if host:sub(-#s) == s then return true end
  end
  return false
end
local function research_refused(authority)
  if private_refused(authority) then return true end
  local d = host_of(authority)
  while d do
    if HUB[d] then return true end
    d = d:match("^[^%.]+%.(.+)$")
  end
  return false
end

local function identity(h, token)
  if not token then return nil end
  local version = token:sub(1, ${TOKEN_PREFIX.length})
  if version ~= ${luaString(TOKEN_PREFIX)} and version ~= ${luaString(ACCOUNT_TOKEN_PREFIX)} then return nil end
  revocations()
  local now = os.time()
  if not REVOKED_OK then
    h:logErr("afk: the revocations file is missing or malformed, so every token is refused")
    return nil
  end
  local hit = cache[token]
  if hit then
    if hit.exp > now and hit.iat > (REVOKED[hit.rkey] or 0) and hit.iat > REVOKED_BEFORE then return hit end
    return nil
  end
  local body, sig = token:match("^(.+)%.(%x+)$")
  if not body then return nil end
  local session, client, product, job, account, iat, exp
  if version == ${luaString(TOKEN_PREFIX)} then
    session, client, product, job, iat, exp = body:match("^afkgw1%.([%w%-]+)%.([%w%-]+)%.([%w%-]+)%.([%w_%-]+)%.(%d+)%.(%d+)$")
  else
    session, client, product, job, account, iat, exp = body:match("^afkgw2%.([%w%-]+)%.([%w%-]+)%.([%w%-]+)%.([%w_%-]+)%.([%w%-]+)%.(%d+)%.(%d+)$")
  end
  if not session then return nil end
  iat, exp = tonumber(iat), tonumber(exp)
  local rk = rkey(session, job)
  if exp <= now or iat <= (REVOKED[rk] or 0) or iat <= REVOKED_BEFORE then return nil end
  -- An imported key lives only as long as its request: import it each time
  -- a token is first seen (a checked one is cached below).
  if KEY_DER == nil then KEY_DER = unhex(KEY_HEX) end
  local key = h:importPublicKey(KEY_DER, string.len(KEY_DER)):get()
  local raw = unhex(sig)
  local ok = h:verifySignature("sha256", key, raw, string.len(raw), body, string.len(body))
  if not ok then return nil end
  local id = { session = session, rkey = rk, client = client, product = product, job = job, account = account, iat = iat, exp = exp }
  if cached > 20000 then cache, cached = {}, 0 end
  cache[token] = id
  cached = cached + 1
  return id
end

-- The proxy's verdict on this request (AFK-1887): what its product's variant
-- does with the host whose virtual host Envoy matched (\`key\`, nil for the
-- catch-all), or nil, which every route refuses. A session's own variant
-- (AFK-3726), read from its own file, comes before its job's. A token naming an account
-- (AFK-3059) meets its account's own Bedrock slot first, and never another's.
-- A Kiro account's host (AFK-6740) is met only through the slot of the
-- account the token names, a research pod's on that account included
-- (AFK-7049): never by an eval or unreviewed code, nor by a product's own
-- entry for it.
local function verdict(h, product, job, session, open, slot)
  sessions()
  if not SESSIONS_OK then
    h:logErr("afk: the sessions' variants file is missing or malformed, so every request is refused")
    return nil
  end
  local vh = h:virtualHost()
  local key = vh and vh:metadata():get(${luaString(VHOST_KEY)})
  if key and KIRO[key] then
    if not slot or job == EVAL or UNREVIEWED[job] then return nil end
    -- Research meets only the account's management and runtime APIs (the Security lead's term, AFK-7049).
    if job == "research" and not (key:find("^management%.") or key:find("^runtime%.")) then return nil end
    local mine = ACCOUNTS[slot]
    return mine and mine[key] or nil
  end
  local by = PLANS[product]
  local mine = SESSIONS[product]
  local plan = (mine and mine[${luaString(SESSION_PLAN)} .. session]) or (by and (by[job] or by[""]))
  local code = nil
  if key then
    -- The variant's own verdict, through the tables it was written on top of.
    local t = plan and plan.own
    while t do
      local v = t.d[key]
      if v ~= nil then
        if v ~= ${luaString(UNSET)} then code = v end
        break
      end
      t = t.p
    end
    -- A closed variant (a click op's driver, AFK-10220) meets none of the base list.
    if not (plan and plan.closed) then code = code or BASE[key] end
  end
  if code == nil then
    if plan and plan.job then open = plan.open end
    if open then code = "tunnel" end
  end
  if slot then
    local mine = key and ACCOUNTS[slot]
    if mine and mine[key] then return mine[key] end
    if code and CLAUDE[code] then return nil end
  end
  return code
end

function envoy_on_request(h)
  local hd = h:headers()
  -- Only this filter says where a request goes: never a header it came with.
  hd:remove("x-afk-action")
  hd:remove("x-afk-cluster")
  -- The kill switch (AFK-1062): nothing goes out, whoever asks.
  if STOPPED then
    if MODEL then
      h:respond({[":status"] = "503", ["content-type"] = "application/json"},
        '{"type":"error","error":{"type":"api_error","message":"afk: the kill switch is engaged, so this gateway refuses every request"}}')
    else
      h:respond({[":status"] = "403"}, "afk: the kill switch is engaged, so this gateway refuses every request\\n")
    end
    return
  end
  local token = nil
  local pa = hd:get("proxy-authorization")
  if pa then
    local b = pa:match("^[Bb]asic%s+(%S+)")
    if b then token = unbase64(b):match("^[^:]*:(.*)$") end
  end
  if MODEL and not token then
    token = hd:get("x-api-key")
    if not token then
      local a = hd:get("authorization")
      if a then token = a:match("^[Bb]earer%s+(%S+)") end
    end
  end
  -- Fail closed: an error in the check is a refusal, never a request
  -- that goes on with no identity.
  local checked, id = pcall(identity, h, token)
  if not checked then
    h:logErr("afk: token check failed: " .. tostring(id))
    id = nil
  end
  if not id then
    if MODEL then
      h:respond({[":status"] = "401", ["content-type"] = "application/json"},
        '{"type":"error","error":{"type":"authentication_error","message":"afk: this session has no valid gateway token"}}')
    else
      h:respond({[":status"] = "407", ["proxy-authenticate"] = 'Basic realm="afk"'}, "afk: a session's proxy token is required\\n")
    end
    return
  end
  -- A check's, a build's or a Do's environment's code has passed no review
  -- (AFK-1457, AFK-1562): it reaches no model, so no account's credential is
  -- swapped in for it, and, as a research pod, never the hub, the cell or a
  -- private address.
  if UNREVIEWED[id.job] then
    if MODEL then
      h:respond({[":status"] = "401", ["content-type"] = "application/json"},
        '{"type":"error","error":{"type":"authentication_error","message":"afk: a check, a build or a Do environment reaches no model"}}')
      return
    end
    -- Refused by its route, after the identity is set, so the log names the run.
    local refused = research_refused(hd:get(":authority"))
    -- A replay's staging place may sit under the hub's own domain (AFK-6584): that host alone, as a replay variant names it.
    if refused and id.job == REPLAY and REPLAY_HOSTS[host_of(hd:get(":authority")) or ""] then refused = false end
    hd:replace("x-afk-refuse", refused and "1" or "0")
  elseif not MODEL and (id.job == "research" or id.job == EVAL) then
    -- A research session (AFK-1007) never the hub, the cell or a private
    -- address, refused by its route like the rest, so the log names its pod.
    -- Nor an eval's pod (AFK-4320), which runs a branch's eval cases on its
    -- session's model and reaches only afk's base list besides.
    hd:replace("x-afk-refuse", research_refused(hd:get(":authority")) and "1" or "0")
  elseif not MODEL then
    -- And a session's tunnel to the cell or a private address, the same way (AFK-1560).
    local refused = private_refused(hd:get(":authority"))
    -- A click op's run or driver reaches a full copy's own stand-in at the board's host (AFK-11432): that host alone, as its variant flags it.
    if refused and id.job == CLICK_OP and STAND_INS[host_of(hd:get(":authority")) or ""] then refused = false end
    hd:replace("x-afk-refuse", refused and "1" or "0")
  else
    hd:remove("x-afk-refuse")
  end
  -- A token naming an account goes out only on that account's own slot
  -- (AFK-2758): one this gateway holds none for is refused, never sent on
  -- another account's.
  -- An eval's pod runs no Kiro session (AFK-4320, AFK-7065): its telemetry is refused, whatever account it names.
  if TELEMETRY and id.job == EVAL then
    h:respond({[":status"] = "403", ["content-type"] = "text/plain"}, "afk: an eval sends no Kiro telemetry\\n")
    return
  end
  if TELEMETRY and not (id.account and SLOTS[id.client .. "/" .. id.account]) then
    h:respond({[":status"] = "403", ["content-type"] = "text/plain"}, "afk: this gateway holds no Kiro telemetry route for this session's account\\n")
    return
  end
  if MODEL and id.account and not SLOTS[id.client .. "/" .. id.account] then
    h:respond({[":status"] = "403", ["content-type"] = "application/json"},
      '{"type":"error","error":{"type":"permission_error","message":"afk: this gateway holds no Claude slot for account ' .. id.account .. '"}}')
    return
  end
  hd:remove("proxy-authorization")
  if MODEL then
    hd:remove("x-api-key")
    hd:remove("authorization")
  end
  hd:replace("x-afk-session", id.session)
  hd:replace("x-afk-client", id.client)
  hd:replace("x-afk-product", id.product)
  hd:replace("x-afk-job", id.job)
  -- Only the token says which account: never a header it came with.
  if id.account then hd:replace("x-afk-account", id.account) else hd:remove("x-afk-account") end
  -- A research session's open web stays open after its product switches (AFK-1007).
  -- An eval's pod is never open, whatever its product is (AFK-4320).
  local open = id.job ~= EVAL and (OPEN[id.product] or id.job == "research") and true or false
  hd:replace("x-afk-open", open and "1" or "0")
  if not MODEL then
    -- Fail closed: an error here leaves no verdict, which every route refuses.
    local found, code = pcall(verdict, h, id.product, id.job, id.session, open, id.account and (id.client .. "/" .. id.account))
    if not found then
      h:logErr("afk: verdict failed: " .. tostring(code))
      code = nil
    end
    if code == "tunnel" or code == "pending" then
      hd:replace("x-afk-action", code)
    elseif code then
      hd:replace("x-afk-action", "inspect")
      hd:replace("x-afk-cluster", code); hd:replace("x-afk-sni", host_of(hd:get(":authority")) or "")
    end
  end
  h:clearRouteCache()
end
`;
}

/** The dynamic metadata namespace the meter writes and the access log reads (AFK-5730). */
export const METER_NS = "afk.meter";

/**
 * The model meter (AFK-5730): a Lua filter that counts what each model
 * response spends, outside the session's pod, so the ledger and the spend
 * ceiling never rest on the pod's own report of its cost.
 *
 * On the model listener (`model`), it sits after the token check, where the
 * identity is the request's own (`model-in`). There it lets through only
 * what the CLI calls: POST `/v1/messages` and every other POST under it
 * (AFK-15174), such as `/v1/messages/threads/<id>/messages`, metered; POST
 * `/v1/messages/count_tokens` and `/v1/messages/evaluate_safeguards`, by
 * those exact paths, and GET `/v1/models`, which pass unmetered. A sub-path
 * is admitted only as letters, digits, `_`, `-` and single slashes, since
 * this listener doesn't normalise its paths. Any other path, a batch (under
 * `/v1/messages/batches`, in any case) or a file above all, is refused,
 * since a batch runs out of band and nothing here would see its usage. On an inspected Bedrock host carrying a Claude credential, it
 * meters `/model/<id>/invoke…` and `/converse…`, and refuses
 * `/async-invoke`, which answers out of band.
 *
 * It asks for an identity encoding, so the answer is readable, and reads
 * the response as it streams (`bodyChunks`, never `body`, which would hold a
 * stream until it ended). Every `"usage"` object it meets is read, in the
 * Messages API's names and Bedrock Converse's, keeping the largest of each
 * count (each report is cumulative); a Bedrock invoke stream's events are
 * base64 inside the event stream, and are decoded first. What it has read
 * so far is written to the stream's dynamic metadata after every chunk, so
 * a stream cut off midway is logged with what it had reached, and without
 * `complete`, which only a stop reason sets. The request's `max_tokens` and
 * every model it names are read the same way from the request as it streams
 * up, so the hub can charge an incomplete stream at its ceiling, and price
 * one the gateway itself cut before any answer at the dearest model its
 * body named (AFK-7169). No body is ever
 * logged: only these counts, the model's ID and the request's ceiling.
 *
 * On the model listener it also reads the account's two windows off a
 * 200's headers (`anthropic-ratelimit-unified-5h-utilization` and `-5h-reset`,
 * `-7d-utilization` and `-7d-reset`), where `anthropic-ratelimit-unified-status`
 * says the limiter ran, as the CLI reads them (AFK-6151). The hub writes them
 * as the account's five-hour and seven-day readings, so a pod can't lower
 * either by posting its own.
 */
export function meterLua(model: boolean): string {
  return `
local MODEL = ${model ? "true" : "false"}
local NS = ${luaString(METER_NS)}
local B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local B64V = {}
for i = 1, 64 do B64V[B64:sub(i, i)] = i - 1 end

local function unbase64(s)
  local out, bits, n = {}, 0, 0
  for i = 1, #s do
    local v = B64V[s:sub(i, i)]
    if v then
      bits = bits * 64 + v
      n = n + 6
      if n >= 8 then
        n = n - 8
        local b = math.floor(bits / 2 ^ n)
        out[#out + 1] = string.char(b)
        bits = bits - b * 2 ^ n
      end
    end
  end
  return table.concat(out)
end

local function unescape(s)
  return (s:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end))
end

-- What a request on this listener is: "spend" (metered), "free" (passed, not metered), or nil (refused).
local function kind(method, path)
  local p = path:match("^([^?]*)") or ""
  if MODEL then
    if method == "GET" and p == "/v1/models" then return "free" end
    if method ~= "POST" then return nil end
    if p == "/v1/messages" then return "spend" end
    if p == "/v1/messages/count_tokens" or p == "/v1/messages/evaluate_safeguards" then return "free" end
    -- Any other sub-path the CLI calls (AFK-15174), spelled only plainly, since this
    -- listener doesn't normalise: no escape, no dot, no empty segment. A batch runs
    -- out of band, in any case of its name.
    local sub = p:match("^/v1/messages(/[%w_%-/]+)$")
    if not sub or sub:find("//", 1, true) or sub:sub(-1) == "/" then return nil end
    if string.lower(sub):match("^/batches") then return nil end
    return "spend"
  end
  if method == "POST" and (p:match("^/model/[^/]+/invoke") or p:match("^/model/[^/]+/converse")) then return "spend" end
  -- An asynchronous invocation answers out of band, where nothing here would see its usage.
  if p:match("^/async%-invoke") then return nil end
  return "free"
end

local FIELDS = {
  input = { "input_tokens", "inputTokens" },
  output = { "output_tokens", "outputTokens" },
  read = { "cache_read_input_tokens", "cacheReadInputTokens" },
  write = { "cache_creation_input_tokens", "cacheWriteInputTokens" },
  w5m = { "ephemeral_5m_input_tokens" },
  w1h = { "ephemeral_1h_input_tokens" },
  searches = { "web_search_requests" },
}

-- Every complete usage object in s, into m (largest of each count); returns
-- where an unfinished one begins, or nil.
local function read_usage(s, m)
  local from = 1
  while true do
    local a, b = s:find('"usage"%s*:%s*{', from)
    if not a then return nil end
    local depth, i, close = 0, b, nil
    while i <= #s do
      local c = s:sub(i, i)
      if c == "{" then depth = depth + 1 elseif c == "}" then
        depth = depth - 1
        if depth == 0 then close = i break end
      end
      i = i + 1
    end
    if not close then return a end
    local u = s:sub(b, close)
    for key, names in pairs(FIELDS) do
      for _, name in ipairs(names) do
        local v = u:match('"' .. name .. '"%s*:%s*(%d+)')
        if v then
          v = tonumber(v)
          if v > (m[key] or 0) then m[key] = v end
        end
      end
    end
    from = close + 1
  end
end

local function read_text(s, m)
  if not m.model then
    local id = s:match('"model"%s*:%s*"([^"]+)"')
    if id then m.model = id end
  end
  if s:find('"stop_reason"%s*:%s*"') or s:find('"stopReason"%s*:%s*"') then m.complete = 1 end
  return read_usage(s, m)
end

-- The account's windows, as the response's own headers give them
-- (AFK-6151): only where the limiter ran on it, as the CLI reads them.
local function limits(hd, m)
  if not hd:get("anthropic-ratelimit-unified-status") then return end
  for _, w in ipairs({ "5h", "7d" }) do
    local u = tonumber(hd:get("anthropic-ratelimit-unified-" .. w .. "-utilization") or "")
    local r = tonumber(hd:get("anthropic-ratelimit-unified-" .. w .. "-reset") or "")
    if u and r then
      m["u" .. w] = u
      m["r" .. w] = math.floor(r)
    end
  end
end

local function save(h, m)
  local md = h:streamInfo():dynamicMetadata()
  for k, v in pairs(m) do md:set(NS, k, v) end
end

function envoy_on_request(h)
  local hd = h:headers()
  local what = kind(hd:get(":method") or "", hd:get(":path") or "")
  if not what then
    h:respond({[":status"] = "403", ["content-type"] = "application/json"},
      '{"type":"error","error":{"type":"permission_error","message":"afk: the gateway passes only the Messages API to the model"}}')
    return
  end
  if what ~= "spend" then return end
  hd:remove("accept-encoding")
  local m = { spend = 1 }
  local path = hd:get(":path") or ""
  local id = path:match("^/model/([^/]+)/")
  if id then m.model = unescape(id) end
  -- Whether the request may run in fast mode (AFK-7292): the API serves it
  -- only to a beta its anthropic-beta header names, which no escape hides.
  -- A body that names "speed" marks it too. The hub prices a call
  -- preemption cut by its output's top rate only where this reads 0.
  local fast = string.lower(hd:get("anthropic-beta") or ""):find("fast", 1, true)
  m.fast = fast and 1 or 0
  save(h, m)
  -- The request's ceiling on output, and every model it names (AFK-7169),
  -- read as the body streams up. Where the body puts its own model is the
  -- pod's to choose, so the hub prices a request the gateway itself cut
  -- before any answer at the dearest of them, and any other such request at
  -- the dearest rate: at most 8, each cut to 200 characters.
  local carry, most, asked, seen = "", nil, {}, {}
  for chunk in h:bodyChunks() do
    local s = carry .. chunk:getBytes(0, chunk:length())
    for v in s:gmatch('"max_tokens"%s*:%s*(%d+)') do
      v = tonumber(v)
      if not most or v > most then most = v end
    end
    if s:find('"speed"', 1, true) then fast = true end
    for v in s:gmatch('"model"%s*:%s*"([^",]+)"') do
      v = v:sub(1, 200)
      if #asked < 8 and not seen[v] then
        seen[v] = true
        asked[#asked + 1] = v
      end
    end
    carry = s:sub(-256)
  end
  if most then h:streamInfo():dynamicMetadata():set(NS, "max", most) end
  if #asked > 0 then h:streamInfo():dynamicMetadata():set(NS, "asked", table.concat(asked, ",")) end
  if fast then h:streamInfo():dynamicMetadata():set(NS, "fast", 1) end
end

function envoy_on_response(h)
  local got = h:streamInfo():dynamicMetadata():get(NS)
  if not got or not got.spend then return end
  local m = { status = tonumber(h:headers():get(":status")) or 0, model = got.model }
  if MODEL and m.status == 200 then limits(h:headers(), m) end
  save(h, m)
  local carry, bedrock = "", (h:headers():get("content-type") or ""):find("eventstream", 1, true)
  for chunk in h:bodyChunks() do
    local s = carry .. chunk:getBytes(0, chunk:length())
    carry = ""
    local open = nil
    if bedrock then
      -- An invoke stream's events: base64 inside each frame. Converse's are plain.
      local last = 1
      for b64, stop in s:gmatch('"bytes"%s*:%s*"([%w%+/=]+)"()') do
        read_text(unbase64(b64), m)
        last = stop
      end
      local rest = s:sub(last)
      local unfinished = rest:find('"bytes"', 1, true)
      if unfinished then carry = rest:sub(unfinished) end
      open = read_text(s, m)
    else
      open = read_text(s, m)
    end
    if carry == "" then
      if open and #s - open < 16384 then carry = s:sub(open) else carry = s:sub(-64) end
    end
    if #carry > 65536 then carry = carry:sub(-64) end
    save(h, m)
  end
end
`;
}

// ---------------------------------------------------------------------------
// Envoy's pieces.

const T = (name: string) => `type.googleapis.com/${name}`;
const ID_KEYS = ["session", "client", "product", "job", "account"] as const;
/**
 * What the proxy hands a listed tunnel's SNI listener (AFK-13667): the host its CONNECT named, which the listener's
 * ClientHello must name, a wildcard entry's included. The Lua sets it beside every listener it names; an inspecting
 * one reads it only where base-list hosts share it (AFK-13747), whose ClientHello must name it too.
 */
const SNI_KEYS = ["sni"] as const;
const ID_HEADERS = ID_KEYS.map((k) => `x-afk-${k}`).concat("x-afk-open", "x-afk-refuse", "x-afk-action", "x-afk-cluster", ...SNI_KEYS.map((k) => `x-afk-${k}`));

const ROUTER = { name: "envoy.filters.http.router", typed_config: { "@type": T("envoy.extensions.filters.http.router.v3.Router") } };

/**
 * A Kiro profile's ARN as the hub's orders may name one (AFK-8028): `KIRO_PROFILE_ARN` in
 * `src/lib/gateway/orders.ts`, held the same by a test. A sign-in's entry naming any other is left out, so its
 * hosts are refused.
 */
export const KIRO_PROFILE_ARN = /^arn:aws(-[a-z]+)*:codewhisperer:[a-z]{2}(-[a-z]+)+-\d:\d{12}:profile\/[A-Za-z0-9_-]{1,64}$/;

/** The header a Kiro sign-in's profile goes in (AFK-7462's record), beside each JSON body. */
export const KIRO_PROFILE_HEADER = "x-amzn-kiro-profile-arn";

/**
 * The headers Kiro's web service, the cloud config's host, reads a sign-in by (AFK-10541): kiro-cli 3.2.1's own
 * (`bffHeaders` in its engine) on an Identity Center sign-in, the profile in its own header and the identity
 * provider named. Without them `app.kiro.dev` answered a sign-in's bearer 401.
 */
export const KIRO_WEB_HEADERS = { profile: "x-kiro-profile-arn", idp: "x-kiro-idp" } as const;

/** The identity provider kiro-cli names for an Identity Center sign-in. */
export const KIRO_WEB_IDP = "AWSIdC";

/**
 * What the gateway answers a cloud config post with for a sign-in whose profile's region `app.kiro.dev` has no cell
 * for (AFK-10541): Kiro's own `CloudConfigNotEnabledException` in Smithy RPCv2 CBOR, which the engine reads as cloud
 * config off, as kiro-cli itself does for such a profile without asking. A map of `__type` and `message`.
 */
export function noCloudCellBody(): Buffer {
  const text = (v: string) => {
    const b = Buffer.from(v);
    if (b.length > 255) throw new Error("noCloudCellBody: a text past 255 bytes");
    return Buffer.concat([b.length < 24 ? Buffer.from([0x60 | b.length]) : Buffer.from([0x78, b.length]), b]);
  };
  return Buffer.concat([
    Buffer.from([0xa2]),
    text("__type"),
    text("com.amazon.kirowebportalservice#CloudConfigNotEnabledException"),
    text("message"),
    text("afk: Kiro serves no cloud config to a sign-in in this profile's region"),
  ]);
}

/** Bytes as a Lua string literal, each byte by its decimal escape. */
const luaBytes = (b: Buffer) => `"${[...b].map((x) => `\\${String(x).padStart(3, "0")}`).join("")}"`;

/**
 * The gateway pod's memory limit, which its sizes are worked out from (AFK-8988): the chart's
 * `gateway.memoryLimit`, handed to the agent as `CELL_GATEWAY_MEMORY`, and this, the chart's default, where a
 * caller names none. Envoy's overload manager reads the same limit off the pod's cgroup (`bootstrap`).
 */
export const GATEWAY_MEMORY_DEFAULT = 512 * 1024 ** 2;

/**
 * What one host costs in the forward proxy's DNS cache, its entry and the `dfp` cluster's host: about 2 KiB,
 * read off Envoy 1.39.4's `server.memory_allocated` between 2,000, 10,000 and 26,000 cached hosts, at 1.7 and
 * 0.6 KiB a host (AFK-8988, 22 Nov 2026).
 */
export const DFP_HOST_BYTES = 2 * 1024;

/**
 * The gateway's own bounds, worked out from its pod's memory limit (AFK-8988, Verification standard 2.47):
 *
 * - `maxHosts`, the hosts the forward proxy's DNS cache holds at once, a sixteenth of the pod at
 *   {@link DFP_HOST_BYTES} each: 16,384 at 512 MiB, and never fewer than Envoy's own default of 1,024. A host
 *   leaves the cache once nothing has asked for it for five minutes (`host_ttl`'s default), and a new host past
 *   the cap is answered 503 in words ({@link HOSTS_FULL_WORDS}) until one does.
 * - `signInBufferBytes`, how much of a request a Kiro sign-in's inspecting listener holds (AFK-8028): its Lua
 *   reads the whole body to set the profile, and Kiro's requests carry a conversation's history. A sixteenth of
 *   the pod, 32 MiB at 512 MiB, the size of request Anthropic's Messages API takes whole; the Lua holds a body
 *   about three times over as it rewrites it, so one such stream holds at most about a fifth of the pod, and the
 *   overload manager resets the heaviest streams where several near the limit together (`bootstrap`). A body
 *   past it is refused 413 in words ({@link signInFullWords}).
 * - `signedBufferBytes`, how much of a request an inspecting listener that signs SigV4 holds (AFK-11538): the
 *   signing filter hashes the whole body before it sends any of it, and a Bedrock request carries the
 *   conversation. The same sixteenth, 32 MiB at 512 MiB, past the 20 MB Bedrock takes; the filter holds the body
 *   once, and the overload manager counts such a stream as it does a sign-in's. A body past it is refused 413 in
 *   words ({@link signedFullWords}), where Envoy's own 1 MiB once refused it unworded.
 */
export function gatewaySizes(memoryBytes: number = GATEWAY_MEMORY_DEFAULT): { maxHosts: number; signInBufferBytes: number; signedBufferBytes: number } {
  return {
    maxHosts: Math.max(1024, Math.floor(memoryBytes / 16 / DFP_HOST_BYTES)),
    signInBufferBytes: Math.floor(memoryBytes / 16),
    signedBufferBytes: Math.floor(memoryBytes / 16),
  };
}

/** What a session reads where the forward proxy's DNS cache is full (AFK-8988). */
export function hostsFullWords(maxHosts: number): string {
  return `afk: the cell's gateway holds ${maxHosts} hosts at once, a share of its memory (the cell chart's gateway.memoryLimit), and all are in use; a host leaves once unused for five minutes, so try again then\n`;
}

/** What a Bedrock session reads where a request is past what a signing listener holds (AFK-11538). */
export function signedFullWords(bytes: number): string {
  return `afk: the cell's gateway signs a request of at most ${bytes} bytes, a share of its memory (the cell chart's gateway.memoryLimit), and this one is larger; compact the conversation to send it\n`;
}

/** What a Kiro session reads where a request is past what a sign-in's listener holds (AFK-8988). */
export function signInFullWords(bytes: number): string {
  return `afk: the cell's gateway holds a Kiro request of at most ${bytes} bytes, a share of its memory (the cell chart's gateway.memoryLimit), and this one is larger; compact the conversation to send it\n`;
}

/**
 * A Kiro sign-in's body rewrite (AFK-8028, the Security standard's *Who is let in*): every top-level
 * `profileArn` of a JSON object's dropped and the account's own put first, so no request keeps its own. A
 * request with no body passes, and so does a CBOR one where `cbor` (the cloud config's, which goes with the
 * header alone) and it is one definite-length map whose keys are definite-length text, none of them
 * `profileArn`, with nothing after it. A `profileArn` query parameter is replaced by the account's too, and one
 * whose name is spelled with an escape is refused. Any other CBOR, any body with a content-encoding, and any other body
 * this can't read as one JSON object, a top-level key with an escape in it included, is refused 400, so nothing Kiro's parser reads differently keeps a profile of the request's. The
 * header and `tokentype` are the virtual host's to set and drop. Where `noCloudCell`, a post to the cloud config is
 * answered here with {@link noCloudCellBody}, before any token goes in (AFK-10541). No body is ever logged.
 */
export function signInLua(profileArn: string, cbor: boolean, noCloudCell = false): string {
  return `
local PROFILE = ${luaString(`"profileArn":"${profileArn}"`)}
local QUERY_PROFILE = ${luaString(`profileArn=${encodeURIComponent(profileArn)}`)}
local CBOR = ${cbor ? "true" : "false"}
local NO_CLOUD_CELL = ${noCloudCell ? "true" : "false"}
local NOT_ENABLED = ${luaBytes(noCloudCellBody())}
local WS = "[ \\t\\r\\n]"

-- The object with the account's profile in place of any of its own, or nil where it isn't one object.
local function profiled(s)
  local i = s:find("[^ \\t\\r\\n]")
  if not i then return s end
  if s:byte(i) ~= 123 then return nil end
  local members, depth, from, j, n, close = {}, 0, i + 1, i, #s, nil
  while j <= n do
    local c = s:byte(j)
    if c == 34 then
      j = j + 1
      while true do
        if j > n then return nil end
        local d = s:byte(j)
        if d == 92 then j = j + 2
        elseif d == 34 then break
        else j = j + 1 end
      end
    elseif c == 123 or c == 91 then
      depth = depth + 1
    elseif c == 125 or c == 93 then
      depth = depth - 1
      if depth == 0 then
        if c ~= 125 then return nil end
        members[#members + 1] = s:sub(from, j - 1)
        close = j
        break
      end
    elseif c == 44 and depth == 1 then
      members[#members + 1] = s:sub(from, j - 1)
      from = j + 1
    end
    j = j + 1
  end
  if not close or s:find("[^ \\t\\r\\n]", close + 1) then return nil end
  local out = {"{", PROFILE}
  for k, m in ipairs(members) do
    local key = m:match("^" .. WS .. "*\\"([^\\"\\\\]*)\\"" .. WS .. "*:")
    if key == nil then
      if not (#members == 1 and not m:find("[^ \\t\\r\\n]")) then return nil end
    elseif key ~= "profileArn" then
      out[#out + 1] = ","
      out[#out + 1] = m
    end
  end
  out[#out + 1] = "}"
  return table.concat(out)
end

-- One CBOR item's head at i: its major type, its argument (a length, a count or a value), whether it's of
-- indefinite length, and where what follows it starts; nil where it can't be read.
local function head(s, i, n)
  if i > n then return nil end
  local b = s:byte(i)
  local major, ai = math.floor(b / 32), b % 32
  if ai < 24 then return major, ai, false, i + 1 end
  if ai == 31 then return major, 0, true, i + 1 end
  if ai > 27 then return nil end
  local w = ({1, 2, 4, 8})[ai - 23]
  if i + w > n then return nil end
  local v = 0
  for k = i + 1, i + w do v = v * 256 + s:byte(k) end
  return major, v, false, i + 1 + w
end

-- Where the CBOR item at i ends, walked whole, or nil where it can't be.
local function skip(s, i, n, depth)
  if depth > 64 then return nil end
  local major, v, indef, j = head(s, i, n)
  if major == nil then return nil end
  if major == 0 or major == 1 then
    if indef then return nil end
    return j
  elseif major == 2 or major == 3 then
    if not indef then
      if j + v > n + 1 then return nil end
      return j + v
    end
    while true do
      if j > n then return nil end
      if s:byte(j) == 255 then return j + 1 end
      local m, w, ind, k = head(s, j, n)
      if m ~= major or ind or k + w > n + 1 then return nil end
      j = k + w
    end
  elseif major == 4 or major == 5 then
    local per = major == 5 and 2 or 1
    if indef then
      while true do
        if j > n then return nil end
        if s:byte(j) == 255 then return j + 1 end
        for _ = 1, per do
          j = skip(s, j, n, depth + 1)
          if j == nil then return nil end
        end
      end
    end
    for _ = 1, v * per do
      j = skip(s, j, n, depth + 1)
      if j == nil then return nil end
    end
    return j
  elseif major == 6 then
    if indef then return nil end
    return skip(s, j, n, depth + 1)
  end
  if indef then return nil end
  return j
end

-- True only for one definite-length CBOR map, each key a definite-length text string and none of them
-- profileArn, with nothing after it. A byte search would miss a key in chunks (0x7f ... 0xff).
local function cborClean(s)
  local n = #s
  local major, v, indef, j = head(s, 1, n)
  if major ~= 5 or indef then return false end
  for _ = 1, v do
    local m, w, ind, k = head(s, j, n)
    if m ~= 3 or ind or k + w > n + 1 then return false end
    if s:sub(k, k + w - 1) == "profileArn" then return false end
    j = skip(s, k + w, n, 1)
    if j == nil then return false end
  end
  return j == n + 1
end

-- The path with every profileArn query parameter replaced by the account's, in the first one's place; nil
-- where a parameter's name decodes to profileArn without being spelled so, which Kiro's parser would read.
local function queried(path)
  local q = path:find("?", 1, true)
  if not q then return path end
  local parts, put = {}, false
  for p in (path:sub(q + 1) .. "&"):gmatch("([^&]*)&") do
    local name = p:match("^[^=]*")
    local decoded = name:gsub("%+", " "):gsub("%%(%x%x)", function(x) return string.char(tonumber(x, 16)) end)
    if decoded == "profileArn" then
      if name ~= "profileArn" then return nil end
      if not put then parts[#parts + 1] = QUERY_PROFILE end
      put = true
    else
      parts[#parts + 1] = p
    end
  end
  if not put then return path end
  return path:sub(1, q) .. table.concat(parts, "&")
end

function envoy_on_request(h)
  local path = h:headers():get(":path") or ""
  -- A profile whose region Kiro's web service has no cell for: its cloud config is off, and nothing goes upstream.
  if NO_CLOUD_CELL and h:headers():get(":method") == "POST" and path:find("^/service/KiroWebBearerService/operation/GetResolvedConfig[A-Za-z]*$") then
    h:respond({[":status"] = "403", ["content-type"] = "application/cbor", ["smithy-protocol"] = "rpc-v2-cbor"}, NOT_ENABLED)
    return
  end
  local rewritten = queried(path)
  if rewritten == nil then
    h:respond({[":status"] = "400", ["content-type"] = "text/plain"}, "afk: a Kiro sign-in's request must spell a profileArn query parameter plainly\\n")
    return
  end
  if rewritten ~= path then h:headers():replace(":path", rewritten) end
  local body = h:body()
  if body == nil or body:length() == 0 then return end
  local ce = string.lower(h:headers():get("content-encoding") or "identity")
  if ce ~= "identity" then
    h:respond({[":status"] = "400", ["content-type"] = "text/plain"}, "afk: a Kiro sign-in's request body must not be encoded\\n")
    return
  end
  local ct = string.lower(h:headers():get("content-type") or "")
  if ct:find("cbor", 1, true) then
    if CBOR and cborClean(body:getBytes(0, body:length())) then return end
    h:respond({[":status"] = "400", ["content-type"] = "text/plain"}, "afk: a Kiro sign-in's request carries CBOR only to the cloud config, as one plain map with no profileArn\\n")
    return
  end
  local out = profiled(body:getBytes(0, body:length()))
  if out == nil then
    h:respond({[":status"] = "400", ["content-type"] = "text/plain"}, "afk: a Kiro sign-in's request body must be one JSON object the gateway can read\\n")
    return
  end
  body:setBytes(out)
  if h:headers():get("content-length") ~= nil then h:headers():replace("content-length", tostring(#out)) end
end
`;
}

function lua(code: string) {
  return { name: LUA_FILTER, typed_config: { "@type": T("envoy.extensions.filters.http.lua.v3.Lua"), default_source_code: { inline_string: code } } };
}

/**
 * The identity, as filter state the inner listener's logs read too. Hashable,
 * so Envoy keys the pool to an inner listener on it and a request never rides
 * a connection opened with another's identity, overlapping ones included; and
 * shared `ONCE`, with the inner listener alone, so its own upstream pool stays
 * one for every session (AFK-5358).
 */
function identityState(more: readonly string[] = []) {
  return {
    name: "envoy.filters.http.set_filter_state",
    typed_config: {
      "@type": T("envoy.extensions.filters.http.set_filter_state.v3.Config"),
      on_request_headers: [...ID_KEYS, ...more].map((k) => ({
        object_key: `afk.${k}`,
        factory_key: "envoy.hashable_string",
        format_string: { text_format_source: { inline_string: `%REQ(x-afk-${k})%` } },
        shared_with_upstream: "ONCE",
      })),
    },
  };
}

/** One JSON line per request: who, where, what, how it ended. Never a body or a credential. */
function accessLog(layer: string) {
  const id = Object.fromEntries(ID_KEYS.map((k) => [k, `%FILTER_STATE(afk.${k}:PLAIN)%`]));
  return [
    {
      name: "envoy.access_loggers.stdout",
      typed_config: {
        "@type": T("envoy.extensions.access_loggers.stream.v3.StdoutAccessLog"),
        log_format: {
          json_format: {
            afk: "gateway",
            layer,
            t: "%START_TIME%",
            ...id,
            host: "%REQ(:AUTHORITY)%",
            sni: "%REQUESTED_SERVER_NAME%",
            method: "%REQ(:METHOD)%",
            path: "%REQ(X-ENVOY-ORIGINAL-PATH?:PATH)%",
            status: "%RESPONSE_CODE%",
            flags: "%RESPONSE_FLAGS%",
            details: "%RESPONSE_CODE_DETAILS%",
            rx: "%BYTES_RECEIVED%",
            tx: "%BYTES_SENT%",
            ms: "%DURATION%",
            upstream: "%UPSTREAM_HOST%",
            // The cluster it went to: on the model listener, its slot's (AFK-2758).
            cluster: "%UPSTREAM_CLUSTER%",
            // What a model response spent, as the meter read it (AFK-5730): counts alone, never a body.
            meter: `%DYNAMIC_METADATA(${METER_NS})%`,
          },
        },
      },
    },
  ];
}

function hcm(prefix: string, virtualHosts: unknown[], filters: unknown[], layer: string, upgrades?: string[], removed?: string[], replies?: unknown[]) {
  const c: Record<string, unknown> = {
    "@type": T("envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager"),
    stat_prefix: prefix,
    access_log: accessLog(layer),
    http_filters: [...filters, ROUTER],
    // Clusters are checked when a request is routed, not when the listener
    // loads: Envoy reads lds.yaml and cds.yaml as two watches, and a replica
    // that reads the listeners first would otherwise reject every one naming
    // a cluster not yet loaded, until something rewrote the files (AFK-1034).
    // Headers every virtual host removes are named once, on the route config (AFK-7821).
    route_config: { name: prefix, virtual_hosts: virtualHosts, validate_clusters: false, ...(removed ? { request_headers_to_remove: removed } : {}) },
    // Model streams and tunnels run long: the stream's own idle is the limit.
    stream_idle_timeout: "3600s",
    request_timeout: "0s",
  };
  if (upgrades?.length) c.upgrade_configs = upgrades.map((u) => ({ upgrade_type: u }));
  if (replies?.length) c.local_reply_config = { mappers: replies };
  return { name: "envoy.filters.network.http_connection_manager", typed_config: c };
}

/**
 * An inspecting listener whose rules carry keys (AFK-9815) matches its paths as
 * normalised: `.` and `..` resolved, slashes merged, and an escaped slash
 * refused, so no path reaches a key's rule by a spelling its regex doesn't
 * read, nor a host's other path by one it does.
 */
function normalised(on: boolean, h: ReturnType<typeof hcm>): ReturnType<typeof hcm> {
  if (!on) return h;
  return { ...h, typed_config: { ...h.typed_config, normalize_path: true, merge_slashes: true, path_with_escaped_slashes_action: "REJECT_REQUEST" } };
}

/**
 * What an inspecting listener holds of a body whole, and the words past it (AFK-8988, AFK-11538): a Kiro sign-in's,
 * whose Lua rewrites the body, and a SigV4 signer's, which hashes it; any other listener streams, holding Envoy's own.
 */
function heldBody(e: EgressEntry, sizes: ReturnType<typeof gatewaySizes>): { bytes: number; words: string } | null {
  if (e.kiroSignIn) return { bytes: sizes.signInBufferBytes, words: signInFullWords(sizes.signInBufferBytes) };
  if (e.sigv4) return { bytes: sizes.signedBufferBytes, words: signedFullWords(sizes.signedBufferBytes) };
  return null;
}

/** A local reply Envoy makes itself, whose details are `details`, answered in `words` instead of Envoy's own (AFK-8988). */
function replyFor(details: string, words: string) {
  return {
    filter: {
      extension_filter: {
        name: "envoy.access_loggers.extension_filters.cel",
        typed_config: { "@type": T("envoy.extensions.access_loggers.filters.cel.v3.ExpressionFilter"), expression: `response.code_details == '${details}'` },
      },
    },
    body: { inline_string: words },
    headers_to_add: [{ header: { key: "content-type", value: "text/plain" }, append_action: "OVERWRITE_IF_EXISTS_OR_ADD" }],
  };
}

const CONNECT_UP = [{ upgrade_type: "CONNECT", connect_config: {} }];
/**
 * What the gateway answers itself, each written once as a file of the
 * ConfigMap and named by every route that answers it (AFK-7821): written
 * inline, the proxy's nine routes carried about 1 KB of these on every
 * virtual host.
 */
export const ANSWERS = {
  // What a session meets at an undeclared host, and how to ask for it (AFK-1006).
  "deny-host.txt":
    "afk: this host is not on the session's allow-list. Ask for it with set_egress (the Security lead judges it against the Security standard), or read it through the research session\n",
  "deny-rule.txt": "afk: that method or path is not allowed on this host\n",
  "deny-authority.txt": "afk: a request on an inspected host names that host alone as its Host\n",
  "deny-private.txt": "afk: a session reaches public hosts only, never the cell or a private address, and a research session, a check, a build or a Do's environment never the hub either\n",
  "pending.txt": "afk: the gateway is still being given this host's certificate or credential; try again in a minute\n",
} as const;
const deny = (body: string) => ({ direct_response: { status: 403, body: { inline_string: `afk: ${body}\n` } } });
const answer = (status: number, file: keyof typeof ANSWERS) => ({ direct_response: { status, body: { filename: `${GATEWAY.config}/${file}` } } });
const DENY_HOST = answer(403, "deny-host.txt");
const DENY_RULE = answer(403, "deny-rule.txt");
const DENY_AUTHORITY = answer(403, "deny-authority.txt");
/**
 * An inspecting listener's virtual hosts: its own host alone as Host, bare or with its port (AFK-13641), and any
 * other refused, since a shared frontend, such as a cloud's storage, picks what it serves by Host, not by the SNI
 * the listener matched.
 */
const pinnedHosts = (host: string, port: number | undefined, own: Record<string, unknown>) => [
  { name: host, domains: [host, `${host}:${port ?? 443}`], ...own },
  { name: "other-authority", domains: ["*"], routes: [{ match: { prefix: "/" }, ...DENY_AUTHORITY }] },
];
const DENY_PRIVATE = answer(403, "deny-private.txt");
const OFF = { "@type": T("envoy.config.route.v3.FilterConfig"), disabled: true };
const BARE = { "envoy.filters.http.credential_injector": OFF, "envoy.filters.http.aws_request_signing": OFF };
const PENDING = answer(503, "pending.txt");

/** A name Envoy and Kubernetes both take: lowercase, digits and dashes. */
export function slugOf(s: string, max = 40): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max) || "x";
}

/** The Secret key a host's certificate is kept under: the host, made a key. */
export function certKey(host: string): string {
  return `h-${slugOf(host, 60)}`;
}

/**
 * The gateway's own CA and inspected hosts' certificates where the cell runs
 * no cert-manager (AFK-10161): a slim cell's agent mints them itself, as
 * cert-manager's Issuer `afk-gateway-ca` would, ECDSA P-256 signed SHA-256,
 * with node:crypto and the little DER below, so the agent ships no
 * dependency. A certificate is renewed with `MINTED.renewMs` left, or once
 * its CA is no longer the one held.
 */
export const MINTED = { caMs: 87_600 * 3_600_000, hostMs: 2_160 * 3_600_000, renewMs: 360 * 3_600_000 } as const;
export type Minted = { crt: string; key: string };

const derLength = (n: number): Buffer => {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let m = n; m > 0; m = Math.floor(m / 256)) bytes.unshift(m & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const oid = (dotted: string): Buffer => {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const bytes = [40 * a + b];
  for (const n of rest) {
    const run = [n & 0x7f];
    for (let m = Math.floor(n / 128); m > 0; m = Math.floor(m / 128)) run.unshift(0x80 | (m & 0x7f));
    bytes.push(...run);
  }
  return der(0x06, Buffer.from(bytes));
};
const derTime = (at: Date): Buffer => {
  const iso = at.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
  // UTCTime to 2049, GeneralizedTime from 2050 (RFC 5280 4.1.2.5).
  return at.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(iso.slice(2))) : der(0x18, Buffer.from(iso));
};
const nameOf = (cn: string) => seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, Buffer.from(cn)))));
const extension = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), der(0x04, value));
const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));
const keyId = (k: KeyObject) => createHash("sha1").update(k.export({ type: "spki", format: "der" }).subarray(-65)).digest();
const pemOf = (d: Buffer) => `-----BEGIN CERTIFICATE-----\n${d.toString("base64").replace(/.{64}/g, "$&\n").replace(/\n$/, "")}\n-----END CERTIFICATE-----\n`;

function mintCertificate(subject: string, pub: KeyObject, signer: KeyObject, issuer: string, issuerPub: KeyObject, ms: number, extensions: Buffer[], now: number): string {
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  serial[0] |= 0x40;
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    ECDSA_SHA256,
    nameOf(issuer),
    seq(derTime(new Date(now - 3_600_000)), derTime(new Date(now + ms))),
    nameOf(subject),
    pub.export({ type: "spki", format: "der" }),
    der(0xa3, seq(...extensions, extension("2.5.29.14", false, der(0x04, keyId(pub))), extension("2.5.29.35", false, seq(der(0x80, keyId(issuerPub)))))),
  );
  return pemOf(seq(tbs, ECDSA_SHA256, der(0x03, Buffer.from([0]), sign("sha256", tbs, signer))));
}

/** A new self-signed CA for the gateway's inspected hosts, named for its cell. */
export function mintGatewayCa(cell: string, now = Date.now()): Minted {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ext = [extension("2.5.29.19", true, seq(Buffer.from([0x01, 0x01, 0xff]))), extension("2.5.29.15", true, Buffer.from([0x03, 0x02, 0x01, 0x06]))];
  const cn = `afk gateway CA (${cell})`;
  return { crt: mintCertificate(cn, publicKey, privateKey, cn, publicKey, MINTED.caMs, ext, now), key: privateKey.export({ type: "sec1", format: "pem" }).toString() };
}

/** A certificate for `host` signed by `ca`, for a TLS server alone. */
export function mintHostCertificate(host: string, ca: Minted, now = Date.now()): Minted {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const caCert = new X509Certificate(ca.crt);
  const ext = [
    extension("2.5.29.19", true, seq()),
    extension("2.5.29.15", true, Buffer.from([0x03, 0x02, 0x07, 0x80])),
    extension("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))),
    extension("2.5.29.17", false, seq(der(0x82, Buffer.from(host)))),
  ];
  const issuer = caCert.subject.replace(/^CN=/, "");
  return { crt: mintCertificate(host, publicKey, createPrivateKey(ca.key), issuer, caCert.publicKey, MINTED.hostMs, ext, now), key: privateKey.export({ type: "sec1", format: "pem" }).toString() };
}

/** Whether a certificate minted here is still good to serve: signed by `ca` where one is named, with more than the renewal margin left. */
export function mintedGood(crt: string | null | undefined, now = Date.now(), ca?: string): boolean {
  if (!crt) return false;
  try {
    const c = new X509Certificate(crt);
    if (Date.parse(c.validTo) - now <= MINTED.renewMs) return false;
    return !ca || c.verify(new X509Certificate(ca).publicKey);
  } catch {
    return false;
  }
}

function sdsFile(name: string): string {
  return `sds-${name}.yaml`;
}

function sdsRef(name: string, watched: string) {
  return { name, sds_config: { path_config_source: { path: `${GATEWAY.config}/${sdsFile(name)}`, watched_directory: { path: watched } } } };
}

function injector(header: string, credential: string, traded = false) {
  return {
    name: "envoy.filters.http.credential_injector",
    typed_config: {
      "@type": T("envoy.extensions.filters.http.credential_injector.v3.CredentialInjector"),
      overwrite: true,
      credential: {
        name: "envoy.http.injected_credentials.generic",
        typed_config: {
          "@type": T("envoy.extensions.http.injected_credentials.generic.v3.Generic"),
          // A token the agent trades (AFK-2149) is read again as the agent rewrites it, from the sessions it writes.
          credential: traded ? sdsRef(`traded-${credential}`, GATEWAY.sessions) : sdsRef(`cred-${credential}`, GATEWAY.credentials),
          header,
        },
      },
    },
  };
}

/** The hour the agent asks IAM Roles Anywhere for (AFK-2634); it trades again with a third of it left (AFK-3892). */
export const ROLES_ANYWHERE_SESSION_S = 3600;

/** Where a Roles Anywhere certificate's hour of credentials sits in `afk-gateway-sessions`, as an AWS credentials file. */
export const sessionKey = (certificate: string) => `${certificate}-session`;

function sigv4(s: NonNullable<EgressEntry["sigv4"]>) {
  // A Roles Anywhere certificate signs with the hour's credentials the agent traded it for (AFK-3892), read again as the
  // agent rewrites them: Envoy's own Roles Anywhere provider checks nothing of the server it trades with.
  const file = s.rolesAnywhere
    ? { filename: `${GATEWAY.sessions}/${sessionKey(s.credential)}`, watched_directory: { path: GATEWAY.sessions } }
    : { filename: `${GATEWAY.credentials}/${s.credential}` };
  return {
    name: "envoy.filters.http.aws_request_signing",
    typed_config: {
      "@type": T("envoy.extensions.filters.http.aws_request_signing.v3.AwsRequestSigning"),
      service_name: s.service,
      region: s.region,
      use_unsigned_payload: false,
      credential_provider: {
        // Only this file: never the gateway's environment, its pod's identity or the instance's metadata.
        custom_credential_provider_chain: true,
        credentials_file_provider: { credentials_data_source: file, profile: "default" },
      },
    },
  };
}

/** Where an upstream is dialled: its host, but a full copy's stand-in at its door's Service (AFK-11432), its name still the host's in TLS. */
function dialled(e: EgressEntry): string {
  return e.standIn && e.address ? e.address : e.host;
}

function upstreamCluster(name: string, e: EgressEntry, chained = false, bundle = false) {
  const port = e.port ?? 443;
  const upgrades = (e.upgrades?.length ?? 0) > 0;
  const tls: Record<string, any> = {
    sni: e.host,
    common_tls_context: {
      validation_context: {
        // A host with its own CA (AFK-1933, a cluster's API server) trusts that alone, its name still matched,
        // in a chained gateway too: the outer gateway tunnels it, so its own CA, not the bundle, is what it presents.
        // Any other trusts the bundle where it goes through what re-signs TLS: the outer proxy, or a network that
        // intercepts with no proxy to name, whose CA the bundle holds (AFK-3817).
        trusted_ca: e.upstreamCa ? { inline_string: e.upstreamCa } : { filename: chained || bundle ? UPSTREAM.bundle : "/etc/ssl/certs/ca-certificates.crt" },
        match_typed_subject_alt_names: [{ san_type: "DNS", matcher: { exact: e.host } }],
      },
      // An upgrade (kubectl exec, a websocket) is HTTP/1.1's.
      alpn_protocols: upgrades ? ["http/1.1"] : ["h2", "http/1.1"],
    },
  };
  if (e.clientCertificate) {
    tls.common_tls_context.tls_certificates = [
      {
        certificate_chain: { filename: `${GATEWAY.credentials}/${e.clientCertificate.certificate}` },
        private_key: { filename: `${GATEWAY.credentials}/${e.clientCertificate.key}` },
      },
    ];
  }
  const tlsSocket = { name: "envoy.transport_sockets.tls", typed_config: { "@type": T("envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext"), ...tls } };
  const c: Record<string, any> = chained
    ? {
        // Its TLS rides a tunnel through the outer gateway: the internal listener `tunnelListener` makes.
        // The endpoint names its host, since an internal address has none and a route's
        // auto_host_rewrite would otherwise send the gateway's own Host to it (AFK-2368).
        "@type": T("envoy.config.cluster.v3.Cluster"),
        name,
        connect_timeout: "10s",
        load_assignment: {
          cluster_name: name,
          endpoints: [{ lb_endpoints: [{ endpoint: { hostname: e.host, address: { envoy_internal_address: { server_listener_name: `tunnel-${name}` } } } }] }],
        },
        transport_socket: {
          name: "envoy.transport_sockets.internal_upstream",
          typed_config: { "@type": T("envoy.extensions.transport_sockets.internal_upstream.v3.InternalUpstreamTransport"), transport_socket: tlsSocket },
        },
      }
    : {
        "@type": T("envoy.config.cluster.v3.Cluster"),
        name,
        type: "LOGICAL_DNS",
        dns_lookup_family: "V4_ONLY",
        connect_timeout: "10s",
        load_assignment: { cluster_name: name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: dialled(e), port_value: port } } } }] }] },
        transport_socket: tlsSocket,
      };
  if (!upgrades) {
    c.typed_extension_protocol_options = {
      "envoy.extensions.upstreams.http.v3.HttpProtocolOptions": {
        "@type": T("envoy.extensions.upstreams.http.v3.HttpProtocolOptions"),
        auto_config: { http2_protocol_options: {}, http_protocol_options: {} },
      },
    };
  }
  return c;
}

/** The outer gateway's proxy, where a chained gateway sends everything (AFK-1562), or the installation's proxy (AFK-2633). */
function outerCluster(outer: Outer) {
  const { address } = outer;
  const i = address.lastIndexOf(":");
  const host = address.slice(0, i).replace(/^\[|\]$/g, "");
  const c: Record<string, unknown> = {
    "@type": T("envoy.config.cluster.v3.Cluster"),
    name: "outer",
    type: /^[0-9a-f.:]+$/i.test(host) ? "STATIC" : "STRICT_DNS",
    dns_lookup_family: "V4_ONLY",
    connect_timeout: "10s",
    load_assignment: { cluster_name: "outer", endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: host, port_value: Number(address.slice(i + 1)) } } } }] }] },
  };
  // A proxy of the installation's reads a plain HTTP request's host from its
  // absolute form, as every forward proxy does; an outer afk gateway reads Host.
  if (!outer.token) {
    c.typed_extension_protocol_options = {
      "envoy.extensions.upstreams.http.v3.HttpProtocolOptions": {
        "@type": T("envoy.extensions.upstreams.http.v3.HttpProtocolOptions"),
        explicit_http_config: { http_protocol_options: { send_fully_qualified_url: true } },
      },
    };
  }
  return c;
}

/** What a chained gateway's CONNECTs to the outer one carry: the environment's token, read from Envoy's environment. */
const OUTER_AUTH = { header: { key: "proxy-authorization", value: `Basic %ENVIRONMENT(${UPSTREAM.auth})%` } };

/** An internal listener tunnelling an upstream cluster's TLS to `host:port` through the outer gateway (AFK-1562), with its token where it takes one. */
function tunnelListener(cluster: string, host: string, port: number, token: boolean) {
  return {
    "@type": T("envoy.config.listener.v3.Listener"),
    name: `tunnel-${cluster}`,
    internal_listener: {},
    filter_chains: [
      {
        filters: [
          {
            name: "envoy.filters.network.tcp_proxy",
            typed_config: {
              "@type": T("envoy.extensions.filters.network.tcp_proxy.v3.TcpProxy"),
              stat_prefix: `tunnel-${cluster}`,
              cluster: "outer",
              tunneling_config: { hostname: `${host}:${port}`, ...(token ? { headers_to_add: [{ ...OUTER_AUTH, append_action: "OVERWRITE_IF_EXISTS_OR_ADD" }] } : {}) },
            },
          },
        ],
      },
    ],
  };
}

/** The verdict, and the listeners, of a listed tunnel on 443 (AFK-13667), and of one through the outer gateway. */
const SNI = "sni";
const SNI_OUTER = "sni-outer";

/** The ports whose listed tunnels carry no TLS by design, so pass unread: SSH on 22, and 80, which takes no CONNECT (the hub's `UNREAD_TUNNEL_PORTS`, which the card's words follow). */
const UNREAD_PORTS = new Set<number>([22, 80] as const satisfies typeof UNREAD_TUNNEL_PORTS);

/** A listed tunnel's SNI listener on a port: on 443 `sni` (or `sni-outer`), on any other `sni-<port>` (AFK-13742). */
const sniName = (viaOuter: boolean, port: number) => `${viaOuter ? SNI_OUTER : SNI}${port === 443 ? "" : `-${port}`}`;

/**
 * A listed tunnel's verdict: its port's SNI listener's (AFK-13667, AFK-13742), whatever the port, since a CDN serves
 * TLS on 8443, 2053 and the like as it does on 443; and `tunnel`, unread, only on a port that carries no TLS by
 * design (UNREAD_PORTS). So a tunnel on any other port carrying no TLS (DNS, WHOIS, plain HTTP) is refused.
 */
function tunnelVerdict(e: EgressEntry, viaOuter: boolean): string {
  const port = e.port ?? 443;
  return UNREAD_PORTS.has(port) ? "tunnel" : sniName(viaOuter, port);
}

/** The ports other than 443 the routing's verdicts send to an SNI listener of their own (AFK-13742), each once. */
function sniPortsOf(routing: Routing): Set<number> {
  const own = Object.values(routing.plans).flatMap((jobs) => Object.values(jobs).flatMap((j) => Object.values(j.own)));
  const ports = [...Object.values(routing.base), ...own].map((v) => /^sni(?:-outer)?-([0-9]+)$/.exec(v)?.[1]);
  return new Set(ports.filter((p) => p !== undefined).map(Number));
}

/**
 * The SNI listeners every gateway has, on 443 and on each other port a listed tunnel names, and those through the
 * outer gateway where it has one: one pair a port whatever its hosts, so only a list's first entry on a new port, or
 * its last on one, touches them.
 */
function sniPairs(outer: Outer | null, maxHosts: number, ports: Iterable<number> = []): { listeners: Record<string, unknown>[]; clusters: Record<string, unknown>[] } {
  const all = [...new Set([443, ...ports])].sort((a, b) => a - b);
  const pairs = all.flatMap((port) => [sniListeners(sniName(false, port), maxHosts, null, port), ...(outer ? [sniListeners(sniName(true, port), maxHosts, outer, port)] : [])]);
  return { listeners: pairs.flatMap((p) => p.listeners), clusters: pairs.flatMap((p) => p.clusters) };
}

/**
 * The SNI listener's one rule, as CEL's syntax tree: the ClientHello's SNI, as bytes, is the host the proxy handed
 * over as filter state, which CEL reads as bytes and Envoy's CEL can't make a string.
 */
const SNI_IS_HOST = {
  call_expr: {
    function: "_==_",
    args: [
      { call_expr: { function: "bytes", args: [{ select_expr: { operand: { ident_expr: { name: "connection" } }, field: "requested_server_name" } }] } },
      { call_expr: { function: "_[_]", args: [{ ident_expr: { name: "filter_state" } }, { const_expr: { string_value: "afk.sni" } }] } },
    ],
  },
};

/**
 * The internal listeners a listed tunnel on `port` passes (AFK-13667, AFK-13742), since a CDN serves whatever site
 * the SNI names, and which go out to that port.
 * The first takes the connection only where its ClientHello names the host the CONNECT did, as the proxy handed it
 * over, so a wildcard entry's too. No SNI, any other (an ECH outer name included), bytes that aren't a ClientHello,
 * and a connection handed no host (an error, to CEL) are refused, and logged with the SNI met. Its RBAC decides on
 * the ClientHello's bytes, after a filter beside it would already have acted on the connection's opening, so what
 * reads the SNI to go out (a DNS lookup of it, a CONNECT to it through the outer gateway) is a second listener's,
 * which the first reaches only with the bytes it took. One pair whatever the hosts, so no list's change touches it.
 */
function sniListeners(name: string, maxHosts: number, outer: Outer | null, port = 443): { listeners: Record<string, unknown>[]; clusters: Record<string, unknown>[] } {
  const tcp = (cluster: string, more: Record<string, unknown> = {}) => ({
    name: "envoy.filters.network.tcp_proxy",
    typed_config: { "@type": T("envoy.extensions.filters.network.tcp_proxy.v3.TcpProxy"), stat_prefix: name, cluster, ...more },
  });
  const out = outer
    ? [tcp("outer", { tunneling_config: { hostname: `%REQUESTED_SERVER_NAME%:${port}`, ...(outer.token ? { headers_to_add: [{ ...OUTER_AUTH, append_action: "OVERWRITE_IF_EXISTS_OR_ADD" }] } : {}) } })]
    : [
        {
          name: "envoy.filters.network.sni_dynamic_forward_proxy",
          typed_config: { "@type": T("envoy.extensions.filters.network.sni_dynamic_forward_proxy.v3.FilterConfig"), dns_cache_config: dfpCache(maxHosts), port_value: port },
        },
        tcp("dfp"),
      ];
  const rbac = {
    name: "envoy.filters.network.rbac",
    typed_config: {
      "@type": T("envoy.extensions.filters.network.rbac.v3.RBAC"),
      stat_prefix: name,
      rules: { action: "ALLOW", policies: { listed: { permissions: [{ any: true }], principals: [{ any: true }], condition: SNI_IS_HOST } } },
    },
  };
  const listener = (n: string, filters: unknown[]) => ({
    "@type": T("envoy.config.listener.v3.Listener"),
    name: n,
    internal_listener: {},
    listener_filters: [{ name: "envoy.filters.listener.tls_inspector", typed_config: { "@type": T("envoy.extensions.filters.listener.tls_inspector.v3.TlsInspector") } }],
    filter_chains: [{ filters }],
  });
  return {
    listeners: [listener(name, [rbac, tcp(`${name}-out`, { access_log: SNI_LOG })]), listener(`${name}-out`, out)],
    clusters: [internalCluster(name, name), internalCluster(`${name}-out`, `${name}-out`)],
  };
}

/** A tunnel's connection the SNI listener refused (AFK-13667): who, the SNI sent, and the host the CONNECT named. */
const SNI_LOG = [
  {
    name: "envoy.access_loggers.stdout",
    filter: {
      extension_filter: {
        name: "envoy.access_loggers.extension_filters.cel",
        typed_config: { "@type": T("envoy.extensions.access_loggers.filters.cel.v3.ExpressionFilter"), expression: "connection.termination_details.startsWith('rbac_')" },
      },
    },
    typed_config: {
      "@type": T("envoy.extensions.access_loggers.stream.v3.StdoutAccessLog"),
      log_format: {
        json_format: {
          afk: "gateway",
          layer: "sni",
          t: "%START_TIME%",
          ...Object.fromEntries(ID_KEYS.map((k) => [k, `%FILTER_STATE(afk.${k}:PLAIN)%`])),
          sni: "%REQUESTED_SERVER_NAME%",
          details: "%CONNECTION_TERMINATION_DETAILS% for CONNECT %FILTER_STATE(afk.sni:PLAIN)%",
        },
      },
    },
  },
];

/**
 * The explicit proxy's virtual hosts: one per listed host and port (`keys`, sorted), each carrying its key for the
 * Lua, then the catch-all. Every one has the same routes, which act on the verdict the Lua set, but that a host the
 * installation's no-proxy list names tunnels past its proxy, and a listed host on 80 takes no CONNECT (AFK-13667).
 */
function proxyVhosts(keys: string[], outer: Outer | null, chained: (host: string) => boolean): Record<string, unknown>[] {
  const tunnel = (connect: boolean, direct: boolean): Record<string, unknown> => {
    if (outer && !direct) {
      // Forwarded to the outer gateway as it came, CONNECT and all, with the environment's token (AFK-1562),
      // or to the installation's proxy with none (AFK-2633).
      const route = connect ? { cluster: "outer", upgrade_configs: [{ upgrade_type: "CONNECT" }], timeout: "0s" } : { cluster: "outer", timeout: "0s" };
      return outer.token ? { route, request_headers_to_add: [{ ...OUTER_AUTH, append_action: "OVERWRITE_IF_EXISTS_OR_ADD" }] } : { route };
    }
    return connect ? { route: { cluster: "dfp", upgrade_configs: CONNECT_UP, timeout: "0s" } } : { route: { cluster: "dfp", timeout: "0s" } };
  };
  const action = (a: string) => ({ name: "x-afk-action", string_match: { exact: a } });
  const refuse = [{ name: "x-afk-refuse", string_match: { exact: "1" } }];
  // A listed host on 80 takes no CONNECT (AFK-13667): its plain requests are routed by their own Host, where a
  // tunnel's bytes could name any site its CDN serves.
  const proxyRoutes = (direct: boolean, plain = false): Record<string, unknown>[] => [
    // A check's or a build's request for the hub, the cell or a private address (AFK-1457), or a session's for the cell or a private address (AFK-1560), whatever its lists say.
    { match: { connect_matcher: {}, headers: refuse }, ...DENY_PRIVATE },
    { match: { prefix: "/", headers: refuse }, ...DENY_PRIVATE },
    ...(plain ? [] : [{ match: { connect_matcher: {}, headers: [action("tunnel")] }, ...tunnel(true, direct) }]),
    { match: { prefix: "/", headers: [action("tunnel")] }, ...tunnel(false, direct) },
    // An inspected host takes only a CONNECT, to the listener the Lua named, and only an inspecting one, or a
    // listed tunnel's SNI listener (AFK-13667).
    {
      match: { connect_matcher: {}, headers: [action("inspect"), { name: "x-afk-cluster", string_match: { safe_regex: { regex: `^(inspect-.+|${SNI}(-outer)?(-[0-9]+)?)$` } } }] },
      route: { cluster_header: "x-afk-cluster", upgrade_configs: CONNECT_UP, timeout: "0s" },
    },
    { match: { connect_matcher: {}, headers: [action("pending")] }, ...PENDING },
    { match: { prefix: "/", headers: [action("pending")] }, ...PENDING },
    // No verdict, or one this request can't take: refused.
    { match: { connect_matcher: {} }, ...DENY_HOST },
    { match: { prefix: "/" }, ...DENY_HOST },
  ];
  const routes = proxyRoutes(false);
  // A host the no-proxy list names leaves directly (AFK-2633).
  const direct = outer ? proxyRoutes(true) : routes;
  const plainRoutes = proxyRoutes(false, true);
  const plainDirect = outer ? proxyRoutes(true, true) : plainRoutes;
  const vhosts: Record<string, unknown>[] = [];
  for (const k of keys) {
    const [host, port] = [k.slice(0, k.lastIndexOf(":")), k.slice(k.lastIndexOf(":") + 1)];
    vhosts.push({
      name: slugOf(k, 60),
      domains: port === "80" ? [k, host] : [k],
      metadata: { filter_metadata: { [LUA_FILTER]: { [VHOST_KEY]: k } } },
      routes: port === "80" ? (chained(host) ? plainRoutes : plainDirect) : chained(host) ? routes : direct,
    });
  }
  vhosts.push({ name: "any", domains: ["*"], routes });
  return vhosts;
}

function internalCluster(name: string, listener: string) {
  return {
    "@type": T("envoy.config.cluster.v3.Cluster"),
    name,
    connect_timeout: "2s",
    load_assignment: { cluster_name: name, endpoints: [{ lb_endpoints: [{ endpoint: { address: { envoy_internal_address: { server_listener_name: listener } } } }] }] },
    transport_socket: {
      name: "envoy.transport_sockets.internal_upstream",
      typed_config: {
        "@type": T("envoy.extensions.transport_sockets.internal_upstream.v3.InternalUpstreamTransport"),
        transport_socket: { name: "envoy.transport_sockets.raw_buffer", typed_config: { "@type": T("envoy.extensions.transport_sockets.raw_buffer.v3.RawBuffer") } },
      },
    },
    // A connection of its own for each request, so no idle one is kept per
    // identity the pool is keyed on (AFK-5358). The upstream past it stays pooled.
    typed_extension_protocol_options: {
      "envoy.extensions.upstreams.http.v3.HttpProtocolOptions": {
        "@type": T("envoy.extensions.upstreams.http.v3.HttpProtocolOptions"),
        common_http_protocol_options: { max_requests_per_connection: 1 },
        explicit_http_config: { http_protocol_options: {} },
      },
    },
  };
}

/**
 * The forward proxy's DNS cache, holding at most `maxHosts` (`gatewaySizes`). Its name carries its
 * size: a running Envoy refuses a listener or cluster naming a cache it holds with other settings,
 * and keeps the old proxy listener whole, its Lua's kill switch and revocations included, until
 * the pod restarts. A new size is a new cache, which the listener and the cluster both move to.
 */
const dfpCache = (maxHosts: number) => ({ name: `dfp-${maxHosts}`, dns_lookup_family: "V4_ONLY", max_hosts: maxHosts });

function routesFor(e: EgressEntry, cluster: string) {
  if (!e.rules?.length) return [{ match: { prefix: "/" }, route: { cluster, timeout: "0s", auto_host_rewrite: false } }];
  const keys = ruleInjectors(e);
  // Every rule's injector off but those the route names (AFK-9815).
  const only = (on: string[]) => Object.fromEntries([...keys.values()].filter((f) => !on.includes(f)).map((f) => [f, OFF]));
  const routes: Record<string, unknown>[] = [];
  for (const r of e.rules) {
    const match: Record<string, any> = r.path ? { safe_regex: { regex: r.path } } : { prefix: "/" };
    const methods = r.methods.map((m) => m.toUpperCase()).filter((m) => /^[A-Z]+$/.test(m));
    const headers: Record<string, unknown>[] = [];
    if (methods.length > 0) headers.push({ name: ":method", string_match: { safe_regex: { regex: methods.join("|") } } });
    // A search's qualifiers as the rule Lua read them (AFK-9815): the whole of them must match.
    if (r.search !== undefined) headers.push({ name: SEARCH_HEADER, string_match: { safe_regex: { regex: `^@(?:${r.search})$` } } });
    if (headers.length > 0) match.headers = headers;
    const query = Object.entries(r.query ?? {});
    if (query.length > 0) match.query_parameters = query.map(([name, exact]) => ({ name, string_match: { exact } }));
    if (r.deny) routes.push({ match, ...DENY_RULE });
    // Nothing put in: every credential and signing filter is off on this route.
    else if (r.bare) routes.push({ match, route: { cluster, timeout: "0s" }, typed_per_filter_config: { ...BARE, ...only([]) } });
    // A search's key goes in by its own injector, which reads the qualifiers itself (`searchInjectors`): every other is off.
    else if (r.inject?.length && r.search !== undefined) routes.push({ match, route: { cluster, timeout: "0s" }, typed_per_filter_config: { ...BARE, ...only([]) } });
    // Its own keys alone (AFK-9815): the entry's are off, and every other rule's.
    else if (r.inject?.length) {
      routes.push({ match, route: { cluster, timeout: "0s" }, typed_per_filter_config: { ...BARE, ...only(r.inject.map((i) => keys.get(injectKey(i))!)) } });
    } else routes.push({ match, route: { cluster, timeout: "0s" }, ...(keys.size ? { typed_per_filter_config: only([]) } : {}) });
  }
  routes.push({ match: { prefix: "/" }, ...DENY_RULE });
  return routes;
}

/** The header the rule Lua writes a search's qualifiers in, for a rule's `search` to match (AFK-9815); never sent on. */
export const SEARCH_HEADER = "x-afk-search";

const injectKey = (i: { header: string; credential: string }) => `${i.header.toLowerCase()}\n${i.credential}`;

/**
 * Each distinct key an entry's rules put in, but a search's, and the name of
 * its injector, which every route but its own rules' turns off (AFK-9815).
 */
function ruleInjectors(e: EgressEntry): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of e.rules ?? []) if (r.search === undefined) for (const i of r.inject ?? []) if (!out.has(injectKey(i))) out.set(injectKey(i), `afk.rule-inject.${out.size}`);
  return out;
}

/**
 * A search rule's injectors (AFK-9815). Envoy decides which filters a
 * request runs from the route it meets as its filters are made, before the
 * rule Lua has read the search's qualifiers, so a search's key can't be one a
 * route turns on. Its injector runs on every route instead, each wrapped in a
 * matcher that skips it unless the request is the rule's: its method, its
 * path (the query aside) and the qualifiers the Lua wrote. A rule whose path
 * isn't anchored at its end gets none, and so no key.
 */
function searchInjectors(e: EgressEntry): unknown[] {
  const out: unknown[] = [];
  (e.rules ?? []).forEach((r, n) => {
    if (r.search === undefined || !r.inject?.length || r.deny || r.bare || !r.path?.endsWith("$")) return;
    const header = (name: string, regex: string) => ({
      single_predicate: {
        input: { name, typed_config: { "@type": T("envoy.type.matcher.v3.HttpRequestHeaderMatchInput"), header_name: name } },
        value_match: { safe_regex: { google_re2: {}, regex } },
      },
    });
    const methods = r.methods.map((m) => m.toUpperCase()).filter((m) => /^[A-Z]+$/.test(m));
    const all = [
      header(":path", `${r.path!.slice(0, -1)}(?:\\?.*)?$`),
      header(SEARCH_HEADER, `^@(?:${r.search})$`),
      ...(methods.length ? [header(":method", `^(?:${methods.join("|")})$`)] : []),
    ];
    for (const [i, inject] of r.inject.entries()) {
      out.push({
        name: `afk.search-inject.${n}.${i}`,
        typed_config: {
          "@type": T("envoy.extensions.common.matching.v3.ExtensionWithMatcher"),
          extension_config: injector(inject.header.toLowerCase(), inject.credential),
          xds_matcher: {
            matcher_list: {
              matchers: [
                {
                  predicate: { not_matcher: { and_matcher: { predicate: all } } },
                  on_match: { action: { name: "skip", typed_config: { "@type": T("envoy.extensions.filters.common.matcher.action.v3.SkipFilter") } } },
                },
              ],
            },
          },
        },
      });
    }
  });
  return out;
}

/** Whether an entry carries keys on its rules (AFK-9815), so its listener reads paths normalised and runs the rule Lua. */
const keyedByRule = (e: EgressEntry) => (e.rules ?? []).some((r) => !!r.inject?.length || r.search !== undefined);

/**
 * The rule Lua (AFK-9815), first in the filters of an entry whose rules carry
 * keys. It drops an Authorization that is only a pod's stand-in
 * (`placeholderFor`), so a path no key goes in on reaches the host with none
 * rather than a stand-in it would refuse; and it writes {@link SEARCH_HEADER}:
 * `@`, then each `org:`, `user:` and `repo:` qualifier of the request's `q`,
 * decoded and lowercased, negated ones with their `-`, joined by spaces. Quotes
 * read as spaces, so a quoted qualifier still counts. Only a plain conjunction
 * is read: two `q`s, a parameter besides `q`, `sort`, `order`, `per_page` and
 * `page` (`advanced_search`, or `/search/labels`' `repository_id`, which
 * scopes it past `q`), a parenthesis, or an AND, OR or NOT word read `@!`,
 * which no rule matches. The route is chosen again after it.
 */
export const RULE_LUA = `
local function decode(s)
  s = s:gsub("%+", " ")
  return (s:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end))
end

function envoy_on_request(handle)
  local headers = handle:headers()
  local auth = headers:get("authorization")
  if auth and auth:find("afk-gateway-placeholder-", 1, true) then headers:remove("authorization") end
  local path = headers:get(":path") or ""
  local query = path:match("%?(.*)$") or ""
  local paging = { sort = true, order = true, per_page = true, page = true }
  local q, n, other = "", 0, false
  for pair in query:gmatch("[^&]+") do
    local k, v = pair:match("^([^=]*)=?(.*)$")
    k = decode(k)
    if k == "q" then
      n = n + 1
      q = decode(v)
    elseif not paging[k] then
      other = true
    end
  end
  -- Only a plain conjunction is read: two q's, any other parameter, a grouping or a boolean word read as no key.
  q = q:lower()
  local names = {}
  local plain = n <= 1 and not other and not q:find("[()]")
  if plain then
    for word in q:gsub('"', " "):gmatch("%S+") do
      if word == "or" or word == "and" or word == "not" then plain = false break end
      local neg, key, value = word:match("^(%-?)(%a+):(.*)$")
      if key == "org" or key == "user" or key == "repo" then names[#names + 1] = neg .. key .. ":" .. value end
    end
  end
  if not plain then names = { "!" } end
  headers:replace("${SEARCH_HEADER}", "@" .. table.concat(names, " "))
  handle:clearRouteCache()
end
`;

// ---------------------------------------------------------------------------
// The whole of it.

const keyOf = (e: Pick<EgressEntry, "host" | "port">) => `${e.host.toLowerCase()}:${e.port ?? 443}`;

/** A product's hosts: the base list, with its own entries in place of any for the same host and port. */
export function effectiveEntries(base: EgressEntry[], own: EgressEntry[]): Map<string, EgressEntry> {
  const out = new Map<string, EgressEntry>();
  for (const e of [...base, ...own]) {
    // Only an exact host can be inspected: afk's CA issues it one certificate.
    if (e.mode === "inspect" && e.host.includes("*")) continue;
    out.set(keyOf(e), e);
  }
  return out;
}

export interface Rendered {
  /** The ConfigMap's files: `lds.yaml`, `cds.yaml`, the proxy's routes and its sessions' variants (AFK-8921), the gateway's own answers and an SDS file per credential and certificate. */
  files: Record<string, string>;
  /** The revocations' file, for {@link REVOKED_CONFIGMAP} (AFK-7821), never in `files` or the generation. */
  revoked: string;
  /** The hosts an inspecting listener terminates TLS for: each needs a certificate from afk's CA. */
  inspectedHosts: string[];
  /** The verdicts the proxy's Lua reads (AFK-1887). */
  routing: Routing;
  /**
   * The hash of the config, which its generation listener answers with
   * (AFK-2972): the files but that listener, which carries it.
   */
  generation: string;
  /** What it left out for want of a certificate or credential, and whose route each was (AFK-2972). */
  short: GatewayPending[];
  /** The revocations it dropped to fit their ConfigMap, and the cut that refuses their tokens instead (AFK-8986): null where all fit. */
  cut: { dropped: number; before: number } | null;
}

/**
 * Envoy's listeners, clusters and secrets for these orders. `certified` is the
 * hosts whose certificate the gateway already holds, and `held` the
 * credentials it holds: Envoy rejects a listener whose file is missing or
 * unreadable, and with it every other host that listener inspects, so an
 * inspected host short of either is left out of the listeners and refused
 * (never tunnelled past its rules) until both are there. A client whose
 * Claude credential isn't held yet gets no model route. `via` is what it
 * chains through, and `bundle` says its upstream bundle holds a CA what lies
 * beyond re-signs TLS with, which the hosts it reaches direct trust too
 * (AFK-3817).
 */
/**
 * The domains a research session may not reach (AFK-1007): the hub's, from
 * the hostname its agent reaches it on, and everything under the domain that
 * hostname is in, where that is the hub's own (three labels or more), never
 * a whole registrable domain a cloud's other tenants share.
 */
export function hubDomains(hub: string[]): string[] {
  const out = new Set<string>();
  for (const h of hub) {
    const host = h.toLowerCase().replace(/\.$/, "");
    if (!host) continue;
    out.add(host);
    const parent = host.split(".").slice(1).join(".");
    if (parent.split(".").length >= 3) out.add(parent);
  }
  return [...out];
}

/**
 * The hosts a click op's run or driver is let reach past the refusal of
 * private names (AFK-11432): a full copy's own stand-in, which its session's
 * closed variant flags `standIn` and inspects, exactly, and nothing else.
 */
export function standInHosts(orders: Pick<GatewayOrders, "clients">): string[] {
  const closed = orders.clients.flatMap((c) => c.products).filter((p) => p.session && p.closed);
  const hosts = closed.flatMap((p) => p.entries).filter((e) => e.standIn && e.mode === "inspect").map((e) => e.host.toLowerCase());
  return [...new Set(hosts)].sort();
}

/**
 * The hosts a replay's pod is let reach under the hub's domain (AFK-6584):
 * each staging place's host its product's replay variant names with a driver
 * token put in, exactly, and nothing else under that domain.
 */
export function replayHosts(orders: Pick<GatewayOrders, "clients">): string[] {
  const out = new Set<string>();
  for (const c of orders.clients) for (const p of c.products) if (p.job === REPLAY_JOB && !p.session) for (const e of p.entries) if (e.inject?.length) out.add(e.host.toLowerCase());
  return [...out].sort();
}

/**
 * Every credential an entry's filters or its upstream's TLS read: for a Roles Anywhere certificate, the hour the agent
 * traded it for too (AFK-3892), held once the agent has written it, so an entry is never rendered naming a file that
 * isn't there.
 */
function credentialsOf(e: EgressEntry): string[] {
  return [
    ...(e.inject ?? []).map((i) => i.credential),
    ...(e.rules ?? []).flatMap((r) => (r.inject ?? []).map((i) => i.credential)),
    e.sigv4?.credential,
    e.sigv4?.rolesAnywhere?.privateKey,
    e.sigv4?.rolesAnywhere ? sessionKey(e.sigv4.credential) : undefined,
    e.codeartifact ? codeartifactKey(e.codeartifact) : undefined,
    e.clientCertificate?.certificate,
    e.clientCertificate?.key,
  ].filter(
    (c): c is string => !!c,
  );
}

/** An inspecting listener's one filter chain: its host's SNI, its certificate from afk's CA, and its connection manager. */
function inspectChain(host: string, upgrades: boolean, net: unknown) {
  return {
    filter_chain_match: { server_names: [host] },
    transport_socket: {
      name: "envoy.transport_sockets.tls",
      typed_config: {
        "@type": T("envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext"),
        common_tls_context: {
          alpn_protocols: upgrades ? ["http/1.1"] : ["h2", "http/1.1"],
          tls_certificate_sds_secret_configs: [sdsRef(`cert-${certKey(host)}`, GATEWAY.certificates)],
        },
      },
    },
    filters: [net],
  };
}

/**
 * The inspecting listeners base-list entries share (AFK-13747): an entry the same as another but for its host joins
 * that one's listener, which then names each host on one filter chain, with a certificate for each, a virtual host for
 * each to its own upstream, and the Host held to the SNI. The base list changes only with afk, so no product's list
 * ever reshapes, and so drains, a shared listener; a Bedrock host keeps its own, whose meter is its alone.
 */
function sharedListeners(baseEntries: Map<string, EgressEntry>) {
  const base = new Set([...baseEntries.values()].map((e) => JSON.stringify(e)));
  const groups = new Map<string, Shared>();
  /** Each listener `own` built, by name, for a group to take as its first. */
  const built = new Map<string, Omit<Shared, "name" | "hosts">>();
  const groupOf = (e: EgressEntry) => (base.has(JSON.stringify(e)) && !e.host.toLowerCase().startsWith("bedrock-runtime.") ? JSON.stringify({ ...e, host: "" }) : null);
  return {
    built,
    /** The listener an inspected entry takes: its group's, which `join` adds it to, or the one `own` builds for it, which its group then shares. */
    inspect(e: EgressEntry, own: (e: EgressEntry) => string, join: (s: Shared, e: EgressEntry) => void): string {
      const group = groupOf(e);
      const shared = group ? groups.get(group) : undefined;
      if (shared) return (join(shared, e), shared.name);
      const name = own(e);
      if (group) groups.set(group, { name, ...built.get(name)!, hosts: [{ host: e.host.toLowerCase(), port: e.port }] });
      return name;
    },
  };
}

/** A host's certificate from afk's CA, as the SDS file an inspecting listener reads it from. */
const certSecret = (host: string) =>
  yamlOf({
    resources: [
      {
        "@type": T("envoy.extensions.transport_sockets.tls.v3.Secret"),
        name: `cert-${certKey(host)}`,
        tls_certificate: {
          certificate_chain: { filename: `${GATEWAY.certificates}/${certKey(host)}.crt` },
          private_key: { filename: `${GATEWAY.certificates}/${certKey(host)}.key` },
        },
      },
    ],
  });

/** An inspecting listener base-list hosts share (AFK-13747): its filter chain and connection manager, which each host joins. */
type Shared = { name: string; chain: any; hcm: any; own: Record<string, unknown>; hosts: { host: string; port?: number }[] };

/** A request a shared listener lets through (AFK-13747): its SNI is a host of the listener's, and so is its Host, bare or with its port. */
function hostIsSni(host: string, port: number | undefined) {
  const authority = (a: string) => ({ header: { name: ":authority", string_match: { exact: a, ignore_case: true } } });
  return { and_rules: { rules: [{ requested_server_name: { exact: host, ignore_case: true } }, { or_rules: { rules: [authority(host), authority(`${host}:${port ?? 443}`)] } }] } };
}
/** What Envoy's RBAC names a request no policy let through. */
const RBAC_REFUSED = "rbac_access_denied_matched_policy[none]";

/**
 * A host joining a shared listener (AFK-13747): its SNI on the filter chain, its certificate, its virtual host before
 * the catch-all that refuses any other Host, and a permission holding its Host to its SNI, which an RBAC filter, put
 * in when a second host joins, reads first, beside the SNI listener's own rule that the SNI is the CONNECT's host.
 * Without them a ClientHello or a Host naming one of the listener's hosts on a CONNECT to another would reach that
 * other's upstream; with no SNI, none matches the filter chain.
 */
function joinShared(s: Shared, host: string, port: number | undefined, own: Record<string, unknown>) {
  s.chain.filter_chain_match.server_names.push(host);
  s.chain.transport_socket.typed_config.common_tls_context.tls_certificate_sds_secret_configs.push(sdsRef(`cert-${certKey(host)}`, GATEWAY.certificates));
  const vhosts = s.hcm.route_config.virtual_hosts as unknown[];
  vhosts.splice(vhosts.length - 1, 0, pinnedHosts(host, port, own)[0]);
  s.hosts.push({ host, port });
  if (s.hosts.length === 2) {
    // One policy: the SNI is the host the CONNECT named, as the proxy handed it over, and the Host is that SNI.
    const own = { permissions: [hostIsSni(s.hosts[0].host, s.hosts[0].port)], principals: [{ any: true }], condition: SNI_IS_HOST };
    s.hcm.http_filters.unshift({ name: "envoy.filters.http.rbac", typed_config: { "@type": T("envoy.extensions.filters.http.rbac.v3.RBAC"), rules: { action: "ALLOW", policies: { own } } } });
    s.hcm.local_reply_config = { mappers: [...(s.hcm.local_reply_config?.mappers ?? []), { ...replyFor(RBAC_REFUSED, ""), body: { filename: `${GATEWAY.config}/deny-authority.txt` } }] };
  }
  s.hcm.http_filters[0].typed_config.rules.policies.own.permissions.push(hostIsSni(host, port));
}

export function renderGateway(
  given: GatewayOrders,
  certified: Set<string>,
  held: Set<string>,
  hub: string[] = [],
  via: string | Outer | null = null,
  bundle = false,
  memoryBytes: number = GATEWAY_MEMORY_DEFAULT,
  stale: Set<string> = new Set(),
): Rendered {
  // Revocations past their ConfigMap's limit are cut, the oldest first, by a raised revoked-before (AFK-8986).
  const { orders, cut } = fitRevocations(given);
  const sizes = gatewaySizes(memoryBytes);
  const outer: Outer | null = typeof via === "string" ? { address: via, token: true, noProxy: [] } : via;
  // Whether a host's connections go through the outer proxy: every one but those its no-proxy list names.
  const chained = (host: string) => !!outer && !bypasses(outer.noProxy, host);
  const listeners: Record<string, unknown>[] = [];
  const clusters: Record<string, unknown>[] = [];
  const files: Record<string, string> = {};
  const credentialsUsed = new Set<string>();
  const tradedUsed = new Set<string>();
  const inspectedHosts = new Set<string>();
  // Every file of the pod's secrets the config names, which the generation listener checks it can open.
  const opened = new Set<string>();
  const short: GatewayPending[] = [];
  const shortOf = (e: EgressEntry, scope: Omit<GatewayPending, "host" | "credential">) => {
    if (!certified.has(e.host.toLowerCase())) short.push({ host: e.host.toLowerCase(), ...scope });
    for (const c of credentialsOf(e)) if (!held.has(c)) short.push({ credential: c, ...scope });
  };
  // A credential held at another version than the orders' (AFK-11195) is still served, since its token may still
  // work, but is on its way all the same, once for each route, so a start on its route waits for it.
  const staleSaid = new Set<string>();
  const staleOf = (e: EgressEntry, scope: { client: string; account: string }) => {
    for (const c of credentialsOf(e).filter((k) => stale.has(k))) {
      const said = `${scope.client}/${scope.account}/${c}`;
      if (!staleSaid.has(said)) (staleSaid.add(said), short.push({ credential: c, ...scope }));
    }
  };

  // Each product's hosts, its own variant's and each job's.
  type Plan = { product: string; job: string | null; session: string | null; open: boolean; closed: boolean; entries: Map<string, EgressEntry> };
  const baseEntries = effectiveEntries(orders.base, []);
  const plans: Plan[] = [];
  for (const c of orders.clients) {
    for (const p of c.products) plans.push({ product: p.id, job: p.job ?? null, session: p.session ?? null, open: p.open, closed: !!p.closed, entries: effectiveEntries(p.closed ? [] : orders.base, p.entries) });
  }
  // The credentials of every client's Claude slots a Bedrock host could be signed with (AFK-3059).
  const claudeCredentials = new Set(
    orders.clients.flatMap((c) => [...(c.slot ? [c.slot] : []), ...(c.bedrock ?? []).flatMap((b) => credentialsOf(b.entry))]),
  );
  const claudeListeners = new Set<string>();
  const ready = (e: EgressEntry) => certified.has(e.host.toLowerCase()) && credentialsOf(e).every((c) => held.has(c));

  // The inspecting listeners, one per distinct inspected entry (AFK-1887):
  // every variant whose entry is the same, credential, header and rules and
  // all, shares it, since its filters would be byte for byte the same. So a
  // credential is still only ever in the filters of the entries that name it.
  const [inspecting, sharing] = [new Map<string, string>(), sharedListeners(baseEntries)];
  // An inspected host's upstream, through the outer gateway where it goes that way.
  const upstreamOf = (up: string, e: EgressEntry) => {
    clusters.push(upstreamCluster(up, e, chained(e.host), bundle));
    if (outer && chained(e.host)) listeners.push(tunnelListener(up, e.host, e.port ?? 443, outer.token));
  };
  const listenerOf = (e: EgressEntry): string => {
    const content = JSON.stringify(e);
    const known = inspecting.get(content);
    if (known) return known;
    const host = e.host.toLowerCase();
    const name = `inspect-${slugOf(keyOf(e), 40)}-${createHash("sha256").update(content).digest("hex").slice(0, 10)}`;
    inspecting.set(content, name);
    const up = `up-${name.slice("inspect-".length)}`;
    upstreamOf(up, e);
    const claude = host.startsWith("bedrock-runtime.") && credentialsOf(e).some((c) => claudeCredentials.has(c));
    if (claude) claudeListeners.add(name);
    // A Claude account's Bedrock host is metered as the model listener is (AFK-5730).
    const filters: unknown[] = claude ? [lua(meterLua(false))] : [];
    // A Roles Anywhere certificate is the agent's to trade, so what Envoy opens is the hour's credentials it wrote (AFK-3892).
    if (e.sigv4?.rolesAnywhere) opened.add(`${GATEWAY.sessions}/${sessionKey(e.sigv4.credential)}`);
    for (const c of [e.sigv4?.rolesAnywhere ? null : e.sigv4?.credential, e.clientCertificate?.certificate, e.clientCertificate?.key]) {
      if (c) opened.add(`${GATEWAY.credentials}/${c}`);
    }
    opened.add(`${GATEWAY.certificates}/${certKey(host)}.crt`).add(`${GATEWAY.certificates}/${certKey(host)}.key`);
    // A Kiro sign-in's profile, set in its body before its token goes in (AFK-8028).
    if (e.kiroSignIn) filters.push(lua(signInLua(e.kiroSignIn.profileArn, !!e.kiroSignIn.cbor, !!e.kiroSignIn.noCloudCell)));
    // An entry whose rules carry keys reads each request's stand-in and search first (AFK-9815).
    const byRule = keyedByRule(e);
    if (byRule) filters.push({ name: RULE_LUA_FILTER, typed_config: { "@type": T("envoy.extensions.filters.http.lua.v3.Lua"), default_source_code: { inline_string: RULE_LUA } } });
    for (const i of e.inject ?? []) {
      filters.push(injector(i.header.toLowerCase(), i.credential));
      credentialsUsed.add(i.credential);
    }
    // Each rule's own keys, which every route but its own rules' turns off (AFK-9815).
    for (const [k, filter] of ruleInjectors(e)) {
      const [header, credential] = [k.slice(0, k.indexOf("\n")), k.slice(k.indexOf("\n") + 1)];
      filters.push({ ...injector(header, credential), name: filter });
      credentialsUsed.add(credential);
    }
    filters.push(...searchInjectors(e));
    for (const r of e.rules ?? []) if (r.search !== undefined) for (const i of r.inject ?? []) credentialsUsed.add(i.credential);
    // A CodeArtifact domain's token, which the agent trades by its own role (AFK-2149), as the whole Authorization.
    if (e.codeartifact) {
      const key = codeartifactKey(e.codeartifact);
      filters.push(injector("authorization", key, true));
      tradedUsed.add(key);
    }
    if (e.sigv4) filters.push(sigv4(e.sigv4));
    // A Kiro sign-in drops `tokentype`, which Kiro answers `Invalid token` beside a sign-in, and sets its profile (AFK-8028).
    const signIn = e.kiroSignIn
      ? {
          request_headers_to_remove: [...ID_HEADERS, "tokentype", ...(e.kiroSignIn.web ? [KIRO_PROFILE_HEADER] : [])],
          request_headers_to_add: (e.kiroSignIn.web
            ? [
                [KIRO_WEB_HEADERS.profile, e.kiroSignIn.profileArn],
                [KIRO_WEB_HEADERS.idp, KIRO_WEB_IDP],
              ]
            : [[KIRO_PROFILE_HEADER, e.kiroSignIn.profileArn]]
          ).map(([key, value]) => ({ header: { key, value }, append_action: "OVERWRITE_IF_EXISTS_OR_ADD" })),
        }
      : { request_headers_to_remove: byRule ? [...ID_HEADERS, SEARCH_HEADER] : ID_HEADERS };
    const vh = pinnedHosts(host, e.port, { routes: routesFor(e, up), ...signIn });
    const [held, upgrades] = [heldBody(e, sizes), e.upgrades?.length ? e.upgrades : undefined];
    const net = normalised(byRule, hcm(name, vh, filters, "inspect", upgrades, undefined, held ? [replyFor("request_payload_too_large", held.words)] : undefined));
    const chain = inspectChain(host, !!upgrades, net);
    sharing.built.set(name, { chain, hcm: net.typed_config, own: signIn });
    listeners.push({
      "@type": T("envoy.config.listener.v3.Listener"),
      name,
      internal_listener: {},
      ...(held ? { per_connection_buffer_limit_bytes: held.bytes } : {}),
      listener_filters: [{ name: "envoy.filters.listener.tls_inspector", typed_config: { "@type": T("envoy.extensions.filters.listener.tls_inspector.v3.TlsInspector") } }],
      filter_chains: [chain],
    });
    clusters.push(internalCluster(name, name));
    files[sdsFile(`cert-${certKey(host)}`)] = certSecret(host);
    return name;
  };
  // A base-list host joining the listener its group shares (AFK-13747), once for each entry.
  const joinBase = (s: Shared, e: EgressEntry) => {
    const [content, host, up] = [JSON.stringify(e), e.host.toLowerCase(), `up-${slugOf(keyOf(e), 40)}-${s.name.slice(-10)}`];
    if (inspecting.has(content)) return;
    upstreamOf(up, e);
    opened.add(`${GATEWAY.certificates}/${certKey(host)}.crt`).add(`${GATEWAY.certificates}/${certKey(host)}.key`);
    joinShared(s, host, e.port, { routes: routesFor(e, up), ...s.own });
    files[sdsFile(`cert-${certKey(host)}`)] = certSecret(host);
    inspecting.set(content, s.name);
  };
  // What the proxy does with an entry's host: an inspected host short of its
  // certificate or credential is refused (never tunnelled past its rules).
  const verdictOf = (e: EgressEntry): string => {
    if (e.mode !== "inspect") return tunnelVerdict(e, chained(e.host));
    inspectedHosts.add(e.host.toLowerCase());
    return ready(e) ? sharing.inspect(e, listenerOf, joinBase) : "pending";
  };

  // The table the Lua reads each request's verdict from.
  const routing: Routing = { base: {}, plans: {} };
  for (const [k, e] of baseEntries) {
    routing.base[k] = verdictOf(e);
    if (routing.base[k] === "pending") shortOf(e, {});
  }
  for (const p of plans) {
    const jobs = (routing.plans[p.product] ??= {});
    // A session's own variant (AFK-3726) is keyed by its session, which no job name can be.
    const job = p.session ? `${SESSION_PLAN}${p.session}` : (p.job ?? "");
    // The first variant for a product and job is the one its requests meet.
    if (jobs[job]) continue;
    const own: Record<string, string> = {};
    for (const [k, e] of p.entries) {
      const v = verdictOf(e);
      // A closed variant writes every verdict of its own, since the base list is never read beneath it.
      if (p.closed || v !== routing.base[k]) own[k] = v;
      if (v === "pending" && (p.closed || routing.base[k] !== "pending")) shortOf(e, { product: p.product, job });
    }
    jobs[job] = { open: p.open, job: !!p.job, ...(p.closed ? { closed: true } : {}), own };
  }
  // Each Bedrock account's own slot (AFK-3059), for a token naming it.
  const accountKeys = new Set<string>();
  for (const c of orders.clients) {
    for (const b of c.bedrock ?? []) {
      if (b.entry.mode !== "inspect" || b.entry.host.includes("*")) continue;
      const k = keyOf(b.entry);
      accountKeys.add(k);
      const v = verdictOf(b.entry);
      ((routing.accounts ??= {})[`${c.id}/${b.account}`] ??= {})[k] = v;
      if (v === "pending") shortOf(b.entry, { client: c.id, account: b.account });
    }
  }
  // Each Kiro account's own slot (AFK-6740), for a token naming it: its two hosts, which no other token meets.
  const kiroKeys = new Set<string>();
  for (const c of orders.clients) {
    for (const a of c.kiro ?? []) {
      for (const e of a.entries) {
        if (e.mode !== "inspect" || e.host.includes("*")) continue;
        const k = keyOf(e);
        accountKeys.add(k);
        kiroKeys.add(k);
        // A sign-in naming a profile of no form Kiro gives is left out of its slot, so its hosts are refused (AFK-8028).
        if (e.kiroSignIn && !KIRO_PROFILE_ARN.test(e.kiroSignIn.profileArn)) continue;
        const v = verdictOf(e);
        ((routing.accounts ??= {})[`${c.id}/${a.account}`] ??= {})[k] = v;
        if (v === "pending") shortOf(e, { client: c.id, account: a.account });
        else staleOf(e, { client: c.id, account: a.account });
      }
    }
  }
  if (kiroKeys.size > 0) routing.kiro = [...kiroKeys].sort();
  if (claudeListeners.size > 0) routing.claude = [...claudeListeners].sort();

  // The explicit proxy's virtual hosts.
  const keys = new Set<string>([...baseEntries.keys(), ...plans.flatMap((p) => [...p.entries.keys()]), ...accountKeys]);
  const vhosts = proxyVhosts([...keys].sort(), outer, chained);
  const dfpFilter = {
    name: "envoy.filters.http.dynamic_forward_proxy",
    typed_config: { "@type": T("envoy.extensions.filters.http.dynamic_forward_proxy.v3.FilterConfig"), dns_cache_config: dfpCache(sizes.maxHosts) },
  };
  // The proxy's routes are a file of their own that Envoy reads by RDS (AFK-8921): a session's own
  // hosts come and go with it, and a new route config drains nothing, where a new listener cuts every tunnel through it.
  const proxy = hcm("proxy", vhosts, [lua(tokenLua(orders, false, hub, routing)), identityState(SNI_KEYS), dfpFilter], "proxy", ["CONNECT"], ID_HEADERS, [
    replyFor("dns_cache_overflow", hostsFullWords(sizes.maxHosts)),
  ]);
  const { route_config: proxyConfig, ...proxyHcm } = proxy.typed_config;
  files[PROXY_ROUTES] = yamlOf({ resources: [{ "@type": T("envoy.config.route.v3.RouteConfiguration"), ...(proxyConfig as Record<string, unknown>) }] });
  listeners.push({
    "@type": T("envoy.config.listener.v3.Listener"),
    name: "proxy",
    address: { socket_address: { address: "0.0.0.0", port_value: GATEWAY.proxyPort } },
    // CONNECT is allowed on the whole listener, since a route is first chosen
    // before the token filter has said whose request it is; the route chosen
    // after it says what becomes of the tunnel.
    filter_chains: [{ filters: [{ ...proxy, typed_config: { ...proxyHcm, rds: { route_config_name: "proxy", config_source: watchedSource(PROXY_ROUTES) } } }] }],
  });
  files[SESSIONS_FILE] = sessionsFile(routing);
  const sni = sniPairs(outer, sizes.maxHosts, sniPortsOf(routing));
  listeners.push(...sni.listeners);
  clusters.push(...sni.clusters);
  clusters.push({
    "@type": T("envoy.config.cluster.v3.Cluster"),
    name: "dfp",
    lb_policy: "CLUSTER_PROVIDED",
    connect_timeout: "10s",
    cluster_type: {
      name: "envoy.clusters.dynamic_forward_proxy",
      typed_config: { "@type": T("envoy.extensions.clusters.dynamic_forward_proxy.v3.ClusterConfig"), dns_cache_config: dfpCache(sizes.maxHosts) },
    },
  });

  // The model listener: an internal listener per slot holds its account's
  // credential. A slot per account a client's sessions run on (AFK-2758),
  // matched on client and the account its token names, and the client's
  // one slot for a token that names none.
  const anthropic: EgressEntry = { host: "api.anthropic.com", mode: "inspect" };
  const modelRoutes: Record<string, unknown>[] = [];
  const slots: string[] = [];
  let modelUpstream = false;
  const client = (id: string) => ({ name: "x-afk-client", string_match: { exact: id } });
  const noAccount = { name: "x-afk-account", present_match: true, invert_match: true };
  const routesOf = (c: GatewayClient): { name: string; route: ModelRoute; headers: Record<string, unknown>[]; account?: string }[] => [
    ...(c.accounts ?? []).map((a) => ({
      name: `model-${slugOf(c.id, 36)}-${slugOf(a.account, 36)}`,
      route: a,
      headers: [client(c.id), { name: "x-afk-account", string_match: { exact: a.account } }],
      account: a.account,
    })),
    ...(c.model ? [{ name: `model-${slugOf(c.id, 36)}`, route: c.model, headers: [client(c.id), noAccount] }] : []),
  ];
  for (const c of orders.clients) for (const { name, route, headers, account } of routesOf(c)) {
    if (!held.has(route.credential)) {
      short.push({ credential: route.credential, client: c.id, account: account ?? null });
      continue;
    }
    if (account) slots.push(`${c.id}/${account}`);
    credentialsUsed.add(route.credential);
    modelUpstream = true;
    listeners.push({
      "@type": T("envoy.config.listener.v3.Listener"),
      name,
      internal_listener: {},
      filter_chains: [
        {
          filters: [
            hcm(
              name,
              [{ name, domains: ["*"], routes: [{ match: { prefix: "/" }, route: { cluster: "up-model-anthropic", timeout: "0s", auto_host_rewrite: true } }], request_headers_to_remove: ID_HEADERS }],
              [injector(route.header, route.credential)],
              "model",
            ),
          ],
        },
      ],
    });
    clusters.push(internalCluster(name, name));
    modelRoutes.push({ match: { prefix: "/", headers }, route: { cluster: name, timeout: "0s" } });
  }
  if (modelUpstream) upstreamOf("up-model-anthropic", anthropic);
  if (outer) clusters.push(outerCluster(outer));
  modelRoutes.push({
    match: { prefix: "/" },
    direct_response: { status: 403, body: { inline_string: '{"type":"error","error":{"type":"permission_error","message":"afk: this client has no Claude account through the gateway"}}' } },
  });
  listeners.push({
    "@type": T("envoy.config.listener.v3.Listener"),
    name: "model",
    address: { socket_address: { address: "0.0.0.0", port_value: GATEWAY.modelPort } },
    filter_chains: [{ filters: [hcm("model-in", [{ name: "model", domains: ["*"], routes: modelRoutes }], [lua(tokenLua(orders, true, [], undefined, slots)), identityState(), lua(meterLua(true))], "model-in")] }],
  });

  // The Kiro telemetry listener (AFK-7065): an internal listener per Kiro
  // account holds its key, as the model listener's slots do, and only its
  // engine's two OTLP requests reach it, matched on client, account, method
  // and path; it sends them to the one collector its orders name.
  const telemetryRoutes: Record<string, unknown>[] = [];
  const telemetrySlots: string[] = [];
  const collectors = new Set<string>();
  for (const c of orders.clients) for (const a of c.kiro ?? []) {
    const t = a.telemetry;
    if (!t) continue;
    if (!held.has(t.credential)) {
      short.push({ credential: t.credential, client: c.id, account: a.account });
      continue;
    }
    const host = t.host.toLowerCase();
    const up = `up-kiro-telemetry-${slugOf(host, 40)}`;
    if (!collectors.has(host)) {
      collectors.add(host);
      upstreamOf(up, { host, mode: "inspect" });
    }
    const name = `kiro-telemetry-${slugOf(c.id, 36)}-${slugOf(a.account, 36)}`;
    telemetrySlots.push(`${c.id}/${a.account}`);
    credentialsUsed.add(t.credential);
    listeners.push({
      "@type": T("envoy.config.listener.v3.Listener"),
      name,
      internal_listener: {},
      filter_chains: [
        {
          filters: [
            hcm(
              name,
              [
                {
                  name,
                  domains: ["*"],
                  routes: [{ match: { prefix: "/" }, route: { cluster: up, timeout: "30s", auto_host_rewrite: true } }],
                  // As the engine marks its own requests to Kiro's collector with an API key; a sign-in's with no mark (AFK-8028).
                  ...(t.signIn
                    ? { request_headers_to_remove: [...ID_HEADERS, "x-kiro-token-type"] }
                    : {
                        request_headers_to_remove: ID_HEADERS,
                        request_headers_to_add: [{ header: { key: "x-kiro-token-type", value: "API_KEY" }, append_action: "OVERWRITE_IF_EXISTS_OR_ADD" }],
                      }),
                },
              ],
              [injector("authorization", t.credential)],
              "telemetry",
            ),
          ],
        },
      ],
    });
    clusters.push(internalCluster(name, name));
    const headers = [client(c.id), { name: "x-afk-account", string_match: { exact: a.account } }, { name: ":method", string_match: { exact: "POST" } }];
    for (const path of KIRO_TELEMETRY_PATHS) telemetryRoutes.push({ match: { path, headers }, route: { cluster: name, timeout: "30s" } });
  }
  telemetryRoutes.push({ match: { prefix: "/" }, ...deny("only a Kiro engine's POST /v1/metrics and /v1/traces, on its own account, go to Kiro's collector") });
  listeners.push({
    "@type": T("envoy.config.listener.v3.Listener"),
    name: "telemetry",
    address: { socket_address: { address: "0.0.0.0", port_value: GATEWAY.telemetryPort } },
    filter_chains: [
      {
        filters: [hcm("telemetry-in", [{ name: "telemetry", domains: ["*"], routes: telemetryRoutes }], [lua(tokenLua(orders, "telemetry", [], undefined, telemetrySlots)), identityState()], "telemetry-in")],
      },
    ],
  });

  for (const key of credentialsUsed) {
    opened.add(`${GATEWAY.credentials}/${key}`);
    files[sdsFile(`cred-${key}`)] = yamlOf({
      resources: [
        { "@type": T("envoy.extensions.transport_sockets.tls.v3.Secret"), name: `cred-${key}`, generic_secret: { secret: { filename: `${GATEWAY.credentials}/${key}` } } },
      ],
    });
  }
  for (const key of tradedUsed) {
    opened.add(`${GATEWAY.sessions}/${key}`);
    files[sdsFile(`traded-${key}`)] = yamlOf({
      resources: [
        { "@type": T("envoy.extensions.transport_sockets.tls.v3.Secret"), name: `traded-${key}`, generic_secret: { secret: { filename: `${GATEWAY.sessions}/${key}` } } },
      ],
    });
  }
  Object.assign(files, ANSWERS);
  files["lds.yaml"] = yamlOf({ resources: listeners });
  clusters.push(adminCluster());
  files["cds.yaml"] = yamlOf({ resources: clusters });
  files["envoy.yaml"] = yamlOf(bootstrap(memoryBytes));
  // Each credential the config uses whose orders carry a version (AFK-11195): the file beside it must hold that version.
  const versions = new Map(orders.credentials.flatMap((c) => (c.version ? [[c.key, c.version] as const] : [])));
  const checks: [string, string][] = [...credentialsUsed].sort().flatMap((k) => (versions.has(k) ? [[`${GATEWAY.credentials}/${k}${VERSION_SUFFIX}`, versions.get(k)!] as [string, string]] : []));
  const generation = configHash(checks.length > 0 ? { ...files, versions: JSON.stringify(checks) } : files);
  files["lds.yaml"] = yamlOf({ resources: [...listeners, generationListener(generation, [...opened].sort(), checks)] });
  return { files, revoked: revokedFile(orders.revoked).text, inspectedHosts: [...inspectedHosts].sort(), routing, generation, short, cut };
}

/** A config's hash: sha256 of its files, in name order. */
export function configHash(files: Record<string, string>): string {
  const h = createHash("sha256");
  for (const k of Object.keys(files).sort()) h.update(`${k}\0${files[k]}\0`);
  return h.digest("hex");
}

/** The port the agent asks each replica which config it serves (AFK-2972): the agent's pod alone reaches it. */
export const GENERATION_PORT = 9903;

/** Envoy's admin, which listens on the pod's loopback alone. */
export const ADMIN_PORT = 9901;

/**
 * The one admin read the generation listener makes (AFK-10349): each dynamic
 * listener's name and, where Envoy rejected its last update, Envoy's reason.
 * The mask leaves out the listener's config, which a rejection would
 * otherwise carry whole.
 */
export const REJECTED_READ = "/config_dump?resource=dynamic_listeners&mask=name,error_state.details";

/** The cluster the generation listener's Lua reaches the admin through: loopback, in cds.yaml, so a running replica has it without a restart. */
function adminCluster(): Record<string, unknown> {
  return {
    "@type": T("envoy.config.cluster.v3.Cluster"),
    name: "admin",
    connect_timeout: "2s",
    load_assignment: { cluster_name: "admin", endpoints: [{ lb_endpoints: [{ endpoint: { address: { socket_address: { address: "127.0.0.1", port_value: ADMIN_PORT } } } }] }] },
  };
}

/**
 * What a replica answers on `/generation`: the hash of the config it has
 * loaded, which only a loaded lds.yaml carries, and how many of the files that
 * config names in its secrets it can't open, since kubelet syncs each volume
 * apart. Its Lua opens only those paths. A credential whose orders carry a
 * version (AFK-11195) counts as missing too while the `.version` file beside
 * it holds another, so a replica still holding a token replaced in place
 * reads as serving the orders before. No access log: the agent asks at
 * every poll, and none of it is a session's request.
 *
 * And on `/rejected` (AFK-10349), the listeners Envoy rejected: a file-based
 * LDS update applies every listener but a bad one, the generation listener
 * included, so its hash alone reads a replica as current. The Lua asks the
 * admin itself, `GET` {@link REJECTED_READ} and nothing else, so no part of
 * the caller's request reaches the admin; a request with a query, or any
 * method but `GET`, is a 404.
 */
function generationListener(generation: string, opens: string[], versions: [string, string][] = []): Record<string, unknown> {
  const code = `
local GENERATION = ${luaString(generation)}
local OPENS = {${opens.map(luaString).join(",")}}
local VERSIONS = {${versions.map(([p, v]) => `{${luaString(p)},${luaString(v)}}`).join(",")}}
function envoy_on_request(h)
  local path = h:headers():get(":path")
  if h:headers():get(":method") == "GET" and path == "/rejected" then
    local got, body = h:httpCall("admin", {[":method"] = "GET", [":path"] = ${luaString(REJECTED_READ)}, [":authority"] = "admin"}, "", 2000)
    h:respond({[":status"] = (got and got[":status"]) or "502", ["content-type"] = "application/json", ["cache-control"] = "no-store"}, body or "")
    return
  end
  if path ~= "/generation" then
    h:respond({[":status"] = "404"}, "")
    return
  end
  local missing = 0
  for _, p in ipairs(OPENS) do
    local f = io.open(p, "r")
    if f then f:close() else missing = missing + 1 end
  end
  for _, pv in ipairs(VERSIONS) do
    local f = io.open(pv[1], "r")
    local got = nil
    if f then got = f:read("*a") f:close() end
    if got ~= pv[2] then missing = missing + 1 end
  end
  h:respond({[":status"] = "200", ["content-type"] = "application/json", ["cache-control"] = "no-store"}, '{"generation":"' .. GENERATION .. '","missing":' .. missing .. '}')
end
`;
  return {
    "@type": T("envoy.config.listener.v3.Listener"),
    name: "generation",
    address: { socket_address: { address: "0.0.0.0", port_value: GENERATION_PORT } },
    filter_chains: [
      {
        filters: [
          {
            name: "envoy.filters.network.http_connection_manager",
            typed_config: {
              "@type": T("envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager"),
              stat_prefix: "generation",
              route_config: { name: "generation", virtual_hosts: [{ name: "generation", domains: ["*"], routes: [{ match: { prefix: "/" }, direct_response: { status: 404 } }] }] },
              http_filters: [lua(code), ROUTER],
            },
          },
        ],
      },
    ],
  };
}

/** A replica's answer on `/generation`, as the agent reads it; null where it isn't one. */
export function readGeneration(body: string): { generation: string; missing: number } | null {
  try {
    const v = JSON.parse(body) as { generation?: unknown; missing?: unknown };
    if (typeof v.generation !== "string" || !/^[0-9a-f]{64}$/.test(v.generation)) return null;
    const missing = Number(v.missing);
    return Number.isInteger(missing) && missing >= 0 ? { generation: v.generation, missing } : null;
  } catch {
    return null;
  }
}

/** A listener Envoy rejected (AFK-10349): its name, and Envoy's reason, whole. */
export interface RejectedListener {
  listener: string;
  reason: string;
}

/**
 * A replica's answer on `/rejected`, as the agent reads it: each listener
 * whose last update Envoy rejected, by name, once each. Null where it isn't
 * one, as from a replica whose config is older than the route, so nothing
 * is read from it.
 */
export function readRejected(body: string): RejectedListener[] | null {
  try {
    const v = JSON.parse(body) as { configs?: unknown };
    if (!v || typeof v !== "object") return null;
    // Envoy lists nothing where it holds no dynamic listener.
    if (v.configs === undefined) return [];
    if (!Array.isArray(v.configs)) return null;
    const out = new Map<string, string>();
    for (const c of v.configs as { name?: unknown; error_state?: { details?: unknown } }[]) {
      const details = c?.error_state?.details;
      // Envoy lists a rejection twice, once without the listener's name.
      if (typeof c?.name !== "string" || !c.name || typeof details !== "string") continue;
      out.set(c.name, details);
    }
    return [...out].map(([listener, reason]) => ({ listener, reason }));
  } catch {
    return null;
  }
}

/** How long a rejection's reason the hub is told: the whole one is in the agent's log. */
export const REJECTED_REASON_MAX = 200;

/**
 * Envoy's reason as the hub is told it (AFK-10349), where every person on
 * Settings › Cells reads it: a regex Envoy quotes can hold a client's own
 * names (AFK-10348's held a client's owners and repos), so a quoted regex
 * goes, and so does any other quoted string past a few words, and what is
 * left is cut to {@link REJECTED_REASON_MAX}.
 */
export function rejectedReason(reason: string): string {
  const cut = reason
    .replace(/regex '[\s\S]*'(?= RE2 )/g, "a regex's")
    .replace(/regex '[\s\S]*?'(?=[:,. ]|$)/g, "a regex")
    .replace(/'[^']{40,}'/g, "'…'")
    .replace(/\s+/g, " ")
    .trim();
  return cut.length > REJECTED_REASON_MAX ? `${cut.slice(0, REJECTED_REASON_MAX - 1)}…` : cut;
}

/** The port the pod's probes reach: 200 while it takes connections, 503 once told to drain. */
export const HEALTH_PORT = 9902;

/**
 * Envoy's bootstrap: listeners and clusters from the watched files, a health
 * listener for the pod's probes, and a cap on connections (Envoy warns that
 * none is set by default).
 */
/** A file of the config Envoy reads, again whenever kubelet swaps the ConfigMap's files. */
const watchedSource = (file: string) => ({ path_config_source: { path: `${GATEWAY.config}/${file}`, watched_directory: { path: GATEWAY.config } }, resource_api_version: "V3" });

const MEMORY_MONITOR = "envoy.resource_monitors.cgroup_memory";

/**
 * The largest RE2 program the gateway's Envoy loads (AFK-10348). Its default
 * of 100 rejects any listener carrying a longer regex, and every host that
 * listener serves with it: a GitHub read use's rules name its owner and
 * repos, and a 12-character owner's search rule measured 106. A read use's
 * regexes are held to `READ_REGEX_LIMIT` (`read-entries.ts`), well inside it:
 * with this limit at 8,000, Envoy 1.39.4 loaded a use whose regexes stood at
 * that 8,000-character cap, every name of k's (AFK-10348). Since each letter
 * of a name is an ASCII class (`[kK]`), never a fold to the Kelvin sign, an
 * RE2 program is no larger than the regex it comes from, counted in characters.
 */
export const RE2_PROGRAM_LIMIT = 20_000;

/** The gateway pod template's annotation holding its bootstrap's hash: a new bootstrap rolls the replicas, since Envoy reads it only at start (AFK-10348). */
export const BOOTSTRAP_ANNOTATION = "afk.dev-squad.com/bootstrap";

/**
 * Each gateway pod's annotation holding the hash of the files last written
 * to its two ConfigMaps (AFK-11175). A pod's update has its kubelet sync it at
 * once, remounting its ConfigMap volumes, where otherwise it waits for its
 * next sync, up to about a minute: so a stop reaches every replica in a
 * second or two rather than in AFK-1857's 38.8 s and 66.6 s. On the pods,
 * never the template, so nothing rolls.
 */
export const CONFIG_ANNOTATION = "afk.dev-squad.com/config";

/** The hash a bootstrap is stamped with on the gateway's pod template. */
export const bootstrapHash = (envoyYaml: string): string => createHash("sha256").update(envoyYaml).digest("hex").slice(0, 16);

/** The proxy's route config, which its listener reads by RDS (AFK-8921). */
export const PROXY_ROUTES = "rds-proxy.yaml";

/**
 * Envoy's bootstrap. Its overload manager (AFK-8988) reads the pod's own memory off its cgroup, against the
 * lower of the cgroup's limit and `memoryBytes`, the chart's `gateway.memoryLimit` as the agent is handed it,
 * and acts only as the pod nears its limit, where the kernel would otherwise kill it and every tunnel with it:
 * from 85% to 95% it resets the streams holding the most buffered bytes, of those holding at least 1 MiB, more
 * of them the nearer it is, and at 95% it stops taking connections, which wait in the listener's backlog until
 * it is under again. The thresholds are Envoy's own example for resetting streams (the overload manager's
 * documentation, *Reset Streams*). No count of connections stands beside it: a bare connection held about
 * 16 KiB on Envoy 1.39.4 (6,000 more took `server.memory_allocated` up 93 MB, AFK-8988, 22 Nov 2026), and a
 * tunnelled one more, so the 20,000 once set here would have taken a 512 MiB pod past its limit first. Envoy
 * logs at its start that no such count is set.
 *
 * Its runtime raises the largest RE2 program Envoy loads to {@link RE2_PROGRAM_LIMIT} (AFK-10348). Envoy reads
 * the bootstrap only at its start, so the agent rolls the replicas when it changes (`BOOTSTRAP_ANNOTATION`).
 */
export function bootstrap(memoryBytes: number = GATEWAY_MEMORY_DEFAULT): Record<string, unknown> {
  return {
    node: { id: "afk-gateway", cluster: "afk-gateway" },
    admin: { address: { socket_address: { address: "127.0.0.1", port_value: ADMIN_PORT } } },
    bootstrap_extensions: [{ name: "envoy.bootstrap.internal_listener", typed_config: { "@type": T("envoy.extensions.bootstrap.internal_listener.v3.InternalListener") } }],
    dynamic_resources: { lds_config: watchedSource("lds.yaml"), cds_config: watchedSource("cds.yaml") },
    layered_runtime: {
      layers: [
        { name: "static", static_layer: { "re2.max_program_size.error_level": RE2_PROGRAM_LIMIT } },
        { name: "admin", admin_layer: {} },
      ],
    },
    static_resources: {
      listeners: [
        {
          name: "health",
          address: { socket_address: { address: "0.0.0.0", port_value: HEALTH_PORT } },
          filter_chains: [
            {
              filters: [
                {
                  name: "envoy.filters.network.http_connection_manager",
                  typed_config: {
                    "@type": T("envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager"),
                    stat_prefix: "health",
                    route_config: { name: "health", virtual_hosts: [{ name: "health", domains: ["*"], routes: [{ match: { prefix: "/" }, direct_response: { status: 404 } }] }] },
                    http_filters: [
                      {
                        name: "envoy.filters.http.health_check",
                        typed_config: {
                          "@type": T("envoy.extensions.filters.http.health_check.v3.HealthCheck"),
                          pass_through_mode: false,
                          headers: [{ name: ":path", string_match: { exact: "/ready" } }],
                        },
                      },
                      ROUTER,
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    },
    overload_manager: {
      refresh_interval: "0.25s",
      buffer_factory_config: { minimum_account_to_track_power_of_two: 20 },
      resource_monitors: [
        {
          name: MEMORY_MONITOR,
          typed_config: { "@type": T("envoy.extensions.resource_monitors.cgroup_memory.v3.CgroupMemoryConfig"), max_memory_bytes: String(memoryBytes) },
        },
      ],
      actions: [
        { name: "envoy.overload_actions.reset_high_memory_stream", triggers: [{ name: MEMORY_MONITOR, scaled: { scaling_threshold: 0.85, saturation_threshold: 0.95 } }] },
        { name: "envoy.overload_actions.stop_accepting_connections", triggers: [{ name: MEMORY_MONITOR, threshold: { value: 0.95 } }] },
      ],
    },
  };
}

/**
 * JSON is YAML: Envoy reads `.yaml` files, and this keeps the agent free of a
 * YAML writer. Compact, since every file shares one ConfigMap and its 1 MiB:
 * indented, Dev Squad's listener alone outgrew it (AFK-1707).
 */
function yamlOf(v: unknown): string {
  return `${JSON.stringify(v)}\n`;
}

/** What Kubernetes takes in one object: a ConfigMap over it is refused 422 "Too long". */
export const CONFIGMAP_LIMIT = 1024 * 1024;
/** Where the agent starts warning, so the next growth is seen before it bites (AFK-1707). */
export const CONFIGMAP_WARN = 768 * 1024;

/**
 * How big the gateway's ConfigMap would be: its files' keys and values in
 * bytes, which is what the API server counts against the limit, and the
 * largest file, which is what to cut. A line to log, from `warn` up.
 */
export function configSize(files: Record<string, string>): { bytes: number; largest: string; largestBytes: number; line: string | null } {
  let bytes = 0;
  let largest = "";
  let most = -1;
  for (const [k, v] of Object.entries(files)) {
    const n = Buffer.byteLength(k) + Buffer.byteLength(v);
    bytes += n;
    if (n > most) [largest, most] = [k, n];
  }
  const size = `${Math.round(bytes / 1024)} KB of ${CONFIGMAP_LIMIT / 1024} KB, ${largest} ${Math.round(most / 1024)} KB`;
  const line =
    bytes > CONFIGMAP_LIMIT
      ? `config too large to apply (${size}): the gateway keeps its last config until it shrinks`
      : bytes >= CONFIGMAP_WARN
        ? `config near its ConfigMap's limit (${size})`
        : null;
  return { bytes, largest, largestBytes: Math.max(0, most), line };
}

// ---------------------------------------------------------------------------
// The request log, as the agent ships it to the hub.

// Its shape is the hub's (AFK-2014), which reads each key it declares.
export type { GatewayRequest };

/** The meter's counts on a log line (AFK-5730), or nothing where the meter didn't count the request. */
function meterOf(j: Record<string, unknown>): GatewayRequest["meter"] {
  const m = j.meter;
  if (!m || typeof m !== "object" || Array.isArray(m)) return undefined;
  const r = m as Record<string, unknown>;
  if (!r.spend) return undefined;
  const n = (v: unknown) => Math.max(0, Math.floor(num(v)));
  return {
    account: dash(j.account),
    model: typeof r.model === "string" && r.model ? r.model.slice(0, 200) : null,
    askedModels: typeof r.asked === "string" && r.asked ? r.asked.split(",").filter(Boolean).slice(0, 8).map((s) => s.slice(0, 200)) : [],
    status: n(r.status),
    inputTokens: n(r.input),
    outputTokens: n(r.output),
    cacheReadTokens: n(r.read),
    cacheWriteTokens: n(r.write),
    cacheWrite5mTokens: n(r.w5m),
    cacheWrite1hTokens: n(r.w1h),
    webSearches: n(r.searches),
    maxTokens: r.max === undefined ? null : n(r.max),
    fast: r.fast === undefined ? null : num(r.fast) !== 0,
    complete: !!r.complete,
    limits: ([["5h", "five_hour"], ["7d", "seven_day"]] as const).flatMap(([w, window]) => {
      const u = r[`u${w}`];
      const resetsAt = Number(r[`r${w}`]);
      return u !== undefined && Number.isFinite(Number(u)) && resetsAt > 0 ? [{ window, utilization: Number(u), resetsAt: Math.floor(resetsAt) }] : [];
    }),
  };
}

const dash = (v: unknown): string | null => (typeof v === "string" && v !== "-" && v !== "" ? v : null);
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** A log line's verdict, read from its status, details and flags. */
function logVerdict(j: Record<string, unknown>, status: number, details: string | null): GatewayRequest["verdict"] {
  if (status === 407 || status === 401) return "no-token";
  if (refusedLine(j, status, details)) return "refused";
  return failedLine(j, status) ? "failed" : "allowed";
}

/** The details of the gateway's own 403s: a route's, the Lua's, and a shared listener's RBAC refusing a Host (AFK-13909). */
const REFUSALS = new Set(["direct_response", "lua_response", RBAC_REFUSED]);

/**
 * Whether a line is the gateway's refusal: its own 403, a shared listener's refusal of a Host naming another of its
 * hosts among them (AFK-13909), or the SNI listener's line, which it logs only for a connection it refused (AFK-13667).
 */
function refusedLine(j: Record<string, unknown>, status: number, details: string | null): boolean {
  if (j.layer === "sni") return true;
  return status === 403 && REFUSALS.has(details ?? "");
}

function failedLine(j: Record<string, unknown>, status: number): boolean {
  if (status === 0 || status >= 500) return true;
  const flags = dash(j.flags) ?? "";
  // A tunnel the gateway answered 200 always ends with the client hanging
  // up (DC, downstream_remote_disconnect): that is how a CONNECT closes, not
  // a failure, so only a request cut off mid-answer reads DC as failed (AFK-1356).
  if (`${j.method} ${status} ${flags}` === "CONNECT 200 DC") return false;
  return /U[FHO]|NR|DC|UT/.test(flags);
}

/**
 * One of Envoy's log lines, as the hub keeps it: the verdict read from its
 * status and details, a tunnel's host from its SNI where the authority is
 * absent. Null for anything that isn't the gateway's access log.
 */
export function parseLogLine(line: string): GatewayRequest | null {
  const at = line.indexOf("{");
  if (at < 0) return null;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(line.slice(at)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (j.afk !== "gateway") return null;
  const status = num(j.status);
  const details = dash(j.details);
  const meter = meterOf(j);
  const verdict = logVerdict(j, status, details);
  return {
    at: dash(j.t) ?? new Date().toISOString(),
    layer: String(j.layer ?? ""),
    session: dash(j.session),
    client: dash(j.client),
    product: dash(j.product),
    job: dash(j.job),
    host: (dash(j.host) ?? dash(j.sni) ?? "").slice(0, 300),
    method: dash(j.method),
    path: dash(j.path)?.slice(0, 1000) ?? null,
    status,
    verdict,
    details: details?.slice(0, 200) ?? null,
    bytesIn: num(j.rx),
    bytesOut: num(j.tx),
    ms: j.ms === undefined || j.ms === "-" ? null : num(j.ms),
    ...(meter ? { meter } : {}),
  };
}

// ---------------------------------------------------------------------------
// The Roles Anywhere trade (AFK-3892). The agent, not Envoy, trades each
// certificate with IAM Roles Anywhere's CreateSession: Envoy's own provider
// sends no SNI and checks nothing of the server's certificate, and dials
// straight out past any proxy. The agent sends SNI, checks the server's name
// and certificate (against the system's roots, and the installation's
// proxy's CA through that proxy alone), goes through the proxy or the outer gateway where the
// cell names one, and writes the hour's credentials for Envoy's file
// provider (`sigv4`) to Secret `afk-gateway-sessions`, which only the
// gateway's pod mounts.

/** One certificate to trade, and the trust it trades under. */
export interface RolesAnywhereTrade {
  certificate: string;
  privateKey: string;
  trustAnchorArn: string;
  profileArn: string;
  roleArn: string;
}

/** Every Roles Anywhere certificate the orders sign with, once each. */
export function rolesAnywhereTrades(orders: GatewayOrders): RolesAnywhereTrade[] {
  const entries = [
    ...orders.base,
    ...orders.clients.flatMap((c) => [...c.products.flatMap((p) => p.entries), ...(c.bedrock ?? []).map((b) => b.entry)]),
  ];
  const out = new Map<string, RolesAnywhereTrade>();
  for (const e of entries) {
    const ra = e.sigv4?.rolesAnywhere;
    if (!ra || out.has(e.sigv4!.credential)) continue;
    out.set(e.sigv4!.credential, { certificate: e.sigv4!.credential, privateKey: ra.privateKey, trustAnchorArn: ra.trustAnchorArn, profileArn: ra.profileArn, roleArn: ra.roleArn });
  }
  return [...out.values()];
}

/** Roles Anywhere's host for a trust anchor: in the anchor's own region, as Envoy's provider reads it. */
export function rolesAnywhereHost(trustAnchorArn: string): { host: string; region: string } {
  const m = /^arn:(aws[a-z-]*):rolesanywhere:([a-z0-9-]+):/.exec(trustAnchorArn);
  if (!m) throw new Error(`not a trust anchor's ARN: ${trustAnchorArn}`);
  return { host: `rolesanywhere.${m[2]}.amazonaws.com${m[1] === "aws-cn" ? ".cn" : ""}`, region: m[2] };
}

/**
 * CreateSession's signed headers, as Roles Anywhere's guide has it: SigV4 with
 * the certificate's key in place of an access key, its decimal serial in place
 * of the key's ID, and the certificate itself in `X-Amz-X509`. The same
 * signature as `signCreateSession` in `src/lib/roles-anywhere.ts`, which
 * Check's calls make on the hub; this file runs alone, so it carries its own.
 */
export function signRolesAnywhere(certificatePem: string, privateKeyPem: string, host: string, region: string, body: string, now = new Date()): Record<string, string> {
  const cert = new X509Certificate(certificatePem);
  const key = createPrivateKey(privateKeyPem);
  const algorithm = key.asymmetricKeyType === "ec" ? "AWS4-X509-ECDSA-SHA256" : "AWS4-X509-RSA-SHA256";
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const signed: Record<string, string> = { "content-type": "application/json", host, "x-amz-date": amzDate, "x-amz-x509": cert.raw.toString("base64") };
  const names = Object.keys(signed).sort();
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const canonical = ["POST", "/sessions", "", names.map((n) => `${n}:${signed[n]}\n`).join(""), names.join(";"), sha(body)].join("\n");
  const scope = `${amzDate.slice(0, 8)}/${region}/rolesanywhere/aws4_request`;
  const signature = sign("sha256", Buffer.from([algorithm, amzDate, scope, sha(canonical)].join("\n")), key).toString("hex");
  const serial = BigInt(`0x${cert.serialNumber}`).toString(10);
  return { ...signed, authorization: `${algorithm} Credential=${serial}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

/** An hour's credentials, as Roles Anywhere answers them. */
export interface RolesAnywhereSession {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** Epoch milliseconds. */
  expires: number;
}

/** The credentials file Envoy's provider reads for one certificate. */
export function sessionFile(s: RolesAnywhereSession): string {
  return `[default]\naws_access_key_id = ${s.accessKeyId}\naws_secret_access_key = ${s.secretAccessKey}\naws_session_token = ${s.sessionToken}\n`;
}

/** Whether a session is due its next trade: with a third of its hour or less left. */
export const sessionDue = (s: RolesAnywhereSession | undefined, now: number) => !s || s.expires - now <= (ROLES_ANYWHERE_SESSION_S * 1000) / 3;

/** How the trade leaves the cell. */
export interface TradeWay {
  /** The outer gateway or the installation's proxy, where the cell names one. */
  outer: Outer | null;
  /**
   * The installation's proxy's CA, trusted beside the system's roots only on a trade through that proxy: the
   * Security standard's rule (*Who is let in*), so a host it sends direct meets the system's roots alone.
   */
  ca: string | null;
  /** A chained gateway's token for the outer one (`AFK_EGRESS_AUTH`, `id:token` in base64), where it takes one. */
  auth: string | null;
}

/** For its test: what to trust and where to dial in place of the system's roots, the host's own address and port 443. */
export interface TradeDial {
  ca?: string[];
  lookup?: LookupFunction;
  port?: number;
}

/**
 * Trade one certificate for an hour's credentials. TLS sends the host as SNI
 * and checks the server's certificate and name: against the system's roots,
 * and through the installation's proxy its CA too, since a proxy that
 * inspects TLS presents certificates of its own.
 */
export async function tradeRolesAnywhere(t: RolesAnywhereTrade, certificatePem: string, privateKeyPem: string, way: TradeWay, dial: TradeDial = {}, now = new Date()): Promise<RolesAnywhereSession> {
  const { host, region } = rolesAnywhereHost(t.trustAnchorArn);
  const body = JSON.stringify({ durationSeconds: ROLES_ANYWHERE_SESSION_S, profileArn: t.profileArn, roleArn: t.roleArn, trustAnchorArn: t.trustAnchorArn });
  const headers = signRolesAnywhere(certificatePem, privateKeyPem, host, region, body, now);
  const { status, text } = await postThroughWay(host, "/sessions", headers, body, way, dial, "Roles Anywhere");
  let parsed: { message?: unknown; credentialSet?: { credentials?: Record<string, string> }[] } = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { message: text.slice(0, 200) };
  }
  if (status < 200 || status >= 300) throw new Error(`Roles Anywhere refused (${status}): ${typeof parsed.message === "string" ? parsed.message : "no message"}`);
  const c = parsed.credentialSet?.[0]?.credentials;
  const expires = Date.parse(c?.expiration ?? "");
  if (!c?.accessKeyId || !c.secretAccessKey || !c.sessionToken || !Number.isFinite(expires)) throw new Error("Roles Anywhere answered with no credentials");
  // Each value is one line of the credentials file.
  if (![c.accessKeyId, c.secretAccessKey, c.sessionToken].every((v) => /^[A-Za-z0-9+/=_-]+$/.test(v))) throw new Error("Roles Anywhere's credentials aren't as AWS writes them");
  return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, sessionToken: c.sessionToken, expires };
}


/**
 * POST to an AWS host as a trade does: TLS sends the host as SNI and checks
 * the server's certificate and name, against the system's roots, and through
 * the installation's proxy its CA too. Bounded, as it runs inside the
 * gateway's apply: a call that hangs fails in 15 s.
 */
async function postThroughWay(host: string, path: string, headers: Record<string, string>, body: string, way: TradeWay, dial: TradeDial, what: string): Promise<{ status: number; text: string }> {
  const outer = way.outer && !bypasses(way.outer.noProxy, host) ? way.outer : null;
  const proxyCa = outer ? way.ca : null;
  const roots = dial.ca ?? (proxyCa ? [...rootCertificates] : undefined);
  const ca = roots && proxyCa ? [...roots, proxyCa] : roots;
  const port = dial.port ?? 443;
  const socket = outer ? await tunnel(outer, `${host}:${port}`, outer.token ? way.auth : null) : undefined;
  // Bounded, as it runs inside the gateway's apply: a trade that hangs fails in 15 s.
  return await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = httpsRequest(
      {
        host,
        port,
        servername: host,
        path,
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
        // Its own agent, so nothing pools: through a tunnel, that agent's one connection is TLS over the tunnel's socket.
        agent: socket ? Object.assign(new HttpsAgent(), { createConnection: () => tlsConnect({ socket, servername: host, ...(ca ? { ca } : {}) }) }) : false,
        timeout: 15_000,
        ...(ca ? { ca } : {}),
        ...(!socket && dial.lookup ? { lookup: dial.lookup } : {}),
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${what} didn't answer in 15 s`)));
    req.on("error", reject);
    req.end(body);
  });
}

// ---------------------------------------------------------------------------
// CodeArtifact's tokens (AFK-2149). A cell that reads packages from its
// installation's own CodeArtifact domain names it in its values; the hub then
// sends a base entry for the domain's host carrying `codeartifact`. The agent
// trades a token for each such domain by its own role (EKS Pod Identity, the
// one place its credentials come from), through the cell's way out like a
// Roles Anywhere trade, and writes `Bearer <token>` to `afk-gateway-sessions`,
// which only the gateway's pod mounts: the gateway puts it in on the domain's
// host, read-only, and no session, check or build ever holds it.

/** The hour the agent asks CodeArtifact's token for, at most: it trades again with a third of it left. */
export const CODEARTIFACT_TOKEN_S = 3600;

/** Where a domain's token sits in `afk-gateway-sessions`. */
export const codeartifactKey = (d: { domain: string; owner: string }) => `codeartifact-${d.domain}-${d.owner}`;

/** One domain to trade a token for. */
export interface CodeArtifactTrade {
  domain: string;
  owner: string;
  region: string;
}

/** Every CodeArtifact domain the orders' base list names, once each. */
export function codeartifactTrades(orders: GatewayOrders): CodeArtifactTrade[] {
  const out = new Map<string, CodeArtifactTrade>();
  for (const e of orders.base) {
    const d = e.codeartifact;
    if (d && !out.has(codeartifactKey(d))) out.set(codeartifactKey(d), { domain: d.domain, owner: d.owner, region: d.region });
  }
  return [...out.values()];
}

/** AWS credentials, as a pod's identity serves them. */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** Epoch milliseconds. */
  expires: number;
}

/**
 * The agent's own role's credentials, from EKS Pod Identity's agent on the
 * node, at the address and with the token EKS puts in the pod's environment.
 * Never the instance's metadata, which the cell's policy denies anyway.
 */
export async function podIdentityCredentials(env: Record<string, string | undefined> = process.env, readToken = (f: string) => readFile(f, "utf8"), get: typeof fetch = fetch): Promise<AwsCredentials> {
  const uri = env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  const file = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE;
  if (!uri || !file) throw new Error("the agent has no Pod Identity: no role is associated with its service account");
  const res = await get(uri, { headers: { authorization: (await readToken(file)).trim() }, signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`Pod Identity refused (${res.status})`);
  const c = (await res.json()) as Record<string, string>;
  const expires = Date.parse(c.Expiration ?? "");
  if (!c.AccessKeyId || !c.SecretAccessKey || !c.Token || !Number.isFinite(expires)) throw new Error("Pod Identity answered with no credentials");
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.Token, expires };
}

/** A request's SigV4 headers, signed with a role's credentials (AWS's own scheme, header-signed). */
export function signAws(c: AwsCredentials, method: string, host: string, path: string, query: string, service: string, region: string, body: string, now = new Date()): Record<string, string> {
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const sha = (v: string) => createHash("sha256").update(v).digest("hex");
  const hmac = (k: Buffer | string, v: string) => createHmac("sha256", k).update(v).digest();
  const signed: Record<string, string> = { host, "x-amz-content-sha256": sha(body), "x-amz-date": amzDate, "x-amz-security-token": c.sessionToken };
  const names = Object.keys(signed).sort();
  const canonical = [method, path, query, names.map((n) => `${n}:${signed[n]}\n`).join(""), names.join(";"), sha(body)].join("\n");
  const scope = `${amzDate.slice(0, 8)}/${region}/${service}/aws4_request`;
  const key = hmac(hmac(hmac(hmac(`AWS4${c.secretAccessKey}`, amzDate.slice(0, 8)), region), service), "aws4_request");
  const signature = createHmac("sha256", key).update(["AWS4-HMAC-SHA256", amzDate, scope, sha(canonical)].join("\n")).digest("hex");
  return { ...signed, authorization: `AWS4-HMAC-SHA256 Credential=${c.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

/** A CodeArtifact token, as the agent holds it. */
export interface CodeArtifactToken {
  token: string;
  /** Epoch milliseconds. */
  expires: number;
}

/** The file the gateway puts in as the whole Authorization header. */
export const codeartifactFile = (t: CodeArtifactToken) => `Bearer ${t.token}`;

/** Whether a token is due its next trade: with a third of its hour or less left. */
export const tokenDue = (t: CodeArtifactToken | undefined, now: number) => !t || t.expires - now <= (CODEARTIFACT_TOKEN_S * 1000) / 3;

/**
 * Trade the agent's role's credentials for a token for one domain: an hour,
 * or what the role's credentials have left where that is less, since
 * CodeArtifact gives no token past them.
 */
export async function tradeCodeArtifact(t: CodeArtifactTrade, creds: AwsCredentials, way: TradeWay, dial: TradeDial = {}, now = new Date()): Promise<CodeArtifactToken> {
  const host = `codeartifact.${t.region}.amazonaws.com`;
  const seconds = Math.min(CODEARTIFACT_TOKEN_S, Math.floor((creds.expires - now.getTime()) / 1000) - 60);
  if (seconds < 900) throw new Error("the agent's role's credentials have under 16 minutes left");
  const query = `domain=${encodeURIComponent(t.domain)}&domain-owner=${t.owner}&duration=${seconds}`;
  const headers = signAws(creds, "POST", host, "/v1/authorization-token", query, "codeartifact", t.region, "", now);
  const { status, text } = await postThroughWay(host, `/v1/authorization-token?${query}`, headers, "", way, dial, "CodeArtifact");
  let parsed: { message?: unknown; authorizationToken?: unknown; expiration?: unknown } = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { message: text.slice(0, 200) };
  }
  if (status < 200 || status >= 300) throw new Error(`CodeArtifact refused (${status}): ${typeof parsed.message === "string" ? parsed.message : "no message"}`);
  const token = parsed.authorizationToken;
  // CodeArtifact answers its expiry as epoch seconds.
  const expires = typeof parsed.expiration === "number" ? parsed.expiration * 1000 : Date.parse(String(parsed.expiration ?? ""));
  if (typeof token !== "string" || !Number.isFinite(expires)) throw new Error("CodeArtifact answered with no token");
  // One header value: nothing a header can't carry.
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(token)) throw new Error("CodeArtifact's token isn't as AWS writes them");
  return { token, expires };
}

/** A CONNECT tunnel to `target` through the outer gateway or proxy, with its token where it takes one. */
function tunnel(outer: Outer, target: string, auth: string | null): Promise<Socket> {
  const i = outer.address.lastIndexOf(":");
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: outer.address.slice(0, i).replace(/^\[|\]$/g, ""),
      port: Number(outer.address.slice(i + 1)),
      method: "CONNECT",
      path: target,
      headers: { host: target, ...(auth ? { "proxy-authorization": `Basic ${auth}` } : {}) },
      agent: false,
      timeout: 10_000,
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode === 200) return resolve(socket);
      socket.destroy();
      reject(new Error(`the way out refused CONNECT ${target}: ${res.statusCode}`));
    });
    req.on("timeout", () => req.destroy(new Error(`the way out didn't answer CONNECT ${target} in 10 s`)));
    req.on("error", reject);
    req.end();
  });
}
