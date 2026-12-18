import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Filing a conversation, and reading one again, as a Guest (AFK-14460, the
 * Security standard's *Routes › A Guest* and *Limits › Card answers*): a
 * Guest who holds a team files with it, naming only teams of its client
 * they hold, and has a filing read again; a Guest who only belongs to the
 * team does neither. The gate, which lets a Guest through on a team they
 * hold or belong to, is held in route-manifest.test.ts; these hold what the
 * handlers do once it has.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-guest-filing-"));
});

const { SIGHT_HEADER } = await import("@/lib/access");
const { PERSON_HEADER } = await import("@/lib/sign-in");
const { signInOnHub } = await import("@/lib/hub-sign-in");
const { createClient } = await import("@/lib/store/bound/clients");
const { grantRole, linkGuest } = await import("@/lib/store/bound/roles");
const { createTeam, getConversation, setConversationReader } = await import("@/lib/store/bound/teams");
const { getDoc } = await import("@/lib/store/bound/docs");
const { sessionStarts } = await import("@/lib/session-starts");
const { CONVERSATIONS_FOLDER } = await import("@/lib/requests/conversation-file");
const { POST: FILE } = await import("./route");
const { POST: READ } = await import("./[conversation]/read/route");
import type { Sight } from "@/lib/sight";

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };
const tag = () => Math.random().toString(36).slice(2, 8);
let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
  iss = `https://idp-${tag()}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "ada" }]));
  // A reader start names a session the conversation's reader, as `startConversationReader` does, without launching one.
  vi.spyOn(sessionStarts, "startConversationReader").mockImplementation(async (c, from) => {
    const session = `reader-${tag()}`;
    return (await setConversationReader(c.id, session, from)) ? session : null;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/**
 * Acme: Sam its Admin; Maria a Guest who holds Brand and content and
 * Legal; Lucy a Guest who is one of Brand and content's people; and
 * Payments, nobody's.
 */
async function board() {
  const client = await createClient(`Acme ${tag()}`);
  const signIn = async (subject: string, name: string) => {
    const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
    return { id: p.id, name: p.name };
  };
  const [ada, sam, maria, lucy] = await Promise.all([signIn("ada", "Ada Okafor"), signIn("sam", "Sam Okafor"), signIn("maria", "Maria Costa"), signIn("lucy", "Lucy Green")]);
  const atClient = { kind: "client" as const, id: client.id };
  await grantRole({ personId: sam.id, scope: atClient, role: "admin", by: ada });
  for (const p of [maria, lucy]) await grantRole({ personId: p.id, scope: atClient, role: "guest", by: sam });
  const team = (name: string, holderPersonId: string | null) => createTeam({ clientId: client.id, name, people: [{ name: "Lucy Green", role: "Content lead" }], holderPersonId, productIds: [], by: sam });
  const [brand, legal, payments] = [await team("Brand and content", maria.id), await team("Legal", maria.id), await team("Payments", null)];
  await linkGuest({ teamId: brand.id, personId: lucy.id, rowName: "Lucy Green", by: sam });
  const guest: Sight = { all: null, clients: {}, products: {}, guest: [client.id] };
  return { client, sam, maria, lucy, brand, legal, payments, as: (person: { id: string }) => ({ sight: guest, person: person.id }) };
}

const send = (url: string, as: { sight: Sight; person: string }, body: unknown) =>
  new Request(`http://afk${url}`, { method: "POST", headers: { [SIGHT_HEADER]: JSON.stringify(as.sight), [PERSON_HEADER]: `person:${as.person}` }, body: JSON.stringify(body) });
const NOTES = "Lucy Green: the VAT line reads well; approved as it stands.";
const filing = (teams: string[]) => ({ at: new Date().toISOString(), how: "meeting", teams, text: NOTES });
const file = (b: Awaited<ReturnType<typeof board>>, who: { id: string }, teams: string[] = [b.brand.id]) =>
  FILE(send(`/api/teams/${b.brand.id}/conversations`, b.as(who), filing(teams)), { params: Promise.resolve({ id: b.brand.id }) });
const readAgain = (b: Awaited<ReturnType<typeof board>>, who: { id: string }, conversation: string) =>
  READ(send(`/api/teams/${b.brand.id}/conversations/${conversation}/read`, b.as(who), {}), { params: Promise.resolve({ id: b.brand.id, conversation }) });

describe("a Guest who holds a team files a conversation with it (AFK-14460)", () => {
  it("keeps the notes under the client's conversations/, files it with the team and starts its reader, as a Member's filing does", async () => {
    const b = await board();
    const res = await file(b, b.maria);
    expect(res.status).toBe(201);
    const out = (await res.json()) as { conversation: string; reading: boolean };
    expect(out.reading).toBe(true);
    const c = await getConversation(out.conversation);
    expect(c).toMatchObject({ clientId: b.client.id, by: { id: b.maria.id, name: "Maria Costa" } });
    expect(c!.teams.map((t) => t.id)).toEqual([b.brand.id]);
    expect(c!.readerSessionId).toMatch(/^reader-/);
    expect(await getDoc(c!.transcriptDocId!)).toMatchObject({ clientId: b.client.id, folder: CONVERSATIONS_FOLDER, content: NOTES });
  });

  it("names another team of the client she holds, and is refused one she doesn't, with nothing filed", async () => {
    const b = await board();
    const both = await file(b, b.maria, [b.brand.id, b.legal.id]);
    expect(both.status).toBe(201);
    const c = await getConversation(((await both.json()) as { conversation: string }).conversation);
    expect(c!.teams.map((t) => t.name).sort()).toEqual(["Brand and content", "Legal"]);
    const refused = await file(b, b.maria, [b.brand.id, b.payments.id]);
    expect([refused.status, await refused.json()]).toEqual([403, { error: "You can file a conversation with Payments only where you hold it, or steer at its client." }]);
  });

  it("refuses one of the team's people who holds Guest, filing and reading again alike", async () => {
    const b = await board();
    const res = await file(b, b.lucy);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/^Its holder files a conversation/);
    const filed = ((await (await file(b, b.maria)).json()) as { conversation: string }).conversation;
    expect((await readAgain(b, b.lucy, filed)).status).toBe(403);
  });

  it("has a conversation whose reader ended without recording read again, by its Guest holder", async () => {
    const b = await board();
    const filed = ((await (await file(b, b.maria)).json()) as { conversation: string }).conversation;
    // The first reader is no live session, so the conversation reads Not read yet.
    const res = await readAgain(b, b.maria, filed);
    expect([res.status, await res.json()]).toEqual([200, { reading: true }]);
  });
});
