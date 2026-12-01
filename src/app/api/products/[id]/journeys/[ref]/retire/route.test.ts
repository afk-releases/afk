import { describe, expect, it } from "vitest";
import { listDecisions } from "@/lib/store/bound/audit";
import { addJourney, getJourney } from "@/lib/store/bound/journeys";
import { createProduct } from "@/lib/store/bound/products";
import { PERSON_HEADER } from "@/lib/sign-in";
import { POST as retire } from "./route";

/**
 * Retire on a journey's page (AFK-1856): a person's press alone, the one way
 * a complete journey leaves the gates, recorded in Audit.
 */

async function journey() {
  const product = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
  const j = await addJourney({ productId: product.id, title: "A guest orders and pays", roles: ["Guest"], why: "It is how the venue is paid." });
  return { product, j };
}

function req(who: string | null): Request {
  return new Request("http://afk.test/x", { method: "POST", headers: who ? { [PERSON_HEADER]: who } : {} });
}

const params = (id: string, ref: string) => ({ params: Promise.resolve({ id, ref }) });

describe("Retire is a person's press alone", () => {
  for (const who of ["runner:s1", "driver:tier.local", "mac:m1", "research:r1", null]) {
    it(`refuses ${who ?? "a call no proxy named"}, and the journey stays`, async () => {
      const { product, j } = await journey();
      const res = await retire(req(who), params(product.id, j.ref));
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/a person's press alone/);
      expect((await getJourney(j.id))!.state).toBe("being_built");
    });
  }

  it("retires it for a person, records who in Audit, and refuses a second press", async () => {
    const { product, j } = await journey();
    const res = await retire(req("loopback"), params(product.id, j.ref));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ref: j.ref });
    expect((await getJourney(j.id))!.state).toBe("retired");
    const decisions = await listDecisions({ productId: product.id });
    expect(decisions.map((d) => [d.kind, d.on])).toContainEqual(["journey", j.ref]);
    expect((await retire(req("loopback"), params(product.id, j.ref))).status).toBe(409);
  });

  it("answers 404 for a journey of another product, and retires nothing", async () => {
    const { j } = await journey();
    const other = await createProduct(`other-${Math.random().toString(36).slice(2, 8)}`);
    expect((await retire(req("loopback"), params(other.id, j.ref))).status).toBe(404);
    expect((await getJourney(j.id))!.state).toBe("being_built");
  });
});
