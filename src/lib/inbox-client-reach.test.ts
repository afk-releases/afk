// AFK-2031: a client-level session's stuck and holding rows are its client's,
// and one rule (`itemReaches`) decides who sees and is pushed each Inbox item:
// the list, the badge, Overview's Needs you, the pushes and History.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "./store/bound/clients";
import { createProduct } from "./store/bound/products";
import { grantRole, listRoleGrants, removeRoleGrant } from "./store/bound/roles";
import { appendSessionEvent, createSession, setSessionOwner } from "./store/bound/sessions";
import { INBOX_STUCK_COOL_MS, type InboxItem, type InboxPayload, type LeanInboxPayload } from "./domain/activity";
import type { AppStatus } from "./domain/chrome-status";
import type { Actor } from "./domain/jobs";
import { SIGHT_HEADER } from "./access";
import { PERSON_HEADER } from "./sign-in";
import { signInOnHub } from "./hub-sign-in";
import { liveSessions } from "./live-sessions";
import { loadRoleWorld, sightIn } from "./roles";
import type { Sight } from "./sight";

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };

// The routes read the Inbox afresh here, as the push clock's read would find it.
vi.mock("./inbox", async (actual) => {
  const real = await actual<typeof import("./inbox")>();
  return { ...real, sharedInbox: async () => await real.readInbox(), chromeInbox: async () => real.summaryOf(await real.readInbox()) };
});

const { readInbox, summaryOf } = await import("./inbox");
const { GET: inboxGET } = await import("@/app/api/inbox/route");
const { GET: statusGET } = await import("@/app/api/status/route");
const { needsYouItems } = await import("./overview-read");
const { inboxPushTick } = await import("./inbox-push");
const { readHistory } = await import("./inbox-history");

let iss = "";
beforeEach(() => {
  g.__afkSignIns?.clear();
  iss = `https://idp-${Math.random().toString(36).slice(2)}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "ada" }]));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const tag = () => Math.random().toString(36).slice(2);
const person = async (subject: string, name: string): Promise<Actor> => {
  const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
  return { id: p.id, name: p.name };
};

/**
 * A client with a product, another client, and a client exploration Olu owns:
 * Olu a Member of the client, Cara its Admin, Vic its Viewer, Pia a Member of
 * the product alone, Bo the other client's Admin, and Ada Admin at All clients.
 */
async function board() {
  const client = await createClient(`Acme ${tag()}`);
  const other = await createClient(`Globex ${tag()}`);
  const product = await createProduct(`Till ${tag()}`, { clientId: client.id });
  const [ada, olu, cara, vic, pia, bo] = await Promise.all([
    person("ada", "Ada Okafor"),
    person("olu", "Olu Ade"),
    person("cara", "Cara Diaz"),
    person("vic", "Vic Moss"),
    person("pia", "Pia Lund"),
    person("bo", "Bo Kerr"),
  ]);
  const atClient = { kind: "client" as const, id: client.id };
  await grantRole({ personId: olu.id, scope: atClient, role: "member", by: ada });
  await grantRole({ personId: cara.id, scope: atClient, role: "admin", by: ada });
  await grantRole({ personId: vic.id, scope: atClient, role: "viewer", by: ada });
  await grantRole({ personId: pia.id, scope: { kind: "product", id: product.id }, role: "member", by: ada });
  await grantRole({ personId: bo.id, scope: { kind: "client", id: other.id }, role: "admin", by: ada });
  const session = await createSession("client", client.id, "What should Acme build next?");
  await setSessionOwner(session.id, olu);
  return { client, other, product, session, people: { ada, olu, cara, vic, pia, bo } };
}

const hourAgo = () => new Date(Date.now() - 60 * 60_000).toISOString();

/** The session live and waiting on a permission, which lists it as stuck. */
function liveAsking(sessionId: string) {
  vi.spyOn(liveSessions, "listLive").mockReturnValue([
    { id: sessionId, status: "awaiting_permission", statusSince: hourAgo(), rest: null, wokenByRoute: false, userTurn: false, asksFirst: false, known: null },
  ]);
}

const sightOf = async (p: Actor): Promise<Sight> => sightIn(await loadRoleWorld(true), p.id);
const headers = async (p: Actor) => ({ [SIGHT_HEADER]: JSON.stringify(await sightOf(p)), [PERSON_HEADER]: `person:${p.id}` });

async function listed(p: Actor): Promise<string[]> {
  const res = await inboxGET(new Request(`http://x/api/inbox?items=lean&t=${tag()}`, { headers: await headers(p) }));
  return ((await res.json()) as LeanInboxPayload).items.map((i) => i.key);
}

/** Which tab one reader's Inbox puts an item in, and whether they only read it (AFK-13843). */
async function placed(p: Actor, key: string): Promise<{ place?: string; onlyReads?: true } | null> {
  const res = await inboxGET(new Request(`http://x/api/inbox?items=lean&t=${tag()}`, { headers: await headers(p) }));
  const item = ((await res.json()) as LeanInboxPayload).items.find((i) => i.key === key);
  return item ? { place: item.place, ...(item.onlyReads ? { onlyReads: item.onlyReads } : {}) } : null;
}

async function badge(p: Actor): Promise<AppStatus["inbox"]> {
  const res = await statusGET(new Request(`http://x/api/status?t=${tag()}`, { headers: await headers(p) }));
  return ((await res.json()) as AppStatus).inbox;
}

describe("a client-level session's stuck row (AFK-2031, defect 1)", () => {
  it("names its client, and reaches its owner at that client in the list, the badge and Needs you, and nobody it isn't addressed to", async () => {
    const { client, session, people } = await board();
    liveAsking(session.id);
    const key = `stuck:${session.id}`;
    const item = (await readInbox()).items.find((i) => i.key === key)!;
    expect(item).toMatchObject({ product: null, client: { id: client.id, name: client.name }, to: { kind: "owner", scope: client.name, people: [people.olu.id] } });

    expect(await listed(people.olu)).toContain(key);
    // Whoever else reads the client finds it in Others', read-only (AFK-13843); nobody else lists it.
    for (const other of [people.cara, people.vic, people.ada]) expect(await placed(other, key), other.name).toEqual({ place: "others", onlyReads: true });
    for (const other of [people.pia, people.bo]) expect(await listed(other), other.name).not.toContain(key);

    const olu = await badge(people.olu);
    expect(olu.keys).toContain(key);
    expect(olu.clients?.[olu.keys.indexOf(key)]).toBe(client.id);
    for (const other of [people.cara, people.vic, people.pia, people.bo, people.ada]) expect((await badge(other)).keys, other.name).not.toContain(key);

    const summary = summaryOf(await readInbox());
    expect(needsYouItems(summary, people.olu.id, await sightOf(people.olu))).toContainEqual(expect.objectContaining({ kind: "stuck", productId: null, clientId: client.id }));
    expect(needsYouItems(summary, people.pia.id, await sightOf(people.pia)).some((i) => i.clientId === client.id)).toBe(false);
  });

  it("waits on everyone who steers at its client while nobody owns it, never on All clients alone", async () => {
    const { client, session, people } = await board();
    await setSessionOwner(session.id, null);
    liveAsking(session.id);
    const key = `stuck:${session.id}`;
    const item = (await readInbox()).items.find((i) => i.key === key)!;
    expect(item.to).toMatchObject({ kind: "steer", scope: client.name });
    expect(item.to!.people).toEqual(expect.arrayContaining([people.olu.id, people.cara.id]));
    expect(item.to!.people).not.toContain(people.vic.id);
    expect(item.to!.people).not.toContain(people.pia.id);
    expect(item.to!.people).not.toContain(people.bo.id);
    expect(await listed(people.cara)).toContain(key);
    expect(await listed(people.bo)).not.toContain(key);
  });

  it("goes to the client's Admins once its owner holds no role there, rather than to nobody", async () => {
    const { client, session, people } = await board();
    const grant = (await listRoleGrants()).find((r) => r.personId === people.olu.id && r.scope.kind === "client" && r.scope.id === client.id)!;
    await removeRoleGrant(grant.id, people.ada);
    liveAsking(session.id);
    const key = `stuck:${session.id}`;
    const item = (await readInbox()).items.find((i) => i.key === key)!;
    expect(item.to).toMatchObject({ kind: "owner", owner: { id: people.olu.id }, ownerAway: true });
    expect(item.to!.people).toContain(people.cara.id);
    expect(item.to!.people).not.toContain(people.olu.id);
    expect(await listed(people.cara)).toContain(key);
    expect(await listed(people.olu)).not.toContain(key);
  });

  it("pushes its owner, and keeps a History row its client reads once it has cleared", async () => {
    const { client, session, people } = await board();
    const notify = vi.fn(async (_push: { keys: string[] }, _people?: readonly string[] | null) => 1);
    let items: InboxItem[] = [];
    const world = {
      read: async (): Promise<InboxPayload> => ({ items }),
      watched: () => false,
      notify,
      close: async () => {},
      sightOf: async (id: string) => sightIn(await loadRoleWorld(true), id),
      settle: async (gone: { key: string }[]) => (await import("./inbox")).settledRows(gone as never),
    };
    const t = Date.now();
    // The board's first tick takes what stands as seen: nothing yet.
    await inboxPushTick(world, new Date(t));
    liveAsking(session.id);
    const key = `stuck:${session.id}`;
    items = (await readInbox()).items.filter((i) => i.key === key);
    await inboxPushTick(world, new Date(t + 1_000));
    await inboxPushTick(world, new Date(t + INBOX_STUCK_COOL_MS + 5 * 60_000));
    const pushed = notify.mock.calls.filter(([push]) => push.keys.includes(key));
    expect(pushed.map(([, to]) => to)).toEqual([[people.olu.id]]);

    vi.spyOn(liveSessions, "listLive").mockReturnValue([]);
    await appendSessionEvent(session.id, "session_ended", { by: "user" });
    items = [];
    await inboxPushTick(world, new Date(t + INBOX_STUCK_COOL_MS + 6 * 60_000));
    const row = async (p: Actor) => (await readHistory(null, 50, null, { sight: await sightOf(p), personId: p.id })).items.find((i) => i.stuck?.sessionId === session.id || i.title === session.title);
    expect((await row(people.vic))?.client).toEqual({ id: client.id, name: client.name });
    expect(await row(people.olu)).toBeDefined();
    expect(await row(people.pia)).toBeUndefined();
    expect(await row(people.bo)).toBeUndefined();
  });
});

describe("a client session's stored question on the badge (AFK-2031, since AFK-8606)", () => {
  it("counts at its client for the person it is addressed to, as the list shows it", async () => {
    const { deferQuestion } = await import("./store/bound/deferred-questions");
    const { client, session, people } = await board();
    await deferQuestion({ productId: null, clientId: client.id, todoId: null, sessionId: session.id, question: "Which market first?", options: [{ label: "UK" }, { label: "EU" }] });
    const key = `questions:${session.id}`;
    expect(await listed(people.olu)).toContain(key);
    expect((await badge(people.olu)).keys).toContain(key);
  });
});
