import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { PodSockets } from "./pod-sockets";

/**
 * A session's simulator sockets in its pod (AFK-965): the runner listens at
 * afk's paths, and each connection goes to the hub's side port as a
 * websocket with the session's token, bytes both ways.
 */
describe("a pod's simulator sockets", () => {
  it("pipes each connection to the hub as a websocket, at its socket's name, with the session's token", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-pod-"));
    const seen: { url?: string; auth?: string }[] = [];
    const hub = createServer();
    const wss = new WebSocketServer({ noServer: true });
    hub.on("upgrade", (req, socket, head) => {
      seen.push({ url: req.url, auth: req.headers.authorization });
      wss.handleUpgrade(req, socket, head, (ws) => {
        // The companion speaks first (HTTP/2's SETTINGS), and a client's early bytes are kept.
        ws.send(Buffer.from("SETTINGS"));
        ws.on("message", (d) => ws.send(Buffer.concat([Buffer.from("echo:"), d as Buffer])));
      });
    });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    const sockets = new PodSockets(new URL(`http://127.0.0.1:${(hub.address() as AddressInfo).port}`), "s1", "Bearer tok");
    const companion = path.join(dir, "afkl-0123abcd.sock");
    const relay = path.join(dir, "afk-s1.sock");
    try {
      await sockets.offer([companion, relay, "relative.sock", path.join(dir, "not-a-socket")]);
      expect(sockets.paths().sort()).toEqual([relay, companion].sort());
      const client = net.connect(companion);
      client.write("hello");
      const got = await new Promise<string>((resolve) => {
        let text = "";
        client.on("data", (d) => {
          text += String(d);
          if (text.includes("echo:hello")) resolve(text);
        });
      });
      expect(got).toBe("SETTINGSecho:hello");
      client.destroy();
      expect(seen).toEqual([{ url: "/ws/runner/s1/sim/afkl-0123abcd.sock", auth: "Bearer tok" }]);
      // A lease given back: its socket goes, the rest stay.
      await sockets.offer([relay]);
      expect(existsSync(companion)).toBe(false);
      expect(existsSync(relay)).toBe(true);
      await sockets.offer([]);
      expect(existsSync(relay)).toBe(false);
    } finally {
      await sockets.offer([]);
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
