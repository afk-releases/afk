import { describe, expect, it, vi } from "vitest";

/**
 * Asks and teams (AFK-14303, part H of AFK-14150's plan), on the store
 * through the ops manager's own tools: file_ask's judge refuses an Ask that
 * reaches a team, naming file_request, and files one that submits a form,
 * naming its team; show_ask_working's new steps go to the same judge; the
 * team's Inbox item lists an Ask naming the team beside its requests; a team
 * an open Ask names can't be removed; and close_todo's superseded_by closes
 * an Ask won't do, moving its work onto the request that took its place.
 */

// The judge's model call, played: an Ask whose steps email a team is refused, as the rubric's Contact does; a
// verdict line it can't read, or a throw, where the steps ask for one.
const judged: string[] = [];
const duringJudge: { run: (() => Promise<void>) | null } = { run: null };
vi.mock("./ask-judge", async (orig) => ({
  ...(await orig<typeof import("./ask-judge")>()),
  askJudgeFor: () => async (prompt: string) => {
    judged.push(prompt);
    await duringJudge.run?.();
    const ask = prompt.slice(prompt.indexOf("<<<ASK"), prompt.indexOf("ASK>>>"));
    if (/UNREADABLE/.test(ask)) return "Probably fine.";
    if (/THROWS/.test(ask)) throw new Error("the account is at its limit");
    return /email/i.test(ask) ? "Contact: step 2 emails Payments platform's product owner.\nVERDICT: REFUSE" : "A form their process requires.\nVERDICT: ALLOW";
  },
}));

const { createClient } = await import("../store/bound/clients");
const { createProduct, getTodo, setProductRole } = await import("../store/bound/products");
const { createSession } = await import("../store/bound/sessions");
const { createTodo, fileHold, setTodoState } = await import("../store/bound/todo-writes");
const { needsOf } = await import("../store/bound/needs");
const { askTeamIds, asksSuperseded, createTeam, listTeams, removeTeam } = await import("../store/bound/teams");
const { createDoc, setDocAccepted } = await import("../store/bound/docs");
const { productTools } = await import("../harness-mcp");
const { readInbox } = await import("../inbox");
const { heldWords } = await import("../inbox/teams");
const { closeSuperseded } = await import("./supersede");
const { judgeAskOrRefuse } = await import("./ask-team");
const { briefCut, briefPayload } = await import("../team-brief");
const { settledRows } = await import("../inbox");
const { listInboxPushes, recordInboxArrival, recordInboxGone } = await import("../store/bound/inbox-pushes");
const { EVERYTHING } = await import("../sight");
const { BY_HUMAN, BY_PLATFORM } = await import("../domain/todos");
import type { HarnessTool, TextTool } from "../harness-tool";
import type { TodoRequest } from "../domain/requests";

const tag = () => Math.random().toString(36).slice(2, 8);

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}
const call = async (tools: HarnessTool[], name: string, args: object) => String(await tool(tools, name).run(args as never));

const WORKING = { wall: "not_invited", platform: "Payments portal", why: "The portal takes change forms only through its web form", tried: "https://docs.example.com/api/reference" };
const FORM = [{ text: "Open **Change requests** on the payments portal." }, { text: "Fill in the refund webhook's callback URL and press **Submit**." }];
const EMAIL = [{ text: "Open the drafted message below." }, { text: "Send it by email to Payments platform's product owner, and paste their reply here." }];

/** Acme's shop with its ops manager, a piece of work, and the team Payments platform; and a second client, Globex, with a team of its own. */
async function board() {
  const acme = await createClient(`Acme ${tag()}`);
  const shop = await createProduct(`Shop ${tag()}`, { clientId: acme.id });
  await setProductRole(shop.id, "ops_manager", true);
  const policy = await createDoc({ productId: shop.id, roleJob: "ops_manager" }, "Ops policy", "On stg: logs and get.");
  await setDocAccepted(policy.id, true);
  const ops = await createSession("product", shop.id, "Ops", "ops_manager");
  const tools = await productTools(shop.id, ops.id);
  const team = await createTeam({ clientId: acme.id, name: "Payments platform", people: [{ name: "Hannah Webb", role: "Product owner" }], holderPersonId: null, productIds: [], by: null });
  const work = await createTodo(shop.id, "Prove card refunds on staging", BY_HUMAN, "");
  const globex = await createClient(`Globex ${tag()}`);
  const other = await createTeam({ clientId: globex.id, name: "Globex billing", people: [], holderPersonId: null, productIds: [], by: null });
  return { acme, shop, tools, team, work, other };
}

/** A request to the team, as file_request files one, for `forRefs`. */
async function request(productId: string, teamId: string, title: string, forRefs: string[]) {
  const req: TodoRequest = { teamId, kind: "have_done", need: title, why: "The work needs it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null };
  return (await fileHold({ productId, hold: "request", title, body: "", action: null, check: null, request: req, filedBy: { creator: "agent", sessionId: null }, forTodos: forRefs })).hold;
}

/** The asks on a product, by title. */
async function asksTitled(productId: string, title: string) {
  const { listOpenHoldsIn } = await import("../store/bound/products");
  return (await listOpenHoldsIn([productId])).filter((t) => t.hold === "ask" && t.title === title);
}

describe("file_ask's judge (AFK-14303, criteria 1 and 2)", () => {
  it("refuses an Ask that emails a team, naming file_request, and files nothing", async () => {
    const b = await board();
    const said = await call(b.tools, "file_ask", { title: "Ask Payments platform for the callback", steps: EMAIL, ...WORKING, for: [b.work.ref] }).catch((e: Error) => e.message);
    expect(said).toBe(
      "afk's judge refused this ask, so nothing was filed: step 2 emails Payments platform's product owner. An ask never reaches a team: what the work needs from a team is a request, which file_request files and whoever holds that team's relationship raises in their own words. Never draft the message, pick the channel or name the sender. A form their process requires is still an ask: its steps submit the form.",
    );
    expect(await asksTitled(b.shop.id, "Ask Payments platform for the callback")).toEqual([]);
    expect((await needsOf(b.work.id)).needs).toEqual([]);
  });

  it("files an Ask that submits the team's form, naming the team, and shows the judge the steps, the team and the client's teams", async () => {
    const b = await board();
    judged.length = 0;
    const filed = JSON.parse(await call(b.tools, "file_ask", { title: "Submit the payment provider's change form", steps: FORM, ...WORKING, team: "payments PLATFORM", for: [b.work.ref] }));
    expect(filed.team).toBe("Payments platform");
    const ask = (await getTodo(filed.ref))!;
    expect([ask.hold, (await askTeamIds([ask.id])).get(ask.id)]).toEqual(["ask", b.team.id]);
    expect((await needsOf(b.work.id)).needs.map((t) => t.ref)).toEqual([ask.ref]);
    expect(judged).toHaveLength(1);
    expect(judged[0]).toContain("<<<ASK\nTitle: Submit the payment provider's change form\nWhy the work needs it: (not given)\nSteps:\n1. Open **Change requests** on the payments portal.\n2. Fill in the refund webhook's callback URL and press **Submit**.\nASK>>>");
    expect(judged[0]).toContain("<<<TEAM\nPayments platform\nTEAM>>>");
    expect(judged[0]).toContain("<<<TEAMS\n- Payments platform, running none\nTEAMS>>>");
    expect(judged[0]).not.toContain("Globex billing");
  });

  it("refuses where the judge gives no verdict or can't be asked, filing nothing", async () => {
    const b = await board();
    const unread = await call(b.tools, "file_ask", { title: "Unread", steps: [{ text: "UNREADABLE step." }], ...WORKING, for: [b.work.ref] }).catch((e: Error) => e.message);
    expect(unread).toBe("afk's judge didn't pass this ask, so nothing was filed: afk's judge gave no verdict. Call it again shortly.");
    const threw = await call(b.tools, "file_ask", { title: "Threw", steps: [{ text: "THROWS step." }], ...WORKING, for: [b.work.ref] }).catch((e: Error) => e.message);
    expect(threw).toBe("afk's judge didn't pass this ask, so nothing was filed: afk's judge could not be asked (the account is at its limit). Call it again shortly.");
    expect([...(await asksTitled(b.shop.id, "Unread")), ...(await asksTitled(b.shop.id, "Threw"))]).toEqual([]);
  });

  it("refuses a team the client lacks, another client's included, naming the teams it has, before the judge reads", async () => {
    const b = await board();
    judged.length = 0;
    const said = await call(b.tools, "file_ask", { title: "Globex's form", steps: FORM, ...WORKING, team: "Globex billing", for: [b.work.ref] }).catch((e: Error) => e.message);
    expect(said).toMatch(/^Globex billing is not a team of Acme \w+, and an ask names only a team afk knows\. Its teams: Payments platform\. Propose the team with ask_questions' `teams` for a person to add, never add it yourself\.$/);
    expect(judged).toEqual([]);
    expect(await asksTitled(b.shop.id, "Globex's form")).toEqual([]);
  });

  it("files nothing where the team is removed while the judge reads", async () => {
    const b = await board();
    duringJudge.run = async () => void (await removeTeam(b.team.id));
    try {
      const said = await call(b.tools, "file_ask", { title: "Raced form", steps: FORM, ...WORKING, team: "Payments platform", for: [b.work.ref] }).catch((e: Error) => e.message);
      expect(said).toBe("Payments platform was removed while this ask was being filed, so nothing was filed. Ask a person which team the act is for now (ask_questions), or file it naming no team.");
    } finally {
      duringJudge.run = null;
    }
    expect(await asksTitled(b.shop.id, "Raced form")).toEqual([]);
    expect(await listTeams(b.acme.id)).toEqual([]);
  });
});

describe("what the judge never reads (AFK-14303)", () => {
  it("skips a click op on afk's own Settings, and a rewrite that gives no new steps", async () => {
    const b = await board();
    judged.length = 0;
    await judgeAskOrRefuse({ sessionId: "s", productId: b.shop.id, title: "Turn on Click ops", body: undefined, steps: EMAIL, team: null, filing: "filed", settings: true });
    const filed = JSON.parse(await call(b.tools, "file_ask", { title: "Submit the change form", steps: FORM, ...WORKING, for: [b.work.ref] }));
    judged.length = 0;
    await call(b.tools, "show_ask_working", { ask: filed.ref, ...WORKING, why: "The portal takes change forms through its own form alone" });
    expect(judged).toEqual([]);
    expect((await getTodo(filed.ref))!.askWorking?.why).toBe("The portal takes change forms through its own form alone");
  });
});

describe("show_ask_working's new steps go to the judge (AFK-14303)", () => {
  it("refuses a rewrite into team contact, leaving the ask's steps and working as they were, and takes a rewrite that submits a form", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "file_ask", { title: "Submit the change form", steps: FORM, ...WORKING, for: [b.work.ref] }));
    const before = (await getTodo(filed.ref))!;
    const said = await call(b.tools, "show_ask_working", { ask: filed.ref, steps: EMAIL, ...WORKING, why: "A different why" }).catch((e: Error) => e.message);
    expect(said).toMatch(/^afk's judge refused this ask, so the ask was left as it was: step 2 emails/);
    const after = (await getTodo(filed.ref))!;
    expect([after.askSteps, after.askWorking]).toEqual([before.askSteps, before.askWorking]);
    await call(b.tools, "show_ask_working", { ask: filed.ref, steps: [{ text: "Open **Change requests** on the portal and press **Submit**." }], ...WORKING });
    expect((await getTodo(filed.ref))!.askSteps!.map((s) => s.text)).toEqual(["Open **Change requests** on the portal and press **Submit**."]);
  });
});

describe("an Ask naming its team, on the team's Inbox item (AFK-14303, criterion 4)", () => {
  it("makes an item while only the Ask is open, counts it apart beside requests, lists it on the brief, and leaves once both close", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "file_ask", { title: "Submit the change form", steps: FORM, ...WORKING, team: "Payments platform", for: [b.work.ref] }));
    const item = async () => (await readInbox()).items.find((i) => i.key === `team:${b.team.id}`);
    const alone = (await item())!;
    expect([alone.subject, alone.snippet.split(" · ")[0], alone.team?.requests, alone.team?.asks, alone.team?.news, alone.team?.places]).toEqual(["1 Ask", "1 todo waiting", 0, 1, "a new Ask", [b.shop.id]]);
    const other = await createTodo(b.shop.id, "Take refunds after 30 days", BY_HUMAN, "");
    const req = await request(b.shop.id, b.team.id, "Allow the staging callback URL", [other.ref]);
    const both = (await item())!;
    expect([both.subject, both.snippet.split(" · ")[0], both.team?.news]).toEqual(["1 open request · 1 Ask", "2 todos waiting", "a new request"]);
    const client = { id: b.acme.id, slug: "acme", name: "Acme", productsApart: false };
    const brief = briefCut(await briefPayload((await listTeams(b.acme.id))[0], client), EVERYTHING, null);
    expect(brief.requests.map((r) => r.ref)).toEqual([req.ref]);
    expect(brief.asks.map((a) => [a.ref, a.title, a.ticked, a.unblocks.map((w) => w.ref), a.opens])).toEqual([[filed.ref, "Submit the change form", { done: 0, of: 2 }, [b.work.ref], true]]);
    await call(b.tools, "close_todo", { todo_id: filed.ref, outcome: "wont_do" });
    expect((await item())!.subject).toBe("1 open request");
  });

  it("cuts an Ask for a reader as a request: dropped and counted where the client keeps its products apart and the reader can't open them", async () => {
    const b = await board();
    await call(b.tools, "file_ask", { title: "Submit the change form", steps: FORM, ...WORKING, team: "Payments platform", for: [b.work.ref] });
    const whole = await briefPayload((await listTeams(b.acme.id))[0], { id: b.acme.id, slug: "acme", name: "Acme", productsApart: true });
    const nobody = briefCut(whole, { all: null, clients: { [b.acme.id]: "viewer" }, products: {} }, null);
    expect([nobody.asks, nobody.hiddenRequests]).toEqual([[], 1]);
  });
});

describe("the item's subject (AFK-14303)", () => {
  it("counts requests and Asks apart, each in the plural past one, and leaves out what is none", () => {
    expect([heldWords(3, 1), heldWords(1, 2), heldWords(0, 1), heldWords(2, 0)]).toEqual(["3 open requests · 1 Ask", "1 open request · 2 Asks", "1 Ask", "2 open requests"]);
  });
});

describe("removing a team an open Ask names (AFK-14303)", () => {
  it("is refused, naming the Ask, until the Ask closes", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "file_ask", { title: "Submit the change form", steps: FORM, ...WORKING, team: "Payments platform", for: [b.work.ref] }));
    await expect(removeTeam(b.team.id)).rejects.toThrow(`This team is named by open Ask: ${filed.ref} Submit the change form. Close it first.`);
    await call(b.tools, "close_todo", { todo_id: filed.ref, outcome: "wont_do" });
    expect(await removeTeam(b.team.id)).toBe(true);
  });
});

describe("an Ask closed as superseded (AFK-14303, criterion 5)", () => {
  it("closes it won't do, moves its work onto the request, and reads \"Superseded by <ref>, a request to <team>\" once the team is gone", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "file_ask", { title: "Get the staging callback URL allowed", steps: FORM, ...WORKING, for: [b.work.ref] }));
    const req = await request(b.shop.id, b.team.id, "Allow the staging callback URL", []);
    const closed = JSON.parse(await call(b.tools, "close_todo", { todo_id: filed.ref, superseded_by: req.ref }));
    expect([closed.state, closed.outcome]).toEqual(["closed", "wont_do"]);
    expect((await needsOf(b.work.id)).needs.map((t) => t.ref)).toEqual([req.ref]);
    const ask = (await getTodo(filed.ref))!;
    expect(ask.body).toContain(`Superseded by ${req.ref}, a request to Payments platform.`);
    expect((await asksSuperseded([ask.id])).get(ask.id)).toEqual({ requestRef: req.ref, team: "Payments platform" });
    // History's row, as the push tick writes it when the item leaves, once the request is closed and the team gone.
    await setTodoState(BY_PLATFORM, req.id, "closed", "wont_do");
    expect(await removeTeam(b.team.id)).toBe(true);
    const key = `ask:${ask.id}`;
    const before = new Date(Date.now() - 60_000).toISOString();
    await recordInboxArrival(key, null, before, before);
    await recordInboxGone(key, new Date().toISOString());
    const [row] = await settledRows((await listInboxPushes()).filter((r) => r.key === key));
    expect(row.settled).toMatchObject({ how: `Superseded by ${req.ref}, a request to Payments platform`, then: "" });
  });

  it("refuses outcome done, a todo that isn't a request, a closed request and another client's, writing nothing", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "file_ask", { title: "A form", steps: FORM, ...WORKING, for: [b.work.ref] }));
    const req = await request(b.shop.id, b.team.id, "Allow the staging callback URL", []);
    const refused = (args: object) => call(b.tools, "close_todo", { todo_id: filed.ref, ...args }).catch((e: Error) => e.message);
    expect(await refused({ superseded_by: req.ref, outcome: "done" })).toBe("an ask superseded by a request closes won't do, never done: call close_todo again with outcome wont_do, or without outcome");
    expect(await refused({ superseded_by: b.work.ref })).toBe(`${b.work.ref} is not a request: superseded_by takes the ref of the request file_request filed in the ask's place`);
    const gone = await request(b.shop.id, b.team.id, "An old ask of theirs", []);
    await setTodoState(BY_PLATFORM, gone.id, "closed", "wont_do");
    expect(await refused({ superseded_by: gone.ref })).toBe(`${gone.ref} is closed, and only an open request takes over the work waiting on ${filed.ref}`);
    const globexShop = await createProduct(`Globex shop ${tag()}`, { clientId: b.other.clientId });
    const elsewhere = await request(globexShop.id, b.other.id, "Their form", []);
    expect(await refused({ superseded_by: elsewhere.ref })).toBe(`${elsewhere.ref} is on another client's product than ${filed.ref}`);
    expect(await refused({ superseded_by: b.work.ref.replace(/\d+$/, "999999") })).toMatch(/is not a request/);
    expect([(await getTodo(filed.ref))!.state, (await needsOf(b.work.id)).needs.map((t) => t.ref)]).toEqual(["open", [filed.ref]]);
    expect(await refused({ todo_id: b.work.ref, superseded_by: req.ref })).toBe(`superseded_by closes an open ask, and ${b.work.ref} is not one`);
    expect(await refused({ superseded_by: req.ref, reopen: true })).toBe("superseded_by closes an ask, so it never goes with reopen: true");
  });

  it("refuses in the supersede's own transaction an ask or a request closed since the caller read them, moving nothing", async () => {
    const b = await board();
    const filed = JSON.parse(await call(b.tools, "file_ask", { title: "A form", steps: FORM, ...WORKING, for: [b.work.ref] }));
    const req = await request(b.shop.id, b.team.id, "Allow the staging callback URL", []);
    const ask = (await getTodo(filed.ref))!;
    // The request closes after the ask and the request were read: the store reads it closed and writes nothing.
    await setTodoState(BY_PLATFORM, req.id, "closed", "wont_do");
    await expect(closeSuperseded(ask, { superseded_by: req.ref }, BY_PLATFORM, null)).rejects.toThrow(`${req.ref} is closed, and only an open request takes over the work waiting on ${filed.ref}`);
    // The ask closes after it was read: refused too.
    const open = await request(b.shop.id, b.team.id, "Another need", []);
    await setTodoState(BY_PLATFORM, ask.id, "closed", "done");
    await expect(closeSuperseded(ask, { superseded_by: open.ref }, BY_PLATFORM, null)).rejects.toThrow(`superseded_by closes an open ask, and ${filed.ref} is not one`);
    expect([(await getTodo(filed.ref))!.outcome, (await needsOf(b.work.id)).needs.map((t) => t.ref), (await asksSuperseded([ask.id])).size]).toEqual(["done", [filed.ref], 0]);
  });
});
