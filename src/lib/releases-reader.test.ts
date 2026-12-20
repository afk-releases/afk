// AFK-14586. Whose approval Releases' gates, its step headings and a row's
// warning name, read by each person: a Production approver at the product
// reads *your approval*, anyone else the group's, as the Inbox addresses a
// stored Delivery (`addresseesOf`). A Mac's one person approves everything.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct } from "./store/bound/products";
import { grantRole } from "./store/bound/roles";
import { signInOnHub } from "./hub-sign-in";
import { PERSON_HEADER } from "./sign-in";
import { releasesSeenBy } from "./releases-read";
import { releasesReaderOf, type ReleasesReader } from "./releases-reader";
import { EVERYTHING } from "./sight";
import type { Actor } from "./domain/jobs";
import type { ReleaseGate, ReleasesPayload } from "./domain/releases";

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };
let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
  iss = `https://idp-${Math.random().toString(36).slice(2)}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "ada" }]));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const person = async (subject: string, name: string): Promise<Actor> => {
  const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
  return { id: p.id, name: p.name };
};
const asking = (who: string | null) => new Request("http://hub.invalid/api/products/p/releases", { headers: who ? { [PERSON_HEADER]: who } : {} });

describe("who reads Releases (AFK-14586)", () => {
  it("is a Production approver where a group they hold reaches the product, and nobody else is", async () => {
    const product = await createProduct(`Reader ${Math.random().toString(36).slice(2)}`);
    const [ada, sam, jo, kim, pat] = await Promise.all([person("ada", "Ada Okafor"), person("sam", "Sam Okafor"), person("jo", "Jo Bell"), person("kim", "Kim Ito"), person("pat", "Pat Lee")]);
    const at = { kind: "product" as const, id: product.id };
    await grantRole({ personId: sam.id, scope: at, role: "production", by: ada });
    await grantRole({ personId: jo.id, scope: at, role: "member", by: ada });
    await grantRole({ personId: pat.id, scope: at, role: "policy", by: ada });
    // A client's group reaches each of its products.
    await grantRole({ personId: kim.id, scope: { kind: "client", id: product.clientId }, role: "production", by: ada });
    const approves = async (who: string | null) => (await releasesReaderOf(asking(who), product.id, true)).approves;
    expect(await approves(`person:${sam.id}`)).toBe(true);
    expect(await approves(`person:${kim.id}`)).toBe(true);
    // A Member who steers there, a Policy approver, an Admin at All clients who holds no group, and a machine, which names no person.
    expect(await approves(`person:${jo.id}`)).toBe(false);
    expect(await approves(`person:${pat.id}`)).toBe(false);
    expect(await approves(`person:${ada.id}`)).toBe(false);
    expect(await approves("driver:stg")).toBe(false);
    expect(await releasesReaderOf(asking(`person:${jo.id}`), product.id, true)).toEqual({ id: jo.id, signOut: "/oauth2/logout", approves: false });
    // A Mac's one person.
    expect(await releasesReaderOf(asking(null), product.id, false)).toEqual({ id: null, signOut: null, approves: true });
  });
});

/** One row moving onto prd past a stored Delivery, and onto the cells past one still to be asked for, with a widen's Accept. */
function payload(): ReleasesPayload {
  const move = (gates: ReleaseGate[]) => ({ version: "b".repeat(40), commit: true, gates, quiet: null, reason: null, deliveryId: "d1" });
  return {
    productId: "p",
    productName: "Shop",
    source: "chains",
    placed: true,
    environmentError: null,
    serves: [],
    groups: [
      {
        key: "g",
        heading: "shop",
        places: [
          { key: "workshop", label: "Workshop", line: "shop's main", health: null, url: null },
          { key: "prd", label: "prd", line: "moves on your approval", onApproval: true, health: null, url: null },
          { key: "cells", label: "cells", line: "moves when afk delivers", health: null, url: null },
        ],
        rows: [
          {
            key: "chain:c",
            name: "shop",
            line: null,
            repo: "shop",
            chain: "c",
            takes: ["shop"],
            places: [],
            cells: [],
            moves: [
              move([{ key: "soak", label: "soak: 3h to go", mark: "under-way" }, { key: "card", label: "your approval", mark: "you", card: "questions:t1", approval: "stored" }]),
              move([{ key: "verdict:security_lead", label: "your Accept of FIX-9", mark: "you", href: "/todos/FIX-9" }, { key: "card", label: "your approval, once it is asked for", mark: "not-yet", approval: "asked" }]),
            ],
            waitsOnYou: true,
            onTheWay: true,
          },
        ],
      },
    ],
  };
}

describe("Releases as each reader reads whose approval (AFK-14586)", () => {
  const signedIn = (approves: boolean): ReleasesReader => ({ id: "p-1", signOut: "/oauth2/logout", approves });

  it("reads your approval to a Production approver, and to a Mac's one person, as the kept reading words it", () => {
    const read = payload();
    expect(releasesSeenBy(read, EVERYTHING, signedIn(true))).toEqual(read);
    expect(releasesSeenBy(read, EVERYTHING, { id: null, signOut: null, approves: true })).toEqual(read);
    expect(releasesSeenBy(read, EVERYTHING)).toEqual(read);
  });

  it("reads the Production approvers' approval to anyone else, under way and still opening its Inbox item, and leaves an Accept theirs", () => {
    const [group] = releasesSeenBy(payload(), EVERYTHING, signedIn(false)).groups;
    expect(group.places.map((p) => p.line)).toEqual(["shop's main", "moves on the Production approvers' approval", "moves when afk delivers"]);
    const [row] = group.rows;
    expect(row.moves[0].gates).toEqual([
      { key: "soak", label: "soak: 3h to go", mark: "under-way" },
      { key: "card", label: "the Production approvers' approval", mark: "under-way", card: "questions:t1", approval: "stored" },
    ]);
    expect(row.moves[1].gates).toEqual([
      { key: "verdict:security_lead", label: "your Accept of FIX-9", mark: "you", href: "/todos/FIX-9" },
      { key: "card", label: "the Production approvers' approval, once it is asked for", mark: "not-yet", approval: "asked" },
    ]);
    // The Accept is still theirs, so the row still waits on them.
    expect(row.waitsOnYou).toBe(true);
  });

  it("waits on its reader only where some gate is still theirs", () => {
    const read = payload();
    read.groups[0].rows[0].moves[1].gates.shift();
    expect(releasesSeenBy(read, EVERYTHING, signedIn(false)).groups[0].rows[0]).toMatchObject({ waitsOnYou: false, onTheWay: true });
    expect(releasesSeenBy(read, EVERYTHING, signedIn(true)).groups[0].rows[0]).toMatchObject({ waitsOnYou: true, onTheWay: true });
  });
});
