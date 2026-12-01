import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { log } from "./log";
import { LiveSession } from "@/lib/live-session";
import { peerMessages } from "@/lib/peer-messages";
import { sessionManager } from "@/lib/session-manager";
import { sessionRevives } from "@/lib/session-revives";
import { sessionStarts } from "@/lib/session-starts";
import { getClickOpRun, startClickOpRun } from "@/lib/store/bound/click-op-runs";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { createProduct, getProduct, getTodo, markWaitMet, setProductRole, setTodoOnActivity, setTodoWait } from "@/lib/store/bound/products";
import { createRangeReview, getRangeReview } from "@/lib/store/bound/range-reviews";
import { appendSessionEvent, createSession, setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { testSpec, until } from "./session-manager-testing";
// Its sessions are spawned with a harness server, so it wires the tool factories the helper leaves unwired (AFK-11079).
import "./session-wire";

/* AFK-12302: a session start that fails says its error cut and redacted wherever afk stores or tells it, never what a parser quoted after its first `: `. */

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));

const SECRET = "fixture-start-secret-12302";
const ERROR = `the kubeconfig could not be parsed: apiVersion: v1 token: ${SECRET}`;
const CUT = "the kubeconfig could not be parsed";

describe("a start that fails quoting a secret after its first `: `", () => {
  let n = 0;
  /** Whether the next spawn throws ERROR. */
  let spawnFails: boolean;
  let lines: string[];
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    spawnFails = false;
    lines = [];
    for (const level of ["error", "warn", "info"] as const) {
      vi.spyOn(log, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    sessionManager.liveSession = (id) =>
      new LiveSession(id, async () => testSpec(), {
        query: async () => {
          if (spawnFails) throw new Error(ERROR);
          throw new Error("this file spawns no CLI that comes up");
        },
      });
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
    vi.restoreAllMocks();
  });

  /** A todo on Activity whose Do has ended with a resume handle, and its peer name. */
  async function aParkedDo() {
    const product = await createProduct(`A start-error product ${++n} ${Math.random()}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const todo = await createTodo(product.id, "Wait on dev", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await appendSessionEvent(row.id, "session_ended", { by: "finished" });
    const name = `${(await getProduct(product.id))!.slug}/do/${todo.ref}`;
    return { product, todo, row, name };
  }

  it("names a Do's failed start on its card cut, without the secret", async () => {
    const parked = await aParkedDo();
    await setTodoWait(BY_PLATFORM, parked.todo.id, {
      on: { kind: "health", url: "https://dev.example.com/health", commit: "c6fffe4" },
      why: "dev reaching c6fffe4",
    });
    await markWaitMet(parked.todo.id);
    spawnFails = true;

    expect(await sessionRevives.reviveRest(parked.todo.id)).toBeNull();
    expect(await until(async () => (await getTodo(parked.todo.id))!.startFailedWhy !== null)).toBe(true);

    const after = (await getTodo(parked.todo.id))!;
    expect(after.startFailedWhy).toBe(`didn't start · ${CUT}`);
    expect(after.startFailedWhy).not.toContain(SECRET);
  });

  it("ends a click op's run saying its browser didn't start, without the secret", async () => {
    const product = await createProduct(`A click op product ${++n} ${Math.random()}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Press it", BY_HUMAN);
    const run = (await startClickOpRun(todo.id, { id: null, name: "Fixture" }))!;
    spawnFails = true;

    await sessionStarts.startClickOpDriver({ ref: todo.ref, productId: product.id }, run.id, "Press Save on acme.example.com");
    expect(await until(async () => (await getClickOpRun(run.id))!.state === "lost")).toBe(true);

    const ended = (await getClickOpRun(run.id))!;
    expect(ended.state).toBe("lost");
    expect(ended.why).toBe(`afk's browser didn't start: ${CUT}`);
    expect(ended.why).not.toContain(SECRET);
  });

  it("requeues a release Verify whose start fails, its row and its line without the secret", async () => {
    const product = await createProduct(`A range product ${++n} ${Math.random()}`, { clientId: PERSONAL_CLIENT_ID });
    const r = await createRangeReview({ productId: product.id, chain: "hub", target: "hub", ranges: [{ repo: "app", from: "a".repeat(40), to: "b".repeat(40), commits: 2 }], askedBy: null });
    spawnFails = true;

    expect(await sessionStarts.startVerifyRound("range", r)).toBeNull();
    expect(await until(async () => (await getRangeReview(r.id))!.startFailedWhy !== null)).toBe(true);

    const after = (await getRangeReview(r.id))!;
    expect(after.state).toBe("queued");
    expect(after.startFailedWhy).toContain(CUT);
    expect(after.startFailedWhy).not.toContain(SECRET);
    expect(lines.join("\n")).toContain("the release Verify of hub's range didn't start");
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("tells the parked Do whose peer message's role never came up why, without the secret", async () => {
    const parked = await aParkedDo();
    const role = await createSession("product", parked.product.id, "Message for X", "tech_lead");
    await appendSessionEvent(role.id, "status", { status: "starting" });
    await appendSessionEvent(role.id, "cell_waiting", { line: "waiting for a node in Acme's cell" });
    let fail: ((why: string) => void | Promise<void>) | null = null;
    peerMessages.tellPeerIfLost({ id: role.id, ifStartFails: (undo) => void (fail = undo) }, parked.row.id, "acme/role/ACME-9", "is ACME-1 yours?");
    await appendSessionEvent(role.id, "error", { message: ERROR });
    await fail!(ERROR);

    const [said] = await untoldDoMessagesFor(parked.todo.id);
    expect(said.message).toContain("Your message to acme/role/ACME-9 was not delivered after all");
    expect(said.message).toContain(CUT);
    expect(said.message).not.toContain(SECRET);
  });
});
