import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Vercel's callback route (AFK-6275): the line it answers the browser with
 * once a team's token is kept, and a refusal's line, with the person read
 * from the proxy's header.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-vercel-callback-"));
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});

const { createClient } = await import("@/lib/store/bound/clients");
const { listDeliverySecrets } = await import("@/lib/delivery/secrets");
const { writeVercelIntegration } = await import("@/lib/connections/vercel-integration");
const { setVercelOAuthStubForTests } = await import("@/lib/connections/vercel-oauth-stub");
const { listClientConnections } = await import("@/lib/store/bound/connections");
const { startVercelConnect, SOMEONE_ELSE } = await import("@/lib/connections/vercel-binding");
const { PERSON_HEADER } = await import("@/lib/sign-in");
const { GET } = await import("./route");

beforeEach(async () => {
  setVercelOAuthStubForTests({ teams: { acme: { id: "team_acme", projects: { "acme-web": { id: "prj_web" } } } } });
  await writeVercelIntegration({ slug: "afk-test", clientId: "oac_test", clientSecret: "integration-secret", createdAt: new Date(0).toISOString() });
});

const arrive = (installUrl: string, person: string) => GET(new Request(`https://afk.example${installUrl}`, { headers: { [PERSON_HEADER]: person } }));

describe("GET /api/vercel/callback", () => {
  it("says afk connected the team for the client, and where it shows, and keeps it as a connection", async () => {
    const client = await createClient("Acme");
    const { installUrl } = await startVercelConnect({ clientId: client.id, personId: "p1" });
    const res = await arrive(installUrl, "person:p1");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("afk connected Vercel team acme for Acme. Go back to afk, where it shows in Settings › Connections.\n");
    expect((await listClientConnections(client.id)).map((c) => [c.tool, c.reach])).toEqual([["vercel", "acme"]]);
    expect(await listDeliverySecrets(client.id)).toEqual([]);
  });

  it("answers someone else's link with the refusal's line, and keeps nothing", async () => {
    const client = await createClient("Acme two");
    const { installUrl } = await startVercelConnect({ clientId: client.id, personId: "p1" });
    const res = await arrive(installUrl, "person:p2");
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(`${SOMEONE_ELSE}\n`);
    expect(await listDeliverySecrets(client.id)).toEqual([]);
  });
});
