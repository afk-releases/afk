import { describe, expect, it, vi } from "vitest";
import { Agent, readConfig } from "./agent.mts";
import { renderGateway, VERSION_SUFFIX, type GatewayOrders } from "./gateway.mts";
import { CLIENT } from "./pooled-cell.fixture.ts";
import { kiroEntries } from "../src/lib/gateway/orders.ts";
import { forgetGatewayApplied, gatewayCarries, ordersDigest, ordersReported, ordersSent } from "../src/lib/cells/gateway-applied.ts";
import { awaitGatewayRoute } from "../src/lib/cells/ask.ts";
import { generateKeyPairSync } from "node:crypto";

/*
 * AFK-11195: a Kiro sign-in slot's token is replaced in place, a sign-in
 * again's, a renewal's or a boot's first write, so its key is in the
 * gateway's credentials Secret before and after. The hub writes a version
 * beside it and the orders carry it: the agent reads the slot's value and
 * version in one read, and counts the slot on its way while the Secret holds
 * another version, so a start on its route waits for the new token.
 */
const REGION = "eu-central-1";
const SLOT = "c1-claude-acctsignin";
const API = "c1-claude-acctapi";
const PROFILE = "arn:aws:codewhisperer:eu-central-1:000000000000:profile/STANDINSIGNIN";
const OLD = "0123456789abcdef";
const NEW = "fedcba9876543210";
const pub = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();
const b64 = (s: string) => Buffer.from(s).toString("base64");
const ns = "/api/v1/namespaces/afk-cell-fixture";

function orders(version: string | null): GatewayOrders {
  return {
    publicKey: pub,
    revoked: {},
    base: [],
    credentials: [
      { key: SLOT, client: CLIENT.id, remoteKey: "afk/clients/c1/claude-accounts/acct-signin", property: "value", ...(version ? { version } : {}) },
      { key: API, client: CLIENT.id, remoteKey: "afk/clients/c1/claude-accounts/acct-api", property: "value" },
    ],
    clients: [
      {
        id: CLIENT.id,
        model: null,
        products: [{ id: "p1", open: false, entries: [] }],
        accounts: [{ account: "acct-api", header: "x-api-key", credential: API }],
        kiro: [{ account: "acct-signin", entries: kiroEntries(REGION, SLOT, PROFILE) }],
      },
    ],
  };
}

/** An agent on a cell with OpenBao and no cert-manager, its kube a map, and the credentials Secret as `held` says. */
function agentWith(held: Record<string, string>) {
  const objects = new Map<string, any>();
  objects.set(`${ns}/secrets/afk-gateway-credentials`, { data: Object.fromEntries(Object.entries(held).map(([k, v]) => [k, b64(v)])) });
  objects.set(`/apis/external-secrets.io/v1/namespaces/afk-cell-fixture/externalsecrets/afk-gateway-credentials`, { status: { conditions: [{ type: "Ready", status: "True" }] } });
  const applied: Record<string, any> = {};
  const cfg = readConfig({
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example",
    HUB_JOIN: "https://join.example",
    CELL_ZOT_HOST: "zot.example",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    CELL_GATEWAY: "1",
    CELL_OPENBAO: "1",
    CELL_CERT_MANAGER: "0",
    CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  });
  const agent = new Agent(cfg, {
    async get(p) {
      return objects.get(p) ?? null;
    },
    async apply(p, body: any) {
      applied[p] = body;
      // The credentials' ExternalSecret keeps its status; everything else the agent writes reads back as written.
      if (!p.includes("/externalsecrets/")) objects.set(p, body);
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
  agent.served.set(CLIENT.id, CLIENT);
  const hold = (next: Record<string, string>) => objects.set(`${ns}/secrets/afk-gateway-credentials`, { data: Object.fromEntries(Object.entries(next).map(([k, v]) => [k, b64(v)])) });
  const externalSecret = () => Object.entries(applied).find(([p]) => p.includes("/externalsecrets/"))?.[1];
  return { agent, hold, externalSecret };
}

const signIn = { client: CLIENT.id, product: "p1", job: "do", account: "acct-signin" };
const onKey = { client: CLIENT.id, product: "p1", job: "do", account: "acct-api" };

describe("a Kiro sign-in slot replaced in place (AFK-11195)", () => {
  it("reads the slot's value and version in one read, and holds a start on its route until the Secret holds the orders' version", async () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      // A sign-in again: the hub has written the new token and its version, and the Secret still holds the token before.
      const { agent, hold, externalSecret } = agentWith({ [SLOT]: "Bearer old", [`${SLOT}${VERSION_SUFFIX}`]: OLD, [API]: "sk-ant-not-a-key" });
      const o = orders(NEW);
      const t0 = Date.now();
      await agent.reconcileGateway(o, t0);
      // One read of the slot, its value as its key and its version beside it; the key-held slot keeps its one property.
      const spec = externalSecret().spec;
      expect(spec.data).toEqual([{ secretKey: API, sourceRef: { storeRef: { name: "openbao-gateway-personal", kind: "SecretStore" } }, remoteRef: { key: "afk/clients/c1/claude-accounts/acct-api", property: "value" } }]);
      expect(spec.dataFrom).toEqual([
        {
          sourceRef: { storeRef: { name: "openbao-gateway-personal", kind: "SecretStore" } },
          extract: { key: "afk/clients/c1/claude-accounts/acct-signin" },
          rewrite: [{ regexp: { source: "^value$", target: SLOT } }, { regexp: { source: "^version$", target: `${SLOT}${VERSION_SUFFIX}` } }],
        },
      ]);
      // The slot is still served, since its token may still work, but it is on its way.
      const write = agent.gatewayWrites.at(-1)!;
      expect(write.pending).toEqual([{ credential: SLOT, client: CLIENT.id, account: "acct-signin" }]);

      // The hub, told what every replica serves: a start on the sign-in waits, one on the other account doesn't.
      forgetGatewayApplied("fixture");
      ordersSent("fixture", o, t0);
      ordersReported("fixture", { applied: ordersDigest(o), served: { digest: ordersDigest(o), pending: write.pending } }, t0);
      expect(gatewayCarries("fixture", signIn, t0)).toEqual({ carried: false, waitingOn: [`credential ${SLOT}`] });
      expect(gatewayCarries("fixture", onKey, t0)).toEqual({ carried: true });
      // And never past GATEWAY_WAIT_MS: at the cap the start goes on, naming what it still waited on.
      const notes: string[] = [];
      expect(await awaitGatewayRoute("fixture", "Fixture", signIn, t0, (l) => void notes.push(l), 1_000)).toBeGreaterThanOrEqual(1_000);
      expect(notes.at(-1)).toBe(`Fixture's gateway still waited on credential ${SLOT} after 1 s, so this starts anyway`);

      // The Secret takes the new token and its version: nothing on its way, and the start goes.
      hold({ [SLOT]: "Bearer new", [`${SLOT}${VERSION_SUFFIX}`]: NEW, [API]: "sk-ant-not-a-key" });
      await agent.reconcileGateway(o, t0 + 61_000);
      const after = agent.gatewayWrites.at(-1)!;
      expect(after.pending).toEqual([]);
      ordersReported("fixture", { applied: ordersDigest(o), served: { digest: ordersDigest(o), pending: after.pending } }, t0 + 61_000);
      expect(gatewayCarries("fixture", signIn, t0)).toEqual({ carried: true });
    } finally {
      forgetGatewayApplied("fixture");
      spy.mockRestore();
    }
  });

  it("checks nothing where the orders carry no version, and a slot with none in the Secret holds only its own route", async () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      // Orders with no version (a hub from before, or a slot written before it): one property, as today, and nothing waited on.
      const before = agentWith({ [SLOT]: "Bearer old", [API]: "sk-ant-not-a-key" });
      await before.agent.reconcileGateway(orders(null));
      expect(before.externalSecret().spec.dataFrom).toBeUndefined();
      expect(before.externalSecret().spec.data.map((d: any) => d.secretKey)).toEqual([SLOT, API]);
      expect(before.agent.gatewayWrites.at(-1)!.pending).toEqual([]);
      const lds = renderGateway(orders(null), new Set(), new Set([SLOT, API])).files["lds.yaml"];
      expect(lds).toContain("local VERSIONS = {}");

      // A version in the orders, none in the Secret: that slot alone is on its way, and the other credential still syncs.
      const none = agentWith({ [SLOT]: "Bearer old", [API]: "sk-ant-not-a-key" });
      await none.agent.reconcileGateway(orders(NEW));
      expect(none.externalSecret().spec.data.map((d: any) => d.secretKey)).toEqual([API]);
      expect(none.agent.gatewayWrites.at(-1)!.pending).toEqual([{ credential: SLOT, client: CLIENT.id, account: "acct-signin" }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("puts the version in the generation, so a replica's answer names which version it checks", () => {
    const held = new Set([SLOT, API]);
    const certified = new Set([`management.${REGION}.kiro.dev`, `runtime.${REGION}.kiro.dev`, "app.kiro.dev"]);
    const a = renderGateway(orders(OLD), certified, held);
    const b = renderGateway(orders(NEW), certified, held);
    expect(a.generation).not.toBe(b.generation);
    expect(renderGateway(orders(NEW), certified, held).generation).toBe(b.generation);
    expect(b.files["lds.yaml"]).toContain(`${SLOT}${VERSION_SUFFIX}`);
    expect(b.files["lds.yaml"]).toContain(NEW);
    // Held at an older version, the slot's hosts are still routed, not refused as pending.
    const stale = renderGateway(orders(NEW), certified, held, [], null, false, undefined, new Set([SLOT]));
    expect(stale.routing).toEqual(b.routing);
    expect(stale.short).toEqual([{ credential: SLOT, client: CLIENT.id, account: "acct-signin" }]);
  });
});
