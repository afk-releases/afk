import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessTool, TextTool } from "./harness-tool";

/**
 * Consultation (AFK-2429): before a relationship's change reaches the user,
 * the roles on the product at its other end are asked, as its record names
 * them; the Architecture change waits until each it reached has answered,
 * and its card shows who was asked and what each said. A change touching a
 * relationship without changing it is consulted the same way, recorded
 * against its todo and branch, and read by its Verify.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-consultations-"));
});

const db = { ...(await import("./store/bound/amendments")), ...(await import("./store/bound/clients")), ...(await import("./store/bound/consultations")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/relationships")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")) };
const { architectTools } = await import("./tools/architect");
const { consultTools, answerConsultationTools, readConsultationsTools } = await import("./tools/consultations");
const { productTools } = await import("./harness-mcp");
const { settlePendingAmendment } = await import("./amendments");
const { amendmentDetail } = await import("./inbox/amendments");
const { roleWakes } = await import("./role-wakes");
const { VERIFY_SURFACE } = await import("./job-profiles");
const { ARCHITECTURE_TITLE } = await import("./domain/sessions");

const tell = vi.spyOn(roleWakes, "tell");
beforeEach(() => {
  tell.mockReset();
  tell.mockResolvedValue({ woke: null });
});

const context = (own: string, ...others: string[]) =>
  ["## Context", "```mermaid", "C4Context", `  System(own, "${own}", "the product")`, ...others.map((o, i) => `  System(other${i}, "${o}", "another product")`), "```"].join("\n");

let n = 0;

/** A product with its architect on and an Architecture accepted, and the roles named on too. */
async function aProduct(name: string, clientId: string, roles: ("security_lead" | "ops_manager")[] = []) {
  const p = await db.createProduct(name, { clientId });
  await db.setProductRole(p.id, "architect", true);
  for (const r of roles) await db.setProductRole(p.id, r, true);
  const doc = await db.createDoc({ productId: p.id, roleJob: "architect" }, ARCHITECTURE_TITLE, context(name));
  await db.setDocAccepted(doc.id, true);
  const session = await db.createSession("product", p.id, "Architect", "architect");
  return { product: (await db.getProduct(p.id))!, session };
}

async function aClient(consumerRoles: ("security_lead" | "ops_manager")[] = ["security_lead"]) {
  n += 1;
  const acme = await db.createClient(`Acme ${n}`);
  const provider = await aProduct(`Fixture platform ${n}`, acme.id);
  const consumer = await aProduct(`Fixture till ${n}`, acme.id, consumerRoles);
  return { acme, provider, consumer };
}

const tool = (tools: HarnessTool[], name: string) => tools.find((t) => t.name === name) as TextTool;
const run = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(String(await tool(tools, name).run(args as never)));
const BY = { id: "person-1", name: "Avery" };

const dataWrite = (b: Awaited<ReturnType<typeof aClient>>) => ({ action: "set", provider: b.provider.product.id, consumer: b.consumer.product.id, kind: "data", crosses: "Its own logs" });

const consultAs = (side: { product: { id: string }; session: { id: string } }, args: object) => run(consultTools(side.product.id, side.session.id), "consult", { what: "Logs are kept for 30 days.", ...args });

const fileAs = (side: { product: { id: string; name: string }; session: { id: string } }, other: string, writes: object[]) =>
  run(architectTools(side.product.id, side.session.id), "file_trust", {
    title: "Logs",
    body: "why",
    old_string: context(side.product.name),
    new_string: context(side.product.name, other),
    relationships: writes,
  });

/** A role on `productId` answers, as its own session would. */
async function answerAs(productId: string, role: "architect" | "security_lead" | "ops_manager", consultation: string, verdict: "agree" | "object", words: string) {
  const session = await db.createSession("product", productId, role, role);
  return await run(answerConsultationTools(session.id), "answer_consultation", { consultation, verdict, words });
}

describe("an Architecture change's relationships", () => {
  it("are refused until consulted, then until each role reached has answered, and the card shows who was asked", async () => {
    const b = await aClient();
    const write = dataWrite(b);
    await expect(fileAs(b.provider, b.consumer.product.name, [write])).rejects.toThrow(/haven't been consulted on: call consult/);

    const c = await consultAs(b.provider, { relationships: [write] });
    // The other end's architect and Security lead, as a data relationship's record names them.
    expect(c.asked).toEqual([
      { product: b.consumer.product.name, role: "Architect", answer: "owing" },
      { product: b.consumer.product.name, role: "Security lead", answer: "owing" },
    ]);
    expect(tell.mock.calls.map(([to]) => to)).toEqual([
      { roleOf: { productId: b.consumer.product.id, job: "architect" } },
      { roleOf: { productId: b.consumer.product.id, job: "security_lead" } },
    ]);
    await expect(fileAs(b.provider, b.consumer.product.name, [write])).rejects.toThrow(/still waiting on .*Architect, .*Security lead/);

    expect(await answerAs(b.consumer.product.id, "architect", c.consultation, "agree", "Its privacy notice says 30 days.")).toMatchObject({ recorded: "agree", stillOwing: [`${b.consumer.product.name}'s Security lead`] });
    expect(await answerAs(b.consumer.product.id, "security_lead", c.consultation, "object", "The read reaches every namespace.")).toMatchObject({ recorded: "object", answered: true });
    // The asking architect is told once every answer is in.
    expect(tell.mock.calls.at(-1)?.[0]).toEqual({ roleOf: { productId: b.provider.product.id, job: "architect" } });

    // A redraft of the same writes in another order still matches.
    const filed = await fileAs(b.provider, b.consumer.product.name, [{ ...write, roles: ["security_lead"] }]);
    expect(filed.consultation).toBe(c.consultation);
    const pending = (await db.pendingAmendmentFor((await db.getTodo(filed.ref))!.id))!;
    expect((await amendmentDetail(pending)).consulted).toMatchObject([
      { productName: b.consumer.product.name, role: "architect", state: "asked", verdict: "agree", words: "Its privacy notice says 30 days." },
      { productName: b.consumer.product.name, role: "security_lead", state: "asked", verdict: "object", words: "The read reaches every namespace." },
    ]);
    // An objection informs the user's Accept; it doesn't stop it.
    expect((await settlePendingAmendment(pending.id, "accepted", null, BY))?.outcome).toBe("accepted");
    expect(await db.relationshipsOf(b.consumer.product.id)).toHaveLength(1);
  });

  it("refuses writes other than those consulted on", async () => {
    const b = await aClient();
    await consultAs(b.provider, { relationships: [dataWrite(b)] });
    await expect(fileAs(b.provider, b.consumer.product.name, [{ ...dataWrite(b), crosses: "All its logs" }])).rejects.toThrow(/haven't been consulted on/);
  });

  it("records a role that's off, and one with no accepted Architecture, as not asked, and holds nothing on them", async () => {
    const b = await aClient([]);
    await db.setProductRole(b.consumer.product.id, "architect", false);
    const c = await consultAs(b.provider, { relationships: [dataWrite(b)] });
    expect(c.asked).toEqual([
      { product: b.consumer.product.name, role: "Architect", notAsked: "not taking questions there" },
      { product: b.consumer.product.name, role: "Security lead", notAsked: "not taking questions there" },
    ]);
    expect(c.answered).toBe(true);
    expect(tell).not.toHaveBeenCalled();
    const filed = await fileAs(b.provider, b.consumer.product.name, [dataWrite(b)]);
    const pending = (await db.pendingAmendmentFor((await db.getTodo(filed.ref))!.id))!;
    expect((await amendmentDetail(pending)).consulted?.map((a) => a.state)).toEqual(["off", "off"]);
  });

  it("records a role the question couldn't reach, holding nothing, and re-asks only those still owing", async () => {
    const b = await aClient();
    tell.mockResolvedValueOnce({ woke: null }).mockResolvedValueOnce({ dropped: "none live" });
    const c = await consultAs(b.provider, { relationships: [dataWrite(b)] });
    expect(c.asked.map((a: { answer?: string; notAsked?: string }) => a.answer ?? a.notAsked)).toEqual(["owing", "could not be reached"]);
    tell.mockClear();
    const again = await consultAs(b.provider, { relationships: [dataWrite(b)] });
    expect(again.consultation).toBe(c.consultation);
    // The architect still owes; the unreachable Security lead is tried again too, and now reached.
    expect(tell.mock.calls.map(([to]) => (to as { roleOf: { job: string } }).roleOf.job)).toEqual(["architect", "security_lead"]);
    await answerAs(b.consumer.product.id, "architect", c.consultation, "agree", "Fine.");
    tell.mockClear();
    await consultAs(b.provider, { relationships: [dataWrite(b)] });
    expect(tell.mock.calls.map(([to]) => (to as { roleOf: { job: string } }).roleOf.job)).toEqual(["security_lead"]);
  });

  it("asks the provider's roles where the consumer's architect records it", async () => {
    const b = await aClient();
    await db.setProductRole(b.provider.product.id, "architect", false);
    await db.setProductRole(b.provider.product.id, "security_lead", true);
    const c = await consultAs(b.consumer, { relationships: [dataWrite(b)] });
    expect(c.asked).toEqual([
      { product: b.provider.product.name, role: "Architect", notAsked: "not taking questions there" },
      { product: b.provider.product.name, role: "Security lead", answer: "owing" },
    ]);
  });

  it("takes an answer only from a role it asked, once", async () => {
    const b = await aClient();
    const c = await consultAs(b.provider, { relationships: [dataWrite(b)] });
    await expect(answerAs(b.provider.product.id, "architect", c.consultation, "agree", "Mine.")).rejects.toThrow(/no consultation/);
    await answerAs(b.consumer.product.id, "architect", c.consultation, "agree", "Fine.");
    await expect(answerAs(b.consumer.product.id, "architect", c.consultation, "object", "Changed my mind.")).rejects.toThrow(/answered .* already/);
  });

  it("keeps the first of two answers in flight together", async () => {
    const b = await aClient();
    const c = await consultAs(b.provider, { relationships: [dataWrite(b)] });
    const [first, second] = await Promise.allSettled([
      answerAs(b.consumer.product.id, "security_lead", c.consultation, "agree", "Fine."),
      answerAs(b.consumer.product.id, "security_lead", c.consultation, "object", "Not fine."),
    ]);
    const kept = (await db.getConsultation(c.consultation))!.asks.find((a) => a.role === "security_lead")!;
    // Exactly one stands, and it is the one that was told it was recorded.
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    const won = first.status === "fulfilled" ? { verdict: "agree", words: "Fine." } : { verdict: "object", words: "Not fine." };
    expect(kept).toMatchObject(won);
    expect((first.status === "rejected" ? first : (second as PromiseRejectedResult)).reason.message).toMatch(/answered .* already/);
  });
});

describe("a change touching a relationship", () => {
  async function recorded() {
    const b = await aClient();
    const c = await consultAs(b.provider, { relationships: [dataWrite(b)] });
    await answerAs(b.consumer.product.id, "architect", c.consultation, "agree", "Fine.");
    await answerAs(b.consumer.product.id, "security_lead", c.consultation, "agree", "Fine.");
    const filed = await fileAs(b.provider, b.consumer.product.name, [dataWrite(b)]);
    await settlePendingAmendment((await db.pendingAmendmentFor((await db.getTodo(filed.ref))!.id))!.id, "accepted", null, BY);
    tell.mockClear();
    return b;
  }

  it("is consulted against its todo and branch, and read there by a Verify", async () => {
    const b = await recorded();
    const work = await db.createTodo(b.provider.product.id, "Rotate the log reader", { creator: "agent" });
    const touches = [{ provider: b.provider.product.name, consumer: b.consumer.product.name, kind: "data" }];
    const c = await consultAs(b.provider, { todo: work.ref, branch: "rotate-reader", touches });
    expect(c).toMatchObject({ subject: "change", todo: work.ref, branch: "rotate-reader" });
    expect(c.asked.map((a: { role: string }) => a.role)).toEqual(["Architect", "Security lead"]);
    await answerAs(b.consumer.product.id, "security_lead", c.consultation, "object", "It widens the read.");

    expect(VERIFY_SURFACE.has("read_consultations")).toBe(true);
    const verify = await db.createSession("product", b.provider.product.id, "A session");
    const read = await run(await productTools(b.provider.product.id, verify.id), "read_consultations", { branch: "rotate-reader" });
    expect(read.consultations).toMatchObject([
      { consultation: c.consultation, todo: work.ref, branch: "rotate-reader", answered: false, asked: [{ role: "Architect", answer: "owing" }, { role: "Security lead", answer: "object", words: "It widens the read." }] },
    ]);
    expect((await run(readConsultationsTools({ productId: b.provider.product.id, sessionId: verify.id }), "read_consultations", { todo: work.ref })).consultations).toHaveLength(1);
  });

  it("names only relationships recorded for this product", async () => {
    const b = await aClient();
    const work = await db.createTodo(b.provider.product.id, "Rotate", { creator: "agent" });
    await expect(consultAs(b.provider, { todo: work.ref, branch: "x", touches: [{ provider: b.provider.product.id, consumer: b.consumer.product.id, kind: "data" }] })).rejects.toThrow(/is recorded/);
  });

  it("isn't read by another client's product", async () => {
    const b = await recorded();
    const work = await db.createTodo(b.provider.product.id, "Rotate", { creator: "agent" });
    const c = await consultAs(b.provider, { todo: work.ref, branch: "rotate", touches: [{ provider: b.provider.product.id, consumer: b.consumer.product.id, kind: "data" }] });
    const other = await db.createProduct(`Globex ${n}`, { clientId: (await db.createClient(`Globex ${n}`)).id });
    const session = await db.createSession("product", other.id, "A session");
    const tools = readConsultationsTools({ productId: other.id, sessionId: session.id });
    expect((await run(tools, "read_consultations", { branch: "rotate" })).consultations).toEqual([]);
    await expect(run(tools, "read_consultations", { consultation: c.consultation })).rejects.toThrow(/no consultation/);
  });
});
