import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createPlanVerification, endPlanVerification, setPlanVerificationSession } from "./store/bound/plan-verifications";
import { createProduct } from "./store/bound/products";
import { createRangeReview, endRangeReview, startRangeReviewRow } from "./store/bound/range-reviews";
import { createSession, markSessionLimited, setSessionStatus } from "./store/bound/sessions";
import { createTodo, setTodoState } from "./store/bound/todo-writes";
import { createVerification, endVerification, startVerification } from "./store/bound/verifications";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { SCRATCH_ROOT } from "./repo-path";
import { SCRATCH_PASS_UNUSED_MS, SCRATCH_UNUSED_MS, scratchEnv, scratchesOnDisk, scratchStanding, sessionScratchDir, sweepSessionScratch, type ScratchStanding, type ScratchWorld } from "./session-scratch";

// What this server holds live, scripted: importing the real session manager
// cold costs ~25s, which a loaded machine pushes past the suite's timeout.
const live = new Map<string, { status: string }>();
vi.mock("./live-sessions", () => ({ liveSessions: { get: (id: string) => live.get(id) } }));

/**
 * Each session's scratch directory (AFK-2132): made at spawn, kept while its
 * session can come back, and deleted once it cannot.
 */

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-10-23T18:00:00Z");

function world(dirs: Record<string, { standing: ScratchStanding; usedAt: number }>): ScratchWorld & { removed: string[] } {
  const removed: string[] = [];
  return {
    removed,
    scratches: async () => Object.entries(dirs).map(([sessionId, d]) => ({ sessionId, usedAt: d.usedAt })),
    standing: async (id) => dirs[id]!.standing,
    remove: async (id) => {
      removed.push(id);
    },
  };
}

describe("sweepSessionScratch", () => {
  it("deletes what cannot come back, a pass unused a day, and what is idle past revival, and nothing else", async () => {
    const w = world({
      closed: { standing: "todo_closed", usedAt: NOW },
      over: { standing: "round_over", usedAt: NOW },
      orphan: { standing: "no_row", usedAt: NOW },
      live: { standing: "live", usedAt: NOW - 90 * DAY },
      parked: { standing: "can_return", usedAt: NOW - 60 * DAY },
      passed: { standing: "pass", usedAt: NOW - SCRATCH_PASS_UNUSED_MS },
      passing: { standing: "pass", usedAt: NOW - 23 * 60 * 60_000 },
      stale: { standing: "idle", usedAt: NOW - SCRATCH_UNUSED_MS },
      recent: { standing: "idle", usedAt: NOW - 29 * DAY },
    });
    expect(await sweepSessionScratch(w, NOW)).toEqual([
      { sessionId: "closed", why: "its todo has closed" },
      { sessionId: "over", why: "its Verify's round is over" },
      { sessionId: "orphan", why: "no session row owns it" },
      { sessionId: "passed", why: "its pass has sat unused a day" },
      { sessionId: "stale", why: "it has sat unused 30 days" },
    ]);
  });

  it("leaves a directory whose delete throws, and carries on", async () => {
    const w = world({ a: { standing: "no_row", usedAt: NOW }, b: { standing: "no_row", usedAt: NOW } });
    w.remove = async (id) => {
      if (id === "a") throw new Error("came back");
      w.removed.push(id);
    };
    expect((await sweepSessionScratch(w, NOW)).map((r) => r.sessionId)).toEqual(["b"]);
  });
});

describe("scratchesOnDisk", () => {
  it("reads each session's directory, and none moved aside to be deleted (AFK-2293)", async () => {
    const aside = path.join(SCRATCH_ROOT, ".removing-s-2293-x");
    mkdirSync(path.join(aside, "deep"), { recursive: true });
    scratchEnv("s-2293");
    const ids = (await scratchesOnDisk()).map((s) => s.sessionId);
    expect(ids).toContain("s-2293");
    expect(ids).not.toContain(".removing-s-2293-x");
    rmSync(aside, { recursive: true, force: true });
    rmSync(sessionScratchDir("s-2293"), { recursive: true, force: true });
  });
});

describe("scratchEnv", () => {
  it("names the session's own directory under the scratch root, made ready to clone into", () => {
    const dir = sessionScratchDir("s-2132");
    rmSync(dir, { recursive: true, force: true });
    expect(scratchEnv("s-2132")).toEqual({ AFK_SCRATCH: dir });
    expect(dir.startsWith(SCRATCH_ROOT)).toBe(true);
    expect(existsSync(dir)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("scratchStanding", () => {
  it("keeps a parked Do's while its todo is open, and lets it go once the todo closes", async () => {
    const product = await createProduct("Scratch");
    const todo = await createTodo(product.id, "Park a while", BY_HUMAN);
    const s = await createSession("todo", todo.id, "Do", "do");
    expect(await scratchStanding(s.id)).toBe("live");
    await setSessionStatus(s.id, "ended");
    expect(await scratchStanding(s.id)).toBe("can_return");
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    expect(await scratchStanding(s.id)).toBe("todo_closed");
  });

  it("never takes a live session's, even on a closed todo", async () => {
    const product = await createProduct("Scratch live");
    const todo = await createTodo(product.id, "Close then clean", BY_HUMAN);
    const s = await createSession("todo", todo.id, "Do", "do");
    await setSessionStatus(s.id, "running");
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    expect(await scratchStanding(s.id)).toBe("live");
    // Live on this server though its row reads ended: the manager wins.
    await setSessionStatus(s.id, "ended");
    live.set(s.id, { status: "running" });
    expect(await scratchStanding(s.id)).toBe("live");
    live.delete(s.id);
    expect(await scratchStanding(s.id)).toBe("todo_closed");
  });

  it("lets a branch Verify's go once its round has ended", async () => {
    const product = await createProduct("Scratch verify");
    const todo = await createTodo(product.id, "Verify me", BY_HUMAN);
    const doSession = await createSession("todo", todo.id, "Do", "do");
    const verify = await createSession("product", product.id, "Verify", "verify");
    const v = await createVerification({
      productId: product.id, todoId: todo.id, doSessionId: doSession.id, repoName: "w", branch: "b",
      headSha: "a".repeat(40), patchId: "p", messagesId: "m".repeat(64), round: 1, proof: "", disputes: [], rulings: [],
    });
    await startVerification(v.id, verify.id);
    await setSessionStatus(verify.id, "ended");
    expect(await scratchStanding(verify.id)).toBe("can_return");
    await endVerification(v.id, "passed", [], null);
    expect(await scratchStanding(verify.id)).toBe("round_over");
  });

  it("lets a range Verify's go once its round has ended (AFK-3857)", async () => {
    const product = await createProduct("Scratch range");
    const r = await createRangeReview({ productId: product.id, chain: "hub", target: "hub", ranges: [{ repo: "app", from: "a".repeat(40), to: "b".repeat(40), commits: 2 }], askedBy: null });
    const verify = await createSession("product", product.id, "Verify", "verify");
    await startRangeReviewRow(r.id, verify.id);
    await setSessionStatus(verify.id, "ended");
    expect(await scratchStanding(verify.id)).toBe("can_return");
    await endRangeReview(r.id, "failed", [], null);
    expect(await scratchStanding(verify.id)).toBe("round_over");
  });

  it("lets a plan Verify's go once its round has ended (AFK-3857)", async () => {
    const product = await createProduct("Scratch plan");
    const exploration = await createSession("product", product.id, "Plan it");
    const p = await createPlanVerification({ productId: product.id, explorationSessionId: exploration.id, docId: "d", designId: null, contentKey: "doc:x", round: 1, context: "", rulings: [] });
    const verify = await createSession("product", product.id, "Verify", "verify");
    await setPlanVerificationSession(p.id, verify.id);
    await setSessionStatus(verify.id, "ended");
    expect(await scratchStanding(verify.id)).toBe("can_return");
    await endPlanVerification(p.id, "passed", [], null);
    expect(await scratchStanding(verify.id)).toBe("round_over");
  });

  it("lets an ended Verify that holds no round go (AFK-3857)", async () => {
    const product = await createProduct("Scratch roundless");
    const verify = await createSession("product", product.id, "Verify", "verify");
    await setSessionStatus(verify.id, "ended");
    expect(await scratchStanding(verify.id)).toBe("round_over");
  });

  it("gives a role's pass a day, by its title, the old codebase pass's included (AFK-3857)", async () => {
    const product = await createProduct("Scratch pass");
    const passes = [
      await createSession("product", product.id, "Codebase pass · 30 Oct", "tech_lead"),
      await createSession("product", product.id, "Architecture pass · 26 Oct", "tech_lead"),
      await createSession("product", product.id, "UX pass · 30 Oct", "ux_manager"),
      await createSession("product", product.id, "Security pass · 30 Oct", "security_lead"),
      await createSession("product", product.id, "Operations pass · 30 Oct", "ops_manager"),
    ];
    for (const s of passes) {
      await setSessionStatus(s.id, "ended");
      expect(await scratchStanding(s.id, NOW)).toBe("pass");
    }
    await markSessionLimited(passes[0]!.id, "default", new Date(NOW + DAY).toISOString());
    expect(await scratchStanding(passes[0]!.id, NOW)).toBe("live");
  });

  it("keeps a hand-run pass and a role's other sessions to 30 days (AFK-3857)", async () => {
    const product = await createProduct("Scratch not a pass");
    const others = [
      await createSession("product", product.id, "Codebase pass · 30 Oct", "architecture"),
      await createSession("product", product.id, "UX pass · 30 Oct", "ux"),
      await createSession("product", product.id, "Wake · 30 Oct", "tech_lead"),
      await createSession("product", product.id, "Codebase pass · 30 Oct", "ops_manager"),
    ];
    for (const s of others) {
      await setSessionStatus(s.id, "ended");
      expect(await scratchStanding(s.id, NOW)).toBe("idle");
    }
  });

  it("holds an exploration's while a usage limit will wake it, and leaves it to time otherwise", async () => {
    const product = await createProduct("Scratch explore");
    const s = await createSession("product", product.id, "Explore");
    await setSessionStatus(s.id, "ended");
    expect(await scratchStanding(s.id, NOW)).toBe("idle");
    await markSessionLimited(s.id, "default", new Date(NOW + DAY).toISOString());
    expect(await scratchStanding(s.id, NOW)).toBe("live");
    expect(await scratchStanding(s.id, NOW + 2 * DAY)).toBe("idle");
  });

  it("lets go of a directory no session row owns", async () => {
    expect(await scratchStanding("no-such-session")).toBe("no_row");
  });
});
