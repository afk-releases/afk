import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { Agent as HttpsAgent, createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent, readConfig, type Kube } from "./agent.mts";

/*
 * The hub's answer cut off after its headers (AFK-8158): the agent's poll,
 * which `round` awaits, and a record run's recording passed on to the hub
 * each settle as a failure, where before they waited for good. The hub here
 * is a real HTTPS server that sends its headers and half a body, then ends
 * the connection.
 */

const dir = mkdtempSync(path.join(tmpdir(), "afk-cut-off-"));
let hub: Server;

beforeAll(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c")], { cwd: dir, stdio: "ignore" });
  hub = createHttpsServer({ key: readFileSync(path.join(dir, "k")), cert: readFileSync(path.join(dir, "c")) }, (req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write('{"ok":');
      setTimeout(() => res.socket?.end(), 10);
    });
  });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
});
afterAll(() => {
  hub.closeAllConnections();
  hub.close();
  rmSync(dir, { recursive: true, force: true });
});

function agent() {
  const a = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: `https://127.0.0.1:${(hub.address() as AddressInfo).port}`, HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "r" }), {} as Kube);
  a.https = new HttpsAgent({ rejectUnauthorized: false });
  a.identity = { cellId: "c1", token: "afkcell.c1.sig" } as unknown as typeof a.identity;
  return a;
}

describe("the hub's answer cut off after its headers (AFK-8158)", () => {
  it("fails a call to the hub, rather than leaving it waiting", async () => {
    const a = agent();
    await expect(a.call(a.cfg.machines, "/api/cells/agent/poll", {})).rejects.toThrow();
  });

  it("answers a record run's pod 502, as a recording that didn't reach the hub", async () => {
    const a = agent();
    a.recordings.set("tok", { hub: "h".repeat(32), state: null });
    const pod = createServer((req, res) => a.passRecording("tok", req, res));
    await new Promise<void>((r) => pod.listen(0, "127.0.0.1", r));
    try {
      const answer = await new Promise<{ code: number; text: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: (pod.address() as AddressInfo).port, path: "/recordings/tok", method: "POST" }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ code: res.statusCode ?? 0, text }));
        });
        req.on("error", reject);
        req.end("a recording");
      });
      expect(answer.code).toBe(502);
      expect(a.recordings.get("tok")?.state).toEqual({ error: expect.stringMatching(/^the recording didn't reach the hub: /) });
    } finally {
      pod.close();
    }
  });
});
