import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import type { ExplorationsPayload } from "@/lib/domain/activity";
import type { UserInput } from "@/lib/live-session-face";
import { sessionStarts } from "@/lib/session-starts";
import { GET, POST } from "./route";

const tag = () => Math.random().toString(36).slice(2);

/** Two clients, each with a product and an exploration on it; Tom is a Viewer on the first product alone. */
async function board() {
  const globex = await createClient(`Globex ${tag()}`);
  const acme = await createClient(`Acme ${tag()}`);
  const mine = await createProduct(`Website ${tag()}`, { clientId: globex.id });
  const theirs = await createProduct(`Till ${tag()}`, { clientId: acme.id });
  const here = await createSession("product", mine.id, "Mine");
  const there = await createSession("product", theirs.id, "Theirs");
  const tom = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [mine.id]: "viewer" } }), [PERSON_HEADER]: "person:tom" };
  return { globex, acme, mine, theirs, here, there, tom };
}

async function read(query: string, headers: Record<string, string> = {}) {
  const res = await GET(new Request(`http://x/api/explorations?${query}`, { headers }));
  return { status: res.status, body: (await res.json()) as ExplorationsPayload };
}

/** What a one-product Viewer on a hub is sent (AFK-1156): only what is at the places they read. */
describe("GET /api/explorations as a one-product Viewer", () => {
  it("cuts the counts and the places to the product they read", async () => {
    const b = await board();
    const { status, body } = await read(`product=${b.mine.id}`, b.tom);
    expect(status).toBe(200);
    expect(body.sessions.map((s) => s.id)).toEqual([b.here.id]);
    expect(Object.keys(body.counts)).toEqual([`product:${b.mine.id}`]);
    expect(body.places.map((c) => [c.id, c.products.map((p) => p.id)])).toEqual([[b.globex.id, [b.mine.id]]]);
  });

  it("refuses another client's exploration named by ?session=", async () => {
    const b = await board();
    expect((await read(`product=${b.mine.id}&session=${b.there.id}`, b.tom)).status).toBe(403);
    expect((await read(`product=${b.mine.id}&session=nothing`, b.tom)).status).toBe(403);
    const own = await read(`product=${b.mine.id}&session=${b.here.id}`, b.tom);
    expect(own.body.sessions.map((s) => s.id)).toEqual([b.here.id]);
  });

  it("sends a Mac's person every place, as before", async () => {
    const b = await board();
    const { body } = await read(`session=${b.there.id}`);
    expect(body.sessions.map((s) => s.id)).toEqual(expect.arrayContaining([b.there.id]));
    expect(body.counts[`product:${b.theirs.id}`]).toEqual({ open: 0, delivering: 0, done: 1 });
    expect(body.places.map((c) => c.id)).toEqual(expect.arrayContaining([b.globex.id, b.acme.id]));
  });
});

/** A start a `driver:` machine makes is placed as a person's (AFK-7909), from the proxy's header alone. */
describe("POST /api/explorations by a driver", () => {
  afterEach(() => vi.restoreAllMocks());

  async function firstPromptOf(person: string | null, body: Record<string, unknown> = {}): Promise<UserInput> {
    const product = await createProduct(`Journeys ${tag()}`, { clientId: (await createClient(`Fixtures ${tag()}`)).id });
    let given: UserInput | null = null;
    vi.spyOn(sessionStarts, "startProductSession").mockImplementation(async (_id, first) => {
      given = first;
      return { id: "s-1" } as Awaited<ReturnType<typeof sessionStarts.startProductSession>>;
    });
    const headers: Record<string, string> = { "content-type": "application/json", [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: {}, products: {} }) };
    if (person) headers[PERSON_HEADER] = person;
    const res = await POST(new Request("http://x/api/explorations", { method: "POST", headers, body: JSON.stringify({ altitude: "product", attachId: product.id, prompt: "A guest wants to split the bill.", ...body }) }));
    expect(res.status).toBe(201);
    return given!;
  }

  it("marks a replay's, a proof's steps' and a copy's driver's start as driven, and nobody's speaker", async () => {
    for (const driver of ["driver:stg.example.com", "driver:steps:stg.example.com"]) {
      const first = await firstPromptOf(driver);
      expect(first.driven).toBe(true);
      expect(first.speaker ?? null).toBeNull();
    }
  });

  it("marks no other start driven, whatever its body says", async () => {
    expect((await firstPromptOf("person:nobody-known")).driven).toBeUndefined();
    expect((await firstPromptOf("runner:s-9", { driven: true })).driven).toBeUndefined();
    expect((await firstPromptOf(null, { driven: true })).driven).toBeUndefined();
  });
});
