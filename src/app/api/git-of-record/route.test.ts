import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { GitHubAppSecret } from "@/lib/git-of-record";
import { listAllConnections } from "@/lib/store/bound/connections";
import { createProduct, createProductRepo } from "@/lib/store/bound/products";

/**
 * The look of afk's GitHub App's row under Apps and integrations (AFK-5336,
 * AFK-9812): it answers from the reading the server holds while GitHub is
 * held, and the row's return to its tab (`?refresh=1`) does too, with the
 * fresh reading landing off the look. A reading that lands off the look is
 * waited for, never given a fixed time, since a loaded runner outlasts one.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const app: GitHubAppSecret = {
  appId: 42,
  slug: "afk-test",
  name: "afk-test",
  htmlUrl: "https://github.com/apps/afk-test",
  clientId: "Iv1.fixture",
  clientSecret: "fixture-secret",
  owner: "fixture-owner",
  pem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  createdAt: "2026-10-09T00:00:00.000Z",
};

/** The App as the server reads it where a test names one: none, or the one the created route wrote (AFK-12686); the fixture's otherwise. */
const world = vi.hoisted(() => ({ app: undefined as GitHubAppSecret | null | undefined }));
vi.mock("@/lib/git-of-record", async (actual) => ({
  ...(await actual<typeof import("@/lib/git-of-record")>()),
  readAppReady: async () => (world.app === undefined ? app : world.app),
  writeApp: async (written: GitHubAppSecret) => void (world.app = written),
}));

const { GET } = await import("./route");
const { forgetInstallations, READING_HOLD_MS } = await import("@/lib/git-of-record");
const { appInstallsMoved } = await import("@/lib/connections/app-move");
const { POST: give } = await import("./github/give/route");
const { connectClient } = await import("@/lib/connections/connect");
const { startBinding, completeBinding } = await import("@/lib/connections/github-binding");
const { createClient } = await import("@/lib/store/bound/clients");

/**
 * GitHub with each listing of installations held until `release()`, reaching
 * these repos, and listing `more` installations beside the first; `calls`
 * counts the listings.
 */
function heldGitHub(repos: string[], status = 200, more: { id: number; login: string }[] = []) {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let calls = 0;
  const fetch = async (input: string) => {
    const url = String(input).replace("https://api.github.com", "");
    if (url.startsWith("/app/installations?")) {
      calls++;
      await held;
      if (status !== 200) return Response.json({ message: "Bad credentials" }, { status });
      return Response.json([{ id: 1, login: "fixture-owner" }, ...more].map((i) => ({ id: i.id, account: { login: i.login }, repository_selection: "selected" })));
    }
    if (/^\/app\/installations\/\d+\/access_tokens/.test(url)) {
      return Response.json({ token: "ghs_one", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    }
    if (url.startsWith("/installation/repositories")) return Response.json({ repositories: repos.map((name) => ({ name })) });
    return Response.json({}, { status: 404 });
  };
  vi.stubGlobal("fetch", fetch);
  return { release, calls: () => calls };
}

const look = async (query = "") => (await GET(new Request(`http://x/api/git-of-record${query}`))).json();
const settle = () => new Promise((r) => setTimeout(r, 20));
/** Looks again until `ready` holds of the look, and answers that look. */
const lookUntil = (ready: (body: Awaited<ReturnType<typeof look>>) => void, query = "") =>
  vi.waitFor(async () => {
    const body = await look(query);
    ready(body);
    return body;
  });

beforeAll(async () => {
  const product = await createProduct("Git of record looks");
  await createProductRepo(product.id, "line", { remoteUrl: "git@github.com:fixture-owner/line.git" });
  await createProductRepo(product.id, "deck", { remoteUrl: "git@github.com:fixture-owner/deck.git" });
  // The move a hub runs at boot: a look only starts it, off the request, so a look that ran it would read no connection yet.
  heldGitHub(["line"]).release();
  await appInstallsMoved();
  expect((await listAllConnections()).filter((c) => c.tool === "github-app").map((c) => c.installationId)).toEqual([1]);
  vi.unstubAllGlobals();
  forgetInstallations();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  world.app = undefined;
  forgetInstallations();
});

const reached = (body: { repos: { repo: string; reached: boolean }[] }) => body.repos.filter((r) => r.reached).map((r) => r.repo).sort();

describe("GET /api/git-of-record", () => {
  it("answers a lapsed reading's look without waiting on GitHub, and shows the fresh reading once it lands", async () => {
    heldGitHub(["line"]).release();
    expect(reached(await look())).toEqual(["line"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + READING_HOLD_MS + 1 });
    const gh = heldGitHub(["line", "deck"]);
    const first = await look();
    expect(first).toMatchObject({ refreshing: true, error: null });
    expect(reached(first)).toEqual(["line"]);
    gh.release();
    const after = await lookUntil((body) => expect(body.refreshing).toBe(false));
    expect(reached(after)).toEqual(["deck", "line"]);
    expect(gh.calls()).toBe(1);
  });

  it("answers the card's return to its tab from the kept reading, while the fresh one lands off the look", async () => {
    heldGitHub(["line"]).release();
    await look();
    const gh = heldGitHub(["line", "deck"]);
    const [a, b] = await Promise.all([look("?refresh=1"), look("?refresh=1")]);
    for (const body of [a, b]) {
      expect(body.refreshing).toBe(true);
      expect(reached(body)).toEqual(["line"]);
    }
    expect(gh.calls()).toBe(1);
    gh.release();
    expect(reached(await lookUntil((body) => expect(body.refreshing).toBe(false)))).toEqual(["deck", "line"]);
  });

  it("says when its reading was taken, and still draws it beside GitHub's refusal once it is past its hold", async () => {
    heldGitHub(["line"]).release();
    const firstLook = await look();
    const readAt = firstLook.readAt;
    expect(Date.parse(readAt)).toBeLessThanOrEqual(Date.now());
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 40 * 60_000 });
    heldGitHub([], 401).release();
    // Each look past the hold starts another reading, so it waits on the refusal rather than on none in flight.
    const body = await lookUntil((b) => expect(b.error).toMatch(/GitHub said 401 Bad credentials/));
    expect(body.readAt).toBe(readAt);
    expect(reached(body)).toEqual(["line"]);
  });

  it("waits for GitHub's own answer on ?fresh=1, as the rulesets script reads it", async () => {
    heldGitHub(["line"]).release();
    await look();
    const gh = heldGitHub(["line", "deck"]);
    let answered = false;
    const fresh = look("?fresh=1").then((body) => ((answered = true), body));
    await settle();
    expect(answered).toBe(false);
    gh.release();
    expect(reached(await fresh)).toEqual(["deck", "line"]);
  });

  it("lists an owner the App is installed on that no product names, as GitHub's listing gives it, minting no token there (AFK-8605)", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      const url = String(input).replace("https://api.github.com", "");
      asked.push(url);
      if (url.startsWith("/app/installations?")) {
        return Response.json([
          { id: 1, account: { login: "fixture-owner" }, repository_selection: "selected" },
          { id: 2, account: { login: "unnamed-owner" }, repository_selection: "all" },
          { id: 3, account: { login: "chosen-owner" }, repository_selection: "selected" },
        ]);
      }
      if (url.startsWith("/app/installations/1/access_tokens")) {
        return Response.json({ token: "ghs_one", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
      }
      if (url.startsWith("/installation/repositories")) return Response.json({ repositories: [{ name: "line" }] });
      return Response.json({}, { status: 404 });
    });
    const body = await look();
    // Each with its installation's id and the client that holds it (AFK-9812): the move gave the named owner's to the product's client.
    expect(body.owners).toEqual([
      { owner: "fixture-owner", installed: true, id: 1, selection: "selected", repos: 1, names: ["fixture-owner/line"], client: { id: "personal", name: "Personal" } },
      { owner: "chosen-owner", installed: true, id: 3, selection: "selected", named: false, client: null },
      { owner: "unnamed-owner", installed: true, id: 2, selection: "all", named: false, client: null },
    ]);
    expect(asked.filter((u) => /installations\/[23]\//.test(u))).toEqual([]);
    expect(reached(body)).toEqual(["line"]);
  });

  it("shows an owner a product named after the reading once, under its name (AFK-8605)", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = String(input).replace("https://api.github.com", "");
      if (url.startsWith("/app/installations?")) {
        return Response.json([{ id: 4, account: { login: "later-owner" }, repository_selection: "all" }]);
      }
      return Response.json({}, { status: 404 });
    });
    expect((await look()).owners).toContainEqual({ owner: "later-owner", installed: true, id: 4, selection: "all", named: false, client: null });
    const product = await createProduct("Named after the reading");
    await createProductRepo(product.id, "shop", { remoteUrl: "git@github.com:later-owner/shop.git" });
    const owners = (await look()).owners.filter((o: { owner: string }) => o.owner === "later-owner");
    expect(owners).toEqual([{ owner: "later-owner", installed: false }]);
  });
});

/**
 * A write that changes what a reading finds (AFK-12686): a give, a claim and
 * the App's creation each leave the reading held for the card's next look,
 * which answers while GitHub is still held, and the fresh reading lands off
 * it.
 */
describe("the look after a write (AFK-12686)", () => {
  const givePress = async (installationId: number, clientId: string) =>
    give(new Request("http://x/api/git-of-record/github/give", { method: "POST", body: JSON.stringify({ installationId, clientId }) }));
  const ownerRow = (body: { owners: { owner: string }[] }, owner: string) => body.owners.find((o) => o.owner === owner);

  it("gives an installation the reading held lists, asking GitHub nothing, and the next look answers while GitHub is held", async () => {
    const acme = await createClient("Acme gives");
    const product = await createProduct("Given owner's", { clientId: acme.id });
    await createProductRepo(product.id, "shop", { remoteUrl: "git@github.com:given-owner/shop.git" });
    heldGitHub(["line", "shop"], 200, [{ id: 5, login: "given-owner" }]).release();
    expect(ownerRow(await look(), "given-owner")).toMatchObject({ installed: true, id: 5, client: null });
    // GitHub held from here: a give or a look that waited on it would never answer.
    const gh = heldGitHub(["line", "shop", "stall"], 200, [{ id: 5, login: "given-owner" }]);
    const res = await givePress(5, acme.id);
    expect(res.status).toBe(200);
    expect((await listAllConnections()).find((c) => c.installationId === 5)).toMatchObject({ clientId: acme.id, reach: "given-owner" });
    const after = await look();
    expect(after.refreshing).toBe(true);
    expect(ownerRow(after, "given-owner")).toMatchObject({ id: 5, names: ["given-owner/line", "given-owner/shop"], client: { id: acme.id, name: "Acme gives" } });
    expect(gh.calls()).toBe(1);
    gh.release();
    const landed = await lookUntil((body) => expect(body.refreshing).toBe(false));
    expect(ownerRow(landed, "given-owner")).toMatchObject({ names: ["given-owner/line", "given-owner/shop", "given-owner/stall"] });
  });

  it("gives an installation the reading held lists on an owner no product names, asking GitHub nothing", async () => {
    const acme = await createClient("Acme gives elsewhere");
    heldGitHub(["line"], 200, [{ id: 6, login: "unnamed-owner" }]).release();
    await look();
    const gh = heldGitHub(["line"], 200, [{ id: 6, login: "unnamed-owner" }]);
    expect((await givePress(6, acme.id)).status).toBe(200);
    expect((await listAllConnections()).find((c) => c.installationId === 6)).toMatchObject({ clientId: acme.id, reach: "unnamed-owner" });
    const after = await look();
    expect(after.refreshing).toBe(true);
    // Its row stays, as the reading listed it, while the fresh reading lists its repos.
    expect(ownerRow(after, "unnamed-owner")).toEqual({ owner: "unnamed-owner", installed: true, id: 6, selection: "selected", named: false, client: { id: acme.id, name: "Acme gives elsewhere" } });
    gh.release();
    const landed = await lookUntil((body) => expect(body.refreshing).toBe(false));
    expect(ownerRow(landed, "unnamed-owner")).toMatchObject({ installed: true, id: 6, names: ["unnamed-owner/line"], client: { id: acme.id } });
  });

  it("reads GitHub where the reading held doesn't list the installation, and refuses one GitHub no longer lists", async () => {
    const acme = await createClient("Acme gives late");
    heldGitHub(["line"]).release();
    await look();
    const gh = heldGitHub(["line"]);
    let answered = false;
    const res = givePress(9, acme.id).then((r) => ((answered = true), r));
    await settle();
    expect(answered).toBe(false);
    gh.release();
    expect((await res).status).toBe(409);
    expect((await (await res).json()).error).toMatch(/^GitHub no longer lists that installation/);
    expect(gh.calls()).toBe(1);
  });

  it("answers the look after a claim through GitHub's checked flow while GitHub is held", async () => {
    const acme = await createClient("Acme claims");
    const product = await createProduct("Claimed owner's", { clientId: acme.id });
    await createProductRepo(product.id, "shop", { remoteUrl: "git@github.com:claimed-owner/shop.git" });
    heldGitHub(["line", "shop"], 200, [{ id: 7, login: "claimed-owner" }]).release();
    await look();
    const gh = heldGitHub(["line", "shop"], 200, [{ id: 7, login: "claimed-owner" }]);
    const listing = globalThis.fetch;
    // The person's side of the flow, then GitHub's answer on the installation, as the claim checks it.
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: "ghu_fixture" });
      if (url.pathname === "/user/installations") return Response.json({ installations: [{ id: 7, account: { login: "claimed-owner" } }] });
      if (url.pathname === "/user/installations/7/repositories") return Response.json({ repositories: [{ full_name: "claimed-owner/shop" }] });
      if (url.pathname === "/app/installations/7") return Response.json({ id: 7, account: { login: "claimed-owner" } });
      return (listing as (i: string, init?: RequestInit) => Promise<Response>)(String(input), init);
    });
    const start = await startBinding({ clientId: acme.id, personId: null, place: "claimed-owner", app: "landing" });
    await completeBinding({ state: start.state, code: "c", installationId: "7", personId: null, app: "landing" });
    const row = await connectClient(acme.id, { tool: "github-app", reach: "claimed-owner", credential: { binding: start.state }, lapsesAt: null }, { personId: null });
    expect(row).toMatchObject({ clientId: acme.id, installationId: 7 });
    const after = await look();
    expect(after.refreshing).toBe(true);
    expect(ownerRow(after, "claimed-owner")).toMatchObject({ id: 7, client: { id: acme.id, name: "Acme claims" } });
    gh.release();
    await lookUntil((body) => expect(body.refreshing).toBe(false));
  });

  it("answers the look after the App's creation from an empty reading while GitHub is held, and lists its installations once the reading lands", async () => {
    heldGitHub(["line"]).release();
    await look();
    // A board that never made an App, until GitHub sends the browser back.
    world.app = null;
    const { GET: created } = await import("./github/created/route");
    const { newManifestState } = await import("@/lib/git-of-record");
    const gh = heldGitHub(["line"]);
    const listing = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = String(input).replace("https://api.github.com", "");
      if (url.startsWith("/app-manifests/")) return Response.json({ id: 43, slug: "afk-new", name: "afk-new", html_url: "https://github.com/apps/afk-new", pem: app.pem }, { status: 201 });
      return (listing as (i: string, init?: RequestInit) => Promise<Response>)(String(input), init);
    });
    const res = await created(new Request(`http://x/api/git-of-record/github/created?state=${newManifestState()}&code=one-time`));
    expect(res.status).toBe(303);
    expect(world.app).toMatchObject({ appId: 43, slug: "afk-new" });
    const after = await look();
    expect(after).toMatchObject({ refreshing: true, error: null });
    expect(ownerRow(after, "fixture-owner")).toEqual({ owner: "fixture-owner", installed: false });
    gh.release();
    const landed = await lookUntil((body) => expect(body.refreshing).toBe(false));
    expect(ownerRow(landed, "fixture-owner")).toMatchObject({ installed: true, id: 1 });
  });
});
