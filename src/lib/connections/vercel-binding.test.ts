import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Connecting a client to Vercel (AFK-6275), against the tier's stand-in for
 * Vercel's OAuth side: the integration kept and never shown, a press of
 * Connect Vercel making a state, and the callback's refusals, each of which
 * keeps nothing, before the one that writes the token as the key of the
 * client's connection to the team (AFK-9817).
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-vercel-"));
  // The integration and the delivery secrets are written here: a directory of this file's own.
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});

const { createClient } = await import("../store/bound/clients");
const { signInPerson } = await import("../store/bound/people");
const { grantRole, removeRoleGrant } = await import("../store/bound/roles");
const { getVercelState, listVercelInstallations } = await import("../store/bound/vercel");
const { connection } = await import("../store/bound/connection");
const { listDeliverySecrets } = await import("../delivery/secrets");
const { readVercelIntegration, writeVercelIntegration, publicVercelIntegration, suggestedVercelSlug, vercelCallbackUrl, setVercelFetchForTests } = await import("./vercel-integration");
const { setVercelOAuthStubForTests, stubVercelToken } = await import("./vercel-oauth-stub");
const { startVercelConnect, completeVercelConnect, adminNow, readVercelInstallations, readVercelInstallationsBehind, vercelReadBehind, installationToken, VercelRefused, NOT_ISSUED, SOMEONE_ELSE, PERSONAL, noLongerAdmin, otherClient, SLOW } = await import(
  "./vercel-binding"
);
const { ConnectionRefused } = await import("./types");
const { listClientConnections } = await import("../store/bound/connections");
const { readConnectionCredential } = await import("./credential");
const { connectClient, vercelTeamHeld } = await import("./connect");
const { log } = await import("../log");
const { makeRules, redactText } = await import("../redaction");
const { currentRules, forgetRules } = await import("../redaction-rules");

const TEAM = "team_acme";
const WORLD = { teams: { acme: { id: TEAM, projects: { "acme-web": { id: "prj_web" }, "acme-api": { id: "prj_api" } } } } };
const ADMIN = "person-admin";
/** A token's body, in letters and digits, as no real one reads. */
const FAKE_BODY = "x".repeat(24);
/** A token Vercel never issued, in an integration token's shape. */
const NOT_A_TOKEN = `vci_${FAKE_BODY}`;
const OTHER = "person-other";

let n = 0;
const yes = async () => true;
const no = async () => false;

/** What the stand-in's install sends back for a state: the callback's query, as Vercel would send it. */
function arrival(state: string | null, over: Partial<{ code: string | null; teamId: string | null; personId: string | null; stillAdmin: (c: string) => Promise<boolean> }> = {}) {
  return {
    state,
    code: over.code === undefined ? `stub-code-${TEAM}` : over.code,
    teamId: over.teamId === undefined ? TEAM : over.teamId,
    configurationId: `icfg_${TEAM}`,
    personId: over.personId === undefined ? ADMIN : over.personId,
    redirectUri: "https://afk.example/api/vercel/callback",
    stillAdmin: over.stillAdmin ?? yes,
  };
}

async function freshClient() {
  return createClient(`Acme ${++n}`);
}

/** Nothing kept: no delivery secret, no connection and no installation for the client. */
async function keptNothing(clientId: string) {
  expect(await listDeliverySecrets(clientId)).toEqual([]);
  expect(await listClientConnections(clientId)).toEqual([]);
  expect(await listVercelInstallations(clientId)).toEqual([]);
}

/** The client's connection's token, read as a delivery reads it. */
const token = (i: { clientId: string; secretName: string; connectionId: string | null; teamSlug: string }) => installationToken(i as Parameters<typeof installationToken>[0]);

/** A Vercel that never answers: each call ends only at its bound. Counts the calls it is given. */
function silentVercel(callMs = 50) {
  const calls: string[] = [];
  setVercelFetchForTests({
    callMs,
    fetch: ((url: string, init?: RequestInit) => {
      calls.push(String(url));
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }) as typeof fetch,
  });
  return calls;
}

beforeEach(async () => {
  setVercelFetchForTests(null);
  setVercelOAuthStubForTests(WORLD);
  await connection.db.prepare("DELETE FROM vercel_installations").run();
  await connection.db.prepare("DELETE FROM connections WHERE tool = 'vercel'").run();
  await writeVercelIntegration({ slug: "afk-test", clientId: "oac_test", clientSecret: "integration-secret", createdAt: new Date(0).toISOString() });
});

describe("afk's integration", () => {
  it("is kept with its secret, and shown without it", async () => {
    const kept = readVercelIntegration()!;
    expect(kept.clientSecret).toBe("integration-secret");
    const shown = publicVercelIntegration(kept);
    expect(shown).toEqual({ slug: "afk-test", url: "https://vercel.com/integrations/afk-test" });
    expect(JSON.stringify(shown)).not.toMatch(/oac_test|integration-secret/);
  });

  it("suggests a slug from this afk's host, and the callback at the origin the browser reached", () => {
    expect(suggestedVercelSlug("afk.devsquad.example.com")).toBe("afk-devsquad");
    expect(suggestedVercelSlug("127.0.0.1:2350")).toBe("afk");
    const req = new Request("http://10.0.0.1:2350/api/vercel/integration", { headers: { "x-forwarded-host": "afk.example", "x-forwarded-proto": "https" } });
    expect(vercelCallbackUrl(req)).toBe("https://afk.example/api/vercel/callback");
  });
});

describe("Connect Vercel", () => {
  it("issues a state for this person and client, and on the tier goes straight to the callback", async () => {
    const client = await freshClient();
    const start = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    expect(await getVercelState(start.state)).toMatchObject({ clientId: client.id, personId: ADMIN, usedAt: null, fresh: true });
    expect(start.installUrl).toBe(`/api/vercel/callback?state=${start.state}&code=stub-code-${TEAM}&teamId=${TEAM}&configurationId=icfg_${TEAM}`);
  });

  it("is refused with no integration", async () => {
    const client = await freshClient();
    const { rmSync } = await import("node:fs");
    const { VERCEL_INTEGRATION_PATH } = await import("./vercel-integration");
    rmSync(VERCEL_INTEGRATION_PATH, { force: true });
    await expect(startVercelConnect({ clientId: client.id, personId: ADMIN })).rejects.toBeInstanceOf(ConnectionRefused);
  });
});

describe("the callback", () => {
  it("writes the token as the key of the client's connection to the team, naming the team and its projects", async () => {
    const client = await freshClient();
    const { state } = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    const done = await completeVercelConnect(arrival(state));
    const [conn] = await listClientConnections(client.id);
    expect(done).toEqual({ teamSlug: "acme", clientName: client.name, connectionId: conn.id, projects: ["acme-api", "acme-web"] });
    expect(conn).toMatchObject({ tool: "vercel", reach: "acme", identity: { kind: "integration", name: "afk-test" }, lapsesAt: null });
    expect(await readConnectionCredential(conn.credentialRef)).toEqual({ token: stubVercelToken(TEAM) });
    // No delivery secret: the token is the connection's key alone.
    expect(await listDeliverySecrets(client.id)).toEqual([]);
    const [inst] = await listVercelInstallations(client.id);
    expect(inst).toMatchObject({ teamId: TEAM, teamSlug: "acme", secretName: "", connectionId: conn.id, projects: [{ id: "prj_api", name: "acme-api" }, { id: "prj_web", name: "acme-web" }] });
    expect(JSON.stringify(await listVercelInstallations())).not.toContain(stubVercelToken(TEAM));
  });

  it("writes over the connection its last installation wrote when the team installs again", async () => {
    const client = await freshClient();
    await completeVercelConnect(arrival((await startVercelConnect({ clientId: client.id, personId: ADMIN })).state));
    const [first] = await listClientConnections(client.id);
    await completeVercelConnect(arrival((await startVercelConnect({ clientId: client.id, personId: ADMIN })).state));
    const after = await listClientConnections(client.id);
    expect(after).toHaveLength(1);
    expect(after[0].id).not.toBe(first.id);
    expect((await listVercelInstallations(client.id))[0].connectionId).toBe(after[0].id);
  });

  it("is refused as Vercel refuses it where the integration has no Team scope, and passes with the card's scopes", async () => {
    const { VERCEL_SCOPES } = await import("./vercel-integration");
    expect(VERCEL_SCOPES).toContain("Team: Read");
    const client = await freshClient();
    setVercelOAuthStubForTests(WORLD, VERCEL_SCOPES.filter((s) => !s.startsWith("Team:")));
    const first = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    await expect(completeVercelConnect(arrival(first.state))).rejects.toEqual(
      new VercelRefused("afk couldn't read the Vercel team: Vercel said 403 You are not authorized. Start again from afk.", 502),
    );
    await keptNothing(client.id);
    setVercelOAuthStubForTests(WORLD);
    const again = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    expect(await completeVercelConnect(arrival(again.state))).toMatchObject({ teamSlug: "acme" });
  });

  it("1. refuses a state afk didn't issue, keeping nothing", async () => {
    const client = await freshClient();
    await expect(completeVercelConnect(arrival("not-a-state"))).rejects.toEqual(new VercelRefused(NOT_ISSUED, 400));
    await expect(completeVercelConnect(arrival(null))).rejects.toEqual(new VercelRefused(NOT_ISSUED, 400));
    await keptNothing(client.id);
  });

  it("2. refuses a state issued to another person, keeping nothing and leaving it for its own person", async () => {
    const client = await freshClient();
    const { state } = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    await expect(completeVercelConnect(arrival(state, { personId: OTHER }))).rejects.toEqual(new VercelRefused(SOMEONE_ELSE, 403));
    await expect(completeVercelConnect(arrival(state, { personId: null }))).rejects.toEqual(new VercelRefused(SOMEONE_ELSE, 403));
    await keptNothing(client.id);
    expect((await getVercelState(state))?.usedAt).toBeNull();
  });

  it("3. refuses a state already used, or over an hour old, keeping nothing", async () => {
    const used = await freshClient();
    const first = await startVercelConnect({ clientId: used.id, personId: ADMIN });
    await completeVercelConnect(arrival(first.state));
    await connection.db.prepare("DELETE FROM vercel_installations").run();
    await expect(completeVercelConnect(arrival(first.state))).rejects.toEqual(new VercelRefused(NOT_ISSUED, 400));
    expect(await listVercelInstallations(used.id)).toEqual([]);

    const old = await freshClient();
    const { state } = await startVercelConnect({ clientId: old.id, personId: ADMIN });
    await connection.db.prepare("UPDATE vercel_states SET created_at = created_at - interval '61 minutes' WHERE state = ?").run(state);
    await expect(completeVercelConnect(arrival(state))).rejects.toEqual(new VercelRefused(NOT_ISSUED, 400));
    await keptNothing(old.id);
  });

  it("4. refuses a person who no longer administers the state's client, read just before the write", async () => {
    const client = await freshClient();
    const { state } = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    const asked: string[] = [];
    const stillAdmin = async (id: string) => {
      asked.push(id);
      return no();
    };
    await expect(completeVercelConnect(arrival(state, { stillAdmin }))).rejects.toEqual(new VercelRefused(noLongerAdmin(client.name), 403));
    expect(asked).toEqual([client.id]);
    await keptNothing(client.id);
  });

  it("5. refuses an install on a personal Vercel account, keeping nothing", async () => {
    const client = await freshClient();
    const { state } = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    await expect(completeVercelConnect(arrival(state, { teamId: null }))).rejects.toEqual(new VercelRefused(PERSONAL, 400));
    await keptNothing(client.id);
  });

  it("refuses a team that already serves another client, keeping nothing for this one", async () => {
    const first = await freshClient();
    await completeVercelConnect(arrival((await startVercelConnect({ clientId: first.id, personId: ADMIN })).state));
    const second = await freshClient();
    const { state } = await startVercelConnect({ clientId: second.id, personId: ADMIN });
    await expect(completeVercelConnect(arrival(state))).rejects.toEqual(new VercelRefused(otherClient("acme"), 409));
    await keptNothing(second.id);
  });

  it("refuses a code Vercel didn't issue, keeping nothing", async () => {
    const client = await freshClient();
    const { state } = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    await expect(completeVercelConnect(arrival(state, { code: "forged" }))).rejects.toMatchObject({ status: 502 });
    await keptNothing(client.id);
  });
});

describe("whether the arriving person still administers the client", () => {
  it("reads their roles from the store: a Mac's one person holds every one", async () => {
    expect(await adminNow(ADMIN, "c1")).toBe(true);
  });

  it("on a hub, reads a person's Admin afresh, so one taken away refuses; and finds none for no person", async () => {
    vi.stubEnv("AFK_HUB", "1");
    try {
      const client = await freshClient();
      const person = await signInPerson({ issuer: "https://vercel.example", subject: "admin", name: "Vercel Admin" });
      const grant = await grantRole({ personId: person.id, scope: { kind: "client", id: client.id }, role: "admin", by: null });
      expect(await adminNow(person.id, client.id)).toBe(true);
      await removeRoleGrant(grant.id, null);
      expect(await adminNow(person.id, client.id)).toBe(false);
      expect(await adminNow("nobody-here", client.id)).toBe(false);
      expect(await adminNow(null, client.id)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("a Vercel that never answers, and two callbacks at once", () => {
  it("ends the callback at its bound, in words, keeping nothing", async () => {
    const client = await freshClient();
    const { state } = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    silentVercel();
    const started = Date.now();
    await expect(completeVercelConnect(arrival(state))).rejects.toEqual(new VercelRefused(SLOW, 502));
    expect(Date.now() - started).toBeLessThan(2_000);
    await keptNothing(client.id);
  });

  it("keeps only one client's connection where two clients' callbacks for one team run at once", async () => {
    const first = await freshClient();
    const second = await freshClient();
    const a = await startVercelConnect({ clientId: first.id, personId: ADMIN });
    const b = await startVercelConnect({ clientId: second.id, personId: ADMIN });
    const ends = await Promise.allSettled([completeVercelConnect(arrival(a.state)), completeVercelConnect(arrival(b.state))]);
    expect(ends.filter((e) => e.status === "fulfilled")).toHaveLength(1);
    expect(ends.find((e) => e.status === "rejected")).toMatchObject({ reason: new VercelRefused(otherClient("acme"), 409) });
    const kept = [...(await listClientConnections(first.id)), ...(await listClientConnections(second.id))];
    expect(kept.map((c) => c.reach)).toEqual(["acme"]);
    const [inst] = await listVercelInstallations();
    expect(inst.connectionId).toBe(kept[0].id);
  });

  it("refuses where the client already has a token's connection to the team, keeping nothing more", async () => {
    const client = await freshClient();
    const PERSON = `vcp_${FAKE_BODY}`;
    setVercelOAuthStubForTests({ ...WORLD, people: { [PERSON]: { username: "sam", teams: ["acme"], scoped: true } } });
    await connectClient(client.id, { tool: "vercel", reach: "", credential: { value: PERSON }, lapsesAt: null }, { personId: ADMIN });
    const { state } = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    await expect(completeVercelConnect(arrival(state))).rejects.toEqual(new VercelRefused(vercelTeamHeld(client.name, "acme"), 409));
    expect((await listClientConnections(client.id)).map((c) => c.identity)).toEqual([{ kind: "vercel", name: "sam" }]);
    expect(await listVercelInstallations(client.id)).toEqual([]);
  });

  it("ends the card's read at its bound with the projects last read, and asks no sooner after a failure", async () => {
    const client = await freshClient();
    await completeVercelConnect(arrival((await startVercelConnect({ clientId: client.id, personId: ADMIN })).state));
    const calls = silentVercel();
    const started = Date.now();
    const [read] = await readVercelInstallations(token, { olderThanMs: 0 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(read).toMatchObject({ projects: [{ id: "prj_api", name: "acme-api" }, { id: "prj_web", name: "acme-web" }], readError: expect.stringContaining("Vercel didn't answer in time") });
    expect(calls).toHaveLength(1);
    // The next look within the minute asks Vercel nothing: the failure was stamped as a read.
    await readVercelInstallations(token, { olderThanMs: 60_000 });
    expect(calls).toHaveLength(1);
  });

  it("ends a read that runs out of its whole time with the rest kept as last read", async () => {
    const client = await freshClient();
    await completeVercelConnect(arrival((await startVercelConnect({ clientId: client.id, personId: ADMIN })).state));
    const calls = silentVercel();
    const [read] = await readVercelInstallations(async () => NOT_A_TOKEN, { olderThanMs: 0, by: Date.now() - 1 });
    expect(calls).toHaveLength(0);
    expect(read.readError).toContain("Vercel didn't answer in time");
  });
});

describe("the All clients card's read", () => {
  it("reads each team's projects again, and keeps the last ones with the error where Vercel can't be read", async () => {
    const client = await freshClient();
    await completeVercelConnect(arrival((await startVercelConnect({ clientId: client.id, personId: ADMIN })).state));
    setVercelOAuthStubForTests({ teams: { acme: { id: TEAM, projects: { "acme-web": { id: "prj_web" } } } } });
    expect((await readVercelInstallations(token)).find((i) => i.teamId === TEAM)?.projects).toEqual([{ id: "prj_web", name: "acme-web" }]);
    const failed = await readVercelInstallations(async () => NOT_A_TOKEN);
    expect(failed.find((i) => i.teamId === TEAM)).toMatchObject({ projects: [{ id: "prj_web", name: "acme-web" }], readError: expect.stringContaining("403") });
  });
});

describe("the read a look leaves running behind its answer (AFK-7830)", () => {
  it("runs outside the look's request, one to a process however many copies of the module are loaded", async () => {
    const client = await freshClient();
    await completeVercelConnect(arrival((await startVercelConnect({ clientId: client.id, personId: ADMIN })).state));
    const { withRequestNote, requestNote } = await import("../request-note");
    const seen: unknown[] = [];
    let letGo!: () => void;
    const held = new Promise<void>((r) => (letGo = r));
    const token = async (i: Parameters<typeof installationToken>[0]) => {
      seen.push(requestNote());
      await held;
      return installationToken(i);
    };
    const note = { route: "GET /api/vercel/integration" } as unknown as Parameters<typeof withRequestNote>[0];
    expect(withRequestNote(note, () => readVercelInstallationsBehind(token, { olderThanMs: 0 }))).toBe(true);
    vi.resetModules();
    const again = await import("./vercel-binding");
    expect(again.readVercelInstallationsBehind).not.toBe(readVercelInstallationsBehind);
    expect(again.readVercelInstallationsBehind(token, { olderThanMs: 0 })).toBe(false);
    letGo();
    await again.vercelReadBehind();
    expect(seen).toEqual([undefined]);
    // Ended, the next look may start one again.
    expect(readVercelInstallationsBehind(token, { olderThanMs: 60_000 })).toBe(true);
    await vercelReadBehind();
  });

  it("logs a read that throws, and ends so another can start", async () => {
    const error = vi.spyOn(log, "error").mockImplementation(() => undefined);
    const db = connection.db;
    const prepare = vi.spyOn(db, "prepare").mockImplementationOnce(() => {
      throw new Error("the store is away");
    });
    try {
      expect(readVercelInstallationsBehind(async () => NOT_A_TOKEN, { olderThanMs: 0 })).toBe(true);
      await vercelReadBehind();
      expect(error).toHaveBeenCalledWith("vercel", expect.stringContaining("the store is away"));
    } finally {
      prepare.mockRestore();
      error.mockRestore();
    }
    expect(readVercelInstallationsBehind(async () => NOT_A_TOKEN, { olderThanMs: 60_000 })).toBe(true);
    await vercelReadBehind();
  });
});

describe("the team's slug and ids beside its token (AFK-7112)", () => {
  /** A slug and ids long enough, and with digits, that redaction would take each for a secret held beside a token. */
  const LONG = "acme-delivery-team-2026";
  const LONG_ID = "team_acmedelivery2026";
  const NAMED = `the team ${LONG} (${LONG_ID}, icfg_${LONG_ID}) and its token ${stubVercelToken(LONG_ID)}`;

  it("are not redacted, and the token is", async () => {
    setVercelOAuthStubForTests({ teams: { [LONG]: { id: LONG_ID, projects: {} } } });
    const client = await freshClient();
    const { state } = await startVercelConnect({ clientId: client.id, personId: ADMIN });
    await completeVercelConnect({ ...arrival(state, { code: `stub-code-${LONG_ID}`, teamId: LONG_ID }), configurationId: `icfg_${LONG_ID}` });
    forgetRules();
    const out = redactText(NAMED, await currentRules()).text;
    expect(out).not.toContain(stubVercelToken(LONG_ID));
    expect(out).toContain(`the team ${LONG} (${LONG_ID}, icfg_${LONG_ID})`);
  });
});

describe("the redaction pattern", () => {
  it("masks Vercel's token shapes", () => {
    const rules = makeRules([]);
    // Built here, so no fake in this file has a real token's shape for the secret scan to meet.
    for (const t of [stubVercelToken(TEAM), ...["vcp", "vck", "vca", "vcr"].map((prefix) => `${prefix}_${FAKE_BODY}`)]) {
      const out = redactText(`Authorization: token ${t} was refused`, rules).text;
      expect(out).not.toContain(t);
      expect(out).toContain("Vercel token");
    }
    // A word that only starts so is left alone.
    const words = `vci_short and vcx_${FAKE_BODY}`;
    expect(redactText(words, rules).text).toBe(words);
  });
});
