import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Where a person stands on an Ask or a request (AFK-14300, part G of
 * AFK-14150's plan), on the store: the presses and what each refuses; a
 * block on one of our people and Done my part; a block on another team that
 * links an open request, or has afk's filing session write one from the
 * person's words through the request judge, and what a judge's refusal, a
 * session ending without filing, and a set-back while it writes each leave;
 * the block lifting once the request is answered; and the Ask's Inbox item,
 * which reaches the person it is blocked on and reads anew when afk tells
 * whoever set it.
 */

// The request judge, played: it refuses a request that asks the team to be emailed, as the rubric's Means does.
vi.mock("../session-pick", () => ({ ownCallAccount: async () => ({ id: "judge-account", provider: "scripted" }) }));
vi.mock("../requests/judge", async (orig) => ({
  ...(await orig<typeof import("../requests/judge")>()),
  requestJudgeOn: () => async (prompt: string) =>
    /email/i.test(prompt.slice(prompt.indexOf("<<<REQUEST"), prompt.indexOf("REQUEST>>>")))
      ? "Means: it asks the team to email someone rather than saying what the work needs.\nVERDICT: REFUSE"
      : "It states a need only this team gives.\nVERDICT: ALLOW",
}));

const { createClient } = await import("../store/bound/clients");
const { createProduct, getTodo } = await import("../store/bound/products");
const { createSession, recordSessionStatus } = await import("../store/bound/sessions");
const { createTodo, fileHold, setTodoState } = await import("../store/bound/todo-writes");
const { needsOf } = await import("../store/bound/needs");
const { createTeam, getRequest, getTeam, personStates, removeTeam } = await import("../store/bound/teams");
const { TeamRefused } = await import("../store/teams");
const { grantRole } = await import("../store/bound/roles");
const { signInOnHub } = await import("../hub-sign-in");
const { readInbox } = await import("../inbox");
const { placeOf } = await import("../inbox-address");
const { closeRequest } = await import("../requests/close");
const { setOwnerOfTodo } = await import("../owners");
const { itemPush } = await import("../inbox-push");
const { BY_HUMAN, BY_PLATFORM } = await import("../domain/todos");
const { pressState, readPress, StateRefused } = await import("./press");
const { fileForAsk, NO_FILING } = await import("./file-for-ask");
const { filingSessionEnded } = await import("./filing");
const { paneState } = await import("./read");
const { chainFor, inboxItemsFor, needFor, paneFor, personFor } = await import("../ref-sight");
const { todoPaneFor } = await import("../todo-maps");
const { PATCH: patchTodo } = await import("@/app/api/todos/[id]/route");
const { PERSON_HEADER } = await import("@/lib/sign-in");
import type { Actor } from "../domain/jobs";
import type { PersonState } from "../domain/person-state";
import type { AskWorking, Todo } from "../domain/todos";
import type { Presser, StartFiler } from "./press";

const tag = () => Math.random().toString(36).slice(2, 8);
const WORKING: AskWorking = { wall: "not_invited", platform: "the provider's portal", why: "the change form has no API", tried: "https://example.com/api" };
let iss = "";

beforeEach(() => {
  iss = `https://idp-${tag()}.example`;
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

/**
 * Acme Ltd with acme-shop: Jo, its Admin, holds an Ask that the shop's work
 * waits on; Ana a Member there; and Payments platform, a team with one open
 * request, which Jo holds.
 */
async function acme() {
  const client = await createClient(`Acme ${tag()}`);
  const shop = await createProduct(`acme-shop-${tag()}`, { clientId: client.id });
  const [ada, jo, ana] = await Promise.all([person("ada", "Ada Okafor"), person(`jo-${tag()}`, "Jo Bell"), person(`ana-${tag()}`, "Ana Ruiz")]);
  await grantRole({ personId: jo.id, scope: { kind: "product", id: shop.id }, role: "admin", by: ada });
  await grantRole({ personId: ana.id, scope: { kind: "product", id: shop.id }, role: "member", by: ada });
  const team = await createTeam({ clientId: client.id, name: `Payments platform ${tag()}`, people: [], holderPersonId: jo.id, productIds: [], by: ada });
  const work = await createTodo(shop.id, "Move card refunds to the v3 refund API", BY_HUMAN, "");
  const filer = await createSession("product", shop.id, "Ops manager", "ops_manager");
  const { hold: ask } = await fileHold({
    productId: shop.id,
    hold: "ask",
    title: "Submit the payment provider's change form for the refund webhook",
    body: "",
    action: null,
    steps: [{ text: "Open the change form" }, { text: "Submit it" }],
    check: null,
    working: WORKING,
    filedBy: { creator: "agent", sessionId: filer.id },
    forTodos: [work.ref],
  });
  const { hold: open } = await fileHold({
    productId: shop.id,
    hold: "request",
    title: "Which refund API version stays supported after March?",
    body: "",
    action: null,
    check: null,
    request: { teamId: team.id, kind: "know", need: "Whether v2 keeps taking refunds after March", why: "The move waits on it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null },
    filedBy: { creator: "agent", sessionId: null },
    forTodos: [work.ref],
  });
  return { client, shop, ada, jo, ana, team, work, ask, open };
}

/** Who presses: someone who can act on the shop, as Assign… lists them, Jo and Ana. */
const presser = (b: Awaited<ReturnType<typeof acme>>, who: Actor, guest = false, sees: (productId: string) => boolean = () => true): Presser => ({
  person: who,
  guest,
  sees,
  actorName: (id) => ({ [b.jo.id]: b.jo.name, [b.ana.id]: b.ana.name })[id] ?? null,
});

/** A filing session's start, as `sessionStarts` makes one: a client session of job `conversation`, claimed, never launched. */
function filer(clientId: string): { start: StartFiler; started: string[] } {
  const started: string[] = [];
  const start: StartFiler = async (_f, claim) => {
    const s = await createSession("client", clientId, "File a request", "conversation", null);
    if (!(await claim(s.id))) return null;
    started.push(s.id);
    return s.id;
  };
  return { start, started };
}

const noFiler: StartFiler = async () => {
  throw new Error("no filing here");
};

const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof StateRefused) return { status: e.status, words: e.message };
    throw e;
  }
  return null;
};

/** The words a press's reading refused it with, or null where it read it. */
const refusalWords = (read: () => unknown): string | null => {
  try {
    read();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

const stateOf = async (todo: Pick<Todo, "id">): Promise<PersonState | null> => (await personStates([todo.id])).get(todo.id) ?? null;

describe("the presses (AFK-14300)", () => {
  it("sets On it and back to Not started, which keeps nothing", async () => {
    const b = await acme();
    const on = await pressState(b.ask, { set: "on_it" }, presser(b, b.jo), noFiler);
    expect(on).toMatchObject({ state: "on_it", by: b.jo, block: null, told: null, writing: null });
    expect(await pressState(b.ask, { set: "not_started" }, presser(b, b.jo), noFiler)).toBeNull();
    expect(await stateOf(b.ask)).toBeNull();
  });

  it("reads each press's body, and refuses one that says nothing it knows", () => {
    expect([readPress({ set: "blocked", on: "person", person: "ana", why: " Only Ana holds it. " }), readPress({ set: "blocked", on: "team", team: "t1", words: "Who signs it?" })]).toEqual([
      { set: "blocked", on: "person", person: "ana", why: "Only Ana holds it." },
      { set: "blocked", on: "team", team: "t1", words: "Who signs it?" },
    ]);
    const refused = [{ set: "blocked", on: "person", person: "ana", why: "" }, { set: "blocked", on: "team", team: "t1" }, { set: "done" }].map((body) => refusalWords(() => readPress(body)));
    expect(refused).toEqual(["Say why it is blocked on them: it goes to them word for word.", "Link one of their open requests, or say what you need from them.", "Say where you stand: not_started, on_it, blocked or done_my_part."]);
  });

  it("blocks it on one of our people who can act on the product, never the presser, and Done my part is theirs alone", async () => {
    const b = await acme();
    expect(await refusal(pressState(b.ask, { set: "blocked", on: "person", person: b.jo.id, why: "x" }, presser(b, b.jo), noFiler))).toEqual({ status: 400, words: "Pick someone else: it stays yours." });
    expect(await refusal(pressState(b.ask, { set: "blocked", on: "person", person: "nobody", why: "x" }, presser(b, b.jo), noFiler))).toEqual({ status: 400, words: "Pick someone who can act on this product." });
    const blocked = await pressState(b.ask, { set: "blocked", on: "person", person: b.ana.id, why: "Only Ana holds the merchant login." }, presser(b, b.jo), noFiler);
    expect(blocked).toMatchObject({ state: "blocked", by: b.jo, block: { on: "person", person: b.ana, why: "Only Ana holds the merchant login." } });
    // Jo can't press Ana's part; Ana's press puts it back to On it, still Jo's, and tells Jo once.
    expect(await refusal(pressState(b.ask, { set: "done_my_part" }, presser(b, b.jo), noFiler))).toEqual({ status: 403, words: "Only the person it is blocked on presses Done my part." });
    const back = await pressState(b.ask, { set: "done_my_part" }, presser(b, b.ana), noFiler);
    expect(back).toMatchObject({ state: "on_it", by: b.jo, block: null, told: { why: { by: "part", person: b.ana } } });
    expect(await refusal(pressState(b.ask, { set: "done_my_part" }, presser(b, b.ana), noFiler))).toMatchObject({ status: 403 });
  });

  it("tells nobody where the person who set it sets it back by hand", async () => {
    const b = await acme();
    await pressState(b.ask, { set: "blocked", on: "person", person: b.ana.id, why: "Only Ana holds it." }, presser(b, b.jo), noFiler);
    expect(await pressState(b.ask, { set: "on_it" }, presser(b, b.jo), noFiler)).toMatchObject({ state: "on_it", told: null });
  });

  it("gives a Guest Not started and On it alone", async () => {
    const b = await acme();
    expect(await pressState(b.ask, { set: "on_it" }, presser(b, b.ana, true), noFiler)).toMatchObject({ state: "on_it" });
    for (const press of [{ set: "blocked", on: "person", person: b.jo.id, why: "x" }, { set: "blocked", on: "team", team: b.team.id, words: "x" }] as const) {
      expect(await refusal(pressState(b.ask, press, presser(b, b.ana, true), noFiler))).toEqual({ status: 403, words: "As a Guest you set Not started or On it on an Ask assigned to you, or press Can't do this…." });
    }
  });

  it("takes no state on a click op, an Ask sent back or one closed", async () => {
    const b = await acme();
    const clickOp = { ...b.ask, clickOp: { platform: "x" } } as unknown as Todo;
    expect(await refusal(pressState(clickOp, { set: "on_it" }, presser(b, b.jo), noFiler))).toMatchObject({ status: 409, words: expect.stringContaining("is a click op") });
    expect(await refusal(pressState({ ...b.ask, sentBackAt: new Date().toISOString() }, { set: "on_it" }, presser(b, b.jo), noFiler))).toMatchObject({ status: 409, words: expect.stringContaining("went back to the ops manager") });
    expect(await refusal(pressState({ ...b.ask, state: "closed" }, { set: "on_it" }, presser(b, b.jo), noFiler))).toMatchObject({ status: 409 });
  });

  it("blocks a request on one of our people alone: its raising is its On it, and no team blocks it", async () => {
    const b = await acme();
    expect(await refusal(pressState(b.open, { set: "on_it" }, presser(b, b.jo), noFiler))).toMatchObject({ words: "On a request, raising it is On it: mark it raised on the team's Inbox item." });
    expect(await refusal(pressState(b.open, { set: "blocked", on: "team", team: b.team.id, words: "x" }, presser(b, b.jo), noFiler))).toMatchObject({ words: "A request can be blocked on one of our people, never on another team." });
    expect(await pressState(b.open, { set: "blocked", on: "person", person: b.ana.id, why: "Ana books their syncs." }, presser(b, b.jo), noFiler)).toMatchObject({ state: "blocked", block: { on: "person", person: b.ana } });
  });
});

describe("a block on another team (AFK-14300)", () => {
  it("links an open request of the team, which the Ask alone then needs", async () => {
    const b = await acme();
    const state = await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, request: b.open.ref }, presser(b, b.jo), noFiler);
    expect(state).toMatchObject({ state: "blocked", block: { on: "team", team: { id: b.team.id }, words: null, request: { id: b.open.id, ref: b.open.ref }, failed: null } });
    expect((await needsOf(b.ask.id)).needs.map((n) => n.ref)).toEqual([b.open.ref]);
    expect(await refusal(pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, request: "ACME-0" }, presser(b, b.jo), noFiler))).toMatchObject({ status: 404 });
  });

  it("links only a request on a product the presser sees, and names it to no reader who can't see it", async () => {
    const b = await acme();
    const other = await createProduct(`acme-ledger-${tag()}`, { clientId: b.client.id });
    const ledgerWork = await createTodo(other.id, "Close the ledger for March", BY_HUMAN, "");
    const { hold: elsewhere } = await fileHold({
      productId: other.id,
      hold: "request",
      title: "Who signs the March ledger?",
      body: "",
      action: null,
      check: null,
      request: { teamId: b.team.id, kind: "know", need: "Who signs it", why: "The close waits on it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null },
      filedBy: { creator: "agent", sessionId: null },
      forTodos: [ledgerWork.ref],
    });
    const link = { set: "blocked", on: "team", team: b.team.id, request: elsewhere.ref } as const;
    // Jo, who sees the shop alone, is told no such request, and the Ask gains no need.
    expect(await refusal(pressState(b.ask, link, presser(b, b.jo, false, (p) => p === b.shop.id), noFiler))).toEqual({ status: 404, words: `${elsewhere.ref} is not an open request of that team's.` });
    expect((await needsOf(b.ask.id)).needs).toEqual([]);
    // Linked by someone who sees both, a reader of the shop alone is sent the block with the request unnamed, wherever it goes.
    const state = (await pressState(b.ask, link, presser(b, b.jo), noFiler))!;
    const shopOnly = { all: null, clients: {}, products: { [b.shop.id]: "member" as const } };
    const unnamed = { id: expect.stringMatching(/^hidden:/), ref: "", productId: "" };
    expect(personFor(state, shopOnly).block).toMatchObject({ on: "team", team: { id: b.team.id }, request: unnamed });
    expect(personFor(state, { ...shopOnly, products: { ...shopOnly.products, [other.id]: "viewer" as const } })).toBe(state);
    const [item] = (await inboxItemsFor([{ key: "k", unblocks: [], ask: { raisedAt: null, person: state } } as never], shopOnly)) as { ask: unknown }[];
    const need = needFor({ id: b.ask.id, ref: b.ask.ref, productId: b.shop.id, state: "open", person: state } as never, shopOnly);
    const chain = chainFor({ behind: { act: "ask", ref: b.ask.ref, productId: b.shop.id, direct: true, askId: b.ask.id, person: state }, fixes: [] }, shopOnly);
    const pane = await paneFor(await todoPaneFor((await getTodo(b.ask.id))!), shopOnly);
    expect([(item.ask as { person: PersonState }).person, (need as { person: PersonState }).person, chain!.behind!.person!, pane.person!].map((p) => p.block)).toEqual([0, 1, 2, 3].map(() => expect.objectContaining({ request: unnamed })));
    // And once the team answers, the telling names the request only to a reader who sees it.
    const told = { ...state, state: "on_it" as const, block: null, told: { at: state.at, why: { by: "answer" as const, team: b.team.name, request: elsewhere.ref, productId: other.id } } };
    expect(personFor(told, shopOnly).told?.why).toEqual({ by: "answer", team: b.team.name, request: "", productId: "" });
  });

  it("has afk write a request from the words, filed for the Ask alone, its waiting work gaining no edge", async () => {
    const b = await acme();
    const { start, started } = filer(b.client.id);
    const writing = await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, words: "Who countersigns the change form?" }, presser(b, b.jo), start);
    expect(writing).toMatchObject({ state: "blocked", block: { on: "team", words: "Who countersigns the change form?", request: null, failed: null }, writing: { sessionId: started[0], words: "Who countersigns the change form?" } });
    expect((await paneState(b.ask))?.writing?.sessionId).toBe(started[0]);
    const filed = JSON.parse(await fileForAsk(started[0], { kind: "know", title: "Who countersigns the refund webhook's change form?", need: "Who on the team countersigns it, and whether it can be this week.", why: "The Ask waits on the countersignature.", known: [], checkedOpen: true }));
    expect(filed).toMatchObject({ filed: expect.stringMatching(/-/), next: `${b.ask.ref} waits on ${filed.filed} now. End your turn.` });
    const request = (await getRequest((await getTodo(filed.filed))!.id))!;
    expect(request.request.teamId).toBe(b.team.id);
    expect((await needsOf(b.ask.id)).needs.map((n) => n.ref)).toEqual([filed.filed]);
    expect((await needsOf(b.work.id)).needs.map((n) => n.ref)).not.toContain(filed.filed);
    expect(await stateOf(b.ask)).toMatchObject({ state: "blocked", block: { request: { id: request.id, ref: filed.filed } }, writing: null });
    // One attempt: the session writes nothing more.
    expect(await fileForAsk(started[0], { kind: "know", title: "x", need: "x", why: "x", known: [], checkedOpen: true })).toBe(NO_FILING);
  });

  it("gives the judge's reason where it refuses, and files nothing", async () => {
    const b = await acme();
    const { start, started } = filer(b.client.id);
    await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, words: "Ask them to email their architect." }, presser(b, b.jo), start);
    const said = JSON.parse(await fileForAsk(started[0], { kind: "have_done", title: "Email our architect", need: "Email our architect about the change form.", why: "x", known: [], checkedOpen: true }));
    expect(said).toEqual({
      filed: false,
      refused: "Means: it asks the team to email someone rather than saying what the work needs.",
      next: `afk's judge refused it, so nothing was filed, and ${b.ask.ref}'s box gives the reason to the person, who changes their words. Don't try again: end your turn.`,
    });
    expect(await stateOf(b.ask)).toMatchObject({ state: "blocked", block: { request: null, failed: { refused: "Means: it asks the team to email someone rather than saying what the work needs." } }, writing: null });
    expect((await needsOf(b.ask.id)).needs).toEqual([]);
    expect(await fileForAsk(started[0], { kind: "know", title: "x", need: "x", why: "x", known: [], checkedOpen: true })).toBe(NO_FILING);
  });

  it("hands the session the team's open requests to read first, and has it put right any other refusal and call again", async () => {
    const b = await acme();
    const { start, started } = filer(b.client.id);
    await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, words: "Who countersigns the change form?" }, presser(b, b.jo), start);
    const input = { kind: "know" as const, title: "Who countersigns the change form?", need: "Who countersigns it.", why: "The Ask waits on it.", known: [] };
    const open = JSON.parse(await fileForAsk(started[0], input));
    expect(open).toMatchObject({ filed: false, team: b.team.name, open: [expect.objectContaining({ ref: b.open.ref })] });
    expect(open.next).toBe(`Nothing was filed: ${b.team.name} has open requests. Where one asks what the words need, call again with \`join\` naming it; otherwise call again with \`checked_open: true\`.`);
    const wrong = JSON.parse(await fileForAsk(started[0], { ...input, join: "ACME-0" }));
    expect(wrong).toEqual({ filed: false, refused: `ACME-0 is not an open request of ${b.team.name}'s: its open ones are ${b.open.ref}`, next: "Put right what it names and call again." });
    // Neither ends the writing: the session calls again.
    expect(await stateOf(b.ask)).toMatchObject({ writing: { sessionId: started[0] } });
  });

  it("says afk couldn't write it where its session ends without filing, at its turn's end or by any other end", async () => {
    const b = await acme();
    const { start, started } = filer(b.client.id);
    await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, words: "Who signs it?" }, presser(b, b.jo), start);
    await filingSessionEnded(started[0]);
    expect(await stateOf(b.ask)).toMatchObject({ block: { failed: { refused: null } }, writing: null });
    // A writing whose session ended some other way reads the same, without the read writing it.
    const again = filer(b.client.id);
    await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, words: "Who signs it, then?" }, presser(b, b.jo), again.start);
    await recordSessionStatus(again.started[0], "ended");
    expect(await paneState(b.ask)).toMatchObject({ block: { failed: { refused: null } }, writing: null });
    expect((await stateOf(b.ask))?.writing?.sessionId).toBe(again.started[0]);
  });

  it("reads a start that never came up as afk couldn't write it", async () => {
    const b = await acme();
    const state = await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, words: "Who signs it?" }, presser(b, b.jo), noFiler);
    expect(state).toMatchObject({ state: "blocked", block: { failed: { refused: null } }, writing: null });
  });

  it("lets a set-back while afk writes change only the state: the filing finishes, and the Ask still needs it", async () => {
    const b = await acme();
    const { start, started } = filer(b.client.id);
    await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, words: "Who signs it?" }, presser(b, b.jo), start);
    expect(await pressState(b.ask, { set: "on_it" }, presser(b, b.jo), noFiler)).toMatchObject({ state: "on_it", block: null, writing: { sessionId: started[0] } });
    const filed = JSON.parse(await fileForAsk(started[0], { kind: "know", title: "Who countersigns the change form?", need: "Who countersigns it.", why: "The Ask waits on it.", known: [], checkedOpen: true }));
    expect(filed.filed).toBeTruthy();
    expect(await stateOf(b.ask)).toMatchObject({ state: "on_it", block: null, writing: null });
    expect((await needsOf(b.ask.id)).needs.map((n) => n.ref)).toEqual([filed.filed]);
    // Its answer lifts nothing, since the Ask no longer waits on it.
    await closeRequest((await getRequest((await getTodo(filed.filed))!.id))!, { how: "answered", reason: null, by: { name: "Jo Bell" } }, { actor: BY_PLATFORM, closedBy: "platform" });
    expect(await stateOf(b.ask)).toMatchObject({ state: "on_it", told: null });
  });

  it("lifts to On it once the request it waits on is answered, telling whoever set it, and not on a no", async () => {
    const b = await acme();
    await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, request: b.open.id }, presser(b, b.jo), noFiler);
    await closeRequest((await getRequest(b.open.id))!, { how: "answered", reason: null, by: { name: "Jo Bell" } }, { actor: BY_PLATFORM, closedBy: "platform" });
    expect(await stateOf(b.ask)).toMatchObject({ state: "on_it", by: b.jo, block: null, told: { why: { by: "answer", request: b.open.ref } } });
  });

  it("moves the block onto the request a tidy kept, where it merges the one the Ask waits on", async () => {
    const b = await acme();
    await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, request: b.open.id }, presser(b, b.jo), noFiler);
    const kept = { id: "kept-id", ref: "ACME-1", productId: b.shop.id };
    await closeRequest((await getRequest(b.open.id))!, { how: "merged", reason: null, by: { name: "afk" }, merged: { into: kept, tidiedFor: new Date().toISOString() } }, { actor: BY_PLATFORM, closedBy: "platform" });
    expect(await stateOf(b.ask)).toMatchObject({ state: "blocked", block: { on: "team", request: { id: "kept-id", ref: "ACME-1" } }, told: null });
  });

  // A team an Admin removes while the press runs (AFK-14504): `teamOf` has read it, and the removal commits before the block's write.
  it("refuses a block on a team removed since the press read it, writing nothing, and its filing's claim fails", async () => {
    const b = await acme();
    const team = await createTeam({ clientId: b.client.id, name: `Ledger ${tag()}`, people: [], holderPersonId: null, productIds: [], by: b.ada });
    const claimed: boolean[] = [];
    const start: StartFiler = async (_f, claim) => {
      expect(await removeTeam(team.id)).toBe(true);
      const s = await createSession("client", b.client.id, "File a request", "conversation", null);
      claimed.push(await claim(s.id));
      return null;
    };
    expect(await refusal(pressState(b.ask, { set: "blocked", on: "team", team: team.id, words: "Who signs it?" }, presser(b, b.jo), start))).toEqual({ status: 404, words: "That team isn't one of this client's." });
    expect(claimed).toEqual([false]);
    expect(await stateOf(b.ask)).toBeNull();
  });

  it("keeps a team an open Ask is blocked on from being removed, naming the Ask, until it stands elsewhere or closes", async () => {
    const b = await acme();
    const team = await createTeam({ clientId: b.client.id, name: `Ledger ${tag()}`, people: [], holderPersonId: null, productIds: [], by: b.ada });
    await pressState(b.ask, { set: "blocked", on: "team", team: team.id, words: "Who signs it?" }, presser(b, b.jo), noFiler);
    const refused = await removeTeam(team.id).catch((e: Error) => e);
    expect(refused).toBeInstanceOf(TeamRefused);
    expect((refused as Error).message).toBe(`This team blocks open Ask: ${b.ask.ref} ${b.ask.title}. Change where it stands first.`);
    expect(await getTeam(team.id)).not.toBeNull();
    await pressState(b.ask, { set: "on_it" }, presser(b, b.jo), noFiler);
    expect(await removeTeam(team.id)).toBe(true);
    // A closed Ask's block holds no team.
    const later = await createTeam({ clientId: b.client.id, name: `Treasury ${tag()}`, people: [], holderPersonId: null, productIds: [], by: b.ada });
    await pressState(b.ask, { set: "blocked", on: "team", team: later.id, words: "Who signs it?" }, presser(b, b.jo), noFiler);
    await setTodoState(BY_PLATFORM, b.ask.id, "closed", "wont_do");
    expect(await stateOf(b.ask)).toMatchObject({ block: { team: { id: later.id } } });
    expect(await removeTeam(later.id)).toBe(true);
  });

  it("stays blocked on the team where the team says no", async () => {
    const b = await acme();
    await pressState(b.ask, { set: "blocked", on: "team", team: b.team.id, request: b.open.id }, presser(b, b.jo), noFiler);
    await closeRequest((await getRequest(b.open.id))!, { how: "no", reason: "Not this quarter", by: { name: "Jo Bell" } }, { actor: BY_PLATFORM, closedBy: "platform" }, { doOnTodo: async () => true });
    expect(await stateOf(b.ask)).toMatchObject({ state: "blocked", block: { on: "team", request: { id: b.open.id } } });
  });
});

describe("the Ask's Inbox item (AFK-14300)", () => {
  const itemOf = async (key: string) => (await readInbox()).items.find((i) => i.key === key)!;

  it("reaches the person it is blocked on in their Yours, and stays with whoever it waits on", async () => {
    const b = await acme();
    await setOwnerOfTodo(b.ask.id, b.jo, { how: "reassigned", by: b.jo });
    await pressState(b.ask, { set: "blocked", on: "person", person: b.ana.id, why: "Only Ana holds the merchant login." }, presser(b, b.jo), noFiler);
    const item = await itemOf(`ask:${b.ask.id}`);
    expect({ person: item.ask?.person, blockedOn: item.to?.blockedOn, reaches: item.to?.people.includes(b.ana.id), waitsOn: item.to?.who?.some((p) => p.id === b.ana.id) }).toMatchObject({
      person: { state: "blocked", block: { person: b.ana } },
      blockedOn: { id: b.ana.id, by: "Jo Bell" },
      reaches: true,
      waitsOn: false,
    });
    expect(placeOf(item, b.ana.id)).toMatchObject({ place: "yours", why: "Blocked on you · Jo Bell's Ask" });
    // Jo, who owns it, still reads it in Yours: Ana beside her doesn't make it Unclaimed.
    expect(placeOf(item, b.jo.id)).toMatchObject({ place: "yours", why: `Waiting on you · you own ${b.ask.ref}` });
  });

  it("reads anew, with why, once afk tells whoever set it, and not on a set-back by hand", async () => {
    const b = await acme();
    const before = (await itemOf(`ask:${b.ask.id}`)).at;
    await pressState(b.ask, { set: "blocked", on: "person", person: b.ana.id, why: "Only Ana holds it." }, presser(b, b.jo), noFiler);
    await pressState(b.ask, { set: "on_it" }, presser(b, b.jo), noFiler);
    expect((await itemOf(`ask:${b.ask.id}`)).at).toBe(before);
    await pressState(b.ask, { set: "blocked", on: "person", person: b.ana.id, why: "Only Ana holds it." }, presser(b, b.ana.id === b.jo.id ? b.ana : b.jo), noFiler);
    const told = await pressState(b.ask, { set: "done_my_part" }, presser(b, b.ana), noFiler);
    const item = await itemOf(`ask:${b.ask.id}`);
    expect([item.at, item.at > before, itemPush(item).body]).toEqual([told!.told!.at, true, `${b.ask.title}: On it · Ana Ruiz did their part`]);
  });
});

describe("the press's route (AFK-14300)", () => {
  const patch = (id: string, person: unknown, personId?: string) =>
    patchTodo(new Request("http://x", { method: "PATCH", body: JSON.stringify({ person }), headers: personId ? { [PERSON_HEADER]: `person:${personId}` } : {} }), { params: Promise.resolve({ id }) });

  it("takes a person's press, answering the state it wrote, and refuses anything but a person", async () => {
    const b = await acme();
    const res = await patch(b.ask.id, { set: "on_it" }, b.jo.id);
    expect([res.status, (await res.json()).person]).toEqual([200, expect.objectContaining({ state: "on_it", by: { id: b.jo.id, name: "Jo Bell" } })]);
    const blocked = await patch(b.ask.id, { set: "blocked", on: "person", person: b.ana.id, why: "Only Ana holds it." }, b.jo.id);
    expect((await blocked.json()).person).toMatchObject({ block: { person: { id: b.ana.id, name: "Ana Ruiz" } } });
    expect((await patch(b.ask.id, { set: "on_it" })).status).toBe(403);
    const bad = await patch(b.ask.id, { set: "blocked", on: "person", person: b.ana.id }, b.jo.id);
    expect([bad.status, (await bad.json()).error]).toEqual([400, "Say why it is blocked on them: it goes to them word for word."]);
  });

  it("lets a Guest an Ask reaches set On it, and nothing else of where they stand", async () => {
    const b = await acme();
    const maria = await person(`maria-${tag()}`, "Maria Costa");
    await grantRole({ personId: maria.id, scope: { kind: "client", id: b.client.id }, role: "guest", by: b.ada });
    const on = await patch(b.ask.id, { set: "on_it" }, maria.id);
    expect([on.status, (await on.json()).person?.by?.id]).toEqual([200, maria.id]);
    const blocked = await patch(b.ask.id, { set: "blocked", on: "person", person: b.jo.id, why: "x" }, maria.id);
    expect([blocked.status, (await blocked.json()).error]).toEqual([403, "As a Guest you press Done on an Ask assigned to you, set it On it, or press Can't do this…: its Admins do the rest."]);
  });
});

