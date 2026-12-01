import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { ENV_DOOR_PATH as HUB_DOOR_PATH } from "../src/lib/mac-service/env-door-path.ts";
import { connectTo, ENV_DOOR_PATH, upgradeTo } from "./agent.mts";
import { environmentDoorHost } from "./templates.mts";
import { CLIENT, pooledAgent } from "./pooled-cell.fixture.ts";

/**
 * A cell agent's pipe to a Do's own environment's machines door (AFK-1683):
 * the door named as its virtual cluster's syncer names it, a TCP connection
 * to it, and an upgrade to the hub that it speaks no frames on.
 */

async function listening(server: { listen: (port: number, host: string) => unknown; close: () => unknown; address: () => unknown }): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server as never, "listening");
  onTestFinished(() => void server.close());
  return (server.address() as AddressInfo).port;
}

describe("a Do's environment's door, from its cell (AFK-1683)", () => {
  it("names the door as the syncer does, and the pipe's path as the hub reads it", () => {
    expect(environmentDoorHost("fixture-afk-do-afk-1683")).toBe("afk-machines-x-fixture-afk-do-afk-1683-x-vcluster.fixture-afk-do-afk-1683.svc");
    expect(ENV_DOOR_PATH).toBe(HUB_DOOR_PATH);
  });

  it("connects to the door, or says it didn't answer", async () => {
    const port = await listening(createServer((s) => s.end("hi")));
    const s = await connectTo("127.0.0.1", port, 2_000);
    expect(String((await once(s, "data"))[0])).toBe("hi");
    await expect(connectTo("127.0.0.1", 1, 2_000)).rejects.toThrow(/^127\.0\.0\.1:1: /);
  });

  it("takes the raw connection an upgrade gives, its first bytes included, and refuses an answer that isn't one", async () => {
    const http = createHttpServer((_req, res) => {
      res.statusCode = 403;
      res.end();
    });
    const seen: Record<string, unknown>[] = [];
    http.on("upgrade", (req, socket) => {
      seen.push({ path: req.url, authorization: req.headers.authorization, upgrade: req.headers.upgrade, key: !!req.headers["sec-websocket-key"] });
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nearly");
      socket.on("data", (d) => socket.write(String(d).toUpperCase()));
    });
    const port = await listening(http);
    const up = await upgradeTo(new URL(`/ws${ENV_DOOR_PATH}/stream-1`, `http://127.0.0.1:${port}`), undefined, { authorization: "Bearer afkcell.c" }, 2_000);
    expect(seen).toEqual([{ path: `/ws${ENV_DOOR_PATH}/stream-1`, authorization: "Bearer afkcell.c", upgrade: "websocket", key: true }]);
    const first = up.head.length ? String(up.head) : String((await once(up.socket, "data"))[0]);
    expect(first).toBe("early");
    up.socket.write("again");
    expect(String((await once(up.socket, "data"))[0])).toBe("AGAIN");
    up.socket.destroy();
    const refusing = await listening(createHttpServer((_req, res) => ((res.statusCode = 403), res.end())));
    await expect(upgradeTo(new URL(`/x`, `http://127.0.0.1:${refusing}`), undefined, {}, 2_000)).rejects.toThrow(/answered 403/);
  });

  it("pipes only a Do's own environment's door, in its virtual cluster, on a stream the hub named", async () => {
    const agent = pooledAgent();
    await expect(agent.envDoor({ clientId: CLIENT.id, product: "afk", env: "integration", virtual: true, stream: "a".repeat(24) })).rejects.toThrow(/only a Do's own environment's door/);
    await expect(agent.envDoor({ clientId: CLIENT.id, product: "afk", env: "do-afk-1683", virtual: false, stream: "a".repeat(24) })).rejects.toThrow(/only a Do's own environment's door/);
    await expect(agent.envDoor({ clientId: CLIENT.id, product: "afk", env: "do-afk-1683", virtual: true, stream: "../x" })).rejects.toThrow(/no stream/);
    await expect(agent.envDoor({ clientId: "another", product: "afk", env: "do-afk-1683", virtual: true, stream: "a".repeat(24) })).rejects.toThrow();
  });
});
