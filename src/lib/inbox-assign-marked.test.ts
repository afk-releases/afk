// AFK-13843: the team Inbox. Each reader's items sit in Yours, Unclaimed or
// Others', the badge counts Yours and Unclaimed, a shared row says who has
// opened it, and Assign… marks every kind with no owner to change, on the
// Security lead's five conditions: no machine, the item's own scope, someone
// it already waits on, never a fixture identity, and nothing only its
// account's holder can do.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { publishDesign } from "./store/bound/designs";
import { markInboxOpenedBy } from "./store/bound/inbox-pushes";
import { getInboxAssignment } from "./store/bound/inbox-assignments";
import { createProduct } from "./store/bound/products";
import { createProposal } from "./store/bound/proposals";
import { grantRole } from "./store/bound/roles";
import { assignKeyOf, MARKED_KINDS, type InboxItem, type LeanInboxItem, type LeanInboxPayload } from "./domain/activity";
import type { AppStatus } from "./domain/chrome-status";
import type { Actor } from "./domain/jobs";
import { SIGHT_HEADER } from "./access";
import { PERSON_HEADER } from "./sign-in";
import { signInOnHub } from "./hub-sign-in";
import { assignRefusal } from "./owners";
import { loadRoleWorld, sightIn } from "./roles";
import type { Sight } from "./sight";

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };

// The routes read the Inbox afresh here, as the push clock's read would find it.
vi.mock("./inbox", async (actual) => {
  const real = await actual<typeof import("./inbox")>();
  return { ...real, sharedInbox: async () => await real.readInbox(), chromeInbox: async () => real.summaryOf(await real.readInbox()) };
});
vi.mock("./push", async (actual) => ({ ...(await actual<typeof import("./push")>()), notifyInbox: async () => 1 }));

const { readInbox, summaryOf } = await import("./inbox");
const { GET: inboxGET } = await import("@/app/api/inbox/route");
const { GET: statusGET } = await import("@/app/api/status/route");
const itemRoute = await import("@/app/api/inbox/assigned/route");
const { needsYouItems } = await import("./overview-read");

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

const tag = () => Math.random().toString(36).slice(2);
const person = async (subject: string, name: string): Promise<Actor> => {
  const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
  return { id: p.id, name: p.name };
};

/** A client's product with a proposal waiting on everyone who steers there: Ada Admin at All clients, Pat its Admin, Sam and Jo Members, Tom a Viewer, Una nothing. */
async function hub() {
  const client = await createClient(`Acme ${tag()}`);
  const product = await createProduct(`Till ${tag()}`, { clientId: client.id });
  const other = await createProduct(`Other ${tag()}`, { clientId: client.id });
  const [ada, pat, sam, jo, tom, una] = await Promise.all([
    person("ada", "Ada Okafor"),
    person("pat", "Pat Lee"),
    person("sam", "Sam Okafor"),
    person("jo", "Jo Bell"),
    person("tom", "Tom Reed"),
    person("una", "Una Kerr"),
  ]);
  const scope = { kind: "product" as const, id: product.id };
  await grantRole({ personId: pat.id, scope, role: "admin", by: ada });
  await grantRole({ personId: sam.id, scope, role: "member", by: ada });
  await grantRole({ personId: jo.id, scope, role: "member", by: ada });
  await grantRole({ personId: tom.id, scope, role: "viewer", by: ada });
  const { design } = await publishDesign({
    owner: { productId: product.id },
    manifest: { title: "Guests", boards: [{ file: "a.html", title: "A", frame: "desk", w: 1440, h: 900 }], notes: [] },
    files: [],
    note: "v1",
    sessionId: null,
  });
  const proposal = await createProposal({ productId: product.id, title: "Guest ordering", line: "l", points: [], designId: design.id, version: 1, sessionId: null });
  return { product, other, ada, pat, sam, jo, tom, una, key: `proposal:${proposal.id}`, query: `?scope=product:${product.id}` };
}

const sightOf = async (p: Actor): Promise<Sight> => sightIn(await loadRoleWorld(true), p.id);
const headers = async (p: Actor) => ({ [SIGHT_HEADER]: JSON.stringify(await sightOf(p)), [PERSON_HEADER]: `person:${p.id}` });

async function listed(p: Actor, key: string): Promise<LeanInboxItem | undefined> {
  const res = await inboxGET(new Request(`http://x/api/inbox?items=lean&t=${tag()}`, { headers: await headers(p) }));
  return ((await res.json()) as LeanInboxPayload).items.find((i) => i.key === key);
}

async function counted(p: Actor, key: string): Promise<boolean> {
  const res = await statusGET(new Request(`http://x/api/status?t=${tag()}`, { headers: await headers(p) }));
  return ((await res.json()) as AppStatus).inbox.keys.includes(key);
}

async function needsYou(p: Actor, key: string): Promise<boolean> {
  const item = (await readInbox()).items.find((i) => i.key === key)!;
  const n = needsYouItems(summaryOf(await readInbox()), p.id, await sightOf(p));
  return n.some((i) => i.kind === item.kind && i.at === item.at && i.productId === item.product?.id);
}

function req(method: string, who: string | null, body?: unknown, query = ""): Request {
  return new Request(`http://afk.test/x${query}`, {
    method,
    headers: { "content-type": "application/json", ...(who ? { [PERSON_HEADER]: who } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const as = (p: Actor) => `person:${p.id}`;

describe("the team Inbox's tabs and counts (AFK-13843)", () => {
  it("puts a shared item in Unclaimed for those it waits on, naming them and who has opened it, and in Others' for a Viewer", async () => {
    const w = await hub();
    await markInboxOpenedBy(w.pat.id, w.key, new Date(Date.now() + 1000).toISOString());
    const sams = (await listed(w.sam, w.key))!;
    expect(sams).toMatchObject({ place: "unclaimed", tab: "groups", why: `Waiting on anyone who steers ${w.product.name}: you, Ada Okafor, Jo Bell, Pat Lee` });
    expect(sams.onlyReads).toBeUndefined();
    expect(sams.to?.seenBy).toEqual([w.pat]);
    const toms = (await listed(w.tom, w.key))!;
    expect(toms).toMatchObject({ place: "others", onlyReads: true });
    // The badge, the switcher and Needs you count Yours and Unclaimed, never Others'.
    expect([await counted(w.sam, w.key), await counted(w.tom, w.key)]).toEqual([true, false]);
    expect([await needsYou(w.sam, w.key), await needsYou(w.tom, w.key)]).toEqual([true, false]);
  });

  it("moves an assigned item to its assignee's Yours and everyone else's Others', and counts it for the assignee alone", async () => {
    const w = await hub();
    const res = await itemRoute.PATCH(req("PATCH", as(w.sam), { key: w.key, personId: w.jo.id, from: null }, w.query));
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { assigned: w.jo } });
    expect(await listed(w.jo, w.key)).toMatchObject({ place: "yours", why: "Assigned to you by Sam Okafor" });
    // Sam can still act on it, so it isn't read-only to them.
    const sams = (await listed(w.sam, w.key))!;
    expect(sams).toMatchObject({ place: "others", why: "Assigned to Jo Bell by you" });
    expect(sams.onlyReads).toBeUndefined();
    expect(sams.to?.seenBy).toBeUndefined();
    expect(await listed(w.tom, w.key)).toMatchObject({ place: "others", onlyReads: true });
    expect([await counted(w.jo, w.key), await counted(w.sam, w.key), await counted(w.pat, w.key)]).toEqual([true, false, false]);
    expect([await needsYou(w.jo, w.key), await needsYou(w.sam, w.key)]).toEqual([true, false]);
  });

  it("lists in Assign…'s menu only those it waits on", async () => {
    const w = await hub();
    const menu = (await (await itemRoute.GET(req("GET", as(w.jo), undefined, `${w.query}&key=${w.key}`))).json()) as { heading: string; people: { name: string }[] };
    expect({ heading: menu.heading, people: menu.people.map((p) => p.name) }).toEqual({ heading: "People it waits on", people: ["Ada Okafor", "Jo Bell", "Pat Lee", "Sam Okafor"] });
  });
});

describe("assigning a kind an assign only marks, on the Security lead's conditions (AFK-13843)", () => {
  it("marks every kind with no owner to change, and no question, stuck session or ask by that rule", () => {
    expect([...MARKED_KINDS].sort()).toEqual(["alert", "by_eye", "demo", "guardrail", "journey", "let_through", "limit", "new_team", "place_next", "proposal", "reset", "still"]);
    for (const kind of MARKED_KINDS) {
      const item = { kind, key: `${kind}:x` } as Pick<InboxItem, "kind" | "key" | "question">;
      expect([assignKeyOf(item, "steer"), assignKeyOf(item, "admins"), assignKeyOf(item, "holder"), assignKeyOf(item, "owner")]).toEqual([`${kind}:x`, `${kind}:x`, null, null]);
    }
    for (const kind of ["question", "stuck"] as const) expect(assignKeyOf({ kind, key: `${kind}:x` }, "steer")).toBeNull();
  });

  it("refuses a machine", async () => {
    const w = await hub();
    const res = await itemRoute.PATCH(req("PATCH", null, { key: w.key, personId: w.jo.id }, w.query));
    expect(res.status).toBe(403);
    expect(await getInboxAssignment(w.key)).toBeNull();
  });

  it("holds the item to its own scope", async () => {
    const w = await hub();
    for (const scope of [`?scope=product:${w.other.id}`, "?scope=all"]) {
      const res = await itemRoute.PATCH(req("PATCH", as(w.sam), { key: w.key, personId: w.jo.id }, scope));
      expect(res.status, scope).toBe(404);
    }
    expect(await getInboxAssignment(w.key)).toBeNull();
  });

  it("refuses an assignee it doesn't already wait on, and takes nobody", async () => {
    const w = await hub();
    for (const p of [w.tom, w.una]) {
      const res = await itemRoute.PATCH(req("PATCH", as(w.sam), { key: w.key, personId: p.id }, w.query));
      expect({ status: res.status, error: (await res.json()).error }).toEqual({ status: 400, error: `${p.name} isn't someone it waits on` });
    }
    await itemRoute.PATCH(req("PATCH", as(w.sam), { key: w.key, personId: w.jo.id, from: null }, w.query));
    const back = await itemRoute.PATCH(req("PATCH", as(w.sam), { key: w.key, personId: null, from: w.jo.id }, w.query));
    expect(await back.json()).toEqual({ assigned: null });
    expect(await getInboxAssignment(w.key)).toBeNull();
  });

  it("never names a fixture identity, whatever it steers", async () => {
    const world = { ...(await loadRoleWorld(true)), fixture: { personId: "p-proof", clientIds: [] } };
    for (const kind of ["steer", "admins"] as const) {
      expect(assignRefusal(world, { id: "p-proof", name: "Proof session" }, { kind, scope: { kind: "all" } }, "All clients")).toBe("Proof session is a fixture identity, and owns no work");
    }
  });

  it("gives nothing only its account's holder can do an Assign…", async () => {
    const w = await hub();
    const n = tag();
    const mark = { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Seat", by: w.pat.id, at: "2026-11-23T09:00:00.000Z" };
    const account = await createAccount(`Ended ${n}`, `/nowhere/ended-${n}`, {
      provider: "kiro",
      providerSettings: { region: "eu-central-1", signIn: { ...mark, endedAt: "2026-11-23T10:00:00.000Z" } },
      holder: w.pat,
    });
    const key = `alert:credential:${account.id}`;
    const item = (await readInbox()).items.find((i) => i.key === key)!;
    expect(item.to?.kind).toBe("holder");
    expect(assignKeyOf(item, item.to?.kind)).toBeNull();
    const res = await itemRoute.PATCH(req("PATCH", as(w.ada), { key, personId: w.pat.id }, "?scope=all"));
    expect(res.status).toBe(404);
  });
});
