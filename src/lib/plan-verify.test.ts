import { afterEach, describe, expect, it, vi } from "vitest";
import { getDesign, publishDesign } from "@/lib/store/bound/designs";
import { createDoc, getDoc, updateDoc } from "@/lib/store/bound/docs";
import { planVerificationsOf } from "@/lib/store/bound/plan-verifications";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { explorationDocsTools } from "./tools/docs";
import { verifyTools } from "./tools/verify";
import type { HarnessTool, TextTool } from "./harness-tool";
import "./session-manager"; // hands the launch specs their manager (AFK-5218)
import { sessionTells } from "./session-tells";
import { sessionStarts } from "./session-starts";
import { lapseLostPlanVerifies } from "./plan-verify";
import { planVerifyTask } from "./wakes";
import type { PlanVerification } from "./domain/chrome-status";

/**
 * A plan Verify (AFK-1750, T9 of AFK-1676's plan): make_plan refuses an
 * exploration's draft until a plan Verify has passed it as it stands, and
 * the verdict reaches the exploration as a message.
 */

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

let n = 0;

/** An exploration on a product, a draft of its own, and the plan Verify sessions its rounds would start, stood in for. */
async function aDraft() {
  const product = await createProduct(`A planned product ${++n}`);
  const exploration = await createSession("product", product.id, "Plan tap to pay");
  const draft = await createDoc({ sessionId: exploration.id }, "Tap to pay", "1. Store the card number in the todo body.");
  const tools = explorationDocsTools({ productId: product.id }, exploration.id);
  const started: PlanVerification[] = [];
  let verifier = 0;
  vi.spyOn(sessionStarts, "startVerifyRound").mockImplementation(async (kind, round) => {
    expect(kind).toBe("plan");
    const v = round as PlanVerification;
    const s = await createSession("product", product.id, `Verify ${++verifier}`, "verify");
    const { bornPlanVerify } = await import("./plan-verify");
    await bornPlanVerify(v.id, s.id);
    started.push({ ...v, sessionId: s.id });
    return null;
  });
  const told = vi.spyOn(sessionTells, "tellAsker").mockResolvedValue("told");
  const said = () => told.mock.calls.map(([asker, message]) => ({ asker, text: String((message as (ref: string) => string)("AFK-1")) }));
  const verdict = async (round: number, args: Record<string, unknown>) =>
    JSON.parse(await tool(verifyTools(started[round - 1].sessionId!), "record_verify").run({ findings: [], ...args } as never));
  return { product, exploration, draft, tools, started, said, verdict };
}

const finding = { id: "F1", kind: "security", severity: "blocker", rule: "Security standard: no secret in a todo body", where: "part 1", why: "a body is read by every session", fix: "keep a token, not the number" };

afterEach(() => vi.restoreAllMocks());

describe("a plan Verify (AFK-1750)", () => {
  it("refuses make_plan until a plan Verify passes the draft, and the finding reaches the exploration", async () => {
    const { exploration, draft, tools, started, said, verdict } = await aDraft();
    const make = () => tool(tools, "make_plan").run({ doc_id: draft.id } as never);

    await expect(make()).rejects.toThrow(/has no plan Verify pass on it as it stands: no plan Verify has read it.*verify_plan/);

    const asked = JSON.parse(await tool(tools, "verify_plan").run({ doc_id: draft.id, context: "Laurence chose tokens" } as never));
    expect(asked).toMatchObject({ round: 1, state: "started" });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ explorationSessionId: exploration.id, docId: draft.id, round: 1, context: "Laurence chose tokens" });
    // Asked again while it reads: the same round, not a second.
    expect(JSON.parse(await tool(tools, "verify_plan").run({ doc_id: draft.id } as never))).toMatchObject({ round: 1, state: "already under way" });
    await expect(make()).rejects.toThrow(/round 1 is under way/);

    expect(await verdict(1, { verdict: "send_back", findings: [finding] })).toMatchObject({ round: 1, outcome: "sent_back", findings: 1 });
    expect(said()).toHaveLength(1);
    expect(said()[0].asker).toEqual({ todoId: null, sessionId: exploration.id });
    expect(said()[0].text).toMatch(/sent round 1 of "Tap to pay" .* back with 1 finding.*put it to the user.*verify_plan/);
    expect(said()[0].text).toContain("keep a token, not the number");
    await expect(make()).rejects.toThrow(/sent round 1 back/);
    // Its round is over: the Verify records nothing more.
    await expect(tool(verifyTools(started[0].sessionId!), "record_verify").run({ verdict: "pass", findings: [] } as never)).rejects.toThrow(/already ended/);

    await updateDoc(draft.id, { content: "1. Store a payment token in the todo body." });
    expect(JSON.parse(await tool(tools, "verify_plan").run({ doc_id: draft.id } as never))).toMatchObject({ round: 2, state: "started" });
    expect(await verdict(2, { verdict: "pass", note: "the token holds" })).toMatchObject({ outcome: "passed" });
    expect(said()[1].text).toMatch(/passed round 2 of "Tap to pay".*the token holds.*make_plan/);

    expect(JSON.parse(await make())).toMatchObject({ id: draft.id, plan: true });
    expect((await getDoc(draft.id))!.plan).toBe(true);
  });

  it("holds a pass for the draft as it was read: an edit before make_plan needs another round", async () => {
    const { draft, tools, verdict } = await aDraft();
    await tool(tools, "verify_plan").run({ doc_id: draft.id } as never);
    await verdict(1, { verdict: "pass" });
    await expect(tool(tools, "verify_plan").run({ doc_id: draft.id } as never)).rejects.toThrow(/already passed "Tap to pay" as it stands.*make_plan/);

    await updateDoc(draft.id, { content: "1. Something else." });
    await expect(tool(tools, "make_plan").run({ doc_id: draft.id } as never)).rejects.toThrow(/passed round 1, and the draft has changed since/);
  });

  it("takes the user's rulings on the last round's findings only, and carries them forward", async () => {
    const { exploration, draft, tools, started, verdict } = await aDraft();
    await expect(tool(tools, "verify_plan").run({ doc_id: draft.id, rulings: [{ finding: "F1", ruling: "keep it", by: "Laurence" }] } as never)).rejects.toThrow(/no earlier round to rule on/);
    await tool(tools, "verify_plan").run({ doc_id: draft.id } as never);
    await verdict(1, { verdict: "send_back", findings: [finding] });
    await expect(tool(tools, "verify_plan").run({ doc_id: draft.id, rulings: [{ finding: "F9", ruling: "x", by: "Laurence" }] } as never)).rejects.toThrow(/raised no finding F9/);
    // The exploration names the question; the answer is read from the store (AFK-2104).
    const question = "F1 says no card number in a body. Keep it?";
    await expect(tool(tools, "verify_plan").run({ doc_id: draft.id, rulings: [{ finding: "F1", ruling: "keep it", by: "Laurence" }] } as never)).rejects.toThrow(/names no question/);
    await expect(tool(tools, "verify_plan").run({ doc_id: draft.id, rulings: [{ finding: "F1", question }] } as never)).rejects.toThrow(/no answer is recorded/);
    await appendSessionEvent(exploration.id, "origin_answered", { origin: "AFK-9", originSessionId: "s", question: { question }, answer: "Keep it" });
    await expect(tool(tools, "verify_plan").run({ doc_id: draft.id, rulings: [{ finding: "F1", question }] } as never)).rejects.toThrow(/not a person: a plan's ruling is the user's/);
    await appendSessionEvent(exploration.id, "question_answered", { question, labels: ["Other"], typed: "keep the number, it is a test card", by: { id: "p1", name: "Laurence" } });
    await tool(tools, "verify_plan").run({ doc_id: draft.id, rulings: [{ finding: "F1", question }] } as never);
    expect(started[1].rulings).toMatchObject([{ finding: "F1", ruling: "keep the number, it is a test card", by: "Laurence", question }]);
    await verdict(2, { verdict: "send_back", findings: [{ ...finding, id: "F2" }] });
    await tool(tools, "verify_plan").run({ doc_id: draft.id } as never);
    expect(started[2].rulings.map((r) => r.finding)).toEqual(["F1"]);
    const task = planVerifyTask({ ref: "AFK-1", sessionId: "s", title: "Tap to pay" }, started[2], [{ round: 1, state: "sent_back", findings: [finding as never] }]);
    expect(task).toContain("afk:verify-plan");
    expect(task).toContain("The user's rulings");
    expect(task).not.toContain("shape lens");
    // Where the architect takes questions, the round reads for shape against the accepted document (AFK-2431).
    expect(planVerifyTask({ ref: "AFK-1", sessionId: "s", title: "Tap to pay" }, started[2], [], { architecture: "doc-9" })).toContain("Architecture accepted (document doc-9), so read the draft with verify-plan's shape lens");
  });

  it("needs a ruling on a finding sent back three times", async () => {
    const { exploration, draft, tools, verdict } = await aDraft();
    for (let round = 1; round <= 3; round++) {
      await tool(tools, "verify_plan").run({ doc_id: draft.id } as never);
      await verdict(round, { verdict: "send_back", findings: [finding] });
    }
    await expect(tool(tools, "verify_plan").run({ doc_id: draft.id } as never)).rejects.toThrow(/sent F1 back 3 times under the same id.*a ruling on it.*to the user/);
    const question = "Accept F1 as it stands?";
    await appendSessionEvent(exploration.id, "sitting_answered", { answers: [{ question, labels: ["Accept"], by: { id: "p1", name: "Laurence" } }] });
    expect(JSON.parse(await tool(tools, "verify_plan").run({ doc_id: draft.id, rulings: [{ finding: "F1", question }] } as never))).toMatchObject({ round: 4 });
  });

  it("verifies only the exploration's own drafts, and leaves make_plan ungated off a product", async () => {
    const { product, tools } = await aDraft();
    const other = await createSession("product", product.id, "Another");
    const theirs = await createDoc({ sessionId: other.id }, "Theirs", "");
    await expect(tool(tools, "verify_plan").run({ doc_id: theirs.id } as never)).rejects.toThrow(/not one of this exploration's own drafts/);
    await expect(tool(tools, "verify_plan").run({} as never)).rejects.toThrow("name one draft");

    const onClient = await createSession("client", "personal", "A client exploration");
    const clientDraft = await createDoc({ sessionId: onClient.id }, "Portfolio", "");
    const clientTools = explorationDocsTools({ clientId: "personal" }, onClient.id);
    expect(clientTools.some((t) => t.name === "verify_plan")).toBe(false);
    expect(JSON.parse(await tool(clientTools, "make_plan").run({ doc_id: clientDraft.id } as never))).toMatchObject({ plan: true });
  });

  it("lapses a round whose session has gone without a verdict, and tells the exploration to ask again", async () => {
    const { exploration, draft, tools, started, said } = await aDraft();
    await tool(tools, "verify_plan").run({ doc_id: draft.id } as never);
    const { setSessionStatus } = await import("@/lib/store/bound/sessions");
    await setSessionStatus(started[0].sessionId!, "ended");
    await lapseLostPlanVerifies();
    expect((await planVerificationsOf(exploration.id, { docId: draft.id })).map((v) => v.state)).toEqual(["lapsed"]);
    expect(said()[0].text).toMatch(/ended without recording a verdict.*verify_plan/);
    // A lapsed round counts for nothing: the next is round 1 again.
    expect(JSON.parse(await tool(tools, "verify_plan").run({ doc_id: draft.id } as never))).toMatchObject({ round: 1 });
  });

  it("lapses a round whose draft was written while it read, even where the write was put back (AFK-2171)", async () => {
    const { exploration, draft, tools, started, said } = await aDraft();
    const asIs = (await getDoc(draft.id))!.content;
    await tool(tools, "verify_plan").run({ doc_id: draft.id } as never);
    // The Verify reads a second version, and the first is put back before it records.
    await updateDoc(draft.id, { content: "1. Store the card number, unencrypted, in the todo body." });
    await updateDoc(draft.id, { content: asIs });
    await expect(tool(verifyTools(started[0].sessionId!), "record_verify").run({ verdict: "pass", findings: [] } as never)).rejects.toThrow(
      /round 1 lapsed unrecorded: its draft was changed while it was read.*records nothing more/,
    );
    expect((await planVerificationsOf(exploration.id, { docId: draft.id })).map((v) => v.state)).toEqual(["lapsed"]);
    expect(said()[0].text).toMatch(/round 1 of your plan Verify on "Tap to pay" .*lapsed: its draft was changed while it was read.*verify_plan/);
    await expect(tool(tools, "make_plan").run({ doc_id: draft.id } as never)).rejects.toThrow(/ended without a verdict/);
  });

  it("keys a design a draft links unpinned at its latest version, and lapses a round it moves under (AFK-2171)", async () => {
    const { product, exploration, draft, tools, started, verdict } = await aDraft();
    const manifest = (title: string) => ({ title, boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }], notes: [] });
    const { design } = await publishDesign({ owner: { productId: product.id }, manifest: manifest("Pay screen"), files: [], note: "v1", sessionId: null });
    const { design: pinned } = await publishDesign({ owner: { productId: product.id }, manifest: manifest("Receipt"), files: [], note: "v1", sessionId: null });
    await updateDoc(draft.id, { content: `1. Store a payment token. Screens: design:${design.id}#a.html, and design:${pinned.id}@1.` });

    await tool(tools, "verify_plan").run({ doc_id: draft.id } as never);
    await publishDesign({ designId: design.id, manifest: manifest("Pay screen"), files: [], note: "v2", sessionId: null });
    await expect(tool(verifyTools(started[0].sessionId!), "record_verify").run({ verdict: "pass", findings: [] } as never)).rejects.toThrow(/its draft was changed while it was read/);

    await tool(tools, "verify_plan").run({ doc_id: draft.id } as never);
    await verdict(2, { verdict: "pass" });
    // A new version of a pinned design leaves the pass standing; one of the unpinned design needs another round.
    await publishDesign({ designId: pinned.id, manifest: manifest("Receipt"), files: [], note: "v2", sessionId: null });
    await expect(tool(tools, "verify_plan").run({ doc_id: draft.id } as never)).rejects.toThrow(/already passed/);
    await publishDesign({ designId: design.id, manifest: manifest("Pay screen"), files: [], note: "v3", sessionId: null });
    expect((await getDesign(design.id))!.latest).toBe(3);
    // The lapsed round counted for nothing, so the pass is round 1.
    await expect(tool(tools, "make_plan").run({ doc_id: draft.id } as never)).rejects.toThrow(/passed round 1, and the draft has changed since/);
    expect((await planVerificationsOf(exploration.id, { docId: draft.id })).map((v) => v.state)).toEqual(["lapsed", "passed"]);
  });

  it("gates a design draft on a pass of the version as it stands (AFK-2171)", async () => {
    const { exploration, tools, started, said, verdict } = await aDraft();
    const manifest = (title: string) => ({ title, boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }], notes: [] });
    const { design } = await publishDesign({ owner: { sessionId: exploration.id }, manifest: manifest("Pay screen"), files: [], note: "v1", sessionId: exploration.id });
    const make = () => tool(tools, "make_plan").run({ design_id: `design:${design.id}` } as never);
    await expect(make()).rejects.toThrow(/no plan Verify has read it.*design_id/);

    await tool(tools, "verify_plan").run({ design_id: design.id } as never);
    expect(started[0]).toMatchObject({ designId: design.id, contentKey: `design:${design.id}@1` });
    expect(planVerifyTask({ ref: "AFK-1", sessionId: exploration.id, title: "Pay screen" }, started[0], [])).toContain(`design:${design.id}@1. read_design it at that version`);
    // A version published while it reads is not what it read: the pass stays on version 1, and make_plan wants version 2's.
    await publishDesign({ designId: design.id, manifest: manifest("Pay screen"), files: [], note: "v2", sessionId: exploration.id });
    await verdict(1, { verdict: "pass" });
    expect(said()[0].text).toMatch(/passed round 1 of "Pay screen" \(design:.*@1\)/);
    await expect(make()).rejects.toThrow(/passed round 1, and the draft has changed since/);

    await tool(tools, "verify_plan").run({ design_id: design.id } as never);
    await verdict(2, { verdict: "pass" });
    expect(JSON.parse(await make())).toMatchObject({ design: design.id, plan: true });
  });
});
