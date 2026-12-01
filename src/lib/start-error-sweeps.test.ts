import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BY_PLATFORM } from "./domain/todos";
import { log } from "./log";
import { createDoc } from "@/lib/store/bound/docs";
import { offerFoundWorkNow } from "@/lib/store/bound/epic-claims";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { reviewFinishedWork, type ReviewWorld } from "./work-review-sweep";
import { sweepEpicClaims, type ClaimWorld } from "./epic-claim-sweep";

/* AFK-12302: a sweep's failed wake logs the start's error cut and redacted, never what a parser quoted after its first `: `. */

const SECRET = "fixture-start-secret-12302";
const ERROR = `the kubeconfig could not be parsed: apiVersion: v1 token: ${SECRET}`;

const suffix = () => Math.random().toString(36).slice(2);

/** Past the millisecond a close was written at — see `listWorkToReview`. */
const laterMs = () => new Promise((r) => setTimeout(r, 2));

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  for (const level of ["error", "warn", "info"] as const) {
    vi.spyOn(log, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** An exploration with a plan whose one filed todo has closed, so its work is due a review. */
async function finishedWork() {
  const product = await createProduct(`Review ${suffix()}`);
  const session = await createSession("product", product.id, "An exploration");
  await createDoc({ sessionId: session.id, plan: true }, "The plan", "what it set out to do");
  const todo = await createTodo(product.id, "m1", { creator: "agent", sessionId: session.id });
  await setTodoState(BY_PLATFORM, todo.id, "closed");
  await laterMs();
  return session.ref!;
}

/** A review world that fails the start for `ref`'s work only, as `fail` says, and wakes every other group. */
function reviewWorld(ref: string, fail: (onNotStarted: (why: string) => void | Promise<void>) => Promise<void>): ReviewWorld {
  return {
    reviewWork: async (group, onNotStarted) => {
      if (group.sessionRef === ref) await fail(onNotStarted);
      return true;
    },
    notifyProductManager: () => {},
  };
}

/** An epic on a product whose Delivery lead is on, offered to its creator with one Do's found todo. */
async function offeredEpic() {
  const product = await createProduct(`Claims ${suffix()}`);
  await setProductRole(product.id, "delivery_lead", true);
  const creator = await createSession("product", product.id, "Drew the epic");
  const epic = await createEpic({ productId: product.id, title: "The deliverable", creatorSessionId: creator.id });
  const elsewhere = await createTodo(product.id, "Where a Do was started", { creator: "agent", sessionId: creator.id });
  const doSession = await createSession("todo", elsewhere.id, "Do", "do");
  const found = await createTodo(product.id, "a Do's loose end", { creator: "agent", sessionId: doSession.id });
  await setTodoEpic(BY_PLATFORM, found.id, epic.id);
  await offerFoundWorkNow();
  return epic.ref;
}

/** A claim world that fails the start for `ref` only, as `fail` says, and reaches every other creator. */
function claimWorld(ref: string, fail: (onNotStarted: (why: string) => void | Promise<void>) => Promise<void>): ClaimWorld {
  return {
    offer: async (claim, onNotStarted) => {
      if (claim.epicRef === ref) await fail(onNotStarted);
      return true;
    },
  };
}

describe("a sweep's failed wake logs the start's error cut and redacted (AFK-12302)", () => {
  it("the work review, where the filer it woke never came up", async () => {
    const ref = await finishedWork();
    await reviewFinishedWork(reviewWorld(ref, async (onNotStarted) => await onNotStarted(ERROR)));
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).toContain(`the review could not wake ${ref}'s work: the kubeconfig could not be parsed`);
  });

  it("the work review, where waking the filer threw", async () => {
    const ref = await finishedWork();
    await reviewFinishedWork(reviewWorld(ref, async () => { throw new Error(ERROR); }));
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).toContain(`the review could not wake ${ref}'s work: the kubeconfig could not be parsed`);
  });

  it("the found-work offer, where the creator it woke never came up", async () => {
    const ref = await offeredEpic();
    await sweepEpicClaims(claimWorld(ref, async (onNotStarted) => await onNotStarted(ERROR)));
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).toContain(`the found-work offer could not wake ${ref}'s creator: the kubeconfig could not be parsed`);
  });

  it("the found-work offer, where reaching the creator threw", async () => {
    const ref = await offeredEpic();
    await sweepEpicClaims(claimWorld(ref, async () => { throw new Error(ERROR); }));
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).toContain(`the found-work offer could not wake ${ref}'s creator: the kubeconfig could not be parsed`);
  });
});
