import { describe, expect, it } from "vitest";
import { createProduct, createProductRepo, getProductRepo } from "@/lib/store/bound/products";
import { PERSON_HEADER } from "@/lib/sign-in";
import { PATCH } from "./route";

/**
 * AFK-12862, on the Security lead's answer: a proof's steps on staging's
 * fixture board switch a fixture repo's toolchain, so a replay product's
 * sessions run on its devcontainer, and nothing else of the repo's settings,
 * which stay a person's (AFK-9217).
 */
const steps = { [PERSON_HEADER]: "driver:steps:stg.example.test" };
const person = { [PERSON_HEADER]: "person:p1" };

async function patch(productId: string, body: object, headers: Record<string, string>) {
  const res = await PATCH(new Request(`http://x/api/products/${productId}/repos`, { method: "PATCH", body: JSON.stringify(body), headers }), { params: Promise.resolve({ id: productId }) });
  return { status: res.status, data: await res.json() };
}

async function fixture() {
  const p = await createProduct(`Replay ${Math.random().toString(36).slice(2)}`);
  await createProductRepo(p.id, "afk");
  return p;
}

describe("a proof's steps on a repo's settings", () => {
  it("switch its toolchain on and off", async () => {
    const p = await fixture();
    expect((await patch(p.id, { name: "afk", toolchain: true }, steps)).status).toBe(200);
    expect((await getProductRepo(p.id, "afk"))!.toolchain).toBe(true);
    expect((await patch(p.id, { name: "afk", toolchain: false }, steps)).status).toBe(200);
    expect((await getProductRepo(p.id, "afk"))!.toolchain).toBe(false);
  });

  it("are refused every other setting, alone or beside the toolchain, and nothing is written", async () => {
    const p = await fixture();
    const before = await getProductRepo(p.id, "afk");
    const others: Record<string, unknown> = { autoPush: false, lander: false, public: true, dco: true, releaseBranch: "afk/line", pushBranch: "afk/line", pullRequests: { merge: "checks", method: "rebase" } };
    for (const [field, value] of Object.entries(others)) {
      for (const body of [{ name: "afk", [field]: value }, { name: "afk", toolchain: true, [field]: value }]) {
        const { status, data } = await patch(p.id, body, steps);
        expect([field, status, data.error]).toEqual([field, 403, `a proof's steps set a repo's toolchain alone, never its ${field}`]);
      }
    }
    expect(await getProductRepo(p.id, "afk")).toEqual(before);
  });

  it("leave a person's press as it was", async () => {
    const p = await fixture();
    expect((await patch(p.id, { name: "afk", autoPush: false, toolchain: true }, person)).status).toBe(200);
    const repo = (await getProductRepo(p.id, "afk"))!;
    expect([repo.autoPush, repo.toolchain]).toEqual([false, true]);
  });
});
