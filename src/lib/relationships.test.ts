import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessTool, TextTool } from "./harness-tool";

/**
 * Relationships between products (AFK-2428): recorded only by an accepted
 * Architecture change, by the provider's architect or, where the provider
 * has none, the consumer's; removed the same way; read only where the
 * reader's reach reads both ends; and counted as drift where the context
 * view doesn't draw the other end.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-relationships-"));
});

const db = { ...(await import("./store/bound/amendments")), ...(await import("./store/bound/clients")), ...(await import("./store/bound/consultations")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/reach")), ...(await import("./store/bound/relationships")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/architect")) };
const { BY_PLATFORM } = await import("./domain/todos");
const { architectTools } = await import("./tools/architect");
const { productTools } = await import("./harness-mcp");
const { settlePendingAmendment } = await import("./amendments");
const { amendmentDetail } = await import("./inbox/amendments");
const { runArchitectCheck, viewsDrift } = await import("./architect");
const { ARCHITECTURE_TITLE } = await import("./domain/sessions");
const { consultTools } = await import("./tools/consultations");
const { roleWakes } = await import("./role-wakes");

// A consultation's roles are told through the session manager (AFK-2429): here, as a quiet tier records a wake.
vi.spyOn(roleWakes, "tell").mockResolvedValue({ woke: null });

const context = (own: string, ...others: string[]) =>
  [
    "## Context",
    "```mermaid",
    "C4Context",
    `  System(own, "${own}", "the product")`,
    ...others.map((o, i) => `  System(other${i}, "${o}", "another product")`),
    "```",
  ].join("\n");

let n = 0;
const platformSlug = process.env.AFK_HISTORY_PLATFORM;
afterEach(() => {
  if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformSlug;
});

/** A product of `clientId` with its architect on and an Architecture accepted, drawing itself alone. */
async function anArchitected(name: string, clientId: string) {
  const p = await db.createProduct(name, { clientId });
  await db.setProductRole(p.id, "architect", true);
  const doc = await db.createDoc({ productId: p.id, roleJob: "architect" }, ARCHITECTURE_TITLE, context(name));
  await db.setDocAccepted(doc.id, true);
  const session = await db.createSession("product", p.id, "Architect", "architect");
  return { product: (await db.getProduct(p.id))!, session };
}

/** Acme's provider and consumer, each architected, and another client's product. */
async function aClient() {
  n += 1;
  const acme = await db.createClient(`Acme ${n}`);
  const other = await db.createClient(`Globex ${n}`);
  const provider = await anArchitected(`Fixture platform ${n}`, acme.id);
  const consumer = await anArchitected(`Fixture till ${n}`, acme.id);
  const theirs = await anArchitected(`Globex app ${n}`, other.id);
  return { acme, other, provider, consumer, theirs };
}

const tool = (tools: HarnessTool[], name: string) => tools.find((t) => t.name === name) as TextTool;
const run = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(String(await tool(tools, name).run(args as never)));
const BY = { id: "person-1", name: "Avery" };

/** `side`'s architect consults on `writes` (AFK-2429), and every role it reached agrees. */
async function consultedOn(side: { product: { id: string }; session: { id: string } }, writes: object[]) {
  const out = await run(consultTools(side.product.id, side.session.id), "consult", { what: "why", relationships: writes });
  const c = (await db.getConsultation(out.consultation))!;
  for (const a of c.asks.filter((x) => x.state === "asked")) {
    await db.answerAsk({ consultationId: c.id, productId: a.productId, role: a.role, verdict: "agree", words: "Fine.", sessionId: "s" });
  }
}

/** The provider's architect consults on `writes`, then files them with a text that draws `draws` in its context view. */
async function fileAs(side: { product: { id: string; name: string }; session: { id: string } }, draws: string[], writes: object[]) {
  await consultedOn(side, writes);
  const tools = architectTools(side.product.id, side.session.id);
  return await run(tools, "file_trust", {
    title: "A relationship",
    body: "why",
    old_string: context(side.product.name),
    new_string: context(side.product.name, ...draws),
    relationships: writes,
  });
}

async function acceptOn(productId: string, trustRef: string) {
  const trust = (await db.getTodo(trustRef))!;
  const pending = (await db.pendingAmendmentFor(trust.id))!;
  expect(pending.productId).toBe(productId);
  return await settlePendingAmendment(pending.id, "accepted", null, BY);
}

describe("recording a relationship", () => {
  it("is filed by the provider's architect as an amendment, and recorded only once accepted", async () => {
    const { provider, consumer } = await aClient();
    const filed = await fileAs(provider, [consumer.product.name], [
      { action: "set", provider: provider.product.name, consumer: consumer.product.id, kind: "access", crosses: "A read-only login on its database", evidence: ["deploy/db/**"] },
    ]);
    expect(filed.relationships).toBe(1);
    expect(await db.relationshipsOf(provider.product.id)).toEqual([]);

    const pending = (await db.pendingAmendmentFor((await db.getTodo(filed.ref))!.id))!;
    const detail = await amendmentDetail(pending);
    expect(detail.relationships).toMatchObject([{ provider: provider.product.name, consumer: consumer.product.name, current: null, providerHasArchitect: true }]);

    const settled = await acceptOn(provider.product.id, filed.ref);
    expect(settled?.outcome).toBe("accepted");
    const [rel] = await db.relationshipsOf(consumer.product.id);
    expect(rel).toMatchObject({
      providerId: provider.product.id,
      consumerId: consumer.product.id,
      kind: "access",
      crosses: "A read-only login on its database",
      evidence: ["deploy/db/**"],
      roles: ["architect", "security_lead"],
      recordedBy: provider.product.id,
      amendmentId: pending.id,
      acceptedBy: BY,
    });
  });

  it("names the ops manager on hosting, and any other role the record names", async () => {
    const { provider, consumer } = await aClient();
    const filed = await fileAs(provider, [consumer.product.name], [
      { action: "set", provider: provider.product.id, consumer: consumer.product.id, kind: "hosting", crosses: "Its cluster", roles: ["delivery_lead", "architect"] },
    ]);
    await acceptOn(provider.product.id, filed.ref);
    expect((await db.relationshipsOf(provider.product.id))[0].roles).toEqual(["architect", "ops_manager", "delivery_lead"]);
  });

  it("refuses a write the text leaves undrawn, one with another client's product, and one written twice", async () => {
    const { provider, consumer, theirs } = await aClient();
    const write = { action: "set", provider: provider.product.id, consumer: consumer.product.id, kind: "api", crosses: "Orders" };
    await expect(fileAs(provider, ["Stripe"], [write])).rejects.toThrow(/doesn.t draw/);
    await expect(fileAs(provider, [theirs.product.name], [{ ...write, consumer: theirs.product.id }])).rejects.toThrow(/of .*'s client/);
    await expect(fileAs(provider, [consumer.product.name], [write, write])).rejects.toThrow(/written twice/);
    await expect(fileAs(provider, [consumer.product.name], [{ ...write, crosses: "" }])).rejects.toThrow(/what crosses/);
  });

  it("lets the consumer's architect record one only while the provider has no architect, and says so", async () => {
    const { provider, consumer } = await aClient();
    const write = { action: "set", provider: provider.product.id, consumer: consumer.product.id, kind: "data", crosses: "Its own logs" };
    await expect(fileAs(consumer, [provider.product.name], [write])).rejects.toThrow(/ask it with ask_questions/);

    await db.setProductRole(provider.product.id, "architect", false);
    const filed = await fileAs(consumer, [provider.product.name], [write]);
    const pending = (await db.pendingAmendmentFor((await db.getTodo(filed.ref))!.id))!;
    expect((await amendmentDetail(pending)).relationships?.[0].providerHasArchitect).toBe(false);
    await acceptOn(consumer.product.id, filed.ref);
    expect((await db.relationshipsOf(provider.product.id))[0]).toMatchObject({ recordedBy: consumer.product.id });
  });

  it("is removed only by an accepted amendment too", async () => {
    const { provider, consumer } = await aClient();
    const key = { provider: provider.product.id, consumer: consumer.product.id, kind: "api" };
    await expect(fileAs(provider, [consumer.product.name], [{ action: "remove", ...key }])).rejects.toThrow(/is recorded/);
    await acceptOn(provider.product.id, (await fileAs(provider, [consumer.product.name], [{ action: "set", ...key, crosses: "Orders" }])).ref);
    expect(await db.relationshipsOf(provider.product.id)).toHaveLength(1);

    const tools = architectTools(provider.product.id, provider.session.id);
    await consultedOn(provider, [{ action: "remove", ...key }]);
    const removal = await run(tools, "file_trust", {
      title: "No longer",
      body: "why",
      old_string: context(provider.product.name, consumer.product.name),
      new_string: context(provider.product.name),
      relationships: [{ action: "remove", ...key }],
    });
    expect(await db.relationshipsOf(provider.product.id)).toHaveLength(1);
    await acceptOn(provider.product.id, removal.ref);
    expect(await db.relationshipsOf(provider.product.id)).toEqual([]);
  });

  it("keeps a change's relationships on a redraft that names none, and declines leave nothing recorded", async () => {
    const { provider, consumer } = await aClient();
    const filed = await fileAs(provider, [consumer.product.name], [
      { action: "set", provider: provider.product.id, consumer: consumer.product.id, kind: "api", crosses: "Orders" },
    ]);
    const tools = architectTools(provider.product.id, provider.session.id);
    await run(tools, "draft_amendment", {
      trust: filed.ref,
      old_string: context(provider.product.name),
      new_string: context(provider.product.name, consumer.product.name).replace("another product", "takes orders"),
    });
    const pending = (await db.pendingAmendmentFor((await db.getTodo(filed.ref))!.id))!;
    expect(pending.relationships).toHaveLength(1);
    await settlePendingAmendment(pending.id, "rejected", "not yet", BY);
    expect(await db.relationshipsOf(provider.product.id)).toEqual([]);
  });

  it("isn't offered to any document but the Architecture", async () => {
    const { signedDocAmendmentTools } = await import("./tools/signed-amendments");
    const { provider } = await aClient();
    const takes = (document: "architect" | "security_lead") =>
      Object.keys((signedDocAmendmentTools(provider.product.id, provider.session.id, document, "x").find((t) => t.name === "file_trust") as { schema: object }).schema);
    expect(takes("architect")).toContain("relationships");
    expect(takes("security_lead")).not.toContain("relationships");
  });
});

describe("who reads one", () => {
  async function recorded() {
    const b = await aClient();
    await acceptOn(
      b.provider.product.id,
      (await fileAs(b.provider, [b.consumer.product.name], [
        { action: "set", provider: b.provider.product.id, consumer: b.consumer.product.id, kind: "access", crosses: "A read-only login" },
      ])).ref,
    );
    return b;
  }
  const readAs = async (productId: string, args: object = {}) => {
    const session = await db.createSession("product", productId, "A session");
    return await run(await productTools(productId, session.id), "read_relationships", args);
  };

  it("is read by either product's sessions, from either side", async () => {
    const { provider, consumer } = await recorded();
    expect((await readAs(consumer.product.id)).relationships).toMatchObject([
      { provider: provider.product.name, consumer: consumer.product.name, kind: "access", crosses: "A read-only login", recordedBy: "provider", acceptedBy: "Avery" },
    ]);
    expect((await readAs(provider.product.id)).relationships).toHaveLength(1);
    expect((await readAs(consumer.product.id, { product: provider.product.name })).relationships).toHaveLength(1);
  });

  it("isn't read by another client's product, which can't even name the provider", async () => {
    const { provider, theirs } = await recorded();
    await expect(readAs(theirs.product.id, { product: provider.product.id })).rejects.toThrow(/no product/);
    expect((await readAs(theirs.product.id)).relationships).toEqual([]);
  });

  it("isn't read by a sibling once the client keeps its products apart", async () => {
    const { acme, provider, consumer } = await recorded();
    const sibling = await db.createProduct(`Sibling ${n}`, { clientId: acme.id });
    expect((await readAs(sibling.id, { product: provider.product.id })).relationships).toHaveLength(1);
    await db.updateClient(acme.id, { productsApart: true });
    await expect(readAs(sibling.id, { product: provider.product.id })).rejects.toThrow(/no product/);
    // Each end still reads its own.
    expect((await readAs(consumer.product.id)).relationships).toEqual([]);
    expect((await readAs(provider.product.id)).relationships).toEqual([]);
  });

  it("isn't opened by a grant on one end alone", async () => {
    const { acme, provider, theirs } = await recorded();
    await db.giveGrant({ readerProductId: theirs.product.id, ownerClientId: acme.id, width: "product", productId: provider.product.id, givenBy: "Avery" });
    expect((await readAs(theirs.product.id, { product: provider.product.id })).relationships).toEqual([]);
  });

  it("is read by afk's own sessions, logged where the client sees it", async () => {
    const { acme, provider } = await recorded();
    const dev = await db.createClient(`Dev ${(n += 1)}`);
    const platform = await db.createProduct(`Platform ${n}`, { clientId: dev.id });
    process.env.AFK_HISTORY_PLATFORM = platform.slug;
    expect((await readAs(platform.id, { product: provider.product.id })).relationships).toHaveLength(1);
    expect((await db.afkReadsOf(acme.id)).some((r) => r.what.startsWith("Read the access relationship"))).toBe(true);
  });
});

describe("the weekly check", () => {
  it("counts a recorded relationship whose other product the context view doesn't draw, by label or alias", async () => {
    const { provider, consumer } = await aClient();
    await acceptOn(
      provider.product.id,
      (await fileAs(provider, [consumer.product.name], [
        { action: "set", provider: provider.product.id, consumer: consumer.product.id, kind: "api", crosses: "Orders" },
      ])).ref,
    );
    const drawn = (await db.getDoc((await db.signedDocFor(provider.product.id, "architect"))!.id))!.content;
    expect((await viewsDrift(provider.product, drawn)).relationships).toEqual([]);
    expect((await viewsDrift(consumer.product, context(consumer.product.name))).relationships).toEqual([provider.product.name]);
    const byAlias = context(consumer.product.name).replace("```\n", "").replace(/```$/, `  System_Ext(${provider.product.slug.replace(/-/g, "_")}, "Platform", "hosts it")\n\`\`\``);
    expect((await viewsDrift(consumer.product, byAlias)).relationships).toEqual([]);
  });
});

describe("a product drawn with no relationship recorded (AFK-4501)", () => {
  /** `own`'s context view with these extra element lines. */
  const drawing = (own: string, ...lines: string[]) => context(own).replace(/```$/, `${lines.join("\n")}\n\`\`\``);
  const accept = async (productId: string, content: string) => {
    const doc = (await db.signedDocFor(productId, "architect"))!;
    await db.updateDoc(doc.id, { content });
    await db.setDocAccepted(doc.id, true);
  };

  it("counts each other product of the client drawn as a System, never itself, an outside system or another client's product", async () => {
    const { acme, provider, consumer, theirs } = await aClient();
    const unmanaged = await db.createProduct(`Fixture shop ${n}`, { clientId: acme.id, managed: false });
    const outside = await anArchitected(`Fixture kiosk ${n}`, acme.id);
    const drawn = drawing(
      provider.product.name,
      `  System(till, "${consumer.product.name}", "the till")`,
      `  System(shop, "${unmanaged.name}", "the shop")`,
      `  System_Ext(kiosk, "${outside.product.name}", "drawn as outside")`,
      `  System(globex, "${theirs.product.name}", "another client's")`,
    );
    expect((await viewsDrift(provider.product, drawn)).unrecorded).toEqual([consumer.product.name, unmanaged.name].sort());
    expect((await viewsDrift(provider.product, context(provider.product.name))).unrecorded).toEqual([]);
  });

  it("leaves a pair out once a relationship is recorded either way, or while a change recording it waits in the Inbox", async () => {
    const { provider, consumer } = await aClient();
    const write = { action: "set", provider: provider.product.id, consumer: consumer.product.id, kind: "api", crosses: "Orders" };
    const consumerDraws = context(consumer.product.name, provider.product.name);
    expect((await viewsDrift(consumer.product, consumerDraws)).unrecorded).toEqual([provider.product.name]);
    const filed = await fileAs(provider, [consumer.product.name], [write]);
    // The provider's change waits: neither side is told of it again.
    expect((await viewsDrift(consumer.product, consumerDraws)).unrecorded).toEqual([]);
    expect((await viewsDrift(provider.product, context(provider.product.name, consumer.product.name))).unrecorded).toEqual([]);
    await db.setTodoState(BY_PLATFORM, (await db.getTodo(filed.ref))!.id, "closed", "wont_do");
    expect((await viewsDrift(consumer.product, consumerDraws)).unrecorded).toEqual([provider.product.name]);
    await db.setTodoState(BY_PLATFORM, (await db.getTodo(filed.ref))!.id, "open");
    await acceptOn(provider.product.id, filed.ref);
    // Recorded by the provider, so the consumer drawing it has nothing to record.
    expect((await viewsDrift(consumer.product, consumerDraws)).unrecorded).toEqual([]);
  });

  it("tells the architect once what to do with each, the provider recording it and the consumer asking", async () => {
    const { provider, consumer } = await aClient();
    await accept(provider.product.id, context(provider.product.name, consumer.product.name));
    const wakes: { key: string; label: string; task: string }[] = [];
    const world = {
      tell: async (_id: string, key: string, label: string, task: unknown) => {
        wakes.push({ key, label, task: String(task) });
        return "woke" as const;
      },
    };
    const first = await runArchitectCheck(provider.product.id, new Date(), { firstDraft: true }, world);
    expect(first).toMatchObject({ ran: true, told: true, drift: { unrecorded: [consumer.product.name] } });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ key: "architect_drift", label: "First draft accepted" });
    expect(wakes[0].task).toMatch(/^Your first drawing of the Architecture was accepted/);
    expect(wakes[0].task).toContain(`- ${consumer.product.name}`);
    expect(wakes[0].task).toMatch(/consult .*file_trust's relationships/);
    expect(wakes[0].task).toMatch(/ask_questions, kind architecture and product/);
    expect((await db.getArchitectState(provider.product.id))!.drift).toMatchObject({ unrecorded: [consumer.product.name] });
    expect(await runArchitectCheck(provider.product.id, new Date(), {}, world)).toMatchObject({ told: false, why: "the architect was already told of this drift" });
    expect(wakes).toHaveLength(1);
  });
});

describe("answering a change whose writer may no longer write it", () => {
  it("refuses the consumer's change at Accept once the provider's architect takes questions, recording nothing", async () => {
    const { provider, consumer } = await aClient();
    await db.setProductRole(provider.product.id, "architect", false);
    const filed = await fileAs(consumer, [provider.product.name], [
      { action: "set", provider: provider.product.id, consumer: consumer.product.id, kind: "data", crosses: "Its own logs" },
    ]);
    // The provider's architect comes back on, its Architecture still accepted, before the person answers.
    await db.setProductRole(provider.product.id, "architect", true);
    const settled = await acceptOn(consumer.product.id, filed.ref);
    expect(settled?.outcome).toBe("refused");
    expect(settled?.note).toMatch(/architect now takes questions/);
    expect(await db.relationshipsOf(provider.product.id)).toEqual([]);
    // Nor was the text written.
    const architecture = (await db.getDoc((await db.signedDocFor(consumer.product.id, "architect"))!.id))!;
    expect(architecture.content).toBe(context(consumer.product.name));
  });
});

describe("what the pane reads", () => {
  it("reads a change's relationships in as many statements for three writes as for one", async () => {
    const { countStatements } = await import("./store/connection");
    const { acme, provider, consumer } = await aClient();
    const more = [await anArchitected(`Fixture kiosk ${n}`, acme.id), await anArchitected(`Fixture site ${n}`, acme.id)];
    const write = (c: { product: { id: string } }) => ({ action: "set", provider: provider.product.id, consumer: c.product.id, kind: "api", crosses: "Orders" });
    const pendingOf = async (ref: string) => (await db.pendingAmendmentFor((await db.getTodo(ref))!.id))!;
    const one = await pendingOf((await fileAs(provider, [consumer.product.name], [write(consumer)])).ref);
    const tools = architectTools(provider.product.id, provider.session.id);
    await consultedOn(provider, [write(consumer), ...more.map(write)]);
    const three = await pendingOf(
      (await run(tools, "file_trust", {
        title: "Three",
        body: "why",
        old_string: context(provider.product.name),
        new_string: context(provider.product.name, consumer.product.name, ...more.map((m) => m.product.name)),
        relationships: [write(consumer), ...more.map(write)],
      })).ref,
    );
    const a = await countStatements(() => amendmentDetail(one));
    const b = await countStatements(() => amendmentDetail(three));
    expect(b.value.relationships).toHaveLength(3);
    expect(b.count).toBe(a.count);
  });
});
