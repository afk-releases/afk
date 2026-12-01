import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VercelTargetSpec } from "../domain/releases";

/**
 * A Vercel target delivers through its client's connection to the team
 * (AFK-9817): the `deliver` use each target gets, kept in step with its
 * declaration; a person's token held to the one team, every call naming
 * it; and the move of a Vercel binding kept as a delivery secret into a
 * connection, the secret left in place and out of the Delivery secrets list.
 * Against the tier's stand-in for Vercel.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-vercel-conn-"));
  process.env.AFK_HOME = home;
  process.env.AFK_SECRETS_DIR = p.join(home, "secrets");
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { createClient } = await import("../store/bound/clients");
const { listUses, listClientConnections, putConnection } = await import("../store/bound/connections");
const { VercelTeamHeld } = await import("../store/connections");
const { claimVercelInstallation, linkVercelConnection, listVercelInstallations } = await import("../store/bound/vercel");
const { connection } = await import("../store/bound/connection");
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { targetSpecSchema } = await import("./targets");
const { setVercelForTests, vercelCredential, vercelTarget } = await import("./vercel");
const { setVercelStubForTests, vercelStubWorld } = await import("./vercel-stub");
const { writeDeliverySecret, deliverySecretRef, listDeliverySecrets } = await import("./secrets");
const { deliverySecretViews } = await import("./client-secrets");
const { connectClient, connectVercelInstallation, clientConnectionViews, disconnectClient, vercelTeamHeld } = await import("../connections/connect");
const { checkClientConnection, checkView } = await import("../connections/check");
const { VercelTeamsToChoose } = await import("../connections/vercel");
const { moveVercelBindings, retireVercelSecrets, MOVED_BY } = await import("../connections/vercel-move");
const { getSetting, setSetting } = await import("../store/bound/settings");
const { writeVercelIntegration } = await import("../connections/vercel-integration");
const { stubVercelToken } = await import("../connections/vercel-oauth-stub");
const { ConnectionRefused } = await import("../connections/types");

/** People's tokens, in Vercel's shape, built here so no file holds one. */
const BODY = "y".repeat(24);
const SAM = `vcp_s${BODY}`;
const WIDE = `vcp_w${BODY}`;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// One team serves one client: each test starts with none connected.
beforeEach(async () => {
  await connection.db.prepare("DELETE FROM vercel_installations").run();
  await connection.db.prepare("DELETE FROM connections WHERE tool = 'vercel'").run();
});

afterEach(() => {
  setVercelStubForTests(null);
  setVercelForTests(null);
});

/** A client with a product whose repo holds an app under web/, its two Vercel targets on team acme naming no credential. */
async function world(opts: { credential?: string } = {}) {
  const stub = vercelStubWorld("acme", "acme-web", ["staging"]);
  stub.teams.labs = { id: "team_labs", projects: {} };
  stub.people = { [SAM]: { username: "sam", teams: ["acme"], scoped: true, expiresAt: Date.parse("2027-06-01T00:00:00Z") }, [WIDE]: { username: "lee", teams: ["acme", "labs"] } };
  setVercelStubForTests(stub);
  setVercelForTests(null, async () => {});
  const client = await createClient(`Vercel ${Math.random().toString(36).slice(2)}`);
  const p = await db.createProduct(`web ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
  const repo = await db.createProductRepo(p.id, "site");
  mkdirSync(path.join(repo.localPath, "web"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo.localPath, "web/package.json"), JSON.stringify({ scripts: { build: "next build" } }));
  writeFileSync(path.join(repo.localPath, "web/vercel.json"), JSON.stringify({ git: { deploymentEnabled: false } }));
  git(repo.localPath, "add", ".");
  git(repo.localPath, "-c", "user.email=s@afk.invalid", "-c", "user.name=s", "commit", "-qm", "app");
  const product = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(product.slug, "site"), repo.localPath);
  const base = { kind: "vercel", api: "stub://vercel", repo: "site", directory: "web", team: "acme", project: "acme-web", health: null, ...(opts.credential ? { credential: opts.credential } : {}) };
  for (const [name, environment] of [["web-stg", "staging"], ["web-prd", "production"]]) {
    await db.putDeliveryTarget(product.id, name, targetSpecSchema.parse({ ...base, environment }) as VercelTargetSpec);
  }
  return { client, product, stub, version: git(repo.localPath, "rev-parse", "HEAD") };
}

const ctx = async (w: Awaited<ReturnType<typeof world>>, name: string) => ({ product: w.product, target: (await db.getDeliveryTarget(w.product.id, name))! });

describe("a person's Vercel token", () => {
  it("connects to the one team it is scoped to, named as theirs, and every Vercel target on that team gets a deliver use", async () => {
    const w = await world();
    const found = await checkClientConnection({ tool: "vercel", reach: "", credential: { value: SAM }, lapsesAt: null });
    expect(checkView(found, "vercel")).toMatchObject({ identityLine: "sam, a Vercel user · team acme", lapsesAt: "2027-06-01T00:00:00.000Z" });
    const row = await connectClient(w.client.id, { tool: "vercel", reach: "", credential: { value: SAM }, lapsesAt: null }, { personId: null });
    expect(row).toMatchObject({ tool: "vercel", reach: "acme", identity: { kind: "vercel", name: "sam" } });
    const [view] = await clientConnectionViews(w.client.id);
    expect(view).toMatchObject({ name: "acme on Vercel", signIn: "A token", identityLine: "sam, a Vercel user" });
    expect(view.uses.map((u) => u.words).sort()).toEqual(["delivers to web-prd", "delivers to web-stg"]);
    expect(view.inUse).toMatch(/Remove those targets before you disconnect this one\.$/);
    await expect(disconnectClient(w.client.id, row.id)).rejects.toBeInstanceOf(ConnectionRefused);
  });

  it("reaching several teams, asks which, and is held to the team named", async () => {
    const w = await world();
    await expect(checkClientConnection({ tool: "vercel", reach: "", credential: { value: WIDE }, lapsesAt: null })).rejects.toEqual(new VercelTeamsToChoose(["acme", "labs"]));
    await expect(checkClientConnection({ tool: "vercel", reach: "nowhere", credential: { value: WIDE }, lapsesAt: null })).rejects.toThrow("This token doesn't reach Vercel team nowhere. It reaches acme and labs.");
    const row = await connectClient(w.client.id, { tool: "vercel", reach: "acme", credential: { value: WIDE }, lapsesAt: null }, { personId: null });
    expect(row.reach).toBe("acme");
    // The team's id is read again through the token, and every call must name it.
    expect(await vercelCredential(await ctx(w, "web-stg"))).toEqual({ token: WIDE, teamId: w.stub.teams.acme.id, source: "the client's connection acme on Vercel, lee, a Vercel user" });
  });

  it("is refused on a team the client already reaches, and on one another client's connection reaches", async () => {
    const w = await world();
    await connectClient(w.client.id, { tool: "vercel", reach: "", credential: { value: SAM }, lapsesAt: null }, { personId: null });
    await expect(connectClient(w.client.id, { tool: "vercel", reach: "acme", credential: { value: WIDE }, lapsesAt: null }, { personId: null })).rejects.toEqual(new ConnectionRefused(vercelTeamHeld(w.client.name, "acme")));
    const other = await createClient(`Other ${Math.random().toString(36).slice(2)}`);
    await expect(connectClient(other.id, { tool: "vercel", reach: "acme", credential: { value: WIDE }, lapsesAt: null }, { personId: null })).rejects.toThrow("Vercel team acme is connected to another client in afk");
  });
});

describe("two connects of one team at once", () => {
  it("keeps one, whichever client's, and refuses the other in the check's words", async () => {
    const w = await world();
    const other = await createClient(`Other ${Math.random().toString(36).slice(2)}`);
    const ends = await Promise.allSettled([
      connectClient(w.client.id, { tool: "vercel", reach: "", credential: { value: SAM }, lapsesAt: null }, { personId: null }),
      connectClient(other.id, { tool: "vercel", reach: "acme", credential: { value: WIDE }, lapsesAt: null }, { personId: null }),
    ]);
    expect(ends.filter((e) => e.status === "fulfilled")).toHaveLength(1);
    expect(ends.find((e) => e.status === "rejected")).toMatchObject({ reason: new ConnectionRefused("Vercel team acme is connected to another client in afk, so nothing was kept.") });
    const held = (await connection.db.prepare("SELECT client_id FROM connections WHERE tool = 'vercel' AND reach = 'acme'").all()) as { client_id: string }[];
    expect(held).toHaveLength(1);
  });

  it("is refused by the store itself, past any check before it, and a write replacing the team's own connection passes", async () => {
    const w = await world();
    const other = await createClient(`Other ${Math.random().toString(36).slice(2)}`);
    const row = (id: string, clientId: string) => ({ id, clientId, tool: "vercel" as const, reach: "acme", identity: { kind: "vercel" as const, name: "sam" }, credentialRef: `ref-${id}`, lapsesAt: null });
    const first = `k-${Math.random().toString(36).slice(2)}`;
    await putConnection(row(first, w.client.id));
    await expect(putConnection(row(`k-${Math.random().toString(36).slice(2)}`, other.id))).rejects.toEqual(new VercelTeamHeld("acme", w.client.id));
    expect((await putConnection(row(`k-${Math.random().toString(36).slice(2)}`, w.client.id), first))?.replaced?.id).toBe(first);
  });
});

describe("a Vercel target's deliver use", () => {
  it("follows the declaration: gone with the target, and gone where the target moves to a team the connection doesn't reach", async () => {
    const w = await world();
    const row = await connectClient(w.client.id, { tool: "vercel", reach: "", credential: { value: SAM }, lapsesAt: null }, { personId: null });
    const uses = async () => (await listUses(w.client.id)).filter((u) => u.purpose === "deliver").map((u) => u.scope).sort();
    expect(await uses()).toEqual(["web-prd", "web-stg"]);
    await db.removeDeliveryTarget(w.product.id, "web-prd");
    expect(await uses()).toEqual(["web-stg"]);
    const stg = (await db.getDeliveryTarget(w.product.id, "web-stg"))!.spec as VercelTargetSpec;
    await db.putDeliveryTarget(w.product.id, "web-stg", { ...stg, team: "labs" });
    expect(await uses()).toEqual([]);
    await db.putDeliveryTarget(w.product.id, "web-stg", stg);
    expect((await listUses(w.client.id)).filter((u) => u.purpose === "deliver").map((u) => [u.scope, u.connectionId])).toEqual([["web-stg", row.id]]);
  });

  it("delivers through the connection, and a target with neither a connection nor a credential is refused in words", async () => {
    const w = await world();
    await expect(vercelCredential(await ctx(w, "web-stg"))).rejects.toThrow(`${w.product.name}'s client has no connection to Vercel team acme: an Admin of the client connects it in Settings › Connections`);
    await connectClient(w.client.id, { tool: "vercel", reach: "", credential: { value: SAM }, lapsesAt: null }, { personId: null });
    const c = await ctx(w, "web-stg");
    const lines: string[] = [];
    const evaluated = await vercelTarget.evaluate({ ...c, version: w.version, prior: null, work: sandbox.home, log: (l: string) => lines.push(l) } as unknown as Parameters<typeof vercelTarget.evaluate>[0]);
    expect(evaluated.pins).toMatchObject({ teamId: w.stub.teams.acme.id });
    expect(lines[0]).toBe("Vercel token: the client's connection acme on Vercel, sam, a Vercel user");
  });

  it("refuses a call that names another team than the one the connection is held to", async () => {
    const w = await world();
    // An installation afk holds to a team whose id Vercel no longer answers for the slug, as after one was made again in its name.
    await claimVercelInstallation({ teamId: "team_old", teamSlug: "acme", clientId: w.client.id, configurationId: "icfg_old", projects: [] });
    const row = await connectVercelInstallation(w.client.id, { token: stubVercelToken(w.stub.teams.acme.id), teamId: "team_old", teamSlug: "acme", integration: "afk-test", replacing: null });
    await linkVercelConnection("team_old", row.id);
    const c = await ctx(w, "web-stg");
    expect(await vercelCredential(c)).toMatchObject({ teamId: "team_old" });
    await expect(vercelTarget.evaluate({ ...c, version: w.version, prior: null, work: sandbox.home, log: () => {} } as unknown as Parameters<typeof vercelTarget.evaluate>[0])).rejects.toThrow(
      `afk holds this Vercel token to team acme, and the call /v9/projects/${w.stub.teams.acme.projects["acme-web"].id}/custom-environments named ${w.stub.teams.acme.id}, so it wasn't made`,
    );
  });
});

describe("the move of a Vercel binding kept as a delivery secret", () => {
  it("writes the connection as afk's integration, a use per target, and links the installation, leaving the secret in place and out of the list", async () => {
    const w = await world({ credential: "" });
    await writeVercelIntegration({ slug: "afk-test", clientId: "oac_test", clientSecret: "integration-secret", createdAt: new Date(0).toISOString() });
    const teamId = w.stub.teams.acme.id;
    const token = stubVercelToken(teamId);
    await writeDeliverySecret(w.client.id, "vercel-acme", { token });
    await writeDeliverySecret(w.client.id, "hub-deliverer", { value: "kubeconfig" });
    // As AFK-6275's callback wrote it, before AFK-9817.
    await claimVercelInstallation({ teamId, teamSlug: "acme", clientId: w.client.id, configurationId: `icfg_${teamId}`, projects: [] });
    await connection.db.prepare("UPDATE vercel_installations SET secret_name = 'vercel-acme' WHERE team_id = ?").run(teamId);
    for (const name of ["web-stg", "web-prd"]) {
      const t = (await db.getDeliveryTarget(w.product.id, name))!;
      await connection.db.prepare("UPDATE delivery_targets SET spec = ? WHERE id = ?").run(JSON.stringify({ ...t.spec, credential: deliverySecretRef(w.client.id, "vercel-acme") }), t.id);
    }
    await connection.db.prepare("DELETE FROM connection_uses WHERE product_id = ?").run(w.product.id);

    // A delivery before the move reads the secret its declaration names.
    expect(await vercelCredential(await ctx(w, "web-stg"))).toEqual({ token, teamId: null, source: `the delivery secret ${deliverySecretRef(w.client.id, "vercel-acme")}, since the client has no connection to Vercel team acme` });
    expect(await moveVercelBindings("build-1")).toBe(1);
    expect(JSON.parse((await getSetting(MOVED_BY))!)).toMatchObject({ [teamId]: "build-1" });
    const [conn] = await listClientConnections(w.client.id);
    expect(conn).toMatchObject({ tool: "vercel", reach: "acme", identity: { kind: "integration", name: "afk-test" }, lapsesAt: null });
    expect((await listVercelInstallations(w.client.id))[0]).toMatchObject({ connectionId: conn.id, secretName: "vercel-acme" });
    expect((await listUses(w.client.id)).map((u) => [u.purpose, u.scope]).sort()).toEqual([["deliver", "web-prd"], ["deliver", "web-stg"]]);
    const [view] = await clientConnectionViews(w.client.id);
    expect(view).toMatchObject({ signIn: "afk's Vercel integration", identityLine: "afk-test, an integration" });
    // Then through the connection, held to the installation's team.
    expect(await vercelCredential(await ctx(w, "web-stg"))).toEqual({ token, teamId, source: "the client's connection acme on Vercel, afk-test, an integration" });
    // The secret stays for the release before, and the list shows only the others.
    expect(await listDeliverySecrets(w.client.id)).toEqual(["hub-deliverer", "vercel-acme"]);
    expect((await deliverySecretViews(w.client.id)).map((s) => s.name)).toEqual(["hub-deliverer"]);
    // Run again, it does nothing.
    expect(await moveVercelBindings("build-1")).toBe(0);
    expect(await listClientConnections(w.client.id)).toHaveLength(1);
  });
});

describe("the moved delivery secrets' retirement (AFK-10069)", () => {
  /** A client whose binding the boot of `build` moved, its two targets on acme naming the secret, and a third on labs, which no connection reaches. */
  async function moved(build: string) {
    const w = await world();
    await writeVercelIntegration({ slug: "afk-test", clientId: "oac_test", clientSecret: "integration-secret", createdAt: new Date(0).toISOString() });
    const teamId = w.stub.teams.acme.id;
    const token = stubVercelToken(teamId);
    const ref = deliverySecretRef(w.client.id, "vercel-acme");
    await writeDeliverySecret(w.client.id, "vercel-acme", { token });
    await writeDeliverySecret(w.client.id, "vercel-labs", { token: "labs-token" });
    await claimVercelInstallation({ teamId, teamSlug: "acme", clientId: w.client.id, configurationId: `icfg_${teamId}`, projects: [] });
    await connection.db.prepare("UPDATE vercel_installations SET secret_name = 'vercel-acme' WHERE team_id = ?").run(teamId);
    for (const name of ["web-stg", "web-prd"]) {
      const t = (await db.getDeliveryTarget(w.product.id, name))!;
      await connection.db.prepare("UPDATE delivery_targets SET spec = ? WHERE id = ?").run(JSON.stringify({ ...t.spec, credential: ref }), t.id);
    }
    const labs = deliverySecretRef(w.client.id, "vercel-labs");
    await db.putDeliveryTarget(w.product.id, "labs-stg", targetSpecSchema.parse({ kind: "vercel", api: "stub://vercel", repo: "site", directory: "web", team: "labs", project: "labs-web", environment: "staging", health: null, credential: labs }) as VercelTargetSpec);
    await connection.db.prepare("DELETE FROM connection_uses WHERE product_id = ?").run(w.product.id);
    expect(await moveVercelBindings(build)).toBe(1);
    return { ...w, teamId, token, ref, labs };
  }
  const spec = async (w: { product: { id: string } }, name: string) => (await db.getDeliveryTarget(w.product.id, name))!.spec as VercelTargetSpec;

  it("leaves a secret the same build moved, then removes it at another build's boot, and the targets deliver through the connection alone", async () => {
    const w = await moved("build-1");
    // A restart of the build that moved it is not a release since.
    expect(await retireVercelSecrets("build-1")).toBe(0);
    expect(await listDeliverySecrets(w.client.id)).toContain("vercel-acme");
    expect(await retireVercelSecrets("build-2")).toBe(1);
    expect(await listDeliverySecrets(w.client.id)).toEqual(["vercel-labs"]);
    expect((await listVercelInstallations(w.client.id))[0]).toMatchObject({ secretName: "" });
    for (const name of ["web-stg", "web-prd"]) {
      expect((await spec(w, name)).credential).toBeUndefined();
      expect(await vercelCredential(await ctx(w, name))).toEqual({ token: w.token, teamId: w.teamId, source: "the client's connection acme on Vercel, afk-test, an integration" });
    }
    // Their uses stand through the declaration's write.
    expect((await listUses(w.client.id)).map((u) => [u.purpose, u.scope]).sort()).toEqual([["deliver", "web-prd"], ["deliver", "web-stg"]]);
    // A target whose team no connection reaches keeps its credential, and reads it.
    expect((await spec(w, "labs-stg")).credential).toBe(w.labs);
    expect((await vercelCredential(await ctx(w, "labs-stg"))).source).toBe(`the delivery secret ${w.labs}, since the client has no connection to Vercel team labs`);
    // Run again, it does nothing.
    expect(await retireVercelSecrets("build-3")).toBe(0);
  });

  it("counts a move no build marked, as AFK-9817's own boot made it, as another build's", async () => {
    const w = await moved("build-1");
    await setSetting(MOVED_BY, "{}");
    expect(await retireVercelSecrets("build-1")).toBe(1);
    expect(await listDeliverySecrets(w.client.id)).toEqual(["vercel-labs"]);
  });

  it("waits for a later boot while a delivery to one of the targets is evaluated or running", async () => {
    const w = await moved("build-1");
    const d = await db.recordEvaluation({ productId: w.product.id, target: "web-prd", version: w.version, changes: [], changeText: "", pins: {}, sessionId: null, job: "do", evidence: [] } as never);
    expect(await retireVercelSecrets("build-2")).toBe(0);
    expect(await listDeliverySecrets(w.client.id)).toContain("vercel-acme");
    expect((await spec(w, "web-stg")).credential).toBe(w.ref);
    await connection.db.prepare("UPDATE deliveries SET state = 'running' WHERE id = ?").run(d.id);
    expect(await retireVercelSecrets("build-2")).toBe(0);
    await connection.db.prepare("UPDATE deliveries SET state = 'delivered' WHERE id = ?").run(d.id);
    expect(await retireVercelSecrets("build-2")).toBe(1);
    expect((await spec(w, "web-prd")).credential).toBeUndefined();
  });
});
