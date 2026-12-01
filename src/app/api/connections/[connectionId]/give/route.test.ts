import { describe, expect, it, vi } from "vitest";

/**
 * Give to a client… (AFK-9811): a connection of no client's becomes the
 * client's, recorded with who, the client and the connection, never the
 * credential (AFK-9808's term 6); a client's own is refused.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-give-route-"));
  process.env.AFK_HOME = home;
  process.env.AFK_SECRETS_DIR = p.join(home, "secrets");
});
const notes: unknown[][] = [];
vi.mock("@/lib/people", () => ({ noteSettingWrite: async (...args: unknown[]) => void notes.push(args) }));

const { POST } = await import("./route");
const { createClient } = await import("@/lib/store/bound/clients");
const { putMoved } = await import("@/lib/store/bound/connections");
const { writeConnectionCredential } = await import("@/lib/connections/credential");
const { movedId, UNCLAIMED } = await import("@/lib/connections/host-move");

const press = (connectionId: string, clientId: string) =>
  POST(new Request(`http://x/api/connections/${connectionId}/give`, { method: "POST", body: JSON.stringify({ clientId }) }), { params: Promise.resolve({ connectionId }) });

describe("POST /api/connections/[connectionId]/give", () => {
  it("gives a connection of no client's to a client, noted without its key, and refuses giving one twice", async () => {
    const id = movedId("route-test");
    const credentialRef = await writeConnectionCredential(UNCLAIMED, id, { user: "", token: "fixture-not-a-token" });
    await putMoved([{ connection: { id, clientId: null, tool: "git", reach: "https://git.example.com", identity: { kind: "unnamed", name: "git.example.com" }, credentialRef, lapsesAt: null, hostKey: null, fixture: false }, uses: [] }]);
    const acme = await createClient("Acme");
    expect((await press(id, "nobody")).status).toBe(400);
    expect((await press(id, acme.id)).status).toBe(200);
    expect(notes.at(-1)).toEqual([
      expect.any(Request),
      `client:${acme.id}`,
      "client.connection.give",
      { connection: id, after: { tool: "git", reach: "https://git.example.com", identity: "A token git.example.com doesn't name", hostKey: null } },
    ]);
    expect(JSON.stringify(notes)).not.toContain("fixture-not-a-token");
    expect((await press(id, acme.id)).status).toBe(409);
  });
});
