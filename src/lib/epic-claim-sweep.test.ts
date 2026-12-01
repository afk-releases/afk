import { describe, expect, it } from "vitest";
import { getEpicClaim, offerFoundWorkNow } from "@/lib/store/bound/epic-claims";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { createProduct, getTodo, setProductRole, setTodoOnActivity } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { EPIC_CLAIM_SILENCE_MS, sweepEpicClaims, type ClaimWorld } from "./epic-claim-sweep";
import { explorationSessionTools } from "./tools/exploration";
import type { EpicClaim } from "./store/epic-claims";

/**
 * The claim wake (AFK-2929), against a scripted world: reaching a creator is a
 * list this suite writes, so nothing here spawns a CLI. Who hears the offer
 * is `session-manager-*.test.ts`'s; this is what is offered, when, and what
 * each way of settling it does to the todos.
 */
function world(reaches = true) {
  const told: string[] = [];
  const w: ClaimWorld = {
    offer: async (claim) => {
      told.push(claim.epicRef);
      return reaches;
    },
  };
  return { w, told };
}

const suffix = () => Math.random().toString(36).slice(2);

/**
 * An epic an exploration made on a product whose Delivery lead is on (or
 * not), holding todos filed every way that matters to the offer.
 */
async function anEpic({ deliveryLead = true } = {}) {
  const product = await createProduct(`Claims ${suffix()}`);
  if (deliveryLead) await setProductRole(product.id, "delivery_lead", true);
  const creator = await createSession("product", product.id, "Drew the epic");
  const epic = await createEpic({ productId: product.id, title: "The deliverable", creatorSessionId: creator.id });
  const elsewhere = await createTodo(product.id, "Where a Do was started", BY_HUMAN);
  const doSession = await createSession("todo", elsewhere.id, "Do", "do");
  const role = await createSession("product", product.id, "Tech lead", "tech_lead");
  const member = async (title: string, by: { creator: "agent"; sessionId: string } | typeof BY_HUMAN) => {
    const todo = await createTodo(product.id, title, by);
    await setTodoEpic(BY_PLATFORM, todo.id, epic.id);
    return todo;
  };
  const doFound = await member("a Do's loose end", { creator: "agent", sessionId: doSession.id });
  const roleFound = await member("the tech lead's finding", { creator: "agent", sessionId: role.id });
  const drawn = await member("the exploration's own", { creator: "agent", sessionId: creator.id });
  const persons = await member("a person's", BY_HUMAN);
  const onActivity = await member("a Do's, on Activity", { creator: "agent", sessionId: doSession.id });
  await setTodoOnActivity(BY_PLATFORM, onActivity.id, true);
  const started = await member("a Do's, started once", { creator: "agent", sessionId: doSession.id });
  await createSession("todo", started.id, "Do", "do");
  const closed = await member("a Do's, closed", { creator: "agent", sessionId: doSession.id });
  await setTodoState(BY_PLATFORM, closed.id, "closed", "done");
  await offerFoundWorkNow();
  return { product, creator, epic, doFound, roleFound, drawn, persons, onActivity, started, closed };
}

const claimTool = (sessionId: string) => explorationSessionTools(sessionId, undefined, undefined, "explore").find((t) => t.name === "claim_found_work")!;
const claimOf = async (epicId: string) => (await getEpicClaim(epicId))!;
const refs = (claim: EpicClaim) => claim.todos.map((t) => t.ref).sort();

describe("the found-work offer", () => {
  it("offers only the unstarted found work a Do or a role filed, on a product whose Delivery lead is on", async () => {
    const e = await anEpic();
    expect(refs(await claimOf(e.epic.id))).toEqual([e.doFound.ref, e.roleFound.ref].sort());
    expect((await claimOf(e.epic.id)).todos.find((t) => t.ref === e.doFound.ref)!.filer).toBe("Do");
    const out = await anEpic({ deliveryLead: false });
    expect(await getEpicClaim(out.epic.id)).toBeNull();
  });

  it("reaches each epic's creator once, however many ticks follow", async () => {
    const e = await anEpic();
    const { w, told } = world();
    await sweepEpicClaims(w);
    await sweepEpicClaims(w);
    expect(told.filter((r) => r === e.epic.ref)).toEqual([e.epic.ref]);
    expect((await claimOf(e.epic.id)).toldAt).not.toBeNull();
    // Told is not settled: nothing moved yet.
    expect((await getTodo(e.doFound.id))!.epicId).toBe(e.epic.id);
  });

  it("keeps what the creator claims and releases the rest of what was offered, and only that", async () => {
    const e = await anEpic();
    await sweepEpicClaims(world().w);
    const out = JSON.parse((await claimTool(e.creator.id).run({ epic: e.epic.ref, claimed: [e.roleFound.ref.toLowerCase()] } as never)) as string);
    expect(out).toEqual({ epic: e.epic.ref, kept: [e.roleFound.ref], toUpkeep: [e.doFound.ref] });
    expect((await getTodo(e.roleFound.id))!.epicId).toBe(e.epic.id);
    expect((await getTodo(e.doFound.id))!.epicId).toBeNull();
    for (const kept of [e.drawn, e.persons, e.onActivity, e.started, e.closed]) {
      expect((await getTodo(kept.id))!.epicId).toBe(e.epic.id);
    }
    expect(await claimOf(e.epic.id)).toMatchObject({ settledHow: "claimed" });
    // Settled once: neither a second call nor the sweep's silence moves it again.
    await expect(
      Promise.resolve().then(() => claimTool(e.creator.id).run({ epic: e.epic.ref, claimed: [] } as never)),
    ).rejects.toThrow(/already settled/);
    await sweepEpicClaims(world().w, new Date(Date.now() + 2 * EPIC_CLAIM_SILENCE_MS));
    expect((await getTodo(e.roleFound.id))!.epicId).toBe(e.epic.id);
  });

  it("refuses a ref it did not offer, an epic never offered, and anyone but the creator or its role", async () => {
    const e = await anEpic();
    const claim = claimTool(e.creator.id);
    await expect(
      Promise.resolve().then(() => claim.run({ epic: e.epic.ref, claimed: [e.drawn.ref] } as never)),
    ).rejects.toThrow(/was not offered/);
    const stranger = await createSession("product", e.product.id, "Another exploration");
    await expect(
      Promise.resolve().then(() => claimTool(stranger.id).run({ epic: e.epic.ref, claimed: [] } as never)),
    ).rejects.toThrow(/for the session that created the epic to settle/);
    const unoffered = await createEpic({ productId: e.product.id, title: "Never offered", creatorSessionId: e.creator.id });
    await expect(
      Promise.resolve().then(() => claim.run({ epic: unoffered.ref, claimed: [] } as never)),
    ).rejects.toThrow(/was never offered/);
    expect((await claimOf(e.epic.id)).settledAt).toBeNull();
  });

  /* `reach` hands a role's wake to a live or fresh session of its role (Q3, answered by AFK-2908). */
  it("takes a role creator's claim from another session of its role on that product", async () => {
    const product = await createProduct(`Claims ${suffix()}`);
    await setProductRole(product.id, "delivery_lead", true);
    const lead = await createSession("product", product.id, "Tech lead", "tech_lead");
    const epic = await createEpic({ productId: product.id, title: "The pass's", creatorSessionId: lead.id });
    const found = await createTodo(product.id, "found", { creator: "agent", sessionId: lead.id });
    await setTodoEpic(BY_PLATFORM, found.id, epic.id);
    await offerFoundWorkNow();
    const successor = await createSession("product", product.id, "Tech lead again", "tech_lead");
    const out = JSON.parse((await claimTool(successor.id).run({ epic: epic.ref, claimed: [] } as never)) as string);
    expect(out.toUpkeep).toEqual([found.ref]);
  });

  it("releases everything offered once a creator told has been silent for 24 hours", async () => {
    const e = await anEpic();
    await sweepEpicClaims(world().w);
    await sweepEpicClaims(world().w, new Date(Date.now() + EPIC_CLAIM_SILENCE_MS - 60_000));
    expect((await getTodo(e.doFound.id))!.epicId).toBe(e.epic.id);
    const tick = await sweepEpicClaims(world().w, new Date(Date.now() + EPIC_CLAIM_SILENCE_MS + 60_000));
    expect(tick.silent).toContain(e.epic.ref);
    expect((await getTodo(e.doFound.id))!.epicId).toBeNull();
    expect((await getTodo(e.roleFound.id))!.epicId).toBeNull();
    expect((await getTodo(e.drawn.id))!.epicId).toBe(e.epic.id);
    expect(await claimOf(e.epic.id)).toMatchObject({ settledHow: "silent" });
  });

  it("retries a start that failed on the next tick, and releases nothing on it", async () => {
    const e = await anEpic();
    const tries: string[] = [];
    const failing: ClaimWorld = {
      offer: async (claim, onNotStarted) => {
        tries.push(claim.epicRef);
        await onNotStarted("the token could not be read");
        return true;
      },
    };
    await sweepEpicClaims(failing);
    expect((await claimOf(e.epic.id)).toldAt).toBeNull();
    expect((await getTodo(e.doFound.id))!.epicId).toBe(e.epic.id);
    // A reach that throws is a start that failed too.
    await sweepEpicClaims({ offer: async () => { throw new Error("spawn failed"); } });
    expect((await claimOf(e.epic.id)).toldAt).toBeNull();
    const { w, told } = world();
    await sweepEpicClaims(w);
    expect(told).toContain(e.epic.ref);
    expect(tries.filter((r) => r === e.epic.ref)).toHaveLength(1);
    // Silence counts from the told stamp, not the failed tries.
    expect((await claimOf(e.epic.id)).settledAt).toBeNull();
  });

  it("releases at once an epic whose creator can never be woken", async () => {
    const e = await anEpic();
    const tick = await sweepEpicClaims(world(false).w);
    expect(tick.unreachable).toContain(e.epic.ref);
    expect((await getTodo(e.doFound.id))!.epicId).toBeNull();
    expect(await claimOf(e.epic.id)).toMatchObject({ settledHow: "unreachable" });
  });
});
