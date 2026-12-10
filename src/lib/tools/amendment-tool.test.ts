import { describe, expect, it } from "vitest";
import { getAmendment, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { connection } from "@/lib/store/bound/connection";
import { putDeliveryTarget } from "@/lib/store/bound/deliveries";
import { createDoc, getDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { getDeclaredTool, putDeclaredTool, removeDeclaredTool } from "@/lib/store/bound/tools";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { AfkToolSpec } from "@/lib/domain/declared-tools";
import { settlePendingAmendment } from "@/lib/amendments";
import { amendmentDetail } from "@/lib/inbox/amendments";
import { AMENDMENT_SET_RULE, ROLE_COPY } from "@/lib/role-copy";
import { SET_TOOL_WORDS } from "@/lib/amendment-sets";
import type { ApproveToolCard, ToolCard } from "@/lib/session-channels";
import "@/lib/session-manager"; // hands the launch specs and their hooks their manager (AFK-5218)
import { declaredToolTools } from "./declared-tools";
import { platformLicenceWorld, type LicenceWorld } from "@/lib/tool-licence";
import { opsManagerTools } from "./ops-manager";
import { signedDocAmendmentTools } from "./signed-amendments";
import { SECURITY_STANDARD_TITLE } from "@/lib/domain/sessions";

/*
 * AFK-13479, on the Security standard's Card answers as AFK-13484 amended
 * it: an amendment carries the tool declaration it licenses, its Amendment
 * item shows it in full, and a person's Accept of it covers one later
 * set_tool that matches it word for word, by the ops manager or the
 * amendment's filer, with no Question of its own.
 */

const POLICY = "## Runbook\n\nNothing is taken by hand.\n\n## Spend\n\nNone.\n";
const LAURENCE = { id: "person-1", name: "Laurence Hartgill" };
const SPEC: AfkToolSpec = {
  afk: "rollout-restart",
  description: "Restarts stg's api after a stuck rollout",
  config: { workloads: ["deployment/api"] },
  steps: [{ step: "stg", context: null, namespace: null, credential: null, jobs: ["ops_manager"] }],
};

const run = async (tools: { name: string; run: (a: never) => unknown }[], name: string, args: Record<string, unknown>) => {
  const out = await tools.find((t) => t.name === name)!.run(args as never);
  return typeof out === "string" && out.startsWith("{") ? JSON.parse(out) : out;
};

/** A product with an accepted Ops policy and a step on stg, its ops manager's tools, a Do, and a recorder of every Question set_tool raises. */
async function board() {
  const product = await createProduct(`Tool ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "ops_manager", true);
  await putDeliveryTarget(product.id, "stg", {
    kind: "kubernetes",
    pointer: { repo: "infra", branch: "stg" },
    sync: { by: "afk", context: "colima", namespace: "p-stg", credential: null },
    registry: null,
    config: null,
    migrations: null,
    health: null,
  });
  const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", POLICY);
  await setDocAccepted(policy.id, true);
  const ops = await createSession("product", product.id, "Ops", "ops_manager");
  const work = await createTodo(product.id, "Restart stg's api", BY_HUMAN);
  const doSession = await createSession("todo", work.id, "Do", "do");
  const asked: ToolCard[] = [];
  const approve: ApproveToolCard = async (card) => {
    asked.push(card);
    return { stored: "stored for the user" } as never;
  };
  const opsTools = opsManagerTools(product.id, ops.id).map((t) =>
    t.name === "file_trust" ? { ...t, run: (args: never) => t.run({ for: [work.ref], ...(args as object) } as never) } : t,
  );
  const setTool = (sessionId: string, spec: object = SPEC, licence?: LicenceWorld) =>
    run(declaredToolTools({ productId: product.id, sessionId, approve, licence }), "set_tool", { name: "restart-api", spec });
  return { product, policy, ops, doSession, opsTools, asked, setTool };
}

/** The ops manager's amendment carrying the declaration, and its trust todo. */
async function fileWithTool(b: Awaited<ReturnType<typeof board>>, tool: object = { name: "restart-api", spec: SPEC }) {
  const filed = await run(b.opsTools, "file_trust", {
    title: "Let the ops manager restart stg's api after a stuck rollout",
    body: "A stuck rollout leaves stg down until a delivery.",
    old_string: "Nothing is taken by hand.",
    new_string: "The ops manager may restart stg's api through restart-api after a stuck rollout.",
    tool,
  });
  const trust = (await getTodo(filed.ref))!;
  return { trust, amendment: (await pendingAmendmentFor(trust.id))! };
}

/** The declaration writes recorded for the product, oldest first. */
async function writes(productId: string) {
  return (await connection.db.prepare("SELECT name, action, session_id, amendment_id, person_name FROM tool_writes WHERE product_id = ? ORDER BY at").all(productId)) as Record<string, string | null>[];
}

describe("an amendment carrying the tool it licenses (AFK-13479)", () => {
  it("keeps the declaration as written, shows it on the pane, and keeps it through a redraft that leaves it out", async () => {
    const b = await board();
    const { trust, amendment } = await fileWithTool(b);
    expect(amendment.tool).toEqual({ name: "restart-api", spec: SPEC });
    const detail = await amendmentDetail(amendment);
    expect(detail.tool?.name).toBe("restart-api");
    expect(detail.tool?.lines).toEqual(expect.arrayContaining(["restarts one of deployment/api, waiting up to 300s for its rollout"]));

    await run(b.opsTools, "draft_amendment", { trust: trust.ref, old_string: "Nothing is taken by hand.", new_string: "The ops manager may restart stg's api." });
    expect((await pendingAmendmentFor(trust.id))!.tool).toEqual({ name: "restart-api", spec: SPEC });
    await run(b.opsTools, "draft_amendment", { trust: trust.ref, tool: null });
    expect((await pendingAmendmentFor(trust.id))!.tool).toBeNull();
  });

  it("shows a spec this server can't read yet as written", async () => {
    const b = await board();
    const later = { afk: "take-base-backup-later", description: "Takes a base", config: {}, steps: [] };
    const { amendment } = await fileWithTool(b, { name: "take-base", spec: later });
    expect((await amendmentDetail(amendment)).tool).toEqual({ name: "take-base", lines: JSON.stringify(later, null, 2).split("\n") });
  });

  it("writes the declaration on the person's Accept once, with no Question, and records who it rests on", async () => {
    const b = await board();
    const { amendment } = await fileWithTool(b);
    await settlePendingAmendment(amendment.id, "accepted", null, LAURENCE);

    const out = await b.setTool(b.ops.id);
    expect({
      out,
      asked: b.asked,
      spec: (await getDeclaredTool(b.product.id, "restart-api"))?.spec,
      writes: await writes(b.product.id),
      spent: (await getAmendment(amendment.id))!.toolSpent,
    }).toMatchObject({
      out: { approved: true, tool: "restart-api", note: expect.stringMatching(/^Written on Laurence Hartgill's Accept of [A-Z]+-\d+, whose amendment carried this declaration word for word; that Accept is now spent\.$/) },
      asked: [],
      spec: SPEC,
      writes: [{ name: "restart-api", action: "set", session_id: b.ops.id, amendment_id: amendment.id, person_name: "Laurence Hartgill" }],
      spent: { sessionId: b.ops.id },
    });

    // Spent: the same call again is a Question of its own.
    expect(await b.setTool(b.ops.id)).toBe("stored for the user");
    expect(b.asked.map((c) => c.kind)).toEqual(["declaration"]);
  });

  it("raises a Question for another spec, another caller, or an amendment nobody has accepted", async () => {
    const b = await board();
    const { amendment } = await fileWithTool(b);
    expect(await b.setTool(b.ops.id)).toBe("stored for the user");
    await settlePendingAmendment(amendment.id, "accepted", null, LAURENCE);
    const answers = [await b.setTool(b.ops.id, { ...SPEC, description: "Restarts stg's api" }), await b.setTool(b.doSession.id)];
    expect({
      answers,
      asked: b.asked.length,
      spent: (await getAmendment(amendment.id))!.toolSpent,
      declared: await getDeclaredTool(b.product.id, "restart-api"),
    }).toEqual({ answers: ["stored for the user", "stored for the user"], asked: 3, spent: null, declared: null });
  });

  it.each([
    ["set", async () => {}, (productId: string) => putDeclaredTool(productId, "restart-api", { ...SPEC, description: "Restarts it" })],
    ["removed", (productId: string) => putDeclaredTool(productId, "restart-api", SPEC), (productId: string) => removeDeclaredTool(productId, "restart-api")],
  ] as const)("leaves the Accept unspent where a declaration of the name was %s since", async (_, before, after) => {
    const b = await board();
    const { amendment } = await fileWithTool(b);
    await before(b.product.id);
    await settlePendingAmendment(amendment.id, "accepted", null, LAURENCE);
    await after(b.product.id);
    expect(await b.setTool(b.ops.id)).toBe("stored for the user");
    expect((await getAmendment(amendment.id))!.toolSpent).toBeNull();
  });

  it("writes nothing where a declaration of the name lands between the licence's read and its write, and the Accept stays spent", async () => {
    const b = await board();
    const { amendment } = await fileWithTool(b);
    await settlePendingAmendment(amendment.id, "accepted", null, LAURENCE);
    const other = { ...SPEC, description: "Restarts it, as a person accepted on its own Question" };
    const real = platformLicenceWorld();
    // A person's Accept of set_tool's own Question writes the name just after the licence read "nothing written since".
    const racing: LicenceWorld = {
      ...real,
      writtenSince: async (productId, name, since) => {
        const read = await real.writtenSince(productId, name, since);
        await putDeclaredTool(productId, name, other, { sessionId: b.doSession.id });
        return read;
      },
    };
    const answer = await b.setTool(b.ops.id, SPEC, racing);
    expect({
      answer,
      spec: (await getDeclaredTool(b.product.id, "restart-api"))?.spec,
      spent: (await getAmendment(amendment.id))!.toolSpent,
      writers: (await writes(b.product.id)).map((w) => w.session_id),
    }).toMatchObject({ answer: "stored for the user", spec: other, spent: { sessionId: b.ops.id }, writers: [b.doSession.id] });
  });

  it("leaves the Accept unspent where the section it changed has changed since", async () => {
    const b = await board();
    const { amendment } = await fileWithTool(b);
    await settlePendingAmendment(amendment.id, "accepted", null, LAURENCE);
    const policy = (await getDoc(b.policy.id))!;
    await connection.db.prepare("UPDATE documents SET content = ? WHERE id = ?").run(policy.content.replace("after a stuck rollout.", "after a stuck rollout, once."), b.policy.id);
    expect(await b.setTool(b.ops.id)).toBe("stored for the user");
    expect((await getAmendment(amendment.id))!.toolSpent).toBeNull();
  });

  it("refuses a tool on a narrowing, which is written at once as a notice, and files nothing", async () => {
    const b = await board();
    await setProductRole(b.product.id, "security_lead", true);
    const standard = await createDoc({ productId: b.product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n\nSessions restart stg's api.\n");
    await setDocAccepted(standard.id, true);
    const security = await createSession("product", b.product.id, "Security", "security_lead");
    const tools = signedDocAmendmentTools(b.product.id, security.id, "security_lead", "a security rule");
    const filing = run(tools, "file_trust", {
      title: "Prevent sessions restarting stg's api",
      body: "Only the ops manager restarts it.",
      old_string: "Sessions restart stg's api.",
      new_string: "The ops manager restarts stg's api.",
      narrowing: true,
      tool: { name: "restart-api", spec: SPEC },
    });
    await expect(filing).rejects.toThrow(/a narrowing is written at once as a notice, so it declares no tool: file it without tool, or without narrowing/);
    expect((await getDoc(standard.id))!.content).toContain("Sessions restart stg's api.");
  });

  it("tells the ops manager and the Security lead to carry the declaration, which the tool's own words say how", () => {
    expect({
      words: SET_TOOL_WORDS,
      rule: AMENDMENT_SET_RULE,
      ops: ROLE_COPY.ops_manager.docShape?.includes(AMENDMENT_SET_RULE),
      security: ROLE_COPY.security_lead.docShape?.includes(AMENDMENT_SET_RULE),
    }).toMatchObject({
      words: expect.stringMatching(/word for word as you or a Do will pass them to set_tool, .*by the ops manager or the session that filed the amendment/),
      rule: expect.stringMatching(/Licensed tools go in `tool`\./),
      ops: true,
      security: true,
    });
  });
});
