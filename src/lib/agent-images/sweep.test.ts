import { afterEach, describe, expect, it, vi } from "vitest";

const built = vi.hoisted(() => ({ toolchain: vi.fn(async () => {}), release: vi.fn(async () => {}) }));
vi.mock("../cells/toolchains", () => ({ cellOfProduct: async () => "cell-1", buildInCell: built.toolchain }));
vi.mock("../cells/release", () => ({ releaseAfterLanding: built.release }));

import type { Product, ProductRepo } from "../domain/products";
import { afterLanding } from "./sweep";

const product = (slug: string) => ({ slug }) as Product;
const repo = (name: string, toolchain = false) => ({ name, toolchain }) as ProductRepo;

describe("what a landing builds (AFK-641)", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("on a hub, builds a toolchain repo's toolchain in its cell and hands the landing to the release train", async () => {
    vi.stubEnv("AFK_HUB", "1");
    afterLanding(product("shop"), repo("app", true), "def456");
    await vi.waitFor(() => expect(built.release).toHaveBeenCalledTimes(1));
    expect(built.toolchain).toHaveBeenCalledTimes(1);
  });

  it("builds nothing off a hub (AFK-2282)", async () => {
    afterLanding(product("afk"), repo("afk"), "abc123");
    afterLanding(product("shop"), repo("app", true), "def456");
    await new Promise((r) => setTimeout(r, 20));
    expect(built.toolchain).not.toHaveBeenCalled();
    expect(built.release).not.toHaveBeenCalled();
  });
});
