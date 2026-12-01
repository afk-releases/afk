import { describe, expect, it } from "vitest";
import { createProduct } from "./store/bound/products";
import { createSession, getSession, listSessionEvents, setSessionRunner } from "./store/bound/sessions";
import { hashToken, linkFor, RunnerLink, setAdopter } from "./runner-link";
import { PROTOCOL_HEADER, RUNNER_PROTOCOL } from "./runner-protocol";
import { runnerRoute } from "./runner-routes";
import { holdSessionsUntilWired, sessionsUnwired, wireSessionFactories } from "./session-factories";
import { sessionRevives } from "./session-revives";
import { sessionStarts } from "./session-starts";

/*
 * A server whose session factories aren't wired hosts no session (AFK-5772):
 * a hub's standby, or a leader still taking over, that the door reached at
 * an address its slice still named. On 8 Nov 2026 ten sessions went to
 * `error` that way, each adopted, its status written, and then its spec
 * failing on the first factory. Here each is refused before anything is
 * written, and a runner's hello gets a 409, which it waits out and says
 * hello again.
 */

const routed = () =>
  new Request("http://x", { method: "POST", headers: { authorization: "Bearer tok", [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL) } });
const hello = { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 0, busy: true };

async function aSession() {
  const product = await createProduct(`Unwired ${Math.random()}`);
  const row = await createSession("product", product.id, "an unwired check");
  await setSessionRunner(row.id, hashToken("tok"));
  return row;
}

describe("a server whose session factories aren't wired (AFK-5772)", () => {
  it("is judged by what it wires until its boot holds sessions", () => {
    expect(sessionsUnwired()).toBeNull();
  });

  it("refuses a runner's hello with a 409 before it adopts the runner or writes the session, then adopts it once wired", async () => {
    holdSessionsUntilWired();
    const row = await aSession();
    const before = await getSession(row.id);
    const adopted: string[] = [];
    setAdopter(async (id) => {
      adopted.push(id);
      return true;
    });
    const ok = async () => new Response("{}");
    const refused = await runnerRoute(routed(), row.id, ok, hello);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/hasn't wired its session factories.*say hello again/);
    expect(adopted).toEqual([]);
    expect(await getSession(row.id)).toEqual(before);
    expect(await listSessionEvents(row.id)).toEqual([]);

    await expect(sessionStarts.adopt(row.id, new RunnerLink(row.id, "tok", 0), true)).rejects.toThrow(/Adopting a session's runner was refused/);
    await expect(sessionRevives.resume(row.id, { text: "hello" })).rejects.toThrow(/Resuming a session was refused/);
    await expect(sessionStarts.startClientDocsSession("client-x", { text: "look" })).rejects.toThrow(/Starting a session was refused/);
    expect(await getSession(row.id)).toEqual(before);
    expect(await listSessionEvents(row.id)).toEqual([]);

    // Wired, as the takeover's `session-wire.ts` wires them: the next hello is adopted.
    wireSessionFactories({});
    expect(sessionsUnwired()).toBeNull();
    expect((await runnerRoute(routed(), row.id, ok, hello)).status).toBe(200);
    expect(adopted).toEqual([row.id]);
    await (await linkFor(row.id, "tok"))!.retire();
  });
});
