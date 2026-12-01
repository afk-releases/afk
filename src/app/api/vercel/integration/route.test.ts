import { describe, expect, it, vi } from "vitest";

/**
 * The Vercel card's read (AFK-6275): never the integration's client id or
 * secret, and where Vercel never answers, an answer well inside the door's
 * 15 s cut that keeps the projects afk last read and says why. A look that
 * doesn't ask afresh never waits on Vercel at all (AFK-7830).
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-vercel-integration-"));
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});

const { createClient } = await import("@/lib/store/bound/clients");
const { writeVercelIntegration, setVercelFetchForTests } = await import("@/lib/connections/vercel-integration");
const { setVercelOAuthStubForTests } = await import("@/lib/connections/vercel-oauth-stub");
const { startVercelConnect, completeVercelConnect, vercelReadBehind } = await import("@/lib/connections/vercel-binding");
const { connection } = await import("@/lib/store/bound/connection");
const { GET } = await import("./route");

describe("GET /api/vercel/integration", () => {
  it("answers the projects afk last read, with the error, inside its bound when Vercel never answers", async () => {
    setVercelOAuthStubForTests({ teams: { acme: { id: "team_acme", projects: { "acme-web": { id: "prj_web" } } } } });
    await writeVercelIntegration({ slug: "afk-test", clientId: "oac_test", clientSecret: "integration-secret", createdAt: new Date(0).toISOString() });
    const client = await createClient("Acme");
    const { state } = await startVercelConnect({ clientId: client.id, personId: "p1" });
    await completeVercelConnect({ state, code: "stub-code-team_acme", teamId: "team_acme", configurationId: "icfg_team_acme", personId: "p1", redirectUri: "https://afk.example/api/vercel/callback", stillAdmin: async () => true });

    // Last read ten minutes ago, so this look reads Vercel again.
    await connection.db.prepare("UPDATE vercel_installations SET read_at = read_at - interval '10 minutes'").run();
    setVercelFetchForTests({
      callMs: 50,
      fetch: ((_url: string, init?: RequestInit) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch,
    });
    try {
      const started = Date.now();
      const res = await GET(new Request("https://afk.example/api/vercel/integration?fresh=1"));
      const body = await res.json();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(body.integration).toEqual({ slug: "afk-test", url: "https://vercel.com/integrations/afk-test" });
      expect(JSON.stringify(body)).not.toMatch(/oac_test|integration-secret/);
      expect(body.teams).toEqual([{ slug: "acme", clientId: client.id, client: "Acme", projects: 1 }]);
      expect(body.error).toBe("Vercel didn't answer in time: these are the projects afk last read");
    } finally {
      setVercelFetchForTests(null);
    }
  });

  it("answers a look over five minutes on what afk last read, and the read it leaves running shows on the next look", async () => {
    // Bravo's alone, so the error line is this read's.
    await connection.db.prepare("DELETE FROM vercel_installations").run();
    const client = await createClient(`Bravo ${Date.now()}`);
    setVercelOAuthStubForTests({ teams: { bravo: { id: "team_bravo", projects: { "bravo-web": { id: "prj_bweb" } } } } });
    const { state } = await startVercelConnect({ clientId: client.id, personId: "p1" });
    await completeVercelConnect({ state, code: "stub-code-team_bravo", teamId: "team_bravo", configurationId: "icfg_team_bravo", personId: "p1", redirectUri: "https://afk.example/api/vercel/callback", stillAdmin: async () => true });
    await connection.db.prepare("UPDATE vercel_installations SET read_at = read_at - interval '10 minutes'").run();

    // A Vercel that answers only once let go, with a second project: counts what it is asked.
    const calls: string[] = [];
    let letGo!: () => void;
    const held = new Promise<void>((r) => (letGo = r));
    setVercelFetchForTests({
      callMs: 5_000,
      fetch: (async (url: string) => {
        calls.push(String(url));
        await held;
        const projects = [{ id: "prj_bweb", name: "bravo-web" }, { id: "prj_bapi", name: "bravo-api" }];
        return new Response(JSON.stringify({ projects, pagination: { next: null } }), { status: 200 });
      }) as typeof fetch,
    });
    const bravo = (body: { teams: { slug: string; projects: number }[] }) => body.teams.find((t) => t.slug === "bravo")?.projects;
    try {
      const started = Date.now();
      const first = await (await GET(new Request("https://afk.example/api/vercel/integration"))).json();
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(bravo(first)).toBe(1);
      // It says a read runs behind it, and how old the reading it shows is.
      expect(first.reading).toBe(true);
      expect(Date.now() - Date.parse(first.readAt)).toBeGreaterThan(9 * 60_000);
      expect(Date.parse(first.staleAt) - Date.parse(first.readAt)).toBe(5 * 60_000);
      // The read behind the answer reads the token from the client's connection first (AFK-9817), so it may reach Vercel just after.
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      // A look while that read is in flight starts no second one.
      expect(bravo(await (await GET(new Request("https://afk.example/api/vercel/integration"))).json())).toBe(1);
      expect(calls).toHaveLength(1);

      letGo();
      await vercelReadBehind();
      const next = await (await GET(new Request("https://afk.example/api/vercel/integration"))).json();
      expect(bravo(next)).toBe(2);
      expect(next.error).toBeNull();
      expect(next.reading).toBe(false);
      expect(Date.now() - Date.parse(next.readAt)).toBeLessThan(60_000);
      expect(calls).toHaveLength(1);
    } finally {
      letGo();
      await vercelReadBehind();
      setVercelFetchForTests(null);
    }
  });

  it("answers a ?fresh=1 look that meets a read in flight by one deadline taken as it arrived", async () => {
    // Charlie last read ten minutes ago, so a plain look reads it behind its answer; delta two minutes ago, so only ?fresh=1 reads it.
    await connection.db.prepare("DELETE FROM vercel_installations").run();
    const client = await createClient(`Charlie ${Date.now()}`);
    setVercelOAuthStubForTests({ teams: { charlie: { id: "team_charlie", projects: { "charlie-web": { id: "prj_cweb" } } }, delta: { id: "team_delta", projects: { "delta-web": { id: "prj_dweb" } } } } });
    for (const team of ["team_charlie", "team_delta"]) {
      const { state } = await startVercelConnect({ clientId: client.id, personId: "p1" });
      await completeVercelConnect({ state, code: `stub-code-${team}`, teamId: team, configurationId: `icfg_${team}`, personId: "p1", redirectUri: "https://afk.example/api/vercel/callback", stillAdmin: async () => true });
    }
    await connection.db.prepare("UPDATE vercel_installations SET read_at = read_at - interval '10 minutes' WHERE team_slug = 'charlie'").run();
    await connection.db.prepare("UPDATE vercel_installations SET read_at = read_at - interval '2 minutes' WHERE team_slug = 'delta'").run();

    // A Vercel that answers only once let go, and counts what it is asked.
    const calls: string[] = [];
    let letGo!: () => void;
    const held = new Promise<void>((r) => (letGo = r));
    setVercelFetchForTests({
      callMs: 5_000,
      fetch: (async (url: string) => {
        calls.push(String(url));
        await held;
        return new Response(JSON.stringify({ projects: [], pagination: { next: null } }), { status: 200 });
      }) as typeof fetch,
    });
    const realNow = Date.now.bind(Date);
    try {
      await GET(new Request("https://afk.example/api/vercel/integration"));
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      const fresh = GET(new Request("https://afk.example/api/vercel/integration?fresh=1"));
      // The look has taken its deadline and waits on the read in flight; that read then ends past the deadline.
      await new Promise((r) => setTimeout(r, 300));
      const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 11_000);
      letGo();
      const body = await (await fresh).json();
      now.mockRestore();
      // Delta, past the look's deadline, keeps what afk last read and says why, and Vercel is asked nothing for it.
      expect(calls).toHaveLength(1);
      expect(body.teams.find((t: { slug: string }) => t.slug === "delta")?.projects).toBe(1);
      expect(body.error).toBe("Vercel didn't answer in time: these are the projects afk last read");
    } finally {
      vi.restoreAllMocks();
      letGo();
      await vercelReadBehind();
      setVercelFetchForTests(null);
    }
  });
});
