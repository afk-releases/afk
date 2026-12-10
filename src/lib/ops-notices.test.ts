import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAmendment, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { listDocVersions } from "@/lib/store/bound/doc-versions";
import { createDoc, getDoc, setDocAccepted, updateDoc } from "@/lib/store/bound/docs";
import { addGroupMapping } from "@/lib/store/bound/roles";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { OPS_POLICY_TITLE } from "@/lib/domain/sessions";
import { PERSON_HEADER } from "@/lib/sign-in";
import { signInOnHub } from "@/lib/hub-sign-in";
import { readInbox } from "@/lib/inbox";
import { readHistory } from "@/lib/inbox-history";
import { amendmentDetail } from "@/lib/inbox/amendments";
import { amendmentsAnsweredTask } from "@/lib/wakes";
import { OPS_NARROWING_RUBRIC } from "@/lib/narrowing";
import { opsManagerTools } from "@/lib/tools/ops-manager";
import { POST as answer } from "@/app/api/products/[id]/amendments/[amendmentId]/route";
import "@/lib/session-manager"; // hands the launch specs and their hooks their manager (AFK-5218)

/*
 * AFK-13648: an Ops policy change the ops manager files as narrowing goes to
 * afk's judge on the policy's own rubric; found narrowing, it is written at
 * once and reaches the user as a notice in History with Undo, as a Security
 * standard narrowing does (AFK-7227). A widening, a new target, or anything
 * code holds, stays an amendment the user accepts.
 */

const turns = vi.hoisted(() => ({ asked: [] as { call: string; prompt: string; rubric: string }[], say: "VERDICT: NARROWS" as string | null }));
vi.mock(import("@/lib/one-turn"), async (actual) => ({
  ...(await actual()),
  oneTurnOrWhy: async (ask: { call: string; prompt: string; rubric: string }) => {
    turns.asked.push({ call: ask.call, prompt: ask.prompt, rubric: ask.rubric });
    return turns.say === null ? { why: "the scripted call failed" } : { said: turns.say };
  },
}));
vi.mock(import("@/lib/session-pick"), async (actual) => ({
  ...(await actual()),
  ownCallAccount: async () => ({ id: "judge-account", provider: "anthropic" }) as never,
}));
// Whose document it was hears an Undo through a live or woken session, which these tests don't start.
const told = vi.hoisted(() => [] as string[]);
vi.mock(import("@/lib/sitting"), async (actual) => ({
  ...(await actual()),
  tellOwnerOfAmendments: async (_productId: string, whose: string) => {
    told.push(whose);
  },
}));

const SOAK = "soak: stg-hub 2h, rounds 3, restarts 1 with restart-stg-hub";
const POLICY = [
  "This policy holds what afk's sessions may do, and changes only by an amendment the user accepts, with one exception: a change that only narrows may be written as a notice.",
  "",
  "## Delivery",
  "",
  "- Sessions may read staging's logs.",
  "",
  "## Always the user's own hand",
  "",
  "- DNS delegation at the registrar.",
  "",
  "## Schedule",
  "",
  "```ops-schedule",
  "deliver: stg-hub by afk, ask-data",
  "soak: 12h",
  SOAK,
  "```",
  "",
].join("\n");
/** AFK-12855's shape: staging's soak asks a release build of the candidate. */
const BUILD = { title: "Require a release build in staging's soak", body: "WHY-TEXT: a candidate that won't build never reaches the hub.", old_string: SOAK, new_string: `${SOAK}, build` };

const run = async (tools: { name: string; run: (a: never) => unknown }[], name: string, args: Record<string, unknown>) =>
  JSON.parse((await tools.find((t) => t.name === name)!.run(args as never)) as string);

/** A product with an accepted Ops policy, its ops manager's tools and a work todo a trust todo can hold. */
async function board() {
  const product = await createProduct(`Ops notice ${randomUUID().slice(0, 8)}`);
  await setProductRole(product.id, "ops_manager", true);
  const doc = await createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, POLICY);
  await setDocAccepted(doc.id, true);
  const ops = await createSession("product", product.id, "Ops", "ops_manager");
  const tools = opsManagerTools(product.id, ops.id);
  const work = await createTodo(product.id, "Deploy prd", BY_HUMAN);
  return { product, doc, tools, work };
}

async function ada(productId: string) {
  const iss = `https://idp-${randomUUID()}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
  const policy = `afk-policy-${randomUUID().slice(0, 8)}`;
  await addGroupMapping({ value: policy, scope: { kind: "product", id: productId }, role: "policy", by: null });
  return await signInOnHub({ issuer: iss, subject: "ada", name: "Ada Lovelace", email: null, groups: [policy], signedInAt: new Date().toISOString() });
}

const undo = (productId: string, amendmentId: string, who: string, note: string) =>
  answer(
    new Request(`http://x/api/products/${productId}/amendments/${amendmentId}`, {
      method: "POST",
      headers: { "content-type": "application/json", [PERSON_HEADER]: who },
      body: JSON.stringify({ outcome: "undone", note }),
    }),
    { params: Promise.resolve({ id: productId, amendmentId }) },
  );

beforeEach(() => {
  told.length = 0;
  turns.asked.length = 0;
  turns.say = "It asks more of staging before a release reaches the hub.\nVERDICT: NARROWS";
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("an Ops policy change the ops manager files as narrowing", () => {
  it("goes to afk's judge on the policy's rubric, which reads the whole policy and the lines, never the title, body or why", async () => {
    const { tools } = await board();
    await run(tools, "file_trust", { ...BUILD, narrowing: true });
    expect(turns.asked).toHaveLength(1);
    expect(turns.asked[0]).toMatchObject({ call: "narrowing-judge", rubric: OPS_NARROWING_RUBRIC });
    expect(turns.asked[0].prompt).toContain(POLICY);
    expect(turns.asked[0].prompt).toContain(`${SOAK}, build`);
    expect(turns.asked[0].prompt).not.toContain("WHY-TEXT");
    expect(turns.asked[0].prompt).not.toContain(BUILD.title);
  });

  it("found narrowing, is written with no amendment, closes its trust todo, and reaches History as an Ops policy notice with Undo", async () => {
    const { tools, doc, product } = await board();
    const filed = await run(tools, "file_trust", { ...BUILD, narrowing: true });
    expect(filed).toMatchObject({ written: true, notice: expect.stringContaining("written into the Ops policy") });
    expect((await getDoc(doc.id))!.content).toBe(POLICY.replace(SOAK, `${SOAK}, build`));
    expect((await listDocVersions(doc.id)).versions[0]).toMatchObject({ kind: "notice" });
    const trust = (await getTodo(filed.ref))!;
    expect(trust).toMatchObject({ state: "closed", outcome: "done" });
    const a = (await getAmendment(filed.amendment))!;
    expect(a).toMatchObject({ document: "ops_manager", outcome: "accepted", answeredBy: null, notice: { undone: null } });
    const inbox = await readInbox();
    expect(inbox.items.some((i) => i.key.includes(a.id))).toBe(false);
    expect(inbox.notices).toContainEqual({ key: `notice:${a.id}`, productId: product.id });

    const row = (await readHistory(null, 50, new Set([product.id]))).items.find((i) => i.notice?.id === a.id)!;
    expect(row).toMatchObject({ subject: "Ops policy narrowed", title: BUILD.title, from: { lead: `${product.name} ops manager` }, settled: { how: "Written · Undo available" } });
    expect((await amendmentDetail(a)).notice).toMatchObject({ undo: "available", judged: "It asks more of staging before a release reaches the hub." });
  });

  it("is undone by a person's press: the old lines back, the row reading Undone, and the ops manager told", async () => {
    const { tools, doc, product } = await board();
    const filed = await run(tools, "file_trust", { ...BUILD, narrowing: true });
    const person = await ada(product.id);
    const res = await undo(product.id, filed.amendment, `person:${person.id}`, "Staging's cell can't build yet.");
    expect(res.status).toBe(200);
    expect((await getDoc(doc.id))!.content).toBe(POLICY);
    expect((await listDocVersions(doc.id)).versions[0]).toMatchObject({ kind: "undo" });
    await vi.waitFor(() => expect(told).toEqual(["ops_manager"]));
    const row = (await readHistory(null, 50, new Set([product.id]))).items.find((i) => i.notice?.id === filed.amendment)!;
    expect(row.settled).toMatchObject({ how: "Undone", by: { id: person.id } });
    expect((await undo(product.id, filed.amendment, `person:${person.id}`, "again")).status).toBe(409);
  });

  it("reads Written, with no Undo, once the policy changes again in those lines", async () => {
    const { tools, doc, product } = await board();
    const filed = await run(tools, "file_trust", { ...BUILD, narrowing: true });
    await updateDoc(doc.id, { content: (await getDoc(doc.id))!.content.replace(`${SOAK}, build`, `${SOAK}, build, again 1`) });
    const row = (await readHistory(null, 50, new Set([product.id]))).items.find((i) => i.notice?.id === filed.amendment)!;
    expect(row.settled).toEqual({ how: "Written", at: null, then: "" });
  });
});

describe("an Ops policy change that does more than narrow stays an amendment", () => {
  it("a widening the judge finds, holding its work", async () => {
    const { tools, doc, work } = await board();
    turns.say = "It lets sessions read production's logs.\nVERDICT: AMENDMENT";
    const filed = await run(tools, "file_trust", { title: "Let sessions read production's logs", body: "why", for: [work.ref], old_string: "read staging's logs", new_string: "read staging's and production's logs", narrowing: true });
    expect(filed).toMatchObject({ written: false, amendment_waits: expect.stringMatching(/does more than narrow: It lets sessions read production's logs\./) });
    const trust = (await getTodo(filed.ref))!;
    expect(trust.state).toBe("open");
    expect(filed.holds).toEqual([work.ref]);
    const pending = (await pendingAmendmentFor(trust.id))!;
    expect(pending).toMatchObject({ document: "ops_manager", outcome: null, notice: null });
    expect((await readInbox()).items.find((i) => i.key === `amendment:${pending.id}`)).toMatchObject({ subject: "Ops policy amendment" });
    expect((await getDoc(doc.id))!.content).toBe(POLICY);
  });

  it("a new delivery target, which code holds before any judge", async () => {
    const { tools, work } = await board();
    const filed = await run(tools, "file_trust", { title: "Let afk deliver prd", body: "why", for: [work.ref], old_string: "soak: 12h\n", new_string: "soak: 12h\ndeliver: prd by ops_manager, ask\n", narrowing: true });
    expect(filed).toMatchObject({ written: false, amendment_waits: expect.stringMatching(/code holds it as not narrowing: it changes the schedule's `deliver` line/) });
    expect(turns.asked).toEqual([]);
  });

  it("an act taken out of what the user keeps, which code holds before any judge", async () => {
    const { tools, work } = await board();
    const filed = await run(tools, "file_trust", { title: "Let the ops manager delegate DNS", body: "why", for: [work.ref], old_string: "- DNS delegation at the registrar.\n", new_string: "", narrowing: true });
    expect(filed).toMatchObject({ written: false, amendment_waits: expect.stringMatching(/under Always the user's own hand/) });
    expect(turns.asked).toEqual([]);
  });

  it("an ordinary amendment, unmarked, as before", async () => {
    const { tools, work } = await board();
    const filed = await run(tools, "file_trust", { title: "Let sessions read production's logs", body: "why", for: [work.ref], old_string: "read staging's logs", new_string: "read staging's and production's logs" });
    expect(filed.written).toBeUndefined();
    expect(turns.asked).toEqual([]);
    expect(await pendingAmendmentFor((await getTodo(filed.ref))!.id)).toMatchObject({ document: "ops_manager", notice: null });
  });
});

describe("file_trust's for and its mark", () => {
  it("refuses an unmarked amendment that holds no work", async () => {
    const { tools } = await board();
    await expect(run(tools, "file_trust", { title: "Let sessions read production's logs", body: "why", old_string: "read staging's logs", new_string: "read prd's logs" })).rejects.toThrow(/for names the work this amendment holds/);
  });

  it("refuses the mark on an unmanaged product's Working agreement", async () => {
    const product = await createProduct(`Team's ${randomUUID().slice(0, 8)}`, { managed: false });
    await setProductRole(product.id, "ops_manager", true);
    const ops = await createSession("product", product.id, "Ops", "ops_manager");
    await expect(run(opsManagerTools(product.id, ops.id), "file_trust", { ...BUILD, narrowing: true })).rejects.toThrow(/a Working agreement takes no narrowing/);
    expect(turns.asked).toEqual([]);
  });
});

describe("the ops manager hears an Undo as the user's word against the change", () => {
  it("names who undid it and their reason, and never asks it to close the trust todo as accepted", () => {
    const task = String(amendmentsAnsweredTask([{ trustRef: "AFK-1", trustTitle: "Require a build", outcome: "accepted", note: null, undone: { note: "Not yet.", by: "Ada Lovelace" } }]));
    expect(task).toContain('- AFK-1 ("Require a build"): afk\'s judge wrote it as a notice, and Ada Lovelace undid it, so its old lines are back in the Ops policy. Their reason: "Not yet."');
    expect(task).toContain("never file it as narrowing again");
    expect(task).not.toContain("Close AFK-1");
    expect(task).not.toContain("accepted. The platform has written it");
  });
});
