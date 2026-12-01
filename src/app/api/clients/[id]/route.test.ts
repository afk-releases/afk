import { describe, expect, it } from "vitest";
import { createAccount } from "@/lib/store/bound/accounts";
import { addCell } from "@/lib/store/bound/cells";
import { createClient, getClient, updateClient } from "@/lib/store/bound/clients";
import { SIGHT_HEADER } from "@/lib/access";
import type { Sight } from "@/lib/sight";
import type { ClientDetail } from "@/lib/domain/route-contracts";

const { GET, PATCH } = await import("./route");

/* AFK-2757: the client's account patch is retired with `clients.account_id`'s
   last write. A client's accounts are its pool, written through /api/pools. */
describe("PATCH /api/clients/[id] accountId", () => {
  it("is refused, naming the pool API, and changes nothing", async () => {
    const n = Math.random();
    const client = await createClient(`Patch ${n}`);
    const a = await createAccount(`Patch ${n}`, `/tokens/p-${n}.json`, { provider: "scripted" });
    const req = new Request(`http://x/api/clients/${client.id}`, { method: "PATCH", body: JSON.stringify({ accountId: a.id }) });
    const res = await PATCH(req, { params: Promise.resolve({ id: client.id }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/\/api\/pools\?scope=client:/);
    expect((await getClient(client.id))!.accountId).toBeNull();
  });
});

/* AFK-8378: only an Admin at All clients chooses a client's cell, so only
   they are sent every cell; the client's own Admin reads the one serving it. */
describe("a client's cell", () => {
  const atAll: Sight = { all: "admin", clients: {}, products: {} };
  const ofClient = (id: string): Sight => ({ all: null, clients: { [id]: "admin" }, products: {} });
  const as = (sight: Sight) => ({ [SIGHT_HEADER]: JSON.stringify(sight) });

  async function world() {
    const n = Math.random().toString(36).slice(2, 8);
    const ours = await addCell(`cell-ours-${n}`, `Our cell ${n}`);
    const theirs = await addCell(`cell-theirs-${n}`, `Another client's cell ${n}`);
    const client = await createClient(`Cell client ${n}`);
    await updateClient(client.id, { cellId: ours.id });
    return { client, ours, theirs };
  }

  function patch(id: string, body: unknown, sight: Sight) {
    const req = new Request(`http://x/api/clients/${id}`, { method: "PATCH", headers: as(sight), body: JSON.stringify(body) });
    return PATCH(req, { params: Promise.resolve({ id }) });
  }

  async function cellsRead(id: string, sight: Sight): Promise<string[]> {
    const res = await GET(new Request(`http://x/api/clients/${id}`, { headers: as(sight) }), { params: Promise.resolve({ id }) });
    expect(res.status).toBe(200);
    return ((await res.json()) as ClientDetail).cells.map((c) => c.id);
  }

  async function joinedRead(id: string, sight: Sight): Promise<boolean> {
    const res = await GET(new Request(`http://x/api/clients/${id}`, { headers: as(sight) }), { params: Promise.resolve({ id }) });
    return ((await res.json()) as ClientDetail).cellsJoined;
  }

  it("refuses the client's Admin a move, in words, and leaves the cell", async () => {
    const { client, ours, theirs } = await world();
    const res = await patch(client.id, { cellId: theirs.id }, ofClient(client.id));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Only an Admin at All clients can move a client to another cell.");
    expect((await getClient(client.id))!.cellId).toBe(ours.id);
    expect((await patch(client.id, { cellId: null }, ofClient(client.id))).status).toBe(403);
  });

  it("lets the client's Admin change the rest, sending the cell it is in", async () => {
    const { client, ours } = await world();
    const res = await patch(client.id, { name: `${client.name} renamed`, cellId: ours.id }, ofClient(client.id));
    expect(res.status).toBe(200);
    expect((await getClient(client.id))!.name).toBe(`${client.name} renamed`);
  });

  it("lets an Admin at All clients move it", async () => {
    const { client, theirs } = await world();
    expect((await patch(client.id, { cellId: theirs.id }, atAll)).status).toBe(200);
    expect((await getClient(client.id))!.cellId).toBe(theirs.id);
  });

  it("sends every cell to an Admin at All clients, and only the client's own to its Admin", async () => {
    const { client, ours, theirs } = await world();
    expect(await cellsRead(client.id, atAll)).toEqual(expect.arrayContaining([ours.id, theirs.id]));
    expect(await cellsRead(client.id, ofClient(client.id))).toEqual([ours.id]);
    await updateClient(client.id, { cellId: null });
    expect(await cellsRead(client.id, ofClient(client.id))).toEqual([]);
    // AFK-9316: it still says a cell has joined, so the Cell card reads No cell.
    expect(await joinedRead(client.id, ofClient(client.id))).toBe(true);
  });
});
