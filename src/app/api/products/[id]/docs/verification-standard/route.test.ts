import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { createDoc, getDoc, policyDocsFor } from "@/lib/store/bound/docs";
import { deleteSetting, getSetting, setSetting } from "@/lib/store/bound/settings";
import { SEED_STAMP_KEY } from "@/lib/hub-seed-keep";
import { PERSON_HEADER } from "@/lib/sign-in";
import { replayCopyDigest, standardCopyDigest } from "@/lib/gateway/environment-driver";
import { environmentKey, mintReplayCopySeal } from "@/lib/gateway/environment-token";
import { POST } from "./route";

/**
 * AFK-11905, on AFK-11933's amendment as AFK-12388 corrects it: a replay
 * fixture product on staging takes afk's Verification standard as its own
 * only as `copy_for_replay` vetted it, under the hub's seal of the standard
 * over exactly its text, and only on a board whose store holds the fixture
 * seed's stamp.
 */
const HOST = "stg.example.test";
const now = Date.now();
const steps = { [PERSON_HEADER]: `driver:steps:${HOST}` };
const CONTENT = "## Code health\n\n### 7.1 A new function carries no smell\n\n> A function or file a change adds carries no Code health smell.\n";
const seal = (content = CONTENT, host = HOST, at = now) => mintReplayCopySeal(host, "standard", standardCopyDigest(content), at);

let stamp: string | null = null;
beforeAll(async () => {
  stamp = await getSetting(SEED_STAMP_KEY);
});
afterAll(async () => {
  if (stamp === null) await deleteSetting(SEED_STAMP_KEY);
  else await setSetting(SEED_STAMP_KEY, stamp);
});
beforeEach(async () => {
  vi.stubEnv("AFK_ENVIRONMENT_DRIVER_KEY", environmentKey());
  vi.stubEnv("AFK_ENVIRONMENT_HOST", HOST);
  await setSetting(SEED_STAMP_KEY, "seeded");
});
afterEach(() => vi.unstubAllEnvs());

async function put(productId: string, body: object, headers: Record<string, string> = steps) {
  const res = await POST(new Request(`http://x/api/products/${productId}/docs/verification-standard`, { method: "POST", body: JSON.stringify(body), headers }), { params: Promise.resolve({ id: productId }) });
  return { status: res.status, data: await res.json() };
}

const fixture = () => createProduct(`Fixture ${Math.random().toString(36).slice(2)}`);
const standardOf = async (productId: string) => (await policyDocsFor(productId)).find((p) => p.title === "Verification standard");

describe("a fixture product taking afk's Verification standard", () => {
  it("takes the sealed copy as its tech lead's Verification standard, and a newer copy replaces it", async () => {
    const p = await fixture();
    const first = await put(p.id, { content: CONTENT, seal: seal() });
    expect(first.status).toBe(201);
    expect(await standardOf(p.id)).toMatchObject({ roleJob: "tech_lead", content: CONTENT });
    const newer = `${CONTENT}\n### 7.2 A function a change touches gains no smell\n`;
    const again = await put(p.id, { content: newer, seal: seal(newer) });
    expect([again.status, again.data.doc.id]).toEqual([200, first.data.doc.id]);
    expect((await policyDocsFor(p.id)).filter((d) => d.title === "Verification standard")).toEqual([expect.objectContaining({ content: newer })]);
  });

  it("refuses it altered, unsealed, under a todo's seal, sealed for another board, expired or forged, and writes nothing", async () => {
    const p = await fixture();
    const iat = Math.floor(now / 1000);
    for (const [what, body, words] of [
      ["an altered copy", { content: `${CONTENT}\nAnd one more rule.`, seal: seal() }, /other text than this/],
      ["an unsealed copy", { content: CONTENT }, /no seal/],
      ["a todo's seal over the same text", { content: CONTENT, seal: mintReplayCopySeal(HOST, "todo", replayCopyDigest("", CONTENT, ""), now) }, /a seal over a todo's copy/],
      ["a todo's seal over the standard's digest", { content: CONTENT, seal: mintReplayCopySeal(HOST, "todo", standardCopyDigest(CONTENT), now) }, /a seal over a todo's copy/],
      ["another board's seal", { content: CONTENT, seal: seal(CONTENT, "stg.elsewhere.test") }, /not this board/],
      ["an expired seal", { content: CONTENT, seal: seal(CONTENT, HOST, now - 3 * 3600_000) }, /expired/],
      ["a forged seal", { content: CONTENT, seal: `afkcopy1.${HOST}.${iat}.${iat + 3600}.standard.${standardCopyDigest(CONTENT)}.${"ab".repeat(36)}` }, /not this board's hub's/],
    ] as const) {
      const { status, data } = await put(p.id, body);
      expect([what, status]).toEqual([what, 403]);
      expect(data.error).toMatch(words);
    }
    expect(await standardOf(p.id)).toBeUndefined();
  });

  it("refuses a product on a board whose store holds no fixture seed's stamp, sealed or not", async () => {
    const p = await fixture();
    await deleteSetting(SEED_STAMP_KEY);
    const { status, data } = await put(p.id, { content: CONTENT, seal: seal() });
    expect(status).toBe(403);
    expect(data.error).toMatch(/fixture seed's stamp/);
    expect(await standardOf(p.id)).toBeUndefined();
  });

  it("refuses a person the unsealed text too, so no route puts another standard there this way", async () => {
    const p = await fixture();
    expect((await put(p.id, { content: CONTENT }, { [PERSON_HEADER]: "loopback" })).status).toBe(403);
  });

  it("leaves another document of the product alone, and replaces only the tech lead's own", async () => {
    const p = await fixture();
    const tree = await createDoc({ productId: p.id }, "Overview", "What it is.");
    expect((await put(p.id, { content: CONTENT, seal: seal() })).status).toBe(201);
    expect((await policyDocsFor(p.id)).map((d) => d.title)).toEqual(["Verification standard"]);
    expect((await getDoc(tree.id))?.content).toBe("What it is.");
  });

  it("answers a product it doesn't know with not found", async () => {
    expect((await put("no-such-product", { content: CONTENT, seal: seal() })).status).toBe(404);
  });
});
