import { beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../log";
import type { Product } from "../domain/products";
import type { ProductEnvironment } from "../domain/releases";

/** A Do's own environment outlives a failed read of its todo. */
const world = vi.hoisted(() => ({
  products: [] as Product[],
  rows: new Map<string, Partial<ProductEnvironment>[]>(),
  removed: [] as string[],
  todo: null as (() => Promise<unknown>) | null,
}));

vi.mock("../store/bound/environments", () => ({
  listEnvironments: async (id: string) => world.rows.get(id) ?? [],
  getEnvironment: async (id: string, name: string) => (world.rows.get(id) ?? []).find((r) => r.name === name) ?? null,
}));
vi.mock("../store/bound/products", () => ({
  listProducts: async () => world.products,
  getTodo: async () => (world.todo ? world.todo() : null),
}));
vi.mock("./declared", () => ({ environmentUrl: async () => "" }));
vi.mock("./deploy", () => ({
  deployEnvironment: vi.fn(),
  environmentsEnabled: () => true,
  gitDirOf: () => "",
  removeEnvironmentNow: async (p: Product, env: string) => {
    world.removed.push(`${p.slug}/${env}`);
  },
}));
vi.mock("../mac-service/env-agent", () => ({ closeEnvironmentAgents: async () => 0 }));
vi.mock("./place", () => ({ placeOfClientNow: async () => ({ kind: "mac" }) }));

const { sweepOwnEnvironments } = await import("./own");

function product(id: string): Product {
  const p = { id, slug: id, name: id, repos: [{ name: "app", cloned: true, localPath: "/x" }] } as unknown as Product;
  world.products.push(p);
  return p;
}

const rows = (...names: string[]) => names.map((name) => ({ name, state: "deployed" }) as Partial<ProductEnvironment>);

beforeEach(() => {
  world.products = [];
  world.rows.clear();
  world.removed = [];
  world.todo = null;
});

describe("sweeping Dos' own environments", () => {
  it("keeps a Do's environment while its todo can't be read, and tears it down once the todo reads closed", async () => {
    product("shop");
    world.rows.set("shop", rows("do-shop-12"));
    world.todo = async () => {
      throw new Error("the store is down");
    };
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const logged = vi.spyOn(log, "info").mockImplementation(() => {});
    await sweepOwnEnvironments();
    expect(world.removed).toEqual([]);
    expect(warn).toHaveBeenCalledWith("environments", expect.stringContaining("do-shop-12 kept, since its todo couldn't be read: the store is down"));
    world.todo = async () => ({ state: "closed", onActivityAt: null });
    await sweepOwnEnvironments();
    expect(world.removed).toEqual(["shop/do-shop-12"]);
    warn.mockRestore();
    logged.mockRestore();
  });
});
