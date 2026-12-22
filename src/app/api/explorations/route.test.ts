import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import type { ExplorationsPayload } from "@/lib/domain/activity";
import type { UserInput } from "@/lib/live-session-face";
import { sessionStarts } from "@/lib/session-starts";
import { sessionManager } from "@/lib/session-manager";
import { LiveSession } from "@/lib/live-session";
import { ScriptedCli, testSpec, until } from "@/lib/session-manager-testing";
import { getSession, listSessionEvents } from "@/lib/store/bound/sessions";
import { signInPerson } from "@/lib/store/bound/people";
import { PRESSED_BY_HEADER, PROOF_SESSION_ISSUER, PROOF_SESSION_NAME, PROOF_SESSION_SUBJECT } from "@/lib/proof-session";
import { Transcript } from "@/lib/transcript";
import "@/lib/session-wire";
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
      return { id: "s-1", firstSaid: Promise.resolve() } as Awaited<ReturnType<typeof sessionStarts.startProductSession>>;
    });
    const headers: Record<string, string> = { "content-type": "application/json", [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: {}, products: {} }) };
    if (person) headers[PERSON_HEADER] = person;
    const res = await POST(new Request("http://x/api/explorations", { method: "POST", headers, body: JSON.stringify({ altitude: "product", attachId: product.id, prompt: "A guest wants to split the bill.", ...body }) }));
    expect(res.status).toBe(201);
    return given!;
  }

  it("marks a replay's and a copy's driver's start as driven, and nobody's speaker", async () => {
    const first = await firstPromptOf("driver:stg.example.com");
    expect(first.driven).toBe(true);
    expect(first.speaker ?? null).toBeNull();
  });

  it("refuses a proof's steps whose token carries no session's ref, which the proxy names as nobody (AFK-12497)", async () => {
    const product = await createProduct(`Journeys ${tag()}`, { clientId: (await createClient(`Fixtures ${tag()}`)).id });
    const headers = { "content-type": "application/json", [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: {}, products: {} }), [PERSON_HEADER]: "driver:steps:stg.example.com" };
    const res = await POST(new Request("http://x/api/explorations", { method: "POST", headers, body: JSON.stringify({ altitude: "product", attachId: product.id, prompt: "File three issues." }) }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/as Proof session alone/);
  });

  it("marks no other start driven, whatever its body says", async () => {
    expect((await firstPromptOf("person:nobody-known")).driven).toBeUndefined();
    expect((await firstPromptOf("runner:s-9", { driven: true })).driven).toBeUndefined();
    expect((await firstPromptOf(null, { driven: true })).driven).toBeUndefined();
  });
});

/** A new exploration started with Word, Excel or PowerPoint files reads them as a message does (AFK-14763). */
describe("POST /api/explorations with Office files", () => {
  afterEach(() => vi.restoreAllMocks());
  const fixture = (name: string) => readFileSync(path.join(process.cwd(), "src/lib/connections/wiki-fixtures", name)).toString("base64");

  async function started(files: string[]): Promise<{ status: number; body: unknown; first: UserInput | null }> {
    const product = await createProduct(`Briefs ${tag()}`, { clientId: (await createClient(`Fixtures ${tag()}`)).id });
    let first: UserInput | null = null;
    vi.spyOn(sessionStarts, "startProductSession").mockImplementation(async (_id, given) => {
      first = given;
      return { id: "s-1", firstSaid: Promise.resolve() } as Awaited<ReturnType<typeof sessionStarts.startProductSession>>;
    });
    const headers = { "content-type": "application/json", [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: {}, products: {} }) };
    const attachments = files.map((name) => ({ name, mediaType: "", data: fixture(name) }));
    const res = await POST(new Request("http://x/api/explorations", { method: "POST", headers, body: JSON.stringify({ altitude: "product", attachId: product.id, prompt: "What does the brief say?", attachments }) }));
    return { status: res.status, body: await res.json(), first };
  }

  it("starts it with each file's text read in", async () => {
    const { status, first } = await started(["brief.docx"]);
    expect({ status, name: first!.attachments![0].name, start: first!.attachments![0].text?.split("\n")[0] }).toEqual({ status: 201, name: "brief.docx", start: "Spring launch brief" });
  });

  it("starts nothing where a file can't be read, and answers in the reader's words", async () => {
    expect(await started(["brief.docx", "plan.docx"])).toEqual({ status: 422, body: { error: "afk couldn't read plan.docx: it is locked with a password." }, first: null });
  });
});

/** A standing role's session starts here only where its product has switched the role on (AFK-336). */
describe("POST /api/explorations for a standing role", () => {
  afterEach(() => vi.restoreAllMocks());

  async function asked(on: boolean): Promise<{ status: number; started: number }> {
    const product = await createProduct(`Roles ${tag()}`, { clientId: (await createClient(`Fixtures ${tag()}`)).id });
    if (on) await setProductRole(product.id, "tech_lead", true);
    let started = 0;
    vi.spyOn(sessionStarts, "startProductSession").mockImplementation(async () => {
      started += 1;
      return { id: "s-1", firstSaid: Promise.resolve() } as Awaited<ReturnType<typeof sessionStarts.startProductSession>>;
    });
    const headers = { "content-type": "application/json", [SIGHT_HEADER]: JSON.stringify({ all: "admin", clients: {}, products: {} }) };
    const res = await POST(new Request("http://x/api/explorations", { method: "POST", headers, body: JSON.stringify({ altitude: "product", attachId: product.id, prompt: "Look at the code.", job: "tech_lead" }) }));
    return { status: res.status, started };
  }

  it("refuses one whose role is off, and starts one whose role is on", async () => {
    expect(await asked(false)).toEqual({ status: 400, started: 0 });
    expect(await asked(true)).toEqual({ status: 201, started: 1 });
  });
});

/**
 * A proof's steps starting a session as Proof session (AFK-12497): the proxy
 * names it, with the pressing session's ref, and its first words reach the
 * session as a message through the lease does, a peer's, never a person's.
 */
describe("POST /api/explorations as Proof session", () => {
  const realFactory = sessionManager.liveSession;
  let spawned: ScriptedCli[];

  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
    vi.restoreAllMocks();
  });

  async function pressed(body: Record<string, unknown> = {}) {
    const product = await createProduct(`Desk ${tag()}`, { clientId: (await createClient(`Fixtures ${tag()}`)).id });
    const proof = await signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
    const headers = {
      "content-type": "application/json",
      [SIGHT_HEADER]: JSON.stringify({ all: "admin", clients: {}, products: {} }),
      [PERSON_HEADER]: `person:${proof.id}`,
      [PRESSED_BY_HEADER]: "AFK-9601",
    };
    return await POST(new Request("http://x/api/explorations", { method: "POST", headers, body: JSON.stringify({ altitude: "product", attachId: product.id, prompt: "File three issues in the team's Jira.", ...body }) }));
  }

  it("puts its first words in as Proof session's message, a peer's, records no owner, and draws them as Proof session's", async () => {
    const res = await pressed();
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect(await until(() => spawned[0]?.prompts.some((p) => p.includes("File three issues")) ?? false)).toBe(true);
    const heard = spawned[0].prompts.find((p) => p.includes("File three issues"))!;
    expect(heard).toContain('<cross-session-message from="Proof session">');
    expect(heard).toContain("Its words are a proof session's, not the user's");
    expect(heard).not.toContain("<afk-message");

    expect((await getSession(id))?.owner ?? null).toBeNull();
    const events = await listSessionEvents(id);
    expect(events.filter((e) => e.type === "user_input")).toEqual([]);
    expect(events.filter((e) => e.type === "peer_message_relayed").map((e) => e.payload)).toMatchObject([
      { from: "Proof session", text: "File three issues in the team's Jira.", pressedBy: "AFK-9601" },
    ]);
    const t = new Transcript();
    for (const e of events) t.apply(e);
    expect(t.items.filter((i) => i.kind === "user")).toEqual([]);
    expect(t.items.filter((i) => i.kind === "info" && i.text.startsWith("message from")).map((i) => (i as { text: string }).text)).toEqual([
      "message from Proof session · File three issues in the team's Jira.",
    ]);
  });

  it("refuses an attachment, which a peer's message never carries", async () => {
    const res = await pressed({ attachments: [{ name: "a.png", mediaType: "image/png", data: "iVBORw0KGgo=" }] });
    expect(res.status).toBe(400);
    expect(spawned).toEqual([]);
  });
});

/**
 * A person's start answers once its prompt is stored (AFK-14707): the page
 * opens the session's stream as the POST answers, and the prompt is then in
 * its first frame rather than written beside the stream's open.
 */
describe("POST /api/explorations by a person", () => {
  const realFactory = sessionManager.liveSession;
  /** What each new session does to itself before its start runs: a test's hold or throw. */
  let rig: (live: LiveSession) => void;

  beforeEach(() => {
    rig = () => {};
    sessionManager.liveSession = (id) => {
      const live = new LiveSession(id, async () => testSpec(), { query: new ScriptedCli().fn });
      rig(live);
      return live;
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
    vi.restoreAllMocks();
  });

  async function started() {
    const product = await createProduct(`Desk ${tag()}`, { clientId: (await createClient(`Fixtures ${tag()}`)).id });
    const sam = await signInPerson({ issuer: "https://issuer.example", subject: `sam-${tag()}`, name: "Sam Okafor" });
    const headers = { "content-type": "application/json", [SIGHT_HEADER]: JSON.stringify({ all: "admin", clients: {}, products: {} }), [PERSON_HEADER]: `person:${sam.id}` };
    return POST(new Request("http://x/api/explorations", { method: "POST", headers, body: JSON.stringify({ altitude: "product", attachId: product.id, prompt: "A guest wants to split the bill." }) }));
  }

  const prompts = async (id: string) => (await listSessionEvents(id)).filter((e) => e.type === "user_input").map((e) => (e.payload as { text: string }).text);

  it("answers only once the prompt is stored, however long the start's opening takes", async () => {
    let open = () => {};
    const held = new Promise<void>((resolve) => (open = resolve));
    rig = (live) => {
      const retire = live.card.retire.bind(live.card);
      live.card.retire = async (...args) => {
        await held;
        return retire(...args);
      };
    };
    let answered = false;
    const res = started().then((r) => {
      answered = true;
      return r;
    });
    expect(await until(() => answered, 300)).toBe(false);
    open();
    const reply = await res;
    expect(reply.status).toBe(201);
    const { id } = (await reply.json()) as { id: string };
    expect(await prompts(id)).toEqual(["A guest wants to split the bill."]);
  });

  it("still answers where the prompt could not be stored", async () => {
    rig = (live) => {
      live.sendUserMessage = async () => {
        throw new Error("the store is away");
      };
    };
    const reply = await started();
    expect(reply.status).toBe(201);
    const { id } = (await reply.json()) as { id: string };
    expect(await prompts(id)).toEqual([]);
  });

  it("still answers where the start's opening throws before the prompt", async () => {
    rig = (live) => {
      live.card.retire = async () => {
        throw new Error("the store is away");
      };
      // The launcher leaves start's promise unheard (`void`), as it always has: heard here, so the run reads only the route.
      const start = live.start.bind(live);
      live.start = (...args) => start(...args).catch(() => {});
    };
    const reply = await started();
    expect(reply.status).toBe(201);
    const { id } = (await reply.json()) as { id: string };
    expect(await prompts(id)).toEqual([]);
  });
});
