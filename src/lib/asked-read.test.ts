import { describe, expect, it, vi } from "vitest";

/**
 * An unmanaged product's Overview (AFK-2658): what afk asked of the team,
 * longest waiting first, each row's silence as the issue sweep left it, the
 * work it holds up, what the team did this month, and the agreement's card.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-asked-"));
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const { createClient } = await import("./store/bound/clients");
const { createProduct, patchTodoIssue } = await import("./store/bound/products");
const { createSession } = await import("./store/bound/sessions");
const { createTodo, fileHold, setTodoState } = await import("./store/bound/todo-writes");
const { addIssueReplies } = await import("./store/bound/upstream");
const { connect } = await import("./connections/connect");
const { fileFirstDraft, settlePendingAmendment } = await import("./amendments");
const { createProductWithWorkspace } = await import("./product-workspace");
const { connection } = await import("./store/bound/connection");
const { BY_HUMAN, BY_PLATFORM } = await import("./domain/todos");
const { askedOfTeam, trackerUrl } = await import("./asked-read");
const { askedOfTeamCounts } = await import("./store/bound/upstream");
const { GET } = await import("../app/api/products/[id]/asked/route");
const { SIGHT_HEADER } = await import("./access");
const { PERSON_HEADER } = await import("./sign-in");
const { medianDays, silenceWords } = await import("./asked");
const { setRequestClosed, setRequestLinked, teamOfProduct } = await import("./store/bound/teams");
const { raiseRequests } = await import("./requests/team-press");
import type { TodoRequest } from "./domain/requests";

/** A request to the team that runs `about`, on `on`'s list, for `forTodos`, filed `filed` days ago. */
async function request({ on, about, title, filed, forTodos = [] }: { on: string; about: string; title: string; filed: number; forTodos?: string[] }) {
  const team = (await teamOfProduct(about))!;
  const { hold } = await fileHold({
    productId: on,
    hold: "request",
    title,
    body: "",
    action: null,
    check: null,
    request: { teamId: team.id, kind: "know", need: title, why: "The work needs it.", known: [], neededBy: null, about, linkedTodoId: null, closed: null } satisfies TodoRequest,
    filedBy: { creator: "agent", sessionId: null },
    forTodos,
  });
  await connection.db.prepare("UPDATE todos SET created_at = ? WHERE id = ?").run(new Date(Date.now() - filed * DAY).toISOString(), hold.id);
  return { ...hold, teamId: team.id };
}

const tag = () => Math.random().toString(36).slice(2, 8);
const DAY = 86_400_000;
const JIRA = "example.atlassian.net/PAY";

const AGREEMENT = `# Working agreement: Payments API

## Terms

\`\`\`working-agreement
tracker:
  issue_type: Task
  labels: [afk]
  confidential: restricted
volume:
  open_at_once: 5
  new_per_week: 3
follow_up:
  nudge_after_days: 14
\`\`\`

## What is worth filing

- A change the checkout needs.

## What not to file

- Refactoring suggestions.

## How they like issues written

- The endpoint first in the title.

## What they have asked of afk

- No @-mentions.
`;

async function board() {
  const acme = await createClient(`Acme ${tag()}`);
  const checkout = await createProduct(`Checkout ${tag()}`, { clientId: acme.id });
  const payments = await createProductWithWorkspace(`Payments ${tag()}`, { managed: false, clientId: acme.id });
  const tracker = await connect(payments, { kind: "tracker", tool: "jira", place: JIRA, public: false, credential: { value: "service: afk-payments" }, lapsesAt: null });
  const { amendment } = await fileFirstDraft({ productId: payments.id, document: "ops_manager", sessionId: null, content: AGREEMENT });
  await settlePendingAmendment(amendment.id, "accepted", null, { id: "p1", name: "Laurence" });
  const architect = await createSession("product", checkout.id, "Checkout's architect", "architect");
  const linked = async (title: string, key: string, filed: number, o: { forTodos?: string[]; restricted?: boolean; sessionId?: string } = {}) => {
    const { hold } = await fileHold({
      productId: payments.id,
      hold: "issue",
      title,
      body: "",
      action: null,
      check: null,
      issue: { key, url: `https://example.atlassian.net/browse/${key}`, connectionId: tracker.id, tool: "jira", place: JIRA, restricted: o.restricted === true, forRef: null },
      filedBy: { creator: "agent", sessionId: o.sessionId ?? architect.id },
      forTodos: o.forTodos ?? [],
    });
    await connection.db.prepare("UPDATE todos SET created_at = ? WHERE id = ?").run(new Date(Date.now() - filed * DAY).toISOString(), hold.id);
    return hold;
  };
  return { checkout, payments, architect, linked };
}

describe("askedOfTeam", () => {
  it("lists what afk asked, longest waiting first, with each row's silence and the work it holds up", async () => {
    const b = await board();
    const work = await createTodo(b.checkout.id, "Take a payment once", BY_HUMAN, "");
    const doSession = await createSession("todo", work.id, "Do");
    const answered = await b.linked("POST /payments: add an idempotency key", "PAY-1482", 6, { forTodos: [work.ref], sessionId: doSession.id });
    const told = await b.linked("Webhooks: say how long retries go on", "PAY-1455", 16, { forTodos: [work.ref] });
    const nudged = await b.linked("GET /refunds: describe the 409", "PAY-1490", 15);
    const restricted = await b.linked("A dependency with a known flaw", "PAY-1501", 1, { restricted: true });
    const nudgedAt = new Date(Date.now() - DAY).toISOString();
    await patchTodoIssue(told.id, { nudgedAt, ownerToldAt: new Date().toISOString(), raw: "To Do" });
    await patchTodoIssue(nudged.id, { nudgedAt });
    // A reply after the follow-up answers it; afk's own doesn't.
    await patchTodoIssue(answered.id, { nudgedAt });
    await addIssueReplies(answered.id, [{ author: "Dana", body: "Header?", at: new Date().toISOString(), byAfk: false, forRef: null }]);
    await addIssueReplies(nudged.id, [{ author: "afk", body: "Any news?", at: new Date().toISOString(), byAfk: true, forRef: null }]);

    const read = await askedOfTeam(b.payments.id);
    expect(read.asked.map((r) => r.key)).toEqual(["PAY-1455", "PAY-1490", "PAY-1482", "PAY-1501"]);
    const [first, second, third, fourth] = read.asked;
    expect(first.silence).toEqual({ days: 16, stage: "owner_told" });
    expect(second.silence).toEqual({ days: 15, stage: "followed_up" });
    expect(third.silence).toBeNull();
    expect(read.noReply).toBe(2);
    expect(first.raw).toBe("To Do");
    expect(first.neededBy).toEqual([{ ref: work.ref, productId: b.checkout.id, productName: b.checkout.name }]);
    expect(first.filedBy).toEqual({ words: `${b.checkout.name}'s architect`, productId: b.checkout.id });
    expect(third.filedBy).toEqual({ words: "its Do", productId: null });
    // A restricted issue keeps no link, as the todo pane keeps none.
    expect(fourth).toMatchObject({ restricted: true, url: null });
    expect(read.holdingUp).toEqual({ count: 1, products: [{ id: b.checkout.id, name: b.checkout.name, todos: 1 }] });
    expect(read.tracker).toEqual({ toolName: "Jira", url: "https://example.atlassian.net/browse/PAY" });
    expect(read.agreement).toMatchObject({ acceptedBy: "Laurence", open: 4, openCap: 5, weekCap: 3, pausedAt: null, stopLabel: "afk-pause" });
    expect(read.agreement!.filesIn).toContain("as a Task");
    expect(read.connections.map((c) => c.kind)).toEqual(["tracker"]);
  });

  it("counts what the team did this month, and its median days from filing", async () => {
    const b = await board();
    for (const [i, took] of [2, 4, 9].entries()) {
      const t = await b.linked(`Done ${i}`, `PAY-${i}`, took);
      await setTodoState(BY_PLATFORM, t.id, "closed", "done");
    }
    const refused = await b.linked("Not wanted", "PAY-9", 3);
    await setTodoState(BY_PLATFORM, refused.id, "closed", "wont_do");
    const read = await askedOfTeam(b.payments.id);
    expect(read.done).toEqual({ count: 3, medianDays: 4 });
    expect(read.asked).toEqual([]);
    expect(read.holdingUp.count).toBe(0);
  });

  it("names the team that runs it, and lists its open requests beside its linked issues, a linked issue a request raised once, as the request (AFK-14305)", async () => {
    const b = await board();
    const work = await createTodo(b.checkout.id, "Take a payment once", BY_HUMAN, "");
    const plain = await request({ on: b.checkout.id, about: b.payments.id, title: "Which refund API version stays?", filed: 10, forTodos: [work.ref] });
    const tracked = await request({ on: b.checkout.id, about: b.payments.id, title: "Allow the staging callback URL", filed: 5, forTodos: [work.ref] });
    const raisedBy = await b.linked("Allow the staging callback URL", "PAY-1600", 5);
    await setRequestLinked(tracked.id, raisedBy.id);
    await b.linked("GET /refunds: describe the 409", "PAY-1490", 2);
    await raiseRequests(plain.teamId, { requests: [plain.id], at: new Date(Date.now() - 4 * DAY).toISOString(), how: "meeting" }, null);
    const team = (await teamOfProduct(b.payments.id))!;
    const read = await askedOfTeam(b.payments.id);
    expect({
      team: read.team,
      asked: read.asked.map((r) => r.key),
      requests: read.requests.map((r) => [r.ref, r.position, r.neededBy.map((n) => n.ref)]),
      holding: read.holdingUp.count,
    }).toEqual({
      team: { id: team.id, name: team.name, href: expect.stringMatching(new RegExp(`^/c/[^/]+/teams/${team.id}$`)) },
      asked: ["PAY-1490"],
      requests: [
        [plain.ref, expect.stringMatching(/^Raised \d+ \w+ at a meeting$/), [work.ref]],
        [tracked.ref, "Raised in their Jira as PAY-1600", [work.ref]],
      ],
      holding: 1,
    });
    // An answer in full this month counts in Done, from filing to its answer.
    await setRequestClosed(plain.id, { how: "answered", reason: null, at: new Date().toISOString() });
    await setTodoState(BY_PLATFORM, plain.id, "closed", "done");
    expect((await askedOfTeam(b.payments.id)).done).toEqual({ count: 1, medianDays: 10 });
  });

  it("names no agreement before the ops manager drafts one", async () => {
    const acme = await createClient(`Acme ${tag()}`);
    const bare = await createProductWithWorkspace(`Bare ${tag()}`, { managed: false, clientId: acme.id });
    const read = await askedOfTeam(bare.id);
    expect(read.agreement).toBeNull();
    expect(read.tracker).toBeNull();
  });
});

describe("GET /api/products/[id]/asked, cut to its reader", () => {
  it("names work and filers only on products the reader sees, counting the rest in their place", async () => {
    const b = await board();
    // Work on a product of the same client that this reader holds no role on.
    const hiddenProduct = await createProduct(`Hidden ${tag()}`, { clientId: b.payments.clientId });
    const seenWork = await createTodo(b.checkout.id, "Seen work", BY_HUMAN, "");
    const hiddenWork = await createTodo(hiddenProduct.id, "Hidden work", BY_HUMAN, "");
    const hiddenFiler = await createSession("product", hiddenProduct.id, "Hidden's architect", "architect");
    await b.linked("Needed both sides", "PAY-1", 5, { forTodos: [seenWork.ref, hiddenWork.ref] });
    await b.linked("Filed from the hidden product", "PAY-2", 4, { forTodos: [hiddenWork.ref], sessionId: hiddenFiler.id });
    const get = async (sight?: object) => {
      const headers: Record<string, string> = sight ? { [SIGHT_HEADER]: JSON.stringify(sight), [PERSON_HEADER]: `person:reader-${tag()}` } : {};
      const res = await GET(new Request(`http://afk.test/api/products/${b.payments.id}/asked`, { headers }), { params: Promise.resolve({ id: b.payments.id }) });
      return (await res.json()) as import("./asked").AskedOfTeam;
    };
    // Uncut, as a Mac's person reads it, every product is named.
    const whole = await get();
    expect(whole.asked[0].neededBy.map((n) => n.ref)).toEqual([seenWork.ref, hiddenWork.ref]);
    expect(whole.asked[1].filedBy).toEqual({ words: `${hiddenProduct.name}'s architect`, productId: hiddenProduct.id });
    expect(whole.holdingUp.products.map((p) => p.name).sort()).toEqual([b.checkout.name, hiddenProduct.name].sort());

    // A reader of the unmanaged product and Checkout alone.
    const cut = await get({ all: null, clients: {}, products: { [b.payments.id]: "viewer", [b.checkout.id]: "viewer" } });
    expect(cut.asked[0].neededBy.map((n) => n.ref)).toEqual([seenWork.ref]);
    expect(cut.asked[0].hiddenNeeds).toBe(1);
    expect(cut.asked[1].neededBy).toEqual([]);
    expect(cut.asked[1].hiddenNeeds).toBe(1);
    expect(cut.asked[1].filedBy).toBeNull();
    expect(cut.holdingUp).toEqual({ count: 2, products: [{ id: b.checkout.id, name: b.checkout.name, todos: 1 }], hidden: 1 });
    // Nothing in the cut answer names the product the reader can't see.
    const text = JSON.stringify(cut);
    expect(text).not.toContain(hiddenProduct.name);
    expect(text).not.toContain(hiddenProduct.id);
    expect(text).not.toContain(hiddenWork.ref);
  });

  it("counts a request on a product the reader can't open, naming none of it (AFK-14305)", async () => {
    const b = await board();
    const hiddenProduct = await createProduct(`Hidden ${tag()}`, { clientId: b.payments.clientId });
    const seen = await request({ on: b.checkout.id, about: b.payments.id, title: "Seen request", filed: 3 });
    const hidden = await request({ on: hiddenProduct.id, about: b.payments.id, title: "Hidden request", filed: 2 });
    const sight = { all: null, clients: {}, products: { [b.payments.id]: "viewer", [b.checkout.id]: "viewer" } };
    const res = await GET(new Request(`http://afk.test/api/products/${b.payments.id}/asked`, { headers: { [SIGHT_HEADER]: JSON.stringify(sight), [PERSON_HEADER]: `person:reader-${tag()}` } }), { params: Promise.resolve({ id: b.payments.id }) });
    const cut = (await res.json()) as import("./asked").AskedOfTeam;
    expect([cut.requests.map((r) => r.ref), cut.hiddenRequests]).toEqual([[seen.ref], 1]);
    expect(JSON.stringify(cut)).not.toMatch(new RegExp(`${hidden.ref}|Hidden request`));
  });
});

describe("one decider of a silence", () => {
  it("counts the rows' silences as askedOfTeamCounts does, which the client's landscape reads", async () => {
    const b = await board();
    const nudgedAt = new Date(Date.now() - DAY).toISOString();
    const quiet = await b.linked("Quiet", "PAY-11", 20);
    const answered = await b.linked("Answered", "PAY-12", 20);
    const early = await b.linked("Answered before the follow-up", "PAY-13", 20);
    await b.linked("Not followed up", "PAY-14", 2);
    for (const t of [quiet, answered, early]) await patchTodoIssue(t.id, { nudgedAt });
    await addIssueReplies(answered.id, [{ author: "Dana", body: "Yes", at: new Date().toISOString(), byAfk: false, forRef: null }]);
    await addIssueReplies(early.id, [{ author: "Dana", body: "Looking", at: new Date(Date.now() - 3 * DAY).toISOString(), byAfk: false, forRef: null }]);
    const read = await askedOfTeam(b.payments.id);
    const counts = (await askedOfTeamCounts([b.payments.id])).get(b.payments.id)!;
    expect(read.asked.filter((r) => r.silence).length).toBe(counts.noReply);
    expect(read.noReply).toBe(counts.noReply);
    expect(read.asked.length).toBe(counts.open);
    expect(counts).toEqual({ open: 4, noReply: 2 });
  });
});

describe("words", () => {
  it("says a silence by how far the sweep has got", () => {
    expect(silenceWords({ days: 16, stage: "owner_told" })).toBe("no reply in 16 days since afk followed up once, so it's on the team's Inbox item");
    expect(silenceWords({ days: 1, stage: "followed_up" })).toBe("no reply in 1 day, so afk followed up once");
  });

  it("takes the median of whole days", () => {
    expect(medianDays([])).toBeNull();
    expect(medianDays([9, 2, 4])).toBe(4);
    expect(medianDays([2, 4, 6, 9])).toBe(5);
  });

  it("links a Jira project or a GitHub repo's issues, and nothing else", () => {
    expect(trackerUrl("jira", "example.atlassian.net/PAY")).toBe("https://example.atlassian.net/browse/PAY");
    expect(trackerUrl("github-issues", "example/api")).toBe("https://github.com/example/api/issues");
    expect(trackerUrl("jira", "evil.example/PAY")).toBeNull();
    expect(trackerUrl("github", "example/api")).toBeNull();
  });
});
