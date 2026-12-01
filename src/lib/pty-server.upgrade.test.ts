import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { mintTicket, ptyPort, startPtyServer } from "./pty-server";

/**
 * The side port opened (AFK-1200): an upgrade through Tailscale Serve
 * carries the tailnet login, and on a Mac that login is the Mac's person
 * only by the same `macPerson` lookup the proxy gives `whoIs` (AFK-1036).
 * Without it every shell, live and screen upgrade from the tailnet was
 * refused, while loopback's fallback still got in.
 */

vi.mock("./people", () => ({ macPerson: async () => ({ id: "p-mac", name: "Laurence" }) }));
vi.mock("./screens", () => ({
  streamScreen: async (_session: string, _target: string, _width: number, ws: WebSocket) => {
    ws.send(JSON.stringify({ type: "screen" }));
  },
}));

const ORIGIN = "https://mac.tailnet.ts.net";
const USER = "laurence@example.com";

beforeAll(async () => {
  process.env.AFK_USER = USER;
  startPtyServer();
  await vi.waitFor(() => expect(ptyPort()).not.toBeNull());
});

afterAll(() => {
  delete process.env.AFK_USER;
});

/** Upgrade to `path` with a fresh ticket, as Serve forwards it: "open" with the first message, or the status it was refused with. */
function upgrade(path: string, login: string): Promise<{ opened: true; first: string } | { opened: false; status: number | null }> {
  const { ticket, port } = mintTicket(ORIGIN);
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}?t=${ticket}`, {
    headers: { origin: ORIGIN, "tailscale-user-login": login },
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

describe("an upgrade over the tailnet", () => {
  // Off a hub there are no shells (AFK-2282): the upgrade opens, and says the shell is gone.
  it("lets afk's user into a shell's channel, which off a hub holds no shell", async () => {
    expect(await upgrade("/pty/shell-1", USER)).toEqual({ opened: true, first: JSON.stringify({ type: "gone" }) });
  });

  it("lets afk's user into the live channel", async () => {
    const got = await upgrade("/live", USER);
    expect(got.opened && JSON.parse(got.first).type).toBe("ready");
  });

  it("lets afk's user into a session's screen", async () => {
    expect(await upgrade("/screen/s-1/t-1", USER)).toEqual({ opened: true, first: JSON.stringify({ type: "screen" }) });
  });

  it("matches the login whatever its case, as the HTTP gate does", async () => {
    expect((await upgrade("/live", USER.toUpperCase())).opened).toBe(true);
  });

  it("still refuses any other tailnet login", async () => {
    expect(await upgrade("/pty/shell-1", "mallory@example.com")).toEqual({ opened: false, status: 403 });
    expect(await upgrade("/live", "mallory@example.com")).toEqual({ opened: false, status: 403 });
    expect(await upgrade("/screen/s-1/t-1", "mallory@example.com")).toEqual({ opened: false, status: 403 });
  });
});
