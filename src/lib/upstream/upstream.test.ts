import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Filing upstream (AFK-2655), end to end on the store and the test adapter:
 * a session on a managed product files on an unmanaged product of the same
 * client, through the reach gate, the Working agreement's terms, afk's judge
 * and the tracker, and gets a linked todo its work can need. Every gate's
 * refusal names itself, and the field or section.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-upstream-"));
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

// The judge's model call, played: it refuses what the agreement says not to file, and a write saying so. The filing
// session runs on a Kiro account, and its write is judged on it, never refused for want of a Claude one (AFK-7009).
// It refuses a high-severity finding as unsafe to publish unless the prompt says the issue is restricted, as the
// staging judge did (AFK-9148), and gives a reason past research's 300 characters where the write asks it to. It
// refuses a page it isn't told the parent of for where it sits, as the staging judge did (AFK-12390).
const judged: string[] = [];
const judgedOn: (string | undefined)[] = [];
vi.mock("../session-pick", () => ({ ownCallAccount: async () => ({ id: "judge-account", provider: "kiro" }) }));
vi.mock("./judge", async (orig) => ({
  ...(await orig<typeof import("./judge")>()),
  upstreamJudgeOn: (account: { provider?: string } | null) => async (prompt: string) => {
    judged.push(prompt);
    judgedOn.push(account?.provider);
    const write = prompt.slice(prompt.indexOf("<<<WRITE"));
    if (/SQL injection/.test(write) && !prompt.includes("The write: a restricted issue")) {
      return "What not to file: this is a high-severity SQL injection that is not public-safe, and the tracker has no confidential route.\nVERDICT: REFUSE";
    }
    if (prompt.includes("The write: a wiki page") && !prompt.includes("under the parent page")) {
      return "What they have asked of afk: a wiki page is only allowed under the space home, and the write doesn't say where it sits.\nVERDICT: REFUSE";
    }
    if (/long-winded/i.test(write)) return `What not to file: ${LONG_REASON}\nVERDICT: REFUSE`;
    return /refactor/i.test(write) ? "What not to file: refactoring suggestions are on their list of what not to file.\nVERDICT: REFUSE" : "What is worth filing: a spec change the work needs.\nVERDICT: ALLOW";
  },
}));

const LONG_REASON = `${"it restates what their spec already says, at length, ".repeat(8)}and ends here.`;

// A tracker that refuses, where a test says so: the test adapter files everywhere else.
const trackerDown = vi.hoisted(() => ({ now: null as null | "refuses" | "times out" }));
vi.mock("../connections/check", async (orig) => {
  const real = await orig<typeof import("../connections/check")>();
  const { ConnectionRefused, OutcomeUnknown } = await import("../connections/types");
  return {
    ...real,
    adapterFor: (tool: Parameters<typeof real.adapterFor>[0]) => {
      const adapter = real.adapterFor(tool);
      if (adapter?.tracker && trackerDown.now) {
        const how = trackerDown.now;
        adapter.tracker.file = async () => {
          throw how === "refuses" ? new ConnectionRefused("PAY's Task needs Team") : new OutcomeUnknown("Jira didn't answer within 3 s, so afk stopped waiting.");
        };
      }
      return adapter;
    },
  };
});

const { createClient, updateClient } = await import("../store/bound/clients");
const { createProduct, getTodo } = await import("../store/bound/products");
const { createSession } = await import("../store/bound/sessions");
const { createTodo } = await import("../store/bound/todo-writes");
const { openDeferredQuestionsOfSession } = await import("../store/bound/deferred-questions");
const { setAgreementPaused } = await import("../store/bound/upstream");
const { connect } = await import("../connections/connect");
const { playedAt, playTeam, resetTestConnections } = await import("../connections/test-adapter");
const { fileFirstDraft, settlePendingAmendment } = await import("../amendments");
const { createProductWithWorkspace } = await import("../product-workspace");
const { productTools } = await import("../harness-mcp");
const { holdRefusal } = await import("../holds");
const { workingAgreementInForce } = await import("../working-agreement-places");
const { POST: startTodo } = await import("@/app/api/todos/[id]/sessions/route");
const { BY_HUMAN } = await import("../domain/todos");
const { fileUpstream } = await import("./file");
const { UPSTREAM_RUBRIC } = await import("./judge");
import type { HarnessTool, TextTool } from "../harness-tool";

const tag = () => Math.random().toString(36).slice(2, 8);

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}
const call = async (tools: HarnessTool[], name: string, args: object) => String(await tool(tools, name).run(args as never));

const TERMS = (o: { confidential?: string; open?: number; perWeek?: number; wiki?: boolean; securityLead?: boolean } = {}) => `tracker:
  issue_type: Task
  required:
    components: [api]
  labels: [afk]
  confidential: ${o.confidential ?? "restricted"}
${o.wiki === false ? "" : "wiki:\n  parent: Notes from afk\n"}roles:
  architect: on
  security_lead: ${o.securityLead ? "on" : "off"}
volume:
  open_at_once: ${o.open ?? 5}
  new_per_week: ${o.perWeek ?? 3}
stop:
  label: afk-pause
`;

const agreement = (terms: string) => `# Working agreement: Payments API

## Terms

\`\`\`working-agreement
${terms}\`\`\`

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

const JIRA = "example.atlassian.net/PAY";

/** Acme: a managed Checkout with a Do on its work, and an unmanaged Payments API whose agreement is accepted unless asked otherwise. */
async function board(o: { terms?: string; accepted?: boolean; publicTracker?: boolean; wiki?: boolean } = {}) {
  const acme = await createClient(`Acme ${tag()}`);
  const checkout = await createProduct(`Checkout ${tag()}`, { clientId: acme.id });
  const payments = await createProductWithWorkspace(`Payments ${tag()}`, { managed: false, clientId: acme.id });
  await connect(payments, { kind: "tracker", tool: "jira", place: JIRA, public: o.publicTracker === true, credential: { value: "service: afk-payments" }, lapsesAt: null });
  if (o.wiki !== false) await connect(payments, { kind: "wiki", tool: "confluence", place: JIRA, public: false, credential: { value: "service: afk-payments" }, lapsesAt: null });
  const { amendment } = await fileFirstDraft({ productId: payments.id, document: "ops_manager", sessionId: null, content: agreement(o.terms ?? TERMS({ wiki: o.wiki })) });
  if (o.accepted !== false) await settlePendingAmendment(amendment.id, "accepted", null, { id: "p1", name: "Laurence" });
  const work = await createTodo(checkout.id, "Take a payment once, even when the shopper presses Pay twice", BY_HUMAN, "");
  const session = await createSession("todo", work.id, "Do");
  const tools = await productTools(checkout.id, session.id);
  return { acme, checkout, payments, work, session, tools };
}

const ISSUE = { title: "POST /payments: add an idempotency key", body: "POST /payments takes an optional Idempotency-Key header." };

beforeEach(() => {
  resetTestConnections();
  judged.length = 0;
  judgedOn.length = 0;
});

describe("a session on a managed product files on an unmanaged product of the same client", () => {
  it("files the issue with its footer and the terms' fields, and makes a linked todo its work can need", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id }));
    expect(filed.linked).toMatchObject({ key: "TEST-1", restricted: false });
    expect(filed.for).toBe(b.work.ref);
    expect(filed.needs).toContain(`update_todo({ todo_id: "${b.work.ref}"`);
    expect(filed.needs).toContain("parks you");

    const issue = playedAt("jira", JIRA)!.issues[0];
    expect(issue.title).toBe(ISSUE.title);
    // It names the team that runs the product, made of the product's name with it (AFK-14305).
    expect(issue.body).toContain(`**Filed by afk, an agent, not a person, for ${b.payments.name}.**`);
    expect(issue.body).toContain(`afk builds ${b.checkout.name}, and this is for its work ${b.work.ref}`);
    expect(issue.body).toContain("add the label `afk-pause` to any of its issues");
    expect(issue.confidential).toBe(false);
    // The judge read the agreement's sections and the write, never the footer.
    expect(judged[0]).toContain("## What not to file");
    expect(judged[0]).not.toContain("Filed by afk");
    expect(judgedOn[0]).toBe("kiro");

    const linked = (await getTodo(filed.ref))!;
    expect(linked.productId).toBe(b.payments.id);
    expect(linked.hold).toBe("issue");
    expect(linked.issue).toMatchObject({ key: "TEST-1", tool: "jira", place: JIRA, forRef: b.work.ref, restricted: false });
    expect(JSON.parse(await call(b.tools, "read_todo", { todo_id: filed.ref })).linked).toMatchObject({ key: "TEST-1", for: b.work.ref });

    // The managed work can need it, and is held behind it.
    await call(b.tools, "update_todo", { todo_id: b.work.ref, needs: [filed.ref] });
    expect(JSON.parse(await call(b.tools, "read_todo", { todo_id: b.work.ref })).needs.map((n: { ref: string }) => n.ref)).toEqual([filed.ref]);
  });

  it("refuses Start on a linked todo, which no Do works", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id }));
    const linked = (await getTodo(filed.ref))!;
    expect(holdRefusal(linked)).toMatch(/is a linked todo .* so no Do is started on it/);
    const res = await startTodo(new Request("http://x", { method: "POST", body: "{}" }), { params: Promise.resolve({ id: linked.id }) });
    expect(res.status).toBe(409);
  });

  it("comments on afk's own issue, and on nothing else", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id }));
    expect(JSON.parse(await call(b.tools, "comment_on_issue", { todo: filed.ref, body: "The diff is attached." }))).toMatchObject({ commented: true, key: "TEST-1" });
    expect(playedAt("jira", JIRA)!.issues[0].comments.map((c) => c.body)).toEqual(["The diff is attached."]);
    await expect(call(b.tools, "comment_on_issue", { todo: b.work.ref, body: "Hello" })).rejects.toThrow(/is not a linked todo/);
  });

  it("writes a wiki page under the parent with wiki: true, and updates only the one it made", async () => {
    const b = await board();
    const first = JSON.parse(await call(b.tools, "create_doc", { product_id: b.payments.id, title: "How checkout calls you", content: "One call per press.", wiki: true }));
    expect(first).toMatchObject({ wiki: true, updated: false });
    const again = JSON.parse(await call(b.tools, "create_doc", { product_id: b.payments.id, title: "How checkout calls you", content: "One call per press, with a key.", wiki: true }));
    expect(again).toMatchObject({ wiki: true, updated: true, url: first.url });
    const pages = playedAt("confluence", JIRA)!.pages;
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ parent: "Notes from afk", body: "One call per press, with a key." });
    // The judge was told the parent each page goes under, so neither was refused for where it sits (AFK-12390).
    expect(judged).toHaveLength(2);
    for (const p of judged) expect(p).toContain(`The write: a wiki page, under the parent page "Notes from afk" that the agreement's terms name for afk's pages`);
    expect(UPSTREAM_RUBRIC).toContain("never refuse a page for where it sits");
    await expect(call(b.tools, "create_doc", { product_id: b.checkout.id, title: "x", content: "y", wiki: true })).rejects.toThrow(/is managed/);
  });
});

describe("the confidential route", () => {
  it("files a security finding as a restricted issue, its linked todo keeping only where it went", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "add_todo", { title: "The refund endpoint takes any amount", body: "Seen in the spec.", product_id: b.payments.id, confidential: true }));
    expect(filed.linked.restricted).toBe(true);
    expect(playedAt("jira", JIRA)!.issues[0].confidential).toBe(true);
    const linked = (await getTodo(filed.ref))!;
    expect(linked.body).not.toContain("Seen in the spec.");
  });

  it("files the Security lead's own pass finding as a restricted issue on its unmanaged product, once the agreement names it on (AFK-2659)", async () => {
    const b = await board({ terms: TERMS({ securityLead: true }) });
    const lead = await createSession("product", b.payments.id, "Security pass", "security_lead");
    const tools = await productTools(b.payments.id, lead.id);
    const filed = JSON.parse(await call(tools, "add_todo", { title: "POST /refunds takes any amount", body: "src/refunds.ts:41 never checks the amount against the payment.", confidential: true }));
    expect(filed.linked.restricted).toBe(true);
    const [issue] = playedAt("jira", JIRA)!.issues;
    expect(issue.confidential).toBe(true);
    expect(issue.title).toBe("POST /refunds takes any amount");
    expect((await getTodo(filed.ref))!.productId).toBe(b.payments.id);
  });

  it("refuses the Security lead's finding while the agreement doesn't name the role on, naming roles.security_lead", async () => {
    const b = await board();
    const lead = await createSession("product", b.payments.id, "Security pass", "security_lead");
    const tools = await productTools(b.payments.id, lead.id);
    await expect(call(tools, "add_todo", { title: "POST /refunds takes any amount", body: "Seen in the code.", confidential: true })).rejects.toThrow(/roles\.security_lead/);
    expect(playedAt("jira", JIRA)?.issues ?? []).toHaveLength(0);
  });

  it("tells the judge a finding by the confidential route is a restricted issue, so a high-severity one is filed, not refused as unsafe to publish (AFK-9148)", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "add_todo", { title: "GET /payments: SQL injection in the search filter", body: "The q parameter reaches the query unescaped.", product_id: b.payments.id, confidential: true }));
    expect(filed.linked.restricted).toBe(true);
    expect(judged).toHaveLength(1);
    expect(judged[0]).toContain("The write: a restricted issue, which only the team's security people see");
    // The rubric the real judge runs under says what a restricted issue is.
    expect(UPSTREAM_RUBRIC).toContain("Never refuse a restricted issue for being unsafe to publish");
  });

  it("sends a finding as a card where the tracker has no confidential route without asking the judge, filing nothing (AFK-9148)", async () => {
    const b = await board({ terms: TERMS({ confidential: "none" }) });
    const said = JSON.parse(await call(b.tools, "add_todo", { title: "GET /payments: SQL injection in the search filter", body: "The q parameter reaches the query unescaped.", product_id: b.payments.id, confidential: true }));
    expect(said.filed).toBe(false);
    expect(judged).toHaveLength(0);
    expect(playedAt("jira", JIRA)?.issues ?? []).toHaveLength(0);
    const card = (await openDeferredQuestionsOfSession(b.session.id)).find((q) => q.header === "Security finding")!;
    expect(card.question).toContain("The q parameter reaches the query unescaped.");
  });

  it("refuses a finding holding a secret where the tracker has no confidential route, and makes no card (AFK-9148)", async () => {
    const b = await board({ terms: TERMS({ confidential: "none" }) });
    await expect(
      call(b.tools, "add_todo", { title: "Leaked key", body: "The key is AKIAIOSFODNN7EXAMPLE in config.", product_id: b.payments.id, confidential: true }),
    ).rejects.toThrow(/Refused at the judge \(a secret\)/);
    expect(judged).toHaveLength(0);
    expect((await openDeferredQuestionsOfSession(b.session.id)).filter((q) => q.header === "Security finding")).toHaveLength(0);
  });

  it("sends the finding as a card to the owner of the work where the tracker has no confidential route, filing nothing", async () => {
    const b = await board({ terms: TERMS({ confidential: "none" }) });
    const said = JSON.parse(await call(b.tools, "add_todo", { title: "The refund endpoint takes any amount", body: "Seen in the spec.", product_id: b.payments.id, confidential: true }));
    expect(said.filed).toBe(false);
    expect(said.note).toContain(`the owner of ${b.work.ref}`);
    expect(playedAt("jira", JIRA)?.issues ?? []).toHaveLength(0);
    const cards = await openDeferredQuestionsOfSession(b.session.id);
    const card = cards.find((q) => q.header === "Security finding")!;
    expect(card.options.map((o) => o.label)).toEqual(["I'll take it to the team", "Drop it"]);
    expect(card.question).toContain("Seen in the spec.");
  });

  it("refuses a write holding a secret, at the judge, before it leaves", async () => {
    const b = await board();
    await expect(
      call(b.tools, "add_todo", { title: "Leaked key", body: "The key is AKIAIOSFODNN7EXAMPLE in config.", product_id: b.payments.id, confidential: true }),
    ).rejects.toThrow(/Refused at the judge \(a secret\)/);
  });
});

describe("a public tracker", () => {
  it("files only on the session's card, and refuses where the surface raises none", async () => {
    const b = await board({ publicTracker: true });
    const approve = vi.fn(async () => ({ approved: true }));
    const filed = await fileUpstream({ productId: b.payments.id, ...ISSUE, sessionId: b.session.id, ownProductId: b.checkout.id }, { approve });
    expect(filed.filed).toBe(true);
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ kind: "upstream-issue", product: b.payments.name, for: b.work.ref, title: ISSUE.title }));
    // With \`for\` naming another todo, the card is still the filing session's, carrying that ref: it goes where this session's cards go.
    const other = await createTodo(b.checkout.id, "Someone else's work", BY_HUMAN, "");
    approve.mockClear();
    await fileUpstream({ productId: b.payments.id, ...ISSUE, forRef: other.ref, sessionId: b.session.id, ownProductId: b.checkout.id }, { approve });
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ for: other.ref }));
    const declined = await fileUpstream({ productId: b.payments.id, ...ISSUE, sessionId: b.session.id, ownProductId: b.checkout.id }, { approve: async () => ({ approved: false }) });
    expect(declined).toMatchObject({ filed: false, card: "public" });
    await expect(fileUpstream({ productId: b.payments.id, ...ISSUE, sessionId: b.session.id, ownProductId: b.checkout.id })).rejects.toThrow(/Refused at the terms \(tracker\): .*public/);
  });
});

describe("each gate refuses, naming itself", () => {
  const platformSlug = process.env.AFK_HISTORY_PLATFORM;
  afterEach(() => {
    if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
    else process.env.AFK_HISTORY_PLATFORM = platformSlug;
  });

  it("refuses a session of another client", async () => {
    const b = await board();
    const other = await createProduct(`Other ${tag()}`, { clientId: (await createClient(`Other ${tag()}`)).id });
    const tools = await productTools(other.id, (await createSession("product", other.id, "An exploration")).id);
    await expect(call(tools, "add_todo", { ...ISSUE, product_id: b.payments.id })).rejects.toThrow(/Refused at the reach gate: this session may not write to .*ops manager/);
    expect(playedAt("jira", JIRA)?.issues ?? []).toHaveLength(0);
  });

  it("refuses a session on a product its client keeps apart", async () => {
    const b = await board();
    await updateClient(b.acme.id, { productsApart: true });
    await expect(call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id })).rejects.toThrow(/Refused at the reach gate: this session may not write/);
  });

  it("refuses afk's own sessions, though they read every client's work", async () => {
    const b = await board();
    const platform = await createProduct(`Platform ${tag()}`, { clientId: b.acme.id });
    process.env.AFK_HISTORY_PLATFORM = platform.slug;
    const tools = await productTools(platform.id, (await createSession("product", platform.id, "afk exploration")).id);
    await expect(call(tools, "add_todo", { ...ISSUE, product_id: b.payments.id })).rejects.toThrow(/Refused at the reach gate: afk's own sessions write nothing/);
  });

  it("refuses a filing while the agreement isn't accepted, or while the team has paused it", async () => {
    const b = await board({ accepted: false });
    await expect(call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id })).rejects.toThrow(/Refused at the terms \(the agreement\): .*has no accepted Working agreement yet/);
    const c = await board();
    await setAgreementPaused(c.payments.id, new Date().toISOString());
    expect(await workingAgreementInForce(c.payments.id)).toEqual({ inForce: false, why: "paused" });
    // The terms gate asks the tracker before the write (AFK-2656): with no issue labelled, the team has taken the label off, so the pause lifts.
    await call(c.tools, "add_todo", { ...ISSUE, product_id: c.payments.id });
    expect(await workingAgreementInForce(c.payments.id)).toEqual({ inForce: true });
    playTeam("jira", JIRA, "TEST-1", { label: "afk-pause", on: true });
    await expect(call(c.tools, "add_todo", { ...ISSUE, product_id: c.payments.id })).rejects.toThrow(/Refused at the terms \(stop\.label\): .*paused afk with the label afk-pause/);
  });

  it("refuses one past a cap", async () => {
    const b = await board({ terms: TERMS({ open: 1 }) });
    await call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id });
    await expect(call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id })).rejects.toThrow(/Refused at the terms \(volume\.open_at_once\)/);
    const c = await board({ terms: TERMS({ perWeek: 1 }) });
    await call(c.tools, "add_todo", { ...ISSUE, product_id: c.payments.id });
    await expect(call(c.tools, "add_todo", { ...ISSUE, product_id: c.payments.id })).rejects.toThrow(/Refused at the terms \(volume\.new_per_week\)/);
    expect(playedAt("jira", JIRA)!.issues).toHaveLength(2);
  });

  it("lets one of two filings at once take the last place a cap leaves, and refuses the other", async () => {
    const b = await board({ terms: TERMS({ open: 1 }) });
    const both = await Promise.allSettled([1, 2].map(() => fileUpstream({ productId: b.payments.id, ...ISSUE, sessionId: b.session.id, ownProductId: b.checkout.id })));
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(refused.reason)).toMatch(/Refused at the terms \(volume\.open_at_once\)/);
    expect(playedAt("jira", JIRA)!.issues).toHaveLength(1);
  });

  it("closes its claim where the tracker refuses, so the refusal takes no place under a cap", async () => {
    const b = await board({ terms: TERMS({ open: 1 }) });
    trackerDown.now = "refuses";
    await expect(call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id })).rejects.toThrow(/Refused at the adapter: Jira said: PAY's Task needs Team .*Nothing was filed\./);
    trackerDown.now = null;
    const filed = JSON.parse(await call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id }));
    expect(filed.linked.key).toBe("TEST-1");
    const linked = (await getTodo(filed.ref))!;
    expect(linked.body).toContain(`as TEST-1: stub://jira/${JIRA}/TEST-1, for ${b.work.ref}.`);
  });

  it("keeps its claim open and counted where the tracker times out, since it may have filed, and never says nothing was", async () => {
    const b = await board({ terms: TERMS({ open: 1 }) });
    trackerDown.now = "times out";
    const said = await call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id }).catch((e: Error) => e.message);
    trackerDown.now = null;
    expect(said).toMatch(/^Unknown at the adapter: Jira didn't say whether it filed it/);
    expect(said).toContain("It may have been filed, so don't file it again.");
    expect(said).not.toContain("Nothing was filed");
    const ref = /(\w+-\d+) stands for it, open and counted/.exec(said)![1];
    const claim = (await getTodo(ref))!;
    expect(claim).toMatchObject({ state: "open", hold: "issue", issue: null });
    expect(claim.body).toContain("couldn't tell whether it did");
    // It still holds the one place the cap leaves.
    await expect(call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id })).rejects.toThrow(/Refused at the terms \(volume\.open_at_once\)/);
  });

  it("refuses one the judge refuses, naming the section", async () => {
    const b = await board();
    await expect(call(b.tools, "add_todo", { title: "Refactor the payments module", body: "It reads badly.", product_id: b.payments.id })).rejects.toThrow(
      /Refused at the judge \(What not to file\): refactoring suggestions/,
    );
    expect(playedAt("jira", JIRA)?.issues ?? []).toHaveLength(0);
  });

  it("gives the session the judge's whole reason, past research's 300 characters (AFK-9148)", async () => {
    const b = await board();
    expect(LONG_REASON.length).toBeGreaterThan(300);
    const refused = await call(b.tools, "add_todo", { title: "POST /payments: a long-winded note", body: "It restates the spec.", product_id: b.payments.id }).catch((e: Error) => e.message);
    expect(refused).toContain(`Refused at the judge (What not to file): ${LONG_REASON}`);
  });

  it("refuses what a linked todo doesn't take, and an issue's arguments on a managed product", async () => {
    const b = await board();
    await expect(call(b.tools, "add_todo", { ...ISSUE, product_id: b.payments.id, needs: [b.work.ref] })).rejects.toThrow(/leave out needs/);
    await expect(call(b.tools, "add_todo", { ...ISSUE, confidential: true })).rejects.toThrow(/is managed: leave them out/);
  });
});
