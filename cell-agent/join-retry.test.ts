import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * A join the hub can't take yet (AFK-6588): a slim cell's agent starts
 * beside a hub still seeding, so a join that fails on the way goes again
 * until the hub takes it, and only a refusal ends it. The hub here is a
 * real HTTPS server answering each join as a test scripts it.
 */

// Read at import, so set first: quick gaps.
vi.stubEnv("CELL_JOIN_RETRY_MS", "10");
vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
const { Agent, HubAnswered, readConfig } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

/** What the hub does with one join: answer it with a status, or cut the connection before answering. */
type Answer = number | "reset";

const dir = mkdtempSync(path.join(tmpdir(), "afk-join-retry-"));
let hub: Server;
let script: Answer[] = [];
let joins = 0;

beforeAll(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c")], { cwd: dir, stdio: "ignore" });
  hub = createHttpsServer({ key: readFileSync(path.join(dir, "k")), cert: readFileSync(path.join(dir, "c")) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/api/cells/join") joins++;
      const answer = script.shift() ?? 200;
      if (answer === "reset") return req.socket.destroy();
      res.writeHead(answer, { "content-type": "application/json" });
      res.end(JSON.stringify(answer === 200 ? { cellId: "cell1", token: "afkcell.cell1.sig", certificate: "c" } : { error: answer === 403 ? "that join token has been used: make a new one with Add a cell…" : "Bad Gateway" }));
    });
  });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
});
afterAll(() => {
  hub.close();
  rmSync(dir, { recursive: true, force: true });
});

function agent() {
  const origin = `https://127.0.0.1:${(hub.address() as AddressInfo).port}`;
  const kube = { get: async () => ({ data: { token: Buffer.from("afkjoin.cell1.secret").toString("base64") } }), remove: async () => {} } as unknown as Kube;
  const a = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: origin, HUB_JOIN: origin, CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "r" }), kube);
  a.loadIdentity = async () => null;
  const saved: unknown[] = [];
  a.saveIdentity = async (id) => void saved.push(id);
  return { a, saved };
}

describe("a join the hub can't take yet (AFK-6588)", () => {
  it("goes again through the door's 502s and a cut connection, and joins once the hub takes it", async () => {
    joins = 0;
    script = [502, 503, "reset", 200];
    const { a, saved } = agent();
    await a.ensureIdentity();
    expect(joins).toBe(4);
    expect(saved).toEqual([expect.objectContaining({ cellId: "cell1", token: "afkcell.cell1.sig", certificate: "c" })]);
  });

  it("throws at once on a refusal, which sending it again won't change", async () => {
    joins = 0;
    script = [403];
    const { a, saved } = agent();
    const err = await a.ensureIdentity().catch((e) => e);
    expect(err).toBeInstanceOf(HubAnswered);
    expect((err as Error).message).toMatch(/403 that join token has been used/);
    expect(joins).toBe(1);
    expect(saved).toEqual([]);
  });
});
