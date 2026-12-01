import { describe, expect, it, vi } from "vitest";
import { roleDocsTools, todoDocsTools } from "./tools/docs";
import type { HarnessTool, TextTool } from "./harness-tool";
import { createDoc, getDoc } from "@/lib/store/bound/docs";
import { getOpsReferenceRead } from "@/lib/store/bound/ops-reference";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { OPS_REFERENCE_TITLE, type RoleWakeResult } from "./domain/sessions";
import type { Product } from "./domain/products";
import { ROLE_COPY } from "./role-copy";
import { OPS_REFERENCE_DAY_MS, sweepOpsReferences, type OpsReferenceWorld } from "./ops-reference-sweep";
import { putBackStamp } from "./lost-tells";
import { stampKey, type ToldStamp } from "./told-stamp";
import { OPS_REFERENCE_WAKE_TASK, isPlatformPrompt } from "./wakes";
import { productTools } from "./harness-mcp";

/**
 * The Ops reference (AFK-6984): the ops manager's own document beside its
 * Ops policy, which only it writes, and whose every new version the
 * product's Security lead is woken to read against the policy, at most once
 * a day.
 */

let n = 0;

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

const call = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(await tool(tools, name).run(args as never));

async function aProduct(leadOn = true): Promise<Product> {
  const p = await createProduct(`Referenced ${++n} ${Math.random().toString(36).slice(2)}`);
  return leadOn ? await setProductRole(p.id, "security_lead", true) : p;
}

async function opsManager(product: Product) {
  const ops = await createSession("product", product.id, "The ops manager", "ops_manager");
  return { ops, tools: roleDocsTools({ productId: product.id, roleJob: "ops_manager" }, ops.id) };
}

/** A world whose wakes are recorded and answered from a script. */
function world(results: RoleWakeResult[] = []) {
  const woken: { productId: string; event: { type: string; payload: unknown } }[] = [];
  const undos: (() => Promise<void>)[] = [];
  const w: OpsReferenceWorld = {
    wake: async (productId, event) => {
      woken.push({ productId, event });
      return results.shift() ?? { ok: true, sessionId: `lead-${woken.length}` };
    },
    ifStartFails: (_id, undo) => void undos.push(undo),
  };
  return { w, woken, undos };
}

const told = (e: { payload: unknown }) => (e.payload as { told: ToldStamp }).told;

describe("the ops manager's brief", () => {
  const brief = ROLE_COPY.ops_manager.docShape!;

  it("keeps the policy to the user's decisions and the bounds nothing else enforces, and sends names and steps to its Ops reference", () => {
    expect(brief).toContain("an environments document, not a narrative");
    expect(brief).toContain("It holds two things: the user's decisions, and every bound that no identity, guard or gate enforces by itself.");
    expect(brief).toContain(`Names, resources, identities, namespaces, scripts and steps go in a document of your own titled ${OPS_REFERENCE_TITLE}`);
    expect(brief).toContain("never allows what the policy doesn't: where the two disagree, the policy holds and you correct the reference");
    expect(brief).toContain("writing it parks no card");
    expect(brief).toContain("Answer consent from the policy, with the reference for names");
  });

  it("keeps Runbook entries in the policy", () => {
    expect(brief).toContain("It also contains a Runbook section");
    expect(brief).toContain("Runbook entries license acts, so they stay in the policy and never move to the reference.");
  });
});

describe("the Security lead's brief", () => {
  const brief = ROLE_COPY.security_lead.docShape!;

  it("reads the Ops policy as licensing every act, cited and never moved out, with the reference for names", () => {
    expect(brief).toContain("The Ops policy licenses every act a session takes in this product's operations and holds its security fences");
    expect(brief).toContain("the standard cites the policy's sections and moves nothing out of them");
    expect(brief).toContain("the ops manager's Ops reference names what those sections cover");
  });

  it("counts no deny-list as a fence, and a fence only words hold as open until code closes it", () => {
    expect(brief).toContain("afk's deny-list hook guards against slips and is never counted as a fence");
    expect(brief).toContain("A fence that only the policy's words hold counts as open until code closes it");
    expect(brief).not.toContain("also contains this product's security fences");
  });
});

describe("who writes an Ops reference", () => {
  it("lands the ops manager's among its own documents, even where it names the product, and parks no card", async () => {
    const product = await aProduct();
    const ops = await createSession("product", product.id, "The ops manager", "ops_manager");
    const approve = vi.fn(async () => ({ approved: true }));
    const tools = roleDocsTools({ productId: product.id, roleJob: "ops_manager" }, ops.id, approve);
    const made = await call(tools, "create_doc", { title: OPS_REFERENCE_TITLE, content: "- stg lives in afk-stg.", product_id: product.id });
    expect(await getDoc(made.id)).toMatchObject({ productId: product.id, roleJob: "ops_manager", title: OPS_REFERENCE_TITLE, acceptedAt: null });
    await call(tools, "edit_doc", { doc_id: made.id, old_string: "afk-stg", new_string: "afk-stg, cluster afk-stg" });
    expect(approve).not.toHaveBeenCalled();
  });

  it("refuses every other session a create, a rename onto the title or a move onto the product", async () => {
    const product = await aProduct();
    const todo = await createTodo(product.id, "Some work", { creator: "human" });
    const doing = await createSession("todo", todo.id, `do ${todo.ref}`, "do");
    const doTools = await todoDocsTools(product.id, todo.id, doing.id);
    await expect(call(doTools, "create_doc", { title: OPS_REFERENCE_TITLE, content: "x", product_id: product.id })).rejects.toThrow(
      `only this product's ops manager writes its ${OPS_REFERENCE_TITLE}`,
    );

    const lead = await createSession("product", product.id, "The security lead", "security_lead");
    const leadTools = roleDocsTools({ productId: product.id, roleJob: "security_lead" }, lead.id);
    await expect(call(leadTools, "create_doc", { title: OPS_REFERENCE_TITLE, content: "x" })).rejects.toThrow("only this product's ops manager");

    const notes = await call(doTools, "create_doc", { title: "Notes", content: "x", product_id: product.id });
    await expect(call(doTools, "update_doc", { doc_id: notes.id, title: OPS_REFERENCE_TITLE })).rejects.toThrow("only this product's ops manager");
    expect((await getDoc(notes.id))!.title).toBe("Notes");

    const attached = await call(doTools, "create_doc", { title: OPS_REFERENCE_TITLE, content: "x", todo_id: todo.id });
    expect(attached.todoId).toBe(todo.id);
    await expect(call(doTools, "move_doc", { doc_id: attached.id, product_id: product.id })).rejects.toThrow("only this product's ops manager");

    // Not even the ops manager makes one in the tree by a rename: only its own document carries the title.
    const { tools: opsTools } = await opsManager(product);
    const tree = await createDoc({ productId: product.id }, "Names", "x", "", null, "");
    await expect(call(opsTools, "update_doc", { doc_id: tree.id, title: OPS_REFERENCE_TITLE })).rejects.toThrow("only this product's ops manager");
  });

  it("leaves the ops manager's reference to the ops manager: another product's ops manager is refused", async () => {
    const product = await aProduct();
    const other = await aProduct();
    const { tools } = await opsManager(other);
    await expect(call(tools, "create_doc", { title: OPS_REFERENCE_TITLE, content: "x", product_id: product.id })).rejects.toThrow(
      "only this product's ops manager",
    );
  });
});

describe("the Security lead's wake", () => {
  it("wakes the lead for a new version, not again the same day, then with every version since its last read", async () => {
    const product = await aProduct();
    const { tools } = await opsManager(product);
    const made = await call(tools, "create_doc", { title: OPS_REFERENCE_TITLE, content: "- stg lives in afk-stg.\n" });
    const t0 = new Date(Date.now() + 1000);
    const { w, woken } = world();

    const [first] = (await sweepOpsReferences(t0, w)).filter((r) => r.productId === product.id);
    expect(first).toMatchObject({ documentId: made.id, fromVersion: 0, readVersion: 1 });
    const mine = () => woken.filter((x) => x.productId === product.id);
    expect(mine()).toHaveLength(1);
    expect(mine()[0].event.type).toBe("ops_reference_wake");
    expect(told(mine()[0].event)).toMatchObject({ kind: "ops-reference", document: made.id, to: 1, before: null });

    // A second write the same day wakes nothing.
    await call(tools, "edit_doc", { doc_id: made.id, old_string: "afk-stg.", new_string: "afk-stg, on cluster afk-stg." });
    await call(tools, "edit_doc", { doc_id: made.id, old_string: "\n", new_string: "\n- The drill restores into afk-drill.\n" });
    await sweepOpsReferences(new Date(t0.getTime() + 3_600_000), w);
    expect(mine()).toHaveLength(1);

    // A day on, it carries both versions written since.
    const later = new Date(t0.getTime() + OPS_REFERENCE_DAY_MS);
    await sweepOpsReferences(later, w);
    expect(mine()).toHaveLength(2);
    expect(await getOpsReferenceRead(product.id)).toMatchObject({ fromVersion: 1, readVersion: 3, wokenAt: later.toISOString() });

    // And nothing new wakes nothing, however long after.
    await sweepOpsReferences(new Date(later.getTime() + 3 * OPS_REFERENCE_DAY_MS), w);
    expect(mine()).toHaveLength(2);

    // The lead reads what the wake carried, each version diffed against the one before.
    const lead = await createSession("product", product.id, "The security lead", "security_lead");
    const read = await call(await productTools(product.id, lead.id), "read_reference_changes", {});
    expect(read).toMatchObject({ documentId: made.id, from: 1, to: 3 });
    expect(read.versions.map((v: { version: number }) => v.version)).toEqual([2, 3]);
    expect(read.versions[0].diff).toContain("- - stg lives in afk-stg.");
    expect(read.versions[0].diff).toContain("+ - stg lives in afk-stg, on cluster afk-stg.");
    expect(read.versions[1].diff).toContain("+ - The drill restores into afk-drill.");
    expect(read.policy).toBeNull();
    expect(read.newer).toBeUndefined();
  });

  it("wakes no lead on a product with no Ops reference, nor where the role is off", async () => {
    const bare = await aProduct();
    await createDoc({ productId: bare.id, roleJob: "ops_manager" }, "Ops lessons", "- one", "", null, "");
    const off = await aProduct(false);
    await call((await opsManager(off)).tools, "create_doc", { title: OPS_REFERENCE_TITLE, content: "x" });
    const { w, woken } = world();
    await sweepOpsReferences(new Date(Date.now() + 1000), w);
    expect(woken.filter((x) => x.productId === bare.id || x.productId === off.id)).toEqual([]);
    expect(await getOpsReferenceRead(bare.id)).toBeNull();
    expect(await getOpsReferenceRead(off.id)).toBeNull();
  });

  it("puts the read back where the wake is refused, or its session never comes up, so the next tick wakes for the same versions", async () => {
    const product = await aProduct();
    const { tools } = await opsManager(product);
    await call(tools, "create_doc", { title: OPS_REFERENCE_TITLE, content: "x\n" });
    const t0 = new Date(Date.now() + 1000);

    const refused = world([{ ok: false, reason: "already-live" }]);
    await sweepOpsReferences(t0, refused.w);
    expect(await getOpsReferenceRead(product.id)).toBeNull();

    const started = world();
    await sweepOpsReferences(t0, started.w);
    expect(await getOpsReferenceRead(product.id)).toMatchObject({ readVersion: 1 });
    await Promise.all(started.undos.map((u) => u()));
    expect(await getOpsReferenceRead(product.id)).toBeNull();

    const again = world();
    await sweepOpsReferences(t0, again.w);
    expect(again.woken.filter((x) => x.productId === product.id)).toHaveLength(1);
  });

  it("puts the stamp back from the wake's event, where no later wake has stamped since", async () => {
    const product = await aProduct();
    const { tools } = await opsManager(product);
    const made = await call(tools, "create_doc", { title: OPS_REFERENCE_TITLE, content: "x\n" });
    const t0 = new Date(Date.now() + 1000);
    const { w, woken } = world();
    await sweepOpsReferences(t0, w);
    const firstStamp = told(woken.filter((x) => x.productId === product.id)[0].event);
    expect(stampKey(firstStamp)).toBe(`ops-reference:${made.id}@1`);

    await call(tools, "edit_doc", { doc_id: made.id, old_string: "x", new_string: "y" });
    await sweepOpsReferences(new Date(t0.getTime() + OPS_REFERENCE_DAY_MS), w);
    const secondStamp = told(woken.filter((x) => x.productId === product.id)[1].event);

    // The first wake's stamp no longer stands: a later wake's is left alone.
    expect(await putBackStamp(product.id, firstStamp)).toBe(0);
    expect(await getOpsReferenceRead(product.id)).toMatchObject({ fromVersion: 1, readVersion: 2 });
    // The second's goes back to the first's read, so the next tick carries version 2 again.
    expect(await putBackStamp(product.id, secondStamp)).toBe(1);
    expect(await getOpsReferenceRead(product.id)).toMatchObject({ fromVersion: 0, readVersion: 1, wokenAt: t0.toISOString() });
  });
});

describe("the wake's brief", () => {
  it("tells the lead to read each version against the accepted policy and file a finding wherever a line allows what it doesn't", () => {
    expect(isPlatformPrompt(OPS_REFERENCE_WAKE_TASK)).toBe(true);
    expect(OPS_REFERENCE_WAKE_TASK).toContain("Call read_reference_changes for each version since your last read, with its diff against the one before");
    expect(OPS_REFERENCE_WAKE_TASK).toContain("Read each version against the accepted policy");
    expect(OPS_REFERENCE_WAKE_TASK).toContain("File a finding wherever a line allows what the policy doesn't");
  });
});
