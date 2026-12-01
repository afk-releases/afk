import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";

/**
 * afk's fixture writer App (AFK-9602), against a GitHub fake: the manifest
 * asks for what the Security standard allows it and nothing more, the
 * callback keeps its key as one of afk's own secrets, and no route answers
 * the key.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-fixture-writer-app-"));
  // The App's record is written here: a directory of this file's own, since the suite's files share the default.
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});

const leases = vi.hoisted(() => ({ steps: true }));
vi.mock("@/lib/gateway/fixture-writer", () => ({ leasesProofSteps: async () => leases.steps }));

const { readFileSync, rmSync, statSync } = await import("node:fs");
const { setGitHubFetchForTests } = await import("./github-reader");
const { FIXTURE_WRITER_PATH, fixtureWriterInstall, fixtureWriterManifest, readFixtureWriter } = await import("./github-fixture-writer");
const { newManifestState } = await import("../git-of-record");
const read = await import("@/app/api/git-of-record/github-fixture-writer/route");
const manifest = await import("@/app/api/git-of-record/github-fixture-writer/manifest/route");
const created = await import("@/app/api/git-of-record/github-fixture-writer/created/route");

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const installs = { on: [] as string[] };

beforeEach(() => {
  leases.steps = true;
  installs.on = [];
  setGitHubFetchForTests((async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (init?.method === "POST" && path === "/app-manifests/the-code/conversions") {
      return json(201, { id: 41, slug: "afk-fixtures-acme-fixtures", name: "afk-fixtures-acme-fixtures", html_url: "https://github.com/apps/afk-fixtures-acme-fixtures", owner: { login: "acme-fixtures" }, client_id: "Iv1.x", client_secret: "client-secret-never-kept", webhook_secret: null, pem: PEM });
    }
    if (init?.method === "GET" && path === "/app/installations") return json(200, installs.on.map((login, i) => ({ id: i + 1, account: { login } })));
    return json(404, { message: "Not Found" });
  }) as typeof fetch);
});

afterEach(() => {
  setGitHubFetchForTests(null);
  rmSync(FIXTURE_WRITER_PATH, { force: true });
});

const get = async (q = "") => (await read.GET(new Request(`http://afk.test/api/git-of-record/github-fixture-writer${q}`))).json();
const post = (body: unknown) => manifest.POST(new Request("http://afk.test/api/git-of-record/github-fixture-writer/manifest", { method: "POST", body: JSON.stringify(body) }));

describe("the fixture writer App's manifest", () => {
  it("asks for Contents, Issues and Pull requests write and Metadata read, and nothing else: private, with no webhook", () => {
    const m = fixtureWriterManifest("https://afk.example/", "acme-fixtures");
    expect(m.default_permissions).toEqual({ contents: "write", issues: "write", pull_requests: "write", metadata: "read" });
    for (const never of ["administration", "workflows", "actions", "secrets", "members", "organization_administration"]) expect(m.default_permissions).not.toHaveProperty(never);
    expect(Object.keys(m.default_permissions).filter((k) => k.startsWith("organization"))).toEqual([]);
    expect(m.public).toBe(false);
    expect(m).not.toHaveProperty("hook_attributes");
    expect(m.default_events).toEqual([]);
    expect(m.redirect_url).toBe("https://afk.example/api/git-of-record/github-fixture-writer/created");
    expect(m.name.length).toBeLessThanOrEqual(34);
  });

  it("is posted to GitHub's flow for the organization named, and refused a bad name, a second App and a hub that leases no steps", async () => {
    const res = await post({ origin: "https://afk.example", organization: "acme-fixtures" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.action).toMatch(/^https:\/\/github\.com\/organizations\/acme-fixtures\/settings\/apps\/new\?state=[0-9a-f]{32}$/);
    expect(JSON.parse(body.manifest).public).toBe(false);
    expect((await post({ origin: "https://afk.example", organization: "acme/../x" })).status).toBe(400);
    expect((await post({ organization: "acme-fixtures" })).status).toBe(400);
    leases.steps = false;
    expect((await post({ origin: "https://afk.example", organization: "acme-fixtures" })).status).toBe(409);
  });
});

describe("the fixture writer App's key", () => {
  it("is kept from GitHub's callback at mode 600, without the client secret, and never answered to a browser", async () => {
    expect(await get()).toEqual({ leases: true, app: null });
    const state = newManifestState();
    const res = await created.GET(new Request(`http://afk.test/api/git-of-record/github-fixture-writer/created?state=${state}&code=the-code`));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/settings#apps-and-integrations");
    expect(readFixtureWriter()).toMatchObject({ appId: 41, owner: "acme-fixtures", pem: PEM });
    expect(statSync(FIXTURE_WRITER_PATH).mode & 0o777).toBe(0o600);
    expect(readFileSync(FIXTURE_WRITER_PATH, "utf8")).not.toContain("client-secret-never-kept");

    const made = await get("?refresh=1");
    expect(made).toMatchObject({ leases: true, app: { name: "afk-fixtures-acme-fixtures", owner: "acme-fixtures" }, installed: null, installUrl: "https://github.com/apps/afk-fixtures-acme-fixtures/installations/new" });
    expect(JSON.stringify(made)).not.toMatch(/PRIVATE KEY|pem|client-secret/);

    // A used state is refused, and a second App is never made.
    const again = await created.GET(new Request(`http://afk.test/api/git-of-record/github-fixture-writer/created?state=${state}&code=the-code`));
    expect(again.status).toBe(303);
  });

  it("refuses a callback whose state didn't come from afk's own Create", async () => {
    const res = await created.GET(new Request("http://afk.test/api/git-of-record/github-fixture-writer/created?state=forged&code=the-code"));
    expect(res.status).toBe(400);
    expect(readFixtureWriter()).toBeNull();
  });
});

describe("the fixture writer App's installation", () => {
  it("reads installed only on its owner, kept until a fresh read, and says nothing past leases on a hub that leases no steps", async () => {
    await created.GET(new Request(`http://afk.test/api/git-of-record/github-fixture-writer/created?state=${newManifestState()}&code=the-code`));
    const app = readFixtureWriter()!;
    installs.on = ["someone-else"];
    expect((await fixtureWriterInstall(app, { fresh: true })).installed).toBeNull();
    installs.on = ["someone-else", "Acme-Fixtures"];
    // Kept: the reading before still answers until it is read fresh.
    expect((await fixtureWriterInstall(app)).installed).toBeNull();
    expect((await fixtureWriterInstall(app, { fresh: true })).installed).toEqual({ id: 2, account: "Acme-Fixtures" });
    expect(await get()).toMatchObject({ installed: "Acme-Fixtures", error: null });
    leases.steps = false;
    expect(await get()).toEqual({ leases: false });
  });
});
