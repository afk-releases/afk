import { afterEach, describe, expect, it, vi } from "vitest";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { GET } from "./route";

const tag = () => Math.random().toString(36).slice(2);
const pause = () => new Promise((r) => setTimeout(r, 20));
const iso = (x: string) => new Date(x).toISOString();

async function waits(since: string, until: string, headers: Record<string, string> = {}) {
  const res = await GET(new Request(`http://x/api/sessions/room-waits?since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`, { headers }));
  return { status: res.status, body: (await res.json()) as { waits?: { session: string; since: string }[]; error?: string } };
}

/** What of a round's test waited for room in a staging place's cell (AFK-8193), as the place answers its replay. */
describe("GET /api/sessions/room-waits", () => {
  it("lists the sessions made in the window whose wait for room or a node was still open at its end, and no other", async () => {
    const product = await createProduct(`Room waits ${tag()}`);
    const make = (title: string) => createSession("product", product.id, title);
    const line = (id: string, l: string) => appendSessionEvent(id, "cell_waiting", { line: l });
    // Made before the test began, and waiting since: an idle role's wait is never the test's.
    const before = await make("Before");
    await pause();
    const since = new Date().toISOString();
    await pause();
    await line(before.id, "waiting for room in Staging's cell");
    // Waiting for room, its pod applied (cell_start) and still Pending: still waiting.
    const pending = await make("Pending");
    await appendSessionEvent(pending.id, "cell_start", { how: "cold" });
    const pendingWait = await line(pending.id, "waiting for a node in Staging's cell");
    // A saved message ends no wait.
    await appendSessionEvent(pending.id, "peer_message", { text: "hello" });
    // Waited, then its CLI spoke: it got room.
    const ran = await make("Ran");
    await line(ran.id, "waiting for room in Staging's cell");
    await appendSessionEvent(ran.id, "sdk", { type: "system" });
    // A toolchain's line is no room wait.
    const toolchain = await make("Toolchain");
    await line(toolchain.id, "waiting for afk's toolchain to build in Staging's cell");
    // Its CLI spoke only after the test exited: at the test's end it still waited.
    const late = await make("Late");
    const lateWait = await line(late.id, "waiting for room in Staging's cell");
    await pause();
    const until = new Date().toISOString();
    await pause();
    await appendSessionEvent(late.id, "sdk", { type: "system" });
    // Made after the test exited.
    const after = await make("After");
    await line(after.id, "waiting for room in Staging's cell");

    const { status, body } = await waits(since, until);
    expect(status).toBe(200);
    const mine = new Set([before.id, pending.id, ran.id, toolchain.id, late.id, after.id]);
    expect(body.waits!.filter((w) => mine.has(w.session))).toEqual([
      { session: pending.id, since: iso(pendingWait.createdAt) },
      { session: late.id, since: iso(lateWait.createdAt) },
    ]);
  });

  it("sends a reader only the waits of sessions they may read", async () => {
    const mine = await createProduct(`Room waits ${tag()}`);
    const theirs = await createProduct(`Room waits ${tag()}`);
    const since = new Date().toISOString();
    await pause();
    const seen = await createSession("product", mine.id, "Mine");
    await appendSessionEvent(seen.id, "cell_waiting", { line: "waiting for room in Staging's cell" });
    const hidden = await createSession("product", theirs.id, "Theirs");
    await appendSessionEvent(hidden.id, "cell_waiting", { line: "waiting for room in Staging's cell" });
    await pause();
    const until = new Date().toISOString();
    const reader = { "x-afk-person": "person:reader", "x-afk-sight": JSON.stringify({ all: null, clients: {}, products: { [mine.id]: "member" } }) };
    const listed = (await waits(since, until, reader)).body.waits!.map((w) => w.session);
    expect(listed).toContain(seen.id);
    expect(listed).not.toContain(hidden.id);
    expect((await waits(since, until)).body.waits!.map((w) => w.session)).toEqual(expect.arrayContaining([seen.id, hidden.id]));
  });

  describe("to an environment's driver (AFK-9138), whose sight is a Member's at All clients", () => {
    afterEach(() => vi.unstubAllEnvs());
    const driver = { "x-afk-person": "driver:stg.example.test", "x-afk-sight": JSON.stringify({ all: "member", clients: {}, products: {} }) };
    /** A board with two clients, each with a session that waited for room in the window. */
    async function twoClients() {
      const [a, b] = [await createClient(`Room waits ${tag()}`), await createClient(`Room waits ${tag()}`)];
      const since = new Date().toISOString();
      await pause();
      const ids: string[] = [];
      for (const client of [a, b]) {
        const product = await createProduct(`Room waits ${tag()}`, { clientId: client.id });
        const s = await createSession("product", product.id, "Waiting");
        await appendSessionEvent(s.id, "cell_waiting", { line: "waiting for room in Staging's cell" });
        ids.push(s.id);
      }
      await pause();
      return { since, until: new Date().toISOString(), ids };
    }

    it("refuses one on a board that isn't a staging hub, so neither client's waits reach it", async () => {
      vi.stubEnv("AFK_ENVIRONMENT_STAGING", "");
      const { since, until } = await twoClients();
      const { status, body } = await waits(since, until, driver);
      expect(status).toBe(403);
      expect(body.waits).toBeUndefined();
    });

    it("answers a staging hub's replay, on a board that holds fixtures alone", async () => {
      vi.stubEnv("AFK_ENVIRONMENT_STAGING", "1");
      const { since, until, ids } = await twoClients();
      const { status, body } = await waits(since, until, driver);
      expect(status).toBe(200);
      expect(body.waits!.map((w) => w.session)).toEqual(expect.arrayContaining(ids));
    });

    it("cuts by the sight the proxy sent whoever reads, a person or not, and reads nothing on one it can't read", async () => {
      vi.stubEnv("AFK_ENVIRONMENT_STAGING", "1");
      const { since, until, ids } = await twoClients();
      const narrow = { "x-afk-person": "driver:stg.example.test", "x-afk-sight": JSON.stringify({ all: null, clients: {}, products: {} }) };
      expect((await waits(since, until, narrow)).body.waits!.filter((w) => ids.includes(w.session))).toEqual([]);
      const garbled = { "x-afk-person": "driver:stg.example.test", "x-afk-sight": "{not json" };
      expect((await waits(since, until, garbled)).body.waits!.filter((w) => ids.includes(w.session))).toEqual([]);
    });
  });

  it("refuses a window that isn't two ISO times, in order, at most 6 hours apart", async () => {
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    expect((await waits("yesterday", at(0))).status).toBe(400);
    expect((await waits(at(0), at(-1000))).status).toBe(400);
    expect((await waits(at(-7 * 3_600_000), at(0))).status).toBe(400);
    expect((await waits(at(-60_000), at(0))).status).toBe(200);
  });
});
