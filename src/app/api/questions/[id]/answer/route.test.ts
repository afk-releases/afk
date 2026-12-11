import { afterEach, describe, expect, it, vi } from "vitest";
import { deferQuestion, getDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { createProduct } from "@/lib/store/bound/products";
import { createSession, getSession, setSessionStatus } from "@/lib/store/bound/sessions";
import { recordProofSessionPress, signInPerson } from "@/lib/store/bound/people";
import { PROOF_SESSION_ISSUER, PROOF_SESSION_NAME, PROOF_SESSION_SUBJECT } from "@/lib/proof-session";
import { answeredPayload } from "@/lib/owed-answers";
import { answerDelivery } from "@/lib/answer-delivery";
import { createClient } from "@/lib/store/bound/clients";
import { createProductRepo } from "@/lib/store/bound/products";
import { deleteSetting, getSetting, setSetting } from "@/lib/store/bound/settings";
import { gateVotes } from "@/lib/store/bound/audit";
import { SEED_STAMP_KEY } from "@/lib/hub-seed-keep";
import { PROOF_SESSION_ENV } from "@/lib/proof-session";
import { PROOF_SESSION_ITEM_REFUSAL } from "@/lib/approvals";
import { DELIVERY_TOOL } from "@/lib/transcript";
import { POST } from "./route";

vi.mock("@/lib/git-of-record", async (original) => ({
  ...(await original<typeof import("@/lib/git-of-record")>()),
  readAppReady: async () => ({ appId: 1, slug: "fixture-afk", name: "Fixture afk", htmlUrl: "", clientId: null, owner: "creator-account", pem: "k", createdAt: "" }),
  appOwnerNow: async () => "fixture-org",
}));

afterEach(() => {
  vi.restoreAllMocks();
});

/** A question an ended exploration stored for the user, owned by `owner` where named. */
async function aStoredQuestion(owner: { id: string; name: string } | null = null, toPerson: { id: string; name: string } | null = null) {
  const product = await createProduct(`Answer ${Math.random().toString(36).slice(2)}`);
  const s = await createSession("product", product.id, "Exploration", undefined, owner);
  await setSessionStatus(s.id, "ended");
  return await deferQuestion({
    productId: product.id,
    todoId: null,
    sessionId: s.id,
    question: "Which way should this go?",
    options: [
      { label: "Yes", description: "Go on as planned.", recommended: true },
      { label: "No", description: "Stop and say why." },
    ],
    toPerson,
  });
}

function answer(id: string, body: unknown, headers: Record<string, string> = {}) {
  return POST(new Request(`http://x/api/questions/${id}/answer`, { method: "POST", body: JSON.stringify(body), headers }), {
    params: Promise.resolve({ id }),
  });
}

/*
 * AFK-4709: reaching the asker can wait on a session that is ending, or on
 * a runner a restart spared, past the door's 15 s cut. The answer is
 * recorded first, so the route replies then, and the delivery goes on.
 */
describe("POST /api/questions/[id]/answer", () => {
  it("replies inside the door's cut once the answer is recorded, however long the delivery waits", async () => {
    const q = await aStoredQuestion();
    const deliver = vi.spyOn(answerDelivery, "deliverAnswersOf").mockReturnValue(new Promise(() => {}));
    const began = Date.now();
    const res = await answer(q.id, { labels: ["Yes"], here: true });
    expect(Date.now() - began).toBeLessThan(15_000);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect((await getDeferredQuestion(q.id))!.answeredAt).not.toBeNull();
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ id: q.id, sessionId: q.sessionId }), true);
  });

  it("still delivers, and replies the same where the delivery fails", async () => {
    const q = await aStoredQuestion();
    const deliver = vi.spyOn(answerDelivery, "deliverAnswersOf").mockRejectedValue(new Error("the asker could not be reached"));
    const res = await answer(q.id, { labels: ["No"] });
    expect(res.status).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await getDeferredQuestion(q.id))!.answeredAt).not.toBeNull();
  });

  it("refuses an answer to a question already answered", async () => {
    const q = await aStoredQuestion();
    vi.spyOn(answerDelivery, "deliverAnswersOf").mockResolvedValue(true);
    expect((await answer(q.id, { labels: ["Yes"] })).status).toBe(200);
    expect((await answer(q.id, { labels: ["Yes"] })).status).toBe(409);
  });
});

/*
 * AFK-9601: Proof session, the fixture identity a proof's steps answer as on
 * a staging board, as staging's proxy names it.
 */
describe("POST /api/questions/[id]/answer, as Proof session", () => {
  const proof = () => signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
  const as = async (path: string) => {
    const p = await proof();
    await recordProofSessionPress({ ref: "AFK-9601", personId: p.id, method: "POST", path });
    return { "x-afk-person": `person:${p.id}`, "x-afk-pressed-by": "AFK-9601" };
  };

  it("answers work a person owns without taking it, recorded as its own with the pressing session's ref", async () => {
    const laurence = await signInPerson({ issuer: "https://idp.test", subject: `laurence-${Math.random()}`, name: "Laurence" });
    const q = await aStoredQuestion({ id: laurence.id, name: laurence.name });
    vi.spyOn(answerDelivery, "deliverAnswersOf").mockResolvedValue(true);
    const res = await answer(q.id, { labels: ["Yes"] }, await as(`/api/questions/${q.id}/answer`));
    expect(res.status).toBe(200);
    const answered = (await getDeferredQuestion(q.id))!;
    expect(answered.answeredBy).toEqual({ id: (await proof()).id, name: PROOF_SESSION_NAME });
    expect((await getSession(q.sessionId))!.owner).toEqual({ id: laurence.id, name: "Laurence" });
    // The ref the transcript's event carries, from the request the answer came on.
    expect(answered.pressedBy).toBe("AFK-9601");
    expect(answeredPayload([answered], [], "card").answers[0]).toMatchObject({ pressedBy: "AFK-9601", by: { name: PROOF_SESSION_NAME } });
  });

  it("leaves unowned work unowned", async () => {
    const q = await aStoredQuestion();
    vi.spyOn(answerDelivery, "deliverAnswersOf").mockResolvedValue(true);
    expect((await answer(q.id, { labels: ["No"] }, await as(`/api/questions/${q.id}/answer`))).status).toBe(200);
    expect((await getSession(q.sessionId))!.owner).toBeNull();
  });

  it("is refused a Delivery, a Command and an act handed to a person, which stay a person's", async () => {
    const product = await createProduct(`Answer ${Math.random().toString(36).slice(2)}`);
    const s = await createSession("product", product.id, "Exploration");
    const base = { productId: product.id, todoId: null, sessionId: s.id, options: [{ label: "Accept" }, { label: "Decline" }] };
    const held = [
      await deferQuestion({ ...base, question: "Deliver abc1234 to prd", card: { tool: "deliver", proposal: { target: "prd" } } }),
      await deferQuestion({ ...base, question: "Run it", command: { title: "Run it", why: "x", command: "true", productId: product.id, ref: null } }),
      await deferQuestion({ ...base, question: "Tap the card", hand: { wall: "physical", why: "a hand", tried: "nothing reaches it" } }),
    ];
    for (const q of held) {
      const res = await answer(q.id, { labels: ["Accept"] }, await as(`/api/questions/${q.id}/answer`));
      expect([q.question, res.status]).toEqual([q.question, 403]);
      expect((await getDeferredQuestion(q.id))!.answeredAt).toBeNull();
    }
  });

  /** A fixture product's Pull requests item, and its other Delivery-tool items, for AFK-11839. */
  const deliveryItems = async () => {
    const client = await createClient(`Fixture ${Math.random()}`);
    const product = await createProduct(`Answer ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    await createProductRepo(product.id, "prs", { remoteUrl: "https://github.com/fixture-org/prs.git" });
    const s = await createSession("product", product.id, "Exploration");
    const base = { productId: product.id, todoId: null, sessionId: s.id, options: [{ label: "Accept" }, { label: "Decline" }] };
    const item = (question: string, proposal: object) => deferQuestion({ ...base, question, card: { tool: DELIVERY_TOOL, proposal } as never });
    return {
      pullRequests: () => item("Land prs through pull requests", { kind: "pull-requests", action: "set", product: product.name, repo: "prs", current: null, proposed: "by rebase", method: "rebase", merge: "checks" }),
      others: async () => [
        await item("Deliver abc1234 to stg", { kind: "delivery", target: "stg", commit: "abc1234" }),
        await item("Push prs to afk/line", { kind: "push-branch", action: "set", repo: "prs", proposed: "afk/line" }),
        await item("Declare prd", { kind: "target", action: "declare", name: "prd" }),
      ],
    };
  };

  it("is refused every other Delivery-tool item before anything is recorded (AFK-11839)", async () => {
    for (const q of await (await deliveryItems()).others()) {
      const res = await answer(q.id, { labels: ["Accept"] }, await as(`/api/questions/${q.id}/answer`));
      expect([q.question, res.status, (await res.json()).error]).toEqual([q.question, 403, PROOF_SESSION_ITEM_REFUSAL]);
      expect(await gateVotes(`card:${q.id}`)).toEqual([]);
    }
  });

  it("is refused a Pull requests item on a board that doesn't give it its reach, as production's never does (AFK-11839)", async () => {
    const q = await (await deliveryItems()).pullRequests();
    const res = await answer(q.id, { labels: ["Accept"] }, await as(`/api/questions/${q.id}/answer`));
    expect(res.status).toBe(403);
    expect((await getDeferredQuestion(q.id))!.answeredAt).toBeNull();
  });

  it("accepts a fixture repo's Pull requests item on staging's fixture board, as a Production approver, with the pressing session's ref (AFK-11839)", async () => {
    const stamp = await getSetting(SEED_STAMP_KEY);
    try {
      await setSetting(SEED_STAMP_KEY, "seeded");
      for (const [k, v] of Object.entries({ AFK_HUB: "1", AFK_OIDC_ISSUER: "https://idp-proof.example", AFK_HUB_ADMINS: "[]", [PROOF_SESSION_ENV]: "1", AFK_ENVIRONMENT_STAGING: "1", AFK_REAL_BOARD: "false" })) vi.stubEnv(k, v);
      vi.spyOn(answerDelivery, "deliverAnswersOf").mockResolvedValue(true);
      const q = await (await deliveryItems()).pullRequests();
      const res = await answer(q.id, { labels: ["Accept"] }, await as(`/api/questions/${q.id}/answer`));
      expect(res.status).toBe(200);
      expect((await getDeferredQuestion(q.id))!).toMatchObject({ labels: ["Accept"], pressedBy: "AFK-9601" });
      expect(await gateVotes(`card:${q.id}`)).toMatchObject([{ verdict: "approve", asRole: "Production approver", asSource: "afk, on this fixture board, by AFK-9601's steps" }]);
    } finally {
      vi.unstubAllEnvs();
      if (stamp) await setSetting(SEED_STAMP_KEY, stamp);
      else await deleteSetting(SEED_STAMP_KEY);
    }
  });

  it("marks nobody's answer but its own", async () => {
    const q = await aStoredQuestion();
    vi.spyOn(answerDelivery, "deliverAnswersOf").mockResolvedValue(true);
    const jo = await signInPerson({ issuer: "https://idp.test", subject: `jo-${Math.random()}`, name: "Jo" });
    expect((await answer(q.id, { labels: ["Yes"] }, { "x-afk-person": `person:${jo.id}` })).status).toBe(200);
    expect((await getDeferredQuestion(q.id))!.pressedBy).toBeUndefined();
    expect(answeredPayload([(await getDeferredQuestion(q.id))!], [], "card").answers[0]).not.toHaveProperty("pressedBy");
  });
});

/*
 * AFK-13842: a stored question that names the person it is for is theirs
 * to answer as well as its owner's, and their answer leaves the owner as
 * it was. Anyone else is refused, told both.
 */
describe("POST /api/questions/[id]/answer, a question naming its person", () => {
  const person = async (name: string) => {
    const p = await signInPerson({ issuer: "https://idp.test", subject: `${name}-${Math.random()}`, name });
    return { id: p.id, name: p.name };
  };
  const as = (p: { id: string }) => ({ "x-afk-person": `person:${p.id}` });

  it("takes the named person's answer on work someone else owns, recorded as theirs, and the owner stays", async () => {
    const [sam, bo] = [await person("Sam Okafor"), await person("Bo Lind")];
    const q = await aStoredQuestion(sam, bo);
    vi.spyOn(answerDelivery, "deliverAnswersOf").mockResolvedValue(true);
    expect((await answer(q.id, { labels: ["Yes"] }, as(bo))).status).toBe(200);
    expect((await getDeferredQuestion(q.id))!.answeredBy).toEqual(bo);
    expect((await getSession(q.sessionId))!.owner).toEqual(sam);
  });

  it("still takes its owner's answer", async () => {
    const [sam, bo] = [await person("Sam Okafor"), await person("Bo Lind")];
    const q = await aStoredQuestion(sam, bo);
    vi.spyOn(answerDelivery, "deliverAnswersOf").mockResolvedValue(true);
    expect((await answer(q.id, { labels: ["No"] }, as(sam))).status).toBe(200);
    expect((await getDeferredQuestion(q.id))!.answeredBy).toEqual(sam);
  });

  it("refuses anyone else, naming the person it asks and its owner, and records nothing", async () => {
    const [sam, bo, ana] = [await person("Sam Okafor"), await person("Bo Lind"), await person("Ana Ruiz")];
    const q = await aStoredQuestion(sam, bo);
    const res = await answer(q.id, { labels: ["Yes"] }, as(ana));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/^Only Bo Lind, whom it asks, or Sam Okafor, who owns .+, can answer it\.$/);
    expect((await getDeferredQuestion(q.id))!.answeredAt).toBeNull();
  });

  it("refuses the person a stored question naming nobody isn't for, as before", async () => {
    const [sam, ana] = [await person("Sam Okafor"), await person("Ana Ruiz")];
    const q = await aStoredQuestion(sam);
    const res = await answer(q.id, { labels: ["Yes"] }, as(ana));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/^Only Sam Okafor, who owns .+, can answer it\.$/);
  });

  it("lets the named person's answer take unowned work, as any first answer does", async () => {
    const bo = await person("Bo Lind");
    const q = await aStoredQuestion(null, bo);
    vi.spyOn(answerDelivery, "deliverAnswersOf").mockResolvedValue(true);
    expect((await answer(q.id, { labels: ["Yes"] }, as(bo))).status).toBe(200);
    expect((await getSession(q.sessionId))!.owner).toEqual(bo);
  });
});
