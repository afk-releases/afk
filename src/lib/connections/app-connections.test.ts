import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * AFK-9812. Each installation of afk's GitHub App is a connection one
 * client claims: the move claims what stands today from the opt-in list,
 * with no person's act; routes read their reach through the connection's
 * `land` use beside `anotherClientNames`; an Admin at All clients gives an
 * unclaimed installation to a client; and a client's Admin presses *Land
 * through it*. Each write keeps AFK-9808's terms.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-app-connections-"));
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});

type Installation = import("../git-of-record").Installation;
/** GitHub as the tests stand it in: the App, and its installations as a fresh reading lists them. */
const world = vi.hoisted(() => ({ app: true, secret: false, installs: [] as Installation[], elsewhere: [] as { id: number; owner: string; selection: "all" | "selected" }[], held: [] as Installation[] }));
vi.mock("../git-of-record", async (actual) => ({
  ...(await actual<typeof import("../git-of-record")>()),
  readAppReady: async () =>
    world.app
      ? { appId: 1, slug: "afk-fixture", name: "afk-fixture", htmlUrl: "https://github.com/apps/afk-fixture", clientId: world.secret ? "Iv1.fixture" : null, clientSecret: world.secret ? "fixture-secret" : null, owner: null, pem: "", createdAt: "" }
      : null,
  installations: async () => world.installs,
  installationsElsewhere: () => world.elsewhere,
  installationsHeld: () => world.held,
  rereadInstallations: () => {},
}));

const db = { ...(await import("../store/bound/clients")), ...(await import("../store/bound/products")), ...(await import("../store/bound/connections")), ...(await import("../store/bound/settings")) };
const { githubInstallationClient } = await import("../store/bound/github-bindings");
const deliveries = await import("../store/bound/deliveries");
const { holderOf, planAppMove, moveAppInstallations, MARK, resetAppMoveForTests } = await import("./app-move");
const { readAppRoutes, landReach, claimReach, clientInstallations } = await import("./app-routes");
const { heldRouteOf } = await import("../push-route");
const { landThrough, giveInstallation, landablesByConnection, optInThroughUses, carryLandUses } = await import("./app-claims");
const { clientConnectionViews, disconnectClient } = await import("./connect");
const { githubAppAdapter, HELD_ELSEWHERE } = await import("./github-app");
const { startBinding, completeBinding } = await import("./github-binding");
const { githubCode } = await import("./github");
const { newGitHubBinding, fillGitHubBinding, getGitHubBinding } = await import("../store/bound/github-bindings");
const { setGitHubFetchForTests } = await import("./github-reader");
const { OPT_IN_SETTING, recordRoute } = await import("../git-of-record");
const { ciRepos } = await import("../gateway/ci-token");
type Product = import("../domain/products").Product;

const tag = () => Math.random().toString(36).slice(2, 8);

async function product(clientId: string, repos: [string, string][]) {
  const made = await db.createProduct(`Shop ${tag()}`, { clientId });
  for (const [name, remoteUrl] of repos) await db.createProductRepo(made.id, name, { remoteUrl });
  return (await db.getProduct(made.id))!;
}

/** A product as the fence reads it, with its repos' dates and checkouts. */
const literal = (clientId: string, repos: { url: string; at: string; cloned?: boolean }[]): Product =>
  ({
    id: `p-${tag()}`,
    clientId,
    status: "active",
    repos: repos.map((r, i) => ({ name: `r${i}`, remoteUrl: r.url, createdAt: r.at, cloned: r.cloned ?? true })),
    archivedRepos: [],
  }) as unknown as Product;

beforeEach(async () => {
  world.app = true;
  world.secret = false;
  world.installs = [];
  world.elsewhere = [];
  world.held = [];
  await db.deleteSetting(MARK).catch(() => {});
  await db.deleteSetting(OPT_IN_SETTING).catch(() => {});
  resetAppMoveForTests();
});
afterEach(() => resetAppMoveForTests());

describe("which client an installation goes to (AFK-9812, plan Verify F2)", () => {
  it("goes to the one client whose products name its owner, and to none where none does", () => {
    const acme = literal("acme", [{ url: "https://github.com/harbour/web", at: "2026-01-01T00:00:00Z" }]);
    expect(holderOf("Harbour", [acme])).toBe("acme");
    expect(holderOf("elsewhere", [acme])).toBeNull();
  });

  it("goes to the client the first-come rule gives a shared owner to, and stays unclaimed where none came first with a checkout", () => {
    const first = literal("acme", [{ url: "https://github.com/harbour/web", at: "2026-01-01T00:00:00Z" }]);
    const later = literal("globex", [{ url: "https://github.com/harbour/api", at: "2026-02-01T00:00:00Z" }]);
    expect(holderOf("harbour", [first, later])).toBe("acme");
    // The first repo was only typed, never cloned: the fence shuts every client out, so the installation stays unclaimed.
    const typed = literal("acme", [{ url: "https://github.com/harbour/web", at: "2026-01-01T00:00:00Z", cloned: false }]);
    expect(holderOf("harbour", [typed, later])).toBeNull();
  });

  it("writes its land uses from the opt-in list, or every repo it reaches where the list is absent, leaving out another client's repo", () => {
    const acme = literal("acme", [
      { url: "https://github.com/harbour/web", at: "2026-01-01T00:00:00Z" },
      { url: "https://github.com/harbour/api", at: "2026-01-01T00:00:00Z" },
    ]);
    const globex = literal("globex", [{ url: "https://github.com/harbour/theirs", at: "2026-03-01T00:00:00Z" }]);
    const inst: Installation = { id: 41, owner: "harbour", selection: "all", repos: ["web", "api", "spare", "theirs"] };
    const listed = planAppMove(inst, [acme, globex], new Set(["harbour/web"]), "afk-fixture")!;
    expect(listed.connection).toMatchObject({ clientId: "acme", tool: "github-app", reach: "harbour", installationId: 41, identity: { kind: "app", name: "afk-fixture" } });
    expect(listed.uses).toEqual([{ id: expect.any(String), productId: acme.id, purpose: "land", scope: "harbour/web" }]);
    const all = planAppMove(inst, [acme, globex], null, "afk-fixture")!;
    expect(all.uses.map((u) => [u.productId, u.scope])).toEqual([
      [acme.id, "harbour/web, harbour/api"],
      // Repos no product names yet serve every product of the client, as before the move; Globex's repo is none of Acme's.
      [null, "harbour/spare"],
    ]);
  });
});

describe("the move, with no person's act", () => {
  it("claims each installation for its client, and a repo that landed as the App before lands as the App after", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `harbour-${tag()}`;
    const shop = await product(acme.id, [
      ["web", `https://github.com/${owner}/web`],
      ["api", `https://github.com/${owner}/api`],
    ]);
    world.installs = [{ id: 7001, owner, selection: "selected", repos: ["web", "api"] }];
    await db.setSetting(OPT_IN_SETTING, JSON.stringify([`${owner}/web`]));
    // Before: the opt-in list landed web as the App, and not api.
    expect(await moveAppInstallations()).toBe(1);
    expect(await githubInstallationClient(7001)).toBe(acme.id);
    const routes = await readAppRoutes(shop);
    const [web, api] = shop.repos;
    expect(recordRoute(web, world.installs, routes)).toBe("app-main");
    expect(recordRoute(api, world.installs, routes)).toBe("own");
    expect(await landReach(web)).toEqual({ owner, repo: "web", installationId: 7001 });
    // The setting stays while the move's build runs, and a second run writes nothing twice.
    expect(await db.getSetting(OPT_IN_SETTING)).toBe(JSON.stringify([`${owner}/web`]));
    expect(await moveAppInstallations()).toBe(0);
    expect((await db.listClientConnections(acme.id)).filter((c) => c.tool === "github-app")).toHaveLength(1);
    // The client's Connections show it, as afk's GitHub App, with what it lands.
    const [view] = (await clientConnectionViews(acme.id)).filter((v) => v.tool === "github-app");
    expect(view).toMatchObject({ name: `${owner} on GitHub`, signIn: "afk's GitHub App", identityLine: "afk-fixture, an app installation", lands: false });
    expect(view.uses.map((u) => u.words)).toEqual(["lands on web"]);
  });

  it("keeps a held repo, a deploy pointer's and the gate's read on the App where the list names other repos (Verify F1)", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `held-${tag()}`;
    const made = await db.createProduct(`Shop ${tag()}`, { clientId: acme.id });
    await db.createProductRepo(made.id, "web", { remoteUrl: `https://github.com/${owner}/web` });
    await db.createProductRepo(made.id, "site", { remoteUrl: `https://github.com/${owner}/site`, autoPush: false });
    const shop = (await db.getProduct(made.id))!;
    world.installs = [{ id: 7011, owner, selection: "all", repos: ["web", "site"] }];
    // The list names web alone: before the deploy, site landed by its own remote, but its Push, a pointer on it and the gate's read went as the App by reach.
    await db.setSetting(OPT_IN_SETTING, JSON.stringify([`${owner}/web`]));
    await moveAppInstallations();
    const site = shop.repos.find((r) => r.name === "site")!;
    expect(recordRoute(site, world.installs, await readAppRoutes(shop))).toBe("own");
    await expect(landReach(site)).rejects.toThrow(/no connection of .* lands/);
    // Through the installation the client now holds, as by the App's reach before.
    expect(await claimReach(site)).toEqual({ owner, repo: "site", installationId: 7011 });
    expect(await heldRouteOf(shop, site)).toBe("app-main");
  });

  it("marks itself run where afk has no App, and claims nothing", async () => {
    world.app = false;
    expect(await moveAppInstallations()).toBe(0);
    expect(await db.getSetting(MARK)).toBeTruthy();
  });
});

describe("the opt-in list goes once a later build runs (AFK-10557)", () => {
  // Each boot's build as the server reads it, so a route's read of the move runs at the same build.
  const boot = (build: string) => {
    vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", build);
    resetAppMoveForTests();
  };
  afterEach(() => vi.unstubAllEnvs());

  it("keeps the list at the move's build, restarts included, and deletes it at the next, with every route as before", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `later-${tag()}`;
    const shop = await product(acme.id, [
      ["web", `https://github.com/${owner}/web`],
      ["api", `https://github.com/${owner}/api`],
    ]);
    // Nobody's: several clients' products name it, and none came first with a checkout, so it stays unclaimed.
    const stray = `stray-${tag()}`;
    const globex = await db.createClient(`Globex ${tag()}`);
    const initech = await db.createClient(`Initech ${tag()}`);
    const typed = await db.createProduct(`Typed ${tag()}`, { clientId: globex.id });
    await db.createProductRepo(typed.id, "a", { remoteUrl: `https://github.com/${stray}/a` });
    await product(initech.id, [["b", `https://github.com/${stray}/b`]]);
    world.installs = [
      { id: 7101, owner, selection: "all", repos: ["web", "api"] },
      { id: 7102, owner: stray, selection: "all", repos: ["a", "b"] },
    ];
    const list = JSON.stringify([`${owner}/web`]);
    await db.setSetting(OPT_IN_SETTING, list);
    boot("build-a");
    expect(await moveAppInstallations()).toBe(1);
    expect(JSON.parse((await db.getSetting(MARK))!)).toMatchObject({ build: "build-a" });
    const routes = async () => {
      const lands = await readAppRoutes((await db.getProduct(shop.id))!);
      return shop.repos.map((r) => recordRoute(r, world.installs, lands));
    };
    const before = await routes();
    expect(before).toEqual(["app-main", "own"]);
    const strayHolder = await githubInstallationClient(7102);
    // A restart at the same build keeps it, for a rollback to the release before.
    boot("build-a");
    expect(await moveAppInstallations()).toBe(0);
    expect(await db.getSetting(OPT_IN_SETTING)).toBe(list);
    // The next build's boot deletes it, and every repo lands as it did.
    boot("build-b");
    expect(await moveAppInstallations()).toBe(0);
    expect(await db.getSetting(OPT_IN_SETTING)).toBeNull();
    expect(await routes()).toEqual(before);
    expect(await landReach(shop.repos[0])).toEqual({ owner, repo: "web", installationId: 7101 });
    // The unclaimed installation stays as the move left it.
    expect(await githubInstallationClient(7102)).toBe(strayHolder);
    // A later build again finds nothing to delete.
    boot("build-c");
    expect(await moveAppInstallations()).toBe(0);
    expect(await db.getSetting(OPT_IN_SETTING)).toBeNull();
  });

  it("reads a mark with no build as an earlier build's, and deletes the list at once", async () => {
    await db.setSetting(MARK, JSON.stringify({ at: "2026-11-26T00:00:00.000Z", moved: 1 }));
    await db.setSetting(OPT_IN_SETTING, "[]");
    boot("build-a");
    expect(await moveAppInstallations()).toBe(0);
    expect(await db.getSetting(OPT_IN_SETTING)).toBeNull();
  });
});

describe("routes through the use, beside the fence (AFK-9812, criterion 3 and 4)", () => {
  it("never reaches a repo another client's product names, though the use names it", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const globex = await db.createClient(`Globex ${tag()}`);
    const owner = `shared-${tag()}`;
    const ours = await product(acme.id, [["web", `https://github.com/${owner}/web`]]);
    world.installs = [{ id: 7002, owner, selection: "all", repos: ["web"] }];
    await moveAppInstallations();
    // Another client names the very repo since: the route is shut, and its words never name that client.
    await product(globex.id, [["web", `https://github.com/${owner}/web`]]);
    const err = await landReach(ours.repos[0]).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/^afk won't reach web through Acme \w+'s connections: another client's product names/);
    expect((err as Error).message).not.toContain("Globex");
  });

  it("refuses a repo no land use of the client names, in the words table's words", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `harbour-${tag()}`;
    const shop = await product(acme.id, [["web", `https://github.com/${owner}/web`]]);
    world.installs = [{ id: 7003, owner, selection: "all", repos: ["web"] }];
    await db.setSetting(OPT_IN_SETTING, "[]");
    await moveAppInstallations();
    await expect(landReach(shop.repos[0])).rejects.toThrow(`no connection of ${acme.name}'s lands https://github.com/${owner}/web`);
  });

  it("reads Reading CI's repos only through an installation the client holds", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `ci-${tag()}`;
    const shop = await product(acme.id, [["web", `https://github.com/${owner}/web`]]);
    world.installs = [{ id: 7004, owner, selection: "all", repos: ["web"] }];
    // No client holds it yet: Reading CI covers nothing.
    await db.setSetting(MARK, "{}");
    expect(await ciRepos(shop.id)).toBeNull();
    await giveInstallation(7004, acme.id);
    expect(await ciRepos(shop.id)).toEqual({ installationId: 7004, repos: [{ owner, repo: "web" }] });
    expect(await clientInstallations(acme.id)).toEqual([{ connectionId: expect.any(String), installationId: 7004, owner }]);
  });
});

describe("Give to a client… and Land through it (AFK-9812, criteria 6 and 7)", () => {
  it("gives an unclaimed installation to a client with no uses, then Land through it writes one repo's land use", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `fieldwork-${tag()}`;
    const shop = await product(acme.id, [["app", `https://github.com/${owner}/field-app`]]);
    world.installs = [{ id: 7005, owner, selection: "selected", repos: ["field-app"] }];
    await db.setSetting(MARK, "{}");
    const given = await giveInstallation(7005, acme.id);
    expect(given).toMatchObject({ clientId: acme.id, tool: "github-app", installationId: 7005, reach: owner });
    expect(await readAppRoutes(shop)).toEqual([]);
    // Given once: a second give is refused.
    await expect(giveInstallation(7005, acme.id)).rejects.toThrow("That installation is a client's already");
    // The client's row lists the repo that still lands by its own remote.
    const landables = await landablesByConnection(acme.id, world.installs);
    expect(landables.get(given.id)).toEqual([{ productId: shop.id, productName: shop.name, productSlug: shop.slug, repo: "app", github: `${owner}/field-app` }]);
    const use = await landThrough(acme.id, given.id, shop.id, "app");
    expect(use).toMatchObject({ purpose: "land", productId: shop.id, scope: `${owner}/field-app` });
    expect(recordRoute(shop.repos[0], world.installs, await readAppRoutes(shop))).toBe("app-main");
    expect((await landablesByConnection(acme.id, world.installs)).get(given.id)).toEqual([]);
    await expect(landThrough(acme.id, given.id, shop.id, "app")).rejects.toThrow(/already lands .* through a connection/);
    // A use stands, so Disconnect gives way to it.
    await expect(disconnectClient(acme.id, given.id)).rejects.toThrow(/lands on field-app through it/);
  });

  it("gives an installation on an owner no product names yet, from GitHub's listing", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `new-${tag()}`;
    world.elsewhere = [{ id: 7006, owner, selection: "all" }];
    await db.setSetting(MARK, "{}");
    expect(await giveInstallation(7006, acme.id)).toMatchObject({ reach: owner, installationId: 7006 });
  });

  it("gives an installation on the owner the server's reading lists, where a fresh reading wouldn't list it (AFK-12686)", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `held-${tag()}`;
    world.held = [{ id: 7031, owner, selection: "selected", repos: ["app"] }];
    await db.setSetting(MARK, "{}");
    expect(await giveInstallation(7031, acme.id)).toMatchObject({ clientId: acme.id, reach: owner, installationId: 7031 });
  });

  it("refuses another client's connection, another client's product and a repo outside the owner, naming no other client (AFK-9808)", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const globex = await db.createClient(`Globex ${tag()}`);
    const owner = `harbour-${tag()}`;
    const ours = await product(acme.id, [
      ["app", `https://github.com/${owner}/app`],
      ["other", `https://github.com/elsewhere-${tag()}/x`],
    ]);
    const theirs = await product(globex.id, [["site", `https://github.com/${owner}-g/site`]]);
    world.installs = [{ id: 7007, owner, selection: "all", repos: ["app"] }];
    await db.setSetting(MARK, "{}");
    const given = await giveInstallation(7007, acme.id);
    await expect(landThrough(globex.id, given.id, theirs.id, "site")).rejects.toThrow("No such installation of afk's GitHub App on this client.");
    await expect(landThrough(acme.id, given.id, theirs.id, "site")).rejects.toThrow("No such product on this client.");
    await expect(landThrough(acme.id, given.id, ours.id, "other")).rejects.toThrow(`isn't under ${owner}`);
    // The rulesets script's opt-in writes the same use (AFK-9778's answer).
    expect(await optInThroughUses([`${owner}/app`])).toEqual([`${owner}/app`]);
    expect(await optInThroughUses([`${owner}/app`])).toEqual([]);
  });

  it("carries a land use with an accepted remote move, by name, and drops it where the remote leaves the owner (AFK-1045)", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `move-${tag()}`;
    const shop = await product(acme.id, [["app", `https://github.com/${owner}/app`]]);
    world.installs = [{ id: 7008, owner, selection: "all", repos: ["app", "app-2"] }];
    await db.setSetting(OPT_IN_SETTING, JSON.stringify([`${owner}/app`]));
    await moveAppInstallations();
    expect(await carryLandUses(shop.id, `https://github.com/${owner}/app`, `https://github.com/${owner}/app-2`)).toEqual({ from: `${owner}/app`, to: `${owner}/app-2` });
    expect((await readAppRoutes(shop)).flatMap((r) => r.repos)).toEqual(["app-2"]);
    expect(await carryLandUses(shop.id, `https://github.com/${owner}/app-2`, "https://gitlab.com/x/app")).toEqual({ from: `${owner}/app-2`, to: null });
  });
});

describe("a publish target's use of an installation (AFK-12418)", () => {
  const spec = (to: string) => ({ kind: "publish" as const, repo: "app", to, branch: "main" });
  const uses = async (clientId: string) => (await db.listUses(clientId)).filter((u) => u.purpose === "deliver").map((u) => [u.scope, u.connectionId]);

  it("gives the installation on its owner a use the row words as publishing, which Disconnect gives way to, and which goes with the target", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `releases-${tag()}`;
    const id = 7201;
    const shop = await product(acme.id, [["app", `https://github.com/${owner}/app`]]);
    // Declared before the installation is given: the give writes the use.
    await deliveries.putDeliveryTarget(shop.id, "public-repo", spec(`${owner}/app`));
    expect(await uses(acme.id)).toEqual([]);
    world.installs = [{ id, owner, selection: "selected", repos: ["app"] }];
    await db.setSetting(MARK, "{}");
    const given = await giveInstallation(id, acme.id);
    expect(await uses(acme.id)).toEqual([["public-repo", given.id]]);
    const row = (await clientConnectionViews(acme.id)).find((v) => v.id === given.id)!;
    expect(row.uses.map((u) => `${u.productName} ${u.words}`)).toEqual([`${shop.name} publishes to ${owner}/app`]);
    await expect(disconnectClient(acme.id, given.id)).rejects.toThrow(`${shop.name} publishes to ${owner}/app through it. Remove that target before you disconnect this one.`);
    // Moved to the stand-in, which no connection reaches, the use goes; back on the owner, it comes back.
    await deliveries.putDeliveryTarget(shop.id, "public-repo", spec(`stub://${owner}/app`));
    expect(await uses(acme.id)).toEqual([]);
    await deliveries.putDeliveryTarget(shop.id, "public-repo", spec(`${owner}/app`));
    expect(await uses(acme.id)).toEqual([["public-repo", given.id]]);
    await deliveries.removeDeliveryTarget(shop.id, "public-repo");
    expect(await uses(acme.id)).toEqual([]);
  });

  it("names no installation on another owner", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `elsewhere-${tag()}`;
    const shop = await product(acme.id, [["app", `https://github.com/${owner}/app`]]);
    world.installs = [{ id: 7202, owner, selection: "selected", repos: ["app"] }];
    await db.setSetting(MARK, "{}");
    await giveInstallation(7202, acme.id);
    await deliveries.putDeliveryTarget(shop.id, "public-repo", spec(`other-${tag()}/app`));
    expect(await uses(acme.id)).toEqual([]);
  });
});

describe("a client's Admin claiming an installation (AFK-9808's term 3)", () => {
  it("refuses an installation another client holds, without naming that client, at a check and at a write", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const globex = await db.createClient(`Globex ${tag()}`);
    const owner = `held-${tag()}`;
    world.elsewhere = [{ id: 7009, owner, selection: "all" }];
    await db.setSetting(MARK, "{}");
    await giveInstallation(7009, acme.id);
    const ctx = { tool: "github-app" as const, place: owner, reach: owner, credential: { installationId: "7009", owner }, clientId: globex.id };
    // Only what afk kept for the very connection passes as bound: a request naming the installation is refused, here where the App can't check who installs it with the words that send the client to All clients.
    await expect(githubAppAdapter.bind!(ctx, { clientId: globex.id, personId: null, consume: false })).rejects.toThrow(/was made before afk could check who installs it/);
    const held = githubAppAdapter.bind!(ctx, { clientId: globex.id, personId: null, consume: true, held: true });
    await expect(held).rejects.toThrow(HELD_ELSEWHERE);
    expect(HELD_ELSEWHERE).not.toContain(acme.name);
  });
});

describe("GitHub's checked flow for afk's GitHub App (AFK-9812)", () => {
  afterEach(() => setGitHubFetchForTests(null));

  /** GitHub as the installing person reaches it: one installation of afk's App, on `owner`. */
  function personGitHub(owner: string, id: number) {
    setGitHubFetchForTests((async (input: string) => {
      const url = new URL(String(input));
      const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status });
      if (url.pathname === "/login/oauth/access_token") return json({ access_token: "ghu_fixture" });
      if (url.pathname === "/user/installations") return json({ installations: [{ id, account: { login: owner } }] });
      if (url.pathname === `/user/installations/${id}/repositories`) return json({ repositories: [{ full_name: `${owner}/app` }] });
      if (url.pathname === `/app/installations/${id}`) return json({ id, account: { login: owner } });
      return json({}, 204);
    }) as unknown as typeof fetch);
  }

  it("binds an installation for the client whose Admin installed it, and never fills a binding issued for the other App", async () => {
    world.secret = true;
    const acme = await db.createClient(`Acme ${tag()}`);
    const globex = await db.createClient(`Globex ${tag()}`);
    const owner = `checked-${tag()}`;
    personGitHub(owner, 7010);
    const start = await startBinding({ clientId: acme.id, personId: null, place: owner, app: "landing" });
    expect(start.installUrl).toBe(`https://github.com/apps/afk-fixture/installations/new?state=${start.state}`);
    // The reader App's callback never fills it.
    await expect(completeBinding({ state: start.state, code: "c", installationId: "7010", personId: null })).rejects.toThrow(/didn't come from an Install button/);
    expect(await completeBinding({ state: start.state, code: "c", installationId: "7010", personId: null, app: "landing" })).toEqual({ owner, repos: 1 });
    const ctx = { tool: "github-app" as const, place: owner, reach: owner, credential: { binding: start.state }, clientId: acme.id };
    expect(await githubAppAdapter.bind!(ctx, { clientId: acme.id, personId: null, consume: true })).toEqual({ installationId: "7010", owner });
    expect(await githubInstallationClient(7010)).toBe(acme.id);
    // Another client's Admin installing on the same owner reaches the same installation, and is refused without naming Acme.
    const again = await startBinding({ clientId: globex.id, personId: null, place: owner, app: "landing" });
    await completeBinding({ state: again.state, code: "c", installationId: "7010", personId: null, app: "landing" });
    const theirs = { ...ctx, credential: { binding: again.state }, clientId: globex.id };
    await expect(githubAppAdapter.bind!(theirs, { clientId: globex.id, personId: null, consume: true })).rejects.toThrow(HELD_ELSEWHERE);
  });

  it("never lets one App's binding bind the other App's connection, and leaves it untaken (Verify F3)", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    const owner = `split-${tag()}`;
    const landing = `landing-${tag()}`;
    const reader = `reader-${tag()}`;
    await newGitHubBinding({ state: landing, clientId: acme.id, personId: null, owner, app: "landing" });
    await fillGitHubBinding(landing, 7020, [`${owner}/app`]);
    await newGitHubBinding({ state: reader, clientId: acme.id, personId: null, owner, app: "reader" });
    await fillGitHubBinding(reader, 7021, [`${owner}/app`]);
    const as = (state: string) => ({ tool: "github" as const, place: `${owner}/app`, reach: owner, credential: { binding: state }, clientId: acme.id });
    for (const consume of [false, true]) {
      await expect(githubCode.bind!(as(landing), { clientId: acme.id, personId: null, consume })).rejects.toThrow(/reader App isn't installed from this row yet/);
      await expect(githubAppAdapter.bind!({ ...as(reader), tool: "github-app" }, { clientId: acme.id, personId: null, consume })).rejects.toThrow(/GitHub App isn't installed from this row yet/);
    }
    // Neither was taken, so each App's own Connect still finds its binding.
    expect(await getGitHubBinding(landing)).toMatchObject({ app: "landing", installationId: 7020 });
    expect(await getGitHubBinding(reader)).toMatchObject({ app: "reader", installationId: 7021 });
    expect(await githubInstallationClient(7020)).toBeNull();
  });

  it("refuses to start where the App can't run the flow, sending the client to All clients", async () => {
    const acme = await db.createClient(`Acme ${tag()}`);
    await expect(startBinding({ clientId: acme.id, personId: null, place: "harbour", app: "landing" })).rejects.toThrow(/an Admin at All clients gives each installation to a client/);
  });
});
