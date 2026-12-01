import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Product, ProductRepo } from "../domain/products";
import { runsRelease } from "./deploy";
import { parseEnvironmentSpec, type ClusterSpec } from "./spec";

describe("a copy of afk running its release's images (AFK-1842, AFK-4392)", () => {
  const hub = process.env.AFK_HUB;
  afterEach(() => {
    if (hub === undefined) delete process.env.AFK_HUB;
    else process.env.AFK_HUB = hub;
  });
  const afk = { slug: "afk" } as Product;
  const repo = { name: "afk" } as ProductRepo;
  const spec = parseEnvironmentSpec(readFileSync(path.resolve(__dirname, "../../../.afk/environment.yaml"), "utf8")) as ClusterSpec;
  const copy = "do-copy-0123456-abcd";

  it("is a copy of afk's own on a hub, whose declared images the release all builds, and never integration", () => {
    process.env.AFK_HUB = "1";
    expect(spec.kind).toBe("cluster");
    expect(runsRelease(afk, repo, copy, spec)).toBe(true);
    expect(runsRelease(afk, repo, "integration", spec)).toBe(false);
    expect(runsRelease(afk, repo, "do-afk-12", spec)).toBe(false);
    expect(runsRelease({ slug: "fixture" } as Product, repo, copy, spec)).toBe(false);
    expect(runsRelease(afk, { name: "afk-deploy" } as ProductRepo, copy, spec)).toBe(false);
    expect(runsRelease(afk, repo, copy, { ...spec, images: [...spec.images, { ...spec.images[0], name: "extra" }] })).toBe(false);
    delete process.env.AFK_HUB;
    expect(runsRelease(afk, repo, copy, spec)).toBe(false);
  });
});
