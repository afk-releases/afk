import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { signInOnHub } from "@/lib/hub-sign-in";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, getTodo } from "@/lib/store/bound/products";
import { assignInboxItem } from "@/lib/store/bound/inbox-assignments";
import { grantRole, listGuestLinks, listPendingGuests } from "@/lib/store/bound/roles";
import { createSession } from "@/lib/store/bound/sessions";
import { deleteSetting, setSetting } from "@/lib/store/bound/settings";
import { createTeam, getTeam, removeTeam } from "@/lib/store/bound/teams";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type AskWorking } from "@/lib/domain/todos";
import { PROVIDER_ONLY_KEY } from "@/lib/roles";
import type { Sight } from "@/lib/sight";
import { DELETE as UNSEAT, POST as SEAT } from "./route";
import { PUT as HOLDER } from "../holder/route";
import { PATCH as RECORD } from "../route";
import { POST as RAISE } from "../raises/route";
import { POST as ANSWER } from "../answers/route";
import { PATCH as TODO } from "../../../todos/[id]/route";
import { GET as GUEST_ASK } from "../../../todos/[id]/guest/route";
import { POST as SEND_BACK } from "../../../todos/[id]/send-back/route";
import { POST as GRANT } from "../../../people/grants/route";
import { DELETE as TAKE_BACK } from "../../../people/pending/[id]/route";
import { GET as INBOX } from "../../../inbox/route";
import { forgetReads } from "@/lib/read-memo";

/*
 * Guest's routes (AFK-14304, the Security standard's *Who is let in*,
 * *Routes* and *Card answers*): an Admin of the client names a holder or a
 * team's person before their first sign-in, or links a Guest to a team's
 * person row; a Guest who holds a team has its item's presses and nothing
 * else of its record, one of its people records answers typed in afk, and
 * an Ask's Guest presses Done or Can't do this… and is sent only what they
 * read of it. The gate, which lets a Guest through on their own items
 * alone, is held in route-manifest.test.ts; these hold what each handler
 * does once it has.
 */

/*
 * A team removed between a route's read of it and its write (AFK-14467):
 * `afterRead`, where set, runs once just after the route's first read of a
 * team, by `getTeam` or `teamAt`, as an Admin's Remove landing in that window.
 */
const reads = vi.hoisted(() => ({ afterRead: null as null | (() => Promise<void>) }));
vi.mock("@/lib/store/bound/teams", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/store/bound/teams")>();
  const then = async <T>(read: T): Promise<T> => {
    const after = reads.afterRead;
    reads.afterRead = null;
    if (after) await after();
    return read;
  };
  return { ...real, getTeam: async (id: string) => then(await real.getTeam(id)), teamAt: async (id: string) => then(await real.teamAt(id)) };
});

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };
const WORKING: AskWorking = { wall: "named_person", platform: "Acme's intranet", why: "a named person's form", tried: "no route reaches the form" };
let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
  iss = `https://idp-${Math.random().toString(36).slice(2)}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "ada" }]));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await deleteSetting(PROVIDER_ONLY_KEY);
});

async function board() {
  const n = Math.random().toString(36).slice(2, 8);
  const client = await createClient(`Acme ${n}`);
  const shop = await createProduct(`acme-shop ${n}`, { clientId: client.id });
  const signIn = async (subject: string, name: string) => {
    const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
    return { id: p.id, name: p.name };
  };
  const [ada, sam, jo, maria, lucy] = await Promise.all([signIn("ada", "Ada Okafor"), signIn("sam", "Sam Okafor"), signIn("jo", "Jo Bell"), signIn("maria", "Maria Costa"), signIn("lucy", "Lucy Green")]);
  const atClient = { kind: "client" as const, id: client.id };
  await grantRole({ personId: sam.id, scope: atClient, role: "admin", by: ada });
  await grantRole({ personId: jo.id, scope: atClient, role: "member", by: ada });
  for (const p of [maria, lucy]) await grantRole({ personId: p.id, scope: atClient, role: "guest", by: sam });
  const team = await createTeam({ clientId: client.id, name: "Brand and content", people: [{ name: "Lucy Green", role: "Content lead" }], holderPersonId: null, productIds: [], by: sam });
  const sights: Record<string, Sight> = {
    sam: { all: null, clients: { [client.id]: "admin" }, products: { [shop.id]: "admin" } },
    jo: { all: null, clients: { [client.id]: "member" }, products: { [shop.id]: "member" } },
    guest: { all: null, clients: {}, products: {}, guest: [client.id] },
  };
  return { client, shop, team, ada, sam, jo, maria, lucy, sights };
}

const headers = (sight: Sight, person: string) => ({ [SIGHT_HEADER]: JSON.stringify(sight), [PERSON_HEADER]: `person:${person}` });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const send = (method: string, url: string, as: { sight: Sight; person: string }, body?: unknown) =>
  new Request(`http://afk${url}`, { method, headers: headers(as.sight, as.person), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe("naming a Guest before their first sign-in (AFK-14304)", () => {
  it("lets an Admin name a holder, which takes the team's holder until they sign in, and no Member", async () => {
    const b = await board();
    const url = `/api/teams/${b.team.id}/holder`;
    const pending = { name: "Maria Costa", email: "maria.costa@acme.example" };
    const byJo = await HOLDER(send("PUT", url, { sight: b.sights.jo, person: b.jo.id }, { pending }), ctx(b.team.id));
    expect(byJo.status).toBe(403);
    const bySam = await HOLDER(send("PUT", url, { sight: b.sights.sam, person: b.sam.id }, { pending }), ctx(b.team.id));
    expect(bySam.status).toBe(200);
    const { team } = (await bySam.json()) as { team: { holder: unknown; seats: { name: string; asHolder: boolean }[] } };
    expect(team.holder).toBeNull();
    expect(team.seats).toEqual([expect.objectContaining({ name: "Maria Costa", asHolder: true })]);
    // A bad address is refused before anything is kept.
    const bad = await HOLDER(send("PUT", url, { sight: b.sights.sam, person: b.sam.id }, { pending: { name: "M", email: "maria" } }), ctx(b.team.id));
    expect(bad.status).toBe(400);
    // Naming someone else takes the entry back.
    await HOLDER(send("PUT", url, { sight: b.sights.sam, person: b.sam.id }, { holderId: b.jo.id }), ctx(b.team.id));
    expect((await listPendingGuests()).filter((e) => e.teamId === b.team.id)).toEqual([]);
  });

  it("lets an Admin alone name a Guest as holder, and refuses naming anyone not in afk while Roles from ⟨provider⟩ only is on", async () => {
    const b = await board();
    const url = `/api/teams/${b.team.id}/holder`;
    expect((await HOLDER(send("PUT", url, { sight: b.sights.jo, person: b.jo.id }, { holderId: b.maria.id }), ctx(b.team.id))).status).toBe(400);
    expect((await HOLDER(send("PUT", url, { sight: b.sights.sam, person: b.sam.id }, { holderId: b.maria.id }), ctx(b.team.id))).status).toBe(200);
    expect((await getTeam(b.team.id))?.holder?.id).toBe(b.maria.id);
    // Ada is the chart's Admin, whom Roles from ⟨provider⟩ only leaves one; Sam's grant no longer counts then.
    await setSetting(PROVIDER_ONLY_KEY, "on");
    const asAda = { sight: { all: "admin" as const, clients: {}, products: {} }, person: b.ada.id };
    const locked = await HOLDER(send("PUT", url, asAda, { pending: { name: "Nia", email: "nia@acme.example" } }), ctx(b.team.id));
    expect([locked.status, ((await locked.json()) as { error: string }).error]).toEqual([409, expect.stringMatching(/only from a Provider group/)]);
  });

  it("gives a team's person row a Guest seat, by a Guest at the client or by email, and takes it back", async () => {
    const b = await board();
    const url = `/api/teams/${b.team.id}/guests`;
    const asSam = { sight: b.sights.sam, person: b.sam.id };
    expect((await SEAT(send("POST", url, asSam, { rowName: "Nobody There", personId: b.lucy.id }), ctx(b.team.id))).status).toBe(400);
    expect((await SEAT(send("POST", url, asSam, { rowName: "Lucy Green", personId: b.jo.id }), ctx(b.team.id))).status).toBe(400);
    expect((await SEAT(send("POST", url, asSam, { rowName: "lucy green", personId: b.lucy.id }), ctx(b.team.id))).status).toBe(200);
    expect((await listGuestLinks()).filter((l) => l.teamId === b.team.id)).toEqual([{ teamId: b.team.id, personId: b.lucy.id, rowName: "Lucy Green" }]);
    const named = await SEAT(send("POST", url, asSam, { rowName: "Lucy Green", pending: { name: "Lucy G", email: "lucy@acme.example" } }), ctx(b.team.id));
    const entry = (await listPendingGuests()).find((e) => e.teamId === b.team.id)!;
    expect([named.status, entry.asHolder, entry.rowName]).toEqual([200, false, "Lucy Green"]);
    expect((await UNSEAT(send("DELETE", url, asSam, { personId: b.lucy.id }), ctx(b.team.id))).status).toBe(200);
    expect((await UNSEAT(send("DELETE", url, asSam, { pendingId: entry.id }), ctx(b.team.id))).status).toBe(200);
    expect([(await listGuestLinks()).filter((l) => l.teamId === b.team.id), (await listPendingGuests()).filter((e) => e.teamId === b.team.id)]).toEqual([[], []]);
  });

  it("takes back an entry from People, an Admin of its client's act", async () => {
    const b = await board();
    await HOLDER(send("PUT", `/api/teams/${b.team.id}/holder`, { sight: b.sights.sam, person: b.sam.id }, { pending: { name: "Maria Costa", email: "m@acme.example" } }), ctx(b.team.id));
    const entry = (await listPendingGuests()).find((e) => e.teamId === b.team.id)!;
    expect((await TAKE_BACK(send("DELETE", `/api/people/pending/${entry.id}`, { sight: b.sights.jo, person: b.jo.id }), ctx(entry.id))).status).toBe(403);
    expect((await TAKE_BACK(send("DELETE", `/api/people/pending/${entry.id}`, { sight: b.sights.sam, person: b.sam.id }), ctx(entry.id))).status).toBe(200);
  });

  it("names and seats nobody on a team an Admin removes between the route's read and its write (AFK-14467)", async () => {
    const b = await board();
    const asSam = { sight: b.sights.sam, person: b.sam.id };
    const removedAfterRead = (id: string) => (reads.afterRead = async () => void expect(await removeTeam(id)).toBe(true));
    removedAfterRead(b.team.id);
    expect((await SEAT(send("POST", `/api/teams/${b.team.id}/guests`, asSam, { rowName: "Lucy Green", pending: { name: "Lucy G", email: "lucy@acme.example" } }), ctx(b.team.id))).status).toBe(404);
    const again = await board();
    const asAgain = { sight: again.sights.sam, person: again.sam.id };
    removedAfterRead(again.team.id);
    expect((await SEAT(send("POST", `/api/teams/${again.team.id}/guests`, asAgain, { rowName: "Lucy Green", personId: again.lucy.id }), ctx(again.team.id))).status).toBe(404);
    const held = await board();
    removedAfterRead(held.team.id);
    const put = await HOLDER(send("PUT", `/api/teams/${held.team.id}/holder`, { sight: held.sights.sam, person: held.sam.id }, { pending: { name: "Maria Costa", email: "m@acme.example" } }), ctx(held.team.id));
    expect(put.status).toBe(404);
    const teams = [b.team.id, again.team.id, held.team.id];
    expect([(await listPendingGuests()).filter((e) => teams.includes(e.teamId)), (await listGuestLinks()).filter((l) => teams.includes(l.teamId))]).toEqual([[], []]);
  });

  it("grants Guest at a client alone", async () => {
    const b = await board();
    const asSam = { sight: b.sights.sam, person: b.sam.id };
    const at = (scope: string) => GRANT(send("POST", "/api/people/grants", asSam, { personId: b.jo.id, scope, role: "guest" }));
    expect((await at(`product:${b.shop.id}`)).status).toBe(400);
    expect((await at(`client:${b.client.id}`)).status).toBe(200);
  });
});

describe("what a Guest's press does (AFK-14304)", () => {
  it("gives a Guest holder the item's presses and only the next conversation of the record", async () => {
    const b = await board();
    await HOLDER(send("PUT", `/api/teams/${b.team.id}/holder`, { sight: b.sights.sam, person: b.sam.id }, { holderId: b.maria.id }), ctx(b.team.id));
    const asMaria = { sight: b.sights.guest, person: b.maria.id };
    const url = `/api/teams/${b.team.id}`;
    expect((await RECORD(send("PATCH", url, asMaria, { name: "Renamed" }), ctx(b.team.id))).status).toBe(403);
    const next = await RECORD(send("PATCH", url, asMaria, { nextConversationAt: "2026-12-22T10:00:00.000Z" }), ctx(b.team.id));
    // Its answer carries the date it set, and none of the record.
    expect([next.status, await next.json()]).toEqual([200, { nextConversationAt: "2026-12-22T10:00:00.000Z" }]);
    // Raising is the holder's: a raise with nothing open is refused by the press, past the Guest's check.
    expect((await RAISE(send("POST", `${url}/raises`, asMaria, { requests: [] }), ctx(b.team.id))).status).not.toBe(403);
  });

  it("lets one of a team's people who holds Guest record answers typed in afk, and nothing else", async () => {
    const b = await board();
    const asLucy = { sight: b.sights.guest, person: b.lucy.id };
    const url = `/api/teams/${b.team.id}`;
    expect((await RAISE(send("POST", `${url}/raises`, asLucy, { requests: [] }), ctx(b.team.id))).status).toBe(403);
    expect((await ANSWER(send("POST", `${url}/answers`, asLucy, { how: "meeting" }), ctx(b.team.id))).status).toBe(403);
    // Typed in afk passes the Guest's check; the press then reads the rest of the answer.
    expect((await ANSWER(send("POST", `${url}/answers`, asLucy, { how: "typed" }), ctx(b.team.id))).status).not.toBe(403);
    expect((await RECORD(send("PATCH", url, asLucy, { nextConversationAt: null }), ctx(b.team.id))).status).toBe(403);
  });

  it("lets an Ask's Guest press Done and Can't do this…, refuses the rest, and sends them only what they read of it", async () => {
    const b = await board();
    const work = await createTodo(b.shop.id, "Show VAT on the basket page", BY_HUMAN, "");
    const filer = await createSession("product", b.shop.id, "Ops manager", "ops_manager");
    const ask = async (title: string) =>
      (await fileHold({ productId: b.shop.id, hold: "ask", title, body: "Brand and content take wording changes through their form.", action: null, steps: [{ text: "Submit the form" }], check: null, working: WORKING, filedBy: { creator: "agent", sessionId: filer.id }, forTodos: [work.ref] })).hold;
    const [done, sent] = [await ask("Submit the content request form"), await ask("Submit the refund form")];
    for (const a of [done, sent]) await assignInboxItem(`ask:${a.id}`, { person: b.maria, by: b.sam, at: new Date().toISOString() });
    const asMaria = { sight: b.sights.guest, person: b.maria.id };
    // Her pane's read: the Ask whole, and what it unblocks as plain words.
    const read = (await (await GUEST_ASK(send("GET", `/api/todos/${done.id}/guest`, asMaria), ctx(done.id))).json()) as { todo: Record<string, unknown>; unblocks: unknown[] };
    expect(read.unblocks).toEqual([{ title: "Show VAT on the basket page", product: b.shop.name }]);
    expect([read.todo.title, read.todo.creatorSessionId, read.todo.askWorking, read.todo.owner]).toEqual(["Submit the content request form", null, null, null]);
    for (const body of [{ state: "closed", outcome: "wont_do" }, { title: "Renamed" }, { state: "closed", outcome: "done", iced: true }]) {
      expect([body, (await TODO(send("PATCH", `/api/todos/${done.id}`, asMaria, body), ctx(done.id))).status]).toEqual([body, 403]);
    }
    const closed = await TODO(send("PATCH", `/api/todos/${done.id}`, asMaria, { state: "closed", outcome: "done" }), ctx(done.id));
    const answer = (await closed.json()) as { todo: Record<string, unknown> };
    expect([closed.status, answer.todo.state, answer.todo.creatorSessionId, Object.keys(answer)]).toEqual([200, "closed", null, ["todo"]]);
    // A Guest's answer never makes them its owner.
    expect((await getTodo(done.id))?.owner).toBeNull();
    const back = await SEND_BACK(send("POST", `/api/todos/${sent.id}/send-back`, asMaria, { reason: "The form is gone." }), ctx(sent.id));
    expect([back.status, ((await back.json()) as { todo: Record<string, unknown> }).todo.askWorking]).toEqual([200, null]);
    expect((await getTodo(sent.id))?.owner).toBeNull();
  });
});

describe("an Ask a Guest reads on their Inbox (AFK-14304)", () => {
  it("names nothing of the Do that filed it, nor its todo's row, lean or whole", async () => {
    const b = await board();
    const work = await createTodo(b.shop.id, "Show VAT on the basket page", BY_HUMAN, "");
    const filer = await createSession("todo", work.id, "Do it", "do");
    const { hold } = await fileHold({ productId: b.shop.id, hold: "ask", title: "Submit the brand team's form", body: "Through their form.", action: null, steps: [{ text: "Submit it" }], check: null, working: WORKING, filedBy: { creator: "agent", sessionId: filer.id }, forTodos: [work.ref] });
    await assignInboxItem(`ask:${hold.id}`, { person: b.maria, by: b.sam, at: new Date().toISOString() });
    for (const query of ["?items=lean", ""]) {
      forgetReads();
      const res = await INBOX(new Request(`http://afk/api/inbox${query}`, { headers: headers(b.sights.guest, b.maria.id) }));
      const item = ((await res.json()) as { items: Record<string, unknown>[] }).items.find((i) => i.key === `ask:${hold.id}`)!;
      expect(item).toMatchObject({ ref: hold.ref, title: "Submit the brand team's form", from: { lead: b.shop.name, trail: null }, unblocks: [], behind: 0 });
      expect(item.session).toBeUndefined();
      expect(item.ask === undefined || !("todo" in (item.ask as object))).toBe(true);
      // Neither the work it unblocks nor the session that filed it, anywhere in what she is sent.
      const sent = JSON.stringify(item);
      expect([sent.includes(work.ref), sent.includes(filer.id), sent.includes(work.id)]).toEqual([false, false, false]);
    }
    // Sam, who reads it by his role, has it whole: its From names the Do's todo.
    forgetReads();
    const bySam = await INBOX(new Request("http://afk/api/inbox", { headers: headers(b.sights.sam, b.sam.id) }));
    const his = ((await bySam.json()) as { items: { key: string; from: { lead: string } }[] }).items.find((i) => i.key === `ask:${hold.id}`)!;
    expect(his.from.lead).toBe(work.ref);
  });
});
