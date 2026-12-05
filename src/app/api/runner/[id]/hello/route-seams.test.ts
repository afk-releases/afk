import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { sessionManager } from "@/lib/session-manager";
import { RUNNER_REVIVE } from "@/lib/session-revives";
import { hashToken } from "@/lib/runner-link";
import { PROTOCOL_HEADER, RUNNER_PROTOCOL } from "@/lib/runner-protocol";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createSession, listSessionEvents, setSessionCliId, setSessionRunner, setSessionStatus } from "@/lib/store/bound/sessions";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN } from "@/lib/domain/todos";
import { initMessage, ScriptedCli, testSpec, until } from "@/lib/session-manager-testing";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("@/lib/shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));

const realFactory = sessionManager.liveSession;
const timing = { ...RUNNER_REVIVE };
let runner: ReturnType<typeof spawn> | null = null;

afterEach(() => {
  sessionManager.liveSession = realFactory;
  Object.assign(RUNNER_REVIVE, timing);
  runner?.kill();
  runner = null;
});

/**
 * A runner adopted after a restart (AFK-6040). Next bundles a module once per
 * bundle, so the hello route's `runner-link.ts` is a copy of its own, and the
 * link it makes is that copy's `RunnerLink`; the live session it is adopted
 * into is made by the factory of whichever manager loaded first (AFK-5974),
 * whose `SessionRunner` tests the link against its own copy's class. The
 * manager loaded above, in the first bundle; `vi.resetModules` makes the
 * routes a second. Tested by class, the session took the link for an
 * in-process query: it stored every message again, and lost its runner with
 * no `lost` mark, so nothing revived it.
 */
describe("a runner adopted through the hello route's bundle", () => {
  it("stores each message once, and is revived when its runner dies mid-turn", async () => {
    const clis: ScriptedCli[] = [];
    Object.assign(RUNNER_REVIVE, { firstMs: 20, retryMs: 40 });
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      clis.push(cli);
      return new LiveSession(id, async () => testSpec(), {
        query: (params) => {
          const q = cli.fn(params);
          cli.push(initMessage(`cli-${id}`));
          return q;
        },
      });
    };
    vi.resetModules();
    const { POST: hello } = await import("./route");
    const { POST: events } = await import("../events/route");
    const routeLinks = await import("@/lib/runner-link");
    const watch = { ...routeLinks.RUNNER_WATCH };
    Object.assign(routeLinks.RUNNER_WATCH, { ms: 20 });

    try {
      const product = await createProduct(`Adopted ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
      const todo = await createTodo(product.id, "Build it", BY_HUMAN);
      const row = await createSession("todo", todo.id, "Do", "do");
      await setSessionCliId(row.id, `cli-${row.id}`);
      await setSessionStatus(row.id, "running");
      await setSessionRunner(row.id, hashToken("tok"));
      runner = spawn("sleep", ["600"], { cwd: tmpdir(), stdio: "ignore" });

      const post = (body: unknown) =>
        new Request(`http://x/api/runner/${row.id}`, {
          method: "POST",
          headers: { authorization: "Bearer tok", [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL) },
          body: JSON.stringify(body),
        });
      const params = { params: Promise.resolve({ id: row.id }) };
      const said = await hello(post({ protocol: RUNNER_PROTOCOL, pid: runner.pid, cliPid: null, port: 1, seq: 0, busy: true }), params);
      expect(said.status).toBe(200);
      const adopted = liveSessions.get(row.id)!;
      expect(await until(() => adopted.status === "running")).toBe(true);

      const message = { type: "assistant", uuid: "u-adopted", session_id: `cli-${row.id}`, message: { role: "assistant", content: [{ type: "text", text: "still here" }] } };
      const acked = await events(post({ events: [{ seq: 1, message }] }), params);
      expect(await acked.json()).toEqual({ acked: 1, watched: false });
      // While a browser has the session on screen, the answer says so, and the runner streams as written (AFK-13190).
      const leave = adopted.addViewer("p-ada");
      const watchedNow = await events(post({ events: [{ seq: 2, message: { type: "system", subtype: "status", status: "requesting" } }] }), params);
      expect(await watchedNow.json()).toEqual({ acked: 2, watched: true });
      leave();
      const stored = async () => (await listSessionEvents(row.id)).filter((e) => e.type === "sdk" && (e.payload as { uuid?: string }).uuid === "u-adopted");
      await new Promise((r) => setTimeout(r, 100));
      expect(await stored()).toHaveLength(1);

      // Its runner's process goes, mid-turn.
      const exited = once(runner, "exit");
      runner.kill();
      await exited;
      expect(await until(() => adopted.status === "error")).toBe(true);
      const errors = async () => (await listSessionEvents(row.id)).filter((e) => e.type === "error").map((e) => e.payload as { lost?: string });
      expect(await until(async () => (await errors()).some((e) => e.lost === "mid_turn"))).toBe(true);
      const told = () => clis.some((c) => c.prompts.some((p) => p.includes("exited while afk kept running")));
      expect(await until(told, 5000)).toBe(true);
      expect(liveSessions.get(row.id)).not.toBe(adopted);
    } finally {
      Object.assign(routeLinks.RUNNER_WATCH, watch);
    }
  });
});
