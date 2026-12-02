// People (AFK-1036): the Mac's one person, whom every way of naming it
// reaches, and a sign-in's refresh on a Mac and on a hub.

import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const user = vi.hoisted(() => ({ login: null as string | null, name: null as string | null }));
vi.mock("./sign-in", async (real) => ({
  ...(await real<typeof import("./sign-in")>()),
  configuredUser: async () => user.login,
  configuredUserName: async () => user.name,
}));

import { getPerson, listPeople, peopleLastSeen, personIdentities, signInPerson } from "./store/bound/people";
import { countStatements } from "./store/connection";
import type { Connection } from "./store";
import { signInOnHub } from "./hub-sign-in";
import { macAccount, macPerson } from "./people";
import { actorOf } from "./actor";
import { peopleAt } from "./people-view";
import { cwdStub, tmpdirSeen } from "./child-cwd.fixture";

const g = globalThis as unknown as {
  __afkMacPerson?: { at: number };
  __afkMacAccount?: Promise<{ short: string; full: string }>;
  __afkSignIns?: Map<string, { at: number }>;
  __afkConnection?: Connection;
};

beforeEach(() => {
  delete g.__afkMacPerson;
  g.__afkSignIns?.clear();
});

describe("the macOS account", () => {
  it("reads the full name from id -F, started in the system's temporary directory (AFK-12661)", async () => {
    const id = cwdStub("id", "echo 'Avery Quinn'");
    delete g.__afkMacAccount;
    vi.stubEnv("PATH", id.path);
    try {
      expect((await macAccount()).full).toBe("Avery Quinn");
      expect(id.started()).toEqual([tmpdirSeen()]);
    } finally {
      vi.unstubAllEnvs();
      delete g.__afkMacAccount;
      rmSync(id.bin, { recursive: true, force: true });
    }
  });
});

describe("the Mac's one person", () => {
  it("is the same person however the Mac names it: the macOS account, then the tailnet login", async () => {
    // Tests share one store, so a Mac person may already exist from another
    // case; what matters is that every name reaches one person.
    user.login = null;
    const byAccount = await macPerson();
    user.login = `avery-${Math.random().toString(36).slice(2)}@github`;
    user.name = "Avery Quinn";
    const byTailnet = await macPerson();
    expect(byTailnet.id).toBe(byAccount.id);
    expect(byTailnet.name).toBe("Avery Quinn");
    const issuers = (await personIdentities(byAccount.id)).map((i) => i.issuer);
    expect(issuers).toEqual(expect.arrayContaining(["mac", "tailnet"]));
    expect((await personIdentities(byAccount.id)).find((i) => i.issuer === "mac")!.subject).toBe((await macAccount()).short);
    // Nothing made a second Mac person.
    const macPeople = [];
    for (const p of await listPeople()) {
      if ((await personIdentities(p.id)).some((i) => i.issuer === "mac" || i.issuer === "tailnet")) macPeople.push(p.id);
    }
    expect(macPeople).toEqual([byAccount.id]);
    expect(await actorOf(`person:${byAccount.id}`)).toEqual({ id: byAccount.id, name: "Avery Quinn" });
    expect(await actorOf("runner:s1")).toBeNull();
  });

  it("takes its email from AFK_USER_EMAIL where it's set, over a tailnet login (AFK-1042)", async () => {
    user.login = `avery-${Math.random().toString(36).slice(2)}@github`;
    user.name = "Avery Quinn";
    process.env.AFK_USER_EMAIL = "avery@example.com";
    try {
      const me = await macPerson();
      expect((await getPerson(me.id))!.email).toBe("avery@example.com");
    } finally {
      delete process.env.AFK_USER_EMAIL;
    }
  });
});

/**
 * The refresh once a sign-in's held minute lapses (AFK-2341): a read path
 * runs it, so where nothing changed it takes no transaction and bumps no
 * generation, while the person's last seen still moves; and requests that
 * find the hold lapsed together send one refresh between them.
 */
describe("a sign-in's refresh", () => {
  const db = () => g.__afkConnection!.db;
  const longAgo = "2020-01-01T00:00:00.000Z";
  const seenLongAgo = (id: string) => db().prepare("UPDATE people SET last_seen_at = ? WHERE id = ?").run(longAgo, id);
  const lapse = () => {
    if (g.__afkMacPerson) g.__afkMacPerson.at = 0;
    for (const held of g.__afkSignIns?.values() ?? []) held.at = 0;
  };
  /** The refresh's statements, and whether it bumped any table's generation. */
  async function refreshed<T>(fn: () => Promise<T>) {
    const bump = vi.spyOn(db().generations, "bump");
    try {
      const counted = await countStatements(fn);
      return { ...counted, bumped: bump.mock.calls.length };
    } finally {
      bump.mockRestore();
    }
  }
  const transactional = (statements: string[]) => statements.filter((t) => /^(BEGIN|SAVEPOINT)$|pg_advisory_xact_lock/.test(t));

  it("on a Mac, sends no transaction and bumps no generation where nothing changed, and stamps the person seen", async () => {
    user.login = `avery-${Math.random().toString(36).slice(2)}@github`;
    user.name = "Avery Quinn";
    const me = await macPerson();
    await seenLongAgo(me.id);
    lapse();
    const r = await refreshed(() => macPerson());
    expect(r.value).toEqual(me);
    expect(transactional(r.statements)).toEqual([]);
    expect(r.bumped).toBe(0);
    expect(Date.parse((await peopleLastSeen()).get(me.id)!)).toBeGreaterThan(Date.parse(longAgo));
  });

  it("on a hub, sends no transaction and bumps no generation where nothing changed, and stamps the person seen", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    const signedIn = { issuer: iss, subject: "dee", name: "Dee", email: "dee@example.com", groups: ["afk-x"], signedInAt: "2026-10-16T08:52:00.000Z" };
    const dee = await signInOnHub(signedIn);
    await seenLongAgo(dee.id);
    lapse();
    const r = await refreshed(() => signInOnHub(signedIn));
    expect(r.value).toEqual(dee);
    expect(transactional(r.statements)).toEqual([]);
    expect(r.bumped).toBe(0);
    expect(Date.parse((await peopleLastSeen()).get(dee.id)!)).toBeGreaterThan(Date.parse(longAgo));
  });

  it("moves the People card's last seen, though it evicts nothing", async () => {
    user.login = `avery-${Math.random().toString(36).slice(2)}@github`;
    user.name = "Avery Quinn";
    const me = await macPerson();
    await seenLongAgo(me.id);
    const row = async () => (await peopleAt({ kind: "all" }, me.id)).people.find((p) => p.person.id === me.id)!;
    expect(Date.parse((await row()).person.lastSeenAt!)).toBe(Date.parse(longAgo));
    lapse();
    await macPerson();
    expect(Date.parse((await row()).person.lastSeenAt!)).toBeGreaterThan(Date.parse(longAgo));
  });

  it("still takes the transaction where the name changed, and a null email changes nothing", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    const eve = await signInPerson({ issuer: iss, subject: "eve", name: "Eve", email: "eve@example.com" });
    const same = await countStatements(() => signInPerson({ issuer: iss, subject: "eve", name: "Eve", email: null }));
    expect(transactional(same.statements)).toEqual([]);
    const renamed = await countStatements(() => signInPerson({ issuer: iss, subject: "eve", name: "Eve Adeyemi", email: null }));
    expect(transactional(renamed.statements).length).toBeGreaterThan(0);
    expect(renamed.value).toMatchObject({ id: eve.id, name: "Eve Adeyemi", email: "eve@example.com" });
  });

  it("sends one refresh between requests that find the hold lapsed at the same moment", async () => {
    user.login = `avery-${Math.random().toString(36).slice(2)}@github`;
    user.name = "Avery Quinn";
    await macPerson();
    lapse();
    const mac = await countStatements(() => Promise.all(Array.from({ length: 20 }, () => macPerson())));
    expect(new Set(mac.value.map((a) => a.id)).size).toBe(1);
    expect(mac.statements.filter((t) => /UPDATE people/.test(t))).toHaveLength(1);

    const iss = `https://idp-${Math.random()}.example`;
    const signedIn = { issuer: iss, subject: "fay", name: "Fay", email: null, groups: [], signedInAt: "2026-10-16T08:52:00.000Z" };
    await signInOnHub(signedIn);
    lapse();
    const hub = await countStatements(() => Promise.all(Array.from({ length: 20 }, () => signInOnHub(signedIn))));
    expect(new Set(hub.value.map((a) => a.id)).size).toBe(1);
    expect(hub.statements.filter((t) => /UPDATE people/.test(t))).toHaveLength(1);
  });
});
