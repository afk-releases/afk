import { describe, expect, it } from "vitest";
import { createClient } from "./store/bound/clients";
import { addJourney } from "./store/bound/journeys";
import { createProduct } from "./store/bound/products";
import { decide, type Lookups } from "./route-manifest";
import { clientOfProduct, homeOf, scopeOfThing } from "./scope-of";
import { readScope } from "./scope-server";
import type { Sight } from "./sight";

const tag = () => Math.random().toString(36).slice(2);
const store: Lookups = { scopeOf: scopeOfThing, home: homeOf, clientOf: clientOfProduct };

/**
 * The scope a scoped read names is the one the gate checked (AFK-1156): the
 * gate's `decide` reads `product=`/`client=` by id or slug and one by one
 * across a comma list, and `readScope` resolves exactly that or refuses it.
 * It never widens what it can't resolve to All clients, which is what put
 * Overview, Spend and Metrics at All for a one-product Viewer.
 */
describe("readScope and the gate read a scope alike", async () => {
  const globex = await createClient(`Globex ${tag()}`);
  const acme = await createClient(`Acme ${tag()}`);
  const mine = await createProduct(`Website ${tag()}`, { clientId: globex.id });
  const theirs = await createProduct(`Till ${tag()}`, { clientId: acme.id });
  const tom: Sight = { all: null, clients: {}, products: { [mine.id]: "viewer" } };
  const both = async (query: string) => ({
    gate: (await decide("GET", new URL(`http://x/api/overview?${query}`), tom, store)).ok,
    read: await readScope(new URLSearchParams(query)),
  });

  it("resolves a product by id and by slug to that product", async () => {
    for (const key of [mine.id, mine.slug]) {
      expect(await both(`product=${key}`)).toEqual({
        gate: true,
        read: { scope: { kind: "product", name: mine.name, clientId: globex.id, productIds: [mine.id] } },
      });
    }
  });

  it("resolves a client by id and by slug to that client", async () => {
    for (const key of [globex.id, globex.slug]) {
      expect((await readScope(new URLSearchParams(`client=${key}`)))).toEqual({
        scope: { kind: "client", name: globex.name, clientId: globex.id, productIds: [mine.id] },
      });
    }
  });

  it("refuses a comma list, never narrowing it to the part that matched or widening it to All", async () => {
    expect(await both(`product=${mine.id},${theirs.id}`)).toEqual({ gate: false, read: { unmatched: expect.any(String) } });
    expect((await both(`product=${mine.id},${mine.slug}`)).read).toEqual({ unmatched: expect.any(String) });
    expect((await readScope(new URLSearchParams(`client=${globex.id},${acme.id}`)))).toEqual({ unmatched: expect.any(String) });
  });

  it("refuses a value that names nothing, and another client's product", async () => {
    expect(await both("product=nothing")).toEqual({ gate: false, read: { unmatched: "product nothing" } });
    expect((await both(`product=${theirs.slug}`)).gate).toBe(false);
    expect((await readScope(new URLSearchParams("client=nothing")))).toEqual({ unmatched: "client nothing" });
  });

  it("reads All clients only where neither is named", async () => {
    expect(await readScope(new URLSearchParams(""))).toEqual({ scope: null });
    expect((await both("")).gate).toBe(false);
  });
});

/**
 * A journey's ref (AFK-1850) is at its product, as a todo's or an epic's is,
 * so its hover card and its link reach the people of that product and no one
 * else's.
 */
describe("a journey's ref is at its product", async () => {
  const globex = await createClient(`Globex ${tag()}`);
  const acme = await createClient(`Acme ${tag()}`);
  const mine = await createProduct(`Website ${tag()}`, { clientId: globex.id });
  const theirs = await createProduct(`Till ${tag()}`, { clientId: acme.id });
  const tom: Sight = { all: null, clients: {}, products: { [mine.id]: "viewer" } };
  const ours = await addJourney({ productId: mine.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
  const other = await addJourney({ productId: theirs.id, title: "Theirs", roles: ["Manager"], why: "Elsewhere." });
  const gate = async (path: string) => (await decide("GET", new URL(`http://x${path}`), tom, store)).ok;

  it("lets its product's reader open its card and its page, and refuses another product's", async () => {
    expect(await gate(`/api/todos/${ours.ref}/preview`)).toBe(true);
    expect(await gate(`/todos/${ours.ref}`)).toBe(true);
    expect(await gate(`/api/todos/${other.ref}/preview`)).toBe(false);
    expect(await gate(`/todos/${other.ref}`)).toBe(false);
  });
});
