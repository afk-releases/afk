import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductRepo } from "../domain/products";
import type { HostRoute } from "../git-hosts";
import type { Product } from "../domain/products";
import type { Installation } from "../git-of-record";

/**
 * push_main takes its route from recordRoute, as the briefing and the
 * lander do (AFK-2635): the App where it lands the repo, else the client's
 * git connection whose land use names it (AFK-9811), neither where another
 * client's product names it. The store, the App and the routes are stood in
 * for; recordRoute, hostOf and anotherClientNames are the real ones.
 */
const world = vi.hoisted(() => ({
  repo: null as unknown as ProductRepo,
  optIn: null as string | null,
  app: null as { appId: number } | null,
  installs: [] as Installation[],
  /** The land uses of the client's installations of afk's App (AFK-9812). */
  apps: [] as { installationId: number; owner: string; repos: string[] }[],
  hosts: [] as HostRoute[],
  others: [] as Product[],
  pushed: [] as string[],
}));

vi.mock("../store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/products")>()),
  getProduct: async () => ({ id: "p", clientId: "acme", repos: [world.repo], archivedRepos: [] }),
  listProducts: async () => [{ id: "p", clientId: "acme", repos: [world.repo], archivedRepos: [] }, ...world.others],
}));
vi.mock("../store/bound/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/settings")>()),
  getSetting: async () => world.optIn,
}));
vi.mock("../git-of-record", async (actual) => ({
  ...((await actual()) as object),
  readAppReady: async () => world.app,
  installations: async () => world.installs,
}));
vi.mock("../connections/app-routes", async (actual) => ({
  ...((await actual()) as object),
  readAppRoutes: async () => world.apps,
  pushMainThroughApp: async () => (world.pushed.push("app"), { via: "app" }),
}));
vi.mock("../connections/land-routes", async (actual) => ({
  ...((await actual()) as object),
  readLandRoutes: async () => world.hosts,
  pushMainThroughConnection: async () => (world.pushed.push("host"), { via: "host" }),
}));

const { gitOfRecordTools } = await import("./git-of-record");
const pushMain = (repo: string) => (gitOfRecordTools({ productId: "p", sessionId: "s" })[0].run as (a: { repo: string }) => Promise<string>)({ repo });

const repo = (over: Partial<ProductRepo> = {}) => ({ name: "shop", remoteUrl: "git@github.com:acme/shop.git", autoPush: true, lander: false, localPath: "/nowhere", ...over }) as ProductRepo;
const entry: HostRoute = {
  id: "h",
  connectionId: "k",
  clientId: "acme",
  clientName: "Acme",
  name: "github.com",
  purpose: "land",
  productId: "p",
  host: "github.com",
  repos: ["acme/shop"],
  kind: "deploy-key",
  credentialRef: "unused",
  pin: "github.com ssh-ed25519 AAAA",
};

afterEach(() => {
  Object.assign(world, { optIn: null, app: null, installs: [], apps: [], hosts: [], others: [], pushed: [] });
});

describe("push_main's route", () => {
  it("pushes GitHub without an App through the client's connection, though opt-in is unset", async () => {
    world.repo = repo();
    world.hosts = [entry];
    expect(JSON.parse(await pushMain("shop"))).toEqual({ via: "host" });
    expect(world.pushed).toEqual(["host"]);
  });

  it("still goes by the App where a land use of the client's installation names the repo, connection or not (AFK-9812)", async () => {
    world.repo = repo();
    world.hosts = [entry];
    world.app = { appId: 1 };
    world.installs = [{ id: 1, owner: "acme", selection: "all", repos: ["shop"] }];
    // The installation reaches it, but no land use names it: the connection lands it.
    expect(JSON.parse(await pushMain("shop"))).toEqual({ via: "host" });
    world.apps = [{ installationId: 1, owner: "acme", repos: ["shop"] }];
    expect(JSON.parse(await pushMain("shop"))).toEqual({ via: "app" });
    expect(world.pushed).toEqual(["host", "app"]);
  });

  it("refuses a repo neither reaches, and one with auto-push off or on the lander", async () => {
    world.repo = repo();
    await expect(pushMain("shop")).rejects.toThrow(/does not land through afk's App or a connection of the product's client/);
    world.hosts = [entry];
    world.repo = repo({ autoPush: false });
    await expect(pushMain("shop")).rejects.toThrow(/has auto-push off/);
    world.repo = repo({ lander: true });
    await expect(pushMain("shop")).rejects.toThrow(/lands through the lander/);
    expect(world.pushed).toEqual([]);
  });

  it("never pushes through the connection where another client's product names the repo (AFK-9808's term 7)", async () => {
    world.repo = repo();
    world.hosts = [entry];
    world.others = [{ id: "q", clientId: "globex", repos: [{ name: "shop", remoteUrl: "https://github.com/acme/shop", createdAt: "2026-01-01T00:00:00.000Z" }], archivedRepos: [] } as unknown as Product];
    await expect(pushMain("shop")).rejects.toThrow(/does not land through afk's App or a connection of the product's client/);
    expect(world.pushed).toEqual([]);
  });
});
