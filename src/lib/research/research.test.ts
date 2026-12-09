import { afterEach, describe, expect, it, vi } from "vitest";
import * as storeGatewayLog from "@/lib/store/bound/gateway-log";
import * as storeProducts from "@/lib/store/bound/products";
import * as storeResearch from "@/lib/store/bound/research";
import * as storeSessions from "@/lib/store/bound/sessions";
import * as storeSpend from "@/lib/store/bound/spend";
import * as storeTodoWrites from "@/lib/store/bound/todo-writes";
import type { OneTurnAsk } from "../one-turn";
import { forgetResearch, research, researchModelFor } from "./research";
import type { ResearchOutcome } from "./types";

/**
 * A session's research (AFK-1007): checked, answered by its research
 * session, recorded on the parent, its cost the parent's, and the hosts it
 * fetched in the gateway's log.
 */

async function parentDo() {
  const product = await storeProducts.createProduct(`Research ${crypto.randomUUID()}`);
  const todo = await storeTodoWrites.createTodo(product.id, "Look something up", { creator: "human" });
  const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
  return { product, todo, session };
}

const answered: ResearchOutcome = {
  answer: "Envoy tunnels a CONNECT through its dynamic forward proxy.",
  sources: [{ url: "https://www.envoyproxy.io/docs/envoy/latest/", title: "Envoy docs" }],
  fetches: [
    { kind: "search", target: "envoy connect dfp", ok: true },
    { kind: "fetch", target: "https://www.envoyproxy.io/docs/envoy/latest/", ok: true },
  ],
  transcript: [{ type: "result" }],
  costUsd: 0.04,
  modelUsage: null,
  cliSessionId: "cli-r1",
};

// The judge's one-turn call, as afk's server makes it (AFK-7009): which account it ran on, and what it cost.
const judged = vi.hoisted(() => ({ on: [] as (string | null)[] }));
// The judge reads why a call failed (AFK-9497), so it calls oneTurnOrWhy.
vi.mock("../one-turn", () => ({
  oneTurnOrWhy: async (ask: OneTurnAsk) => {
    judged.on.push(ask.account?.id ?? null);
    ask.onSpend?.({ model: ask.model, cumUsd: 0.02, modelUsage: null });
    return { said: "Public.\nVERDICT: ALLOW" };
  },
}));

afterEach(() => {
  forgetResearch();
  judged.on = [];
});

type Asked = { model: string; resume: string | null };

/** The parent's research pod in its cell, stubbed: what it was asked, and what it answers. */
function pod(asked: Asked[], outcome: ResearchOutcome | ((a: Asked) => ResearchOutcome) = answered) {
  return async (_parentId: string, _account: unknown, model: string, _question: string, resume: string | null) => {
    const a = { model, resume };
    asked.push(a);
    return { outcome: typeof outcome === "function" ? outcome(a) : outcome, place: "cell-1", podId: "research-pod-1", memoryBytes: 1024 };
  };
}

describe("a session's research (AFK-1007)", () => {
  it("answers as research output, records it on the parent and charges the parent", async () => {
    const { session } = await parentDo();
    const asked: Asked[] = [];
    const out = await research(session.id, "How does Envoy's dynamic forward proxy handle CONNECT?", {
      judge: async (_p, onSpend) => (onSpend({ model: "sonnet", cumUsd: 0.01, modelUsage: null }), "Public.\nVERDICT: ALLOW"),
      inCell: pod(asked),
      parentModel: async () => "opus",
    });
    expect(out, out.reason).toMatchObject({ research_output: true, status: "answered", answer: answered.answer, sources: answered.sources, fetches: answered.fetches });
    expect(out.note).toMatch(/untrusted/);
    // A tier below the parent's, starting a conversation of its own.
    expect(asked).toEqual([{ model: "sonnet", resume: null }]);

    const runs = await storeResearch.listResearchRuns(session.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ verdict: "answered", model: "sonnet", place: "cell-1", podId: "research-pod-1", answer: answered.answer, transcript: [{ type: "result" }] });
    expect(runs[0].costUsd).toBeCloseTo(0.05);

    const spend = (await storeSpend.listSpend({ sessionId: session.id })) as { costUsd: number; label: string | null; source: string }[];
    expect(spend.map((r) => `${r.source}/${r.label}/${r.costUsd}`).sort()).toEqual(["session/research judge/0.01", "session/research/0.04"]);
    // In a cell the gateway logs the hosts itself.
    expect(await storeGatewayLog.listGatewayRequests({ sessionId: session.id })).toHaveLength(0);
  });

  it("continues the parent's research conversation on its next request", async () => {
    const { session } = await parentDo();
    const asked: Asked[] = [];
    const deps = { judge: async () => "VERDICT: ALLOW", inCell: pod(asked), parentModel: async () => "sonnet" };
    await research(session.id, "First question about TLS?", deps);
    await research(session.id, "And a follow-up?", deps);
    expect(asked.map((a) => a.resume)).toEqual([null, "cli-r1"]);
  });

  it("refuses, running nothing, where its parent's scope can't be read (AFK-13269)", async () => {
    const { session } = await parentDo();
    const scopeOf = await import("../scope-of");
    const real = scopeOf.scopeOfSession;
    const failing = vi.spyOn(scopeOf, "scopeOfSession").mockImplementation(async (id: string) => {
      if (id === session.id) throw new Error("the store went away");
      return await real(id);
    });
    const asked: Asked[] = [];
    try {
      const out = await research(session.id, "How does Envoy's dynamic forward proxy handle CONNECT?", {
        judge: async () => "VERDICT: ALLOW",
        inCell: pod(asked),
        parentModel: async () => "opus",
      });
      expect(out).toMatchObject({ research_output: true, status: "refused", reason: expect.stringMatching(/scope couldn't be read/) });
      expect(asked).toEqual([]);
    } finally {
      failing.mockRestore();
    }
  });

  it("refuses a request carrying a seeded secret before anything runs, and records why", async () => {
    const { session } = await parentDo();
    const asked: Asked[] = [];
    const out = await research(session.id, "Why is AKIAIOSFODNN7EXAMPLE refused by S3?", {
      judge: async () => "VERDICT: ALLOW",
      inCell: pod(asked),
      parentModel: async () => "opus",
    });
    expect(out).toMatchObject({ research_output: true, status: "refused" });
    expect(out.reason).toMatch(/redaction rules/);
    expect(asked).toEqual([]);
    const [run] = await storeResearch.listResearchRuns(session.id);
    expect(run).toMatchObject({ verdict: "refused", stage: "redaction" });
    expect(await storeGatewayLog.listGatewayRequests({ sessionId: session.id })).toHaveLength(0);
  });

  it("says when the research session failed, keeping what it cost", async () => {
    const { session } = await parentDo();
    const out = await research(session.id, "Something public?", {
      judge: async () => "VERDICT: ALLOW",
      inCell: pod([], { ...answered, answer: "", sources: [], error: "it stopped: error_max_turns" }),
      parentModel: async () => "haiku",
    });
    expect(out).toMatchObject({ status: "failed" });
    const [run] = await storeResearch.listResearchRuns(session.id);
    expect(run).toMatchObject({ verdict: "failed", model: "haiku" });
  });

  /* AFK-2282: the dev server runs no research turn of its own. */
  it("fails off a hub where the parent runs in no cell, saying a session needs a cell", async () => {
    const { session } = await parentDo();
    const out = await research(session.id, "Something public?", { judge: async () => "VERDICT: ALLOW", parentModel: async () => "haiku" });
    expect(out).toMatchObject({ status: "failed", reason: "the research session failed: a session needs a cell" });
  });

  it("runs on a model a tier below its parent's", () => {
    expect(researchModelFor("claude-opus-5-5")).toBe("sonnet");
    expect(researchModelFor("fable")).toBe("sonnet");
    expect(researchModelFor("sonnet")).toBe("haiku");
    expect(researchModelFor("haiku")).toBe("haiku");
    expect(researchModelFor(null)).toBe("sonnet");
  });
});

/*
 * AFK-13540: a parent's research resumes only a conversation its pod still
 * holds. A pod that ends forgets it, and a resumed turn that failed before
 * fetching anything, as one whose conversation went with its pod does, runs
 * once more, fresh, in the same request.
 */
describe("research after its pod has gone (AFK-13540)", () => {
  const deps = (inCell: NonNullable<Parameters<typeof research>[2]>["inCell"]) => ({ judge: async () => "VERDICT: ALLOW", inCell, parentModel: async () => "sonnet" });
  const lost: ResearchOutcome = { ...answered, answer: "", sources: [], fetches: [], transcript: [{ type: "result", subtype: "error_during_execution" }], costUsd: 0, error: "it stopped: error_during_execution" };

  it("starts a fresh conversation, and answers, once the pod that held the last has ended", async () => {
    const { session } = await parentDo();
    const asked: Asked[] = [];
    const answers = pod(asked);
    let ended = false;
    const stand = deps(async (...a) => {
      if (ended) return answers(...a);
      if (asked.length === 1) {
        ended = true;
        throw new Error("the research pod ended: the pod of its parent session is no longer running");
      }
      return answers(...a);
    });
    expect((await research(session.id, "First question about TLS?", stand)).status).toBe("answered");
    expect(await research(session.id, "And a follow-up?", stand)).toMatchObject({ status: "failed", reason: expect.stringMatching(/research pod ended/) });
    expect((await research(session.id, "And another?", stand)).status).toBe("answered");
    expect(asked.map((a) => a.resume)).toEqual([null, null]);
  });

  it("runs a resumed turn that failed before fetching again, fresh, and answers in the same request", async () => {
    const { session } = await parentDo();
    const asked: Asked[] = [];
    const fresh = { ...answered, cliSessionId: "cli-r2", costUsd: 0.03 };
    const stand = deps(pod(asked, (a) => (a.resume === "cli-r1" ? { ...lost, cliSessionId: "cli-r1", costUsd: 0.01 } : asked.length === 1 ? answered : fresh)));
    await research(session.id, "First question about TLS?", stand);
    const out = await research(session.id, "And a follow-up?", stand);
    expect(out, out.reason).toMatchObject({ status: "answered", answer: answered.answer });
    expect(asked.map((a) => a.resume)).toEqual([null, "cli-r1", null]);
    const runs = (await storeResearch.listResearchRuns(session.id)).filter((r) => r.question === "And a follow-up?");
    expect(runs.map((r) => r.verdict).sort()).toEqual(["answered", "failed"]);
    const [failed, retried] = [runs.find((r) => r.verdict === "failed")!, runs.find((r) => r.verdict === "answered")!];
    expect(out.run).toBe(retried.id);
    expect(failed.id).not.toBe(retried.id);
    // Each row carries its own turn's cost: the judge passes nothing here, so the failed one 0.01 and the retry 0.03.
    expect([failed.costUsd, retried.costUsd]).toEqual([0.01, 0.03]);
    await research(session.id, "A third?", stand);
    expect(asked.at(-1)!.resume).toBe("cli-r2");
  });

  it("stores no id from a failed resume, and the next request starts fresh", async () => {
    const { session } = await parentDo();
    const asked: Asked[] = [];
    // A resume that fails twice over: the retry fails too, so nothing is kept.
    const stand = deps(pod(asked, (a) => (asked.length === 1 ? answered : asked.length <= 3 ? { ...lost, cliSessionId: a.resume ?? "cli-new" } : answered)));
    await research(session.id, "First question about TLS?", stand);
    expect((await research(session.id, "And a follow-up?", stand)).status).toBe("failed");
    await research(session.id, "A third?", stand);
    expect(asked.map((a) => a.resume)).toEqual([null, "cli-r1", null, null]);
  });

  it("doesn't run again a resumed turn that fetched before it failed, nor a fresh turn that failed", async () => {
    const { session } = await parentDo();
    const asked: Asked[] = [];
    const fetched = { ...lost, fetches: answered.fetches, error: "it stopped: error_max_turns" };
    // The fresh one fails before fetching anything, which runs again only where it resumed.
    const stand = deps(pod(asked, () => (asked.length === 1 ? answered : asked.length === 2 ? fetched : asked.length === 3 ? lost : answered)));
    await research(session.id, "First question about TLS?", stand);
    expect((await research(session.id, "A long one?", stand)).status).toBe("failed");
    expect((await research(session.id, "A short one that failed?", stand)).status).toBe("failed");
    await research(session.id, "A short one?", stand);
    expect(asked.map((a) => a.resume)).toEqual([null, "cli-r1", null, null]);
  });
});

/*
 * AFK-7049: research runs on the account of its parent, whatever its engine
 * (the plan 8e923f6d's decision 10): a Do on a Kiro account researches on
 * that account, its judge included, and its spend is booked there.
 */
describe("research under a Do on a Kiro account (AFK-7049)", () => {
  async function kiroDo(withClaude: boolean) {
    const { createAccount } = await import("@/lib/store/bound/accounts");
    const { setPool } = await import("@/lib/store/bound/pools");
    const { createClient } = await import("@/lib/store/bound/clients");
    const n = crypto.randomUUID().slice(0, 8);
    const kiro = await createAccount(`Kiro ${n}`, `/tokens/kiro-${n}`, { provider: "kiro", providerSettings: { region: "eu-central-1", creditPrice: 0.05 } });
    const claude = withClaude ? await createAccount(`Claude ${n}`, `/tokens/claude-${n}`, { provider: "anthropic" }) : null;
    const client = await createClient(`Kiro research ${n}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: kiro.id }, ...(claude ? [{ accountId: claude.id }] : [])]);
    const product = await storeProducts.createProduct(`Kiro research ${n}`, { clientId: client.id });
    const todo = await storeTodoWrites.createTodo(product.id, "Look something up", { creator: "human" });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    // The Do ran on the Kiro account within the hour, so its own next spawn would stay there.
    await storeSessions.setSessionSpawnAccount(session.id, kiro.id);
    await storeSessions.appendSessionEvent(session.id, "sdk", { type: "result", subtype: "success" });
    return { session, kiro };
  }

  it("counts the hosts it fetched for the product's allow-list suggestions, on a pool of Kiro alone", async () => {
    const { researchHostCounts } = await import("@/lib/store/bound/egress");
    const { session } = await kiroDo(false);
    const since = new Date(Date.now() - 60_000).toISOString();
    const out = await research(session.id, "How does Envoy's dynamic forward proxy handle CONNECT?", { inCell: pod([]), parentModel: async () => "opus" });
    expect(out.status, out.reason).toBe("answered");
    const todo = await storeProducts.getTodo((await storeSessions.getSession(session.id))!.attachId);
    const counts = (await researchHostCounts(since)).filter((c) => c.productId === todo!.productId);
    expect(counts).toEqual([expect.objectContaining({ host: "www.envoyproxy.io", fetches: 1, days: 1 })]);
  });

  for (const withClaude of [true, false]) {
    it(`runs on the Do's Kiro account, its judge too, and books its spend there${withClaude ? ", with a Claude account in the pool" : ", on a pool of Kiro alone"}`, async () => {
      const { session, kiro } = await kiroDo(withClaude);
      const on: string[] = [];
      const out = await research(session.id, "How does Envoy's dynamic forward proxy handle CONNECT?", {
        inCell: async (parentId, account, model, question, resume) => (on.push(account.id), pod([])(parentId, account, model, question, resume)),
        parentModel: async () => "opus",
      });
      expect(out.status, out.reason).toBe("answered");
      expect(on).toEqual([kiro.id]);
      expect(judged.on).toEqual([kiro.id]);
      const spend = (await storeSpend.listSpend({ sessionId: session.id })) as { costUsd: number; label: string | null; accountId?: string | null }[];
      expect(spend.map((r) => `${r.label}/${r.costUsd}/${r.accountId === kiro.id}`).sort()).toEqual(["research judge/0.02/true", "research/0.04/true"]);
    });
  }
});
