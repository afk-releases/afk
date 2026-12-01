// A hub's sign-in (AFK-1036, AFK-2461): its people and their groups, and the
// link codes that make a chart Admin's first sign-in a person afk already
// knows (AFK-1937).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPerson, linkCodeByHash, listSettingWrites, personByIdentity, personIdentities, redeemLinkCode, signInPerson } from "./store/bound/people";
import { personGroups } from "./store/bound/roles";
import { hashToken } from "./sign-in";
import { connection } from "./store/bound/connection";
import { countStatements } from "./store/connection";
import { log } from "./log";
import { HELD_MS, LinkRefused, LinkWaiting, mintLinkCode, signInOnHub } from "./hub-sign-in";

const g = globalThis as unknown as {
  __afkSignIns?: Map<string, { at: number }>;
};

beforeEach(() => {
  g.__afkSignIns?.clear();
});

describe("a hub's sign-ins", () => {
  it("makes two people of two identities, and finds each again", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    const ada = await signInOnHub({ issuer: iss, subject: "ada", name: "Ada", email: "ada@example.com", groups: [] });
    const ben = await signInOnHub({ issuer: iss, subject: "ben", name: "Ben", email: null, groups: [] });
    expect(ada.id).not.toBe(ben.id);
    expect((await signInOnHub({ issuer: iss, subject: "ada", name: "Ada", email: null, groups: [] })).id).toBe(ada.id);
    expect((await getPerson(ada.id))!.email).toBe("ada@example.com");
  });

  it("keeps each person's groups as their latest sign-in read them, as of when they signed in (AFK-1037)", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    const at = "2026-10-16T08:52:00.000Z";
    const cy = await signInOnHub({ issuer: iss, subject: "cy", name: "Cy", email: null, groups: ["afk-admins", "afk-x"], signedInAt: at });
    expect(await personGroups(cy.id)).toMatchObject({ groups: ["afk-admins", "afk-x"], readAt: at });
    // A group taken away in the provider is gone at the next sign-in, inside the minute or not.
    await signInOnHub({ issuer: iss, subject: "cy", name: "Cy", email: null, groups: ["afk-x"], signedInAt: "2026-10-16T09:00:00.000Z" });
    expect(await personGroups(cy.id)).toMatchObject({ groups: ["afk-x"], readAt: "2026-10-16T09:00:00.000Z" });
  });
});

describe("two live sign-ins of one identity (AFK-9128)", () => {
  const db = connection.db;
  const iss = () => `https://idp-${Math.random().toString(36).slice(2)}.example`;
  const OLD = "2026-11-22T14:00:00.000Z";
  const NEW = "2026-11-22T15:16:49.000Z";
  let now = Date.parse("2026-11-22T16:00:00.000Z");

  beforeEach(async () => {
    // The SIEM export on, so each sign-in that counts queues a record.
    await db.prepare("INSERT INTO settings (key, value) VALUES ('siem_export:all', '{}') ON CONFLICT (key) DO NOTHING").run();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await db.prepare("DELETE FROM settings WHERE key = 'siem_export:all'").run();
  });

  /** Past the hold, so the next request refreshes. */
  const lapse = () => vi.setSystemTime((now += HELD_MS + 1));
  const xmin = async (personId: string) => ((await db.prepare("SELECT xmin::text AS x FROM person_groups WHERE person_id = ?").get(personId)) as { x: string }).x;
  const signIns = async (personId: string) =>
    ((await db.prepare("SELECT record->>'signedInAt' AS at FROM siem_outbox WHERE stream = 'sign_in' AND record->>'personId' = ? ORDER BY seq").all(personId)) as { at: string }[]).map((r) => r.at);

  /** Each request in turn, counting the writes to the person's groups row by its xmin. */
  async function requests(personId: string, tokens: (() => Promise<unknown>)[]): Promise<number> {
    let writes = 0;
    let was = await xmin(personId);
    for (const t of tokens) {
      await t();
      const x = await xmin(personId);
      if (x !== was) writes++;
      was = x;
    }
    return writes;
  }

  it("write once, for the newer token, however often they take turns inside a hold and across lapses", async () => {
    const i = iss();
    const as = (signedInAt: string) => () => signInOnHub({ issuer: i, subject: "lau", name: "Lau", email: null, groups: [], signedInAt });
    const lau = await as(OLD)();
    expect(await signIns(lau.id)).toEqual([OLD]);
    const turns = Array.from({ length: 10 }, (_, n) => [as(NEW), as(OLD), ...(n % 2 ? [async () => lapse()] : [])]).flat();
    expect(await requests(lau.id, turns)).toBe(1);
    expect(await personGroups(lau.id)).toMatchObject({ groups: [], readAt: NEW });
    expect(await signIns(lau.id)).toEqual([OLD, NEW]);
  });

  it("keep the newer token's groups when the older one's differ, so a group taken away stays gone", async () => {
    const i = iss();
    const as = (signedInAt: string, groups: string[]) => () => signInOnHub({ issuer: i, subject: "kai", name: "Kai", email: null, groups, signedInAt });
    const kai = await as(OLD, ["afk-admins", "afk-x"])();
    // Removed from afk-admins at the provider: the newer token says so, once.
    expect(await requests(kai.id, [as(NEW, ["afk-x"])])).toBe(1);
    expect(await signIns(kai.id)).toEqual([OLD, NEW]);
    expect(await requests(kai.id, [lapse, as(OLD, ["afk-admins", "afk-x"]), lapse, as(OLD, ["afk-admins", "afk-x"]), as(NEW, ["afk-x"])].map((f) => async () => f()))).toBe(0);
    expect(await personGroups(kai.id)).toMatchObject({ groups: ["afk-x"], readAt: NEW });
    expect(await signIns(kai.id)).toEqual([OLD, NEW]);
  });

  it("keep the newer token's row when both tokens refresh at the same moment, newer first", async () => {
    const i = iss();
    const as = (signedInAt: string, groups: string[]) => () => signInOnHub({ issuer: i, subject: "ren", name: "Ren", email: null, groups, signedInAt });
    const ren = await as("2026-11-22T13:00:00.000Z", ["admins"])();
    lapse();
    // Both read the 13:00 row before either writes; only the newer may write.
    await Promise.all([as(NEW, [])(), as(OLD, ["admins"])()]);
    expect(await personGroups(ren.id)).toMatchObject({ groups: [], readAt: NEW });
    expect(await signIns(ren.id)).toEqual(["2026-11-22T13:00:00.000Z", NEW]);
    // And the hold keeps the newer token's time: the older one is served from it.
    expect((await countStatements(as(OLD, ["admins"]), { warm: true })).statements).toEqual([]);
  });

  it("send no statement for an older token inside the hold, and keep the newer time held after an older token's refresh", async () => {
    const i = iss();
    const as = (signedInAt: string) => () => signInOnHub({ issuer: i, subject: "mo", name: "Mo", email: null, groups: [], signedInAt });
    await as(NEW)();
    expect((await countStatements(as(OLD), { warm: true })).statements).toEqual([]);
    lapse();
    // The older token refreshes first after the lapse, and writes nothing...
    await as(OLD)();
    // ...and the newer token's next request is still served from the hold.
    expect((await countStatements(as(NEW), { warm: true })).statements).toEqual([]);
    expect((await countStatements(as(OLD), { warm: true })).statements).toEqual([]);
  });

  it("log each write with the person and both token times, naming no token, email or groups", async () => {
    const info = vi.spyOn(log, "info");
    try {
      const i = iss();
      const as = (signedInAt: string) => () => signInOnHub({ issuer: i, subject: "ida", name: "Ida", email: "ida@acme.test", groups: ["acme-admins"], signedInAt });
      const ida = await as(OLD)();
      lapse();
      await as(NEW)();
      const lines = info.mock.calls.filter(([m, line]) => m === "people" && String(line).includes(ida.id)).map(([, line]) => String(line));
      expect(lines).toEqual([
        `${ida.id}'s groups written: token of ${OLD}, stored none, groups changed`,
        `${ida.id}'s groups written: token of ${NEW}, stored ${OLD}`,
      ]);
      for (const line of lines) expect(line).not.toMatch(/ida@acme\.test|acme-admins|ey[A-Za-z0-9_-]{10,}/);
    } finally {
      info.mockRestore();
    }
  });

  it("log an older token once per identity and token time, however many requests carry it across lapses", async () => {
    const info = vi.spyOn(log, "info");
    try {
      const i = iss();
      const as = (signedInAt: string) => () => signInOnHub({ issuer: i, subject: "oli", name: "Oli", email: null, groups: [], signedInAt });
      const oli = await as(NEW)();
      for (let n = 0; n < 6; n++) {
        await as(OLD)();
        await as(OLD)();
        if (n % 2) lapse();
      }
      const older = info.mock.calls.filter(([m, line]) => m === "people" && String(line).includes(oli.id) && String(line).includes("older token")).map(([, line]) => String(line));
      expect(older).toEqual([`${oli.id} signed in with an older token, of ${OLD}, than the stored ${NEW}: nothing written`]);
    } finally {
      info.mockRestore();
    }
  });

  it("take a token with no time as neither newer nor older: changed groups write, and only a first sign-in is recorded", async () => {
    const i = iss();
    const as = (groups: string[]) => () => signInOnHub({ issuer: i, subject: "noa", name: "Noa", email: null, groups, signedInAt: null });
    const noa = await as(["afk-x"])();
    expect(await signIns(noa.id)).toEqual([null]);
    // Matched on its groups inside the hold.
    expect((await countStatements(as(["afk-x"]), { warm: true })).statements).toEqual([]);
    expect(await requests(noa.id, [as(["afk-x"]), lapse, as(["afk-x"]), as(["afk-y"])].map((f) => async () => f()))).toBe(1);
    // Stamped when it was read, as a sign-in with no time always was.
    expect(await personGroups(noa.id)).toMatchObject({ groups: ["afk-y"] });
    expect(await signIns(noa.id)).toEqual([null]);
  });
});

describe("a link code (AFK-1937)", () => {
  const iss = `https://login-${Math.random().toString(36).slice(2)}.example/t/v2.0`;
  const sub = () => `oid-${Math.random().toString(36).slice(2)}`;
  /** A Mac's person, as the restored board carries them across, and a hub whose chart names `admin` its Admin. */
  async function fixture(admin: string) {
    process.env.AFK_OIDC_ISSUER = iss;
    process.env.AFK_HUB_ADMINS = JSON.stringify([{ label: "ada", subject: admin }]);
    const mac = await signInPerson({ issuer: "tailnet", subject: `ada-${Math.random().toString(36).slice(2)}@github`, name: "Ada Okafor" });
    return { id: mac.id, name: mac.name };
  }
  beforeEach(() => {
    delete process.env.AFK_OIDC_ISSUER;
    delete process.env.AFK_HUB_ADMINS;
  });

  it("makes the chart Admin's first door sign-in the Mac's person, from the verified identity alone", async () => {
    const oid = sub();
    const mac = await fixture(oid);
    const { code, expiresAt } = await mintLinkCode(mac);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600_000);
    // Only the hash is kept.
    expect(await linkCodeByHash(code)).toBeNull();
    expect((await linkCodeByHash(hashToken(code)))!.redeemedAt).toBeNull();
    const signedIn = { issuer: iss, subject: oid, name: "Ada (Entra)", email: "ada@fixture.example", groups: [] };
    const person = await signInOnHub(signedIn, code);
    expect(person.id).toBe(mac.id);
    expect((await personIdentities(mac.id)).map((i) => i.issuer)).toEqual(expect.arrayContaining(["tailnet", iss]));
    expect(await linkCodeByHash(hashToken(code))).toMatchObject({ personId: mac.id, redeemed: { issuer: iss, subject: oid } });
    // The next sign-in finds the same person with no code at all.
    g.__afkSignIns?.clear();
    expect((await signInOnHub(signedIn)).id).toBe(mac.id);
    const writes = (await listSettingWrites(50)).filter((w) => w.person?.id === mac.id).map((w) => w.what);
    expect(writes).toEqual(expect.arrayContaining(["link code minted", "identity linked"]));
  });

  it("is refused to a sign-in the chart doesn't name, and makes no person in its place", async () => {
    const mac = await fixture(sub());
    const { code } = await mintLinkCode(mac);
    const other = sub();
    await expect(signInOnHub({ issuer: iss, subject: other, name: "Mallory", email: null, groups: [] }, code)).rejects.toThrow(LinkRefused);
    expect(await personByIdentity(iss, other)).toBeNull();
    expect((await linkCodeByHash(hashToken(code)))!.redeemedAt).toBeNull();
    // Spent, so no code waits for the tests after this one (AFK-3294).
    expect((await redeemLinkCode(hashToken(code), iss, sub())).ok).toBe(true);
  });

  it("works once, and never for an unknown or expired code", async () => {
    const oid = sub();
    const mac = await fixture(oid);
    const { code } = await mintLinkCode(mac);
    await expect(signInOnHub({ issuer: iss, subject: oid, name: "Ada", email: null, groups: [] }, "not-a-code")).rejects.toThrow(/not one this AFK knows/);
    expect(await personByIdentity(iss, oid)).toBeNull();
    expect((await redeemLinkCode(hashToken(code), iss, oid)).ok).toBe(true);
    expect(await redeemLinkCode(hashToken(code), iss, sub())).toEqual({ ok: false, reason: "that link code has already been used" });
    const db = { ...(await import("./store/bound/people")) };
    await db.mintLinkCode(mac.id, hashToken("stale"), new Date(Date.now() - 1000).toISOString());
    expect(await redeemLinkCode(hashToken("stale"), iss, sub())).toEqual({ ok: false, reason: "that link code has expired" });
  });

  it("holds the chart Admin's first sign-in while a code waits, making no person, and records it (AFK-3294)", async () => {
    const oid = sub();
    const mac = await fixture(oid);
    const { code } = await mintLinkCode(mac);
    const signedIn = { issuer: iss, subject: oid, name: "Ada (stray tab)", email: null, groups: [] };
    await expect(signInOnHub(signedIn)).rejects.toThrow(LinkWaiting);
    await expect(signInOnHub(signedIn)).rejects.toThrow(LinkWaiting);
    expect(await personByIdentity(iss, oid)).toBeNull();
    const held = (await listSettingWrites(50)).filter((w) => w.what === "sign-in held for a link code" && JSON.stringify(w.value).includes(oid));
    // Recorded once a minute, however many requests it held.
    expect(held).toHaveLength(1);
    expect(held[0].person).toBeNull();
    // The code, at /link, still makes the sign-in the Mac's person.
    expect((await signInOnHub(signedIn, code)).id).toBe(mac.id);
  });

  it("still holds the chart Admin inside the held minute while a code waits, once their person is gone (AFK-3294, finding 11)", async () => {
    const oid = sub();
    const mac = await fixture(oid);
    const signedIn = { issuer: iss, subject: oid, name: "Ada (stray tab)", email: null, groups: [] };
    const { code } = await mintLinkCode(mac);
    // A stray sign-in's person, held for the minute, and since removed from
    // the store by hand: the cache still names them, the store doesn't.
    (g.__afkSignIns ??= new Map()).set(`${iss} ${oid}`, { person: { id: "removed", name: signedIn.name }, at: Date.now(), groups: ` ${JSON.stringify([])}` });
    await expect(signInOnHub(signedIn)).rejects.toThrow(LinkWaiting);
    expect((await signInOnHub(signedIn, code)).id).toBe(mac.id);
  });

  it("lets the chart Admin sign in as today once the code is spent or expired (AFK-3294)", async () => {
    const oid = sub();
    const mac = await fixture(oid);
    const { code } = await mintLinkCode(mac);
    expect((await redeemLinkCode(hashToken(code), iss, sub())).ok).toBe(true);
    const db = { ...(await import("./store/bound/people")) };
    await db.mintLinkCode(mac.id, hashToken(`stale-${oid}`), new Date(Date.now() - 1000).toISOString());
    const person = await signInOnHub({ issuer: iss, subject: oid, name: "Ada", email: null, groups: [] });
    expect(person.id).not.toBe(mac.id);
    expect((await personByIdentity(iss, oid))!.id).toBe(person.id);
  });

  it("never holds a sign-in the chart doesn't name as an Admin, even while a code waits (AFK-3294)", async () => {
    const mac = await fixture(sub());
    const { code } = await mintLinkCode(mac);
    const other = sub();
    const person = await signInOnHub({ issuer: iss, subject: other, name: "Grace", email: null, groups: [] });
    expect((await personByIdentity(iss, other))!.id).toBe(person.id);
    expect((await redeemLinkCode(hashToken(code), iss, sub())).ok).toBe(true);
  });

  it("leaves a sign-in that is already someone's as it was, and the code unused", async () => {
    const oid = sub();
    const mac = await fixture(oid);
    const already = await signInOnHub({ issuer: iss, subject: oid, name: "Ada", email: null, groups: [] });
    expect(already.id).not.toBe(mac.id);
    g.__afkSignIns?.clear();
    const { code } = await mintLinkCode(mac);
    expect((await signInOnHub({ issuer: iss, subject: oid, name: "Ada", email: null, groups: [] }, code)).id).toBe(already.id);
    expect((await linkCodeByHash(hashToken(code)))!.redeemedAt).toBeNull();
    expect(await redeemLinkCode(hashToken(code), iss, oid)).toEqual({ ok: false, reason: "this sign-in is already Ada's on this AFK, so it can't be linked" });
  });
});
