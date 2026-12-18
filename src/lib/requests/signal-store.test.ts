import { describe, expect, it } from "vitest";

/**
 * Where a request stands, read from the store (AFK-14299): the chain of a
 * Do parked on one, the request rows under Needs with a tracker request's
 * issue, the teams the briefing names at a product and at a client, and
 * `read_teams`.
 */
const { createClient, updateClient } = await import("../store/bound/clients");
const { createProduct, getTodo, patchTodoIssue, setTodoOnActivity, setTodoWait } = await import("../store/bound/products");
const { createTodo, fileHold } = await import("../store/bound/todo-writes");
const { createTeam, setRequestLinked, teamOfProduct } = await import("../store/bound/teams");
const { addIssueReplies } = await import("../store/bound/upstream");
const { signInPerson } = await import("../store/bound/people");
const { createSession } = await import("../store/bound/sessions");
const { BY_HUMAN, BY_PLATFORM } = await import("../domain/todos");
const { answerRequest, raiseRequests } = await import("./team-press");
const { waitChainsFor, withRequests, columnFor } = await import("../activity");
const { countStatements } = await import("../store/connection");
const { todoNeedsFor, todoPaneFor } = await import("../todo-maps");
const { needList } = await import("../ref-sight");
const { teamsBriefing, teamsWaitedOn } = await import("./teams-feed");
const { readTeamsTool } = await import("../tools/teams-read");
import type { TodoRequest } from "../domain/requests";
import type { Sight } from "../sight";

const tag = () => Math.random().toString(36).slice(2, 8);
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

/**
 * Acme: a shop and a site, Payments platform held by Jo and Identity held
 * by nobody; the shop's refunds work needs a request to each, the site's
 * banner needs only Payments platform's.
 */
async function board() {
  const acme = await createClient(`Acme ${tag()}`);
  const shop = await createProduct(`Shop ${tag()}`, { clientId: acme.id });
  const site = await createProduct(`Site ${tag()}`, { clientId: acme.id });
  const jo = await signInPerson({ issuer: "https://idp.example", subject: `jo-${tag()}`, name: "Jo Bell" });
  const team = await createTeam({ clientId: acme.id, name: "Payments platform", people: [], holderPersonId: jo.id, productIds: [], by: null });
  const identity = await createTeam({ clientId: acme.id, name: "Identity", people: [], holderPersonId: null, productIds: [], by: null });
  const refunds = await createTodo(shop.id, "Take refunds after 30 days as store credit", BY_HUMAN, "");
  const banner = await createTodo(site.id, "Show the refund window on the site", BY_HUMAN, "");
  const file = async (title: string, productId: string, teamId: string, forRefs: string[]) =>
    (
      await fileHold({
        productId,
        hold: "request",
        title,
        body: "",
        action: null,
        check: null,
        request: { teamId, kind: "know", need: title, why: "The work needs it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null } satisfies TodoRequest,
        filedBy: { creator: "agent", sessionId: null },
        forTodos: forRefs,
      })
    ).hold;
  const split = await file("Can one refund be split across two cards?", shop.id, team.id, [refunds.ref]);
  const version = await file("Which refund API version stays after March?", site.id, team.id, [banner.ref]);
  const sso = await file("Which group should shop staff sign in through?", shop.id, identity.id, [refunds.ref]);
  return { acme, shop, site, jo, team, identity, refunds, banner, split, version, sso };
}

describe("a Do parked on a request (AFK-14299)", () => {
  it("stands in Waiting on people, its chain carrying where the request stands", async () => {
    const b = await board();
    await setTodoOnActivity(BY_PLATFORM, b.refunds.id, true);
    await setTodoWait(BY_PLATFORM, b.refunds.id, { on: { kind: "todo", todoId: b.split.id, ref: b.split.ref }, why: "parked" });
    const parked = (await getTodo(b.refunds.id))!;
    // The walk names the request it ends at and reads nothing of where it stands.
    const walked = (await waitChainsFor([parked])).get(parked.id)!;
    expect(columnFor(parked, null, walked)).toBe("needs_you");
    expect(walked.behind).toMatchObject({ act: "request", ref: b.split.ref, requestId: b.split.id });
    expect(walked.behind?.request).toBeUndefined();
    // A surface that words it reads where it stands once, for every chain: the requests, their raises and answers, and their teams' names and holders.
    const read = await countStatements(() => withRequests(new Map([[parked.id, walked]])));
    expect(read.count).toBe(3);
    let chain = read.value.get(parked.id)!;
    expect(chain.behind).toMatchObject({ act: "request", ref: b.split.ref, request: { place: "not_raised", team: "Payments platform", holder: { name: "Jo Bell" } } });
    await raiseRequests(b.team.id, { requests: [b.split.id], at: ago(2), how: "teams" }, b.jo);
    chain = (await withRequests(await waitChainsFor([parked]))).get(parked.id)!;
    expect(chain.behind?.request).toMatchObject({ place: "raised", stalled: false });
  });

  it("carries no request where the chain ends at any other act", async () => {
    const b = await board();
    const other = await createTodo(b.shop.id, "Another", BY_HUMAN, "");
    await setTodoOnActivity(BY_PLATFORM, other.id, true);
    await setTodoWait(BY_PLATFORM, other.id, { on: { kind: "card" }, why: "parked" });
    await setTodoOnActivity(BY_PLATFORM, b.banner.id, true);
    await setTodoWait(BY_PLATFORM, b.banner.id, { on: { kind: "todo", todoId: other.id, ref: other.ref }, why: "parked" });
    const chain = (await waitChainsFor([(await getTodo(b.banner.id))!])).get(b.banner.id)!;
    expect([chain.behind?.act, chain.behind?.requestId]).toEqual(["card", undefined]);
    // Nothing ends at a request, so withRequests reads nothing.
    expect((await countStatements(() => withRequests(new Map([[b.banner.id, chain]])))).count).toBe(0);
  });
});

describe("a request under Needs (AFK-14299)", () => {
  it("says where each stands, and a tracker request carries its linked todo's issue and replies", async () => {
    const b = await board();
    await raiseRequests(b.team.id, { requests: [b.split.id], at: ago(12), how: "teams" }, b.jo);
    const issue = { key: "PAY-1482", url: "https://tracker.example/PAY-1482", connectionId: "conn-1", tool: "jira", place: "tracker.example/PAY", restricted: false, forRef: null };
    const linked = (await fileHold({ productId: b.site.id, hold: "issue", title: "Allow the staging callback URL", body: "", action: null, check: null, issue, filedBy: BY_HUMAN, forTodos: [] })).hold;
    await setRequestLinked(b.sso.id, linked.id);
    await addIssueReplies(linked.id, [{ author: "hannah", body: "Looking at it.", at: ago(1), byAfk: false, forRef: null }]);
    // A list's needs read nothing of where a request stands; a pane's read it.
    const listed = (await todoNeedsFor([(await getTodo(b.refunds.id))!]))[b.refunds.ref].needs;
    expect(listed.some((n) => n.request || n.issue)).toBe(false);
    const needs = (await todoNeedsFor([(await getTodo(b.refunds.id))!], { requests: true }))[b.refunds.ref].needs;
    // The todo's pane is one: its Needs rows say where each request stands.
    expect((await todoPaneFor((await getTodo(b.refunds.id))!)).needs.needs.find((n) => n.id === b.split.id)?.request?.place).toBe("raised");
    const split = needs.find((n) => n.id === b.split.id)!;
    const sso = needs.find((n) => n.id === b.sso.id)!;
    expect(split.request).toMatchObject({ place: "raised", stalled: true });
    expect(split.issue).toBeUndefined();
    // Filing it in their tracker raised it.
    expect(sso.request).toMatchObject({ place: "raised", team: "Identity", holder: null });
    expect(sso.issue).toMatchObject({ key: "PAY-1482", url: "https://tracker.example/PAY-1482", replies: [{ author: "hannah", body: "Looking at it." }] });
    expect([sso.issueProductId, sso.issueProductName]).toEqual([b.site.id, b.site.name]);
    expect("issueOf" in sso).toBe(false);
    // A reader of the shop who can't read the site keeps the request, not the issue.
    const shopOnly: Sight = { all: null, clients: {}, products: { [b.shop.id]: "member" } };
    const cut = needList(needs, shopOnly).find((n) => n.id === b.sso.id)!;
    expect([cut.request?.place, cut.issue, cut.issueProductId, cut.issueProductName]).toEqual(["raised", undefined, undefined, undefined]);
    // One who can't read the shop reads neither.
    const siteOnly: Sight = { all: null, clients: {}, products: { [b.site.id]: "member" } };
    const hidden = needList(needs, siteOnly).find((n) => n.hidden && !n.request && !n.issue);
    expect(hidden).toBeTruthy();
    expect(needList(needs, siteOnly).some((n) => n.request || n.issue)).toBe(false);
  });

  it("keeps a restricted issue's replies off the row, as a linked need does", async () => {
    const b = await board();
    const issue = { key: "SEC-9", url: "https://tracker.example/SEC-9", connectionId: "conn-1", tool: "jira", place: "tracker.example/SEC", restricted: true, forRef: null };
    const linked = (await fileHold({ productId: b.shop.id, hold: "issue", title: "A restricted one", body: "", action: null, check: null, issue, filedBy: BY_HUMAN, forTodos: [] })).hold;
    await setRequestLinked(b.split.id, linked.id);
    await addIssueReplies(linked.id, [{ author: "sec", body: "Private.", at: ago(1), byAfk: false, forRef: null }]);
    const split = (await todoNeedsFor([(await getTodo(b.refunds.id))!], { requests: true }))[b.refunds.ref].needs.find((n) => n.id === b.split.id)!;
    expect(split.issue).toMatchObject({ key: "SEC-9", url: null, restricted: true, replies: [] });
  });
});

describe("the teams the briefing names (AFK-14299)", () => {
  it("names at a product only the teams its work waits on, and at a client every team with an open request", async () => {
    const b = await board();
    await raiseRequests(b.team.id, { requests: [b.version.id], at: ago(12), how: "teams" }, b.jo);
    expect((await teamsWaitedOn({ productId: b.site.id, clientId: b.acme.id })).map((t) => [t.name, t.requests.map((r) => r.stored.ref)])).toEqual([["Payments platform", [b.version.ref]]]);
    expect((await teamsWaitedOn({ productId: b.shop.id, clientId: b.acme.id })).map((t) => [t.name, t.requests.map((r) => r.signal.place)])).toEqual([
      ["Identity", ["not_raised"]],
      ["Payments platform", ["not_raised"]],
    ]);
    expect(await teamsBriefing({ productId: b.site.id, clientId: b.acme.id })).toEqual([
      "Teams this product's work waits on: Payments platform, 1 open request (1 raised, oldest 12 days with no answer), never heard from.",
    ]);
    const client = await teamsBriefing({ clientId: b.acme.id });
    expect(client[0]).toBe("Teams of this client with an open request, one line each:");
    expect(client.slice(1)).toEqual([
      "- Identity, 1 open request (1 not raised, oldest today), never heard from.",
      "- Payments platform, 2 open requests (1 not raised, oldest today; 1 raised, oldest 12 days with no answer), never heard from.",
    ]);
  });

  it("counts a team's open linked issues beside its requests, and gives a team with only an issue a line (AFK-14442)", async () => {
    const b = await board();
    // Billing runs billing-api, an unmanaged product; afk filed BIL-7 in its tracker for the shop's refunds work, and BIL-8 for nothing of the site's.
    const billingApi = await createProduct(`billing-api ${tag()}`, { clientId: b.acme.id, managed: false });
    const billing = (await teamOfProduct(billingApi.id))!;
    const issue = (key: string) => ({ key, url: `https://tracker.example/browse/${key}`, connectionId: "conn-1", tool: "jira", place: "tracker.example/BIL", restricted: false, forRef: null });
    const linked = async (title: string, key: string, forTodos: string[]) => (await fileHold({ productId: billingApi.id, hold: "issue", title, body: "", action: null, check: null, issue: issue(key), filedBy: BY_HUMAN, forTodos })).hold;
    const bil7 = await linked("Allow a refund past 30 days", "BIL-7", [b.refunds.ref]);
    // BIL-8 went by the tracker's confidential route, so its url is never sent.
    const bil8 = (await fileHold({ productId: billingApi.id, hold: "issue", title: "Rename the invoice field", body: "", action: null, check: null, issue: { ...issue("BIL-8"), restricted: true }, filedBy: BY_HUMAN, forTodos: [] })).hold;
    await patchTodoIssue(bil7.id, { raw: "In Progress", movedAt: ago(1) });
    // A request filed in payments-api's tracker shows once, as that request, never as its team's issue too.
    const paymentsApi = await createProduct(`payments-api ${tag()}`, { clientId: b.acme.id, managed: false });
    const raisedThere = (await fileHold({ productId: paymentsApi.id, hold: "issue", title: "Which group signs in?", body: "", action: null, check: null, issue: issue("PAY-3"), filedBy: BY_HUMAN, forTodos: [b.refunds.ref] })).hold;
    await setRequestLinked(b.split.id, raisedThere.id);
    // Another client's team with an open issue is never this client's.
    const globex = await createClient(`Globex ${tag()}`);
    const theirs = await createProduct(`ledger ${tag()}`, { clientId: globex.id, managed: false });
    await fileHold({ productId: theirs.id, hold: "issue", title: "Not Acme's", body: "", action: null, check: null, issue: issue("LED-1"), filedBy: BY_HUMAN, forTodos: [] });
    // The site's work waits on no issue, so its line still names Payments platform alone.
    expect(await teamsBriefing({ productId: b.site.id, clientId: b.acme.id })).toEqual([
      "Teams this product's work waits on: Payments platform, 1 open request (1 not raised, oldest today), never heard from.",
    ]);
    const shop = await teamsBriefing({ productId: b.shop.id, clientId: b.acme.id });
    expect(shop.slice(1)).toEqual([
      `- ${billing.name}, 1 open request (1 issue in their tracker, oldest today), never heard from.`,
      "- Identity, 1 open request (1 not raised, oldest today), never heard from.",
      "- Payments platform, 1 open request (1 raised, oldest today with no answer), never heard from.",
    ]);
    const client = await teamsBriefing({ clientId: b.acme.id });
    expect(client.slice(1)).toContain(`- ${billing.name}, 2 open requests (2 issues in their tracker, oldest today), never heard from.`);
    const paymentsApiTeam = (await teamOfProduct(paymentsApi.id))!.name;
    expect(client.some((l) => l.includes(paymentsApiTeam))).toBe(false);
    const globexTeam = (await teamOfProduct(theirs.id))!.name;
    expect(client.some((l) => l.includes(globexTeam))).toBe(false);
    // read_teams gives each issue with its key, tracker, state and when it moved, and the work waiting on it.
    const session = await createSession("todo", b.refunds.id, "Do", "do");
    const read = JSON.parse((await readTeamsTool(session.id, b.shop.id).run({} as never)) as string);
    const issues = read.teams.find((t: { team: string }) => t.team === billing.name).issues;
    expect(issues).toEqual([
      expect.objectContaining({ ref: bil7.ref, key: "BIL-7", tracker: "Jira", url: "https://tracker.example/browse/BIL-7", state: "In Progress", movedAt: expect.any(String), filedAt: expect.any(String), waiting: [{ ref: b.refunds.ref, title: b.refunds.title, product: b.shop.name }] }),
      expect.objectContaining({ ref: bil8.ref, key: "BIL-8", restricted: true, waiting: [] }),
    ]);
    expect([issues[1].url, issues[1].state, issues[1].movedAt]).toEqual([undefined, undefined, undefined]);
    // A session that can't read billing-api counts its issues, never naming them.
    await updateClient(b.acme.id, { productsApart: true });
    const apart = JSON.parse((await readTeamsTool(session.id, b.shop.id).run({} as never)) as string).teams.find((t: { team: string }) => t.team === billing.name);
    expect([apart.issues, apart.issuesElsewhere]).toEqual([[], 2]);
    expect(JSON.stringify(apart)).not.toContain("BIL-7");
  });

  it("names none where nothing is open", async () => {
    const lone = await createProduct(`Lone ${tag()}`, { clientId: (await createClient(`Lone ${tag()}`)).id });
    expect(await teamsBriefing({ productId: lone.id, clientId: lone.clientId })).toEqual([]);
  });
});

describe("read_teams (AFK-14299)", () => {
  it("gives each request with its position and dates, and the waiting work, to a session of the client", async () => {
    const b = await board();
    await raiseRequests(b.team.id, { requests: [b.split.id], at: ago(3), how: "meeting" }, b.jo);
    const session = await createSession("todo", b.refunds.id, "Do", "do");
    const run = async (sessionId: string | null, args: object) => JSON.parse((await readTeamsTool(sessionId, sessionId ? b.shop.id : undefined).run(args as never)) as string);
    const read = await run(session.id, {});
    const payments = read.teams.find((t: { team: string }) => t.team === "Payments platform");
    expect(payments).toMatchObject({ holder: "Jo Bell", lastHeardFrom: { how: "at a meeting" } });
    expect(payments.requests.map((r: { ref: string; position: string; waiting: { ref: string }[] }) => [r.ref, r.position, r.waiting.map((w) => w.ref)])).toEqual([
      [b.split.ref, "Raised 3 days ago, no answer", [b.refunds.ref]],
      [b.version.ref, "Not raised · today", [b.banner.ref]],
    ]);
    // Each raise with when and how it came: the description promises them.
    expect(payments.requests[0].raises).toEqual([{ at: expect.any(String), how: "at a meeting" }]);
    expect(payments.requests[1].raises).toBeUndefined();
    // An answer in part, with when and how it came, how far it answers and who gave it.
    await answerRequest(b.team.id, { request: b.split.id, words: "Not yet.", saidBy: "Hannah Webb", at: ago(1), how: "email", fullness: "part" }, b.jo, { doOnTodo: async () => true });
    const answered = (await run(session.id, {})).teams.find((t: { team: string }) => t.team === "Payments platform").requests[0];
    expect([answered.position, answered.answers]).toEqual(["Raised 3 days ago, answered in part", [{ at: expect.any(String), how: "by email", answers: "in part", by: "Hannah Webb" }]]);
    expect(payments.conversations).toEqual([expect.objectContaining({ how: "at a meeting", gave: [{ raised: b.split.title }] })]);
    expect(payments.conversations[0].notes).toBeUndefined();
    // One team by name, and a name the client lacks refused.
    const one = await run(session.id, { team: "identity" });
    expect(one.teams.map((t: { team: string }) => t.team)).toEqual(["Identity"]);
    await expect(run(session.id, { team: "Nobody" })).rejects.toThrow('no team "Nobody" at this client');
    // A client that keeps its products apart: the shop's session counts the site's request and work, never naming them.
    await updateClient(b.acme.id, { productsApart: true });
    const apart = (await run(session.id, {})).teams.find((t: { team: string }) => t.team === "Payments platform");
    expect([apart.requests.map((r: { ref: string }) => r.ref), apart.requestsElsewhere]).toEqual([[b.split.ref], 1]);
    expect(JSON.stringify(apart)).not.toContain(b.banner.ref);
    await expect(run(null, {})).rejects.toThrow("only a session calls it");
  });
});
