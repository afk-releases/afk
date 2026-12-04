/**
 * AFK-12766. A session's pump outlives whatever started it, so it runs
 * apart from it: never in the request note, the statement count or the call
 * mark of the press that started it or the runner's hello that adopted it,
 * and under a thread-share holder of its own, `session <job>`. Read where the
 * pump meets the process's edge: each time it asks the CLI for its next
 * message, the stand-in records what the pump's context then holds.
 *
 * One of the session manager's test files: the scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts, which also says why
 * each mock below is there.
 */
import { describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import type { QueryFn, SessionQuery } from "@/lib/session-runner";
import { appendSessionEvent } from "@/lib/store/bound/sessions";
import { calledByCommand, viaCommand } from "./call-via";
import { requestNote, withRequestNote } from "./request-note";
import { countStatements, inCountedCall } from "./store/connection";
import { holderNow } from "./thread-share";
import { initMessage, makeSession, resultMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";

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

interface Seen {
  holder: string;
  note: string | null;
  counted: boolean;
  called: boolean;
}

/** The scripted CLI, its stream recording what the pump's context holds each time the pump asks for a message. */
function watched(cli: ScriptedCli, seen: Seen[]): QueryFn {
  return (args) => {
    const q = cli.fn(args) as SessionQuery;
    const it = q[Symbol.asyncIterator]();
    return Object.assign(Object.create(q) as SessionQuery, {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          seen.push({ holder: holderNow(), note: requestNote()?.route ?? null, counted: inCountedCall(), called: calledByCommand() });
          return it.next();
        },
      }),
    });
  };
}

const press = { source: "person" as const, route: "POST /api/sessions/[id]/message", statements: 0, bytes: null };
const hello = { source: "line" as const, route: "POST /api/runner/[id]/hello", statements: 0, bytes: null };
const apart = (holder: string): Seen => ({ holder, note: null, counted: false, called: false });

describe("a session's pump", () => {
  it("runs apart from the press that started it", async () => {
    const cli = new ScriptedCli();
    const seen: Seen[] = [];
    const { id } = await makeSession(cli);
    const session = new LiveSession(id, async () => testSpec(), { query: watched(cli, seen) });
    await viaCommand(() => countStatements(() => withRequestNote({ ...press }, () => session.start({ text: "go" }))));
    cli.push(initMessage("cli-1"));
    cli.push(resultMessage());
    expect(await until(() => seen.length >= 3)).toBe(true);
    expect(seen.slice(0, 3)).toEqual([apart("session explore"), apart("session explore"), apart("session explore")]);
  });

  it("runs apart from the runner's hello that adopted it", async () => {
    const { id } = await makeSession(new ScriptedCli());
    await appendSessionEvent(id, "status", { status: "idle" });
    const next = new ScriptedCli();
    const seen: Seen[] = [];
    const query = watched(next, seen);
    let q: Record<string, unknown> | null = null;
    // The runner's link, as the hello hands it to `adopt`: its stream is the scripted CLI's, watched.
    const link = new Proxy({} as Record<string, unknown>, {
      get(_, key) {
        if (key === "bind" || key === "close") return () => {};
        if (key === "forward") return (prompt: unknown) => void (q = query({ prompt, options: {} } as never) as unknown as Record<string, unknown>);
        const value = q?.[key as string];
        return typeof value === "function" ? value.bind(q) : value;
      },
    });
    const adopted = new LiveSession(id, async () => testSpec(), { query: next.fn });
    await viaCommand(() => countStatements(() => withRequestNote({ ...hello }, () => adopted.adopt(link as never, false))));
    next.push(initMessage("cli-1"));
    next.push(resultMessage());
    expect(await until(() => seen.length >= 3)).toBe(true);
    expect(seen.slice(0, 3)).toEqual([apart("session explore"), apart("session explore"), apart("session explore")]);
  });
});
