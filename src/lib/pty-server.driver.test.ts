import { createSign, generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { mintTicket, ptyPort, startPtyServer } from "./pty-server";

/**
 * An environment's driver on a hub's board (AFK-5085): a pinned copy's
 * holder drives its pages as `driver:<host>`, so its live channel opens
 * for it as a person's does, with a ticket minted for that same driver;
 * a shell or a session's screen never does.
 */

vi.mock("./screens", () => ({
  streamScreen: async (_session: string, _target: string, _width: number, ws: WebSocket) => {
    ws.send(JSON.stringify({ type: "screen" }));
  },
}));

const HOST = "do-copy-abc1234-0a0a-afk.example.test";
const ORIGIN = `https://${HOST}`;
const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

/** A driver token for `host`, signed as the hub signs one. */
function driverToken(host: string): string {
  const at = Math.floor(Date.now() / 1000);
  const body = `afkenv1.${host}.${at}.${at + 3600}`;
  return `${body}.${createSign("sha256").update(body).sign(keys.privateKey, "hex")}`;
}

beforeAll(async () => {
  process.env.AFK_HUB = "1";
  process.env.AFK_ENVIRONMENT_HOST = HOST;
  process.env.AFK_ENVIRONMENT_DRIVER_KEY = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  startPtyServer();
  await vi.waitFor(() => expect(ptyPort()).not.toBeNull());
});

afterAll(() => {
  delete process.env.AFK_HUB;
  delete process.env.AFK_ENVIRONMENT_HOST;
  delete process.env.AFK_ENVIRONMENT_DRIVER_KEY;
});

/** Upgrade to `path` as the board's door forwards it: "open" with the first message, or the status it was refused with. */
function upgrade(path: string, token: string, ticketFor: string | null): Promise<{ opened: true; first: string } | { opened: false; status: number | null }> {
  const { ticket, port } = mintTicket(ORIGIN, undefined, ticketFor);
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}?t=${ticket}`, {
    headers: { origin: ORIGIN, "x-afk-door": "people", authorization: `Bearer ${token}` },
  });
  return new Promise((resolve) => {
    ws.on("message", (data) => {
      resolve({ opened: true, first: String(data) });
      ws.close();
    });
    ws.on("unexpected-response", (_req, res) => resolve({ opened: false, status: res.statusCode ?? null }));
    ws.on("error", () => resolve({ opened: false, status: null }));
  });
}

describe("an environment's driver on a hub's board", () => {
  it("opens the live channel with a ticket minted for itself", async () => {
    const got = await upgrade("/live", driverToken(HOST), `driver:${HOST}`);
    expect(got.opened && JSON.parse(got.first).type).toBe("ready");
  });

  it("never opens a shell or a session's screen", async () => {
    expect(await upgrade("/pty/shell-1", driverToken(HOST), `driver:${HOST}`)).toEqual({ opened: false, status: 403 });
    expect(await upgrade("/screen/s-1/t-1", driverToken(HOST), `driver:${HOST}`)).toEqual({ opened: false, status: 403 });
  });

  it("is refused a ticket minted for anyone else, or none", async () => {
    expect(await upgrade("/live", driverToken(HOST), "person:p-1")).toEqual({ opened: false, status: 403 });
    expect(await upgrade("/live", driverToken(HOST), null)).toEqual({ opened: false, status: 403 });
  });

  it("is refused for a token signed for another host", async () => {
    expect(await upgrade("/live", driverToken("other.example.test"), `driver:${HOST}`)).toEqual({ opened: false, status: 403 });
  });
});
