import { describe, expect, it } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, setProductStatus } from "@/lib/store/bound/products";
import type { Connection } from "@/lib/store";
import { makeRelationships } from "@/lib/store/relationships";
import { relationshipRoles, type ClientLandscape, type RelationshipKind } from "@/lib/domain/relationships";

const { GET } = await import("./route");

/**
 * A client's landscape (AFK-2433): its products, and the accepted
 * relationships among them, each end named; a person sent only the products
 * they read, and a relationship only where they read both its ends.
 */
const conn = (globalThis as unknown as { __afkConnection: Connection }).__afkConnection;
const relationships = makeRelationships(conn.db);

/** Record a relationship as an accepted Architecture change's Accept does. */
async function accepted(providerId: string, consumerId: string, kind: RelationshipKind, crosses: string) {
  await relationships.applyRelationshipWrites(
    [{ action: "set", providerId, consumerId, kind, crosses, contract: "", evidence: [], roles: relationshipRoles(kind, []) }],
    providerId,
    "amendment-landscape",
    { id: "person:someone", name: "Ada Okafor" } as never,
  );
}

async function aClient() {
  const n = Math.random().toString(36).slice(2, 8);
  const client = await createClient(`Landscape ${n}`);
  const platform = await createProduct(`Fixture platform ${n}`, { clientId: client.id });
  const till = await createProduct(`Fixture till ${n}`, { clientId: client.id });
  const loose = await createProduct(`Fixture site ${n}`, { clientId: client.id });
  return { client, platform, till, loose };
}

async function landscape(clientId: string, headers?: Record<string, string>): Promise<{ status: number; body: ClientLandscape }> {
  const res = await GET(new Request(`http://x/api/clients/${clientId}/landscape`, { headers }), { params: Promise.resolve({ id: clientId }) });
  return { status: res.status, body: await res.json() };
}

const as = (sight: object) => ({ [SIGHT_HEADER]: JSON.stringify({ clients: {}, products: {}, ...sight }), [PERSON_HEADER]: "person:someone" });

describe("GET /api/clients/[id]/landscape", () => {
  it("sends the client's products, and each accepted relationship with its ends named", async () => {
    const { client, platform, till, loose } = await aClient();
    await setProductStatus(loose.id, "archived");
    await accepted(platform.id, till.id, "hosting", "its live cluster");
    const { status, body } = await landscape(client.id);
    expect(status).toBe(200);
    expect(body.products.map((p) => [p.name, p.archived]).sort()).toEqual(
      [
        [platform.name, false],
        [till.name, false],
        [loose.name, true],
      ].sort(),
    );
    expect(body.relationships).toHaveLength(1);
    expect(body.relationships[0]).toMatchObject({
      kind: "hosting",
      crosses: "its live cluster",
      provider: { id: platform.id, name: platform.name, slug: platform.slug },
      consumer: { id: till.id, name: till.name, slug: till.slug },
      acceptedBy: { name: "Ada Okafor" },
    });
  });

  it("says which of the client's products another team runs, and which team (AFK-2661, AFK-14305)", async () => {
    const { client, platform } = await aClient();
    const payments = await createProduct(`Fixture payments ${Math.random()}`, { clientId: client.id, managed: false });
    const { body } = await landscape(client.id);
    expect(body.products.find((p) => p.id === payments.id)?.managed).toBe(false);
    expect(body.products.find((p) => p.id === platform.id)).not.toHaveProperty("managed");
    // And the team that runs it, a team of its own name where none was named (AFK-14305).
    expect(body.products.find((p) => p.id === payments.id)?.team).toBe(payments.name);
    expect(body.products.find((p) => p.id === platform.id)).not.toHaveProperty("team");
  });

  it("sends no relationship where the client has none", async () => {
    const { client } = await aClient();
    expect((await landscape(client.id)).body.relationships).toEqual([]);
  });

  it("sends a person only the products they read, and a relationship only where they read both ends", async () => {
    const { client, platform, till, loose } = await aClient();
    await accepted(platform.id, till.id, "data", "its own logs");
    const one = await landscape(client.id, as({ all: null, products: { [platform.id]: "viewer", [loose.id]: "viewer" } }));
    expect(one.body.products.map((p) => p.id).sort()).toEqual([platform.id, loose.id].sort());
    expect(one.body.relationships).toEqual([]);
    const both = await landscape(client.id, as({ all: null, products: { [platform.id]: "viewer", [till.id]: "viewer" } }));
    expect(both.body.relationships.map((r) => r.crosses)).toEqual(["its own logs"]);
  });

  it("answers 404 for no client", async () => {
    expect((await landscape("no-such-client")).status).toBe(404);
  });
});
