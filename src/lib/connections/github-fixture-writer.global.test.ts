import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";

/**
 * The fixture writer App's kept reading of its installation is one per
 * process (AFK-9602, Verification standard 2.15). Next loads
 * `github-fixture-writer.ts` once per bundle: the egress sweep's, the lease
 * tool's and Settings' route. Loading it twice under `vi.resetModules` makes
 * two such copies; both read one kept reading and share one read in flight,
 * so GitHub is asked once. Its own file, because it resets the module registry.
 */
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const app = { appId: 41, slug: "s", name: "n", htmlUrl: "https://github.com/apps/n", owner: "acme-fixtures", pem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(), createdAt: "" };

afterEach(async () => {
  (await import("./github-reader")).setGitHubFetchForTests(null);
  vi.resetModules();
});

describe("the fixture writer App's installation reading, across bundles", () => {
  it("is read once from GitHub, whichever copy asks, in flight or kept", async () => {
    vi.resetModules();
    const sweep = await import("./github-fixture-writer");
    vi.resetModules();
    const route = await import("./github-fixture-writer");
    expect(route.fixtureWriterInstall).not.toBe(sweep.fixtureWriterInstall);
    sweep.forgetFixtureWriterReading();
    let asked = 0;
    // The reader's fake is on globalThis too, so either copy's GitHub is this one.
    (await import("./github-reader")).setGitHubFetchForTests((async () => {
      asked++;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify([{ id: 3, account: { login: "acme-fixtures" } }]), { status: 200 });
    }) as unknown as typeof fetch);
    const [a, b] = await Promise.all([sweep.fixtureWriterInstall(app), route.fixtureWriterInstall(app)]);
    expect(a.installed).toEqual({ id: 3, account: "acme-fixtures" });
    expect(b).toBe(a);
    expect((await route.fixtureWriterInstall(app)).installed?.id).toBe(3);
    expect(asked).toBe(1);
    route.forgetFixtureWriterReading();
    await sweep.fixtureWriterInstall(app);
    expect(asked).toBe(2);
  });
});
