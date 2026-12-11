import { describe, expect, it, vi } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER, STEPS_DRIVER } from "@/lib/sign-in";
import { PRESSED_BY_HEADER } from "@/lib/proof-session";
import type { Sight } from "@/lib/sight";

vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-products-route-"));
});

const { createClient } = await import("@/lib/store/bound/clients");
const { listProducts } = await import("@/lib/store/bound/products");
const { listUses } = await import("@/lib/store/bound/connections");
const { POST } = await import("./route");

/*
 * AFK-12989: a driver, a proof's steps and Proof session among them, binds no
 * client's connection to a product it makes here, as the connections routes
 * hold from the steps by path. Without `connections` it makes the product as
 * before, and a person's `connections` meet the usual checks.
 */
describe("POST /api/products from a driver", () => {
  const tag = () => Math.random().toString(36).slice(2, 8);
  const PERSON_BINDS = /a driver never binds a new product's connections/;

  async function world() {
    const client = await createClient(`Fixture ${tag()}`);
    const sight: Sight = { all: null, clients: { [client.id]: "admin" }, products: {} };
    return { client, sight };
  }

  function post(body: Record<string, unknown>, sight: Sight, headers: Record<string, string>) {
    return POST(new Request("http://x/api/products", { method: "POST", headers: { [SIGHT_HEADER]: JSON.stringify(sight), ...headers }, body: JSON.stringify(body) }));
  }

  const connections = [{ connectionId: "conn-fixture", kind: "code", place: "fixture/app" }];
  const sights: [string, Record<string, string>][] = [
    ["a proof's steps", { [PERSON_HEADER]: `${STEPS_DRIVER}stg.example.test` }],
    ["a plain driver", { [PERSON_HEADER]: "driver:stg.example.test" }],
    ["Proof session", { [PERSON_HEADER]: "person:p-proof", [PRESSED_BY_HEADER]: "AFK-9601" }],
  ];

  for (const [who, headers] of sights) {
    it(`refuses ${who} a connections list whole, making no product and no use`, async () => {
      const { client, sight } = await world();
      const name = `Bound ${tag()}`;
      const res = await post({ name, clientId: client.id, managed: false, connections }, sight, headers);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(PERSON_BINDS);
      expect((await listProducts()).some((p) => p.name === name)).toBe(false);
      expect(await listUses(client.id)).toEqual([]);
    });
  }

  it("makes the product for a proof's steps that send no connections", async () => {
    const { client, sight } = await world();
    const name = `Plain ${tag()}`;
    const res = await post({ name, clientId: client.id, repos: [] }, sight, { [PERSON_HEADER]: `${STEPS_DRIVER}stg.example.test` });
    expect(res.status).toBe(201);
    expect((await res.json()).product.name).toBe(name);
    expect((await listProducts()).some((p) => p.name === name)).toBe(true);
  });

  it("leaves a person's connections to the usual checks", async () => {
    const { client, sight } = await world();
    const res = await post({ name: `Person ${tag()}`, clientId: client.id, managed: false, connections }, sight, { [PERSON_HEADER]: "person:p-admin" });
    const { error } = await res.json();
    // No such connection on the client: the usual check answers, never the driver's refusal.
    expect([res.status, PERSON_BINDS.test(error)]).toEqual([409, false]);
  });
});
