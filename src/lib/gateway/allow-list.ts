import { createHash, X509Certificate } from "node:crypto";
import { z } from "zod";
import type { AllowListSpec, ClientEgressEntryRecord, CredentialBinding, EgressChange, EgressEntryRecord } from "../domain/delivery-chains";

/**
 * Products' allow-lists (AFK-1006, T5 of AFK-988's plan): what a product's
 * sessions may reach through their cell's egress gateway, beside afk's base
 * list (`base-list.ts`). Kept in afk's store, never a repo or the hub's
 * values, so no landing widens one.
 *
 * - **Each entry** is a host and port, its mode (tunnelled, or inspected
 *   where a credential is put in or a method or path rule applies), its
 *   rules and the product credentials it may receive.
 * - **A port other than 443 or 80** is tunnelled with nothing put in, and,
 *   as on 443, the gateway passes only TLS whose SNI names the entry's host
 *   (AFK-13742), so DNS on 53 or WHOIS on 43 is refused; only SSH on 22
 *   passes unread, logged as any tunnel.
 * - **A session's change is the Security lead's verdict**: its proposal
 *   waits as a held guardrail change (`guardrails/hold.ts`), judged under
 *   the Security standard (AFK-2863); a person's own addition on a hub is a
 *   held setting for a Guardrail approver (`held-settings.ts`), and a
 *   removal, which tightens, is written at once.
 * - **A client's other products' hosts count as its own**: each product's
 *   list carries its siblings' entries with their rules but never their
 *   credentials, unless the client keeps its products apart.
 * - **A client's own list** (AFK-11819) reaches every product of the client,
 *   apart or not, and the client's own sessions, putting in only the
 *   client's own credentials; a session on any of its products proposes a
 *   change, which that product's Security lead judges.
 * - **Reading CI** is a switch per product: api.github.com inspected, only
 *   GET on its own repos' Actions with a read-only token from afk's GitHub
 *   App put in (`ci-token.ts`), and the rest of that API with nothing put in.
 * - **Every list is enforced** (AFK-1008, ADR 0098): in a cell, a host no
 *   list names is refused, and reached only through research.
 */

/** The setting that turns a product's Reading CI rule on: "on", or absent. */
export const ciKey = (productId: string) => `egress-ci:${productId}`;

/** What a held guardrail change of an allow-list names as its repo. */
export const EGRESS_HOLD_REPO = "allow-list";

/** The Claude credential's binding, rather than a product credential's. */
export const CLAUDE_BINDING = "@claude";

/**
 * The driver token of the product's environment the entry's host is
 * (AFK-1367, `environment-token.ts`): minted by the hub, never a product
 * credential, and allowed only on that environment's own host.
 */
export const ENVIRONMENT_BINDING = "@environment";

const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const HEADER = /^[a-z0-9][a-z0-9-]{0,63}$/;
const METHOD = /^[A-Z]{3,10}$/;
const ENV_VAR = /^[A-Z_][A-Z0-9_]{0,99}$/;

const bindingSchema = z.object({
  header: z.string().min(1).max(64).describe("The request header the gateway overwrites: authorization, x-api-key…"),
  credential: z.string().min(1).max(100).describe("The product credential's variable, as Settings › Credentials names it (STRIPE_SECRET_KEY), or @claude for the client's own Claude credential (put in under the header for its provider, whatever this names), or @environment on one of the product's own environments' hosts for the driver token its Dos reach that environment's board with"),
  prefix: z.string().max(40).optional().describe("Put before the value: \"Bearer \" for a token kept bare"),
  field: z.string().max(200).optional().describe("A field of a JSON or YAML credential, where only that is the secret (users.0.user.token in a kubeconfig)"),
});

const ruleSchema = z.object({
  methods: z.array(z.string().min(1).max(10)).max(10).describe("The methods it allows, upper-case; none means any"),
  path: z.string().max(500).optional().describe("A regular expression (RE2) the whole path must match: ^/v1/charges(/.*)?$"),
  deny: z.boolean().optional().describe("Refuse what it matches, rather than allow it"),
  bare: z.boolean().optional().describe("Allow what it matches with nothing put in"),
});

/** `set_egress`'s entry: how the host is reached. */
export const allowListSpecSchema = z.object({
  mode: z.enum(["tunnel", "inspect"]).describe("tunnel: its bytes pass unread, past a ClientHello naming its host on every port but 22 and 80. inspect: TLS ends at the gateway, so it can put a credential in or hold to rules"),
  rules: z.array(ruleSchema).max(20).optional().describe("Inspected only, matched in order: what is allowed; none means everything, and a request no rule matches is refused"),
  inject: z.array(bindingSchema).max(5).optional().describe("Inspected only: the credentials the gateway puts in. The session's own copy is a placeholder"),
  upgrades: z.array(z.string().min(1).max(40)).max(5).optional().describe("Inspected only: connection upgrades passed through (websocket)"),
  upstreamCa: z
    .string()
    .max(16384)
    .optional()
    .describe("Inspected only: the upstream's own CA as PEM, where its certificate isn't public (a Kubernetes API server's cluster CA). It becomes that host's only trust root"),
});

/** A host as the store keys it: lower-case, without a trailing dot. */
export function normalHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * Why an entry can't stand, or null where it can. `variables` are the
 * credentials' variables the product's sessions are handed; `environment`
 * names the product's environment `host` is, or null where it is none.
 */
export function entryProblem(host: string, port: number, spec: AllowListSpec, variables: Set<string>, environment: string | null = null): string | null {
  if (!HOST.test(host) || IPV4.test(host)) return `${host} is not a host name: a name with a dot, a wildcard only as a leading *. (never an address)`;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "a port from 1 to 65535";
  const web = port === 443 || port === 80;
  if (spec.mode === "inspect") {
    if (host.startsWith("*.")) return "a wildcard is tunnelled only: afk's CA issues an inspected host one certificate";
    if (!web) return `port ${port} is not the web's, so ${host} is tunnelled with nothing put in`;
  } else if (spec.rules?.length || spec.inject?.length || spec.upgrades?.length || spec.upstreamCa) {
    return "a tunnelled host's bytes pass unread, so it has no rules, credentials, upgrades or CA of its own: inspect it instead";
  }
  if (spec.upstreamCa) {
    const ca = upstreamCaProblem(spec.upstreamCa);
    if (ca) return ca;
  }
  for (const r of spec.rules ?? []) {
    for (const m of r.methods) if (!METHOD.test(m)) return `${m} is not a method: GET, POST…, upper-case`;
    if (r.deny && r.bare) return "a rule either refuses what it matches or allows it with nothing put in, not both";
    if (r.path !== undefined) {
      try {
        new RegExp(r.path);
      } catch {
        return `${r.path} is not a regular expression`;
      }
    }
  }
  for (const b of spec.inject ?? []) {
    if (!HEADER.test(b.header.toLowerCase())) return `${b.header} is not a header name`;
    if (b.credential === CLAUDE_BINDING) continue;
    if (b.credential === ENVIRONMENT_BINDING) {
      if (!environment) return `${ENVIRONMENT_BINDING} is put in only on one of the product's own environments' hosts in its cell, and ${host} is none of them`;
      if (b.field) return `${ENVIRONMENT_BINDING} is a token, with no fields`;
      continue;
    }
    if (!ENV_VAR.test(b.credential)) return `${b.credential} is not a credential's variable`;
    if (!variables.has(b.credential)) return `the product hands its sessions no credential ${b.credential}: add it on Settings › Credentials first`;
  }
  return null;
}

/** How a binding reads: "puts in STRIPE_SECRET_KEY as a bearer token". */
function bindingLine(b: CredentialBinding): string {
  // Under the header its provider takes, whatever the entry names (AFK-1573).
  if (b.credential === CLAUDE_BINDING) return "puts in the client's Claude credential, as its provider takes it";
  const what = b.credential === ENVIRONMENT_BINDING ? "the environment's driver token" : b.credential;
  const field = b.field ? `'s ${b.field}` : "";
  if (b.header.toLowerCase() === "authorization" && /^bearer\s*$/i.test(b.prefix ?? "")) return `puts in ${what}${field} as a bearer token`;
  return `puts in ${what}${field} as ${b.header}${b.prefix ? ` (after "${b.prefix.trim()}")` : ""}`;
}

/** A path rule as people read it: a prefix where it is one (`^/v1(/.*)?$`), else the expression. */
function pathWords(re: string): string {
  const m = /^\^((?:\\.|[^\\^$.*+?()[\]{}|])*)\(\/\.\*\)\?\$$/.exec(re);
  return m ? `paths starting with ${m[1].replace(/\\(.)/g, "$1")}` : re;
}

/**
 * The ports whose tunnels carry no TLS by design, so pass unread: SSH on 22, and 80, which takes no CONNECT. The
 * gateway reads a tunnel's SNI on every other (AFK-13742); `cell-agent/gateway.mts` holds its copy to this one.
 */
export const UNREAD_TUNNEL_PORTS = [22, 80] as const;

/** A tunnelled entry's line, as the gateway treats its port (UNREAD_TUNNEL_PORTS). */
function tunnelLine(port: number): string {
  const on = port === 443 ? "Tunnelled" : `Tunnelled on port ${port}`;
  return (UNREAD_TUNNEL_PORTS as readonly number[]).includes(port) ? `${on}: its traffic passes unread` : `${on}: only TLS naming its host passes, unread`;
}

/**
 * An entry's lines as a Settings card's row says them: its mode and port are the row's badges, so "Inspected" goes and a
 * tunnel's line loses its `Tunnelled( on port N): ` lead, keeping what passes (AFK-13975).
 */
export function rowLines(spec: AllowListSpec, port = 443): string[] {
  return describeSpec(spec, port)
    .filter((l) => l !== "Inspected")
    .map((l) => {
      const rest = l.replace(/^Tunnelled(?: on port \d+)?: /, "");
      return rest === l ? l : rest.charAt(0).toUpperCase() + rest.slice(1);
    });
}

/** What an entry allows and puts in, as the card and Settings say it. */
export function describeSpec(spec: AllowListSpec, port = 443): string[] {
  const lines: string[] = [];
  if (spec.mode === "tunnel") {
    lines.push(tunnelLine(port));
    return lines;
  }
  lines.push("Inspected");
  if (!spec.rules?.length) lines.push("Any method, any path");
  for (const r of spec.rules ?? []) {
    const methods = r.methods.length ? r.methods.join(", ") : "Any method";
    const path = r.path ? ` on ${pathWords(r.path)}` : "";
    lines.push(r.deny ? `Refuses ${methods.toLowerCase() === "any method" ? "any method" : methods}${path}` : r.bare ? `${methods}${path}, with nothing put in` : `${methods}${path}`);
  }
  if (spec.rules?.length) lines.push("Anything else is refused");
  for (const b of spec.inject ?? []) lines.push(bindingLine(b).replace(/^p/, "P"));
  if (spec.upgrades?.length) lines.push(`Passes ${spec.upgrades.join(", ")} upgrades`);
  if (spec.upstreamCa) lines.push(upstreamCaLine(spec.upstreamCa));
  return lines;
}

/**
 * Each certificate of a PEM bundle, or null where it holds anything else: a
 * block that isn't a certificate (a pasted private key) or text outside the
 * blocks, since the whole of it goes to the gateway as written.
 */
function caCertificates(pem: string): X509Certificate[] | null {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0) return null;
  const rest = blocks.reduce((left, b) => left.replace(b, ""), pem);
  if (rest.trim() !== "") return null;
  try {
    return blocks.map((b) => new X509Certificate(b));
  } catch {
    return null;
  }
}

/** Why an upstream CA can't stand (AFK-1933), or null: PEM certificates, each a CA, none expired. */
export function upstreamCaProblem(pem: string, now = new Date()): string | null {
  const certs = caCertificates(pem);
  if (!certs) return "upstreamCa is the upstream's CA as PEM certificates (-----BEGIN CERTIFICATE-----) and nothing else";
  for (const c of certs) {
    if (!c.ca) return `${c.subject.replace(/\n/g, ", ")} is not a CA certificate`;
    if (new Date(c.validTo) <= now) return `${c.subject.replace(/\n/g, ", ")} expired on ${new Date(c.validTo).toISOString().slice(0, 10)}`;
  }
  return null;
}

/** How an upstream CA reads on the card: whose it is and when it expires, so its expiry can be registered. */
function upstreamCaLine(pem: string): string {
  const certs = caCertificates(pem) ?? [];
  const names = certs.map((c) => `${(/CN=([^\n,]+)/.exec(c.subject)?.[1] ?? c.subject.replace(/\n/g, ", "))}, expires ${new Date(c.validTo).toISOString().slice(0, 10)}`);
  return `Checks its upstream against its own CA alone (${names.join("; ") || "unreadable"})`;
}

/**
 * Why a client's entry can't stand beyond `entryProblem`'s reasons, or null
 * (AFK-11819): it puts in no environment's driver token, which is one
 * product's, and only the client's own credentials, `variables`.
 */
export function clientEntryProblem(host: string, port: number, spec: AllowListSpec, variables: Set<string>): string | null {
  for (const b of spec.inject ?? []) {
    if (b.credential === ENVIRONMENT_BINDING) return `${ENVIRONMENT_BINDING} is the token of one product's environment, so it goes on that product's own allow-list, never on the client's`;
    if (namesVariable(b.credential) && !variables.has(b.credential)) {
      return `the client's Credentials card holds no ${b.credential}: a client's entry puts in only the client's own credentials, never a product's`;
    }
  }
  return entryProblem(host, port, spec, variables);
}

/** A binding's credential that is a credential's variable, not the model's key. */
function namesVariable(credential: string): boolean {
  return credential !== CLAUDE_BINDING && ENV_VAR.test(credential);
}

/** One line on a change, as its Inbox item and its asker read it: `name` the client's where the change is to its list. */
export function changeWhat(c: EgressChange, productName: string): string {
  const where = c.port === 443 ? c.host : `${c.host}:${c.port}`;
  if (c.action === "add") return `Add ${where} to ${productName}'s allow-list`;
  if (c.action === "remove") return `Remove ${where} from ${productName}'s allow-list`;
  return `Change ${where} on ${productName}'s allow-list`;
}

/**
 * A change as a diff, which the Guardrail change item draws as it draws a
 * landing's: the entry as it stands and as it would be, line by line.
 */
export function changeDiff(c: EgressChange, productName: string, siblings: boolean): string {
  // A client's list (AFK-11819): `productName` is the client's, and it reaches every product of the client.
  const where = c.port === 443 ? c.host : `${c.host}:${c.port}`;
  // A diff the Guardrail change item draws as it draws a landing's: one "file", the host.
  const lines = [`diff --git a/allow-list/${where} b/allow-list/${where}`, `--- ${productName}'s allow-list, ${where}, as it stands`, `+++ as it would be`, "@@ as it stands, and as it would be @@"];
  const before = c.before ? describeSpec(c.before, c.port) : [];
  const after = c.entry ? describeSpec(c.entry, c.port) : [];
  for (const l of before) if (!after.includes(l)) lines.push(`-${l}`);
  for (const l of after) lines.push(before.includes(l) ? ` ${l}` : `+${l}`);
  if (!c.before) lines.push(" (not listed today)");
  if (!c.entry) lines.push(" (no longer listed)");
  if (c.why) lines.push(` Why: ${c.why}`);
  if (c.entry) lines.push(...reachLines(c, productName, siblings));
  return `${lines.join("\n")}\n`;
}

/** Who else an entry added or changed reaches, as its diff says it. */
function reachLines(c: EgressChange, productName: string, siblings: boolean): string[] {
  if (c.clientId) return [` Every product of ${productName} and the sessions of ${productName} itself reach it, with only a credential from ${productName}'s Credentials card; their Security leads are told.`];
  return siblings ? [" The client's other products reach it too, with the same rules, never with its credentials."] : [];
}

/** A change's digest: a yes binds to exactly this change, at its client where it is one's. */
export function changeDigest(c: EgressChange): string {
  const of = [c.action, c.host, c.port, c.entry, c.why];
  return createHash("sha256").update(JSON.stringify(c.clientId ? [...of, c.clientId] : of)).digest("hex");
}

/** A record's spec alone. */
export function specOf(e: Pick<EgressEntryRecord, "mode" | "rules" | "inject" | "upgrades" | "upstreamCa">): AllowListSpec {
  return {
    mode: e.mode,
    ...(e.rules?.length ? { rules: e.rules } : {}),
    ...(e.inject?.length ? { inject: e.inject } : {}),
    ...(e.upgrades?.length ? { upgrades: e.upgrades } : {}),
    ...(e.upstreamCa ? { upstreamCa: e.upstreamCa } : {}),
  };
}

/** An entry as a client's other product reaches it: its host, mode and rules, never its credentials. */
export function asSibling(e: EgressEntryRecord): EgressEntryRecord {
  const { inject: _own, ...rest } = e;
  return rest;
}

/**
 * An entry as a product's sessions are given it: `client` names the client
 * whose own list it is on (AFK-11819), which puts in only that client's
 * credentials, and its `productId` is then none.
 */
export type GivenEntry = EgressEntryRecord & { client?: string };

/** A client's entry as its products' sessions are given it. */
export function asClients(e: ClientEgressEntryRecord): GivenEntry {
  const { clientId, ...rest } = e;
  return { ...rest, productId: "", client: clientId };
}

/**
 * The entries a product's sessions are given: its own, then its client's
 * own list (AFK-11819), then its client's other products' (where the client
 * doesn't keep them apart), each standing in for the ones after it on the
 * same host and port.
 */
export function productEntries(productId: string, siblings: EgressEntryRecord[], own: EgressEntryRecord[], client: ClientEgressEntryRecord[] = []): GivenEntry[] {
  const key = (e: Pick<EgressEntryRecord, "host" | "port">) => `${e.host}:${e.port}`;
  const out = new Map<string, GivenEntry>();
  for (const e of siblings) if (e.productId !== productId && !out.has(key(e))) out.set(key(e), asSibling(e));
  for (const e of client) out.set(key(e), asClients(e));
  for (const e of own) out.set(key(e), e);
  return [...out.values()];
}

/** The repos Reading CI covers, as `owner/name`. */
export type CiRepo = { owner: string; repo: string };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The Actions paths of these repos, as one regular expression. */
export function actionsPath(repos: CiRepo[]): string {
  const names = repos.map((r) => `${escapeRe(r.owner)}/${escapeRe(r.repo)}`).sort();
  return `^/repos/(${names.join("|")})/actions(/.*)?$`;
}

/**
 * The Reading CI rule (AFK-1006): api.github.com inspected; GET and HEAD on
 * the product's own repos' Actions with its read-only token put in, any
 * other method there refused, and the rest of the API with nothing put in,
 * as it was tunnelled before.
 */
export function ciSpec(repos: CiRepo[], credential: string): AllowListSpec {
  const path = actionsPath(repos);
  return {
    mode: "inspect",
    rules: [
      { methods: ["GET", "HEAD"], path },
      { methods: [], path, deny: true },
      { methods: [], bare: true },
    ],
    inject: [{ header: "authorization", credential, prefix: "Bearer " }],
  };
}

/** What a session reads where its gateway refuses a host: what happened, and how to ask. */
export const REFUSAL =
  "this host is not on the session's allow-list. Ask for it with set_egress (the Security lead judges it against the Security standard), or read it through the research session";
