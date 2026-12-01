import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "./domain/clients";
import type { OneTurnAsk } from "./one-turn";

/**
 * Each of afk's own one-turn calls hands the account its pick gave to the
 * one-turn call, a Kiro account as any other (AFK-7009), and reads the
 * answer that comes back. The call itself, on Kiro, is `one-turn.test.ts`'s.
 */

const asked = vi.hoisted(() => ({ asks: [] as OneTurnAsk[], answer: "" }));
vi.mock("./one-turn", async (real) => {
  const oneTurn = async (ask: OneTurnAsk) => {
    asked.asks.push(ask);
    ask.onSpend?.({ model: ask.model, cumUsd: 0.02, modelUsage: { "claude-sonnet-5.5": { costUSD: 0.02, provider: "kiro" } as never } });
    return asked.answer;
  };
  // The judges read why a call failed (AFK-9497), so they call this instead.
  return { ...(await real<typeof import("./one-turn")>()), oneTurn, oneTurnOrWhy: async (ask: OneTurnAsk) => ({ said: await oneTurn(ask) }) };
});

const KIRO = { id: "kiro-seat", name: "Kiro seat", provider: "kiro", providerSettings: { region: "eu-central-1", creditPrice: 0.04 }, modelMap: {} } as unknown as Account;

afterEach(() => {
  asked.asks.length = 0;
  vi.unstubAllEnvs();
});

const said = (answer: string) => void (asked.answer = answer);
const lastAsk = () => asked.asks.at(-1)!;

describe("afk's own calls on a pool whose only account is Kiro", () => {
  it("reads a todo's kind and size on it", async () => {
    const { classifyTodo } = await import("./todo-kind");
    said("A new export.\n\nKIND: feature\nSIZE: M\nLANDS: yes");
    const spent: number[] = [];
    const answer = await classifyTodo({ ref: "K-1", title: "Add a CSV export", body: "" }, { name: "Shop", ask: "" }, undefined, undefined, (c) => spent.push(c.cumUsd), KIRO);
    expect(answer).toMatchObject({ kind: "feature", size: "M", landsCode: true });
    expect(lastAsk()).toMatchObject({ call: "todo-kind", account: KIRO, model: "sonnet" });
    expect(spent).toEqual([0.02]);
  });

  it("reads a todo's waits on it", async () => {
    const { readTodoWaits } = await import("./todo-waits");
    said('WAITS: {"proves_after": ["K-1"]}');
    const reading = await readTodoWaits({ ref: "K-2", title: "Read once K-1 lands", body: "" }, { name: "Shop" }, undefined, KIRO);
    expect(reading).toMatchObject({ provesAfter: ["K-1"] });
    expect(lastAsk()).toMatchObject({ call: "todo-waits", account: KIRO });
  });

  it("reads an unmarked question's kind on it", async () => {
    vi.stubEnv("VITEST", "");
    const { classifyQuestionKind } = await import("./question-kind");
    said("It asks about scope.\nKIND: product");
    const kind = await classifyQuestionKind("Should this ship in the first cut?", [{ label: "Yes" }, { label: "No" }], null, undefined, undefined, KIRO);
    expect(kind).toBe("product");
    expect(lastAsk()).toMatchObject({ call: "question-kind", account: KIRO, model: "haiku" });
  });

  it("reads a turn's rest verdict on it", async () => {
    vi.stubEnv("VITEST", "");
    const { classifyRest } = await import("./rest-verdict");
    said('{"state": "needs_you", "line": "It asks which of two designs to build."}');
    const verdict = await classifyRest({ kind: "do/todo", user: "", tools: [], tasks: [], text: "Which of the two designs should I build?", todoOpen: true }, undefined, undefined, undefined, KIRO);
    expect(verdict).toMatchObject({ state: "needs_you" });
    expect(lastAsk()).toMatchObject({ call: "rest-verdict", account: KIRO, model: "haiku" });
    expect(lastAsk().timeoutMs).toBeGreaterThan(0);
  });

  it("judges a research request on it", async () => {
    const { judgeOn } = await import("./guardrails/research-check");
    said("No private data.\nVERDICT: ALLOW");
    expect(await judgeOn(KIRO)("Is CSV RFC 4180 strict about quotes?", () => {})).toContain("VERDICT: ALLOW");
    expect(lastAsk()).toMatchObject({ call: "research-judge", account: KIRO });
  });

  it("judges a write into another team's tracker on it", async () => {
    const { upstreamJudgeOn } = await import("./upstream/judge");
    said("What is worth filing: a spec change.\nVERDICT: ALLOW");
    expect(await upstreamJudgeOn(KIRO)("The write.", () => {})).toContain("VERDICT: ALLOW");
    expect(lastAsk()).toMatchObject({ call: "upstream-judge", account: KIRO });
  });
});
