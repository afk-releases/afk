import { describe, expect, it, vi } from "vitest";
import type { DeclaredToolSpec } from "./domain/declared-tools";
import type { HelmTargetSpec } from "./domain/releases";
import type { HarnessTool, TextTool } from "./harness-tool";

/**
 * A product afk doesn't manage (AFK-2647) refuses everything that would make
 * afk run it, each saying the product is unmanaged, in the function every
 * route to the act passes through. A managed product beside it is unchanged.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-unmanaged-"));
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/tools")) };
const { requestLanding } = await import("./lander");
const { deployEnvironment } = await import("./environments/deploy");
const { startCopy } = await import("./environments/copies");
const { ownEnvironment } = await import("./environments/own");
const { deliveryTools } = await import("./tools/delivery");
const { declaredToolTools } = await import("./tools/declared-tools");
const { fileFirstDraft } = await import("./amendments");
const { sessionStarts } = await import("./session-starts");
const { DoRefused } = await import("./reach-run");
const { createProductWithWorkspace } = await import("./product-workspace");
const { UnmanagedRefused, UNMANAGED_ROLES } = await import("./unmanaged");

const UNMANAGED = /is unmanaged: another team runs it, and afk reads it and never/;

const tag = () => Math.random().toString(36).slice(2);

/** An unmanaged product with a repo of its own (as AFK-2651's mirror will give it), and a managed one beside it. */
async function pair() {
  const team = await db.createProduct(`Team's ${tag()}`, { managed: false });
  await db.createProductRepo(team.id, "app");
  const ours = await db.createProduct(`Ours ${tag()}`);
  await db.createProductRepo(ours.id, "app");
  return { team: (await db.getProduct(team.id))!, ours: (await db.getProduct(ours.id))! };
}

const helm: HelmTargetSpec = { kind: "helm", repo: "app", script: "deploy/install.sh", context: "fixture", credential: "openbao:delivery/x/clients/c/app", health: null };
const toolSpec: DeclaredToolSpec = {
  description: "Says hello",
  workload: "deployment/app",
  container: null,
  command: ["hello"],
  args: {},
  steps: [{ step: "stg", context: null, namespace: null, credential: null, jobs: ["ops_manager"] }],
};

function tool(tools: HarnessTool[], name: string): TextTool {
  return tools.find((t) => t.name === name) as TextTool;
}

describe("the product kind (AFK-2647)", () => {
  it("is managed unless made unmanaged, and an unmanaged product takes no goals, then or later", async () => {
    const { team, ours } = await pair();
    expect(ours.managed).toBe(true);
    expect(team.managed).toBe(false);
    await expect(async () => await db.createProduct(`Goals ${tag()}`, { managed: false, ask: "Be fast" })).rejects.toThrow(/is unmanaged: another team sets its intent, so it takes no goals/);
    await expect(async () => await db.updateProduct(team.id, { ask: "Be fast" })).rejects.toBeInstanceOf(UnmanagedRefused);
    expect((await db.updateProduct(ours.id, { ask: "Be fast" }))!.ask).toBe("Be fast");
  });

  it("is made through New product with no repos, the Security lead on, and its ops manager on to draft its Working agreement", async () => {
    const team = await createProductWithWorkspace(`Added ${tag()}`, { managed: false });
    expect(team.managed).toBe(false);
    expect(team.repos).toEqual([]);
    expect([...team.rolesOn].sort()).toEqual(["ops_manager", "security_lead"]);
    await expect(createProductWithWorkspace(`Repos ${tag()}`, { managed: false, repos: [{ name: "app" }] })).rejects.toThrow(/afk adds no repos to it/);
  });
});

describe("what an unmanaged product refuses (AFK-2647)", () => {
  it("refuses landing, and switching a repo's lander on", async () => {
    const { team, ours } = await pair();
    const req = { repoName: "app", sessionId: null, ref: "AFK-1", todoRef: null, branch: "work" };
    await expect(requestLanding({ ...req, productId: team.id })).rejects.toThrow(/never lands into its repos/);
    await expect(async () => await db.updateProductRepo(team.id, "app", { lander: true })).rejects.toThrow(/never lands into its repos/);
    // The managed product meets the lander's own refusal instead.
    await expect(requestLanding({ ...req, productId: ours.id })).rejects.not.toThrow(UNMANAGED);
    expect((await db.updateProductRepo(ours.id, "app", { lander: true }))!.lander).toBe(true);
  });

  it("refuses environments, a Do's own, and pinned copies", async () => {
    const { team } = await pair();
    await expect(deployEnvironment(team, "integration", { requestedBy: "test" })).rejects.toThrow(/never deploys an environment of it/);
    await expect(ownEnvironment(team, "AFK-1", "work", "s-1")).rejects.toThrow(/never deploys a copy of it/);
    await expect(startCopy(team, "main", "part:test")).rejects.toThrow(/never deploys a copy of it/);
  });

  it("refuses delivery targets, chains and deliveries, before any card", async () => {
    const { team, ours } = await pair();
    const cards: unknown[] = [];
    const approve = async (c: unknown) => (cards.push(c), { approved: true });
    const tools = deliveryTools({ productId: team.id, sessionId: "sess-ops", approve });
    await expect(tool(tools, "set_target").run({ name: "stg", spec: helm } as never)).rejects.toThrow(/never delivers it anywhere/);
    await expect(tool(tools, "set_chain").run({ name: "app", spec: { artefact: "app", steps: [{ target: "stg", gates: [] }] } } as never)).rejects.toThrow(/never delivers it anywhere/);
    await expect(tool(tools, "deliver").run({ target: "stg", version: "main" } as never)).rejects.toThrow(/never delivers it anywhere/);
    expect(cards).toEqual([]);
    // The store refuses too, whoever writes.
    await expect(async () => await db.putDeliveryTarget(team.id, "stg", helm)).rejects.toThrow(/never delivers it anywhere/);
    await expect(async () => await db.putDeliveryChain(team.id, "app", { artefact: "app", steps: [{ target: "stg", gates: [] }] }, "app", "abc")).rejects.toThrow(/never delivers it anywhere/);
    expect((await db.putDeliveryTarget(ours.id, "stg", helm)).name).toBe("stg");
  });

  it("refuses declared tools", async () => {
    const { team, ours } = await pair();
    const tools = declaredToolTools({ productId: team.id, sessionId: "sess-ops", approve: async () => ({ approved: true }) } as never);
    await expect(tool(tools, "set_tool").run({ name: "hello", spec: toolSpec } as never)).rejects.toThrow(/never runs a tool in a workload of it/);
    await expect(async () => await db.putDeclaredTool(team.id, "hello", toolSpec)).rejects.toThrow(/never runs a tool in a workload of it/);
    expect((await db.putDeclaredTool(ours.id, "hello", toolSpec)).name).toBe("hello");
  });

  it("has a Working agreement in place of an Ops policy (AFK-2654)", async () => {
    const { team } = await pair();
    await expect(fileFirstDraft({ productId: team.id, document: "ops_manager", sessionId: null, content: "# Ops policy\n" })).rejects.toThrow(/The Working agreement can't be written as it stands/);
  });

  it("refuses Start on its todos", async () => {
    const { team } = await pair();
    const todo = await db.createTodo(team.id, "Read the code", { creator: "human" });
    await expect(sessionStarts.startTodoSession(todo.id)).rejects.toBeInstanceOf(DoRefused);
    await expect(sessionStarts.startTodoSession(todo.id)).rejects.toThrow(/never starts work on its todos/);
  });

  it("refuses the product manager, the UX manager and the Delivery lead, and takes its four roles", async () => {
    const { team, ours } = await pair();
    for (const role of ["product_manager", "ux_manager", "delivery_lead"] as const) {
      await expect(async () => await db.setProductRole(team.id, role, true)).rejects.toThrow(/is unmanaged: another team runs it, so its .* stays off/);
      // Switching one off is never refused.
      await db.setProductRole(team.id, role, false);
      expect((await db.setProductRole(ours.id, role, true)).rolesOn).toContain(role);
    }
    for (const role of UNMANAGED_ROLES) await db.setProductRole(team.id, role, true);
    expect([...(await db.getProduct(team.id))!.rolesOn].sort()).toEqual([...UNMANAGED_ROLES].sort());
  });
});

describe("the routes a page calls (AFK-2647)", () => {
  it("New product makes an unmanaged product, Start answers 409, and switching on the product manager answers 409", async () => {
    const { POST: create } = await import("@/app/api/products/route");
    const made = await create(new Request("http://afk.test/api/products", { method: "POST", body: JSON.stringify({ name: `Route ${tag()}`, managed: false }) }));
    expect(made.status).toBe(201);
    const { product } = (await made.json()) as { product: { id: string; managed: boolean; repos: unknown[] } };
    expect(product.managed).toBe(false);
    expect(product.repos).toEqual([]);

    const todo = await db.createTodo(product.id, "Read the code", { creator: "human" });
    const { POST: start } = await import("@/app/api/todos/[id]/sessions/route");
    const started = await start(new Request(`http://afk.test/api/todos/${todo.id}/sessions`, { method: "POST", body: "{}" }), { params: Promise.resolve({ id: todo.id }) });
    expect(started.status).toBe(409);
    expect(((await started.json()) as { error: string }).error).toMatch(/never starts work on its todos/);

    const { PATCH: roles } = await import("@/app/api/products/[id]/roles/route");
    const switched = await roles(
      new Request(`http://afk.test/api/products/${product.id}/roles`, { method: "PATCH", body: JSON.stringify({ role: "product_manager", on: true }) }),
      { params: Promise.resolve({ id: product.id }) },
    );
    expect(switched.status).toBe(409);
    expect(((await switched.json()) as { error: string }).error).toMatch(/so its Product manager stays off/);
  });
});
