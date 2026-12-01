import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

/**
 * A deploy key's Confirm this key (AFK-9811): the client from the path,
 * another client's connection refused without naming whose it is
 * (AFK-9808's term 1), and the write recorded with who, the client, the
 * connection, and the fingerprints before and after, never the key (term 6).
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-host-key-route-"));
  process.env.AFK_HOME = home;
  process.env.AFK_SECRETS_DIR = p.join(home, "secrets");
});
const notes: unknown[][] = [];
vi.mock("@/lib/people", () => ({ noteSettingWrite: async (...args: unknown[]) => void notes.push(args) }));

const { POST } = await import("./route");
const { createClient } = await import("@/lib/store/bound/clients");
const { connectClient } = await import("@/lib/connections/connect");
const { hostScan } = await import("@/lib/connections/deploy-key");
const { keyOfLine } = await import("@/lib/git-hosts");

const KEY = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
function edLine(): string {
  const raw = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const str = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return `127.0.0.1 ssh-ed25519 ${Buffer.concat([str(Buffer.from("ssh-ed25519")), str(raw)]).toString("base64")}`;
}
const SHOWN = edLine();

const press = (clientId: string, connectionId: string, line: string) =>
  POST(new Request(`http://x/api/clients/${clientId}/connections/${connectionId}/host-key`, { method: "POST", body: JSON.stringify({ line }) }), {
    params: Promise.resolve({ id: clientId, connectionId }),
  });

describe("POST /api/clients/[id]/connections/[connectionId]/host-key", () => {
  it("pins the key a fresh scan still shows, records its fingerprint and never the key, and refuses another client's connection unnamed", async () => {
    hostScan.scan = async () => SHOWN;
    const acme = await createClient("Acme");
    const globex = await createClient("Globex");
    const conn = await connectClient(acme.id, { tool: "git", reach: "git@127.0.0.1", credential: { value: KEY }, lapsesAt: null }, { personId: null, fixtures: true });
    expect((await press(globex.id, conn.id, SHOWN)).status).toBe(404);
    const res = await press(acme.id, conn.id, SHOWN);
    expect(res.status).toBe(200);
    const fingerprint = `ssh-ed25519 ${keyOfLine(SHOWN)!.fingerprint}`;
    expect(notes.at(-1)).toEqual([
      expect.any(Request),
      `client:${acme.id}`,
      "client.connection.change",
      { connection: conn.id, before: { reach: "ssh://127.0.0.1", hostKey: null }, after: { reach: "ssh://127.0.0.1", hostKey: fingerprint } },
    ]);
    expect(JSON.stringify(notes)).not.toContain("PRIVATE KEY");
    const body = await res.json();
    expect(body.connections[0].hostKey).toEqual({ type: "ssh-ed25519", fingerprint: keyOfLine(SHOWN)!.fingerprint });
    expect(JSON.stringify(body)).not.toContain("PRIVATE KEY");
  });
});
