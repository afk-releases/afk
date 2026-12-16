import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The build secrets' key is read once per process (AFK-14254, Verification
 * standard 2.15). The routes and clocks that deliver are bundled apart, each
 * with its own copy of `secrets.ts`; loading it twice under `vi.resetModules`
 * makes two, and both answer from the one read kept on globalThis. Its own
 * file, because it resets the module registry.
 */
const reads = vi.hoisted(() => ({ key: 0 }));

vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const readFile = ((file: Parameters<typeof real.readFile>[0], ...rest: unknown[]) => {
    if (String(file).endsWith("build-secret-hmac.key")) reads.key++;
    return (real.readFile as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof real.readFile;
  return { ...real, default: { ...real, readFile }, readFile };
});

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const sweep = await import("./secrets");
  vi.resetModules();
  const route = await import("./secrets");
  expect(route.deliveryBuildArg).not.toBe(sweep.deliveryBuildArg);
  return { sweep, route };
}

describe("the build secrets' key, across bundles (AFK-14254)", () => {
  it("is read once, whichever copy asks, and both copies answer alike", async () => {
    delete (globalThis as { __afkBuildSecretKey?: unknown }).__afkBuildSecretKey;
    const { sweep, route } = await twoCopies();
    const secrets = { token: { ref: "openbao:delivery/x/token", value: "s3cret" } };
    const first = await sweep.deliveryBuildArg("stg", secrets);
    expect(await route.deliveryBuildArg("stg", secrets)).toBe(first);
    expect(reads.key).toBe(1);
  });
});
