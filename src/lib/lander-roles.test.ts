import { describe, expect, it } from "vitest";
import { createProduct, createProductRepo, getProduct, roleEnabledAt, setProductRole, updateProduct, updateProductRepo } from "@/lib/store/bound/products";
import { PATCH } from "@/app/api/products/[id]/repos/route";
import { LANDER_ARCH_PASS_DAYS, switchOnLanderRoles } from "./lander-roles";

/** Stands in for the architect's kick-off, recording each product it was asked for. */
const kickOffs: string[] = [];
const kickOff = async (id: string) => void kickOffs.push(id);

/** A lander brings the product's lander roles (AFK-3330, AFK-3331): the tech lead, on a weekly codebase pass where none is set, and the architect, kicked off. */
describe("switchOnLanderRoles", () => {
  it("switches the tech lead and the architect on, dated now, with a weekly pass where the product has no schedule, and kicks the architect off", async () => {
    const product = await createProduct(`Lander ${Math.random()}`);
    const before = Date.now();
    expect(await switchOnLanderRoles(product.id, ["app"], kickOff)).toEqual(["tech_lead", "architect"]);
    expect(kickOffs).toContain(product.id);
    expect(Date.parse((await roleEnabledAt(product.id, "architect"))!)).toBeGreaterThanOrEqual(before - 1000);
    const after = (await getProduct(product.id))!;
    expect(after.rolesOn).toContain("tech_lead");
    expect(after.archPassIntervalDays).toBe(LANDER_ARCH_PASS_DAYS);
    expect(Date.parse((await roleEnabledAt(product.id, "tech_lead"))!)).toBeGreaterThanOrEqual(before - 1000);
  });

  it("leaves a commits schedule alone", async () => {
    const product = await createProduct(`Lander commits ${Math.random()}`);
    await updateProduct(product.id, { archPassIntervalCommits: 50 });
    await switchOnLanderRoles(product.id, ["app"], kickOff);
    const after = (await getProduct(product.id))!;
    expect([after.archPassIntervalDays, after.archPassIntervalCommits]).toEqual([null, 50]);
  });

  it("changes nothing where both are already on, and kicks nothing off", async () => {
    const product = await createProduct(`Lander led ${Math.random()}`);
    await setProductRole(product.id, "tech_lead", true);
    await setProductRole(product.id, "architect", true);
    const since = await roleEnabledAt(product.id, "tech_lead");
    expect(await switchOnLanderRoles(product.id, ["app"], kickOff)).toEqual([]);
    expect((await getProduct(product.id))!.archPassIntervalDays).toBeNull();
    expect(await roleEnabledAt(product.id, "tech_lead")).toBe(since);
    expect(kickOffs).not.toContain(product.id);
  });
});

describe("PATCH /api/products/[id]/repos and a lander (AFK-3330, AFK-3331)", () => {
  const patch = (id: string, body: object) =>
    PATCH(new Request(`http://x/api/products/${id}/repos`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

  it("switches the tech lead on with the lander, and leaves it on when the lander goes", async () => {
    const product = await createProduct(`Lander route ${Math.random()}`);
    await createProductRepo(product.id, "app", { remoteUrl: "https://example.com/app.git" });
    expect((await patch(product.id, { name: "app", autoPush: true })).status).toBe(200);
    expect((await getProduct(product.id))!.rolesOn).toEqual([]);
    expect((await patch(product.id, { name: "app", lander: true })).status).toBe(200);
    expect((await getProduct(product.id))!.rolesOn).toEqual(expect.arrayContaining(["tech_lead", "architect"]));
    expect((await patch(product.id, { name: "app", lander: false })).status).toBe(200);
    expect((await getProduct(product.id))!.rolesOn).toContain("tech_lead");
  });

  it("leaves a role a person switched off alone when a second repo gets a lander, or the first gets it again", async () => {
    const product = await createProduct(`Lander second ${Math.random()}`);
    await createProductRepo(product.id, "app", { remoteUrl: "https://example.com/app.git" });
    await createProductRepo(product.id, "web", { remoteUrl: "https://example.com/web.git" });
    await patch(product.id, { name: "app", lander: true });
    await setProductRole(product.id, "tech_lead", false);
    await setProductRole(product.id, "architect", false);
    await patch(product.id, { name: "web", lander: true });
    await patch(product.id, { name: "app", lander: true });
    expect((await getProduct(product.id))!.rolesOn).toEqual([]);
  });
});

describe("PATCH /api/products/[id]/repos and a push branch (AFK-10294)", () => {
  const patch = (id: string, body: object) =>
    PATCH(new Request(`http://x/api/products/${id}/repos`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

  it("writes a person's push branch at once, refuses what the rules refuse, and clears it with '' or null", async () => {
    const product = await createProduct(`Push branch route ${Math.random()}`);
    await createProductRepo(product.id, "app", { remoteUrl: "https://git.example/acme/app.git" });
    const pushBranch = async () => (await getProduct(product.id))!.repos[0].pushBranch;
    const main = await patch(product.id, { name: "app", pushBranch: "main" });
    expect(main.status).toBe(400);
    expect((await main.json()).error).toMatch(/"main" is a branch afk already uses/);
    const both = await patch(product.id, { name: "app", pushBranch: "afk/line", releaseBranch: "afk/release" });
    expect(both.status).toBe(400);
    expect((await both.json()).error).toBe("a repo takes a release branch or a push branch, never both");
    expect(await pushBranch()).toBeNull();

    const set = await patch(product.id, { name: "app", pushBranch: " afk/line " });
    expect(set.status).toBe(200);
    expect((await set.json()).repo.pushBranch).toBe("afk/line");
    expect((await patch(product.id, { name: "app", pushBranch: "" })).status).toBe(200);
    expect(await pushBranch()).toBeNull();
    expect((await patch(product.id, { name: "app", pushBranch: "afk/line" })).status).toBe(200);
    expect((await patch(product.id, { name: "app", pushBranch: null })).status).toBe(200);
    expect(await pushBranch()).toBeNull();
  });
});

describe("PATCH /api/products/[id]/repos and pull requests (AFK-10411)", () => {
  const patch = (id: string, body: object) =>
    PATCH(new Request(`http://x/api/products/${id}/repos`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

  it("refuses what the mode's rules refuse, never beside a push branch, and clears it with null or false", async () => {
    const product = await createProduct(`Pull requests route ${Math.random()}`);
    await createProductRepo(product.id, "app", { remoteUrl: "https://github.com/acme/app.git" });
    const mode = async () => (await getProduct(product.id))!.repos[0].pullRequests;
    const off = await patch(product.id, { name: "app", pullRequests: {} });
    expect(off.status).toBe(400);
    expect((await off.json()).error).toMatch(/^app isn't on afk's lander/);
    const both = await patch(product.id, { name: "app", pullRequests: {}, pushBranch: "afk/line" });
    expect(both.status).toBe(400);
    expect((await both.json()).error).toBe("app lands through pull requests on GitHub. Clear that first: a repo lands through pull requests or pushes a branch of its own, never both.");
    expect(await mode()).toBeNull();
    expect((await patch(product.id, { name: "app", pullRequests: null })).status).toBe(200);
    expect((await patch(product.id, { name: "app", pullRequests: false })).status).toBe(200);
    expect(await mode()).toBeNull();
    // Nor a held push beside the mode (AFK-10411's Verify, F1).
    await updateProductRepo(product.id, "app", { pullRequests: { merge: "checks", method: "rebase" } });
    const held = await patch(product.id, { name: "app", autoPush: false });
    expect(held.status).toBe(400);
    expect((await held.json()).error).toMatch(/^app lands through pull requests on GitHub, and afk merges each into main there, so its push can't be held/);
    expect((await getProduct(product.id))!.repos[0].autoPush).toBe(true);
  });
});
