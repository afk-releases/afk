import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "../domain/products";
import type { ProductEnvironment } from "../domain/releases";

const row = vi.hoisted(() => ({ current: null as Partial<ProductEnvironment> | null }));
const world = vi.hoisted(() => ({ products: [] as Product[], removed: [] as string[], deployed: [] as string[] }));
vi.mock("../store/bound/environments", () => ({
  getEnvironment: async () => row.current,
  listEnvironments: async () => [],
}));
vi.mock("../store/bound/products", () => ({
  listProducts: async () => world.products,
  listProductsForClient: async () => [],
}));
vi.mock("./declared", () => ({ declaredEnvironment: async () => ({ repo: { name: "app" }, spec: { kind: "cluster" } }) }));
vi.mock("./place", () => ({ refreshPlaces: async () => {} }));
vi.mock("./deploy", () => ({
  deployEnvironment: async (p: Product, env: string) => (world.deployed.push(`${p.id}/${env}`), {}),
  removeEnvironmentNow: async (p: Product, env: string) => void world.removed.push(`${p.id}/${env}`),
}));
vi.mock("../cells/coordinator", () => ({ onClientMoved: () => {} }));

const { integrationRetired, hubEnvironmentsClock } = await import("./hub");
const product = { id: "p1", clientId: "c1", slug: "p1" } as Product;

describe("no product keeps an integration (AFK-5519, AFK-10070)", () => {
  beforeEach(() => {
    row.current = null;
    world.products = [product];
    world.removed = [];
    world.deployed = [];
  });

  it("takes down one still standing, whatever its file says, and nothing where none stands", async () => {
    row.current = { state: "deployed", sha: "b".repeat(40), holder: null };
    expect(await integrationRetired(product)).toBe(true);
    row.current = null;
    expect(await integrationRetired(product)).toBe(false);
  });

  it("leaves one standing while its holder holds it", async () => {
    row.current = { state: "deployed", sha: "b".repeat(40), holder: "todo:AFK-10395" };
    expect(await integrationRetired(product)).toBe(false);
  });

  it("on its tick removes an unheld one and deploys none, however far behind main it is", async () => {
    row.current = { state: "interrupted", sha: "b".repeat(40), holder: null };
    await hubEnvironmentsClock.tick!(new Date());
    expect(world.removed).toEqual(["p1/integration"]);
    expect(world.deployed).toEqual([]);
    world.removed = [];
    row.current = { state: "deployed", sha: "b".repeat(40), holder: "todo:AFK-10395" };
    await hubEnvironmentsClock.tick!(new Date());
    expect(world.removed).toEqual([]);
    expect(world.deployed).toEqual([]);
  });
});
