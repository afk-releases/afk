import { describe, expect, it, vi } from "vitest";
import { listAlertSources, upsertAlertSource, deleteAlertSource } from "@/lib/store/bound/alert-poll";
import { createProduct } from "@/lib/store/bound/products";
import type { OpsSchedule } from "../ops-schedule-types";
import type { AlertSourceRow } from "../store/alert-poll";
import { grafanaUrlRefusal } from "../alert-collectors/address";
import { collectWith } from "../alert-poll-sweep";
import { alertSourceTools, type AlertSourceToolWorld } from "./alert-sources";
import type { TextTool } from "../harness-tool";

/**
 * The ops manager's alert-source tools (AFK-2877): no input is an address,
 * Grafana's base URL is the card's GRAFANA_URL and is checked, a place is
 * one the accepted policy serves, and a missing credential is said.
 */

const resolve = async (host: string) => {
  const table: Record<string, string[]> = { "grafana.example.com": ["203.0.113.10"], "inside.example.com": ["10.0.0.9"] };
  if (!table[host]) throw new Error("ENOTFOUND");
  return table[host];
};

function schedule(serves: string[]): OpsSchedule {
  return {
    soakMs: null, soaks: [], watchMs: null, windows: [], expiryLeadDays: null, rehearsalMs: null, stgHealth: null, prodHealth: null,
    prodActions: [], deliveries: [], probes: [], rollbacks: [], serves, servesNone: false,
  };
}

async function setUp(card: Record<string, string>, serves = ["prd"]) {
  const product = await createProduct(`Watched ${Math.random().toString(36).slice(2)}`);
  const world: AlertSourceToolWorld = {
    listAlertSources,
    upsertAlertSource,
    deleteAlertSource,
    readPolicy: async () => ({ status: "accepted", schedule: schedule(serves), errors: [] }),
    cardHolds: async (_p, envVar) => envVar in card,
    readGrafanaUrl: async () => card.GRAFANA_URL,
    grafanaUrlRefusal: (url) => grafanaUrlRefusal(url, [], resolve),
  };
  const tools = alertSourceTools(product.id, async () => world);
  const tool = (name: string) => tools.find((t) => t.name === name) as unknown as TextTool & { run: (a: object) => Promise<string> };
  return { product, set: tool("set_alert_source"), remove: tool("remove_alert_source") };
}

describe("set_alert_source for grafana (AFK-2877)", () => {
  const TOKEN = { GRAFANA_API_TOKEN: "t" };
  for (const [why, url, said] of [
    ["no GRAFANA_URL", undefined, /isn't on the product's Credentials card/],
    ["an http one", "http://grafana.example.com", /isn't an https URL/],
    ["one carrying a query", "https://grafana.example.com/?x=1", /query or a fragment/],
    ["one naming a private address", "https://10.213.47.19", /loopback, private, link-local or cluster/],
    ["one naming loopback", "https://127.0.0.1:3000", /loopback, private, link-local or cluster/],
    ["one naming a link-local address", "https://169.254.169.254", /loopback, private, link-local or cluster/],
    ["one naming a cluster name", "https://grafana.monitoring.svc.cluster.local", /local or cluster name/],
    ["one resolving to a private address", "https://inside.example.com", /resolves to a loopback, private/],
  ] as const) {
    it(`is refused with ${why}, and writes nothing`, async () => {
      const { product, set } = await setUp(url ? { ...TOKEN, GRAFANA_URL: url } : TOKEN);
      await expect(set.run({ kind: "grafana", label: "Rules" })).rejects.toThrow(said);
      expect(await listAlertSources(product.id)).toEqual([]);
    });
  }

  it("takes no address among its inputs, so none reaches the base URL the collector uses", async () => {
    const { product, set } = await setUp({ ...TOKEN, GRAFANA_URL: "https://grafana.example.com" });
    expect(Object.keys(set.schema).sort()).toEqual(["enabled", "filter", "kind", "label", "place"]);
    // An address smuggled into the free text stays text.
    await set.run({ kind: "grafana", label: "https://evil.example.net", filter: "https://evil.example.net/", place: "prd" });
    const [source] = await listAlertSources(product.id);
    expect(source.baseUrl).toBeNull();

    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: { groups: [] } }), { status: 200 }));
    await collectWith(source, { GRAFANA_API_TOKEN: "t", GRAFANA_URL: "https://grafana.example.com" }, fetchSpy as unknown as typeof fetch, async () => null);
    const calls = fetchSpy.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map((c) => c[0])).toEqual(["https://grafana.example.com/api/prometheus/grafana/api/v1/rules"]);
    expect(calls[0][1].redirect).toBe("error");
  });

  it("is checked again at fetch time: a card address refused then makes the source read unreachable, and nothing is fetched", async () => {
    const source = { id: 1, productId: "p", kind: "grafana", label: "Rules", baseUrl: null, filter: null, enabled: true, place: null, createdAt: "", updatedAt: "" } as AlertSourceRow;
    const fetchSpy = vi.fn();
    await expect(
      collectWith(source, { GRAFANA_API_TOKEN: "t", GRAFANA_URL: "https://inside.example.com" }, fetchSpy as unknown as typeof fetch, (url) => grafanaUrlRefusal(url, [], resolve)),
    ).rejects.toThrow(/Grafana's address is refused/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("writes the source and says so where the token is missing", async () => {
    const { set } = await setUp({ GRAFANA_URL: "https://grafana.example.com" });
    const out = JSON.parse(await set.run({ kind: "grafana", label: "Rules" }));
    expect(out.source).toMatchObject({ kind: "grafana", label: "Rules", place: null, enabled: true });
    expect(out.credentialMissing).toBe("GRAFANA_API_TOKEN");
    expect(out.note).toMatch(/file the ask/);
  });
});

describe("set_alert_source and remove_alert_source (AFK-2877)", () => {
  it("adds a source with a place the policy serves, changes it, says a missing key, and removes it", async () => {
    const { product, set, remove } = await setUp({});
    const added = JSON.parse(await set.run({ kind: "uptimerobot", label: "Site", place: "prd" }));
    expect(added.source).toEqual({ kind: "uptimerobot", label: "Site", place: "prd", filter: null, enabled: true });
    expect(added.credentialMissing).toBe("UPTIMEROBOT_API_KEY");

    const changed = JSON.parse(await set.run({ kind: "uptimerobot", label: "Site", enabled: false }));
    expect(changed.source).toMatchObject({ place: "prd", enabled: false });

    expect(JSON.parse(await remove.run({ kind: "uptimerobot", label: "Site" }))).toEqual({ removed: { kind: "uptimerobot", label: "Site" } });
    expect(await listAlertSources(product.id)).toEqual([]);
    await expect(remove.run({ kind: "uptimerobot", label: "Site" })).rejects.toThrow(/No uptimerobot source is labelled "Site"/);
  });

  it("refuses a place the accepted policy doesn't serve", async () => {
    const { product, set } = await setUp({ HEALTHCHECKS_API_KEY: "k" }, ["hub"]);
    await expect(set.run({ kind: "healthchecks", label: "Cron", place: "prd" })).rejects.toThrow(/isn't a place your accepted Ops policy serves; it names hub/);
    expect(await listAlertSources(product.id)).toEqual([]);
    const out = JSON.parse(await set.run({ kind: "healthchecks", label: "Cron", place: "hub" }));
    expect(out.credentialMissing).toBeUndefined();
  });

  it("offers afk's own kinds to no session", async () => {
    const { set, remove } = await setUp({});
    const kinds = (t: { schema: Record<string, unknown> }) => (t.schema.kind as { options: string[] }).options;
    expect(kinds(set)).toEqual(["grafana", "healthchecks", "uptimerobot"]);
    expect(kinds(remove)).toEqual(["grafana", "healthchecks", "uptimerobot"]);
  });
});
