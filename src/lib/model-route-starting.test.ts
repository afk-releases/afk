import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as postModel } from "@/app/api/sessions/[id]/model/route";
import { LiveSession } from "./live-session";
import { createProduct } from "./store/bound/products";
import { createSession, setSessionCliId } from "./store/bound/sessions";
import { ScriptedCli, initMessage, testSpec, until } from "./session-manager-testing";

vi.mock("@/lib/push", () => ({
  notifySessionWaiting: vi.fn(),
  notifySessionBlocked: vi.fn(),
}));

/**
 * A model or effort pick pressed while a session reads `starting` (AFK-10827):
 * its runner isn't spawned yet, so the pick has nothing to switch. The route
 * refuses it 409 in words the picker shows, never a 500, and the same pick
 * once the session runs takes effect.
 */
const liveMap = () => (globalThis as unknown as { __harnessLiveSessions: Map<string, LiveSession> }).__harnessLiveSessions;
const started: LiveSession[] = [];

afterEach(async () => {
  for (const s of started.splice(0)) {
    liveMap().delete(s.id);
    await s.endByHand().catch(() => {});
  }
});

const pick = (id: string, body: unknown) =>
  postModel(new Request(`http://x/api/sessions/${id}/model`, { method: "POST", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id }),
  });

describe("a pick while the session starts", () => {
  it("is refused 409 with a line during the spawn, and takes once the session runs", async () => {
    const product = (await createProduct(`Picked ${Math.random()}`)).id;
    const row = await createSession("product", product, "Picked while starting");
    await setSessionCliId(row.id, `cli-${row.id}`);
    const cli = new ScriptedCli();
    // The spawn held where a hub's start waits on its pod: the spec isn't ready yet.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const session = new LiveSession(row.id, async () => (await held, testSpec()), { query: cli.fn });
    liveMap().set(row.id, session);
    started.push(session);

    const starting = session.start({ text: "go" });
    expect(session.status).toBe("starting");

    for (const body of [{ model: "claude-sonnet-4-5" }, { effort: "high" }]) {
      const res = await pick(row.id, body);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "The session is still starting: pick again once it's running." });
    }
    expect(cli.model).toBeNull();

    release();
    await starting;
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);

    expect((await pick(row.id, { model: "claude-sonnet-4-5" })).status).toBe(200);
    expect(cli.model).toBe("claude-sonnet-4-5");
    expect((await pick(row.id, { effort: "high" })).status).toBe(200);
    expect(cli.flagSettings.effortLevel).toBe("high");
  });
});
