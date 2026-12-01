import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PERSON_HEADER } from "@/lib/sign-in";

/*
 * AFK-10220, criterion 17: the Click ops switch, off as afk ships it, which
 * an Admin at All clients turns on or off at once, with the record saying
 * who; nobody else, and never a machine.
 */
const db = { ...(await import("@/lib/store/bound/roles")), ...(await import("@/lib/store/bound/products")), ...(await import("@/lib/store/bound/people")) };
const { signInOnHub } = await import("@/lib/hub-sign-in");
const { clickOpsOn, declaredPlatformsOn, setClickOps, setDeclaredPlatforms } = await import("@/lib/click-ops-switch");
const { GET, POST } = await import("./route");

let admin = "";
let member = "";
beforeAll(async () => {
  const iss = `https://idp-${Math.random()}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
  const now = new Date().toISOString();
  admin = (await signInOnHub({ issuer: iss, subject: "avery", name: "Avery Quinn", email: null, groups: [], signedInAt: now })).id;
  const product = await db.createProduct(`Click ops switch ${Math.random()}`);
  await db.addGroupMapping({ value: "members", scope: { kind: "product", id: product.id }, role: "member", by: null });
  member = (await signInOnHub({ issuer: iss, subject: "jo", name: "Jo Park", email: null, groups: ["members"], signedInAt: now })).id;
  await setClickOps(false);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await setDeclaredPlatforms(false);
  await setClickOps(false);
});

const turn = (on: unknown, who: string) =>
  POST(new Request("http://hub.test/api/click-ops", { method: "POST", headers: { "content-type": "application/json", [PERSON_HEADER]: who }, body: JSON.stringify({ on }) }));

describe("the Click ops switch (AFK-10220)", () => {
  it("is off as afk ships it", async () => {
    const res = await GET(new Request("http://hub.test/api/click-ops", { headers: { [PERSON_HEADER]: `person:${admin}` } }));
    expect(await res.json()).toEqual({ on: false, declared: false, canEdit: true });
  });

  it("is turned on and off at once by an Admin at All clients, the record saying who", async () => {
    expect((await turn(true, `person:${admin}`)).status).toBe(200);
    expect(await clickOpsOn()).toBe(true);
    const written = (await db.listSettingWrites(20)).filter((w) => w.what === "click-ops");
    expect(written[0]).toMatchObject({ scope: "all", person: { name: "Avery Quinn" }, value: { on: true } });
    expect((await turn(false, `person:${admin}`)).status).toBe(200);
    expect(await clickOpsOn()).toBe(false);
  });

  it("refuses anyone else, a machine and a body that says neither", async () => {
    expect((await turn(true, `person:${member}`)).status).toBe(403);
    expect((await turn(true, "machine")).status).toBe(403);
    expect((await turn(true, "driver:copy-1")).status).toBe(403);
    expect((await turn("yes", `person:${admin}`)).status).toBe(400);
    expect(await clickOpsOn()).toBe(false);
    const res = await GET(new Request("http://hub.test/api/click-ops", { headers: { [PERSON_HEADER]: `person:${member}` } }));
    expect(await res.json()).toEqual({ on: false, declared: false, canEdit: false });
  });
});

const press = (body: unknown, who: string) =>
  POST(new Request("http://hub.test/api/click-ops", { method: "POST", headers: { "content-type": "application/json", [PERSON_HEADER]: who }, body: JSON.stringify(body) }));

/*
 * AFK-11816, criterion 11: the declared-platforms switch, off as afk ships
 * it, which an Admin at All clients turns on only while click ops are on.
 */
describe("the declared-platforms switch (AFK-11816)", () => {
  it("refuses anyone but an Admin at All clients, and a machine", async () => {
    await setClickOps(true);
    try {
      expect((await press({ declared: true }, `person:${member}`)).status).toBe(403);
      expect((await press({ declared: true }, "machine")).status).toBe(403);
      expect(await declaredPlatformsOn()).toBe(false);
    } finally {
      await setClickOps(false);
    }
  });

  it("refuses to turn on while click ops are off, and stays off", async () => {
    const res = await press({ declared: true }, `person:${admin}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Turn click ops on first." });
    expect(await declaredPlatformsOn()).toBe(false);
  });

  it("turns on and off at once while click ops are on, the record saying who", async () => {
    await setClickOps(true);
    try {
      expect((await press({ declared: true }, `person:${admin}`)).status).toBe(200);
      expect(await declaredPlatformsOn()).toBe(true);
      const written = (await db.listSettingWrites(20)).filter((w) => w.what === "click-ops-declared");
      expect(written[0]).toMatchObject({ scope: "all", person: { name: "Avery Quinn" }, value: { on: true } });
      const read = await GET(new Request("http://hub.test/api/click-ops", { headers: { [PERSON_HEADER]: `person:${admin}` } }));
      expect(await read.json()).toEqual({ on: true, declared: true, canEdit: true });
      expect((await press({ declared: false }, `person:${admin}`)).status).toBe(200);
      expect(await declaredPlatformsOn()).toBe(false);
      expect((await db.listSettingWrites(20)).filter((w) => w.what === "click-ops-declared")[0]).toMatchObject({ value: { on: false } });
    } finally {
      await setDeclaredPlatforms(false);
      await setClickOps(false);
    }
  });

  it("refuses a body that names both switches, or neither", async () => {
    expect((await press({ on: true, declared: true }, `person:${admin}`)).status).toBe(400);
    expect((await press({}, `person:${admin}`)).status).toBe(400);
    expect((await press({ declared: "yes" }, `person:${admin}`)).status).toBe(400);
    expect(await clickOpsOn()).toBe(false);
    expect(await declaredPlatformsOn()).toBe(false);
  });
});
