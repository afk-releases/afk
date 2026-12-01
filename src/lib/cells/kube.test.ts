import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { kube } from "./kube";

// The hub's own client against an API, or a proxy before it, that breaks
// off its answer after the headers (AFK-8646).

let server: Server | null = null;
afterEach(() => {
  vi.unstubAllEnvs();
  server?.closeAllConnections();
  server?.close();
  server = null;
});

async function cutting(): Promise<string> {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "64" });
      res.write('{"kind":');
      setTimeout(() => res.socket?.destroy(), 50);
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("the hub's Kubernetes client", () => {
  it("fails at once on an answer cut after its headers", async () => {
    vi.stubEnv("AFK_KUBE_PROXY", await cutting());
    const at = Date.now();
    await expect(kube().get("/api/v1/namespaces/afk/pods/p")).rejects.toThrow(/the cluster's API broke off its answer to GET \/api\/v1\/namespaces\/afk\/pods\/p/);
    expect(Date.now() - at).toBeLessThan(2_000);
  });
});
