import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, expect, it } from "vitest";
import { startBodyCaps } from "./body-caps";

/*
 * The hook the boot hands body-caps.ts (AFK-13190): each request goes on
 * through it once its cap holds. Its own file, since the board's server
 * is hooked once a process.
 */

const port = process.env.PORT;
afterAll(() => void (process.env.PORT = port));

it("hands a request on through the boot's hook once its cap holds", async () => {
  const took: string[] = [];
  const server = http.createServer((_req, res) => res.writeHead(200).end("next"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const at = (server.address() as AddressInfo).port;
  process.env.PORT = String(at);
  startBodyCaps((req, res, next) => {
    if (!req.url?.endsWith("/events")) return next();
    took.push(req.url);
    req.resume();
    req.on("end", () => res.writeHead(299).end("hook"));
    return true;
  });
  const post = (path: string) => fetch(`http://127.0.0.1:${at}${path}`, { method: "POST", body: "{}" }).then(async (r) => [r.status, await r.text()]);
  expect(await post("/api/runner/s1/events")).toEqual([299, "hook"]);
  expect(await post("/api/runner/s1/hello")).toEqual([200, "next"]);
  expect(took).toEqual(["/api/runner/s1/events"]);
  await new Promise<void>((r) => server.close(() => r()));
});
