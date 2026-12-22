import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Requests (AFK-14295), end to end on the store and the tracker's test
 * adapter: a session files a request to a team through `file_request` and
 * its judge, the work it is for waits on it, the team's open requests come
 * back first, a second session's work joins an open one, and the request
 * closes done on an answer, won't do on the team's no (waking the Do on
 * each waiting work), and by itself once no open work needs it. On the
 * tracker route it goes into the unmanaged product's tracker as a linked
 * issue does, and moves with that issue through the real issue sweep.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-requests-"));
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

// Both judges' model calls, played. The request judge refuses a request that asks the team to be emailed, as the
// rubric's Means does, and the upstream judge allows every write.
const judged: string[] = [];
// Run while the request judge reads, as another request's write would land in that wait (AFK-14415).
const duringJudge: { run: (() => Promise<void>) | null } = { run: null };
vi.mock("../session-pick", () => ({ ownCallAccount: async () => ({ id: "judge-account", provider: "scripted" }) }));
vi.mock("./judge", async (orig) => ({
  ...(await orig<typeof import("./judge")>()),
  requestJudgeOn: () => async (prompt: string) => {
    judged.push(prompt);
    await duringJudge.run?.();
    return /email/i.test(prompt.slice(prompt.indexOf("<<<REQUEST"), prompt.indexOf("REQUEST>>>")))
      ? "Means: it asks someone to email the team rather than saying what the work needs.\nVERDICT: REFUSE"
      : "It states a need only this team gives.\nVERDICT: ALLOW";
  },
}));
vi.mock("../upstream/judge", async (orig) => ({
  ...(await orig<typeof import("../upstream/judge")>()),
  upstreamJudgeOn: () => async () => "What is worth filing: a change the work needs.\nVERDICT: ALLOW",
}));

// The Do on a todo, as close_todo's and a person's closings tell it: recorded, never reached.
const doTells = vi.hoisted(() => [] as { todoId: string; text: string }[]);
vi.mock("../session-tells", async (orig) => {
  const real = await orig<typeof import("../session-tells")>();
  return { ...real, sessionTells: { ...real.sessionTells, tellDoOnTodo: async (todoId: string, text: unknown) => (doTells.push({ todoId, text: String(text) }), true) } };
});

const { createClient } = await import("../store/bound/clients");
const { createProduct, getTodo, listOpenTodosForProduct, setTodoOnActivity, setTodoWait } = await import("../store/bound/products");
const { createSession } = await import("../store/bound/sessions");
const { createTodo, setTodoState } = await import("../store/bound/todo-writes");
const { needsOf, setTodoNeeds } = await import("../store/bound/needs");
const { listDecisions } = await import("../store/bound/audit");
const { listConnections } = await import("../store/bound/connections");
const { createTeam, getRequest, listTeams, removeTeam, tieTeamProducts } = await import("../store/bound/teams");
const { signInPerson } = await import("../store/bound/people");
const { connect } = await import("../connections/connect");
const { playedAt, playTeam, resetTestConnections } = await import("../connections/test-adapter");
const { fileFirstDraft, settlePendingAmendment } = await import("../amendments");
const { createProductWithWorkspace } = await import("../product-workspace");
const { productTools } = await import("../harness-mcp");
const { holdRefusal } = await import("../holds");
const { heldBy } = await import("../needs");
const { BY_HUMAN, BY_PLATFORM } = await import("../domain/todos");
const { followConnection } = await import("../upstream/follow");
const { getProduct } = await import("../store/bound/products");
const { closeRequest, closeUnneededRequests, reopenRequest } = await import("./close");
const { requestViewFor } = await import("./view");
const { requestNotWantedMessage } = await import("../wakes");
const { PATCH: patchTodo } = await import("@/app/api/todos/[id]/route");
const { POST: bulkTodos } = await import("@/app/api/todos/bulk/route");
const { PERSON_HEADER } = await import("@/lib/sign-in");
import type { HarnessTool, TextTool } from "../harness-tool";
import type { PlatformText } from "../platform-text";

const tag = () => Math.random().toString(36).slice(2, 8);

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}
const call = async (tools: HarnessTool[], name: string, args: object) => String(await tool(tools, name).run(args as never));

const JIRA = "example.atlassian.net/PAY";

const AGREEMENT = `# Working agreement: Payments API

## Terms

\`\`\`working-agreement
tracker:
  issue_type: Task
  required:
    components: [api]
  labels: [afk]
  confidential: restricted
roles:
  architect: on
  security_lead: off
volume:
  open_at_once: 5
  new_per_week: 3
stop:
  label: afk-pause
\`\`\`

## Who they are and how they work

The Payments team runs the API every checkout calls.

## What is worth filing

- A change the checkout needs in the spec.

## What not to file

- Refactoring suggestions.

## How they like issues written

- The endpoint first in the title.

## What they have asked of afk

- No @-mentions.
`;

/**
 * Acme: a managed shop with two pieces of work, each with a Do, and an
 * unmanaged payments API whose team, Payments platform, Jo Bell holds; with
 * `tracker`, the API has a Jira and an accepted Working agreement.
 */
async function board(o: { tracker?: boolean } = {}) {
  const acme = await createClient(`Acme ${tag()}`);
  const shop = await createProduct(`Shop ${tag()}`, { clientId: acme.id });
  const api = await createProductWithWorkspace(`Payments API ${tag()}`, { managed: false, clientId: acme.id });
  if (o.tracker) {
    await connect(api, { kind: "tracker", tool: "jira", place: JIRA, public: false, credential: { value: "service: afk-payments" }, lapsesAt: null });
    const { amendment } = await fileFirstDraft({ productId: api.id, document: "ops_manager", sessionId: null, content: AGREEMENT });
    await settlePendingAmendment(amendment.id, "accepted", null, { id: "p1", name: "Laurence" });
  }
  const jo = await signInPerson({ issuer: "https://idp.example", subject: `jo-${tag()}`, name: "Jo Bell" });
  // The API was given a team of its own name when it was made; this is the team the shop's work waits on.
  const made = (await listTeams(acme.id)).find((t) => t.products.some((p) => p.id === api.id))!;
  const { updateTeam, setTeamHolder } = await import("../store/bound/teams");
  await updateTeam(made.id, { name: "Payments platform", people: [{ name: "Dev Patel", role: "Tech lead" }] });
  await setTeamHolder(made.id, jo.id);
  const other = await createTeam({ clientId: acme.id, name: "Identity", people: [], holderPersonId: null, productIds: [], by: null });
  const refunds = await createTodo(shop.id, "Take refunds after 30 days as store credit", BY_HUMAN, "");
  const webhook = await createTodo(shop.id, "Move card refunds to the v3 refund API", BY_HUMAN, "");
  const first = await createSession("todo", refunds.id, "Do");
  const second = await createSession("todo", webhook.id, "Do");
  return { acme, shop, api, team: made, other, refunds, webhook, first, second, firstTools: await productTools(shop.id, first.id), secondTools: await productTools(shop.id, second.id) };
}

const REQUEST = {
  team: "Payments platform",
  kind: "know",
  title: "Can one refund be split across two cards?",
  need: "Whether the payments API can pay one refund back to two cards, when the order was paid with two.",
  why: "Refunds within 30 days go back to the cards that paid, and an order paid with two cards is refunded by hand today.",
  known: [{ line: "A refund names one payment.", source: "Refunds in the payments API's docs" }],
};

/** What each Do was told, recorded by the todo it is on. */
const told: { to: string; text: PlatformText }[] = [];
const requestTell = {
  doOnTodo: async (todoId: string, text: PlatformText) => {
    told.push({ to: todoId, text });
    return true;
  },
};

beforeEach(() => {
  resetTestConnections();
  judged.length = 0;
  duringJudge.run = null;
  told.length = 0;
});

describe("filing a request (AFK-14295)", () => {
  it("files a request as a hold on the shop's list, which the work it is for needs, judged, and in Audit", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.firstTools, "file_request", { ...REQUEST, for: [b.refunds.ref] }));
    expect(filed).toMatchObject({ filed: true, team: "Payments platform", unblocks: [b.refunds.ref] });
    expect(filed.next).toBe(`${filed.ref} waits for whoever holds the relationship with Payments platform to raise it; ${b.refunds.ref} waits on it now.`);
    const request = (await getTodo(filed.ref))!;
    expect(request).toMatchObject({ productId: b.shop.id, hold: "request", title: REQUEST.title, state: "open" });
    expect(request.body).toContain(`**What we need:** ${REQUEST.need}`);
    expect(request.body).toContain("- A refund names one payment. (from Refunds in the payments API's docs)");
    expect((await getRequest(request.id))!.request).toMatchObject({ teamId: b.team.id, kind: "know", known: REQUEST.known, linkedTodoId: null, closed: null });
    // The work waits on it, and no Do is ever started on it.
    expect(heldBy(b.refunds, (await needsOf(b.refunds.id)).needs).map((n) => n.ref)).toEqual([filed.ref]);
    expect(holdRefusal(request)).toMatch(/is a request — .* so no Do is started on it/);
    // The judge read the request, its team and the client's other teams.
    expect(judged[0]).toContain(`What we need: ${REQUEST.need}`);
    expect(judged[0]).toContain("Its people's roles: Tech lead");
    expect(judged[0]).toContain("- Identity, running none");
    expect((await listDecisions({ productId: b.shop.id, kind: "request" })).map((d) => [d.personName, d.what])).toEqual([
      [`the Do on ${b.refunds.ref}`, `Filed ${filed.ref} with Payments platform, for ${b.refunds.ref}`],
    ]);
  });

  it("hands back the team's open requests first, and a second session joins one rather than filing again", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.firstTools, "file_request", { ...REQUEST, for: [b.refunds.ref] }));
    judged.length = 0;
    const listed = JSON.parse(await call(b.secondTools, "file_request", { ...REQUEST, for: [b.webhook.ref] }));
    expect(listed).toMatchObject({ filed: false, team: "Payments platform", open: [{ ref: filed.ref, title: REQUEST.title, kind: "know", need: REQUEST.need }] });
    expect(listed.next).toBe("Nothing was filed: Payments platform has open requests. Where one asks what yours does, call again with `join` naming it; otherwise call again with `checked_open: true`.");
    const joined = JSON.parse(await call(b.secondTools, "file_request", { ...REQUEST, for: [b.webhook.ref], join: filed.ref }));
    expect(joined).toMatchObject({ filed: false, joined: filed.ref, unblocks: [b.webhook.ref] });
    expect(joined.next).toBe(`${b.webhook.ref} waits on ${filed.ref} now too; nothing new was filed.`);
    expect(judged).toEqual([]);
    expect(heldBy(b.webhook, (await needsOf(b.webhook.id)).needs).map((n) => n.ref)).toEqual([filed.ref]);
    // With checked_open it files a request of its own.
    const own = JSON.parse(await call(b.secondTools, "file_request", { ...REQUEST, title: "Which refund API version stays after March?", for: [b.webhook.ref], checked_open: true }));
    expect(own).toMatchObject({ filed: true });
    await expect(call(b.secondTools, "file_request", { ...REQUEST, for: [b.webhook.ref], join: "ACME-1" })).rejects.toThrow(/ACME-1 is not an open request of Payments platform's/);
  });

  it("refuses a team the client lacks, naming its teams and the person to ask", async () => {
    const b = await board();
    await expect(call(b.firstTools, "file_request", { ...REQUEST, team: "Billing", for: [b.refunds.ref] })).rejects.toThrow(
      /Billing is not a team of Acme .*, and afk files a request only to a team it knows\. Its teams: (Identity, Payments platform|Payments platform, Identity)\. Propose the team with ask_questions' `teams` for a person to add, never add it yourself\./,
    );
  });

  it("refuses what the judge refuses, with its reason to the session, files nothing, and Audit records the refusal", async () => {
    const b = await board();
    await expect(call(b.firstTools, "file_request", { ...REQUEST, need: "Send the payments team an email asking about split refunds.", for: [b.refunds.ref] })).rejects.toThrow(
      "afk's judge refused this request, so nothing was filed. Means: it asks someone to email the team rather than saying what the work needs. A request says what the work needs from Payments platform and why, never the means; asks only what that team alone gives; and never what a document or the code already answers. A form their process requires is an Ask, not a request.",
    );
    expect(heldBy(b.refunds, (await needsOf(b.refunds.id)).needs)).toEqual([]);
    expect((await listDecisions({ productId: b.shop.id, kind: "request" })).map((d) => d.what)).toEqual([
      `The judge refused a request to Payments platform, "${REQUEST.title}": Means: it asks someone to email the team rather than saying what the work needs.`,
    ]);
  });

  // Every store transaction waits on one advisory lock (connection.ts), so a removal can't land inside the
  // request's insert: the only interleaving is the judge's wait, between reading the team and filing.
  it("refuses a request whose team an Admin removes while it is judged, leaving nothing stranded (AFK-14415)", async () => {
    const b = await board();
    duringJudge.run = async () => {
      expect(await removeTeam(b.other.id)).toBe(true);
    };
    await expect(call(b.firstTools, "file_request", { ...REQUEST, team: "Identity", for: [b.refunds.ref] })).rejects.toThrow(
      "Identity was removed while this request was being filed, so nothing was filed. Ask a person which team the work waits on now (ask_questions).",
    );
    expect(judged).toHaveLength(1);
    expect((await listOpenTodosForProduct(b.shop.id)).filter((t) => t.hold === "request")).toEqual([]);
    expect((await needsOf(b.refunds.id)).needs).toEqual([]);
    expect(await getTodo(b.refunds.id)).toMatchObject({ state: "open", hold: null });
    expect((await listDecisions({ productId: b.shop.id, kind: "request" })).map((d) => d.what)).toEqual([]);
  });

  it("refuses work that is closed or a hold, and a product the team doesn't run", async () => {
    const b = await board();
    await setTodoState(BY_PLATFORM, b.webhook.id, "closed", "done");
    await expect(call(b.firstTools, "file_request", { ...REQUEST, for: [b.webhook.ref] })).rejects.toThrow(/is closed, and only open work waits on a request/);
    await expect(call(b.firstTools, "file_request", { ...REQUEST, for: [b.refunds.ref], about: b.shop.name, checked_open: true })).rejects.toThrow(/Payments platform doesn't run/);
  });
});

describe("closing a request (AFK-14295)", () => {
  it("closes done when answered, which meets the work's need", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.firstTools, "file_request", { ...REQUEST, for: [b.refunds.ref] }));
    expect(JSON.parse(await call(b.firstTools, "close_todo", { todo_id: filed.ref, outcome: "done" }))).toMatchObject({ state: "closed", outcome: "done" });
    expect((await getRequest((await getTodo(filed.ref))!.id))!.request.closed).toMatchObject({ how: "answered" });
    expect(heldBy(b.refunds, (await needsOf(b.refunds.id)).needs)).toEqual([]);
    expect((await listDecisions({ productId: b.shop.id, kind: "request" })).map((d) => d.what)).toContain(`Closed ${filed.ref}: answered`);
  });

  it("closes won't do on the team's no, with their reason, and wakes the Do on each work that needs it", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.firstTools, "file_request", { ...REQUEST, for: [b.refunds.ref, b.webhook.ref] }));
    const stored = (await getRequest((await getTodo(filed.ref))!.id))!;
    await closeRequest(stored, { how: "no", reason: "One card per refund", by: { name: "afk" } }, { actor: BY_PLATFORM, closedBy: "platform" }, requestTell);
    expect((await getTodo(filed.ref))!).toMatchObject({ state: "closed", outcome: "wont_do" });
    expect((await getRequest(stored.id))!.request.closed).toMatchObject({ how: "no", reason: "One card per refund" });
    expect(told.map((t) => [t.to, String(t.text)])).toEqual([
      [b.refunds.id, String(requestNotWantedMessage({ requestRef: filed.ref, team: "Payments platform", reason: "One card per refund", workRef: b.refunds.ref }))],
      [b.webhook.id, String(requestNotWantedMessage({ requestRef: filed.ref, team: "Payments platform", reason: "One card per refund", workRef: b.webhook.ref }))],
    ]);
    // The need stays unmet, as any won't do leaves it.
    expect(heldBy(b.refunds, (await needsOf(b.refunds.id)).needs).map((n) => n.ref)).toEqual([filed.ref]);
  });

  it("closes won't do by itself once no open work needs it, saying so, and leaves one still needed open", async () => {
    const b = await board();
    const lone = JSON.parse(await call(b.firstTools, "file_request", { ...REQUEST, for: [b.refunds.ref] }));
    const kept = JSON.parse(await call(b.secondTools, "file_request", { ...REQUEST, title: "Which refund API version stays after March?", for: [b.webhook.ref], checked_open: true }));
    await setTodoNeeds(BY_PLATFORM, b.refunds.id, []);
    expect(await closeUnneededRequests()).toBeGreaterThanOrEqual(1);
    expect((await getTodo(lone.ref))!).toMatchObject({ state: "closed", outcome: "wont_do" });
    expect((await getRequest((await getTodo(lone.ref))!.id))!.request.closed).toMatchObject({ how: "unneeded" });
    expect((await getTodo(kept.ref))!.state).toBe("open");
    expect((await listDecisions({ productId: b.shop.id, kind: "request" })).find((d) => d.what === `Closed ${lone.ref}: no open work needs it`)?.personName).toBe("afk");
  });
});

describe("a person's close on a request's page (AFK-14295)", () => {
  const press = (ref: string, body: object, personId?: string) =>
    patchTodo(new Request("http://x", { method: "PATCH", body: JSON.stringify(body), headers: personId ? { [PERSON_HEADER]: `person:${personId}` } : {} }), { params: Promise.resolve({ id: ref }) });

  it("keeps how a request closed, with the reason given, under the person who closed it, and clears it when they reopen it", async () => {
    const b = await board();
    const sam = await signInPerson({ issuer: "https://idp.example", subject: `sam-${tag()}`, name: "Sam Okafor" });
    const filed = JSON.parse(await call(b.firstTools, "file_request", { ...REQUEST, for: [b.refunds.ref] }));
    const id = (await getTodo(filed.ref))!.id;
    doTells.length = 0;
    expect((await press(filed.ref, { state: "closed", outcome: "wont_do", reason: "One card per refund, said at the sync" }, sam.id)).status).toBe(200);
    expect((await getRequest(id))!.request.closed).toMatchObject({ how: "no", reason: "One card per refund, said at the sync" });
    // The Do on the waiting work hears the team's no with their reason.
    expect(doTells).toEqual([{ todoId: b.refunds.id, text: String(requestNotWantedMessage({ requestRef: filed.ref, team: "Payments platform", reason: "One card per refund, said at the sync", workRef: b.refunds.ref })) }]);
    // Audit names the person who closed it, as their decision.
    const row = (await listDecisions({ productId: b.shop.id, kind: "request" })).find((d) => d.what.startsWith(`Closed ${filed.ref}`))!;
    expect([row.person, row.personName, row.what]).toEqual([{ id: sam.id, name: "Sam Okafor" }, "Sam Okafor", `Closed ${filed.ref}: the team said no (One card per refund, said at the sync)`]);
    expect((await press(filed.ref, { state: "open" })).status).toBe(200);
    expect((await getRequest(id))!.request.closed).toBeNull();
    expect((await press(filed.ref, { state: "closed" })).status).toBe(200);
    expect((await getRequest(id))!.request.closed).toMatchObject({ how: "answered" });
  });
});

describe("Backlog's selection closing a request (AFK-14678)", () => {
  it("keeps how each request closed, as its page does: a no under the person, the Do on the waiting work told", async () => {
    const b = await board();
    const sam = await signInPerson({ issuer: "https://idp.example", subject: `sam-${tag()}`, name: "Sam Okafor" });
    const filed = JSON.parse(await call(b.firstTools, "file_request", { ...REQUEST, for: [b.refunds.ref] }));
    const id = (await getTodo(filed.ref))!.id;
    doTells.length = 0;
    const res = await bulkTodos(new Request("http://x", { method: "POST", body: JSON.stringify({ ids: [b.webhook.ref, filed.ref], state: "closed", outcome: "wont_do" }), headers: { [PERSON_HEADER]: `person:${sam.id}` } }));
    expect(res.status).toBe(200);
    expect((await getRequest(id))!.request.closed).toMatchObject({ how: "no", reason: null });
    const row = (await listDecisions({ productId: b.shop.id, kind: "request" })).find((d) => d.what.startsWith(`Closed ${filed.ref}`))!;
    expect([row.person, row.what]).toEqual([{ id: sam.id, name: "Sam Okafor" }, `Closed ${filed.ref}: the team said no`]);
    expect(doTells).toEqual([{ todoId: b.refunds.id, text: String(requestNotWantedMessage({ requestRef: filed.ref, team: "Payments platform", reason: null, workRef: b.refunds.ref })) }]);
  });
});

describe("a request's page (AFK-14295)", () => {
  it("reads its kind, need, why and known lines, its team and holder, and Needed now where a Do is parked on it", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.firstTools, "file_request", { ...REQUEST, for: [b.refunds.ref] }));
    const request = (await getTodo(filed.ref))!;
    const view = (await requestViewFor(request))!;
    expect(view).toMatchObject({ kind: "know", need: REQUEST.need, why: REQUEST.why, known: REQUEST.known, team: { id: b.team.id, name: "Payments platform", holder: "Jo Bell" }, tracker: null, closed: null });
    expect(view.team!.href).toMatch(new RegExp(`^/c/.+/teams/${b.team.id}$`));
    expect(view.neededBy).toBeNull();
    // A Do on the work parked on the request makes it needed now.
    await setTodoOnActivity(BY_PLATFORM, b.refunds.id, true);
    await setTodoWait(BY_PLATFORM, b.refunds.id, { on: { kind: "todo", todoId: request.id, ref: request.ref }, why: "waits on the team" });
    expect((await requestViewFor(request))!.neededBy).toEqual({ now: true, work: b.refunds.ref });
    // A hard date the team set stands where no Do is parked on it.
    const dated = JSON.parse(await call(b.secondTools, "file_request", { ...REQUEST, title: "Is v2 still taken after March?", for: [b.webhook.ref], checked_open: true, needed_by: { date: "2027-03-01", source: "their deprecation notice" } }));
    expect((await requestViewFor((await getTodo(dated.ref))!))!.neededBy).toEqual({ date: "2027-03-01", set: "team", source: "their deprecation notice" });
  });
});

describe("the tracker route (AFK-14295)", () => {
  /** One sweep of the API's tracker, as the issue sweep runs it. */
  async function sweep(b: { api: { id: string } }, at: Date) {
    const t = { moved: 0, replies: 0, closed: 0, reopened: 0, nudged: 0, gone: 0, paused: 0, resumed: 0 };
    const conn = (await listConnections(b.api.id)).find((c) => c.kind === "tracker")!;
    const doTold: { to: string; text: PlatformText }[] = [];
    const tell = { doOnTodo: async (todoId: string, text: PlatformText) => (doTold.push({ to: todoId, text }), true), filer: async () => true };
    await followConnection((await getProduct(b.api.id))!, conn, at, { tell, requestTell, judge: async () => "VERDICT: ALLOW" }, t);
    return { t, doTold };
  }
  const minutes = (n: number) => new Date(Date.now() + n * 60_000);

  async function raised() {
    const b = await board({ tracker: true });
    const filed = JSON.parse(await call(b.firstTools, "file_request", { ...REQUEST, kind: "have_done", title: "Allow the shop's staging callback URL", about: b.api.name, for: [b.refunds.ref] }));
    return { ...b, filed, request: (await getTodo(filed.ref))!, linked: (await getTodo(filed.raised.linked))! };
  }

  it("raises nothing in the tracker when the team goes while the request is judged (AFK-14415)", async () => {
    const b = await board({ tracker: true });
    // The API moves to Identity, so Payments platform runs nothing and its removal goes through.
    duringJudge.run = async () => {
      await tieTeamProducts(b.other.id, [b.api.id]);
      expect(await removeTeam(b.team.id)).toBe(true);
    };
    await expect(call(b.firstTools, "file_request", { ...REQUEST, kind: "have_done", title: "Allow the shop's staging callback URL", about: b.api.name, for: [b.refunds.ref] })).rejects.toThrow(
      /^Payments platform was removed while this request was being filed, so nothing was filed\./,
    );
    // No linked todo on the API's list, so no issue went into its tracker, and no request on the shop's.
    expect((await listOpenTodosForProduct(b.api.id)).filter((t) => t.hold === "issue")).toEqual([]);
    expect((await listOpenTodosForProduct(b.shop.id)).filter((t) => t.hold === "request")).toEqual([]);
    expect((await needsOf(b.refunds.id)).needs).toEqual([]);
  });

  it("files the request in the product's tracker as a linked issue, raised at filing, the judge reading the agreement too", async () => {
    const b = await raised();
    expect(b.filed).toMatchObject({ filed: true, raised: { in: "TEST-1" } });
    expect(b.filed.next).toBe(`${b.filed.ref} went into the team's tracker as TEST-1; ${b.refunds.ref} waits on it now, and it closes when the issue does.`);
    expect(playedAt("jira", JIRA)!.issues[0].title).toBe("Allow the shop's staging callback URL");
    expect(b.linked).toMatchObject({ hold: "issue", productId: b.api.id, issue: { key: "TEST-1", forRef: b.refunds.ref } });
    expect((await getRequest(b.request.id))!.request).toMatchObject({ about: b.api.id, linkedTodoId: b.linked.id });
    expect(judged[0]).toContain("## What not to file");
    const view = (await requestViewFor(b.request))!;
    expect(view.tracker).toMatchObject({ need: { ref: b.linked.ref, issue: { key: "TEST-1", tool: "Jira" } } });
  });

  it("closes the request done when the team marks the issue done, and reopens it with the issue", async () => {
    const b = await raised();
    playTeam("jira", JIRA, "TEST-1", { state: "Done" }, minutes(1).toISOString());
    await sweep(b, minutes(2));
    expect((await getTodo(b.request.id))!).toMatchObject({ state: "closed", outcome: "done" });
    expect((await getRequest(b.request.id))!.request.closed).toMatchObject({ how: "answered" });
    expect(heldBy(b.refunds, (await needsOf(b.refunds.id)).needs)).toEqual([]);
    playTeam("jira", JIRA, "TEST-1", { state: "To do" }, minutes(3).toISOString());
    await sweep(b, minutes(4));
    expect((await getTodo(b.request.id))!.state).toBe("open");
    expect((await getRequest(b.request.id))!.request.closed).toBeNull();
  });

  it("closes the request won't do on the team's not-planned, waking the Do on the work that needs the request", async () => {
    const b = await raised();
    playTeam("jira", JIRA, "TEST-1", { state: "Won't do" }, minutes(1).toISOString());
    await sweep(b, minutes(2));
    expect((await getTodo(b.request.id))!).toMatchObject({ state: "closed", outcome: "wont_do" });
    expect(told.map((t) => t.to)).toEqual([b.refunds.id]);
    expect(String(told[0].text)).toContain(`Payments platform said no to ${b.request.ref}`);
  });

  it("tells the Do on the work that needs the request a reply on its issue", async () => {
    const b = await raised();
    playTeam("jira", JIRA, "TEST-1", { author: "Dev Patel", reply: "Which merchant id?" }, minutes(1).toISOString());
    const { doTold } = await sweep(b, minutes(2));
    expect(doTold.map((t) => t.to)).toEqual([b.refunds.id]);
    expect(String(doTold[0].text)).toContain("Which merchant id?");
  });

  it("refuses Backlog's selection closing a tracker request, in the page's words, before any row of the selection is written (AFK-14678)", async () => {
    const b = await raised();
    const res = await bulkTodos(new Request("http://x", { method: "POST", body: JSON.stringify({ ids: [b.webhook.ref, b.request.ref], state: "closed", outcome: "wont_do" }) }));
    expect([res.status, (await res.json()).error]).toEqual([
      409,
      `${b.request.ref} was raised in the team's tracker as TEST-1, and closes when the issue there does: the team marks it done there, and a session drops it with close_todo, which closes the issue as not planned.`,
    ]);
    expect([(await getTodo(b.webhook.id))!.state, (await getTodo(b.request.id))!.state, (await getRequest(b.request.id))!.request.closed]).toEqual(["open", "open", null]);
    expect(playedAt("jira", JIRA)!.issues[0].state).not.toBe("Won't do");
  });

  it("withdraws the requests a linked todo raised when a session drops that linked todo, telling no Do the team said no", async () => {
    const b = await raised();
    doTells.length = 0;
    await call(b.firstTools, "close_todo", { todo_id: b.linked.ref, outcome: "wont_do" });
    expect(playedAt("jira", JIRA)!.issues[0].state).toBe("Won't do");
    expect((await getTodo(b.request.id))!).toMatchObject({ state: "closed", outcome: "wont_do" });
    expect((await getRequest(b.request.id))!.request.closed).toMatchObject({ how: "withdrawn", reason: null });
    expect(doTells).toEqual([]);
    expect((await listDecisions({ productId: b.shop.id, kind: "request" })).find((d) => d.what.startsWith(`Closed ${b.request.ref}`))).toMatchObject({ person: null, personName: `the Do on ${b.refunds.ref}`, what: `Closed ${b.request.ref}: withdrawn, its issue closed by afk` });
  });

  it("refuses done on a tracker request, and won't do closes the issue there first", async () => {
    const b = await raised();
    await expect(call(b.firstTools, "close_todo", { todo_id: b.request.ref, outcome: "done" })).rejects.toThrow(/the team marks it done there, and the request closes done when they do/);
    expect((await getTodo(b.request.id))!.state).toBe("open");
    // A person's close of it on its page is refused: it closes with its issue.
    const pressed = await patchTodo(new Request("http://x", { method: "PATCH", body: JSON.stringify({ state: "closed", outcome: "wont_do", reason: "no" }) }), { params: Promise.resolve({ id: b.request.ref }) });
    expect([pressed.status, (await pressed.json()).error]).toEqual([
      409,
      `${b.request.ref} was raised in the team's tracker as TEST-1, and closes when the issue there does: the team marks it done there, and a session drops it with close_todo, which closes the issue as not planned.`,
    ]);
    doTells.length = 0;
    await call(b.firstTools, "close_todo", { todo_id: b.request.ref, outcome: "wont_do" });
    expect(playedAt("jira", JIRA)!.issues[0].state).toBe("Won't do");
    // The session withdrew it: no Do hears that the team said no, and Audit says who dropped it.
    expect((await getRequest(b.request.id))!.request.closed).toMatchObject({ how: "withdrawn", reason: null });
    expect(doTells).toEqual([]);
    expect((await listDecisions({ productId: b.shop.id, kind: "request" })).find((d) => d.what.startsWith(`Closed ${b.request.ref}`))).toMatchObject({ person: null, personName: `the Do on ${b.refunds.ref}`, what: `Closed ${b.request.ref}: withdrawn, its issue closed by afk` });
    expect((await getTodo(b.linked.id))!).toMatchObject({ state: "closed", outcome: "wont_do" });
    expect((await getTodo(b.request.id))!).toMatchObject({ state: "closed", outcome: "wont_do" });
    // The sweep's read of afk's own close wakes nobody, and moves nothing more.
    const { t } = await sweep(b, minutes(2));
    expect(t.closed).toBe(0);
  });
});

/**
 * A request closed, then its team removed (AFK-14676): no reopen, by a
 * person's press, Backlog's selection, a session's close_todo or the
 * tracker sweep, leaves an open request on a team that isn't there.
 */
describe("a removed team's closed request (AFK-14676)", () => {
  const words = (ref: string) => `${ref} was a request to a team that has since been removed, so it stays closed. Raise what it asked with another team in a new request.`;

  /** Each open request on the board's client that names a team no longer there. */
  async function openOnGoneTeams(b: { acme: { id: string }; shop: { id: string } }): Promise<string[]> {
    const teams = new Set((await listTeams(b.acme.id)).map((t) => t.id));
    const open = (await listOpenTodosForProduct(b.shop.id)).filter((t) => t.hold === "request");
    const gone: string[] = [];
    for (const t of open) if (!teams.has((await getRequest(t.id))!.request.teamId)) gone.push(t.ref);
    return gone;
  }

  /** A request answered in full on its page, then its team removed once the API runs under Identity. */
  async function removedAfterClose(o: { tracker?: boolean } = {}) {
    const b = await board(o);
    const filed = JSON.parse(await call(b.firstTools, "file_request", { ...REQUEST, ...(o.tracker ? { kind: "have_done", title: "Allow the shop's staging callback URL", about: b.api.name } : {}), for: [b.refunds.ref] }));
    const request = (await getTodo(filed.ref))!;
    if (!o.tracker) expect((await patchTodo(new Request("http://x", { method: "PATCH", body: JSON.stringify({ state: "closed" }) }), { params: Promise.resolve({ id: filed.ref }) })).status).toBe(200);
    return { ...b, filed, request, remove: async () => {
      await tieTeamProducts(b.other.id, [b.api.id]);
      expect(await removeTeam(b.team.id)).toBe(true);
    } };
  }

  /** Where the request stands after an act: its todo's state, how it closed, and the open requests naming a gone team. */
  async function standing(b: { acme: { id: string }; shop: { id: string }; request: { id: string } }) {
    return { state: (await getTodo(b.request.id))!.state, closed: (await getRequest(b.request.id))!.request.closed?.how ?? null, gone: await openOnGoneTeams(b) };
  }
  const stayed = { state: "closed", closed: "answered", gone: [] };

  it("refuses a person's Reopen on the request's page, leaving it closed and unstopped", async () => {
    const b = await removedAfterClose();
    await b.remove();
    const pressed = await patchTodo(new Request("http://x", { method: "PATCH", body: JSON.stringify({ state: "open", surfacesOn: null }) }), { params: Promise.resolve({ id: b.request.ref }) });
    expect({ status: pressed.status, error: (await pressed.json()).error, stoppedAt: (await getTodo(b.request.id))!.stoppedAt, ...(await standing(b)) }).toEqual({ status: 409, error: words(b.request.ref), stoppedAt: null, ...stayed });
  });

  it("refuses Backlog's selection holding it, before any row of the selection is written", async () => {
    const b = await removedAfterClose();
    await setTodoState(BY_PLATFORM, b.webhook.id, "closed", "done");
    await b.remove();
    const res = await bulkTodos(new Request("http://x", { method: "POST", body: JSON.stringify({ ids: [b.webhook.ref, b.request.ref], state: "open" }) }));
    expect({ status: res.status, error: (await res.json()).error, webhook: (await getTodo(b.webhook.id))!.state, ...(await standing(b)) }).toEqual({ status: 409, error: words(b.request.ref), webhook: "closed", ...stayed });
  });

  it("refuses a session's close_todo with reopen, in words", async () => {
    const b = await removedAfterClose();
    await b.remove();
    await expect(call(b.firstTools, "close_todo", { todo_id: b.request.ref, reopen: true })).rejects.toThrow(words(b.request.ref));
    expect(await standing(b)).toEqual(stayed);
  });

  it("reopens the linked todo with its issue but leaves the request closed", async () => {
    const b = await removedAfterClose({ tracker: true });
    const conn = (await listConnections(b.api.id)).find((c) => c.kind === "tracker")!;
    const t = { moved: 0, replies: 0, closed: 0, reopened: 0, nudged: 0, gone: 0, paused: 0, resumed: 0 };
    const at = (n: number) => new Date(Date.now() + n * 60_000);
    playTeam("jira", JIRA, "TEST-1", { state: "Done" }, at(1).toISOString());
    await followConnection((await getProduct(b.api.id))!, conn, at(2), { requestTell, judge: async () => "VERDICT: ALLOW" }, t);
    expect(await standing(b)).toEqual(stayed);
    await b.remove();
    playTeam("jira", JIRA, "TEST-1", { state: "To do" }, at(3).toISOString());
    await followConnection((await getProduct(b.api.id))!, conn, at(4), { requestTell, judge: async () => "VERDICT: ALLOW" }, t);
    expect({ linked: (await getTodo(b.filed.raised.linked))!.state, ...(await standing(b)) }).toEqual({ linked: "open", ...stayed });
  });

  it("still reopens a closed request whose team is there, clearing how it closed", async () => {
    const b = await removedAfterClose();
    expect(await standing(b)).toEqual(stayed);
    await call(b.firstTools, "close_todo", { todo_id: b.request.ref, reopen: true });
    expect(await standing(b)).toEqual({ state: "open", closed: null, gone: [] });
  });

  it("keeps how a request closed where the reopen wrote nothing", async () => {
    const b = await removedAfterClose();
    expect(await reopenRequest((await getRequest(b.request.id))!, async () => null)).toEqual({ todo: null, refused: null });
    expect(await standing(b)).toEqual(stayed);
  });
});
