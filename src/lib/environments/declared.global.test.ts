import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The declaration's cache and its in-flight reads are one per process
 * (AFK-14206, Verification standard 2.15). Next loads `declared.ts` once per
 * bundle: the clocks' in instrumentation, and each route's. Loading it twice
 * under `vi.resetModules` makes those two copies; a miss in each shares one
 * stat and one read, and a hit in one is a hit in the other. Its own file,
 * because it resets the module registry.
 */
const calls = vi.hoisted(() => ({ stat: 0, readFile: 0 }));
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const stat = (async (...args: Parameters<typeof real.stat>) => (calls.stat++, real.stat(...args))) as typeof real.stat;
  const readFile = (async (...args: Parameters<typeof real.readFile>) => (calls.readFile++, real.readFile(...args))) as typeof real.readFile;
  return { ...real, default: { ...real, stat, readFile }, stat, readFile };
});

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const clocks = await import("./declared");
  vi.resetModules();
  const route = await import("./declared");
  expect(route.declaredEnvironment).not.toBe(clocks.declaredEnvironment);
  return { clocks, route };
}

describe("the environment declaration, across bundles", () => {
  it("is read once for both copies, and kept for both", async () => {
    const { mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const localPath = mkdtempSync(path.join(tmpdir(), "afk-declared-two-"));
    mkdirSync(path.join(localPath, ".afk"));
    writeFileSync(path.join(localPath, ".afk/environment.yaml"), "manifests: deploy/\n");
    const product = { repos: [{ id: "r1", name: "app", localPath, cloned: true }] } as never;
    const { clocks, route } = await twoCopies();
    const before = { ...calls };
    const [a, b] = await Promise.all([clocks.declaredEnvironment(product), route.declaredEnvironment(product)]);
    expect(a?.spec?.kind).toBe("cluster");
    expect(b?.spec).toEqual(a?.spec);
    expect(calls).toEqual({ stat: before.stat + 1, readFile: before.readFile + 1 });
    expect((await route.declaredEnvironment(product))?.spec?.kind).toBe("cluster");
    expect(calls).toEqual({ stat: before.stat + 2, readFile: before.readFile + 1 });
  });
});
