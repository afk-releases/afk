import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import type { VersionsAcrossPayload } from "@/lib/domain/releases";
import { GET } from "./route";

/**
 * Releases across products (AFK-5513) sends each person only the products
 * they reach, and a client's page only that client's, a row each.
 */
const tag = () => Math.random().toString(36).slice(2, 8);

async function read(query: string, headers: Record<string, string> = {}): Promise<VersionsAcrossPayload> {
  const res = await GET(new Request(`http://afk.test/api/releases${query}`, { headers }));
  expect(res.status).toBe(200);
  return (await res.json()) as VersionsAcrossPayload;
}

describe("GET /api/releases", () => {
  it("sends a person only the products they reach, and a client only its own", async () => {
    const globex = await createClient(`Globex ${tag()}`);
    const acme = await createClient(`Acme ${tag()}`);
    const mine = await createProduct(`Website ${tag()}`, { clientId: globex.id });
    const theirs = await createProduct(`Till ${tag()}`, { clientId: acme.id });
    const alsoTheirs = await createProduct(`Kiosk ${tag()}`, { clientId: acme.id });

    // A Mac's person reaches everything.
    const all = await read("");
    const ids = all.rows.map((r) => r.productId);
    expect(ids).toEqual(expect.arrayContaining([mine.id, theirs.id, alsoTheirs.id]));
    const row = all.rows.find((r) => r.productId === mine.id)!;
    expect(row).toMatchObject({ slug: mine.slug, clientName: globex.name, version: null, line: "No releases: none of its delivery targets declares a place" });

    // At a client, only its products.
    const atGlobex = await read(`?client=${globex.id}`);
    expect(atGlobex.rows.map((r) => r.productId)).toEqual([mine.id]);
    const atAcme = await read(`?client=${acme.id}`);
    expect(atAcme.rows.map((r) => r.productId).sort()).toEqual([theirs.id, alsoTheirs.id].sort());

    // Tom reads Website alone: at All, and at Acme, nothing of Acme's reaches him.
    const tom = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [mine.id]: "viewer" } }), [PERSON_HEADER]: "person:tom" };
    const his = await read("", tom);
    expect(his.rows.map((r) => r.productId)).toEqual([mine.id]);
    const atHisClient = await read(`?client=${globex.slug}`, tom);
    expect(atHisClient.rows.map((r) => r.productId)).toEqual([mine.id]);
  });

  it("answers a client or product the person can't reach exactly as one afk doesn't have (AFK-1723)", async () => {
    const acme = await createClient(`Acme ${tag()}`);
    const theirs = await createProduct(`Till ${tag()}`, { clientId: acme.id });
    const mine = await createProduct(`Website ${tag()}`);
    const tom = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [mine.id]: "viewer" } }), [PERSON_HEADER]: "person:tom" };
    const answer = async (query: string) => {
      const res = await GET(new Request(`http://afk.test/api/releases${query}`, { headers: tom }));
      return { status: res.status, body: await res.json() };
    };
    for (const [real, unknown] of [
      [`?client=${acme.slug}`, "?client=no-such-client"],
      [`?client=${acme.id}`, "?client=no-such-client"],
      [`?product=${theirs.slug}`, "?product=no-such-product"],
      [`?product=${theirs.id}`, "?product=no-such-product"],
    ]) {
      const [a, b] = [await answer(real), await answer(unknown)];
      expect(a.status).toBe(404);
      expect(b.status).toBe(404);
      // The same words, the person's own key in place of the unknown one.
      const key = (q: string) => q.split("=")[1];
      expect(a.body.error.replace(key(real), "KEY")).toBe(b.body.error.replace(key(unknown), "KEY"));
      expect(JSON.stringify(a.body)).not.toContain(acme.name);
    }
    expect((await answer(`?product=${mine.slug}`)).status).toBe(200);
  });

  it("refuses a client it doesn't have rather than widening to All", async () => {
    const res = await GET(new Request("http://afk.test/api/releases?client=nobody-at-all"));
    expect(res.status).toBe(404);
  });
});
