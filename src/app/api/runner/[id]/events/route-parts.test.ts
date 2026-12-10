import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { log } from "@/lib/log";
import { sessionManager } from "@/lib/session-manager";
import { hashToken } from "@/lib/runner-link";
import { PROTOCOL_HEADER, RUNNER_PROTOCOL } from "@/lib/runner-protocol";
import { withRequestNote } from "@/lib/request-note";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createSession, setSessionCliId, setSessionRunner, setSessionStatus } from "@/lib/store/bound/sessions";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN } from "@/lib/domain/todos";
import { initMessage, ScriptedCli, testSpec, until } from "@/lib/session-manager-testing";
import { closeWindow, forgetThreadShare, noteHeldLook } from "@/lib/thread-share";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("@/lib/shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));

const realFactory = sessionManager.liveSession;

afterEach(() => {
  sessionManager.liveSession = realFactory;
  forgetThreadShare();
  vi.restoreAllMocks();
});

/**
 * A runner's outbox post by part (AFK-13770): on the hub a post cost the
 * leader's thread about 12 ms under the route's one name. With a window
 * open, the route's own parts, the link's store and wait for the session,
 * and the session's fan-out to its listeners each read apart, and work a
 * listener started reads as the fan-out's later work, not the fan-out's.
 */
describe("a runner's outbox post in a thread-share window", () => {
  it("is timed by part, the fan-out's later work apart", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      return new LiveSession(id, async () => testSpec(), {
        query: (params) => {
          const q = cli.fn(params);
          cli.push(initMessage(`cli-${id}`));
          return q;
        },
      });
    };
    const { POST: hello } = await import("../hello/route");
    const { POST: events } = await import("./route");
    const product = await createProduct(`Parted ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "Build it", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await setSessionStatus(row.id, "running");
    await setSessionRunner(row.id, hashToken("tok"));
    const post = (body: unknown) =>
      new Request(`http://x/api/runner/${row.id}/events`, {
        method: "POST",
        headers: { authorization: "Bearer tok", [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL) },
        body: JSON.stringify(body),
      });
    const params = { params: Promise.resolve({ id: row.id }) };
    expect((await hello(post({ protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 0, busy: true }), params)).status).toBe(200);
    const live = liveSessions.get(row.id)!;
    expect(await until(() => live.status === "running")).toBe(true);
    // A listener whose work goes on after the fan-out has settled, as a stream's relay may.
    let later: Promise<void> | null = null;
    live.emitter.on("event", () => {
      later ??= (async () => {
        await new Promise((r) => setTimeout(r, 1));
      })();
    });

    const at = Date.now();
    [at - 2_000, at - 1_000, at].forEach((t) => noteHeldLook(t, 1_500, 1_000));
    const note = { source: "line" as const, route: "POST /api/runner/[id]/events", statements: 0, bytes: null };
    const message = { type: "assistant", uuid: "u-parted", session_id: `cli-${row.id}`, message: { role: "assistant", content: [{ type: "text", text: "parted" }] } };
    const answered = await withRequestNote(note, async () => {
      const res = await events(post({ events: [{ seq: 1, message }] }), params);
      await later;
      return res;
    });
    expect(await answered.json()).toEqual({ acked: 1, watched: false });
    const share = await closeWindow();
    const parts = share!.routeParts!.find((p) => p.route === "POST /api/runner/[id]/events")!;
    expect(parts.requests).toBe(1);
    expect(parts.parts.map((p) => p.name).sort()).toEqual(expect.arrayContaining(["body", "runner", "deliver", "store", "fan-out", "fan-out later"]));
  });
});
