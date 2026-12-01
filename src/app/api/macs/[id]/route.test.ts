import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Setting the client a till or printer serves (AFK-4143) is a person's act:
 * a machine's token is refused, a bad shape says what to send, and each
 * change is recorded with the device and the client before and after.
 */

const served: [string, { kind: string; name: string }, string | null][] = [];
const noted: unknown[] = [];
vi.mock("@/lib/store/bound/macs", () => ({
  getMac: async (id: string) => (id === "gone" ? null : { id, forgottenAt: null }),
}));
vi.mock("@/lib/mac-service/coordinator", () => ({
  drain: async () => {},
  forget: async () => true,
  serveDevice: async (macId: string, device: { kind: "till" | "printer"; name: string }, clientId: string | null) => {
    if (device.name === "Elsewhere") return { refused: `M5 has no ${device.kind} named Elsewhere` };
    served.push([macId, device, clientId]);
    return { device: { kind: device.kind, name: device.name, model: null }, before: "client-old" };
  },
}));
vi.mock("@/lib/people", () => ({ noteSettingWrite: async (...args: unknown[]) => void noted.push(args.slice(1)) }));

const { PATCH } = await import("./route");

const params = (id = "mac-1") => ({ params: Promise.resolve({ id }) });
function req(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://hub/api/macs/mac-1", { method: "PATCH", headers, body: JSON.stringify(body) });
}

afterEach(() => {
  served.length = 0;
  noted.length = 0;
});

describe("PATCH /api/macs/[id] with a device (AFK-4143)", () => {
  it("refuses a session's or a Mac's token before anything is set", async () => {
    for (const who of ["runner:s1", "mac:m1"]) {
      const res = await PATCH(req({ device: { kind: "till", name: "Front till" }, clientId: "c1" }, { "x-afk-person": who }), params());
      expect(res.status).toBe(403);
    }
    expect(served).toEqual([]);
  });

  it("says what to send for a bad device or client, and refuses a Mac or device that isn't there", async () => {
    expect((await PATCH(req({ device: { kind: "camera", name: "x" }, clientId: "c1" }), params())).status).toBe(400);
    expect((await PATCH(req({ device: { kind: "till", name: " " }, clientId: "c1" }), params())).status).toBe(400);
    expect((await PATCH(req({ device: { kind: "till", name: "Front till" }, clientId: 7 }), params())).status).toBe(400);
    expect((await PATCH(req({ device: { kind: "till", name: "Front till" }, clientId: "c1" }), params("gone"))).status).toBe(404);
    const missing = await PATCH(req({ device: { kind: "printer", name: "Elsewhere" }, clientId: "c1" }), params());
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "M5 has no printer named Elsewhere" });
    expect(served).toEqual([]);
    expect(noted).toEqual([]);
  });

  it("sets the client, or none, and records the device with the client before and after", async () => {
    expect((await PATCH(req({ device: { kind: "till", name: "Front till" }, clientId: "client-new" }), params())).status).toBe(200);
    expect((await PATCH(req({ device: { kind: "printer", name: "Kitchen" }, clientId: null }), params())).status).toBe(200);
    expect(served).toEqual([
      ["mac-1", { kind: "till", name: "Front till" }, "client-new"],
      ["mac-1", { kind: "printer", name: "Kitchen" }, null],
    ]);
    expect(noted).toEqual([
      ["all", "mac.device", { id: "mac-1", device: { kind: "till", name: "Front till" }, client: { before: "client-old", after: "client-new" } }],
      ["all", "mac.device", { id: "mac-1", device: { kind: "printer", name: "Kitchen" }, client: { before: "client-old", after: null } }],
    ]);
  });
});
