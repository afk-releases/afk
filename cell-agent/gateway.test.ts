import { createHash, createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Agent, clientManifests, gatewayLogLines, readEnvironmentReport, sameData, sessionsNetworkPolicy, sessionSandbox, forwardable, readConfig, type Purpose, type SessionArgs } from "./agent.mts";
import { ANSWERS, BOOTSTRAP_ANNOTATION, bootstrap, bootstrapHash, CONFIG_ANNOTATION, bypasses, RE2_PROGRAM_LIMIT, certKey, MINTED, mintedGood, mintGatewayCa, mintHostCertificate, CONFIGMAP_LIMIT, CONFIGMAP_WARN, configHash, configSize, effectiveEntries, encodeRouting, GATEWAY, GATEWAY_MEMORY_DEFAULT, gatewaySizes, hostsFullWords, PROXY_ROUTES, SESSIONS_FILE, sessionsFile, GENERATION_PORT, hubDomains, KIRO_PROFILE_ARN, parseLogLine, replayHosts, standInHosts, readGeneration, readRejected, rejectedReason, REJECTED_READ, REJECTED_REASON_MAX, ADMIN_PORT, fitRevocations, renderGateway, REVOKED_CONFIGMAP, REVOKED_FILE, revokedFile, revokedKey, signedFullWords, signInFullWords, spkiHex, tokenLua, type GatewayOrders, type Routing } from "./gateway.mts";
import { researchPodArgs } from "./templates.mts";
import { BASE_LIST } from "../src/lib/gateway/base-list.ts";
import { KIRO_CLOUD_CONFIG_PATH, KIRO_PROFILE_ARN as HUB_PROFILE_ARN, kiroEntries, openVariant } from "../src/lib/gateway/orders.ts";
import { integrationOrders } from "./gateway.fixture.ts";
import { ordersDigest } from "../src/lib/cells/gateway-applied.ts";
import { readCellGatewayConfig, takesKiroSignIn } from "../src/lib/cells/gateway-config.ts";
import { CLIENT } from "./pooled-cell.fixture.ts";

const pub = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();

function orders(over: Partial<GatewayOrders> = {}): GatewayOrders {
  return {
    publicKey: pub,
    revoked: { "s-old": 1000 },
    base: [{ host: "registry.npmjs.org", mode: "tunnel" }, { host: "*.githubusercontent.com", mode: "tunnel" }],
    clients: [
      {
        id: "c1",
        model: { header: "x-api-key", credential: "c1-claude" },
        products: [
          { id: "p-open", open: true, entries: [] },
          {
            id: "p-shut",
            open: false,
            entries: [{ host: "httpbin.org", mode: "inspect", rules: [{ methods: ["GET"] }, { methods: ["POST"], path: "^/x/_find$" }] }],
          },
          {
            id: "p-shut",
            job: "ops_manager",
            open: false,
            entries: [{ host: "httpbin.org", mode: "inspect", inject: [{ header: "Authorization", credential: "c1-p-ops-token" }] }],
          },
        ],
      },
    ],
    credentials: [],
    ...over,
  };
}

const files = (o: GatewayOrders, certified: string[] = ["httpbin.org"], held: string[] = ["c1-claude", "c1-p-ops-token"]) =>
  renderGateway(o, new Set(certified), new Set(held)).files;
const lds = (f: Record<string, string>) => JSON.parse(f["lds.yaml"]).resources as any[];
const cds = (f: Record<string, string>) => JSON.parse(f["cds.yaml"]).resources as any[];
/** The proxy's route config, which its listener reads by RDS from a file of its own (AFK-8921). */
const proxyConfig = (f: Record<string, string>) => JSON.parse(f[PROXY_ROUTES]).resources[0];
const proxyRoutes = (f: Record<string, string>) => proxyConfig(f).virtual_hosts as any[];

const rendered = (o: GatewayOrders, certified: string[] = ["httpbin.org"], held: string[] = ["c1-claude", "c1-p-ops-token"]) => renderGateway(o, new Set(certified), new Set(held));

/**
 * The proxy's Lua verdict (`verdict` in `tokenLua`), read off its table as
 * the Lua reads it: a session's own variant (AFK-3726), else its job's, else its product's, else the base list;
 * a host none names tunnelled only where open. A token naming an account
 * (`slot`, `<client>/<account>`) meets its own Bedrock slot first and is
 * refused any other Claude slot's signing (AFK-3059). A Kiro account's host
 * (AFK-6740) is only the named account's slot's, a research pod's on that
 * account included (AFK-7049), and never an eval's or unreviewed code's.
 * Null is refused.
 */
function verdict(r: Routing, product: string, job: string, key: string | null, open = false, slot: string | null = null, session = "s"): string | null {
  if (key && r.kiro?.includes(key)) {
    if (!slot || ["eval", "check", "build", "environment", "replay"].includes(job)) return null;
    if (job === "research" && !/^(management|runtime)\./.test(key)) return null;
    return r.accounts?.[slot]?.[key] ?? null;
  }
  const by = r.plans[product];
  const plan = by && (by[`@${session}`] ?? by[job] ?? by[""]);
  let code: string | null = key ? (plan?.own[key] ?? r.base[key] ?? null) : null;
  if (code === null) {
    if (plan?.job) open = plan.open;
    if (open) code = "tunnel";
  }
  if (slot) {
    const mine = key ? r.accounts?.[slot]?.[key] : undefined;
    if (mine) return mine;
    if (code && r.claude?.includes(code)) return null;
  }
  return code;
}

/** The listener the Lua sends a host's CONNECT to, for a product and job. */
const listenerOf = (f: Record<string, string>, name: string | null) => lds(f).find((l) => l.name === name);

describe("the gateway's config (AFK-1000)", () => {
  it("routes an inspected host per product and job, and leaves the rest to the base list and the open switch", () => {
    const { routing: r } = rendered(orders());
    // The ops manager's own variant, then its product's, each to a listener of its own.
    const ops = verdict(r, "p-shut", "ops_manager", "httpbin.org:443");
    const shut = verdict(r, "p-shut", "do", "httpbin.org:443");
    expect(ops).toMatch(/^inspect-httpbin-org-443-[0-9a-f]{10}$/);
    expect(shut).toMatch(/^inspect-httpbin-org-443-/);
    expect(ops).not.toBe(shut);
    // The base list's host is the base list's, whoever asks, a listed tunnel on 443 through the SNI listener (AFK-13667);
    // any other is tunnelled while open, refused once switched.
    expect(verdict(r, "p-shut", "do", "registry.npmjs.org:443")).toBe("sni");
    expect(verdict(r, "p-open", "do", "httpbin.org:443", true)).toBe("tunnel");
    expect(verdict(r, "p-shut", "do", null)).toBeNull();
    expect(verdict(r, "p-open", "do", null, true)).toBe("tunnel");
    expect(verdict(r, "p-unknown", "do", "httpbin.org:443")).toBeNull();
    // Every vhost carries its key for the Lua, and the route config, which every vhost is in, strips the identity and verdict headers before anything goes upstream (AFK-7821).
    const f = files(orders());
    const vhosts = proxyRoutes(f);
    expect(vhosts.find((v) => v.domains.includes("httpbin.org:443")).metadata).toEqual({ filter_metadata: { "envoy.filters.http.lua": { key: "httpbin.org:443" } } });
    const removed = proxyConfig(f).request_headers_to_remove;
    for (const h of ["x-afk-session", "x-afk-action", "x-afk-cluster"]) expect(removed).toContain(h);
  });

  it("puts a credential only in its own product and job's listener, with its rules there", () => {
    const { files: f, routing: r } = rendered(orders());
    const own = listenerOf(f, verdict(r, "p-shut", "ops_manager", "httpbin.org:443"));
    expect(own.filter_chains[0].filters[0].typed_config.http_filters.map((x: any) => x.name)).toContain("envoy.filters.http.credential_injector");
    const generic = listenerOf(f, verdict(r, "p-shut", "do", "httpbin.org:443"));
    const routes = generic.filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].routes;
    expect(generic.filter_chains[0].filters[0].typed_config.http_filters.map((x: any) => x.name)).not.toContain("envoy.filters.http.credential_injector");
    expect(routes.at(-1).direct_response.status).toBe(403);
    expect(f["sds-cred-c1-p-ops-token.yaml"]).toContain("/etc/afk/creds/c1-p-ops-token");
    expect(f[`sds-cert-${certKey("httpbin.org")}.yaml`]).toContain(`/etc/afk/certs/${certKey("httpbin.org")}.crt`);
  });

  it("routes one session's own variant ahead of its job's, and every other session past it (AFK-3726)", () => {
    const copy = { host: "do-copy-abc1234-12ab-afk.envs.example.com", mode: "inspect" as const, inject: [{ header: "authorization", credential: "c1-p-env-copy" }] };
    const o = orders();
    o.clients[0].products.push({ id: "p-shut", session: "s-holder", open: false, entries: [...o.clients[0].products[1].entries, copy] });
    const { files: f, routing: r } = rendered(o, ["httpbin.org", copy.host], ["c1-claude", "c1-p-ops-token", "c1-p-env-copy"]);
    const key = `${copy.host}:443`;
    // The holder meets the copy's host signed in, and keeps its product's own hosts.
    const held = verdict(r, "p-shut", "do", key, false, null, "s-holder");
    expect(held).toMatch(/^inspect-do-copy/);
    expect(listenerOf(f, held).filter_chains[0].filters[0].typed_config.http_filters.map((x: any) => x.name)).toContain("envoy.filters.http.credential_injector");
    expect(verdict(r, "p-shut", "do", "httpbin.org:443", false, null, "s-holder")).toBe(verdict(r, "p-shut", "do", "httpbin.org:443"));
    // Every other session of the product, of any job, is refused the copy's host.
    for (const job of ["do", "ops_manager", "verify"]) expect(verdict(r, "p-shut", job, key, false, null, "s-other")).toBeNull();
    // A product's own and job variants are written as before: the session's never takes their place.
    expect(Object.keys(r.plans["p-shut"]).sort()).toEqual(["", "@s-holder", "ops_manager"]);
  });

  it("refuses an inspected host whose certificate or credential isn't there yet, rather than tunnelling past it", () => {
    for (const { routing: r } of [rendered(orders(), []), rendered(orders(), ["httpbin.org"], ["c1-claude"])]) {
      expect(verdict(r, "p-shut", "ops_manager", "httpbin.org:443")).toBe("pending");
    }
    const pending = proxyRoutes(files(orders(), [])).at(-1).routes.filter((r: any) => r.match.headers?.some((h: any) => h.string_match.exact === "pending"));
    expect(pending.map((r: any) => r.direct_response.status)).toEqual([503, 503]);
    // A listener is left out until it can load.
    expect(lds(files(orders(), [])).some((l) => l.name.startsWith("inspect-"))).toBe(false);
  });

  it("refuses what a deny rule matches, and passes a bare rule's requests with nothing put in (AFK-1006)", () => {
    const actions = "^/repos/(acme/shop)/actions(/.*)?$";
    const o = orders({
      clients: [
        {
          id: "c1",
          model: null,
          products: [
            {
              id: "p-ci",
              open: false,
              entries: [
                {
                  host: "api.github.com",
                  mode: "inspect",
                  rules: [{ methods: ["GET", "HEAD"], path: actions }, { methods: [], path: actions, deny: true }, { methods: [], bare: true }],
                  inject: [{ header: "authorization", credential: "c1-ci" }],
                },
              ],
            },
          ],
        },
      ],
    });
    const { files: f, routing: r } = rendered(o, ["api.github.com"], ["c1-ci"]);
    const listener = listenerOf(f, verdict(r, "p-ci", "do", "api.github.com:443"));
    const routes = listener.filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].routes;
    expect(routes[0].route).toBeDefined();
    expect(routes[0].typed_per_filter_config).toBeUndefined();
    expect(routes[1].direct_response.status).toBe(403);
    expect(routes[1].match.safe_regex.regex).toBe(actions);
    expect(routes[2].route).toBeDefined();
    expect(routes[2].typed_per_filter_config["envoy.filters.http.credential_injector"].disabled).toBe(true);
    // The undeclared host's refusal says how to ask for it.
    const any = proxyRoutes(f).at(-1);
    expect(any.routes.at(-1).direct_response.body).toEqual({ filename: `${GATEWAY.config}/deny-host.txt` });
    expect(f["deny-host.txt"]).toMatch(/set_egress/);
  });

  it("gives a client its model route only once its Claude credential is held", () => {
    expect(lds(files(orders())).some((l) => l.name === "model-c1")).toBe(true);
    expect(cds(files(orders())).some((c) => c.name === "up-model-anthropic")).toBe(true);
    expect(lds(files(orders(), ["httpbin.org"], ["c1-p-ops-token"])).some((l) => l.name === "model-c1")).toBe(false);
  });

  it("routes a model call on client and account together, through each account's own slot (AFK-2758)", () => {
    const o = orders();
    o.clients[0].accounts = [
      { account: "acct-a", header: "authorization", credential: "c1-claude-accta" },
      { account: "acct-b", header: "x-api-key", credential: "c1-claude-acctb" },
    ];
    const r = rendered(o, ["httpbin.org"], ["c1-claude", "c1-claude-accta"]);
    const model = lds(r.files).find((l) => l.name === "model");
    const routes = model.filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].routes;
    // Only a held slot gets a route: acct-b's credential isn't synced yet.
    expect(routes.map((x: any) => x.route?.cluster ?? "refused")).toEqual(["model-c1-acct-a", "model-c1", "refused"]);
    expect(routes[0].match.headers).toEqual([
      { name: "x-afk-client", string_match: { exact: "c1" } },
      { name: "x-afk-account", string_match: { exact: "acct-a" } },
    ]);
    // The client's one slot is for a token that names no account.
    expect(routes[1].match.headers).toEqual([
      { name: "x-afk-client", string_match: { exact: "c1" } },
      { name: "x-afk-account", present_match: true, invert_match: true },
    ]);
    // Each slot's listener injects its own account's credential, under its own header.
    const inject = (name: string) => {
      const l = lds(r.files).find((l) => l.name === name);
      return l.filter_chains[0].filters[0].typed_config.http_filters.find((f: any) => f.name === "envoy.filters.http.credential_injector");
    };
    expect(JSON.stringify(inject("model-c1-acct-a"))).toContain("cred-c1-claude-accta");
    expect(JSON.stringify(inject("model-c1-acct-a"))).toContain("authorization");
    expect(JSON.stringify(inject("model-c1"))).toContain("cred-c1-claude\"");
    expect(lds(r.files).some((l) => l.name === "model-c1-acct-b")).toBe(false);
    // The model listener's Lua knows which accounts have a slot, and refuses any other naming it.
    const lua = model.filter_chains[0].filters[0].typed_config.http_filters[0].typed_config.default_source_code.inline_string as string;
    expect(lua).toContain('local SLOTS = {["c1/acct-a"]=true}');
    expect(lua).toContain("this gateway holds no Claude slot for account ' .. id.account");
    expect(lua.indexOf("not SLOTS[id.client")).toBeLessThan(lua.indexOf('hd:replace("x-afk-session"'));
    // A first-version token can't bring an account header of its own.
    expect(lua).toContain('if id.account then hd:replace("x-afk-account", id.account) else hd:remove("x-afk-account") end');
    expect(lua).toContain('body:match("^afkgw2%.([%w%-]+)%.([%w%-]+)%.([%w%-]+)%.([%w_%-]+)%.([%w%-]+)%.(%d+)%.(%d+)$")');
    // And the account is logged with every request, and stripped before anything goes upstream.
    const slotHcm = lds(r.files).find((l) => l.name === "model-c1-acct-a").filter_chains[0].filters[0].typed_config;
    expect(slotHcm.access_log[0].typed_config.log_format.json_format.account).toBe("%FILTER_STATE(afk.account:PLAIN)%");
    expect(slotHcm.route_config.virtual_hosts[0].request_headers_to_remove).toContain("x-afk-account");
  });

  it("signs each Bedrock account's runtime host with its own credential, for a token naming it (AFK-3059)", () => {
    const host = "bedrock-runtime.eu-west-2.amazonaws.com";
    const key = `${host}:443`;
    const signed = (credential: string) => ({ host, mode: "inspect" as const, sigv4: { service: "bedrock", region: "eu-west-2", credential } });
    const o = orders();
    const c = o.clients[0];
    // The client's one slot holds a Bedrock account's secret, so every product's variant signs the host with it, as before.
    c.model = null;
    c.slot = "c1-claude";
    c.products = c.products.map((p) => ({ ...p, entries: [...p.entries, signed("c1-claude")] }));
    c.accounts = [{ account: "acct-api", header: "x-api-key", credential: "c1-claude-api" }];
    c.bedrock = [
      { account: "acct-one", entry: signed("c1-claude-one") },
      { account: "acct-two", entry: { host, mode: "inspect", inject: [{ header: "authorization", credential: "c1-claude-two" }] } },
      { account: "acct-unsynced", entry: signed("c1-claude-unsynced") },
    ];
    const r = rendered(o, ["httpbin.org", host], ["c1-claude", "c1-claude-api", "c1-claude-one", "c1-claude-two", "c1-p-ops-token"]);
    const shared = verdict(r.routing, "p-shut", "do", key);
    const one = verdict(r.routing, "p-shut", "do", key, false, "c1/acct-one");
    const two = verdict(r.routing, "p-shut", "do", key, false, "c1/acct-two");
    // Each account its own listener, signing (or swapping the bearer) with its own account's credential, never the client's.
    expect(new Set([shared, one, two]).size).toBe(3);
    const filters = (name: string | null) => JSON.stringify(listenerOf(r.files, name).filter_chains[0].filters[0].typed_config.http_filters);
    expect(filters(one)).toContain("aws_request_signing");
    expect(filters(one)).toContain("/c1-claude-one\"");
    expect(filters(one)).not.toContain("/c1-claude\"");
    expect(filters(two)).toContain("cred-c1-claude-two");
    expect(filters(two)).not.toContain("aws_request_signing");
    expect(filters(shared)).toContain("/c1-claude\"");
    // A signing listener holds a sixteenth of the pod of a body, past Envoy's own 1 MiB, and answers one past it in words
    // naming the cap (AFK-11538); one swapping the bearer streams, holding nothing.
    for (const name of [one, shared]) {
      const l = listenerOf(r.files, name);
      expect(l.per_connection_buffer_limit_bytes).toBe(32 * 1024 ** 2);
      expect(l.filter_chains[0].filters[0].typed_config.local_reply_config.mappers).toEqual([
        expect.objectContaining({
          filter: { extension_filter: expect.objectContaining({ typed_config: expect.objectContaining({ expression: "response.code_details == 'request_payload_too_large'" }) }) },
          body: { inline_string: signedFullWords(32 * 1024 ** 2) },
        }),
      ]);
    }
    expect(listenerOf(r.files, two).per_connection_buffer_limit_bytes).toBeUndefined();
    expect(listenerOf(r.files, two).filter_chains[0].filters[0].typed_config.local_reply_config).toBeUndefined();
    // An account whose credential hasn't synced waits, and is never signed with the client's.
    expect(verdict(r.routing, "p-shut", "do", key, false, "c1/acct-unsynced")).toBe("pending");
    // An account with no Bedrock slot, and another client's account, are refused the host rather than signed with a slot not theirs.
    expect(verdict(r.routing, "p-shut", "do", key, false, "c1/acct-api")).toBeNull();
    expect(verdict(r.routing, "p-open", "do", key, true, "c1/acct-api")).toBeNull();
    // A token naming no account keeps the client's one slot, and the account's slot reaches hosts of no product's.
    expect(shared).toMatch(/^inspect-bedrock-runtime/);
    expect(verdict(r.routing, "p-none", "do", key, false, "c1/acct-one")).toBe(one);
    // The host has a virtual host carrying its key, so the Lua can read it.
    expect(proxyRoutes(r.files).find((v) => v.domains.includes(key)).metadata.filter_metadata["envoy.filters.http.lua"].key).toBe(key);
    // The Lua carries both tables, and hands the token's account to the verdict.
    const proxy = lds(r.files).find((l) => l.name === "proxy");
    const lua = proxy.filter_chains[0].filters[0].typed_config.http_filters[0].typed_config.default_source_code.inline_string as string;
    expect(lua).toContain(`local ACCOUNTS = {["c1/acct-one"]={["${key}"]="${one}"},["c1/acct-two"]={["${key}"]="${two}"},["c1/acct-unsynced"]={["${key}"]="pending"}}`);
    expect(lua).toMatch(new RegExp(`local CLAUDE = \\{(?=.*\\["${shared}"\\]=true)(?=.*\\["${one}"\\]=true)(?=.*\\["${two}"\\]=true)`));
    expect(lua).toContain('pcall(verdict, h, id.product, id.job, id.session, open, id.account and (id.client .. "/" .. id.account))');
    expect(lua).toContain("if code and CLAUDE[code] then return nil end");
  });

  it("signs a Roles Anywhere account's host with the hour the agent traded its certificate for, never Envoy's own trade (AFK-3892)", () => {
    const host = "bedrock-runtime.eu-west-2.amazonaws.com";
    const key = `${host}:443`;
    const trust = {
      trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
      profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
      roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
    };
    const o = orders();
    o.clients[0].slot = "c1-claude";
    o.clients[0].bedrock = [
      {
        account: "acct-ra",
        entry: { host, mode: "inspect", sigv4: { service: "bedrock", region: "eu-west-2", credential: "c1-claude-ra-crt", rolesAnywhere: { privateKey: "c1-claude-ra-key", ...trust } } },
      },
    ];
    const r = rendered(o, ["httpbin.org", host], ["c1-claude", "c1-p-ops-token", "c1-claude-ra-crt", "c1-claude-ra-key", "c1-claude-ra-crt-session"]);
    const at = verdict(r.routing, "p-shut", "do", key, false, "c1/acct-ra");
    const filters = listenerOf(r.files, at).filter_chains[0].filters[0].typed_config.http_filters as any[];
    const signing = filters.find((f) => f.name === "envoy.filters.http.aws_request_signing").typed_config;
    expect(signing).toMatchObject({ service_name: "bedrock", region: "eu-west-2", use_unsigned_payload: false });
    expect(signing.credential_provider).toEqual({
      custom_credential_provider_chain: true,
      credentials_file_provider: {
        credentials_data_source: { filename: "/etc/afk/sessions/c1-claude-ra-crt-session", watched_directory: { path: "/etc/afk/sessions" } },
        profile: "default",
      },
    });
    // Envoy's own provider checks nothing of the server it trades with, so it is never in the chain, nor the certificate's files.
    expect(JSON.stringify(signing)).not.toContain("iam_roles_anywhere");
    expect(JSON.stringify(signing)).not.toContain("/etc/afk/creds/");
    // What a replica opens is the hour the agent wrote, not the certificate the agent alone reads.
    const opens = JSON.stringify(listenerOf(r.files, "generation"));
    expect(opens).toContain("/etc/afk/sessions/c1-claude-ra-crt-session");
    expect(opens).not.toContain("/etc/afk/creds/c1-claude-ra-key");
    // Until the agent holds the hour it traded, the account's sessions are refused rather than signed with nothing, and no
    // replica is asked to open a file that isn't there.
    const untraded = rendered(o, ["httpbin.org", host], ["c1-claude", "c1-p-ops-token", "c1-claude-ra-crt", "c1-claude-ra-key"]);
    expect(verdict(untraded.routing, "p-shut", "do", key, false, "c1/acct-ra")).toBe("pending");
    expect(untraded.short).toContainEqual(expect.objectContaining({ credential: "c1-claude-ra-crt-session" }));
    expect(JSON.stringify(listenerOf(untraded.files, "generation"))).not.toContain("/etc/afk/sessions/");
    // Until the key has synced beside the certificate, the account's sessions wait rather than being signed with half of it.
    const half = rendered(o, ["httpbin.org", host], ["c1-claude", "c1-p-ops-token", "c1-claude-ra-crt"]);
    expect(verdict(half.routing, "p-shut", "do", key, false, "c1/acct-ra")).toBe("pending");
    expect(half.short).toContainEqual(expect.objectContaining({ credential: "c1-claude-ra-key" }));
  });

  it("puts a Kiro account's key in on its two hosts for a token naming it alone, and refuses those hosts to every other (AFK-6740)", () => {
    const kiro = (account: string, region: string, credential: string) => ({
      account,
      entries: ["management", "runtime"].map((api) => ({ host: `${api}.${region}.kiro.dev`, mode: "inspect" as const, inject: [{ header: "authorization", credential }] })),
    });
    const mgmt = "management.eu-central-1.kiro.dev:443";
    const runtime = "runtime.eu-central-1.kiro.dev:443";
    const o = orders();
    const c = o.clients[0];
    c.accounts = [{ account: "acct-api", header: "x-api-key", credential: "c1-claude-api" }];
    // AFK-6713's leftover: a product's own entry for the management host, putting in a product credential.
    c.products = [...c.products, { id: "p-left", open: false, entries: [{ host: "management.eu-central-1.kiro.dev", mode: "inspect", inject: [{ header: "authorization", credential: "c1-p-left" }] }] }];
    c.kiro = [kiro("acct-kiro", "eu-central-1", "c1-kiro-slot"), kiro("acct-kiro2", "eu-central-1", "c1-kiro2-slot"), kiro("acct-unsynced", "eu-central-1", "c1-claude-unsynced")];
    const certs = ["httpbin.org", "management.eu-central-1.kiro.dev", "runtime.eu-central-1.kiro.dev"];
    const r = rendered(o, certs, ["c1-claude", "c1-claude-api", "c1-kiro-slot", "c1-kiro2-slot", "c1-p-ops-token", "c1-p-left"]);
    expect(r.routing.kiro).toEqual([mgmt, runtime]);
    const one = verdict(r.routing, "p-shut", "do", mgmt, false, "c1/acct-kiro");
    const two = verdict(r.routing, "p-shut", "do", mgmt, false, "c1/acct-kiro2");
    // Each account its own listener, putting its own key in with overwrite, and no rule letting anything through bare.
    expect(one).toMatch(/^inspect-management-eu-central-1-kiro-dev/);
    expect(new Set([one, two]).size).toBe(2);
    const filters = (name: string | null) => listenerOf(r.files, name).filter_chains[0].filters[0].typed_config.http_filters as any[];
    const injecting = filters(one).filter((f) => f.name === "envoy.filters.http.credential_injector");
    expect(injecting).toHaveLength(1);
    expect(injecting[0].typed_config.overwrite).toBe(true);
    expect(injecting[0].typed_config.credential.typed_config.header).toBe("authorization");
    expect(JSON.stringify(injecting)).toContain("cred-c1-kiro-slot\"");
    expect(JSON.stringify(listenerOf(r.files, one))).not.toContain("c1-kiro2-slot");
    // No route turns the injector off, as a bare rule's does.
    expect(JSON.stringify(listenerOf(r.files, one))).not.toContain('"disabled":true');
    expect(verdict(r.routing, "p-shut", "do", runtime, false, "c1/acct-kiro")).toMatch(/^inspect-runtime-eu-central-1-kiro-dev/);
    // An account whose key hasn't synced waits.
    expect(verdict(r.routing, "p-shut", "do", mgmt, false, "c1/acct-unsynced")).toBe("pending");
    // Another account's token, one naming none, and the product whose own list names the host: all refused.
    expect(verdict(r.routing, "p-shut", "do", mgmt, false, "c1/acct-api")).toBeNull();
    expect(verdict(r.routing, "p-left", "do", mgmt)).toBeNull();
    expect(verdict(r.routing, "p-left", "do", mgmt, false, "c1/acct-api")).toBeNull();
    expect(verdict(r.routing, "p-open", "do", mgmt, true, "c1/acct-api")).toBeNull();
    // Research on the Kiro account meets both its hosts through that account's slot alone (AFK-7049), never another's
    // and never with no account, and the research variant's openness lets no other Kiro host through either.
    expect(verdict(r.routing, "p-open", "research", mgmt, true, "c1/acct-kiro")).toBe(one);
    expect(verdict(r.routing, "p-open", "research", runtime, true, "c1/acct-kiro")).toMatch(/^inspect-runtime-eu-central-1-kiro-dev/);
    expect(verdict(r.routing, "p-open", "research", mgmt, true, "c1/acct-kiro2")).toBe(two);
    expect(verdict(r.routing, "p-open", "research", mgmt, true)).toBeNull();
    expect(verdict(r.routing, "p-open", "research", mgmt, true, "c1/acct-api")).toBeNull();
    // Any other host a Kiro slot names stays a session's: research meets only the two APIs.
    const app = "app.kiro.dev:443";
    const more = { ...r.routing, kiro: [...r.routing.kiro!, app], accounts: { ...r.routing.accounts, "c1/acct-kiro": { ...r.routing.accounts!["c1/acct-kiro"], [app]: "inspect-app" } } };
    expect(verdict(more, "p-shut", "do", app, false, "c1/acct-kiro")).toBe("inspect-app");
    expect(verdict(more, "p-open", "research", app, true, "c1/acct-kiro")).toBeNull();
    // An eval and unreviewed code are refused it, naming the Kiro account or not (the plan's decision 12).
    for (const job of ["eval", "check", "build", "environment"]) expect(verdict(r.routing, "p-open", job, mgmt, true, "c1/acct-kiro")).toBeNull();
    // The Lua carries the set, and checks it before any variant's verdict.
    const proxy = lds(r.files).find((l) => l.name === "proxy");
    const lua = proxy.filter_chains[0].filters[0].typed_config.http_filters[0].typed_config.default_source_code.inline_string as string;
    expect(lua).toContain(`local KIRO = {["${mgmt}"]=true,["${runtime}"]=true}`);
    expect(lua).toContain("if not slot or job == EVAL or UNREVIEWED[job] then return nil end");
    expect(lua).toContain('if job == "research" and not (key:find("^management%.") or key:find("^runtime%.")) then return nil end');
    expect(lua.indexOf("KIRO[key]")).toBeLessThan(lua.indexOf("local by = PLANS[product]"));
    // No Kiro slot: no set, and the leftover product entry is the product's as before.
    const none = rendered(orders(), certs);
    expect(none.routing.kiro).toBeUndefined();
  });

  it("sends a Kiro engine's two OTLP requests on to its account's own collector, with its key put in, and nothing else (AFK-7065)", () => {
    const kiro = (account: string, region: string, credential: string, telemetry = true) => ({
      account,
      entries: ["management", "runtime"].map((api) => ({ host: `${api}.${region}.kiro.dev`, mode: "inspect" as const, inject: [{ header: "authorization", credential }] })),
      ...(telemetry ? { telemetry: { host: `telemetry.${region}.kiro.dev`, credential } } : {}),
    });
    const o = orders();
    o.clients[0].kiro = [
      kiro("acct-kiro", "eu-central-1", "c1-kiro-slot"),
      kiro("acct-us", "us-east-1", "c1-kiro-us"),
      kiro("acct-same", "eu-central-1", "c1-kiro-same"),
      kiro("acct-none", "ap-south-1", "c1-kiro-none", false),
      kiro("acct-unsynced", "eu-central-1", "c1-kiro-unsynced"),
    ];
    const r = rendered(o, ["httpbin.org"], ["c1-claude", "c1-p-ops-token", "c1-kiro-slot", "c1-kiro-us", "c1-kiro-same", "c1-kiro-none"]);
    const front = lds(r.files).find((l) => l.name === "telemetry");
    expect(front.address.socket_address.port_value).toBe(GATEWAY.telemetryPort);
    expect(GATEWAY.telemetryPort).toBe(4318);
    const hcmOf = (l: any) => l.filter_chains[0].filters[0].typed_config;
    // The token check reads the bearer as the model listener does, refusing an eval's and an account with no route here.
    const lua = hcmOf(front).http_filters[0].typed_config.default_source_code.inline_string as string;
    expect(lua).toContain("local MODEL = true");
    expect(lua).toContain("local TELEMETRY = true");
    expect(lua).toContain('local SLOTS = {["c1/acct-kiro"]=true,["c1/acct-us"]=true,["c1/acct-same"]=true}');
    expect(lua).toContain("if TELEMETRY and id.job == EVAL then");
    expect(lua).toContain('hd:remove("authorization")');
    // Only a POST to either path, for the account its token names, goes on; anything else is 403.
    const routes = hcmOf(front).route_config.virtual_hosts[0].routes as any[];
    expect(routes.filter((x) => x.route).map((x) => [x.match.path, x.match.headers.map((h: any) => `${h.name}=${h.string_match.exact}`).join(" "), x.route.cluster])).toEqual([
      ["/v1/metrics", "x-afk-client=c1 x-afk-account=acct-kiro :method=POST", "kiro-telemetry-c1-acct-kiro"],
      ["/v1/traces", "x-afk-client=c1 x-afk-account=acct-kiro :method=POST", "kiro-telemetry-c1-acct-kiro"],
      ["/v1/metrics", "x-afk-client=c1 x-afk-account=acct-us :method=POST", "kiro-telemetry-c1-acct-us"],
      ["/v1/traces", "x-afk-client=c1 x-afk-account=acct-us :method=POST", "kiro-telemetry-c1-acct-us"],
      ["/v1/metrics", "x-afk-client=c1 x-afk-account=acct-same :method=POST", "kiro-telemetry-c1-acct-same"],
      ["/v1/traces", "x-afk-client=c1 x-afk-account=acct-same :method=POST", "kiro-telemetry-c1-acct-same"],
    ]);
    expect(routes.at(-1)).toMatchObject({ match: { prefix: "/" }, direct_response: { status: 403 } });
    // Each account's listener puts its own key in with overwrite, marks it an API key, and sends to its region's collector alone.
    const own = lds(r.files).find((l) => l.name === "kiro-telemetry-c1-acct-kiro");
    const filters = hcmOf(own).http_filters as any[];
    expect(filters.map((f) => f.name)).toEqual(["envoy.filters.http.credential_injector", "envoy.filters.http.router"]);
    expect(filters[0].typed_config.overwrite).toBe(true);
    expect(filters[0].typed_config.credential.typed_config.header).toBe("authorization");
    expect(JSON.stringify(own)).toContain('"cred-c1-kiro-slot"');
    expect(JSON.stringify(own)).not.toContain("c1-kiro-us");
    const vh = hcmOf(own).route_config.virtual_hosts[0];
    expect(vh.request_headers_to_add).toEqual([{ header: { key: "x-kiro-token-type", value: "API_KEY" }, append_action: "OVERWRITE_IF_EXISTS_OR_ADD" }]);
    expect(vh.routes).toEqual([{ match: { prefix: "/" }, route: { cluster: "up-kiro-telemetry-telemetry-eu-central-1-kiro-dev", timeout: "30s", auto_host_rewrite: true } }]);
    expect(hcmOf(lds(r.files).find((l) => l.name === "kiro-telemetry-c1-acct-us")).route_config.virtual_hosts[0].routes[0].route.cluster).toBe("up-kiro-telemetry-telemetry-us-east-1-kiro-dev");
    // One upstream per collector, its TLS checked against that exact name.
    const ups = cds(r.files).filter((c) => c.name.startsWith("up-kiro-telemetry-"));
    expect(ups.map((c) => c.name)).toEqual(["up-kiro-telemetry-telemetry-eu-central-1-kiro-dev", "up-kiro-telemetry-telemetry-us-east-1-kiro-dev"]);
    expect(ups[0].transport_socket.typed_config.sni).toBe("telemetry.eu-central-1.kiro.dev");
    expect(ups[0].transport_socket.typed_config.common_tls_context.validation_context.match_typed_subject_alt_names).toEqual([{ san_type: "DNS", matcher: { exact: "telemetry.eu-central-1.kiro.dev" } }]);
    // An account with no collector gets no route; one whose key hasn't synced waits, said as short.
    expect(lds(r.files).some((l) => l.name === "kiro-telemetry-c1-acct-none")).toBe(false);
    expect(lds(r.files).some((l) => l.name === "kiro-telemetry-c1-acct-unsynced")).toBe(false);
    expect(r.short).toContainEqual({ credential: "c1-kiro-unsynced", client: "c1", account: "acct-unsynced" });
    // The proxy never meets the collector: it is no host of the routing's, and stays refused there.
    expect(JSON.stringify(r.routing)).not.toContain("telemetry.");
    // No Kiro account: the listener stands, and refuses everything.
    const none = lds(files(orders())).find((l) => l.name === "telemetry");
    expect(hcmOf(none).route_config.virtual_hosts[0].routes).toHaveLength(1);
  });

  it("passes a Kiro account's cloud config on app.kiro.dev, its two posts alone, to a session's token naming the account (AFK-7095)", () => {
    const app = "app.kiro.dev:443";
    const o = orders();
    const c = o.clients[0];
    c.kiro = [{ account: "acct-kiro", entries: kiroEntries("eu-central-1", "c1-kiro-slot") }];
    const certs = ["httpbin.org", "management.eu-central-1.kiro.dev", "runtime.eu-central-1.kiro.dev", "app.kiro.dev"];
    const r = rendered(o, certs, ["c1-claude", "c1-p-ops-token", "c1-kiro-slot"]);
    expect(r.routing.kiro).toEqual([app, "management.eu-central-1.kiro.dev:443", "runtime.eu-central-1.kiro.dev:443"]);
    expect(r.inspectedHosts).toContain("app.kiro.dev");
    const one = verdict(r.routing, "p-shut", "do", app, false, "c1/acct-kiro");
    expect(one).toMatch(/^inspect-app-kiro-dev/);
    // A session's only: research, an eval and unreviewed code are refused it, as a token naming no account or another.
    for (const job of ["research", "eval", "check", "build", "environment"]) expect(verdict(r.routing, "p-open", job, app, true, "c1/acct-kiro")).toBeNull();
    expect(verdict(r.routing, "p-shut", "do", app)).toBeNull();
    expect(verdict(r.routing, "p-shut", "do", app, false, "c1/acct-other")).toBeNull();
    // Its listener puts the account's key in with overwrite, and routes POST on the two cloud-config operations alone.
    const listener = listenerOf(r.files, one);
    const filters = listener.filter_chains[0].filters[0].typed_config.http_filters as any[];
    const injecting = filters.filter((f) => f.name === "envoy.filters.http.credential_injector");
    expect(injecting).toHaveLength(1);
    expect(injecting[0].typed_config.overwrite).toBe(true);
    expect(JSON.stringify(injecting)).toContain("cred-c1-kiro-slot\"");
    const routes = listener.filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].routes as any[];
    expect(routes).toHaveLength(2);
    expect(routes[0].match).toEqual({ safe_regex: { regex: KIRO_CLOUD_CONFIG_PATH }, headers: [{ name: ":method", string_match: { safe_regex: { regex: "POST" } } }] });
    expect(routes[0].route).toBeDefined();
    expect(routes[1].match).toEqual({ prefix: "/" });
    expect(routes[1].direct_response.status).toBe(403);
    const allowed = new RegExp(KIRO_CLOUD_CONFIG_PATH);
    expect(allowed.test("/service/KiroWebBearerService/operation/GetResolvedConfigManifest")).toBe(true);
    expect(allowed.test("/service/KiroWebBearerService/operation/GetResolvedConfigContents")).toBe(true);
    for (const other of ["/service/KiroWebBearerService/operation/ListMemoryChanges", "/service/KiroWebBearerService/operation/PutMemory", "/service/KiroWebBearerService/operation/GetUserSettings", "/service/KiroWebBearerService/operation/GetResolvedConfigManifestX", "/x/service/KiroWebBearerService/operation/GetResolvedConfigManifest", "/"]) {
      expect(allowed.test(other), other).toBe(false);
    }
  });

  it("refuses a token naming an account nothing on a host no client's Claude slot signs (AFK-3059)", () => {
    const o = orders();
    o.clients[0].bedrock = [];
    o.clients[0].slot = "c1-claude";
    const r = rendered(o);
    // httpbin's listeners sign nothing of Claude's, so an account's token meets its product's verdict as ever.
    expect(r.routing.claude).toBeUndefined();
    expect(verdict(r.routing, "p-shut", "ops_manager", "httpbin.org:443", false, "c1/acct-a")).toBe(verdict(r.routing, "p-shut", "ops_manager", "httpbin.org:443"));
  });

  it("checks tokens in Lua against the hub's key, with revocations by time and the open products", () => {
    const lua = tokenLua(orders(), false);
    expect(lua).toContain(spkiHex(pub));
    expect(lua).not.toContain("REVOKED_DIGEST");
    expect(lua).toContain('["p-open"]=true');
    expect(lua).not.toContain('["p-shut"]=true');
    expect(lua).toContain("pcall(identity");
  });

  it("keeps an enforced product shut though its research variant is open (AFK-1432)", () => {
    const base = orders();
    const withResearch = {
      ...base,
      clients: base.clients.map((c) => ({ ...c, products: [...c.products, { id: "p-shut", job: "research", open: true, entries: [] }] })),
    };
    const lua = tokenLua(withResearch, false);
    expect(lua).toContain('["p-open"]=true');
    expect(lua).not.toContain('["p-shut"]=true');
    expect(lua).toContain('id.job == "research"');
  });

  it("refuses every request while the kill switch is engaged, and every token issued before its last act (AFK-1062)", () => {
    const off = tokenLua(orders(), false);
    expect(off).toContain("local REVOKED_BEFORE = 0");
    expect(off).toContain("local STOPPED = false");
    const on = tokenLua({ ...orders(), stopped: true, revokedBefore: 1_800_000_000 }, true);
    expect(on).toContain("local REVOKED_BEFORE = 1800000000");
    expect(on).toContain("local STOPPED = true");
    // Checked before any token, so even a valid one is refused, and in the cached path too.
    expect(on.indexOf("if STOPPED then")).toBeLessThan(on.indexOf("pcall(identity"));
    expect(on).toContain("hit.iat > REVOKED_BEFORE");
    expect(on).toContain("iat <= REVOKED_BEFORE then return nil");
  });

  it("reads the revocations from their own file while it runs, and refuses every token while it is missing or malformed (AFK-6321, AFK-7170)", () => {
    const o = orders({ revoked: { "0f7c0b1e-1111-4222-8333-000000000001": 1_762_000_000, "s-old": 1_762_000_500 } });
    const { text, digest } = revokedFile(o.revoked);
    expect(text).toBe(`${digest} ${(1_762_000_000).toString(36)}\n${revokedKey("0f7c0b1e-1111-4222-8333-000000000001")}00000${revokedKey("s-old")}${(500).toString(36).padStart(5, "0")}\n`);
    expect(revokedKey("0f7c0b1e-1111-4222-8333-000000000001")).toBe("0f7c0b1e11114222");
    expect(revokedKey("s-old")).toBe("sold------------");
    // An eval's (AFK-7672): `~` and the first 15 of its session's, a key no session's id makes.
    expect(revokedKey("eval:0f7c0b1e-1111-4222-8333-000000000001")).toBe("~0f7c0b1e1111422");
    expect(revokedKey("eval:s-old")).toBe("~sold-----------");
    expect(revokedFile({ "eval:s-old": 500, "s-old": 400 }).text.split("\n")[1]).toBe(`sold------------00000~sold-----------${(100).toString(36).padStart(5, "0")}`);
    for (const model of [false, true]) {
      const lua = tokenLua(o, model);
      // Nothing of the file is in the Lua, its digest included, so a new revocation changes no listener.
      expect(lua).not.toContain(digest);
      // Its own ConfigMap's first (AFK-7821), and the copy beside the config for a replica that mounts none.
      expect(lua).toContain(`local REVOKED_FILE = "/etc/afk/revoked/${REVOKED_FILE}"`);
      expect(lua).toContain(`local REVOKED_IN_CONFIG = "/etc/afk/config/${REVOKED_FILE}"`);
      expect(lua).toContain(`io.open(REVOKED_FILE, "r") or io.open(REVOKED_IN_CONFIG, "r")`);
      expect(lua).not.toContain("0f7c0b1e");
      // Read again at every check, before the cache is, and refused while it isn't good, so no token checked under an older file passes either.
      expect(lua.indexOf("revocations()\n")).toBeLessThan(lua.indexOf("if not REVOKED_OK then"));
      expect(lua.indexOf("if not REVOKED_OK then")).toBeLessThan(lua.indexOf("local hit = cache[token]"));
    }
    const { files, revoked, generation } = renderGateway(o, new Set(), new Set());
    expect(revoked).toBe(text);
    // Never in the config, nor its generation: a new revocation changes no file of afk-gateway.
    expect(files[REVOKED_FILE]).toBeUndefined();
    const more = renderGateway({ ...o, revoked: { ...o.revoked, "s-new": 1_762_001_000 } }, new Set(), new Set());
    expect(more.revoked).not.toBe(text);
    expect(more.files).toEqual(files);
    expect(more.generation).toBe(generation);
    // Sessions sharing a key keep the later revocation, and one older than the span is moved up to its start: both only refuse more.
    const shared = revokedFile({ "abcd-ef01-2345-6789-aaaa": 300, "abcdef0123456789-bbbb": 400, old: 100, newest: 100 + 36 ** 5 + 50 });
    const [head, body] = shared.text.split("\n");
    const base = parseInt(head.split(" ")[1], 36);
    const read = Object.fromEntries(body.match(/.{21}/g)!.map((e) => [e.slice(0, 16), base + parseInt(e.slice(16), 36)]));
    expect(read["abcdef0123456789"]).toBe(400);
    expect(read[revokedKey("old")]).toBe(base);
    expect(base).toBeGreaterThan(100);
    expect(read[revokedKey("newest")]).toBe(100 + 36 ** 5 + 50);
  });

  it("leaves every listener as it was while sessions start and end, the proxy's included (AFK-7170, AFK-8921)", () => {
    // Envoy cuts every stream still open on a listener it replaces once its drain ends, so what changes with each session stays out of them.
    const copy = { host: "do-copy-abc1234-12ab-afk.envs.example.com", mode: "inspect" as const, inject: [{ header: "authorization", credential: "c1-p-env-copy" }] };
    const before = orders();
    const after = orders({
      revoked: { ...before.revoked, "0f7c0b1e-1111-4222-8333-000000000002": 1_762_001_000 },
      clients: before.clients.map((c) => ({
        ...c,
        products: [
          ...c.products,
          // A session of its own variant, holding a copy and a tunnelled host none of the others name.
          { id: "p-shut", session: "0f7c0b1e-1111-4222-8333-000000000003", open: false, entries: [...c.products[1].entries, copy, { host: "example.org", mode: "tunnel" }] },
        ],
      })),
    });
    const certified = ["httpbin.org", copy.host];
    const held = ["c1-claude", "c1-p-ops-token", "c1-p-env-copy"];
    const listener = (f: Record<string, string>, name: string) => JSON.stringify(lds(f).find((l) => l.name === name));
    const [a, b] = [files(before, certified, held), files(after, certified, held)];
    // A session's end alone changes no file of the config at all (AFK-7821): its revocation is in its own ConfigMap.
    expect(files({ ...before, revoked: after.revoked }, certified, held)).toEqual(a);
    // A session's own variant starting and ending leaves every listener but its own copy's inspecting one byte for byte as it was.
    const names = (f: Record<string, string>) => lds(f).map((l) => l.name as string).filter((n) => n !== "generation");
    const added = names(b).filter((n) => !names(a).includes(n));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatch(/^inspect-do-copy/);
    for (const name of names(a)) expect(listener(b, name)).toBe(listener(a, name));
    for (const name of ["proxy", "model", "telemetry", "model-c1"]) expect(names(a)).toContain(name);
    // What changes is the proxy's routes, which it reads by RDS, and its sessions' file, which its Lua reads.
    expect(b[PROXY_ROUTES]).not.toBe(a[PROXY_ROUTES]);
    expect(proxyRoutes(b).find((v) => v.domains.includes("example.org:443"))).toBeDefined();
    expect(b[SESSIONS_FILE]).not.toBe(a[SESSIONS_FILE]);
    expect(b[SESSIONS_FILE]).toContain('["@0f7c0b1e-1111-4222-8333-000000000003"]');
    expect(lds(b).find((l) => l.name === "proxy").filter_chains[0].filters[0].typed_config.rds).toEqual({
      route_config_name: "proxy",
      config_source: { path_config_source: { path: `${GATEWAY.config}/${PROXY_ROUTES}`, watched_directory: { path: GATEWAY.config } }, resource_api_version: "V3" },
    });
    expect(lds(b).find((l) => l.name === "proxy").filter_chains[0].filters[0].typed_config.route_config).toBeUndefined();
  });

  it("writes the sessions' own variants in a file of their own, on the Lua's tables, and the Lua reads it as it reads the revocations (AFK-8921)", () => {
    const o = orders();
    o.clients[0].products.push({ id: "p-shut", session: "s-holder", open: false, entries: [...o.clients[0].products[1].entries, { host: "example.org", mode: "tunnel" }] });
    const { files: f, routing: r } = rendered(o);
    const text = f[SESSIONS_FILE];
    expect(text).toBe(sessionsFile(r));
    // A first line naming the body's digest, then Lua returning the variants by product and session.
    const [head, ...rest] = text.split("\n");
    expect(head).toMatch(/^-- [0-9a-f]{16}$/);
    expect(head.slice(3)).toBe(createHash("sha256").update(rest.join("\n").replace(/\n$/, "")).digest("hex").slice(0, 16));
    expect(rest[0]).toBe("local OWN = ...");
    expect(text).toContain('return {["p-shut"]={["@s-holder"]={open=false,job=false,own=S[1]}}}');
    // Its table is written on the Lua's own, so only what the session adds is in it.
    expect(text).toMatch(/S\[1\] = \{d=\{\["example\.org:443"\]="sni"\},p=OWN\[\d+\]\}/);
    // The proxy's Lua carries no session's variant, and none at all with no session holding one.
    const lua = tokenLua(o, false, [], r);
    expect(lua).not.toContain("s-holder");
    expect(lua).toBe(tokenLua(orders(), false, [], rendered(orders()).routing));
    expect(sessionsFile(rendered(orders()).routing)).toMatch(/\nreturn \{\}\n$/);
    // Read at every verdict, refusing while the file is missing or malformed, and run with nothing but the tables in reach.
    expect(lua).toContain(`local SESSIONS_FILE = "${GATEWAY.config}/${SESSIONS_FILE}"`);
    expect(lua.indexOf("local function verdict(")).toBeLessThan(lua.indexOf("  sessions()\n  if not SESSIONS_OK then\n    h:logErr"));
    expect(lua).toContain("setfenv(chunk, {})");
    expect(lua).toContain('head:match("^%-%- %x+$")');
    expect(tokenLua(o, true)).not.toContain("SESSIONS_FILE");
  });

  it("mounts the config and the revocations each whole, never by subPath, so kubelet swaps each ConfigMap's files together (AFK-6321, AFK-7821)", () => {
    for (const file of ["../deploy/cell/chart/templates/gateway.yaml", "../deploy/integration/chart/templates/gateway.yaml"]) {
      const chart = readFileSync(path.join(__dirname, file), "utf8");
      const mounts = (at: string) => chart.split("\n").filter((l) => l.includes(`mountPath: ${at}`));
      expect(mounts(GATEWAY.config)).toEqual(["            - { name: config, mountPath: /etc/afk/config, readOnly: true }"]);
      expect(mounts(GATEWAY.revoked)).toEqual(["            - { name: revoked, mountPath: /etc/afk/revoked, readOnly: true }"]);
      // Each volume is the whole of its ConfigMap: no subPath anywhere in the gateway's pod, and no items picking keys.
      expect(chart).not.toMatch(/subPath/);
      expect(chart).toMatch(/- name: config\n\s+configMap: \{ name: afk-gateway \}\n/);
      // Never optional: a replica is never Running without its revocations, which would refuse every token.
      expect(chart).toMatch(new RegExp(`- name: revoked\\n\\s+configMap: \\{ name: ${REVOKED_CONFIGMAP} \\}\\n`));
    }
  });

  it("lets a product's entry stand in for the base list's, and never inspects a wildcard", () => {
    const m = effectiveEntries([{ host: "api.github.com", mode: "tunnel" }], [{ host: "api.github.com", mode: "inspect" }, { host: "*.example.com", mode: "inspect" }]);
    expect(m.get("api.github.com:443")?.mode).toBe("inspect");
    expect(m.has("*.example.com:443")).toBe(false);
  });
});

/** Whether a listener's routes, matched as Envoy matches them (first match, a path regex against the path without its query), let a request through. */
function passes(routes: any[], method: string, path: string): boolean {
  const full = (re: string, v: string) => new RegExp(`^(?:${re})$`).test(v);
  const hit = routes.find((r) => {
    if (r.match.safe_regex && !full(r.match.safe_regex.regex, path.split("?")[0])) return false;
    if (r.match.prefix && !path.startsWith(r.match.prefix)) return false;
    return (r.match.headers ?? []).every((h: any) => h.name !== ":method" || full(h.string_match.safe_regex.regex, method));
  });
  return !!hit?.route;
}

describe("the gateway's bounds, from its pod's memory limit (AFK-8988)", () => {
  it("caches a sixteenth of the pod in hosts, never fewer than Envoy's 1,024, and holds a sixteenth of it of a sign-in's or a signed request", () => {
    expect(GATEWAY_MEMORY_DEFAULT).toBe(512 * 1024 ** 2);
    expect(gatewaySizes()).toEqual({ maxHosts: 16_384, signInBufferBytes: 32 * 1024 ** 2, signedBufferBytes: 32 * 1024 ** 2 });
    expect(gatewaySizes(1024 ** 3)).toEqual({ maxHosts: 32_768, signInBufferBytes: 64 * 1024 ** 2, signedBufferBytes: 64 * 1024 ** 2 });
    expect(gatewaySizes(16 * 1024 ** 2).maxHosts).toBe(1024);
  });

  it("renders the forward proxy's cache from the limit it is given, and answers a full cache in words", () => {
    const r = renderGateway(orders(), new Set(["httpbin.org"]), new Set(["c1-claude", "c1-p-ops-token"]), [], null, false, 1024 ** 3);
    const dfp = (JSON.parse(r.files["cds.yaml"]).resources as any[]).find((c) => c.name === "dfp");
    expect(dfp.cluster_type.typed_config.dns_cache_config.max_hosts).toBe(32_768);
    const proxy = (JSON.parse(r.files["lds.yaml"]).resources as any[]).find((l) => l.name === "proxy").filter_chains[0].filters[0].typed_config;
    expect(proxy.http_filters.find((f: any) => f.name === "envoy.filters.http.dynamic_forward_proxy").typed_config.dns_cache_config.max_hosts).toBe(32_768);
    expect(proxy.local_reply_config.mappers).toEqual([
      expect.objectContaining({
        filter: { extension_filter: expect.objectContaining({ typed_config: expect.objectContaining({ expression: "response.code_details == 'dns_cache_overflow'" }) }) },
        body: { inline_string: hostsFullWords(32_768) },
      }),
    ]);
    expect(hostsFullWords(32_768)).toContain("32768 hosts at once");
  });

  it("nears the pod's limit by its own cgroup, resetting the heaviest streams then holding connections, and counts no connections", () => {
    const om = JSON.parse(renderGateway(orders(), new Set(), new Set(), [], null, false, 1024 ** 3).files["envoy.yaml"]).overload_manager;
    expect(om.resource_monitors).toEqual([
      { name: "envoy.resource_monitors.cgroup_memory", typed_config: { "@type": "type.googleapis.com/envoy.extensions.resource_monitors.cgroup_memory.v3.CgroupMemoryConfig", max_memory_bytes: String(1024 ** 3) } },
    ]);
    expect(om.actions.map((a: any) => [a.name, a.triggers[0]])).toEqual([
      ["envoy.overload_actions.reset_high_memory_stream", { name: "envoy.resource_monitors.cgroup_memory", scaled: { scaling_threshold: 0.85, saturation_threshold: 0.95 } }],
      ["envoy.overload_actions.stop_accepting_connections", { name: "envoy.resource_monitors.cgroup_memory", threshold: { value: 0.95 } }],
    ]);
    expect(om.buffer_factory_config).toEqual({ minimum_account_to_track_power_of_two: 20 });
  });

  it("reads the limit the chart hands the agent, and the chart's default where it hands none", () => {
    const env = { CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://machines.example", HUB_JOIN: "https://join.example", CELL_ZOT_HOST: "zot.example", CELL_CLIENT_ROLE: "r" };
    expect(readConfig({ ...env, CELL_GATEWAY_MEMORY: "1Gi" }).gatewayMemory).toBe(1024 ** 3);
    expect(readConfig(env).gatewayMemory).toBe(GATEWAY_MEMORY_DEFAULT);
  });
});

describe("the base list's writable hosts (AFK-1561)", () => {
  const ordersOf = (open: boolean) =>
    orders({ base: BASE_LIST, clients: [{ id: "c1", model: { header: "x-api-key", credential: "c1-claude" }, products: [openVariant({ id: "p1", open, entries: [] })] }] });
  const inspected = BASE_LIST.filter((e) => e.mode === "inspect").map((e) => e.host);
  const render = (open: boolean) => files(ordersOf(open), inspected);
  const routingOf = (open: boolean) => renderGateway(ordersOf(open), new Set(inspected), new Set(["c1-claude"])).routing;
  const baseRoutes = (host: string) => {
    const chain = listenerOf(render(false), routingOf(false).base[`${host}:443`]).filter_chains.find((c: any) => c.filter_chain_match.server_names.includes(host));
    return chain.filters[0].typed_config.route_config.virtual_hosts.find((v: any) => v.name === host).routes as any[];
  };

  it("lets an enforced product clone and fetch from GitHub, never push", () => {
    const gh = baseRoutes("github.com");
    expect(passes(gh, "GET", "/acme/shop.git/info/refs?service=git-upload-pack")).toBe(true);
    expect(passes(gh, "POST", "/acme/shop.git/git-upload-pack")).toBe(true);
    expect(passes(gh, "POST", "/attacker/loot.git/git-receive-pack")).toBe(false);
    expect(passes(gh, "POST", "/session")).toBe(false);
    for (const host of ["api.github.com", "codeload.github.com", "ghcr.io"]) {
      const r = baseRoutes(host);
      expect(passes(r, "GET", "/repos/acme/shop")).toBe(true);
      expect(passes(r, "HEAD", "/v2/acme/shop/manifests/1")).toBe(true);
      for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(passes(r, m, "/v2/attacker/loot/blobs/uploads/")).toBe(false);
    }
    expect(passes(baseRoutes("api.github.com"), "POST", "/graphql")).toBe(false);
    expect(passes(baseRoutes("api.github.com"), "POST", "/gists")).toBe(false);
  });

  it("installs from the registries and never publishes to them", () => {
    const npm = baseRoutes("registry.npmjs.org");
    expect(passes(npm, "GET", "/left-pad")).toBe(true);
    expect(passes(npm, "POST", "/-/npm/v1/security/advisories/bulk")).toBe(true);
    expect(passes(npm, "POST", "/-/npm/v1/security/audits/quick")).toBe(true);
    expect(passes(npm, "PUT", "/attacker-loot")).toBe(false);
    expect(passes(baseRoutes("crates.io"), "PUT", "/api/v1/crates/new")).toBe(false);
    expect(passes(baseRoutes("rubygems.org"), "POST", "/api/v1/gems")).toBe(false);
    for (const host of ["registry-1.docker.io", "quay.io"]) expect(passes(baseRoutes(host), "PUT", "/v2/attacker/loot/manifests/latest")).toBe(false);
    expect(passes(baseRoutes("semgrep.dev"), "GET", "/c/p/default")).toBe(true);
    expect(passes(baseRoutes("semgrep.dev"), "POST", "/api/agent/scans")).toBe(false);
  });

  it("leaves Anthropic's API to the model listener, and the hosts a sign-in of one's own writes to off the list", () => {
    const hosts = BASE_LIST.map((e) => e.host);
    for (const host of ["api.anthropic.com", "claude.ai", "console.anthropic.com", "platform.claude.com", "sentry.io"]) {
      expect(hosts).not.toContain(host);
      // An enforced product meets the catch-all's refusal there.
      expect(proxyRoutes(render(false)).some((v) => v.domains.includes(`${host}:443`))).toBe(false);
    }
    const any = proxyRoutes(render(false)).at(-1);
    expect(any.routes.at(-1).direct_response.status).toBe(403);
    // The model listener still reaches api.anthropic.com with the client's own key.
    expect(cds(render(false)).some((c) => c.name === "up-model-anthropic")).toBe(true);
  });

  it("shares one listener among base-list hosts the same but for their host, each with its own certificate, Host and upstream, the Host held to the SNI (AFK-13747)", () => {
    const f = render(false);
    const reads = BASE_LIST.filter((e) => e.mode === "inspect" && JSON.stringify({ ...e, host: "" }) === JSON.stringify({ host: "", mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }] })).map((e) => e.host);
    expect(reads).toEqual(expect.arrayContaining(["pypi.org", "mcr.microsoft.com", "westeurope.data.mcr.microsoft.com", "osv-vulnerabilities.storage.googleapis.com"]));
    const names = new Set(reads.map((h) => routingOf(false).base[`${h}:443`]));
    expect(names.size).toBe(1);
    const l = listenerOf(f, [...names][0]);
    expect(l.filter_chains).toHaveLength(1);
    const [chain] = l.filter_chains;
    expect([...chain.filter_chain_match.server_names].sort()).toEqual([...reads].sort());
    expect(chain.transport_socket.typed_config.common_tls_context.tls_certificate_sds_secret_configs.map((c: any) => c.name).sort()).toEqual(reads.map((h) => `cert-${certKey(h)}`).sort());
    const hcm = chain.filters[0].typed_config;
    const vhosts = hcm.route_config.virtual_hosts as any[];
    expect(vhosts.map((v) => v.name)).toEqual([...reads, "other-authority"]);
    expect(vhosts.at(-1).domains).toEqual(["*"]);
    const ups = vhosts.slice(0, -1).map((v) => v.routes[0].route.cluster);
    expect(new Set(ups).size).toBe(reads.length);
    for (const [i, h] of reads.entries()) {
      expect(vhosts[i].domains).toEqual([h, `${h}:443`]);
      expect(cds(f).find((c) => c.name === ups[i]).transport_socket.typed_config.sni).toBe(h);
    }
    // The RBAC filter first: the SNI is the CONNECT's host, and the Host one of the listener's hosts bare or on 443 with that SNI.
    const rbac = hcm.http_filters[0];
    expect(rbac.name).toBe("envoy.filters.http.rbac");
    const own = rbac.typed_config.rules.policies.own;
    expect(Object.keys(rbac.typed_config.rules.policies)).toEqual(["own"]);
    expect(JSON.stringify(own.condition)).toContain("afk.sni");
    expect(own.permissions.map((p: any) => p.and_rules.rules[0].requested_server_name.exact)).toEqual(reads);
    expect(own.permissions[0].and_rules.rules[1].or_rules.rules.map((r: any) => r.header.string_match.exact)).toEqual([reads[0], `${reads[0]}:443`]);
    expect(JSON.stringify(hcm.local_reply_config)).toContain("deny-authority.txt");
    // One internal cluster for the listener.
    expect(cds(f).filter((c) => c.name === l.name)).toHaveLength(1);
  });

  it("keeps a product's own host on a listener of its own, though its entry is a base-list host's but for the host (AFK-13747)", () => {
    const own = { host: "files.acme.example", mode: "inspect" as const, rules: [{ methods: ["GET", "HEAD"] }] };
    const o = orders({ base: BASE_LIST, clients: [{ id: "c1", model: null, products: [{ id: "p1", open: false, entries: [own] }] }] });
    const r = renderGateway(o, new Set([...inspected, own.host]), new Set());
    const name = verdict(r.routing, "p1", "do", `${own.host}:443`);
    expect(name).not.toBe(r.routing.base["pypi.org:443"]);
    const l = listenerOf(r.files, name);
    expect(l.filter_chains[0].filter_chain_match.server_names).toEqual([own.host]);
    expect(l.filter_chains[0].filters[0].typed_config.http_filters.map((h: any) => h.name)).not.toContain("envoy.filters.http.rbac");
    // And the base list's shared listener is the same with the product's host or without it.
    expect(listenerOf(r.files, r.routing.base["pypi.org:443"])).toEqual(listenerOf(render(false), routingOf(false).base["pypi.org:443"]));
  });

  it("never shares a Bedrock host's listener, whose meter is its own (AFK-13747)", () => {
    const bedrock = { host: "bedrock-runtime.eu-west-2.amazonaws.com", mode: "inspect" as const, rules: [{ methods: ["GET", "HEAD"] }] };
    const o = orders({ base: [bedrock, ...BASE_LIST], clients: [{ id: "c1", model: null, products: [{ id: "p1", open: false, entries: [] }] }] });
    const r = renderGateway(o, new Set([...inspected, bedrock.host]), new Set());
    expect(r.routing.base[`${bedrock.host}:443`]).not.toBe(r.routing.base["pypi.org:443"]);
    expect(listenerOf(r.files, r.routing.base[`${bedrock.host}:443`]).filter_chains[0].filter_chain_match.server_names).toEqual([bedrock.host]);
  });

  it("tunnels them for a product that isn't enforced, through the SNI listener as any listed tunnel on 443 (AFK-13667)", () => {
    for (const host of inspected) {
      expect(verdict(routingOf(false), "p1", "do", `${host}:443`)).toBe(routingOf(false).base[`${host}:443`]);
      expect(verdict(routingOf(false), "p1", "do", `${host}:443`)).toMatch(/^inspect-/);
      expect(verdict(routingOf(true), "p1", "do", `${host}:443`, true)).toBe("sni");
    }
  });
});

describe("the gateway's request log", () => {
  const line = (o: Record<string, unknown>) =>
    JSON.stringify({ afk: "gateway", layer: "proxy", t: "2026-10-15T10:00:00.000Z", session: "s1", client: "c1", product: "p1", job: "do", host: "x:443", method: "CONNECT", path: null, status: 200, flags: "-", details: "via_upstream", rx: 10, tx: 20, ms: 5, upstream: "1.2.3.4:443", ...o });

  it("reads verdicts from status and details", () => {
    expect(parseLogLine(line({}))?.verdict).toBe("allowed");
    expect(parseLogLine(line({ status: 407, details: "lua_response", session: null }))?.verdict).toBe("no-token");
    expect(parseLogLine(line({ status: 403, details: "direct_response" }))?.verdict).toBe("refused");
    // A 403 the Lua answers itself (the kill switch) is a refusal too (AFK-1384).
    expect(parseLogLine(line({ status: 403, details: "lua_response" }))?.verdict).toBe("refused");
    // An upstream's own 403 is let through: the gateway refused nothing.
    expect(parseLogLine(line({ method: "GET", status: 403, details: "via_upstream" }))?.verdict).toBe("allowed");
    expect(parseLogLine(line({ status: 503, flags: "UF", details: "upstream_reset" }))?.verdict).toBe("failed");
    // A tunnel's own close is not a failure; a request cut off mid-answer is.
    expect(parseLogLine(line({ method: "CONNECT", status: 200, flags: "DC", details: "downstream_remote_disconnect" }))?.verdict).toBe("allowed");
    expect(parseLogLine(line({ method: "GET", status: 200, flags: "DC", details: "downstream_remote_disconnect" }))?.verdict).toBe("failed");
    expect(parseLogLine('[2026] warning: something else')).toBeNull();
    expect(parseLogLine(line({ session: "-" }))?.session).toBeNull();
  });

  it("reads a shared listener's refusal of a Host naming another of its hosts as refused (AFK-13909)", () => {
    // The line Envoy 1.39.4 writes for it, from gateway-authority.envoy.test.ts.
    const envoy =
      '{"account":"-","afk":"gateway","client":"c1","cluster":"up-eastus-data-mcr-microsoft-com-443-156b7b5771","details":"rbac_access_denied_matched_policy[none]","flags":"-","host":"eastus.data.mcr.microsoft.com","job":"do","layer":"inspect","meter":null,"method":"GET","ms":0,"path":"/","product":"p1","rx":0,"session":"s1","sni":"westeurope.data.mcr.microsoft.com","status":403,"t":"2026-12-11T14:12:09.894Z","tx":70,"upstream":null}';
    expect(parseLogLine(envoy)).toMatchObject({ layer: "inspect", host: "eastus.data.mcr.microsoft.com", status: 403, verdict: "refused", details: "rbac_access_denied_matched_policy[none]" });
  });

  it("counts a request's body as what the session sent, and the answer as what it received (AFK-4151)", () => {
    // Envoy counts both on the downstream side, the session's pod: BYTES_RECEIVED
    // is what the session sent the gateway, BYTES_SENT what went back down to it.
    const fmt = lds(files(orders())).flatMap((l: any) => JSON.stringify(l).match(/"rx":"[^"]*","tx":"[^"]*"/g) ?? []);
    expect(fmt.length).toBeGreaterThan(0);
    expect(new Set(fmt)).toEqual(new Set(['"rx":"%BYTES_RECEIVED%","tx":"%BYTES_SENT%"']));
    // A POST carrying 5 MB up, answered with 2 KB, logs the 5 MB as sent.
    const upload = parseLogLine(line({ layer: "inspect", method: "POST", path: "/upload", host: "httpbin.org", rx: 5_000_000, tx: 2_000 }))!;
    expect(upload).toMatchObject({ bytesIn: 5_000_000, bytesOut: 2_000 });
  });

  it("ships only the lines after the last one shipped, each with a ref of its own", () => {
    const text = [
      `2026-10-15T10:00:00.000000001Z ${line({})}`,
      `2026-10-15T10:00:01.000000001Z ${line({ host: "y:443" })}`,
      `2026-10-15T10:00:02.000000001Z [warning] not a request`,
    ].join("\n");
    const out = gatewayLogLines(text, "2026-10-15T10:00:00.000000001Z");
    expect(out.map((l) => l.request.host)).toEqual(["y:443"]);
    expect(out[0].request.ref).toMatch(/^[0-9a-f]{32}$/);
    expect(out[0].ts).toBe("2026-10-15T10:00:01.000000001Z");
  });
});

describe("the gateway's model meter (AFK-5730)", () => {
  const luaOf = (hcm: any) => hcm.http_filters.filter((f: any) => f.name === "envoy.filters.http.lua").map((f: any) => f.typed_config.default_source_code.inline_string as string);

  it("meters on the model listener after the token check, never on the account's inner listener", () => {
    const o = orders();
    o.clients[0].accounts = [{ account: "acct-a", header: "authorization", credential: "c1-claude-accta" }];
    const r = rendered(o, ["httpbin.org"], ["c1-claude", "c1-claude-accta"]);
    const model = lds(r.files).find((l) => l.name === "model").filter_chains[0].filters[0].typed_config;
    const [token, meter] = luaOf(model);
    expect(token).toContain("local function identity(h, token)");
    expect(meter).toContain("local MODEL = true");
    expect(meter).toContain('hd:remove("accept-encoding")');
    expect(meter).toContain("h:bodyChunks()");
    expect(meter).not.toContain("h:body()");
    // The identity it is logged under is the request's own, set before it runs.
    const names = model.http_filters.map((f: any) => f.name);
    expect(names.indexOf("envoy.filters.http.set_filter_state")).toBeLessThan(names.lastIndexOf("envoy.filters.http.lua"));
    for (const inner of ["model-c1", "model-c1-acct-a"]) {
      expect(luaOf(lds(r.files).find((l) => l.name === inner).filter_chains[0].filters[0].typed_config), inner).toEqual([]);
    }
    expect(model.access_log[0].typed_config.log_format.json_format.meter).toBe("%DYNAMIC_METADATA(afk.meter)%");
  });

  it("meters a Bedrock host only where a Claude account's credential signs it", () => {
    const o = orders();
    const bedrock = { host: "bedrock-runtime.eu-west-2.amazonaws.com", mode: "inspect" as const, sigv4: { service: "bedrock", region: "eu-west-2", credential: "c1-bedrock" } };
    o.clients[0].bedrock = [{ account: "a1", entry: bedrock }];
    const r = rendered(o, ["httpbin.org", bedrock.host], ["c1-claude", "c1-p-ops-token", "c1-bedrock"]);
    const inspect = lds(r.files).filter((l) => l.name.startsWith("inspect-"));
    const meters = (l: any) => luaOf(l.filter_chains[0].filters[0].typed_config).filter((x: string) => x.includes("local MODEL = false"));
    expect(inspect.filter((l) => l.name.startsWith("inspect-bedrock")).map((l) => meters(l).length)).toEqual([1]);
    expect(inspect.filter((l) => !l.name.startsWith("inspect-bedrock")).flatMap((l) => meters(l))).toEqual([]);
    expect(meters(inspect.find((l) => l.name.startsWith("inspect-bedrock")))[0]).toContain('if p:match("^/async%-invoke") then return nil end');
  });

  it("reads the meter's counts off a line, and nothing off a line it didn't count", () => {
    const line = (o: Record<string, unknown>) =>
      JSON.stringify({ afk: "gateway", layer: "model-in", t: "2026-11-09T10:00:00.000Z", session: "s1", client: "c1", product: "p1", job: "do", account: "acct-a", host: "gw:8080", method: "POST", path: "/v1/messages", status: 200, flags: "-", details: "via_upstream", rx: 10, tx: 20, ms: 5, ...o });
    const got = parseLogLine(line({ meter: { spend: 1, model: "claude-opus-5-5", asked: "claude-opus-5-5,claude-haiku-4-5", status: 200, input: 10, output: 250, read: 5000, write: 300, w5m: 100, w1h: 200, max: 32000, complete: 1 } }));
    expect(got?.meter).toEqual({
      account: "acct-a",
      model: "claude-opus-5-5",
      askedModels: ["claude-opus-5-5", "claude-haiku-4-5"],
      status: 200,
      inputTokens: 10,
      outputTokens: 250,
      cacheReadTokens: 5000,
      cacheWriteTokens: 300,
      cacheWrite5mTokens: 100,
      cacheWrite1hTokens: 200,
      webSearches: 0,
      maxTokens: 32000,
      fast: null,
      complete: true,
      limits: [],
    });
    // Whether it could run in fast mode, as the listener read it (AFK-7292).
    expect(parseLogLine(line({ meter: { spend: 1, fast: 0 } }))?.meter?.fast).toBe(false);
    expect(parseLogLine(line({ meter: { spend: 1, fast: 1 } }))?.meter?.fast).toBe(true);
    expect(parseLogLine(line({ meter: "-" }))?.meter).toBeUndefined();
    expect(parseLogLine(line({ path: "/v1/models", method: "GET" }))?.meter).toBeUndefined();
    expect(parseLogLine(line({ meter: { spend: 1, input: 3 } }))?.meter).toMatchObject({ inputTokens: 3, maxTokens: null, complete: false, model: null, askedModels: [] });
  });

  it("reads the account's windows off a 200's headers where the limiter ran, and logs them on the line (AFK-6151)", () => {
    const meter = luaOf(lds(rendered(orders(), ["httpbin.org"], ["c1-claude"]).files).find((l) => l.name === "model").filter_chains[0].filters[0].typed_config)[1];
    expect(meter).toContain('if MODEL and m.status == 200 then limits(h:headers(), m) end');
    expect(meter).toContain('if not hd:get("anthropic-ratelimit-unified-status") then return end');
    expect(meter).toContain('"anthropic-ratelimit-unified-" .. w .. "-utilization"');
    expect(meter).toContain('ipairs({ "5h", "7d" })');
    const line = (meter: Record<string, unknown>) =>
      JSON.stringify({ afk: "gateway", layer: "model-in", t: "2026-11-09T10:00:00.000Z", session: "s1", account: "acct-a", method: "POST", path: "/v1/messages", status: 200, meter });
    expect(parseLogLine(line({ spend: 1, status: 200, u7d: 0.42, r7d: 1794000000 }))?.meter?.limits).toEqual([{ window: "seven_day", utilization: 0.42, resetsAt: 1794000000 }]);
    expect(parseLogLine(line({ spend: 1, status: 200, u5h: 0.96, r5h: 1793000000, u7d: 0.42, r7d: 1794000000 }))?.meter?.limits).toEqual([
      { window: "five_hour", utilization: 0.96, resetsAt: 1793000000 },
      { window: "seven_day", utilization: 0.42, resetsAt: 1794000000 },
    ]);
    expect(parseLogLine(line({ spend: 1, status: 200 }))?.meter?.limits).toEqual([]);
    expect(parseLogLine(line({ spend: 1, status: 200, u7d: 0.42 }))?.meter?.limits).toEqual([]);
  });
});

describe("a cell's sessions behind its gateway", () => {
  const env = {
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example",
    HUB_JOIN: "https://join.example",
    CELL_ZOT_HOST: "zot.example",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
    CELL_GATEWAY: "1",
  };
  const cfg = readConfig(env);
  const args: SessionArgs = {
    clientId: "c1",
    session: "0f7c0b1e-1111-4222-8333-444455556666",
    name: "s-0f7c0b1e-1111-4222-8333-444455556666",
    job: "do",
    product: "fixture",
    runnerImage: "afk/runner:abc",
    toolchain: { image: "afk/default:abc", uid: 1000, gid: 1000, path: "/usr/bin" },
    resources: { requests: { cpu: "100m", memory: "1Gi" }, limits: { memory: "1Gi" } },
    memoryBytes: 1024 ** 3,
    ticket: "afkboot.abcdefghijklmnopqrstuvwxyz",
  };

  it("lets a sessions namespace reach only the agent's runner forwarder, the cell's resolver and the gateway", () => {
    const [policy] = sessionsNetworkPolicy(cfg, "fixture-c1-sessions", {});
    expect(policy.body.spec.ingress).toEqual([]);
    const egress = policy.body.spec.egress as any[];
    expect(egress).toHaveLength(3);
    expect(JSON.stringify(egress)).not.toContain("0.0.0.0/0");
    expect(JSON.stringify(egress)).not.toContain("kube-dns");
    expect(egress[1].to[0].podSelector.matchLabels.app).toBe("afk-dns");
    expect(egress[2].to[0].podSelector.matchLabels.app).toBe("afk-gateway");
    expect(egress[2].ports.map((p: any) => p.port)).toEqual([3128, 8080, 4318]);
  });

  it("inside an environment, labels its session pods for the cell around it to leave to their own policy, and writes only the policies that fence (AFK-1570)", () => {
    const inside = readConfig({ ...env, CELL_OPENBAO: "0", CELL_CERT_MANAGER: "0", CELL_INSIDE_ENVIRONMENT: "1" });
    expect([inside.insideEnvironment, cfg.insideEnvironment]).toEqual([true, false]);
    const labelsOf = (c: typeof cfg) => sessionSandbox(c, { id: "c1", slug: "c1", name: "C1" }, args, null, "10.0.0.53").spec.podTemplate.metadata.labels;
    expect(labelsOf(inside)["afk.dev-squad.com/fence"]).toBe("environment");
    expect(labelsOf(cfg)["afk.dev-squad.com/fence"]).toBeUndefined();
    const client = { id: "c1", slug: "c1", name: "C1" };
    const policies = (purpose: Purpose) => clientManifests(inside, client, purpose).filter((m) => m.body.kind === "NetworkPolicy");
    // A broad policy synced out would reach what the cell's fence denies; the cell's fence refuses it anyway.
    expect(policies("workloads")).toEqual([]);
    expect(policies("delivery")).toEqual([]);
    expect(policies("sessions").map((m) => m.body.metadata.name)).toContain("afk-cell");
    expect(JSON.stringify(policies("sessions"))).not.toContain("ipBlock");
  });

  it("tells a session's pod where its gateway is, and the CA it trusts, but never its token", () => {
    const sb = sessionSandbox(cfg, { id: "c1", slug: "c1", name: "C1" }, args, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----", "10.0.0.53");
    const podEnv = sb.spec.podTemplate.spec.containers[0].env as { name: string; value: string }[];
    expect(podEnv.find((e) => e.name === "AFK_GATEWAY")?.value).toBe("afk-gateway.afk-cell-fixture.svc.cluster.local");
    expect(podEnv.find((e) => e.name === "AFK_GATEWAY_CA")?.value).toContain("BEGIN CERTIFICATE");
    expect(JSON.stringify(podEnv)).not.toContain("afkgw1.");
  });

  it("writes the revocations to their own ConfigMap first, and beside the config only while a replica that doesn't mount it runs (AFK-7821)", async () => {
    const slim = readConfig({ ...env, CELL_OPENBAO: "0", CELL_CERT_MANAGER: "0" });
    const cms = new Map<string, any>();
    const order: string[] = [];
    const pod = (mounts: boolean, phase = "Running") => ({
      metadata: { name: `gw-${mounts}` },
      status: { phase },
      spec: { volumes: [{ name: "config", configMap: { name: "afk-gateway" } }, ...(mounts ? [{ name: "revoked", configMap: { name: REVOKED_CONFIGMAP } }] : [])] },
    });
    let pods: any[] | null = [pod(true), pod(false, "Pending")];
    const agent = new Agent(slim, {
      async get(p) {
        return cms.get(p) ?? (p.endsWith("/secrets/afk-gateway-credentials") ? { data: { "c1-claude": Buffer.from("sk").toString("base64") } } : null);
      },
      async apply(p, body) {
        if (p.includes("/configmaps/")) (cms.set(p, body), order.push(p.split("/").at(-1)!));
        return body;
      },
      async create(_p, body) {
        return body;
      },
      async patch(_p, body) {
        return body;
      },
      async remove() {},
      async list() {
        if (!pods) throw new Error("forbidden");
        return pods;
      },
      async text() {
        return "";
      },
    });
    const config = (o: GatewayOrders) => renderGateway(o, new Set(), new Set(["c1-claude"]), [new URL(slim.machines).hostname]);
    const at = "/api/v1/namespaces/afk-cell-fixture/configmaps/";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      // One replica from before, even one not yet running: the copy beside the config too, and the revocations' own written first.
      const o = orders({ revoked: { "s-old": 1000 } });
      await agent.reconcileGateway(o);
      expect(order).toEqual([REVOKED_CONFIGMAP, "afk-gateway"]);
      expect(cms.get(at + REVOKED_CONFIGMAP).data).toEqual({ [REVOKED_FILE]: config(o).revoked });
      expect(cms.get(at + "afk-gateway").data[REVOKED_FILE]).toBe(config(o).revoked);
      // Every replica mounts it: the config alone, as rendered, and a new revocation then writes nothing but its own ConfigMap.
      pods = [pod(true), pod(true, "Pending")];
      await agent.reconcileGateway(o, Date.now() + 61_000);
      expect(cms.get(at + "afk-gateway").data).toEqual(config(o).files);
      order.length = 0;
      const more = orders({ revoked: { "s-old": 1000, "s-new": 2000 } });
      await agent.reconcileGateway(more, Date.now() + 122_000);
      expect(order).toEqual([REVOKED_CONFIGMAP]);
      expect(cms.get(at + REVOKED_CONFIGMAP).data[REVOKED_FILE]).toBe(config(more).revoked);
      // No pod read, or none at all: the copy is written again rather than risk a replica refusing every token.
      let t = Date.now() + 122_000;
      for (const none of [null, []]) {
        pods = none;
        await agent.reconcileGateway(more, (t += 61_000));
        expect(cms.get(at + "afk-gateway").data[REVOKED_FILE]).toBe(config(more).revoked);
        pods = [pod(true)];
        await agent.reconcileGateway(more, (t += 61_000));
        expect(cms.get(at + "afk-gateway").data[REVOKED_FILE]).toBeUndefined();
      }
      // Revocations past their ConfigMap's limit (AFK-8986): the oldest are cut, the config carrying the raised cut is
      // written first, then the revocations that fit, and the log and the hello say the cut.
      const huge = orders({ revoked: Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [`${String(i).padStart(8, "0")}-1111-4222-8333-0f7c0b1e0000`, 1_762_000_000 + i * 20])) });
      const cut = config(huge).cut!;
      order.length = 0;
      spy.mockClear();
      await agent.reconcileGateway(huge, (t += 61_000));
      expect(order).toEqual(["afk-gateway", REVOKED_CONFIGMAP]);
      expect(cms.get(at + "afk-gateway").data).toEqual(config(huge).files);
      expect(cms.get(at + "afk-gateway").data["lds.yaml"]).toContain(`local REVOKED_BEFORE = ${cut.before}`);
      expect(cms.get(at + REVOKED_CONFIGMAP).data[REVOKED_FILE]).toBe(config(huge).revoked);
      const said = new Date(cut.before * 1000).toISOString();
      expect(agent.gatewayConfig!.revokedCut).toEqual({ dropped: cut.dropped, before: said });
      expect(readCellGatewayConfig(agent.gatewayConfig)!.revokedCut).toEqual({ dropped: cut.dropped, before: said });
      const lines = spy.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.includes(`every token issued at or before ${said} refused`))).toHaveLength(1);
      // Said once: the same cut again logs nothing more.
      await agent.reconcileGateway(huge, (t += 61_000));
      expect(spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("every token issued at or before"))).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("stamps each running gateway pod with what its ConfigMaps hold once they are written, a revocation alone included, and each once (AFK-11175)", async () => {
    const slim = readConfig({ ...env, CELL_OPENBAO: "0", CELL_CERT_MANAGER: "0" });
    const at = "/api/v1/namespaces/afk-cell-fixture/";
    const objects = new Map<string, any>();
    const done: string[] = [];
    const pod = (name: string, over: Record<string, unknown> = {}) => ({
      metadata: { name, annotations: {}, ...over },
      spec: { volumes: [{ name: "revoked", configMap: { name: REVOKED_CONFIGMAP } }] },
    });
    const pods = [pod("afk-gateway-a"), pod("afk-gateway-b"), pod("afk-gateway-c", { deletionTimestamp: "2026-11-29T00:00:00Z" })];
    const agent = new Agent(slim, {
      async get(p) {
        return objects.get(p) ?? (p.endsWith("/secrets/afk-gateway-credentials") ? { data: { "c1-claude": Buffer.from("sk").toString("base64") } } : null);
      },
      async apply(p, body) {
        objects.set(p, body);
        if (p.endsWith("/configmaps/afk-gateway")) done.push("config");
        if (p.endsWith(`/configmaps/${REVOKED_CONFIGMAP}`)) done.push("revoked");
        return body;
      },
      async create(_p, body) {
        return body;
      },
      async patch(p, body: any) {
        const name = p.slice(`${at}pods/`.length);
        done.push(`stamp ${name}`);
        const held = pods.find((x) => x.metadata.name === name)!;
        held.metadata.annotations = { ...held.metadata.annotations, ...body.metadata.annotations };
        return body;
      },
      async remove() {},
      async list(p) {
        return p.startsWith(`${at}pods?`) ? pods : [];
      },
      async text() {
        return "";
      },
    });
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      let t = Date.now();
      await agent.reconcileGateway(orders(), t);
      // After both writes, each running replica, never the one ending; with the hash of every file the two ConfigMaps hold.
      expect(done).toEqual(["revoked", "config", "stamp afk-gateway-a", "stamp afk-gateway-b"]);
      const held = configHash({ ...objects.get(`${at}configmaps/afk-gateway`).data, ...objects.get(`${at}configmaps/${REVOKED_CONFIGMAP}`).data });
      expect(pods.map((p) => (p.metadata.annotations as Record<string, string>)[CONFIG_ANNOTATION])).toEqual([held, held, undefined]);
      // The same files again stamp nothing.
      done.length = 0;
      await agent.reconcileGateway(orders(), (t += 61_000));
      expect(done).toEqual([]);
      // A revocation alone, as an ended session's is, changes only its own ConfigMap, and stamps each replica again.
      await agent.reconcileGateway(orders({ revoked: { "s-old": 1000, "s-new": 2000 } }), (t += 61_000));
      expect(done).toEqual(["revoked", "stamp afk-gateway-a", "stamp afk-gateway-b"]);
      // A stamp refused is said, and fails nothing else.
      const failing = new Agent(slim, { ...(agent as any).kube, async patch() { throw new Error("PATCH 403"); } });
      await failing.reconcileGateway(orders({ revoked: { "s-third": 3000 } }), (t += 61_000));
      expect(failing.gatewayAt.digest).not.toBe("");
      expect(spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("not stamped: PATCH 403"))).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("raises Envoy's RE2 limit, and rolls the replicas once onto a new bootstrap, after the config holding it (AFK-10348)", async () => {
    expect((bootstrap() as any).layered_runtime.layers[0].static_layer).toEqual({ "re2.max_program_size.error_level": RE2_PROGRAM_LIMIT });
    const slim = readConfig({ ...env, CELL_OPENBAO: "0", CELL_CERT_MANAGER: "0" });
    const objects = new Map<string, any>();
    const done: string[] = [];
    const deployment = "/apis/apps/v1/namespaces/afk-cell-fixture/deployments/afk-gateway";
    let gets = 0;
    const agent = new Agent(slim, {
      async get(p) {
        if (p === deployment) gets++;
        return objects.get(p) ?? (p.endsWith("/secrets/afk-gateway-credentials") ? { data: { "c1-claude": Buffer.from("sk").toString("base64") } } : null);
      },
      async apply(p, body) {
        objects.set(p, body);
        if (p.endsWith("/configmaps/afk-gateway")) done.push("config");
        return body;
      },
      async create(_p, body) {
        return body;
      },
      async patch(p, body: any) {
        if (p === deployment) {
          done.push("roll");
          objects.get(p).spec.template.metadata.annotations = { ...objects.get(p).spec.template.metadata.annotations, ...body.spec.template.metadata.annotations };
        }
        return body;
      },
      async remove() {},
      async list() {
        return [];
      },
      async text() {
        return "";
      },
    });
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      // No gateway Deployment here: nothing to roll.
      await agent.reconcileGateway(orders());
      expect(done).toEqual(["config"]);
      // One from before the stamp: rolled once, after the config is written, then never again for the same bootstrap.
      objects.set(deployment, { spec: { template: { metadata: { annotations: { other: "x" } } } } });
      done.length = 0;
      await agent.reconcileGateway(orders(), Date.now() + 61_000);
      const want = bootstrapHash(objects.get("/api/v1/namespaces/afk-cell-fixture/configmaps/afk-gateway").data["envoy.yaml"]);
      expect(done).toEqual(["roll"]);
      expect(objects.get(deployment).spec.template.metadata.annotations).toEqual({ other: "x", [BOOTSTRAP_ANNOTATION]: want });
      const read = gets;
      await agent.reconcileGateway(orders({ revoked: { "s-new": 2000 } }), Date.now() + 122_000);
      expect(done).toEqual(["roll", "config"]);
      expect(gets).toBe(read);
      // A new agent finding it stamped already reads it once and rolls nothing.
      const again = new Agent(slim, (agent as any).kube);
      done.length = 0;
      await again.reconcileGateway(orders(), Date.now() + 183_000);
      expect(done.filter((d) => d === "roll")).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("in a slim cell, takes the credentials its hub wrote and asks no store or cert-manager for anything, minting its certificates itself (AFK-1507, AFK-10161)", async () => {
    const slim = readConfig({ ...env, CELL_OPENBAO: "0", CELL_CERT_MANAGER: "0" });
    expect([slim.openbao, slim.certManager, cfg.certManager]).toEqual([false, false, true]);
    const applied = new Map<string, any>();
    const removed: string[] = [];
    const listed: string[] = [];
    const held = { data: { "c1-claude": Buffer.from("sk").toString("base64") } };
    let listFails = false;
    const agent = new Agent(slim, {
      async get(p) {
        return p.endsWith("/secrets/afk-gateway-credentials") ? held : (applied.get(p) ?? null);
      },
      async apply(p, body) {
        applied.set(p, body);
        return body;
      },
      async create(_p, body) {
        return body;
      },
      async patch(_p, body) {
        return body;
      },
      async remove(p) {
        removed.push(p);
      },
      async list(p) {
        listed.push(p);
        if (p.includes("/secrets?") && listFails) throw new Error("the API server is not answering");
        return p.includes("/secrets?") ? [...applied.values()].filter((b) => b.metadata.labels?.["afk.dev-squad.com/gateway-host"]) : [];
      },
      async text() {
        return "";
      },
    });
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const at = "/api/v1/namespaces/afk-cell-fixture/";
    const text = (b: any, k: string) => Buffer.from(b.data[k], "base64").toString("utf8");
    try {
      const o = orders({ credentials: [{ key: "c1-claude", client: "c1", remoteKey: "x", property: "value" }] });
      await agent.reconcileGateway(o);
      const kinds = [...applied.values()].map((b) => b.kind);
      expect(kinds).not.toContain("ExternalSecret");
      expect(kinds).not.toContain("Certificate");
      expect(removed.filter((p) => p.includes("externalsecrets"))).toEqual([]);
      // Nothing listed but its own minted Secrets and the gateway's own pods, for whether each mounts the revocations' ConfigMap (AFK-7821).
      expect(listed).toEqual([`${at}secrets?labelSelector=afk.dev-squad.com%2Fgateway-host`, `${at}pods?labelSelector=app%3Dafk-gateway`]);
      // Its CA, and the inspected host's certificate from it, which the gateway serves rather than answering 503.
      const ca = applied.get(`${at}secrets/afk-gateway-ca`);
      const host = applied.get(`${at}secrets/gw-h-httpbin-org`);
      expect(new X509Certificate(text(ca, "ca.crt")).ca).toBe(true);
      expect(new X509Certificate(text(host, "tls.crt")).verify(new X509Certificate(text(ca, "ca.crt")).publicKey)).toBe(true);
      expect(Object.keys(applied.get(`${at}secrets/afk-gateway-certs`).data).sort()).toEqual(["h-httpbin-org.crt", "h-httpbin-org.key"]);
      expect(agent.gatewayCa).toBe(text(ca, "ca.crt"));
      const lds = JSON.stringify(applied.get(`${at}configmaps/afk-gateway`).data["lds.yaml"]);
      expect(lds).toContain("c1-claude");
      expect(lds).toMatch(/inspect-httpbin-org-443-/);

      // Again: the same CA and certificate, minted once.
      const first = text(host, "tls.crt");
      await agent.reconcileGateway(o, Date.now() + 61_000);
      expect(text(applied.get(`${at}secrets/gw-h-httpbin-org`), "tls.crt")).toBe(first);
      expect(text(applied.get(`${at}secrets/afk-gateway-ca`), "ca.crt")).toBe(text(ca, "ca.crt"));

      // A list that fails leaves what it holds as it was: nothing minted again, nothing removed.
      listFails = true;
      await agent.reconcileGateway(o, Date.now() + 122_000);
      expect(text(applied.get(`${at}secrets/gw-h-httpbin-org`), "tls.crt")).toBe(first);
      expect(removed.filter((p) => p.includes("/secrets/gw-"))).toEqual([]);
      listFails = false;

      // A host no longer inspected has its Secret removed.
      await agent.reconcileGateway(orders({ clients: [], credentials: [] }), Date.now() + 183_000);
      expect(removed).toContain(`${at}secrets/gw-h-httpbin-org`);
    } finally {
      spy.mockRestore();
    }
  });

  it("takes its routes, revocations and the kill switch while External Secrets refuses the credentials' apply, and waits on no credential new to it (AFK-5819)", async () => {
    const full = readConfig({ ...env, CELL_CERT_MANAGER: "0" });
    expect(full.openbao).toBe(true);
    const applied = new Map<string, any>();
    let refuse = true;
    const webhook = 'Internal error occurred: failed calling webhook "validate.externalsecret.external-secrets.io": context deadline exceeded';
    // The Secret holds the credential it synced before; the ops token is new to it.
    const held = { data: { "c1-claude": Buffer.from("sk").toString("base64") } };
    const agent = new Agent(full, {
      async get(p) {
        if (p.endsWith("/secrets/afk-gateway-credentials")) return held;
        return applied.get(p) ?? null;
      },
      async apply(p, body) {
        if (refuse && p.includes("/externalsecrets/")) throw new Error(`apply ${p}: 500 ${webhook}`);
        applied.set(p, body);
        return body;
      },
      async create(_p, body) {
        return body;
      },
      async patch(_p, body) {
        return body;
      },
      async remove() {},
      async list() {
        return [];
      },
      async text() {
        return "";
      },
    });
    agent.served.set("c1", { id: "c1", slug: "c1" } as never);
    const credentials = [
      { key: "c1-claude", client: "c1", remoteKey: "x", property: "value" },
      { key: "c1-p-ops-token", client: "c1", remoteKey: "y", property: "value" },
    ];
    const stopped = orders({ credentials, revoked: { "s-old": 1000, "s-new": 2000 }, stopped: true, revokedBefore: 1_800_000_000 });
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await agent.reconcileGateway(stopped);
      expect([...applied.values()].map((b) => b.kind)).not.toContain("ExternalSecret");
      const files = JSON.stringify(applied.get("/api/v1/namespaces/afk-cell-fixture/configmaps/afk-gateway").data);
      expect(files).toContain("local STOPPED = true");
      expect(files).toContain("local REVOKED_BEFORE = 1800000000");
      // In their own ConfigMap, and beside the config too while no replica is seen to mount that (AFK-7821).
      const revocation = `${revokedKey("s-new")}${(1000).toString(36).padStart(5, "0")}`;
      expect(applied.get(`/api/v1/namespaces/afk-cell-fixture/configmaps/${REVOKED_CONFIGMAP}`).data[REVOKED_FILE]).toContain(revocation);
      expect(applied.get("/api/v1/namespaces/afk-cell-fixture/configmaps/afk-gateway").data[REVOKED_FILE]).toContain(revocation);
      // The credential it held still signs; the new one is refused rather than tunnelled past, and never waited on.
      expect(files).toContain("sds-cred-c1-claude");
      expect(files).not.toContain("sds-cred-c1-p-ops-token");
      expect(agent.gatewayWrites.at(-1)!.pending).toEqual([]);
      const said = (await agent.sessionReport())!.gateway!;
      expect(said.applied).toBe(ordersDigest(stopped));
      expect(said.error).toContain("credentials not synced");
      expect(said.error).toContain("validate.externalsecret.external-secrets.io");
      // Beside the refusal, how many credentials its routes need and it doesn't hold (AFK-8614): the ops token.
      expect(said.credentialsShort).toBe(1);
      // The Secret holding both, still refused: nothing short, said as 0.
      (held.data as Record<string, string>)["c1-p-ops-token"] = Buffer.from("t").toString("base64");
      await agent.reconcileGateway(stopped, Date.now() + 61_000);
      expect((await agent.sessionReport())!.gateway!).toMatchObject({ error: expect.stringContaining("credentials not synced"), credentialsShort: 0 });
      // A throw after the render replaces the refusal, and sends no count, so the hub reads it at 3 minutes.
      // Revocations cut to just under their limit (AFK-8986), whose copy beside the config takes it past its own.
      const huge = { ...stopped, revoked: Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [`${String(i).padStart(8, "0")}-1111-4222-8333-0f7c0b1e0000`, 1_762_000_000 + i * 20])) };
      vi.spyOn(Date, "now").mockReturnValueOnce(Date.now() + 122_000);
      await agent.apply({ gateway: huge });
      const thrown = (await agent.sessionReport())!.gateway!;
      expect(thrown.error).toMatch(/not written: \d+ bytes/);
      expect(thrown.credentialsShort).toBeUndefined();
      // Once the webhook answers, the next apply passes and the error goes.
      refuse = false;
      await agent.reconcileGateway(stopped, Date.now() + 183_000);
      expect([...applied.values()].map((b) => b.kind)).toContain("ExternalSecret");
      expect((await agent.sessionReport())!.gateway!.error).toBeUndefined();
      expect((await agent.sessionReport())!.gateway!.credentialsShort).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("forwards External Secrets' reads of the gateway mount", () => {
    expect(forwardable("openbao", "GET", "/v1/gateway/data/board/clients/c1/claude")).toBe(true);
    expect(forwardable("openbao", "PUT", "/v1/gateway/data/board/clients/c1/claude")).toBe(false);
  });
});

describe("the gateway's ConfigMap stays under Kubernetes' 1 MiB (AFK-1707)", () => {
  it("grows as hosts plus profiles, and stays well under its warning at integration's orders (AFK-1887)", () => {
    const size = (hosts: number, products: number) => configSize(renderGateway(...integrationOrders(pub, hosts, products)).files).bytes;
    // Integration's on 22 Oct 2026: the base list's 47 hosts and the catch-all, and 84 to 93 profiles.
    // Under 60% of the warning since AFK-13663 inspected 17 more base-list hosts, about 5.4 KB a listener.
    const at = size(1, 13);
    expect(at).toBeLessThan(CONFIGMAP_WARN * 0.6);
    // A host costs the same however many profiles there are, and a product the same however many hosts.
    const host = (products: number) => (size(41, products) - size(1, products)) / 40;
    expect(host(26)).toBeLessThan(host(13) * 1.25);
    const product = (hosts: number) => (size(hosts, 26) - size(hosts, 13)) / 13;
    expect(product(41)).toBeLessThan(product(1) * 1.25);
  });

  it("holds Dev Squad-sized orders with 35% of the limit to spare, the revocations in a ConfigMap of their own, each in 21 bytes (AFK-6321, AFK-7821, AFK-13663)", () => {
    // Integration-shaped orders at about Dev Squad's size, and a 14-day window at two and a half times 17 Nov 2026's rate of about 990 a day.
    const at = (n: number) => {
      const [o, certified, held] = integrationOrders(pub, 41, 13);
      const revoked = Object.fromEntries(Array.from({ length: n }, (_, i) => [`${i.toString(16).padStart(8, "0")}-6e1a-4c2b-9d3e-5f4a3b2c1d0e`, 1_762_000_000 + i * 29]));
      return renderGateway({ ...o, revoked }, certified, held);
    };
    const none = at(0);
    const full = at(34_650);
    // The config is the same whatever the revocations, and leaves 35% of the limit to spare: 40% until AFK-13663 inspected 17 more base-list hosts.
    expect(full.files).toEqual(none.files);
    expect(configSize(full.files).bytes).toBeLessThan(CONFIGMAP_LIMIT * 0.65);
    // Their own ConfigMap holds that window under the warning, each revocation in 21 bytes.
    const revoked = configSize({ [REVOKED_FILE]: full.revoked }).bytes;
    expect(revoked).toBeLessThan(CONFIGMAP_WARN);
    expect((revoked - configSize({ [REVOKED_FILE]: none.revoked }).bytes) / 34_650).toBeLessThan(22);
    expect(full.files["lds.yaml"]).not.toContain("6e1a-4c2b");
  });

  it("cuts revocations past their ConfigMap's limit by a raised revoked-before, so a token they revoked is still refused (AFK-8986)", () => {
    // What the Lua refuses, read from what was rendered: a token issued at or before its session's revocation, or the cut.
    const refuses = (r: { files: Record<string, string>; revoked: string }, session: string, iat: number) => {
      const before = Number(/local REVOKED_BEFORE = (\d+)/.exec(r.files["lds.yaml"].replace(/\\n/g, "\n"))![1]);
      const [head, body] = r.revoked.split("\n");
      const base = parseInt(head.split(" ")[1], 36);
      const at = new Map(Array.from({ length: body.length / 21 }, (_, i) => [body.slice(i * 21, i * 21 + 16), base + parseInt(body.slice(i * 21 + 16, i * 21 + 21), 36)]));
      return iat <= (at.get(revokedKey(session)) ?? 0) || iat <= before;
    };
    const t0 = 1_762_000_000;
    const id = (i: number) => `${i.toString(16).padStart(8, "0")}-6e1a-4c2b-9d3e-5f4a3b2c1d0e`;
    // Sixty thousand ended in the window, one every 20 seconds: about 1.2 MiB of revocations.
    const revoked = Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [id(i), t0 + i * 20]));
    expect(Buffer.byteLength(revokedFile(revoked).text)).toBeGreaterThan(CONFIGMAP_LIMIT);
    const r = renderGateway(orders({ revoked }), new Set(), new Set(["c1-claude"]));
    expect(configSize({ [REVOKED_FILE]: r.revoked }).bytes).toBeLessThanOrEqual(CONFIGMAP_LIMIT);
    const cut = r.cut!;
    expect(cut.before % 3600).toBe(0);
    expect(cut.before).toBeGreaterThan(t0);
    expect(cut.dropped).toBe(Object.keys(revoked).length - (r.revoked.split("\n")[1].length / 21));
    for (const i of [0, 1_000, 10_000, 59_998, 59_999]) {
      const at = t0 + i * 20;
      // Every revoked session's token is refused, whether its revocation was kept or dropped for the cut.
      expect(refuses(r, id(i), at)).toBe(true);
      expect(refuses(r, id(i), at - 600)).toBe(true);
      // Issued after its revocation and after the cut, it passes.
      expect(refuses(r, id(i), Math.max(at, cut.before) + 1)).toBe(false);
    }
    // A revocation after the cut is kept: the token it revoked is refused by the file, not the cut.
    const kept = 59_999;
    expect(t0 + kept * 20).toBeGreaterThan(cut.before);
    expect(refuses(r, id(kept), t0 + kept * 20 - 1)).toBe(true);
    expect(cut.before + 1).toBeLessThan(t0 + kept * 20);
    expect(refuses(r, id(kept), cut.before + 1)).toBe(true);
    // A session never revoked is refused only where its token is older than the cut.
    expect(refuses(r, "never-revoked", cut.before)).toBe(true);
    expect(refuses(r, "never-revoked", cut.before + 1)).toBe(false);
    // Moves only by the hour: a few more revocations leave the config as it was.
    const more = renderGateway(orders({ revoked: { ...revoked, [id(60_000)]: t0 + 60_000 * 20 } }), new Set(), new Set(["c1-claude"]));
    expect(more.cut!.before).toBe(cut.before);
    expect(more.files).toEqual(r.files);
    // The kill switch's later cut stands; under the limit nothing is cut.
    const killed = fitRevocations({ revoked, revokedBefore: t0 + 2_000_000 });
    expect(killed.orders.revokedBefore).toBe(t0 + 2_000_000);
    const few = { revoked: { a: t0 }, revokedBefore: 5 };
    expect(fitRevocations(few)).toEqual({ orders: few, cut: null });
    // Every revocation at one second: all go, and the cut is that second, never past it.
    const same = fitRevocations({ revoked: Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [id(i), t0])) });
    expect(same.cut).toEqual({ dropped: 60_000, before: t0 });
    expect(same.orders.revoked).toEqual({});
  });

  it("writes the proxy's answers once as files, and the headers it removes once, so a host costs under 1.9 KB of its listener and routes (AFK-7821)", () => {
    const proxy = (hosts: number) => {
      const [o, certified, held] = integrationOrders(pub, hosts, 13);
      const { files } = renderGateway(o, certified, held);
      return { files, proxy: proxyConfig(files), size: JSON.stringify(lds(files).find((l) => l.name === "proxy")).length + files[PROXY_ROUTES].length };
    };
    const [a, b] = [proxy(41), proxy(81)];
    const vhosts = (p: any) => p.virtual_hosts as any[];
    const added = vhosts(b.proxy).length - vhosts(a.proxy).length;
    expect(added).toBe(40);
    expect((b.size - a.size) / added).toBeLessThan(1_900);
    // Each answer a file of the config, named by path, never inline; the ID headers removed once, for every virtual host.
    for (const [name, text] of Object.entries(ANSWERS)) expect(a.files[name]).toBe(text);
    const config = JSON.stringify(a.files["lds.yaml"]) + JSON.stringify(a.files[PROXY_ROUTES]);
    for (const text of Object.values(ANSWERS)) expect(config).not.toContain(JSON.stringify(text).slice(1, 60));
    expect(a.proxy.request_headers_to_remove).toEqual(expect.arrayContaining(["x-afk-session", "x-afk-action", "x-afk-cluster"]));
    for (const vh of vhosts(a.proxy)) expect(vh.request_headers_to_remove).toBeUndefined();
  });

  it("writes each variant's verdicts as the Lua reads them back, through the tables it was written on top of", () => {
    const [o, certified, held] = integrationOrders(pub, 41, 13);
    const { routing: r } = renderGateway(o, certified, held);
    const { tables, plans } = encodeRouting(r);
    const read = (table: number, key: string): string | undefined => {
      for (let t: number | null = table, depth = 0; t !== null; t = tables[t].parent, depth++) {
        expect(depth).toBeLessThan(4);
        const v = tables[t].delta[key];
        if (v !== undefined) return v === "-" ? undefined : v;
      }
      return undefined;
    };
    const keys = new Set([...Object.keys(r.base), ...Object.values(r.plans).flatMap((j) => Object.values(j).flatMap((p) => Object.keys(p.own)))]);
    for (const [product, jobs] of Object.entries(r.plans)) for (const [job, p] of Object.entries(jobs)) for (const k of keys) expect(read(plans[product][job].table, k)).toBe(p.own[k]);
    // Far fewer tables than variants, and the siblings' hosts written once.
    expect(tables.length).toBeLessThan(Object.values(plans).reduce((n, j) => n + Object.keys(j).length, 0) / 3);
  });

  it("forwards only on a verdict the Lua set, and refuses whatever has none", () => {
    const routes = proxyRoutes(files(orders()));
    for (const v of routes) expect(v.routes).toEqual(routes[0].routes);
    const forwarding = routes[0].routes.filter((r: any) => r.route);
    for (const r of forwarding) expect(r.match.headers.some((h: any) => h.name === "x-afk-action")).toBe(true);
    // An inspected host goes only to an inspecting listener, by CONNECT, never to a model listener a header names.
    const inspect = forwarding.find((r: any) => r.route.cluster_header);
    expect(inspect.match.connect_matcher).toEqual({});
    expect(inspect.match.headers).toContainEqual({ name: "x-afk-cluster", string_match: { safe_regex: { regex: "^(inspect-.+|sni(-outer)?(-[0-9]+)?)$" } } });
    expect(routes[0].routes.slice(-2).map((r: any) => [r.match, r.direct_response?.status])).toEqual([
      [{ connect_matcher: {} }, 403],
      [{ prefix: "/" }, 403],
    ]);
    // The Lua drops a request's own verdict headers before anything else, and sets them only from its tables.
    const lua = tokenLua(orders(), false);
    expect(lua.indexOf('hd:remove("x-afk-action")')).toBeLessThan(lua.indexOf("if STOPPED then"));
    expect(lua.indexOf('hd:remove("x-afk-cluster")')).toBeLessThan(lua.indexOf("if STOPPED then"));
    expect(lua).toContain("pcall(verdict, h, id.product, id.job, id.session, open, ");
    // A session's own variant from its own file (AFK-8921), ahead of its job's and its product's.
    expect(lua).toContain('local plan = (mine and mine["@" .. session]) or (by and (by[job] or by[""]))');
    // The model listener has no tables: its routes go by the client the token names.
    expect(tokenLua(orders(), true)).not.toContain("local PLANS");
  });

  it("shares an inspecting listener only between entries that are the same, credential and all", () => {
    const entry = (credential: string) => ({ host: "api.example.com", mode: "inspect" as const, rules: [{ methods: ["GET"] }], inject: [{ header: "authorization", credential }] });
    const two = (a: string, b: string) =>
      orders({ clients: [{ id: "c1", model: null, products: [{ id: "p-a", open: false, entries: [entry(a)] }, { id: "p-b", open: false, entries: [entry(b)] }] }] });
    const of = (o: GatewayOrders) => renderGateway(o, new Set(["api.example.com"]), new Set(["c1-a", "c1-b"]));
    const apart = of(two("c1-a", "c1-b"));
    const [a, b] = ["p-a", "p-b"].map((p) => verdict(apart.routing, p, "do", "api.example.com:443"));
    expect(a).not.toBe(b);
    expect(JSON.stringify(listenerOf(apart.files, a))).toContain("c1-a");
    expect(JSON.stringify(listenerOf(apart.files, a))).not.toContain("c1-b");
    const same = of(two("c1-a", "c1-a"));
    expect(verdict(same.routing, "p-a", "do", "api.example.com:443")).toBe(verdict(same.routing, "p-b", "do", "api.example.com:443"));
    expect(lds(same.files).filter((l) => l.name.startsWith("inspect-"))).toHaveLength(1);
  });

  it("writes every file as compact JSON", () => {
    for (const [name, text] of Object.entries(files(orders()))) {
      if (!name.endsWith(".yaml")) continue;
      expect(text.trimEnd()).not.toContain("\n");
      expect(JSON.parse(text)).toBeTruthy();
    }
  });

  it("is silent under the warning line, warns from it, and says what to cut past the limit", () => {
    expect(configSize({ "lds.yaml": "x" }).line).toBeNull();
    const near = configSize({ "lds.yaml": "x".repeat(CONFIGMAP_WARN), "cds.yaml": "y" });
    expect(near.line).toMatch(/^config near its ConfigMap's limit \(768 KB of 1024 KB, lds\.yaml 768 KB\)$/);
    const over = configSize({ "lds.yaml": "x".repeat(CONFIGMAP_LIMIT), "cds.yaml": "y" });
    expect(over.largest).toBe("lds.yaml");
    expect(over.line).toMatch(/^config too large to apply/);
  });

  it("never sends a ConfigMap the API server would refuse", async () => {
    const applied: string[] = [];
    const logged: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((l) => (logged.push(String(l)), true));
    const cfg = readConfig({
      CELL_NAME: "fixture",
      CELL_NAMESPACE: "afk-cell-fixture",
      HUB_MACHINES: "https://machines.example",
      HUB_JOIN: "https://join.example",
      CELL_ZOT_HOST: "zot.example",
      CELL_CLIENT_ROLE: "afk-cell-fixture-client",
      CELL_GATEWAY: "1",
      CELL_OPENBAO: "0",
      CELL_CERT_MANAGER: "0",
    });
    const agent = new Agent(cfg, {
      async get() {
        return null;
      },
      async apply(p, body) {
        applied.push(p);
        return body;
      },
      async create(_p, body) {
        return body;
      },
      async patch(_p, body) {
        return body;
      },
      async remove() {},
      async list() {
        return [];
      },
      async text() {
        return "";
      },
    });
    try {
      // Far past any cell: sixty thousand revoked sessions, at 21 bytes each, one every 20 seconds.
      const revoked = Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [`${String(i).padStart(8, "0")}-1111-4222-8333-0f7c0b1e0000`, 1_762_000_000 + i * 20]));
      await expect(agent.reconcileGateway(orders({ revoked }))).rejects.toThrow(/config not written/);
    } finally {
      spy.mockRestore();
    }
    // Neither ConfigMap: the revocations are cut to fit their own (AFK-8986), but the config carrying their copy, with no
    // replica seen to mount theirs, is over the limit, and they wait on the config whose cut stands in for those dropped.
    expect(applied.filter((p) => p.includes("/configmaps/"))).toEqual([]);
    expect(logged.some((l) => l.includes("gateway: revocations past their ConfigMap's limit"))).toBe(true);
    expect(logged.some((l) => l.includes("gateway: config too large to apply"))).toBe(true);
    // Its size is still said to the hub, which shows it on the Cells card (AFK-1815).
    expect(agent.gatewayConfig).toMatchObject({ largest: REVOKED_FILE });
    expect(agent.gatewayConfig!.bytes).toBeGreaterThan(CONFIGMAP_LIMIT);
    const sent: any[] = [];
    agent.call = async (_o: string, _r: string, body: any) => (sent.push(body), {}) as any;
    agent.nodeArchitectures = async () => [];
    agent.registryDisk = async () => null;
    await agent.hello();
    expect(sent[0].gatewayConfig).toEqual(agent.gatewayConfig);
    // It says its gateway puts a Kiro sign-in in (AFK-8028), and the hub reads that as a cell a sign-in may run in.
    expect(takesKiroSignIn({ gatewayConfig: readCellGatewayConfig(sent[0].gatewayConfig) })).toBe(true);
  });
});

describe("a Kiro sign-in's slot, rendered (AFK-8028)", () => {
  const PROFILE = "arn:aws:codewhisperer:eu-central-1:000000000000:profile/STANDINSIGNIN";

  it("holds the same Kiro profile form as the hub's orders", () => {
    expect(KIRO_PROFILE_ARN.source).toBe(HUB_PROFILE_ARN.source);
    expect(KIRO_PROFILE_ARN.test(PROFILE)).toBe(true);
    for (const bad of ['arn:aws:codewhisperer:eu-central-1:000000000000:profile/X"', "arn:aws:iam::000000000000:role/x", "arn:aws:codewhisperer:eu-central-1:0:profile/X", "%DOWNSTREAM_REMOTE_ADDRESS%"]) {
      expect(KIRO_PROFILE_ARN.test(bad), bad).toBe(false);
    }
  });
  const ordersWith = (profileArn: string): GatewayOrders => ({
    publicKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString(),
    revoked: {},
    base: [],
    credentials: [],
    clients: [{ id: "c1", model: null, products: [{ id: "p1", open: false, entries: [] }], kiro: [{ account: "a1", entries: kiroEntries("eu-central-1", "slot", profileArn) }] }],
  });
  const hosts = ["management.eu-central-1.kiro.dev", "runtime.eu-central-1.kiro.dev", "app.kiro.dev"];

  it("drops tokentype, sets the profile's headers and holds a sixteenth of the pod on each of its three listeners, and leaves a key's as it was", () => {
    const r = renderGateway(ordersWith(PROFILE), new Set(hosts), new Set(["slot"]), [], null, false, 1024 ** 3);
    const lds = JSON.parse(r.files["lds.yaml"]).resources as any[];
    const inspect = lds.filter((l) => l.name.startsWith("inspect-"));
    expect(inspect).toHaveLength(3);
    for (const l of inspect) {
      expect(l.per_connection_buffer_limit_bytes).toBe(64 * 1024 * 1024);
      const hcm = l.filter_chains[0].filters[0].typed_config;
      // A body past it is answered in words that name the cap (AFK-8988).
      expect(hcm.local_reply_config.mappers).toEqual([
        expect.objectContaining({
          filter: { extension_filter: expect.objectContaining({ typed_config: expect.objectContaining({ expression: "response.code_details == 'request_payload_too_large'" }) }) },
          body: { inline_string: signInFullWords(64 * 1024 * 1024) },
        }),
      ]);
      const vh = hcm.route_config.virtual_hosts[0];
      expect(vh.request_headers_to_remove).toContain("tokentype");
      // Kiro's web service, the cloud config's host, takes the profile as kiro-cli sends it there (AFK-10541).
      const web = vh.name === "app.kiro.dev";
      expect(vh.request_headers_to_add).toEqual(
        (web ? [["x-kiro-profile-arn", PROFILE], ["x-kiro-idp", "AWSIdC"]] : [["x-amzn-kiro-profile-arn", PROFILE]]).map(([key, value]) => ({ header: { key, value }, append_action: "OVERWRITE_IF_EXISTS_OR_ADD" })),
      );
      expect(vh.request_headers_to_remove.includes("x-amzn-kiro-profile-arn")).toBe(web);
      // The body's Lua runs before the token goes in, and takes CBOR on the cloud config alone.
      const names = hcm.http_filters.map((f: any) => f.name);
      expect(names.indexOf("envoy.filters.http.lua")).toBeLessThan(names.indexOf("envoy.filters.http.credential_injector"));
      const code = hcm.http_filters.find((f: any) => f.name === "envoy.filters.http.lua").typed_config.default_source_code.inline_string;
      expect(code).toContain(`local CBOR = ${web ? "true" : "false"}`);
      // PROFILE is in eu-central-1, where Kiro's web service has no cell, so its cloud config is answered here.
      expect(code).toContain(`local NO_CLOUD_CELL = ${web ? "true" : "false"}`);
    }
    // A profile in us-east-1 is the web service's own region, so its cloud config goes upstream.
    const us = PROFILE.replace("eu-central-1", "us-east-1");
    const app = (JSON.parse(renderGateway(ordersWith(us), new Set(hosts), new Set(["slot"])).files["lds.yaml"]).resources as any[]).find(
      (l) => l.name.startsWith("inspect-") && l.filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].name === "app.kiro.dev",
    );
    const appHcm = app.filter_chains[0].filters[0].typed_config;
    expect(appHcm.http_filters.find((f: any) => f.name === "envoy.filters.http.lua").typed_config.default_source_code.inline_string).toContain("local NO_CLOUD_CELL = false");
    const key = renderGateway({ ...ordersWith(PROFILE), clients: [{ id: "c1", model: null, products: [{ id: "p1", open: false, entries: [] }], kiro: [{ account: "a1", entries: kiroEntries("eu-central-1", "slot") }] }] }, new Set(hosts), new Set(["slot"]));
    for (const l of (JSON.parse(key.files["lds.yaml"]).resources as any[]).filter((l) => l.name.startsWith("inspect-"))) {
      expect(l.per_connection_buffer_limit_bytes).toBeUndefined();
      const hcm = l.filter_chains[0].filters[0].typed_config;
      expect(hcm.local_reply_config).toBeUndefined();
      expect(hcm.route_config.virtual_hosts[0].request_headers_to_remove).not.toContain("tokentype");
      expect(hcm.http_filters.map((f: any) => f.name)).not.toContain("envoy.filters.http.lua");
    }
  });

  it("refuses its hosts where the profile isn't of the form Kiro lists", () => {
    for (const bad of ["arn:aws:codewhisperer:eu-central-1:000000000000:profile/X\"", "%DOWNSTREAM_REMOTE_ADDRESS%"]) {
      const r = renderGateway(ordersWith(bad), new Set(hosts), new Set(["slot"]));
      expect(r.routing.accounts?.["c1/a1"] ?? {}, bad).toEqual({});
      expect(r.files["lds.yaml"]).not.toContain("inspect-runtime");
    }
  });
});

describe("what the gateway applied, in the agent's report (AFK-1710)", () => {
  it("reports the digest the hub takes of the orders it applied, and a failed apply's error until one succeeds", async () => {
    const cfg = readConfig({
      CELL_NAME: "fixture",
      CELL_NAMESPACE: "afk-cell-fixture",
      HUB_MACHINES: "https://machines.example",
      HUB_JOIN: "https://join.example",
      CELL_ZOT_HOST: "zot.example",
      CELL_CLIENT_ROLE: "afk-cell-fixture-client",
      CELL_GATEWAY: "1",
      CELL_OPENBAO: "0",
      CELL_CERT_MANAGER: "0",
      CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
    });
    let refuse = false;
    const agent = new Agent(cfg, {
      async get() {
        return null;
      },
      async apply(_p, body) {
        if (refuse) throw new Error("ConfigMap \"afk-gateway\" is invalid");
        return body;
      },
      async create(_p, body) {
        return body;
      },
      async patch(_p, body) {
        return body;
      },
      async remove() {},
      async list() {
        return [];
      },
      async text() {
        return "";
      },
    });
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect((await agent.sessionReport())!.gateway).toEqual({ host: "afk-gateway.afk-cell-fixture.svc.cluster.local", applied: null, served: null, rejected: [], replicas: [], trades: [] });
      const first = orders();
      // Through the wire, as the hub's poll answers it.
      await agent.apply(JSON.parse(JSON.stringify({ gateway: first })));
      expect((await agent.sessionReport())!.gateway).toEqual({ host: "afk-gateway.afk-cell-fixture.svc.cluster.local", applied: ordersDigest(first), served: null, rejected: [], replicas: [], trades: [] });
      refuse = true;
      await agent.apply({ gateway: orders({ stopped: true, revokedBefore: 1 }) });
      expect((await agent.sessionReport())!.gateway).toEqual({ host: "afk-gateway.afk-cell-fixture.svc.cluster.local", applied: ordersDigest(first), error: 'ConfigMap "afk-gateway" is invalid', served: null, rejected: [], replicas: [], trades: [] });
      refuse = false;
      const stopped = orders({ stopped: true, revokedBefore: 1 });
      await agent.apply({ gateway: stopped });
      expect((await agent.sessionReport())!.gateway).toEqual({ host: "afk-gateway.afk-cell-fixture.svc.cluster.local", applied: ordersDigest(stopped), served: null, rejected: [], replicas: [], trades: [] });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("an eval pod's token on the gateway (AFK-4320)", () => {
  it("reaches the model as its session, and on the proxy is kept off the hub and never open", () => {
    const proxy = tokenLua(orders(), false, ["machines.afk.example.com"]);
    expect(proxy).toContain('local EVAL = "eval"');
    // Not unreviewed: the model listener serves it, injecting its session's credential.
    expect(proxy).toContain('local UNREVIEWED = {["check"]=true,["build"]=true,["environment"]=true,["replay"]=true}');
    // The research test, the hub's domain included, marks its proxy requests for refusal.
    expect(proxy).toMatch(/elseif not MODEL and \(id\.job == "research" or id\.job == EVAL\) then[\s\S]{0,400}hd:replace\("x-afk-refuse", research_refused\(hd:get\(":authority"\)\)/);
    // An open product's eval pod is held to its variant all the same.
    expect(proxy).toContain('local open = id.job ~= EVAL and (OPEN[id.product] or id.job == "research") and true or false');
  });
});

describe("a session's tunnel to the cell or a private address (AFK-1560)", () => {
  it("marks every session's request for refusal by private_refused, after its identity is set, and keeps the hub's domain to research and unreviewed code", () => {
    const lua = tokenLua(orders(), false, ["machines.afk.example.com"]);
    const marked = lua.indexOf('local refused = private_refused(hd:get(":authority"))');
    expect(marked).toBeGreaterThan(lua.indexOf("pcall(identity"));
    expect(lua.slice(lua.indexOf("if UNREVIEWED[id.job] then"), marked)).toContain("elseif not MODEL then");
    // The private test names no hub; the research test is it plus the hub.
    const priv = lua.slice(lua.indexOf("local function private_refused"), lua.indexOf("local function research_refused"));
    expect(priv).not.toContain("HUB");
    expect(priv).toContain("ipairs(LOCAL_SUFFIXES)");
    expect(lua).toMatch(/local LOCAL_SUFFIXES = \{[^}]*"\.svc", "\.cluster\.local"/);
    expect(lua.slice(lua.indexOf("local function research_refused"))).toMatch(/^local function research_refused\(authority\)\n  if private_refused\(authority\) then return true end/);
    // The model listener carries no mark: it reaches only the model.
    expect(tokenLua(orders(), true)).toContain('hd:remove("x-afk-refuse")');
  });

  it("refuses a session's CONNECT to a cluster name or a 10.x address with 403 before its open product's tunnel, logged under the session", () => {
    const vhosts = proxyRoutes(files(orders()));
    for (const host of ["*", "registry.npmjs.org:443"]) {
      const v = vhosts.find((x) => x.domains.includes(host));
      const connect = v.routes.find((r: any) => r.match.connect_matcher);
      expect(connect.match.headers).toEqual([{ name: "x-afk-refuse", string_match: { exact: "1" } }]);
      expect(connect.direct_response.status).toBe(403);
      // Before the open switch's tunnel, so an open product's session is refused too.
      const open = v.routes.findIndex((r: any) => r.match.headers?.some((h: any) => h.name === "x-afk-open"));
      if (open >= 0) expect(v.routes.indexOf(connect)).toBeLessThan(open);
    }
    // The access log names the session the token checked out as, so the 403 is logged under it.
    const proxy = lds(files(orders())).find((l) => l.name === "proxy");
    expect(JSON.stringify(proxy.filter_chains[0].filters[0].typed_config.access_log)).toContain("%FILTER_STATE(afk.session:PLAIN)%");
  });
});

describe("a journey replay on a staging place (AFK-6584)", () => {
  const STG = "stg.afk.example.com";
  const withReplay = () => {
    const o = orders();
    o.clients[0].products.push({ id: "p-shut", job: "replay", open: false, entries: [{ host: STG, mode: "inspect", upgrades: ["websocket"], inject: [{ header: "authorization", credential: "c1-p-shut-stg" }] }] });
    return o;
  };

  it("lets a replay's pod reach its staging place's host under the hub's domain, that host alone, and keeps it unreviewed", () => {
    const o = withReplay();
    // Only a replay variant's host with a token put in: never a session's, nor one with nothing put in.
    o.clients[0].products.push({ id: "p-shut", job: "replay", open: false, entries: [{ host: "plain.afk.example.com", mode: "inspect" }] });
    o.clients[0].products.push({ id: "p-shut", job: "check", open: false, entries: [{ host: "other.afk.example.com", mode: "inspect", inject: [{ header: "authorization", credential: "x" }] }] });
    expect(replayHosts(o)).toEqual([STG]);
    const lua = tokenLua(o, false, ["machines.afk.example.com"]);
    expect(lua).toContain('local REPLAY = "replay"');
    expect(lua).toContain(`local REPLAY_HOSTS = {["${STG}"]=true}`);
    // The hub's domain is still refused to every unreviewed job but a replay, and to a replay but at that host.
    const marked = lua.slice(lua.indexOf("if UNREVIEWED[id.job] then"), lua.indexOf("elseif not MODEL and (id.job"));
    expect(marked).toContain("local refused = research_refused(hd:get(\":authority\"))");
    expect(marked).toContain('if refused and id.job == REPLAY and REPLAY_HOSTS[host_of(hd:get(":authority")) or ""] then refused = false end');
    expect(marked).toContain('hd:replace("x-afk-refuse", refused and "1" or "0")');
    // Never on the model listener: a replay reaches no model.
    expect(tokenLua(o, true)).toContain('local UNREVIEWED = {["check"]=true,["build"]=true,["environment"]=true,["replay"]=true}');
  });

  it("routes the staging host signed in for the replay variant alone, never a check's or a session's", () => {
    const { routing: r } = rendered(withReplay());
    expect(verdict(r, "p-shut", "replay", `${STG}:443`)).not.toBeNull();
    expect(verdict(r, "p-shut", "check", `${STG}:443`)).toBeNull();
    expect(verdict(r, "p-shut", "", `${STG}:443`)).toBeNull();
    expect(verdict(r, "p-shut", "ops_manager", `${STG}:443`)).toBeNull();
  });
});

describe("a click op's run or driver at a full copy's stand-in (AFK-11432)", () => {
  const pem = "-----BEGIN CERTIFICATE-----\\nfixture\\n-----END CERTIFICATE-----\\n";
  const stand = { host: "afk.localhost", mode: "inspect" as const, standIn: true, upstreamCa: pem, rules: [{ methods: ["GET", "HEAD", "POST"], path: "^/stand-in/.*" }] };
  const withRun = () => {
    const o = orders();
    o.clients[0].products.push({ id: "p-shut", session: "run-1", open: false, closed: true, entries: [stand, { host: "fixture.example", mode: "tunnel" }] });
    return o;
  };

  it("lets the click op job reach the host its closed session variant flags, that host alone, past the refusal of private names", () => {
    const o = withRun();
    // Never a host flagged on a job's variant, an open session's, a tunnelled entry, or a .localhost name nobody flagged.
    o.clients[0].products.push({ id: "p-shut", job: "check", open: false, entries: [{ ...stand, host: "job.afk.localhost" }] });
    o.clients[0].products.push({ id: "p-shut", session: "s-open", open: false, entries: [{ ...stand, host: "open.afk.localhost" }] });
    o.clients[0].products.push({ id: "p-shut", session: "run-2", open: false, closed: true, entries: [{ host: "tunnel.afk.localhost", mode: "tunnel", standIn: true }, { host: "other.afk.localhost", mode: "inspect" }] });
    expect(standInHosts(o)).toEqual(["afk.localhost"]);
    const lua = tokenLua(o, false, ["machines.afk.example.com"]);
    expect(lua).toContain('local CLICK_OP = "click_op"');
    expect(lua).toContain('local STAND_INS = {["afk.localhost"]=true}');
    // Lifted for the click op job alone, on a reviewed session's private test: unreviewed code and research still meet theirs whole.
    const marked = lua.slice(lua.indexOf("elseif not MODEL then"), lua.indexOf("else\n    hd:remove(\"x-afk-refuse\")"));
    expect(marked).toContain('local refused = private_refused(hd:get(":authority"))');
    expect(marked).toContain('if refused and id.job == CLICK_OP and STAND_INS[host_of(hd:get(":authority")) or ""] then refused = false end');
    expect(marked).toContain('hd:replace("x-afk-refuse", refused and "1" or "0")');
    expect(lua.slice(lua.indexOf("if UNREVIEWED[id.job] then"), lua.indexOf("elseif not MODEL then"))).not.toContain("STAND_INS");
    // With no stand-in run live, nothing is lifted.
    expect(tokenLua(orders(), false, ["machines.afk.example.com"])).toContain("local STAND_INS = {}");
  });

  it("routes the stand-in for its own session alone, and trusts the copy's CA for it alone", () => {
    const { files: f, routing: r } = rendered(withRun(), ["httpbin.org", "afk.localhost"]);
    expect(verdict(r, "p-shut", "click_op", "afk.localhost:443", false, null, "run-1")).toMatch(/^inspect-afk-localhost-443-/);
    for (const session of ["s-other", "run-2"]) expect(verdict(r, "p-shut", "click_op", "afk.localhost:443", false, null, session)).toBeNull();
    const up = cds(f).find((c) => c.name.startsWith("up-") && c.name.includes("afk-localhost"));
    expect(up.transport_socket.typed_config.common_tls_context.validation_context.trusted_ca).toEqual({ inline_string: pem });
    const other = cds(f).find((c) => c.name.startsWith("up-") && c.name.includes("httpbin"));
    expect(other.transport_socket.typed_config.common_tls_context.validation_context.trusted_ca).not.toEqual({ inline_string: pem });
  });

  it("dials the door's Service for the stand-in's host where its entry names one, its name still the host's, and never for an entry not flagged", () => {
    const door = "afk-door.envoy-gateway-system.svc.cluster.local";
    const o = withRun();
    o.clients[0].products[o.clients[0].products.length - 1].entries[0] = { ...stand, address: door };
    o.clients[0].products.push({ id: "p-shut", session: "run-2", open: false, closed: true, entries: [{ host: "httpbin.org", mode: "inspect", address: door }] });
    const { files: f } = rendered(o, ["httpbin.org", "afk.localhost"]);
    const ups = cds(f).filter((c) => c.name.startsWith("up-"));
    const at = (c: any) => c.load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address;
    const stood = ups.find((c) => c.name.includes("afk-localhost"));
    expect(at(stood)).toEqual({ address: door, port_value: 443 });
    expect(stood.transport_socket.typed_config.sni).toBe("afk.localhost");
    expect(stood.transport_socket.typed_config.common_tls_context.validation_context.match_typed_subject_alt_names).toEqual([{ san_type: "DNS", matcher: { exact: "afk.localhost" } }]);
    // An address on an entry the plan didn't flag is never dialled: the host is.
    for (const c of ups.filter((c) => c.name.includes("httpbin"))) expect(at(c).address).toBe("httpbin.org");
  });
});

describe("a proof's read-only driver on a staging place (AFK-6794)", () => {
  const STG = "stg.afk.example.com";
  const entry = { host: STG, mode: "inspect" as const, rules: [{ methods: ["GET", "HEAD"] }], inject: [{ header: "authorization", credential: "c1-p-shut-proof-s-reader" }] };

  it("routes the staging host signed in for the session that leased it alone, and refuses it every method but GET and HEAD", () => {
    const o = orders();
    o.clients[0].products.push({ id: "p-shut", session: "s-reader", open: false, entries: [...o.clients[0].products[1].entries, entry] });
    const { files: f, routing: r } = rendered(o, ["httpbin.org", STG], ["c1-claude", "c1-p-ops-token", "c1-p-shut-proof-s-reader"]);
    const key = `${STG}:443`;
    const held = verdict(r, "p-shut", "do", key, false, null, "s-reader");
    expect(held).not.toBeNull();
    const listener = listenerOf(f, held);
    expect(listener.filter_chains[0].filters[0].typed_config.http_filters.map((x: any) => x.name)).toContain("envoy.filters.http.credential_injector");
    const routes = listener.filter_chains[0].filters[0].typed_config.route_config.virtual_hosts[0].routes;
    expect(routes[0].match.headers).toEqual([{ name: ":method", string_match: { safe_regex: { regex: "GET|HEAD" } } }]);
    expect(routes.at(-1).direct_response.status).toBe(403);
    // Every other session, and every job's and product's variant, is refused the host.
    for (const job of ["do", "ops_manager", "replay", "check", ""]) expect(verdict(r, "p-shut", job, key, false, null, "s-other")).toBeNull();
    // A Do's session is reviewed: the hub's domain isn't refused to it, so the host its own variant names is reached.
    const lua = tokenLua(o, false, ["machines.afk.example.com"]);
    expect(lua).toContain(`local REPLAY_HOSTS = {}`);
  });
});

describe("the agent's writes", () => {
  it("leaves a ConfigMap alone when only its keys' order differs, since every write reloads Envoy", () => {
    expect(sameData({ "lds.yaml": "a", "cds.yaml": "b" }, { "cds.yaml": "b", "lds.yaml": "a" })).toBe(true);
    expect(sameData({ "lds.yaml": "a" }, { "lds.yaml": "a", "cds.yaml": "b" })).toBe(false);
    expect(sameData(null, {})).toBe(true);
  });
});

describe("a research session at the gateway (AFK-1007)", () => {
  it("refuses research the hub's domain, IP literals and local names, and keeps its open web open after a switch", () => {
    const lua = tokenLua(orders(), false, ["machines.afk.example.com"]);
    expect(lua).toContain('["machines.afk.example.com"]=true');
    expect(lua).toContain('["afk.example.com"]=true');
    // Refused by its route after its identity is set, never answered in Lua, so the log names its pod (AFK-1384).
    const marked = lua.indexOf('elseif not MODEL and (id.job == "research" or id.job == EVAL) then');
    expect(marked).toBeGreaterThan(lua.indexOf("pcall(identity"));
    expect(lua.slice(marked, lua.indexOf("elseif not MODEL then"))).toContain('hd:replace("x-afk-refuse", research_refused(hd:get(":authority"))');
    expect(lua).not.toContain("a research session reaches the open web only");
    expect(lua).toContain('(OPEN[id.product] or id.job == "research")');
    expect(hubDomains(["hub.example.com"])).toEqual(["hub.example.com"]);
    expect(hubDomains(["Machines.AFK.Example.com."])).toEqual(["machines.afk.example.com", "afk.example.com"]);
  });

  it("gives research its own variant: none of its product's inspected hosts or credentials", () => {
    const o = orders();
    o.clients[0].products.push({ id: "p-shut", job: "research", open: true, entries: [] });
    const { routing: r } = rendered(o);
    expect(verdict(r, "p-shut", "research", "httpbin.org:443")).toBe("tunnel");
    expect(r.plans["p-shut"].research.own).toEqual({});
  });

  it("makes a research pod with nothing of its product's", () => {
    const a = researchPodArgs({ clientId: "c1", session: "0f7c0b1e-1111-4222-8333-444455556666", name: "s-x", job: "research", product: "shop", runnerImage: "r", toolchain: { image: "t", uid: 1000, gid: 1000, path: "/bin" }, resources: { requests: {}, limits: {} }, memoryBytes: 1, ticket: "t", services: [{ name: "db" } as never], files: { name: "f", data: {} }, mise: true, warm: "warm-1536" } satisfies SessionArgs);
    expect(a).toMatchObject({ product: null, services: [], files: null, mise: false, warm: null });
  });
});

describe("an environment's report (AFK-1368)", () => {
  it("relays string values under plain keys, cut to size, and none for no ConfigMap", () => {
    expect(readEnvironmentReport(null)).toBeNull();
    expect(readEnvironmentReport({})).toBeNull();
    expect(readEnvironmentReport({ data: { "release-proof": "{}", "bad key": "x", n: 1 as unknown as string, long: "y".repeat(5000) } })).toEqual({
      "release-proof": "{}",
      long: "y".repeat(4096),
    });
  });
});



describe("a staging cluster's read-only lease (AFK-7223)", () => {
  const KUBE_HOST = "kube.stg.example.com";
  const pem = "-----BEGIN CERTIFICATE-----\\nstaging\\n-----END CERTIFICATE-----\\n";
  const entry = {
    host: KUBE_HOST,
    mode: "inspect" as const,
    upstreamCa: pem,
    rules: [
      { methods: ["GET", "HEAD"] },
      { methods: ["POST"], path: "^/apis/authorization\\.k8s\\.io/v1/selfsubjectaccessreviews$" },
      { methods: ["POST"], path: "^/apis/authorization\\.k8s\\.io/v1/selfsubjectrulesreviews$" },
    ],
    inject: [{ header: "authorization", credential: "c1-p-shut-stgkube-s-reader" }],
  };

  it("routes the API host for the leasing session alone, against staging's CA, reads and can-i's self-reviews alone, with no upgrade", () => {
    const o = orders();
    o.clients[0].products.push({ id: "p-shut", session: "s-reader", open: false, entries: [...o.clients[0].products[1].entries, entry] });
    const { files: f, routing: r } = rendered(o, ["httpbin.org", KUBE_HOST], ["c1-claude", "c1-p-ops-token", "c1-p-shut-stgkube-s-reader"]);
    const key = `${KUBE_HOST}:443`;
    const held = verdict(r, "p-shut", "do", key, false, null, "s-reader");
    expect(held).not.toBeNull();
    const listener = listenerOf(f, held);
    const hcm = listener.filter_chains[0].filters[0].typed_config;
    expect(hcm.http_filters.map((x: any) => x.name)).toContain("envoy.filters.http.credential_injector");
    expect(hcm.upgrade_configs ?? []).toEqual([]);
    const routes = hcm.route_config.virtual_hosts[0].routes;
    expect(routes.map((x: any) => [x.match.prefix ?? x.match.safe_regex?.regex, x.match.headers?.[0]?.string_match?.safe_regex?.regex ?? null, !!x.direct_response])).toEqual([
      ["/", "GET|HEAD", false],
      ["^/apis/authorization\\.k8s\\.io/v1/selfsubjectaccessreviews$", "POST", false],
      ["^/apis/authorization\\.k8s\\.io/v1/selfsubjectrulesreviews$", "POST", false],
      ["/", null, true],
    ]);
    expect(routes.at(-1).direct_response.status).toBe(403);
    const up = cds(f).find((c) => c.name.startsWith("up-") && c.name.includes("kube"));
    expect(up.transport_socket.typed_config.common_tls_context.validation_context.trusted_ca).toEqual({ inline_string: pem });
    for (const job of ["do", "ops_manager", "replay", "check", ""]) expect(verdict(r, "p-shut", job, key, false, null, "s-other")).toBeNull();
  });
});

describe("an inspected host with its own CA (AFK-1933)", () => {
  it("trusts that CA alone, inline, and still matches the host's name", () => {
    const pem = "-----BEGIN CERTIFICATE-----\\nfixture\\n-----END CERTIFICATE-----\\n";
    const o = orders();
    o.clients[0].products[1].entries = [{ host: "httpbin.org", mode: "inspect", upstreamCa: pem }];
    const up = cds(files(o)).find((c) => c.name.startsWith("up-") && c.name.includes("httpbin"));
    const ctx = up.transport_socket.typed_config.common_tls_context.validation_context;
    expect(ctx.trusted_ca).toEqual({ inline_string: pem });
    expect(ctx.match_typed_subject_alt_names).toEqual([{ san_type: "DNS", matcher: { exact: "httpbin.org" } }]);
  });
});

describe("a gateway behind an outer proxy (AFK-1562, AFK-2633)", () => {
  const via = (outer: Parameters<typeof renderGateway>[4]) => renderGateway(orders(), new Set(["httpbin.org"]), new Set(["c1-claude", "c1-p-ops-token"]), [], outer).files;
  const vhost = (f: Record<string, string>, domain: string) => proxyRoutes(f).find((v) => v.domains.includes(domain));
  const tunnelRoute = (v: any) => v.routes.find((r: any) => r.match.connect_matcher && r.match.headers?.[0]?.string_match?.exact === "tunnel");
  const plainRoute = (v: any) => v.routes.find((r: any) => r.match.prefix && r.match.headers?.[0]?.string_match?.exact === "tunnel");

  it("sends an outer afk gateway every tunnel and upstream TLS with the environment's token, as before", () => {
    const f = via("outer-gw.example:3128");
    const t = tunnelRoute(vhost(f, "registry.npmjs.org:443"));
    expect(t.route.cluster).toBe("outer");
    expect(t.request_headers_to_add[0].header.key).toBe("proxy-authorization");
    const tunnel = lds(f).find((l) => l.name.startsWith("tunnel-up-model-") || l.name.startsWith("tunnel-up-httpbin"));
    expect(tunnel.filter_chains[0].filters[0].typed_config.tunneling_config.headers_to_add[0].header.key).toBe("proxy-authorization");
    expect(cds(f).find((c) => c.name === "outer").typed_extension_protocol_options).toBeUndefined();
  });

  it("sends an installation's proxy no token, and plain HTTP in absolute form", () => {
    const f = via({ address: "proxy.corp.example:8080", token: false, noProxy: [] });
    const v = vhost(f, "registry.npmjs.org:443");
    expect(tunnelRoute(v).route.cluster).toBe("outer");
    expect(tunnelRoute(v).request_headers_to_add).toBeUndefined();
    expect(plainRoute(v).route.cluster).toBe("outer");
    const any = proxyRoutes(f).find((x) => x.name === "any");
    expect(tunnelRoute(any).route.cluster).toBe("outer");
    // An inspected host's TLS rides a CONNECT there, with no token, and trusts the bundle with the installation's CA.
    const up = cds(f).find((c) => c.name.startsWith("up-") && c.name.includes("httpbin"));
    expect(up.transport_socket.typed_config.transport_socket.typed_config.common_tls_context.validation_context.trusted_ca).toEqual({ filename: "/etc/afk/upstream/bundle.crt" });
    const tunnel = lds(f).find((l) => l.name === `tunnel-${up.name}`);
    expect(tunnel.filter_chains[0].filters[0].typed_config.tunneling_config).toEqual({ hostname: "httpbin.org:443" });
    const outer = cds(f).find((c) => c.name === "outer");
    expect(outer.type).toBe("STRICT_DNS");
    expect(outer.load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address).toEqual({ address: "proxy.corp.example", port_value: 8080 });
    expect(outer.typed_extension_protocol_options["envoy.extensions.upstreams.http.v3.HttpProtocolOptions"].explicit_http_config).toEqual({ http_protocol_options: { send_fully_qualified_url: true } });
    expect(JSON.stringify(f)).not.toContain("AFK_EGRESS_AUTH");
  });

  it("lets the hosts its no-proxy list names leave directly, by name or suffix", () => {
    const f = via({ address: "10.0.0.5:3128", token: false, noProxy: ["registry.npmjs.org", ".anthropic.com", "*.githubusercontent.com"] });
    expect(tunnelRoute(vhost(f, "registry.npmjs.org:443")).route.cluster).toBe("dfp");
    expect(tunnelRoute(vhost(f, "*.githubusercontent.com:443")).route.cluster).toBe("dfp");
    expect(tunnelRoute(vhost(f, "httpbin.org:443")).route.cluster).toBe("outer");
    expect(tunnelRoute(proxyRoutes(f).find((x) => x.name === "any")).route.cluster).toBe("outer");
    // The model's upstream goes direct: no tunnel listener, the image's roots.
    const model = cds(f).find((c) => c.name === "up-model-anthropic");
    expect(model.type).toBe("LOGICAL_DNS");
    expect(model.transport_socket.typed_config.common_tls_context.validation_context.trusted_ca).toEqual({ filename: "/etc/ssl/certs/ca-certificates.crt" });
    expect(lds(f).some((l) => l.name === "tunnel-up-model-anthropic")).toBe(false);
    expect(cds(f).find((c) => c.name === "outer").type).toBe("STATIC");
  });

  it("matches a no-proxy entry as a name or a suffix, never a part of a name", () => {
    expect(bypasses(["corp.example"], "corp.example")).toBe(true);
    expect(bypasses(["corp.example"], "git.corp.example")).toBe(true);
    expect(bypasses([".corp.example"], "git.corp.example")).toBe(true);
    expect(bypasses([".corp.example"], "corp.example")).toBe(true);
    expect(bypasses(["*.corp.example"], "git.CORP.example.")).toBe(true);
    expect(bypasses(["corp.example"], "evilcorp.example")).toBe(false);
    expect(bypasses(["", " "], "anything")).toBe(false);
  });

  it("renders as before with no outer proxy", () => {
    expect(via(null)).toEqual(files(orders()));
  });
});

describe("a listed tunnel's SNI held to its host (AFK-13667)", () => {
  const of = (outer: Parameters<typeof renderGateway>[4] = null) => {
    const o = orders({ base: [{ host: "registry.npmjs.org", mode: "tunnel" }, { host: "deb.example.org", port: 80, mode: "tunnel" }, { host: "ssh.example.org", port: 22, mode: "tunnel" }, { host: "cdn.example.org", port: 8443, mode: "tunnel" }] });
    return renderGateway(o, new Set(["httpbin.org"]), new Set(["c1-claude", "c1-p-ops-token"]), [], outer);
  };
  const listener = (f: Record<string, string>, name: string) => lds(f).find((l) => l.name === name);
  const filters = (l: any) => l.filter_chains[0].filters.map((x: any) => x.name);

  it("sends a listed tunnel to its port's SNI listener, and leaves one on 22 or 80 unread (AFK-13742)", () => {
    const { routing: r } = of();
    expect(r.base["registry.npmjs.org:443"]).toBe("sni");
    expect(r.base["cdn.example.org:8443"]).toBe("sni-8443");
    expect(r.base["ssh.example.org:22"]).toBe("tunnel");
    expect(r.base["deb.example.org:80"]).toBe("tunnel");
    // Behind an outer gateway the outer's way, but where the no-proxy list names the host.
    expect(of("outer-gw.example:3128").routing.base["registry.npmjs.org:443"]).toBe("sni-outer");
    expect(of("outer-gw.example:3128").routing.base["cdn.example.org:8443"]).toBe("sni-outer-8443");
    expect(of({ address: "proxy.corp.example:8080", token: false, noProxy: ["npmjs.org"] }).routing.base["registry.npmjs.org:443"]).toBe("sni");
  });

  it("gives each other port a listed tunnel names an SNI listener pair of its own, which goes out to that port (AFK-13742)", () => {
    const f = of().files;
    const check = listener(f, "sni-8443");
    expect(check.listener_filters.map((x: any) => x.name)).toEqual(["envoy.filters.listener.tls_inspector"]);
    expect(filters(check)).toEqual(["envoy.filters.network.rbac", "envoy.filters.network.tcp_proxy"]);
    expect(check.filter_chains[0].filters[1].typed_config.cluster).toBe("sni-8443-out");
    expect(listener(f, "sni-8443-out").filter_chains[0].filters[0].typed_config.port_value).toBe(8443);
    expect(listener(f, "sni-out").filter_chains[0].filters[0].typed_config.port_value).toBe(443);
    // None on 22 or 80, and none where no listed tunnel names the port.
    expect(lds(f).map((l) => l.name).filter((n) => n.startsWith("sni"))).toEqual(["sni", "sni-out", "sni-8443", "sni-8443-out"]);
    expect(lds(renderGateway(orders(), new Set(["httpbin.org"]), new Set(["c1-claude", "c1-p-ops-token"]), [], null).files).map((l) => l.name).filter((n) => n.startsWith("sni"))).toEqual(["sni", "sni-out"]);
    // The proxy's CONNECT route takes the port's listener as it takes 443's.
    const regex = proxyRoutes(f)[0].routes.find((x: any) => x.route?.cluster_header === "x-afk-cluster").match.headers[1].string_match.safe_regex.regex;
    for (const n of ["sni", "sni-outer", "sni-8443", "sni-outer-8443", "inspect-x"]) expect(new RegExp(regex).test(n)).toBe(true);
    for (const n of ["sni-out", "sni-8443-out", "dfp", "outer"]) expect(new RegExp(regex).test(n)).toBe(false);
  });

  it("refuses by RBAC on the SNI before a second listener resolves it or CONNECTs to it", () => {
    const f = of().files;
    const check = listener(f, "sni");
    expect(check.listener_filters.map((x: any) => x.name)).toEqual(["envoy.filters.listener.tls_inspector"]);
    expect(check.filter_chains).toHaveLength(1);
    expect(check.filter_chains[0].filter_chain_match).toBeUndefined();
    expect(filters(check)).toEqual(["envoy.filters.network.rbac", "envoy.filters.network.tcp_proxy"]);
    const rbac = check.filter_chains[0].filters[0].typed_config.rules;
    expect(rbac.action).toBe("ALLOW");
    expect(JSON.stringify(rbac.policies.listed.condition)).toContain('"requested_server_name"');
    expect(JSON.stringify(rbac.policies.listed.condition)).toContain('"afk.sni"');
    expect(check.filter_chains[0].filters[1].typed_config.cluster).toBe("sni-out");
    expect(filters(listener(f, "sni-out"))).toEqual(["envoy.filters.network.sni_dynamic_forward_proxy", "envoy.filters.network.tcp_proxy"]);
    expect(listener(f, "sni-out").filter_chains[0].filters[1].typed_config.cluster).toBe("dfp");
    expect(listener(f, "sni-outer")).toBeUndefined();
    // The proxy hands the CONNECT's host over, and the route takes the SNI listener as it takes an inspecting one.
    expect(proxyConfig(f).request_headers_to_remove).toContain("x-afk-sni");
    expect(tokenLua(orders(), false)).toContain('hd:replace("x-afk-sni", host_of(hd:get(":authority")) or "")');
  });

  it("goes out through the outer gateway as a CONNECT to the SNI it took, with the environment's token where it takes one", () => {
    const outers: [Parameters<typeof renderGateway>[4], boolean][] = [["outer-gw.example:3128", true], [{ address: "proxy.corp.example:8080", token: false, noProxy: [] }, false]];
    for (const [outer, token] of outers) {
      const out = listener(of(outer).files, "sni-outer-out").filter_chains[0].filters[0].typed_config;
      expect(out.cluster).toBe("outer");
      expect(out.tunneling_config.hostname).toBe("%REQUESTED_SERVER_NAME%:443");
      expect(listener(of(outer).files, "sni-outer-8443-out").filter_chains[0].filters[0].typed_config.tunneling_config.hostname).toBe("%REQUESTED_SERVER_NAME%:8443");
      expect(!!out.tunneling_config.headers_to_add).toBe(token);
      expect(filters(listener(of(outer).files, "sni-outer"))[0]).toBe("envoy.filters.network.rbac");
    }
  });

  it("takes no CONNECT to a listed host on 80, and still routes its plain requests", () => {
    for (const f of [of().files, of("outer-gw.example:3128").files]) {
      const v = proxyRoutes(f).find((x) => x.domains.includes("deb.example.org:80"));
      const tunnelled = (connect: boolean) => v.routes.some((r: any) => !!r.match.connect_matcher === connect && r.match.headers?.[0]?.string_match?.exact === "tunnel");
      expect(tunnelled(true)).toBe(false);
      expect(tunnelled(false)).toBe(true);
      // Any other port's CONNECT is still tunnelled.
      const ssh = proxyRoutes(f).find((x) => x.domains.includes("ssh.example.org:22"));
      expect(ssh.routes.some((r: any) => r.match.connect_matcher && r.match.headers?.[0]?.string_match?.exact === "tunnel")).toBe(true);
    }
  });

  it("reads the SNI listener's line as a refusal of the SNI it met", () => {
    const line = JSON.stringify({ afk: "gateway", layer: "sni", t: "2026-12-10T12:00:00.000Z", session: "s1", client: "c1", product: "p1", job: "do", account: "-", sni: "site.globex.example", details: "rbac_access_denied_matched_policy[none] for CONNECT files.acme.example" });
    expect(parseLogLine(line)).toMatchObject({ layer: "sni", host: "site.globex.example", verdict: "refused", status: 0, details: "rbac_access_denied_matched_policy[none] for CONNECT files.acme.example" });
  });
});

describe("a gateway on a network that re-signs TLS with no proxy to name (AFK-3817)", () => {
  const behind = renderGateway(orders(), new Set(["httpbin.org"]), new Set(["c1-claude", "c1-p-ops-token"]), [], null, true).files;
  const trusted = (c: any) => c.transport_socket.typed_config.common_tls_context.validation_context.trusted_ca;

  it("goes straight out, its upstream TLS trusting the bundle that holds the network's CA", () => {
    expect(cds(behind).some((c) => c.name === "outer")).toBe(false);
    expect(lds(behind).some((l) => l.name.startsWith("tunnel-"))).toBe(false);
    const up = cds(behind).find((c) => c.name.startsWith("up-") && c.name.includes("httpbin"));
    expect(up.type).toBe("LOGICAL_DNS");
    expect(trusted(up)).toEqual({ filename: "/etc/afk/upstream/bundle.crt" });
    expect(trusted(cds(behind).find((c) => c.name === "up-model-anthropic"))).toEqual({ filename: "/etc/afk/upstream/bundle.crt" });
  });

  it("trusts the bundle on the hosts an installation's proxy lets past it, where it names a CA", () => {
    const f = renderGateway(orders(), new Set(["httpbin.org"]), new Set(["c1-claude", "c1-p-ops-token"]), [], { address: "10.0.0.5:3128", token: false, noProxy: [".anthropic.com"] }, true).files;
    const model = cds(f).find((c) => c.name === "up-model-anthropic");
    expect(model.type).toBe("LOGICAL_DNS");
    expect(trusted(model)).toEqual({ filename: "/etc/afk/upstream/bundle.crt" });
  });

  it("differs from going straight out only in what its upstream TLS trusts", () => {
    const straight = files(orders());
    expect(behind["cds.yaml"].replaceAll("/etc/afk/upstream/bundle.crt", "/etc/ssl/certs/ca-certificates.crt")).toBe(straight["cds.yaml"]);
    expect(lds(behind).map((l) => l.name)).toEqual(lds(straight).map((l) => l.name));
  });
});

describe("which config each replica serves (AFK-2972)", () => {
  it("answers on its own port with the config's hash, opening only the files that config names", () => {
    const r = rendered(orders());
    const gen = lds(r.files).find((l) => l.name === "generation");
    expect(gen.address.socket_address.port_value).toBe(GENERATION_PORT);
    const hcm = gen.filter_chains[0].filters[0].typed_config;
    // No access log: the agent's asking is no session's request.
    expect(hcm.access_log).toBeUndefined();
    const code = hcm.http_filters[0].typed_config.default_source_code.inline_string as string;
    expect(code).toContain(`local GENERATION = "${r.generation}"`);
    const opens = JSON.parse(`[${/local OPENS = \{(.*)\}/.exec(code)![1]}]`);
    expect(opens).toEqual([`/etc/afk/certs/${certKey("httpbin.org")}.crt`, `/etc/afk/certs/${certKey("httpbin.org")}.key`, "/etc/afk/creds/c1-claude", "/etc/afk/creds/c1-p-ops-token"]);
    // It opens only those, and the version files beside a slot whose orders carry one (AFK-11195): none here.
    expect([...new Set(code.match(/io\.\w+/g))]).toEqual(["io.open"]);
    expect(code).toContain("local VERSIONS = {}");
    // The hash is of everything but the listener that carries it.
    const without = { ...r.files, "lds.yaml": `${JSON.stringify({ resources: lds(r.files).filter((l) => l.name !== "generation") })}\n` };
    expect(configHash(without)).toBe(r.generation);
    // A certificate arriving changes it.
    expect(rendered(orders(), []).generation).not.toBe(r.generation);
  });

  it("says what it left out, and whose route each was", () => {
    expect(rendered(orders()).short).toEqual([]);
    expect(rendered(orders(), [], []).short).toEqual([
      { host: "httpbin.org", product: "p-shut", job: "" },
      { host: "httpbin.org", product: "p-shut", job: "ops_manager" },
      { credential: "c1-p-ops-token", product: "p-shut", job: "ops_manager" },
      { credential: "c1-claude", client: "c1", account: null },
    ]);
    // An account's slot is the account's.
    const slots = orders({ clients: [{ id: "c1", model: null, accounts: [{ account: "acct-2", header: "x-api-key", credential: "c1-claude-acct-2" }], products: [] }] });
    expect(rendered(slots, [], []).short).toEqual([{ credential: "c1-claude-acct-2", client: "c1", account: "acct-2" }]);
    // A Bedrock account's runtime host, new to the cell, is that account's (AFK-3059).
    const bedrock = orders({
      clients: [
        {
          id: "c1",
          model: null,
          products: [],
          bedrock: [{ account: "acct-3", entry: { host: "bedrock-runtime.eu-west-2.amazonaws.com", mode: "inspect", sigv4: { service: "bedrock", region: "eu-west-2", credential: "c1-claude-acct-3" } } }],
        },
      ],
    });
    expect(rendered(bedrock, [], ["c1-claude-acct-3"]).short).toEqual([{ host: "bedrock-runtime.eu-west-2.amazonaws.com", client: "c1", account: "acct-3" }]);
    // The base list's is everyone's.
    expect(rendered(orders({ base: [{ host: "api.example.com", mode: "inspect" }], clients: [] }), [], []).short).toEqual([{ host: "api.example.com" }]);
  });

  it("answers which listeners Envoy rejected from the admin's one fixed read, carrying nothing of the caller's request (AFK-10349)", () => {
    const r = rendered(orders());
    const code = lds(r.files).find((l) => l.name === "generation").filter_chains[0].filters[0].typed_config.http_filters[0].typed_config.default_source_code.inline_string as string;
    // GET of the exact path alone, so a query or another method meets the 404.
    expect(code).toContain(`if h:headers():get(":method") == "GET" and path == "/rejected" then`);
    const calls = [...code.matchAll(/h:httpCall\((.*)\)/g)].map((m) => m[1]);
    expect(calls).toEqual([`"admin", {[":method"] = "GET", [":path"] = "${REJECTED_READ}", [":authority"] = "admin"}, "", 2000`]);
    expect(REJECTED_READ).toBe("/config_dump?resource=dynamic_listeners&mask=name,error_state.details");
    // The admin on the pod's loopback, as the bootstrap binds it, in cds.yaml so a running replica has it.
    const admin = JSON.parse(r.files["cds.yaml"]).resources.find((c: { name: string }) => c.name === "admin");
    expect(admin.load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address).toEqual({ address: "127.0.0.1", port_value: ADMIN_PORT });
    expect(JSON.parse(r.files["envoy.yaml"]).admin.address.socket_address).toEqual({ address: "127.0.0.1", port_value: ADMIN_PORT });
  });

  it("reads the listeners a replica says Envoy rejected, once each, and nothing from what isn't its answer (AFK-10349)", () => {
    const reason = "regex 'a|b' RE2 program size of 611 > max program size of 100 set for the error level threshold.";
    const dump = {
      configs: [
        { name: "proxy" },
        { name: "read-api.github.com", error_state: { details: reason } },
        // Envoy lists a rejection a second time without its name.
        { error_state: { details: reason } },
      ],
    };
    expect(readRejected(JSON.stringify(dump))).toEqual([{ listener: "read-api.github.com", reason }]);
    expect(readRejected("{}")).toEqual([]);
    expect(readRejected(JSON.stringify({ configs: [{ name: "proxy" }] }))).toEqual([]);
    // A replica from before the route answers its generation on every path, or a 404's empty body.
    for (const bad of ["", "<html>", "null", JSON.stringify({ configs: "x" })]) expect(readRejected(bad)).toBeNull();
  });

  it("cuts a quoted regex out of the reason the hub is told, and any long quote, and caps it (AFK-10349)", () => {
    const regex = "acme/(widgets|gadgets)|globex/.*".repeat(5);
    expect(rejectedReason(`regex '${regex}' RE2 program size of 611 > max program size of 100 set for the error level threshold.`)).toBe(
      "a regex's RE2 program size of 611 > max program size of 100 set for the error level threshold.",
    );
    // Its quote holding a quote of its own.
    expect(rejectedReason(`regex 'it's ${regex}' RE2 program size of 120 > max program size of 100`)).toBe("a regex's RE2 program size of 120 > max program size of 100");
    expect(rejectedReason(`regex '${regex}': invalid`)).toBe("a regex: invalid");
    expect(rejectedReason(`cluster '${"x".repeat(60)}' unknown`)).toBe("cluster '…' unknown");
    expect(rejectedReason("y".repeat(500))).toHaveLength(REJECTED_REASON_MAX);
  });

  it("reads a replica's answer, and nothing else", () => {
    expect(readGeneration(JSON.stringify({ generation: "f".repeat(64), missing: 2 }))).toEqual({ generation: "f".repeat(64), missing: 2 });
    for (const bad of ["", "<html>", JSON.stringify({ generation: "x", missing: 0 }), JSON.stringify({ generation: "f".repeat(64), missing: -1 })]) expect(readGeneration(bad)).toBeNull();
  });
});

describe("what every replica serves, in the agent's report (AFK-2972)", () => {
  const replica = (name: string, ip: string, ready = true) => ({ metadata: { name }, status: { phase: "Running", podIP: ip, conditions: [{ type: "Ready", status: ready ? "True" : "False" }] } });

  function agentWith(env: Record<string, string>, external: { status?: unknown } | null = null) {
    const cfg = readConfig({
      CELL_NAME: "fixture",
      CELL_NAMESPACE: "afk-cell-fixture",
      HUB_MACHINES: "https://machines.example",
      HUB_JOIN: "https://join.example",
      CELL_ZOT_HOST: "zot.example",
      CELL_CLIENT_ROLE: "afk-cell-fixture-client",
      CELL_GATEWAY: "1",
      CELL_OPENBAO: "0",
      CELL_CERT_MANAGER: "0",
      CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
      ...env,
    });
    const pods: any[] = [];
    const serving = new Map<string, string>();
    const agent = new Agent(cfg, {
      async get(p) {
        return p.includes("/externalsecrets/") ? external : null;
      },
      async apply(_p, body) {
        return body;
      },
      async create(_p, body) {
        return body;
      },
      async patch(_p, body) {
        return body;
      },
      async remove() {},
      async list(p) {
        return p.includes("/pods?") ? pods : [];
      },
      async text() {
        return "";
      },
    });
    agent.askReplica = async (url) => {
      const body = serving.get(new URL(url).hostname);
      if (body === undefined) throw new Error("connect ECONNREFUSED");
      return body;
    };
    return { agent, pods, serving };
  }
  const answer = (generation: string, missing = 0) => JSON.stringify({ generation, missing });

  it("names the newest orders every Ready replica has loaded, never only the latest write", async () => {
    const { agent, pods, serving } = agentWith({});
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const a = orders();
      // A change of the config: a revocation alone changes none (AFK-7821).
      const b = orders({ revokedBefore: 1_800_000_000 });
      await agent.reconcileGateway(a);
      const genA = agent.gatewayWrites.at(-1)!.generation;
      await agent.reconcileGateway(b);
      const genB = agent.gatewayWrites.at(-1)!.generation;
      expect(genB).not.toBe(genA);
      // No replica Ready: unknown.
      expect(await agent.gatewayServed()).toBeNull();
      pods.push(replica("gw-1", "10.0.0.1"), replica("gw-2", "10.0.0.2"), replica("gw-3", "10.0.0.3", false));
      serving.set("10.0.0.1", answer(genB)).set("10.0.0.2", answer(genA));
      expect(await agent.gatewayServed()).toEqual({ digest: ordersDigest(a), pending: [] });
      serving.set("10.0.0.2", answer(genB));
      expect(await agent.gatewayServed()).toEqual({ digest: ordersDigest(b), pending: [] });
      // A replica whose secrets haven't synced what its config names counts as the config before.
      serving.set("10.0.0.2", answer(genB, 1));
      expect(await agent.gatewayServed()).toEqual({ digest: ordersDigest(a), pending: [] });
      // One that answers with a config it never rendered, or not at all, leaves it unknown.
      serving.set("10.0.0.2", answer("e".repeat(64)));
      expect(await agent.gatewayServed()).toBeNull();
      serving.delete("10.0.0.2");
      expect(await agent.gatewayServed()).toBeNull();
      // The same config from newer orders is those orders'.
      serving.set("10.0.0.2", answer(genA)).set("10.0.0.1", answer(genA));
      const c = orders({ revoked: { "s-old": 1000 }, credentials: [] });
      await agent.reconcileGateway({ ...c, publicKey: a.publicKey });
      expect(agent.gatewayWrites.map((w) => w.generation)).toEqual([genB, genA]);
      expect((await agent.sessionReport())!.gateway!.served).toEqual({ digest: ordersDigest({ ...c, publicKey: a.publicKey }), pending: [] });
    } finally {
      spy.mockRestore();
    }
  });

  it("reports the listeners Envoy rejected on each Ready replica though it serves the newest generation, logging each once (AFK-10349)", async () => {
    const { agent, pods } = agentWith({});
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((l) => (lines.push(String(l)), true));
    const warn = vi.spyOn(process.stderr, "write").mockImplementation((l) => (lines.push(String(l)), true));
    try {
      const a = orders();
      await agent.reconcileGateway(a);
      const gen = agent.gatewayWrites.at(-1)!.generation;
      pods.push(replica("gw-1", "10.0.0.1"), replica("gw-2", "10.0.0.2"), replica("gw-3", "10.0.0.3", false));
      const regex = "acme/(widgets|gadgets)".repeat(8);
      const reason = `regex '${regex}' RE2 program size of 611 > max program size of 100 set for the error level threshold.`;
      const rejectedOn = new Set(["10.0.0.2", "10.0.0.3"]);
      agent.askReplica = async (url) => {
        const u = new URL(url);
        if (u.pathname === "/generation") return answer(gen);
        return JSON.stringify({ configs: [{ name: "proxy" }, ...(rejectedOn.has(u.hostname) ? [{ name: "read-api.github.com", error_state: { details: reason } }] : [])] });
      };
      const report = async () => (await agent.sessionReport())!.gateway!;
      const first = await report();
      // Every replica answers the newest generation, so what it serves is unchanged.
      expect(first.served).toEqual({ digest: ordersDigest(a), pending: [] });
      // Only the Ready replica is read, and the hub is told the reason with the regex cut out.
      expect(first.rejected).toEqual([{ replica: "gw-2", listener: "read-api.github.com", reason: "a regex's RE2 program size of 611 > max program size of 100 set for the error level threshold." }]);
      const logged = () => lines.filter((l) => l.includes("rejected listener"));
      expect(logged()).toHaveLength(1);
      // The whole reason, the regex in it, stays in the agent's log.
      expect(logged()[0]).toContain(`gateway: replica gw-2 rejected listener read-api.github.com: ${reason}`);
      await report();
      expect(logged()).toHaveLength(1);
      // Mended, it reports none; rejected again, it logs again.
      rejectedOn.clear();
      expect((await report()).rejected).toEqual([]);
      rejectedOn.add("10.0.0.1");
      expect((await report()).rejected).toEqual([expect.objectContaining({ replica: "gw-1" })]);
      expect(logged()).toHaveLength(2);
      // A replica whose config is older than the route answers no dump: nothing is read from it.
      agent.askReplica = async (url) => (new URL(url).pathname === "/generation" ? answer(gen) : "");
      expect((await report()).rejected).toEqual([]);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  it("waits on what is on its way: a certificate asked of cert-manager, a credential its ExternalSecret syncs", async () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const withSlot = orders({ credentials: [{ key: "c1-claude", client: CLIENT.id, remoteKey: "afk/clients/c1/claude", property: "value" }] });
      // A slim cell: no cert-manager, no OpenBao. A certificate it mints is never waited on (AFK-10161).
      const slim = agentWith({});
      await slim.agent.reconcileGateway(withSlot);
      expect(slim.agent.gatewayWrites.at(-1)!.pending).toEqual([]);

      const syncing = agentWith({ CELL_OPENBAO: "1", CELL_CERT_MANAGER: "1" }, { status: { conditions: [{ type: "Ready", status: "True" }] } });
      syncing.agent.served.set(CLIENT.id, CLIENT);
      await syncing.agent.reconcileGateway(withSlot);
      expect(syncing.agent.gatewayWrites.at(-1)!.pending).toEqual([
        { host: "httpbin.org", product: "p-shut", job: "" },
        { host: "httpbin.org", product: "p-shut", job: "ops_manager" },
        { credential: "c1-claude", client: "c1", account: null },
      ]);

      // In error, its ExternalSecret brings nothing: not waited on.
      const failing = agentWith({ CELL_OPENBAO: "1", CELL_CERT_MANAGER: "1" }, { status: { conditions: [{ type: "Ready", status: "False", reason: "SecretSyncedError" }] } });
      failing.agent.served.set(CLIENT.id, CLIENT);
      await failing.agent.reconcileGateway(withSlot);
      expect(failing.agent.gatewayWrites.at(-1)!.pending.filter((p) => p.credential)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the certificates a cell with no cert-manager mints itself (AFK-10161)", () => {
  const now = Date.parse("2026-11-25T12:00:00Z");
  const ca = mintGatewayCa("fixture", now);
  const host = mintHostCertificate("registry.npmjs.org", ca, now);

  it("mints a CA that may sign, and a host's certificate from it that serves that host alone", () => {
    const c = new X509Certificate(ca.crt);
    expect([c.ca, c.subject, c.issuer, c.verify(c.publicKey)]).toEqual([true, "CN=afk gateway CA (fixture)", "CN=afk gateway CA (fixture)", true]);
    expect(c.keyUsage).toBeUndefined();
    const h = new X509Certificate(host.crt);
    expect([h.ca, h.subject, h.issuer, h.subjectAltName]).toEqual([false, "CN=registry.npmjs.org", c.subject, "DNS:registry.npmjs.org"]);
    expect(h.verify(c.publicKey)).toBe(true);
    expect(h.checkIssued(c)).toBe(true);
    expect(h.checkHost("registry.npmjs.org")).toBe("registry.npmjs.org");
    expect(h.checkHost("github.com")).toBeUndefined();
    expect(h.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
    expect(h.publicKey.asymmetricKeyDetails).toEqual({ namedCurve: "prime256v1" });
    expect(Date.parse(h.validTo) - now).toBe(MINTED.hostMs);
    expect(host.key).toMatch(/^-----BEGIN EC PRIVATE KEY-----/);
    expect(h.checkPrivateKey(createPrivateKey(host.key))).toBe(true);
  });

  it("holds a certificate good until its renewal margin, and only from the CA it names", () => {
    expect(mintedGood(host.crt, now, ca.crt)).toBe(true);
    expect(mintedGood(host.crt, now + MINTED.hostMs - MINTED.renewMs - 1000, ca.crt)).toBe(true);
    expect(mintedGood(host.crt, now + MINTED.hostMs - MINTED.renewMs + 1000, ca.crt)).toBe(false);
    expect(mintedGood(host.crt, now, mintGatewayCa("fixture", now).crt)).toBe(false);
    expect(mintedGood(ca.crt, now)).toBe(true);
    expect(mintedGood(null, now)).toBe(false);
    expect(mintedGood("not a certificate", now)).toBe(false);
  });

  it("dates past 2049 in GeneralizedTime, which a CA's ten years reach", () => {
    const late = Date.parse("2045-06-01T00:00:00Z");
    const c = new X509Certificate(mintGatewayCa("fixture", late).crt);
    expect(new Date(c.validTo).getUTCFullYear()).toBe(2055);
  });
});
