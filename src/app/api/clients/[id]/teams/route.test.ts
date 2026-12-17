import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { signInOnHub } from "@/lib/hub-sign-in";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { grantRole } from "@/lib/store/bound/roles";
import { getTeam, teamNotes } from "@/lib/store/bound/teams";
import { createTodo, fileHold, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import type { Sight } from "@/lib/sight";
import type { TeamChoices, TeamPayload, TeamsPayload } from "@/lib/domain/teams";
import { GET, POST } from "./route";
import { GET as CHOICES } from "./choices/route";
import { DELETE, GET as GET_TEAM, PATCH } from "../../../teams/[id]/route";
import { POST as NOTE } from "../../../teams/[id]/notes/route";
import { PUT as HOLDER } from "../../../teams/[id]/holder/route";
import { POST as TIE } from "../../../teams/[id]/products/route";

/*
 * A client's teams' routes (AFK-14294): read by anyone with a role at the
 * client or at any of its products (the gate's `under`, held in
 * route-manifest.test.ts), each product opening only for a reader whose
 * role reaches it; added by a steerer with a holder from those who hold a
 * role under the client; tied to products by an Admin; every write a
 * person's press alone.
 */

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };
let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
  iss = `https://idp-${Math.random().toString(36).slice(2)}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "ada" }]));
});
afterEach(() => vi.unstubAllEnvs());

async function board() {
  const n = Math.random().toString(36).slice(2, 8);
  const client = await createClient(`Acme ${n}`);
  const shop = await createProduct(`acme-shop ${n}`, { clientId: client.id });
  const api = await createProduct(`payments-api ${n}`, { clientId: client.id, managed: false });
  const elsewhere = await createClient(`Globex ${n}`);
  const signIn = async (subject: string, name: string) => {
    const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
    return { id: p.id, name: p.name };
  };
  const [ada, sam, jo, vic, kit] = await Promise.all([
    signIn("ada", "Ada Okafor"),
    signIn("sam", "Sam Okafor"),
    signIn("jo", "Jo Bell"),
    signIn("vic", "Vic Hale"),
    signIn("kit", "Kit Moss"),
  ]);
  await grantRole({ personId: sam.id, scope: { kind: "client", id: client.id }, role: "admin", by: ada });
  await grantRole({ personId: jo.id, scope: { kind: "product", id: shop.id }, role: "member", by: ada });
  await grantRole({ personId: vic.id, scope: { kind: "client", id: client.id }, role: "viewer", by: ada });
  // Kit holds a role at another client alone.
  await grantRole({ personId: kit.id, scope: { kind: "client", id: elsewhere.id }, role: "admin", by: ada });
  // As `sightIn` works them out: a role at the client reaches each of its products too.
  const sights: Record<string, Sight> = {
    sam: { all: null, clients: { [client.id]: "admin" }, products: { [shop.id]: "admin", [api.id]: "admin" } },
    jo: { all: null, clients: {}, products: { [shop.id]: "member" } },
    vic: { all: null, clients: { [client.id]: "viewer" }, products: { [shop.id]: "viewer", [api.id]: "viewer" } },
  };
  return { client, shop, api, ada, sam, jo, vic, kit, sights };
}

const headers = (sight: Sight, person: string) => ({ [SIGHT_HEADER]: JSON.stringify(sight), [PERSON_HEADER]: `person:${person}` });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
/** A request to `url` as `as` asks it: by method, with the reader's sight and person, and a body where there is one. */
const send = (method: string, url: string, as: { sight: Sight; person: string }, body?: unknown) =>
  new Request(`http://afk${url}`, { method, headers: headers(as.sight, as.person), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe("a client's teams' routes (AFK-14294)", () => {
  it("adds a team with its people and a holder from those under the client, the products only from an Admin", async () => {
    const b = await board();
    const url = `/api/clients/${b.client.id}/teams`;
    const added = await POST(
      send("POST", url, { sight: b.sights.sam, person: b.sam.id }, {
        name: "  Payments platform ",
        holderId: b.jo.id,
        people: [{ name: "Dev Patel", role: "Tech lead" }, { name: "", role: "" }, { name: "Hannah Webb", role: "Product owner" }],
        productIds: [b.api.id],
      }),
      ctx(b.client.id),
    );
    expect(added.status).toBe(201);
    const { team } = (await added.json()) as { team: TeamPayload["team"] };
    expect(team).toMatchObject({ name: "Payments platform", holder: { id: b.jo.id, name: "Jo Bell" }, people: [{ name: "Dev Patel", role: "Tech lead" }, { name: "Hannah Webb", role: "Product owner" }] });
    expect(team.products.map((p) => p.id)).toEqual([b.api.id]);

    // A holder with no role under the client is refused, and so is a name taken or none.
    for (const body of [{ name: "Brand", holderId: b.kit.id }, { name: "payments PLATFORM" }, { name: "  " }, { name: "X", people: [{ role: "no name" }] }]) {
      const res = await POST(send("POST", url, { sight: b.sights.sam, person: b.sam.id }, body), ctx(b.client.id));
      expect([body, res.status]).toEqual([body, 400]);
    }
    // Products named by someone who steers but isn't an Admin.
    const member: Sight = { all: null, clients: { [b.client.id]: "member" }, products: {} };
    expect((await POST(send("POST", url, { sight: member, person: b.sam.id }, { name: "Brand", productIds: [b.api.id] }), ctx(b.client.id))).status).toBe(403);
    // Never a session's, a driver's or a machine's press.
    const machine = new Request(`http://afk${url}`, { method: "POST", headers: { [SIGHT_HEADER]: JSON.stringify(b.sights.sam) }, body: JSON.stringify({ name: "Brand" }) });
    expect((await POST(machine, ctx(b.client.id))).status).toBe(403);
  });

  it("sends each reader the products a team runs as links only where their role reaches them, and the choices only to who may use them", async () => {
    const b = await board();
    const team = (await (await POST(send("POST", `/api/clients/${b.client.id}/teams`, { sight: b.sights.sam, person: b.sam.id }, { name: "Payments platform", holderId: b.jo.id, productIds: [b.api.id] }), ctx(b.client.id))).json()) as { team: { id: string } };
    const read = async (who: "sam" | "jo" | "vic", person: string) =>
      (await (await GET(send("GET", `/api/clients/${b.client.id}/teams`, { sight: b.sights[who], person }), ctx(b.client.id))).json()) as TeamsPayload;
    const sam = await read("sam", b.sam.id);
    expect(sam).toMatchObject({ steers: true, admin: true });
    // The list draws no Working agreement, so reads none; the record does.
    expect(sam.teams.find((t) => t.id === team.team.id)!.products).toEqual([{ id: b.api.id, name: b.api.name, slug: b.api.slug, opens: true }]);
    const choices = async (sight: Sight, person: string) =>
      (await (await CHOICES(send("GET", `/api/clients/${b.client.id}/teams/choices`, { sight, person }), ctx(b.client.id))).json()) as TeamChoices;
    const samChoices = await choices(b.sights.sam, b.sam.id);
    expect(samChoices.candidates.map((c) => [c.name, c.role]).sort()).toEqual(
      [
        ["Jo Bell", `Member at ${b.shop.name}`],
        ["Sam Okafor", `Admin at ${b.client.name}`],
        ["Vic Hale", `Viewer at ${b.client.name}`],
        ["Ada Okafor", "Admin at All clients"],
      ].sort(),
    );
    expect(samChoices.unmanaged!.map((p) => p.id)).toEqual([b.api.id]);
    // A Member of the client is offered holders and no products: tying them is an Admin's.
    expect((await choices({ all: null, clients: { [b.client.id]: "member" }, products: {} }, b.sam.id)).unmanaged).toBeUndefined();
    // Jo holds it with a role only at acme-shop: payments-api is plain words to her, and no choices come.
    const jo = await read("jo", b.jo.id);
    expect(jo).toMatchObject({ steers: false, admin: false });
    expect(jo.teams.find((t) => t.id === team.team.id)!.products).toEqual([{ id: null, name: b.api.name, slug: null, opens: false }]);
    // A Viewer at the client reads every product there, and is offered nothing to press.
    expect((await read("vic", b.vic.id)).teams.find((t) => t.id === team.team.id)!.products[0].opens).toBe(true);
    const record = (await (await GET_TEAM(send("GET", `/api/teams/${team.team.id}`, { sight: b.sights.jo, person: b.jo.id }), ctx(team.team.id))).json()) as TeamPayload;
    expect(record).toMatchObject({ edits: true, holds: true, steers: false, admin: false });
    const viewer = (await (await GET_TEAM(send("GET", `/api/teams/${team.team.id}`, { sight: b.sights.vic, person: b.vic.id }), ctx(team.team.id))).json()) as TeamPayload;
    expect(viewer).toMatchObject({ edits: false, holds: false });
  });

  it("counts, and never names, a product a reader can't open where the client keeps its products apart", async () => {
    const b = await board();
    await POST(send("POST", `/api/clients/${b.client.id}/teams`, { sight: b.sights.sam, person: b.sam.id }, { name: "Payments platform", holderId: b.jo.id, productIds: [b.api.id] }), ctx(b.client.id));
    await updateClient(b.client.id, { productsApart: true });
    const jo = (await (await GET(send("GET", `/api/clients/${b.client.id}/teams`, { sight: b.sights.jo, person: b.jo.id }), ctx(b.client.id))).json()) as TeamsPayload;
    const team = jo.teams.find((t) => t.name === "Payments platform")!;
    expect(team).toMatchObject({ products: [], hiddenProducts: 1 });
    expect(JSON.stringify(team)).not.toContain(b.api.name);
    // Whoever opens it still reads it named.
    const sam = (await (await GET(send("GET", `/api/clients/${b.client.id}/teams`, { sight: b.sights.sam, person: b.sam.id }), ctx(b.client.id))).json()) as TeamsPayload;
    const seen = sam.teams.find((t) => t.name === "Payments platform")!;
    expect(seen.products.map((p) => p.id)).toEqual([b.api.id]);
    expect(seen.hiddenProducts).toBeUndefined();
  });

  it("changes a team's name, people, notes and next conversation, names its holder, ties products and removes it", async () => {
    const b = await board();
    const { team } = (await (await POST(send("POST", `/api/clients/${b.client.id}/teams`, { sight: b.sights.sam, person: b.sam.id }, { name: "Payments platform" }), ctx(b.client.id))).json()) as { team: { id: string } };
    const patched = await PATCH(send("PATCH", `/api/teams/${team.id}`, { sight: b.sights.jo, person: b.jo.id }, { name: "Payments", people: [{ name: "Dev Patel", role: "Tech lead" }], nextConversationAt: "2026-12-18T10:00:00Z" }), ctx(team.id));
    expect(patched.status).toBe(200);
    expect(await getTeam(team.id)).toMatchObject({ name: "Payments", people: [{ name: "Dev Patel", role: "Tech lead" }], nextConversationAt: "2026-12-18T10:00:00.000Z" });
    expect((await PATCH(send("PATCH", `/api/teams/${team.id}`, { sight: b.sights.jo, person: b.jo.id }, { nextConversationAt: "soon" }), ctx(team.id))).status).toBe(400);
    expect((await PATCH(send("PATCH", `/api/teams/${team.id}`, { sight: b.sights.jo, person: b.jo.id }, { nextConversationAt: null }), ctx(team.id))).status).toBe(200);
    expect((await getTeam(team.id))!.nextConversationAt).toBeNull();

    const noted = await NOTE(send("POST", `/api/teams/${team.id}/notes`, { sight: b.sights.jo, person: b.jo.id }, { text: "Prefers requests batched." }), ctx(team.id));
    expect(noted.status).toBe(201);
    expect((await teamNotes(team.id, 20)).notes).toEqual([expect.objectContaining({ text: "Prefers requests batched.", by: { id: b.jo.id, name: "Jo Bell" } })]);
    expect((await NOTE(send("POST", `/api/teams/${team.id}/notes`, { sight: b.sights.jo, person: b.jo.id }, { text: " " }), ctx(team.id))).status).toBe(400);
    // The record reads the newest notes a page at a time, and the page before a note it names; the list reads none.
    await NOTE(send("POST", `/api/teams/${team.id}/notes`, { sight: b.sights.jo, person: b.jo.id }, { text: "Dev answers the API." }), ctx(team.id));
    const read = async (q: string) => ((await (await GET_TEAM(send("GET", `/api/teams/${team.id}${q}`, { sight: b.sights.jo, person: b.jo.id }), ctx(team.id))).json()) as TeamPayload).team;
    const newest = await read("");
    expect([newest.notesOlder, newest.notes.map((n) => n.text)]).toEqual([0, ["Prefers requests batched.", "Dev answers the API."]]);
    const before = await read(`?before=${newest.notes[1].id}`);
    expect([before.notesOlder, before.notes.map((n) => n.text)]).toEqual([0, ["Prefers requests batched."]]);
    const listed = (await (await GET(send("GET", `/api/clients/${b.client.id}/teams`, { sight: b.sights.jo, person: b.jo.id }), ctx(b.client.id))).json()) as TeamsPayload;
    expect(listed.teams.map((t) => Object.keys(t).filter((k) => k.startsWith("notes")))).toEqual(listed.teams.map(() => []));

    expect((await HOLDER(send("PUT", `/api/teams/${team.id}/holder`, { sight: b.sights.sam, person: b.sam.id }, { holderId: b.kit.id }), ctx(team.id))).status).toBe(400);
    expect((await HOLDER(send("PUT", `/api/teams/${team.id}/holder`, { sight: b.sights.sam, person: b.sam.id }, { holderId: b.vic.id }), ctx(team.id))).status).toBe(200);
    expect((await getTeam(team.id))!.holder).toEqual({ id: b.vic.id, name: "Vic Hale" });

    expect((await TIE(send("POST", `/api/teams/${team.id}/products`, { sight: b.sights.sam, person: b.sam.id }, { productIds: [b.shop.id] }), ctx(team.id))).status).toBe(400);
    expect((await TIE(send("POST", `/api/teams/${team.id}/products`, { sight: b.sights.sam, person: b.sam.id }, { productIds: [b.api.id] }), ctx(team.id))).status).toBe(200);
    const removing = await DELETE(send("DELETE", `/api/teams/${team.id}`, { sight: b.sights.sam, person: b.sam.id }), ctx(team.id));
    expect([removing.status, ((await removing.json()) as { error: string }).error]).toEqual([400, expect.stringContaining(b.api.name)]);

    const { team: spare } = (await (await POST(send("POST", `/api/clients/${b.client.id}/teams`, { sight: b.sights.sam, person: b.sam.id }, { name: "Spare" }), ctx(b.client.id))).json()) as { team: { id: string } };
    expect((await DELETE(send("DELETE", `/api/teams/${spare.id}`, { sight: b.sights.sam, person: b.sam.id }), ctx(spare.id))).status).toBe(200);
    expect(await getTeam(spare.id)).toBeNull();
    expect((await PATCH(send("PATCH", `/api/teams/${spare.id}`, { sight: b.sights.sam, person: b.sam.id }, { name: "Back" }), ctx(spare.id))).status).toBe(404);
  });

  it("refuses removing a team while it has an open request, naming it, and removes it once the request closes (AFK-14412)", async () => {
    const b = await board();
    const sam = { sight: b.sights.sam, person: b.sam.id };
    const { team } = (await (await POST(send("POST", `/api/clients/${b.client.id}/teams`, sam, { name: "Payments platform" }), ctx(b.client.id))).json()) as { team: { id: string } };
    const work = await createTodo(b.shop.id, "Take refunds as store credit", BY_HUMAN, "");
    const { hold } = await fileHold({
      productId: b.shop.id,
      hold: "request",
      title: "Say whether refunds past 30 days may be store credit",
      body: "",
      action: null,
      check: null,
      request: { teamId: team.id, kind: "know", need: "Whether refunds past 30 days may be store credit", why: "The refund flow waits on it", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null },
      filedBy: BY_HUMAN,
      forTodos: [work.id],
    });

    const refused = await DELETE(send("DELETE", `/api/teams/${team.id}`, sam), ctx(team.id));
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([
      400,
      `This team has open requests: ${hold.ref} Say whether refunds past 30 days may be store credit. Close each, or move the work waiting on it to another team's request, first.`,
    ]);
    expect(await getTeam(team.id)).not.toBeNull();
    // Where it runs a product too, the refusal names both.
    await TIE(send("POST", `/api/teams/${team.id}/products`, sam, { productIds: [b.api.id] }), ctx(team.id));
    const both = await DELETE(send("DELETE", `/api/teams/${team.id}`, sam), ctx(team.id));
    expect(((await both.json()) as { error: string }).error).toBe(
      `This team runs ${b.api.name}. Give each another team first. It has open requests: ${hold.ref} Say whether refunds past 30 days may be store credit. Close each, or move the work waiting on it to another team's request, first.`,
    );
    const { team: other } = (await (await POST(send("POST", `/api/clients/${b.client.id}/teams`, sam, { name: "Card platform" }), ctx(b.client.id))).json()) as { team: { id: string } };
    await TIE(send("POST", `/api/teams/${other.id}/products`, sam, { productIds: [b.api.id] }), ctx(other.id));

    await setTodoState(BY_PLATFORM, hold.id, "closed", "done");
    expect((await DELETE(send("DELETE", `/api/teams/${team.id}`, sam), ctx(team.id))).status).toBe(200);
    expect(await getTeam(team.id)).toBeNull();
  });
});
