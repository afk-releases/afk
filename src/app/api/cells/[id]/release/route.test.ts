import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Draining a cell's unclaimed client (AFK-3154) is a person's act on a hub:
 * a machine's token, a Mac's board and anyone short of an Admin of the
 * client are refused before anything is released.
 */

const released: [string, string][] = [];
vi.mock("@/lib/cells/coordinator", () => ({
  releaseUnclaimed: async (cellId: string, clientId: string) => {
    if (cellId === "gone") return "no-cell";
    if (clientId === "served") return "serves";
    released.push([cellId, clientId]);
    return "released";
  },
}));
vi.mock("@/lib/people", () => ({ noteSettingWrite: async () => {} }));

const { POST } = await import("./route");

const params = (id = "cell-1") => ({ params: Promise.resolve({ id }) });
function req(clientId: unknown, headers: Record<string, string> = {}) {
  return new Request("http://hub/api/cells/cell-1/release", { method: "POST", headers, body: JSON.stringify({ clientId }) });
}
const admin = (clients: Record<string, string>) => ({ "x-afk-person": "person:p1", "x-afk-sight": JSON.stringify({ all: null, clients, products: {} }) });

afterEach(() => {
  released.length = 0;
  vi.unstubAllEnvs();
});

describe("POST /api/cells/[id]/release", () => {
  it("refuses a session's or any machine's token", async () => {
    vi.stubEnv("AFK_HUB", "1");
    for (const who of ["runner:s1", "mac:m1", "cell:c1"]) {
      const res = await POST(req("c2", { "x-afk-person": who }), params());
      expect(res.status).toBe(403);
    }
    expect(released).toEqual([]);
  });

  it("releases nothing off a hub, where loopback is a Mac's user", async () => {
    vi.stubEnv("AFK_HUB", "");
    const res = await POST(req("c2"), params());
    expect(res.status).toBe(409);
    expect(released).toEqual([]);
  });

  it("refuses anyone short of an Admin of the client", async () => {
    vi.stubEnv("AFK_HUB", "1");
    expect((await POST(req("c2", admin({ c2: "member" })), params())).status).toBe(403);
    expect((await POST(req("c2", admin({ c3: "admin" })), params())).status).toBe(403);
    expect(released).toEqual([]);
  });

  it("releases an unclaimed client for an Admin of it, and refuses one the cell serves or a cell that isn't there", async () => {
    vi.stubEnv("AFK_HUB", "1");
    expect((await POST(req(""), params())).status).toBe(400);
    expect((await POST(req("served", admin({ served: "admin" })), params())).status).toBe(409);
    expect((await POST(req("c2", admin({ c2: "admin" })), params("gone"))).status).toBe(404);
    expect((await POST(req("c2", admin({ c2: "admin" })), params())).status).toBe(200);
    expect(released).toEqual([["cell-1", "c2"]]);
  });
});
