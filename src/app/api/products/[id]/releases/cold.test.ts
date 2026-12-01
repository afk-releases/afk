import { describe, expect, it, vi } from "vitest";
import type { TerraformTargetSpec } from "@/lib/domain/releases";

/**
 * Releases' first reading after a boot (AFK-5438): it takes from 11.6 s to
 * past the door's 15 s cut on the hub, so while it runs every route that
 * reads it answers that it is still being read, within a bound well inside
 * the cut, and reads nothing whole a second time; once it is in, the server
 * nudges, and the same routes answer it. A product afk doesn't have is
 * still not found. Only a page that asks (`reading=say`) gets it as a 200:
 * a tab on the release before reads any 200 as the whole payload, so it
 * gets a 503 it passes over (the Verify's F1, rule 2.5).
 */
const hang = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-releases-cold-"));
  const state = { on: true, waiting: [] as (() => void)[], questions: 0, deliveries: 0, nudges: 0 };
  const held = () => (state.on ? new Promise<void>((r) => state.waiting.push(r)) : Promise.resolve());
  return { state, held };
});

vi.mock("@/lib/shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

// Releases' reading starts on the product's open questions, and Releases by version's on its deliveries: each never ends while `on`.
vi.mock("@/lib/store/bound/deferred-questions", async (actual) => {
  const real = await actual<typeof import("@/lib/store/bound/deferred-questions")>();
  return {
    ...real,
    listAllOpenDeferredQuestions: async () => {
      hang.state.questions++;
      await hang.held();
      return real.listAllOpenDeferredQuestions();
    },
  };
});
vi.mock("@/lib/store/bound/deliveries", async (actual) => {
  const real = await actual<typeof import("@/lib/store/bound/deliveries")>();
  return {
    ...real,
    versionDeliveriesOf: async (...args: Parameters<typeof real.versionDeliveriesOf>) => {
      hang.state.deliveries++;
      await hang.held();
      return real.versionDeliveriesOf(...args);
    },
  };
});
vi.mock("@/lib/live", async (actual) => {
  const real = await actual<typeof import("@/lib/live")>();
  return { ...real, nudge: () => void hang.state.nudges++ };
});

const { createProduct } = await import("@/lib/store/bound/products");
const { putDeliveryTarget } = await import("@/lib/store/bound/deliveries");
const { RELEASES_COLD_WAIT_MS } = await import("@/lib/releases-read");
const { GET } = await import("./route");
const { GET: DEPLOYMENTS } = await import("../deployments/route");
const { GET: MOVE } = await import("./move/route");
const { GET: ACROSS } = await import("../../../releases/route");

/** Well inside the door's 15 s cut: the cold wait, and room for the look around it. */
const BOUND = RELEASES_COLD_WAIT_MS + 2_000;

const product = await createProduct(`Cold ${Math.random().toString(36).slice(2, 8)}`);
const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `prd-${product.slug}`, repo: "infra", directory: "aws", credential: "/nonexistent", config: null, health: null };
await putDeliveryTarget(product.id, "prd", { ...spec, place: { installation: "Acme's", rung: "production", group: "infra" } });

const at = (id: string) => ({ params: Promise.resolve({ id }) });
const looks = (id: string, ask = "reading=say"): [string, () => Promise<Response>][] => [
  ["Releases' places", () => GET(new Request(`http://afk.test/api/products/${id}/releases?${ask}`), at(id))],
  ["Releases by version", () => GET(new Request(`http://afk.test/api/products/${id}/releases?versions=1&${ask}`), at(id))],
  ["a release opened by a commit", () => GET(new Request(`http://afk.test/api/products/${id}/releases?versions=1&v=${"a".repeat(40)}&${ask}`), at(id))],
  ["Deployments", () => DEPLOYMENTS(new Request(`http://afk.test/api/products/${id}/deployments?${ask}`), at(id))],
  ["a move's sheet", () => MOVE(new Request(`http://afk.test/api/products/${id}/releases/move?row=chain:infra&index=0&${ask}`), at(id))],
];

describe("Releases' first reading after a boot", () => {
  it("answers every route as still being read within the bound, reading it once, and the reading on the nudge", async () => {
    const timed = async <T,>(look: () => Promise<T>) => {
      const t = Date.now();
      const out = await look();
      return { out, ms: Date.now() - t };
    };
    const [product1, ...rest] = await Promise.all([
      ...looks(product.id).map(([, look]) => timed(look)),
      timed(() => ACROSS(new Request(`http://afk.test/api/releases?product=${product.id}`))),
      ...looks(product.id, "unasked=1").map(([, look]) => timed(look)),
    ]);
    const unasked = rest.splice(looks(product.id).length);
    const answered = [product1, ...rest];
    for (const [i, [what]] of looks(product.id).entries()) {
      // A tab on the release before asks without it, and gets a status its reader passes over.
      const { out, ms } = unasked[i];
      expect(ms, what).toBeLessThan(BOUND);
      expect(out.status, what).toBe(503);
      expect(await out.json(), what).toEqual({ reading: true, productId: product.id, productName: product.name });
    }
    for (const { ms } of answered) expect(ms).toBeLessThan(BOUND);
    for (const [i, [what]] of looks(product.id).entries()) {
      const res = answered[i].out;
      expect(res.status, what).toBe(200);
      expect(await res.json(), what).toEqual({ reading: true, productId: product.id, productName: product.name });
    }
    const across = answered[answered.length - 1].out;
    expect(across.status).toBe(200);
    expect((await across.json()).rows).toEqual([expect.objectContaining({ productId: product.id, version: null, line: "Its releases are still being read", reading: true })]);
    // One reading of each, begun by the first look, never a second on a look that gave up waiting: Releases' places
    // and Releases by version each read the open questions once, the second for its stored Deliveries (AFK-9690).
    expect(hang.state.questions).toBe(2);
    // Releases by version's reading reads its deliveries once its stamps are in, which read the open questions too.
    expect(hang.state.deliveries).toBeLessThanOrEqual(1);

    // The readings come in: the server nudges, and the next look answers them.
    hang.state.on = false;
    for (const go of hang.state.waiting.splice(0)) go();
    await vi.waitFor(() => expect(hang.state.nudges).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
    const places = await (await GET(new Request(`http://afk.test/api/products/${product.id}/releases`), at(product.id))).json();
    expect(places).toMatchObject({ productId: product.id, placed: true });
    expect(places.reading).toBeUndefined();
    const versions = await (await GET(new Request(`http://afk.test/api/products/${product.id}/releases?versions=1`), at(product.id))).json();
    expect(versions).toMatchObject({ view: "versions", productId: product.id, placed: true });
    expect(hang.state.deliveries).toBe(1);
    const deployments = await (await DEPLOYMENTS(new Request(`http://afk.test/api/products/${product.id}/deployments`), at(product.id))).json();
    expect(deployments).toMatchObject({ productId: product.id, productName: product.name });
    expect(deployments.reading).toBeUndefined();
    // With the list in, a commit that isn't one of its releases is not found.
    const opened = await GET(new Request(`http://afk.test/api/products/${product.id}/releases?versions=1&v=${"a".repeat(40)}`), at(product.id));
    expect(opened.status).toBe(404);
  }, 30_000);

  it("still answers a product afk doesn't have as not found, never as being read", async () => {
    for (const [what, look] of looks("no-such-product")) expect((await look()).status, what).toBe(404);
  });
});
