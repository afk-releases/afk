// @vitest-environment node
/*
 * AFK-10942: afk's go-ahead check is started fresh on the batch that lifts a
 * Do's plan hold, its wake naming the todo so its turns are booked to it, and
 * is spawned as the Security lead's terms set out: the reads its prompt names
 * and its two answers, `Read`, `Grep` and `Glob` alone over a clone its runner
 * makes read-only, no other server, no skill.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { questionRoutes } from "@/lib/question-routes";
import { sessionManager } from "@/lib/session-manager";
import { PRODUCT_JOBS } from "@/lib/session-specs";
import { productSurface } from "@/lib/harness-mcp";
import { GO_AHEAD_BUILT_INS, GO_AHEAD_SURFACE, JOB_PROFILE } from "@/lib/job-profiles";
import { GO_AHEAD_CHECK } from "@/lib/grill";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, getSession, listSessionEvents } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN } from "@/lib/domain/todos";
import { ScriptedCli, testSpec, drain } from "./session-manager-testing";
// Its sessions are spawned with a harness server, so it wires the tool factories the helper leaves unwired (AFK-11079).
import "./session-wire";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));

const PLAN = { question: "Change src/lib/route-policy.ts so?", options: [{ label: "Yes", recommended: true }, { label: "No" }] };
let n = 0;

describe("afk's go-ahead check, started on a Do's plan go-ahead", () => {
  const realFactory = sessionManager.liveSession;
  beforeEach(() => {
    sessionManager.liveSession = (id) => new LiveSession(id, async () => testSpec(), { query: new ScriptedCli().fn });
  });
  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  it("starts a go-ahead check whose wake names the todo, so its turns are booked to it", async () => {
    const product = await createProduct(`A checked product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Route the plan", BY_HUMAN);
    const reach = await questionRoutes.routeToGoAhead("a-do", todo.id, [PLAN] as never);
    expect("reached" in reach).toBe(true);
    const origin = (reach as { reached: { sessionId: string; label: string; check?: boolean } }).reached;
    expect(origin).toMatchObject({ label: GO_AHEAD_CHECK, check: true });
    await drain();
    const row = await getSession(origin.sessionId);
    expect(row).toMatchObject({ job: "go_ahead", title: `Go-ahead check for ${todo.ref}`, altitude: "product", attachId: product.id });
    const wake = (await listSessionEvents(origin.sessionId)).find((e) => e.type === "questions_routed");
    // Criterion 8: the wake names the todo, which charges the check's turns to it (AFK-1945).
    expect(wake?.payload).toMatchObject({ todo: todo.ref, questions: [PLAN.question], check: true, asker: "a-do", paths: ["src/lib/route-policy.ts"] });
  });
});

describe("the go-ahead check's spawn (criterion 5)", () => {
  it("holds the reads its prompt names, its two answers, and Read, Grep and Glob over a read-only clone", async () => {
    const product = await createProduct(`A checked spec product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const row = await createSession("product", product.id, "Go-ahead check for AFK-1", "go_ahead");
    await appendSessionEvent(row.id, "questions_routed", { todo: "AFK-1", questions: [PLAN.question], headers: [null], check: true, paths: ["src/lib/route-policy.ts"] });
    const spec = await PRODUCT_JOBS.go_ahead(product.id, row.id);
    expect(spec.name).toBe(`${product.slug}/check/AFK-1`);
    expect([...(spec.onlyTools ?? [])].filter((t) => !t.startsWith("mcp__")).sort()).toEqual([...GO_AHEAD_BUILT_INS].sort());
    expect([...(spec.onlyTools ?? [])].filter((t) => t.startsWith("mcp__")).sort()).toEqual([...GO_AHEAD_SURFACE].map((t) => `mcp__harness__${t}`).sort());
    expect(Object.keys(spec.mcpServers ?? {})).toEqual(["harness"]);
    expect(spec.skills).toEqual([]);
    expect(spec.readOnlyClone).toEqual({ path: `/git/${product.slug}/afk.git`, dir: `${spec.cwd}/afk` });
    expect(spec.systemPromptAppend).toContain("You are afk's go-ahead check for AFK-1.");
    expect(spec.systemPromptAppend).toContain(`afk's code at main, in ${spec.cwd}/afk,`);
    expect(JOB_PROFILE.go_ahead).toMatchObject({ keepsNoMemory: true, answersNothing: true, skills: [] });
  });

  it("never starts on a row its route didn't wake", async () => {
    const product = await createProduct(`An unchecked product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const row = await createSession("product", product.id, "Go-ahead check for AFK-1", "go_ahead");
    await expect(PRODUCT_JOBS.go_ahead(product.id, row.id)).rejects.toThrow("starts only on a Do's plan go-ahead");
  });

  it("is served the reads its prompt names, answer_questions and pass_on, and nothing else", async () => {
    const product = await createProduct(`A served check product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const passOn = async (todo: string, reading: string) => `passed ${todo} on: ${reading}`;
    const tools = await productSurface(
      { productId: product.id, sessionId: "a-check", job: "go_ahead", rolesOn: [], platform: true },
      { hooks: { answerQuestions: async () => "", passOn } },
    );
    expect(tools.map((t) => t.name).sort()).toEqual([...GO_AHEAD_SURFACE].sort());
    const result = await tools.find((t) => t.name === "pass_on")!.run({ todo: "AFK-1", reading: "the filer's call" } as never);
    expect(JSON.stringify(result)).toContain("passed AFK-1 on: the filer's call");
  });
});
