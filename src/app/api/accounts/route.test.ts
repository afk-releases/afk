import { describe, expect, it } from "vitest";
import { getAccount, listAccounts } from "@/lib/store/bound/accounts";
import { readAccountSecret } from "@/lib/account-token";

const { POST } = await import("./route");

/* AFK-6738: Add account takes a Kiro seat's key, its profile's Region and a
   price per credit, and a model map of Claude's models only. The key goes
   where every account's credential goes, and no answer carries it. */
const KEY = ["ksk", "_", "routeTestKeyNotARealOne", "0001"].join("");

async function add(body: Record<string, unknown>) {
  const res = await POST(new Request("http://x/api/accounts", { method: "POST", body: JSON.stringify({ provider: "kiro", apiKey: KEY, ...body }) }));
  return { status: res.status, text: await res.clone().text(), body: await res.json() };
}

describe("POST /api/accounts for a Kiro account", () => {
  it("stores it with its Region, its price and a Claude map, and never answers with the key", async () => {
    const name = `Kiro ${Math.random()}`;
    const r = await add({ name, providerSettings: { region: "eu-central-1" }, modelMap: { "claude-opus-5-5": "claude-opus-5.5" } });
    expect(r.status).toBe(201);
    expect(r.text).not.toContain(KEY);
    const row = (await listAccounts()).find((a) => a.name === name)!;
    expect(row.provider).toBe("kiro");
    expect(row.providerSettings).toEqual({ region: "eu-central-1", creditPrice: 0.04 });
    expect(row.modelMap).toEqual({ "claude-opus-5-5": "claude-opus-5.5" });
    expect(readAccountSecret((await getAccount(row.id))!)).toEqual({ apiKey: KEY });
  });

  it("takes a price per credit of its own", async () => {
    const name = `Kiro price ${Math.random()}`;
    expect((await add({ name, providerSettings: { region: "eu-central-1", creditPrice: "0.05" } })).status).toBe(201);
    expect((await listAccounts()).find((a) => a.name === name)!.providerSettings.creditPrice).toBe(0.05);
  });

  it("refuses one with no Region, a price that isn't one, a map to a model that isn't Claude's, or no key", async () => {
    const name = `Kiro refused ${Math.random()}`;
    expect((await add({ name, providerSettings: {} })).body.error).toBe("Give the Region the Kiro profile is in.");
    expect((await add({ name, providerSettings: { region: "eu-central-1", creditPrice: "free" } })).body.error).toMatch(/price per credit/);
    expect((await add({ name, providerSettings: { region: "eu-central-1" }, modelMap: { "claude-opus-5-5": "gpt-5.6-terra" } })).body.error).toBe(
      "gpt-5.6-terra isn't a Claude model: a Kiro account runs Claude's models only.",
    );
    expect((await add({ name, apiKey: "", providerSettings: { region: "eu-central-1" } })).body.error).toBe("Paste the API key.");
    expect((await listAccounts()).some((a) => a.name === name)).toBe(false);
  });
});
