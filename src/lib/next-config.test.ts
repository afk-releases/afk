import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * AFK-13095: a webpack build keeps no persistent cache, whose generations
 * Next holds in memory until the build ends, while a Turbopack build, which
 * never calls the `webpack` function, still builds from a plain `next build`.
 * AFK-13158: nor does the hub image's Turbopack build, through
 * AFK_BUILD_CACHE=0, while a build in a kept tree, as serve.sh's is, still
 * reads Turbopack's filesystem cache back.
 * Read as text, as capped-body.test.ts reads it: importing the config walks
 * the runner's imports, which no test here reads.
 */

const config = readFileSync(join(__dirname, "..", "..", "next.config.ts"), "utf8");
const hubImage = readFileSync(join(__dirname, "..", "..", "images", "hub", "Dockerfile"), "utf8");

describe("next.config.ts's webpack", () => {
  it("drops the persistent cache from a production build alone", () => {
    expect(config).toMatch(/\n  webpack: \(config, \{ dev \}\) => \{\n    if \(!dev\) config\.cache = false;\n    return config;\n  \},\n/);
  });

  it("keeps each compiler in a build worker of its own", () => {
    // Next turns the worker off by default once a `webpack` function is set.
    expect(config).toMatch(/\n  experimental: \{\n(?:    \/\/.*\n)*    webpackBuildWorker: true,\n/);
  });

  it("names a Turbopack config beside it, which a plain `next build` refuses to build without", () => {
    expect(config).toMatch(/\n  turbopack: \{\},\n/);
  });
});

describe("next.config.ts's Turbopack", () => {
  it("drops the filesystem cache from a build where AFK_BUILD_CACHE=0 says so", () => {
    expect(config).toMatch(/\n  experimental: \{\n(?:    .*\n)*?    turbopackFileSystemCacheForBuild: process\.env\.AFK_BUILD_CACHE !== "0",\n/);
  });

  it("is told so by the hub image's build alone", () => {
    expect(hubImage).toMatch(/^RUN .*AFK_BUILD_CACHE=0 .*build-memory\.mjs pnpm build$/m);
    for (const f of ["scripts/serve.sh", "e2e/serve.sh", "package.json"]) {
      expect(readFileSync(join(__dirname, "..", "..", f), "utf8")).not.toContain("AFK_BUILD_CACHE");
    }
  });
});
