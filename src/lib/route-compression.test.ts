import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/* AFK-141: a route handler's JSON goes out gzipped. Next hands every response
 * header to `res.appendHeader`, which set even a lone value as a one-element
 * array; the compression middleware's filter then asked `compressible` about
 * ['application/json'], got no, and every /api read went out raw. afk patched
 * it to set a lone value as a string until Next 16.4.6 did the same itself
 * (AFK-9138), so the patch went. This drives Next's own pieces in the order
 * router-server.js runs them, so an upgrade that loses it fails here rather
 * than quietly on every phone. */
const require = createRequire(import.meta.url);
const compression = require("next/dist/compiled/compression") as () => (
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
) => void;
const { NodeNextRequest, NodeNextResponse } = require("next/dist/server/base-http/node");
const { sendResponse } = require("next/dist/server/send-response");

const body = JSON.stringify({ rows: Array.from({ length: 200 }, (_, i) => ({ id: i, title: `row ${i}` })) });

let port = 0;
const server = createServer((req, res) => {
  compression()(req, res, () => {});
  void sendResponse(
    new NodeNextRequest(req),
    new NodeNextResponse(res),
    Response.json(JSON.parse(body), { headers: { "cache-control": "no-cache" } }),
  );
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function get(acceptEncoding: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = request({ port, host: "127.0.0.1", headers: { "accept-encoding": acceptEncoding } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("a route handler's JSON", () => {
  it("is gzipped for a client that accepts it", async () => {
    const res = await get("gzip, deflate, br");
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers["vary"]).toContain("Accept-Encoding");
    expect(res.headers["content-type"]).toBe("application/json");
  });

  it("goes out plain to one that doesn't", async () => {
    const res = await get("identity");
    expect(res.headers["content-encoding"]).toBeUndefined();
  });
});
