import { readFileSync, statSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

/**
 * A person's paste of a delivery secret (AFK-1932): written to the store,
 * never echoed, never written over without `replace`, and noted by name.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-delivery-secrets-"));
  process.env.AFK_HOME = home;
  // Its own secrets directory: the suite's shared one outlives a run.
  process.env.AFK_SECRETS_DIR = p.join(home, "secrets");
});
const notes: unknown[][] = [];
vi.mock("@/lib/store/bound/clients", () => ({
  getClient: async (id: string) => (id === "c1" ? { id, name: "Acme" } : null),
}));
vi.mock("@/lib/people", () => ({ noteSettingWrite: async (...args: unknown[]) => void notes.push(args) }));

const { GET, POST } = await import("./route");
const { readDeliverySecret } = await import("@/lib/delivery/secrets");

const at = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (body: unknown, id = "c1") => POST(new Request(`http://x/api/clients/${id}/delivery-secrets`, { method: "POST", body: JSON.stringify(body) }), at(id));
const KUBECONFIG = "apiVersion: v1\nkind: Config\nusers:\n  - name: deliverer\n    user: { token: a-fake-token }\n";

describe("/api/clients/[id]/delivery-secrets", () => {
  it("writes a pasted secret where a target reads it, answering names and references only", async () => {
    const res = await post({ name: "hub-deliverer", content: KUBECONFIG });
    expect(res.status).toBe(201);
    const { secrets } = await res.json();
    expect(secrets).toHaveLength(1);
    expect(secrets[0].name).toBe("hub-deliverer");
    expect(JSON.stringify(secrets)).not.toContain("a-fake-token");
    expect(await readDeliverySecret(secrets[0].ref)).toEqual({ value: KUBECONFIG.trim() });
    expect(statSync(secrets[0].ref).mode & 0o777).toBe(0o600);
    expect(notes.at(-1)).toEqual([expect.any(Request), "client:c1", "client.delivery-secret.write", { name: "hub-deliverer", ref: secrets[0].ref, replaced: false }]);
    const listed = await (await GET(new Request("http://x"), at("c1"))).json();
    // No Vercel integration here, so the card offers no Connect Vercel (AFK-6275).
    expect(listed).toEqual({ secrets });
  });

  it("writes over one only with replace", async () => {
    await post({ name: "twice", content: "first" });
    const refused = await post({ name: "twice", content: "second" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ exists: true });
    const replaced = await post({ name: "twice", content: "second", replace: true });
    expect(replaced.status).toBe(201);
    const { secrets } = await replaced.json();
    const ref = secrets.find((s: { name: string }) => s.name === "twice").ref;
    expect(JSON.parse(readFileSync(ref, "utf8"))).toEqual({ value: "second" });
  });

  it("refuses a bad name, an empty paste and an unknown client", async () => {
    expect((await post({ name: "../x", content: "v" })).status).toBe(400);
    expect((await post({ name: "ok", content: "  " })).status).toBe(400);
    expect((await post({ name: "big", content: "x".repeat(65 * 1024) })).status).toBe(400);
    expect((await post({ name: "ok", content: "v" }, "nobody")).status).toBe(404);
  });
});
