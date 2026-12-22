import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { signInOnHub } from "@/lib/hub-sign-in";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc } from "@/lib/store/bound/docs";
import { createProduct, listProducts } from "@/lib/store/bound/products";
import { grantRole, namePendingGuest } from "@/lib/store/bound/roles";
import { createSession, listSessionEvents } from "@/lib/store/bound/sessions";
import { createTeam, getTeam, getTeamProposal, listTeams, openTeamProposals, proposeTeams as proposeTeamDrafts } from "@/lib/store/bound/teams";
import { readInbox } from "@/lib/inbox";
import { newTeamReader } from "@/lib/inbox/new-teams";
import { countStatements } from "@/lib/store/connection";
import { itemShows, placeOf, reachFactsOf } from "@/lib/inbox-address";
import { loadRoleWorld, sightIn } from "@/lib/roles";
import { proposeTeams } from "@/lib/team-proposals";
import { teamChanges } from "@/lib/team-proposal-settle";
import { askQuestionsSchema, askQuestionsTool } from "@/lib/tools/questions";
import { teamNamed } from "@/lib/requests/file";
import type { Sight } from "@/lib/sight";
import type { InboxItem } from "@/lib/domain/activity";
import type { TeamDraft } from "@/lib/domain/teams";
import type { TeamSpec } from "@/lib/question-types";
import { POST as ADD } from "@/app/api/clients/[id]/teams/route";
import { GET as INBOX } from "@/app/api/inbox/route";
import { POST as DECLINE } from "@/app/api/clients/[id]/team-proposals/[proposal]/decline/route";

/*
 * Proposing a team (AFK-14771, part M of AFK-14150's plan): `ask_questions`'
 * `teams` stores each as a New team item, addressed to the asking session's
 * owner where they steer at the client and otherwise to its Admins, read by
 * nobody whose roles are only at the client's products; a person adds it, as
 * proposed or changed, or doesn't; the asking session's transcript shows
 * each stored and how it settled.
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

/** Acme with a shop and its people: Sam an Admin there, Lee a Member there, Jo a Member at the shop alone, Vic a Viewer there; Payments platform already a team. */
async function board() {
  const n = Math.random().toString(36).slice(2, 8);
  const client = await createClient(`Acme ${n}`);
  const shop = await createProduct(`acme-shop ${n}`, { clientId: client.id });
  const signIn = async (subject: string, name: string) => {
    const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
    return { id: p.id, name: p.name };
  };
  const [ada, sam, lee, jo, vic] = await Promise.all([signIn("ada", "Ada Hart"), signIn("sam", `Sam Okafor ${n}`), signIn("lee", `Lee Park ${n}`), signIn("jo", `Jo Bell ${n}`), signIn("vic", `Vic Hale ${n}`)]);
  const at = { kind: "client" as const, id: client.id };
  await grantRole({ personId: sam.id, scope: at, role: "admin", by: ada });
  await grantRole({ personId: lee.id, scope: at, role: "member", by: ada });
  await grantRole({ personId: jo.id, scope: { kind: "product", id: shop.id }, role: "member", by: ada });
  await grantRole({ personId: vic.id, scope: at, role: "viewer", by: ada });
  const sights: Record<"sam" | "lee" | "jo" | "vic", Sight> = {
    sam: { all: null, clients: { [client.id]: "admin" }, products: { [shop.id]: "admin" } },
    lee: { all: null, clients: { [client.id]: "member" }, products: { [shop.id]: "member" } },
    jo: { all: null, clients: {}, products: { [shop.id]: "member" } },
    vic: { all: null, clients: { [client.id]: "viewer" }, products: { [shop.id]: "viewer" } },
  };
  const add = (as: { sight: Sight; person: string }, body: unknown) => ADD(send(`/api/clients/${client.id}/teams`, as, body), { params: Promise.resolve({ id: client.id }) });
  await add({ sight: sights.sam, person: sam.id }, { name: "Payments platform" });
  // An exploration Sam started at the shop, and one a Member at the shop alone started there.
  const exploration = await createSession("product", shop.id, "Bring Acme's work onto teams", undefined, sam);
  const josOwn = await createSession("product", shop.id, "Jo's look at teams", undefined, jo);
  const doc = await createDoc({ clientId: client.id }, "Teams we work with", "| Team | People |\n| --- | --- |\n| Identity and access | Tom Reid |");
  return { client, shop, ada, sam, lee, jo, vic, sights, exploration, josOwn, doc, add };
}

const send = (url: string, as: { sight: Sight; person: string }, body?: unknown) =>
  new Request(`http://afk${url}`, { method: "POST", headers: { [SIGHT_HEADER]: JSON.stringify(as.sight), [PERSON_HEADER]: `person:${as.person}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

const identity = (holder: string | null, docId?: string): TeamSpec => ({
  name: "Identity and access",
  people: [{ name: "Tom Reid", role: "architect" }, { name: "Ines Duarte", role: "product owner" }],
  holder,
  source: { where: "row 3", ...(docId ? { doc_id: docId } : {}) },
});

/** The New team items the shared Inbox holds for this client, by name: one call's share a time, and the Inbox takes them as a set. */
async function newTeams(clientId: string): Promise<InboxItem[]> {
  return (await readInbox()).items.filter((i) => i.kind === "new_team" && i.client?.id === clientId).sort((a, b) => b.title.localeCompare(a.title));
}

async function events(sessionId: string, type: string) {
  return (await listSessionEvents(sessionId)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
}

describe("ask_questions' teams (AFK-14771)", () => {
  it("takes a team row's fields alone: a contact field is refused, never stripped, and a clean draft parses", () => {
    const schema = z.object(askQuestionsSchema);
    const clean = schema.parse({ teams: [identity("Sam Okafor")] });
    expect(clean.teams?.[0]).toEqual(identity("Sam Okafor"));
    expect(() => schema.parse({ teams: [{ ...identity(null), email: "team@acme.example" }] })).toThrow(/a proposed team takes only name, people, holder, source, so email is refused/);
    expect(() => schema.parse({ teams: [{ ...identity(null), people: [{ name: "Tom Reid", role: "architect", phone: "0123" }] }] })).toThrow(/one of a team's people takes only name, role, so phone is refused/);
    expect(() => schema.parse({ teams: [{ ...identity(null), products: ["payments-api"] }] })).toThrow(/products is refused/);
    expect(() => schema.parse({ teams: [1, 2, 3, 4, 5].map((i) => ({ ...identity(null), name: `T${i}` })) })).toThrow(/at most 4 teams/);
  });

  it("proposes in a call of its own, and stores nothing for a call that asks questions too", async () => {
    const asked = vi.fn(async () => "asked");
    const proposed = vi.fn(async () => "proposed");
    const tool = askQuestionsTool(asked, undefined, proposed);
    const run = (input: unknown) => tool.run(input as never);
    const both = { teams: [identity(null)], questions: [{ question: "Q", options: [{ label: "a", recommended: true }, { label: "b" }] }] };
    await expect(run(both)).rejects.toThrow(/carries both questions and teams: propose teams in a call of their own/);
    await expect(run({})).rejects.toThrow(/name the questions to ask, or the teams to propose/);
    expect(await run({ teams: [identity(null)] })).toBe("proposed");
    expect(asked).not.toHaveBeenCalled();
  });

  it("stores each team as its own New team item, addressed to the asker's owner where they steer at the client, and says so on the session", async () => {
    const b = await board();
    const said = await proposeTeams(b.exploration.id, [identity(b.sam.name, b.doc.id), { name: "Brand and content", people: [{ name: "Lucy Green", role: "content lead" }], holder: null, source: { where: "row 2 of Teams we work with" } }]);
    expect(said).toMatch(/^Proposed 2 teams at Acme \w+: Identity and access, Brand and content\. Each waits in Sam Okafor \w+'s Inbox as a New team item/);
    expect(said).toMatch(/Never add a team yourself, and propose none of these again\.$/);
    const items = await newTeams(b.client.id);
    expect(items.map((i) => i.title)).toEqual(["Identity and access", "Brand and content"]);
    expect(new Set(items.map((i) => i.key)).size).toBe(2);
    const [identityItem] = items;
    expect(identityItem).toMatchObject({
      kind: "new_team",
      product: null,
      ref: b.exploration.ref,
      subject: "Identity and access",
      snippet: `Tom Reid, architect · Ines Duarte, product owner · held by ${b.sam.name}`,
      to: { kind: "owner", owner: { id: b.sam.id }, people: [b.sam.id] },
      newTeam: { holderRole: expect.stringMatching(/^Admin at Acme/), doc: { id: b.doc.id, title: "Teams we work with", owner: { kind: "client", id: b.client.id } }, taken: false, state: "open" },
    });
    expect(items[1].snippet).toBe("Lucy Green, content lead · no holder yet");
    expect(await events(b.exploration.id, "team_proposed")).toEqual([
      expect.objectContaining({ name: "Identity and access", waitsIn: `${b.sam.name}'s Inbox` }),
      expect.objectContaining({ name: "Brand and content", waitsIn: `${b.sam.name}'s Inbox` }),
    ]);
  });

  it("goes to the client's Admins where the asker's owner doesn't steer at the client, never to a Guest, and never reaches someone whose roles are only at its products", async () => {
    const b = await board();
    expect(await proposeTeams(b.josOwn.id, [identity(null)])).toMatch(/^Proposed a team at Acme \w+: Identity and access\. It waits in the Inbox of Acme \w+'s Admins as a New team item/);
    const [item] = await newTeams(b.client.id);
    // Jo steers at the shop alone, so it waits on Acme's Admins: Sam, and Ada at All clients.
    expect(item.to).toMatchObject({ kind: "admins" });
    expect(item.to?.people).toContain(b.sam.id);
    expect(item.to?.people).not.toContain(b.jo.id);
    expect(item.to?.guests).toBeUndefined();
    const world = await loadRoleWorld();
    const shows = (who: { id: string }) => itemShows(reachFactsOf(item), who.id, sightIn(world, who.id));
    expect(shows(b.jo)).toBe(false);
    expect([shows(b.sam), shows(b.lee), shows(b.vic)]).toEqual([true, true, true]);
    expect(placeOf(item, b.vic.id, true)).toMatchObject({ place: "others", onlyReads: true });
  });

  it("refuses the whole call, storing nothing, for a name taken or already proposed, a holder nobody under the client is, or a person who can be reached", async () => {
    const b = await board();
    const refused = async (specs: TeamSpec[], words: RegExp) => {
      await expect(proposeTeams(b.exploration.id, specs)).rejects.toThrow(words);
      expect(await openTeamProposals().then((all) => all.filter((p) => p.clientId === b.client.id).map((p) => p.draft.name))).toEqual(already);
    };
    let already: string[] = [];
    await refused([identity(null), { ...identity(null), name: "Payments platform" }], /already has a team named Payments platform: read_teams reads it as it stands, so propose only a team it lacks\. Nothing was stored$/);
    await refused([identity("Nobody Known")], /Nobody called Nobody Known holds a role at Acme \w+ or at any of its products, so can't hold Identity and access/);
    await refused([{ ...identity(null), people: [{ name: "Tom Reid", role: "tom.reid@acme.example" }] }], /carries an email address or a phone number: a team keeps its people by name and role only/);
    await refused([identity(null), identity(null)], /Identity and access is proposed twice in this call/);
    await proposeTeams(b.exploration.id, [identity(null)]);
    already = ["Identity and access"];
    await refused([{ ...identity(null), name: "identity AND access" }], /is already proposed at Acme \w+ and waits on a person's press: propose it once/);
  });

  it("stores one of a name however two calls race to propose it: the second insert finds it open and stores nothing", async () => {
    const b = await board();
    const draft = { name: "Identity and access", people: [], holder: null, source: { where: "row 3", doc: null } };
    const row = { clientId: b.client.id, sessionId: b.exploration.id, todoId: null, productId: b.shop.id, draft };
    await proposeTeamDrafts([row]);
    let refused: unknown = null;
    try {
      await proposeTeamDrafts([{ ...row, draft: { ...draft, name: "Brand and content" } }, { ...row, draft: { ...draft, name: "identity AND access" } }]);
    } catch (e) {
      refused = e;
    }
    expect((refused as Error).message).toBe("identity AND access was proposed at this client a moment ago and waits on a person's press: propose it once. Nothing was stored");
    expect((await openTeamProposals()).filter((p) => p.clientId === b.client.id).map((p) => p.draft.name)).toEqual(["Identity and access"]);
  });

  it("refuses a document that isn't the client's or one of its products'", async () => {
    const b = await board();
    const elsewhere = await createClient(`Globex ${Math.random().toString(36).slice(2, 6)}`);
    const theirs = await createDoc({ clientId: elsewhere.id }, "Globex's teams", "x");
    await expect(proposeTeams(b.exploration.id, [identity(null, theirs.id)])).rejects.toThrow();
    await expect(proposeTeams(b.exploration.id, [identity(null, "no-such-doc")])).rejects.toThrow(/there is no document no-such-doc/);
  });
});

describe("the New team items' read (AFK-14771)", () => {
  it("reads in a fixed number of statements however many clients have proposals waiting, holders named or not", async () => {
    const read = async () => {
      const products = await listProducts("active");
      return await countStatements(() => newTeamReader.open({ products } as unknown as Parameters<typeof newTeamReader.open>[0]));
    };
    const one = await board();
    await proposeTeams(one.exploration.id, [identity(one.sam.name)]);
    await read();
    const before = await read();
    for (let i = 0; i < 3; i++) {
      const b = await board();
      await proposeTeams(b.exploration.id, [identity(b.sam.name), { ...identity(null), name: "Brand and content" }]);
    }
    const after = await read();
    expect(after.value.length).toBeGreaterThan(before.value.length);
    expect(after.count, after.statements.join("\n---\n")).toBe(before.count);
  });
});

describe("adding a proposed team, or not (AFK-14771)", () => {
  it("adds it as proposed through Add a team, settles it once, and tells the session's transcript", async () => {
    const b = await board();
    await proposeTeams(b.exploration.id, [identity(b.sam.name)]);
    const [item] = await newTeams(b.client.id);
    const body = { name: "Identity and access", holderId: b.sam.id, people: item.newTeam!.draft.people, productIds: [], proposal: item.newTeam!.id };
    // A Viewer at the client is refused by the gate; a Member there may add it, from Others' too.
    const res = await b.add({ sight: b.sights.lee, person: b.lee.id }, body);
    expect(res.status).toBe(201);
    // It answers with the proposal as settled, which the pane draws at once.
    expect(((await res.json()) as { proposal: { state: string } }).proposal).toMatchObject({ state: "added", settledBy: { id: b.lee.id } });
    const settled = await getTeamProposal(item.newTeam!.id);
    expect(settled).toMatchObject({ state: "added", changes: [], settledBy: { id: b.lee.id } });
    expect((await getTeam(settled!.teamId!))?.name).toBe("Identity and access");
    expect(await newTeams(b.client.id)).toEqual([]);
    // A second press finds it settled, and adds nothing.
    const again = await b.add({ sight: b.sights.sam, person: b.sam.id }, { ...body, name: "Identity and access 2" });
    expect(again.status).toBe(409);
    expect((await listTeams(b.client.id)).map((t) => t.name).sort()).toEqual(["Identity and access", "Payments platform"]);
    await vi.waitFor(async () => expect(await events(b.exploration.id, "team_proposal_settled")).toEqual([expect.objectContaining({ name: "Identity and access", outcome: "added", by: expect.objectContaining({ id: b.lee.id }) })]));
  });

  it("adds it as changed, recording what changed, and leaves one a name clash refuses open", async () => {
    const b = await board();
    await proposeTeams(b.exploration.id, [identity(b.sam.name), { ...identity(null), name: "Brand and content" }]);
    const [first, second] = await newTeams(b.client.id);
    const changed = await b.add({ sight: b.sights.sam, person: b.sam.id }, {
      name: "Identity and access",
      holderId: b.lee.id,
      people: [...first.newTeam!.draft.people, { name: "Ken Ito", role: "security engineer" }],
      productIds: [],
      proposal: first.newTeam!.id,
    });
    expect(changed.status).toBe(201);
    expect((await getTeamProposal(first.newTeam!.id))?.changes).toEqual([
      `Who holds it: ${b.lee.name}, where ${b.exploration.ref} proposed ${b.sam.name}`,
      "Their people: Ken Ito, security engineer, added",
    ]);
    // Named as a team the client already has: refused, and still open.
    const clash = await b.add({ sight: b.sights.sam, person: b.sam.id }, { name: "Payments platform", people: [], productIds: [], proposal: second.newTeam!.id });
    expect(clash.status).toBe(400);
    expect((await getTeamProposal(second.newTeam!.id))?.state).toBe("open");
  });

  it("adds no second team for a proposal someone settled since the route read it: the store's own guard, in the team's transaction", async () => {
    const b = await board();
    await proposeTeams(b.exploration.id, [identity(null)]);
    const [item] = await newTeams(b.client.id);
    const id = item.newTeam!.id;
    await createTeam({ clientId: b.client.id, name: "Identity and access", people: [], holderPersonId: null, productIds: [], by: b.sam, proposal: { id, changes: [] } });
    let refused: unknown = null;
    try {
      await createTeam({ clientId: b.client.id, name: "Identity and access 2", people: [], holderPersonId: null, productIds: [], by: b.lee, proposal: { id, changes: [] } });
    } catch (e) {
      refused = e;
    }
    expect((refused as Error).message).toBe("Someone settled this proposal since you opened it, so nothing was added.");
    expect((await listTeams(b.client.id)).map((t) => t.name).sort()).toEqual(["Identity and access", "Payments platform"]);
    expect((await getTeamProposal(id))?.settledBy?.id).toBe(b.sam.id);
  });

  it("tells each reader whether they steer at the client, which decides whether the pane presses", async () => {
    const b = await board();
    await proposeTeams(b.exploration.id, [identity(null, b.doc.id)]);
    const read = async (who: "sam" | "vic") => {
      const res = await INBOX(new Request("http://afk/api/inbox?items=lean", { headers: { [SIGHT_HEADER]: JSON.stringify(b.sights[who]), [PERSON_HEADER]: `person:${b[who].id}` } }));
      return ((await res.json()) as { items: InboxItem[] }).items.find((i) => i.kind === "new_team" && i.client?.id === b.client.id)!.newTeam!;
    };
    expect(await read("sam")).toMatchObject({ steers: true, doc: { id: b.doc.id, title: "Teams we work with" } });
    const vic = await read("vic");
    expect(vic).toMatchObject({ steers: false, doc: { id: b.doc.id, title: "Teams we work with" } });
    expect(vic.doc).not.toHaveProperty("owner");
  });

  it("locks Add the team from the start where the client already has its name", async () => {
    const b = await board();
    await proposeTeams(b.exploration.id, [identity(null)]);
    await b.add({ sight: b.sights.sam, person: b.sam.id }, { name: "Identity and access" });
    const [item] = await newTeams(b.client.id);
    expect(item.newTeam?.taken).toBe(true);
  });

  it("doesn't add it, with a reason or none, once, for whoever steers at the client, and tells the transcript", async () => {
    const b = await board();
    await proposeTeams(b.exploration.id, [identity(null), { ...identity(null), name: "Brand and content" }]);
    const [first, second] = await newTeams(b.client.id);
    const decline = (id: string, as: { sight: Sight; person: string }, body: unknown) => DECLINE(send(`/api/clients/${b.client.id}/team-proposals/${id}/decline`, as, body), { params: Promise.resolve({ id: b.client.id, proposal: id }) });
    expect((await decline(first.newTeam!.id, { sight: b.sights.sam, person: b.sam.id }, { reason: " They answer through the service desk. " })).status).toBe(200);
    expect(await getTeamProposal(first.newTeam!.id)).toMatchObject({ state: "not_added", reason: "They answer through the service desk.", teamId: null });
    expect((await decline(second.newTeam!.id, { sight: b.sights.sam, person: b.sam.id }, {})).status).toBe(200);
    expect((await getTeamProposal(second.newTeam!.id))?.reason).toBeNull();
    expect((await decline(second.newTeam!.id, { sight: b.sights.sam, person: b.sam.id }, {})).status).toBe(409);
    // Never a machine's press.
    const machine = new Request(`http://afk/x`, { method: "POST", headers: { [SIGHT_HEADER]: JSON.stringify(b.sights.sam) }, body: "{}" });
    expect((await DECLINE(machine, { params: Promise.resolve({ id: b.client.id, proposal: second.newTeam!.id }) })).status).toBe(403);
    await vi.waitFor(async () => expect((await events(b.exploration.id, "team_proposal_settled")).map((e) => [e.outcome, e.reason ?? null])).toEqual([["not_added", "They answer through the service desk."], ["not_added", null]]));
  });
});

describe("what a person changed of a proposal (AFK-14771)", () => {
  const draft: TeamDraft = { name: "Identity and access", people: [{ name: "Tom Reid", role: "architect" }, { name: "Ines Duarte", role: "product owner" }], holder: { id: "s", name: "Sam Okafor" }, source: { where: "row 3", doc: null } };
  it("says each change against what the session proposed, and nothing for a team added as proposed", () => {
    expect(teamChanges(draft, { name: "Identity and access", people: draft.people, holder: draft.holder, products: [] }, "ACME-170")).toEqual([]);
    expect(
      teamChanges(draft, { name: "Identity & access", people: [{ name: "Ines Duarte", role: "product lead" }, { name: "Ken Ito", role: "security engineer" }], holder: null, products: ["payments-api"] }, "ACME-170"),
    ).toEqual([
      "Name: Identity & access, where ACME-170 proposed Identity and access",
      "Who holds it: nobody, where ACME-170 proposed Sam Okafor",
      "Their people: Ines Duarte, product lead, where ACME-170 proposed Ines Duarte, product owner",
      "Their people: Ken Ito, security engineer, added",
      "Their people: Tom Reid, architect, taken out",
      "Runs: payments-api",
    ]);
  });
});

describe("file_request's refusal of a team afk doesn't know (AFK-14771)", () => {
  it("says to propose it, or, where it is proposed already, to wait for a person to add it", () => {
    expect(() => teamNamed([], "Billing", "Acme")).toThrow(/^Billing is not a team of Acme, and afk files a request only to a team it knows\. It has no teams yet\. Propose the team with ask_questions' `teams` for a person to add, never add it yourself\.$/);
    expect(() => teamNamed([], "Billing", "Acme", { proposed: true })).toThrow(
      /^Billing is not a team of Acme, and afk files a request only to a team it knows\. It has no teams yet\. Billing is proposed already, and waits in the Inbox as a New team item for a person to add: name it again once it is added, and propose it no more\.$/,
    );
  });
});

describe("what a settled proposal tells the session that proposed it (AFK-14771)", () => {
  it("says who added it and how, or who didn't and why, and what to do next", async () => {
    const { teamProposalSettledMessage } = await import("@/lib/wakes");
    expect(teamProposalSettledMessage({ name: "Identity and access", added: true, by: "Sam Okafor", reason: null, changes: [] })).toBe(
      "Sam Okafor added the team you proposed, Identity and access, as you proposed it. read_teams reads it as it stands, and file_request files to it.",
    );
    expect(teamProposalSettledMessage({ name: "Identity and access", added: true, by: "Jo Bell", reason: null, changes: ["Name: Identity & access, where ACME-170 proposed Identity and access", "Runs: payments-api"] })).toBe(
      "Jo Bell added the team you proposed, Identity and access, with these changes: Name: Identity & access, where ACME-170 proposed Identity and access; Runs: payments-api. read_teams reads it as it stands, and file_request files to it.",
    );
    expect(teamProposalSettledMessage({ name: "Brand", added: false, by: "Sam Okafor", reason: "the agency handles it", changes: [] })).toBe(
      "Sam Okafor didn't add the team you proposed, Brand: the agency handles it. It is not one of the client's teams, so file no request to it.",
    );
    expect(teamProposalSettledMessage({ name: "Brand", added: false, by: null, reason: null, changes: [] })).toBe(
      "A person didn't add the team you proposed, Brand, and gave no reason. It is not one of the client's teams, so file no request to it.",
    );
  });

  it("refuses a holder name two people under the client share, and a session that works for no client", async () => {
    const b = await board();
    const twin = await signInOnHub({ issuer: iss, subject: "sam2", name: b.sam.name, email: null, groups: [] });
    await grantRole({ personId: twin.id, scope: { kind: "product", id: b.shop.id }, role: "member", by: b.ada });
    await expect(proposeTeams(b.exploration.id, [identity(b.sam.name)])).rejects.toThrow(/^2 people with a role under Acme \w+ are called Sam Okafor \w+, so Identity and access's holder can't be told apart: propose it with holder null, and whoever adds it names one\. Nothing was stored$/);
    const [payments] = await listTeams(b.client.id);
    await namePendingGuest({ clientId: b.client.id, teamId: payments.id, asHolder: true, rowName: null, name: "Maria Costa", email: "maria@acme.example", by: b.sam, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    await expect(proposeTeams(b.exploration.id, [identity("maria costa")])).rejects.toThrow(/^maria costa is named at Acme \w+ but hasn't signed in to afk yet, and a proposal names as holder only someone with a role under Acme \w+: propose Identity and access with holder null, and an Admin names them when adding it\. Nothing was stored$/);
    await expect(proposeTeams("no-such-session", [identity(null)])).rejects.toThrow(/^this session works for no client, so there is nobody to add a team for\. Nothing was stored$/);
  });
});
