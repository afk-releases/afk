/**
 * A filed conversation's reader (AFK-14297) ends with its turn: whether or
 * not it recorded, and on its account's usage window too, where any other
 * session but a Do waits live for the reset (AFK-14150's answer of 18 Dec
 * 2026). An exploration at the same client is left as it was.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { describe, expect, it, vi } from "vitest";
import { createSession } from "@/lib/store/bound/sessions";
import { createClient } from "@/lib/store/bound/clients";
import { LiveSession } from "@/lib/live-session";
import { ScriptedCli, testSpec, payloads, running, resultMessage, until } from "./session-manager-testing";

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

describe("a conversation reader's turn end (AFK-14297)", () => {
  /** A client session of `job` run through one turn, its account's window used up where `limited`: what its end wrote, and its status. */
  async function turnEnds(job: "conversation" | undefined, limited = false) {
    const client = await createClient(`Acme ${Math.random().toString(36).slice(2, 8)}`);
    const record = await createSession("client", client.id, "Read the 16 Dec meeting with Payments platform", job);
    const cli = new ScriptedCli();
    const session = new LiveSession(record.id, async () => testSpec(), { query: cli.fn });
    await running(cli, session);
    if (limited) session.usageLimited = { until: new Date(Date.now() + 3 * 3_600_000).toISOString(), line: "waiting for its usage window" };
    cli.push(resultMessage());
    await until(() => session.status !== "running");
    if (job) await until(async () => (await payloads(record.id, "session_ended")).length > 0, 500);
    return await payloads(record.id, "session_ended");
  }

  it("ends the reader with its turn, marked as a reader's end", async () => {
    expect(await turnEnds("conversation")).toEqual([{ by: "finished", read: true }]);
  });

  it("ends the reader at once on its usage window, rather than waiting live for the reset", async () => {
    expect(await turnEnds("conversation", true)).toEqual([{ by: "finished", read: true, limited: true }]);
  });

  it("leaves an exploration at the client as it was", async () => {
    expect(await turnEnds(undefined)).toEqual([]);
  });
});
