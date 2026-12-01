import { describe, expect, it } from "vitest";
import { countStatements } from "./connection";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";
import type { EnvironmentInstall } from "../domain/releases";

/**
 * What an environment's deploys asked its cell to install (AFK-11168): a
 * deploy adds its set before the ask and settles it once the install
 * returns, dropping the sets added before its own and keeping those added
 * after; a re-aim keeps the record unless the caller says it starts afresh.
 */
describe("an environment's installs", () => {
  const set = (deploy: string, sha: string, digest = "1"): EnvironmentInstall => ({ deploy, sha, release: `r-${sha}`, images: { default: `z/release/default@sha256:${digest.repeat(64)}` } });

  async function row() {
    const store = storeOver(openConnection(TEST_DB));
    const client = await store.createClient(`Installs ${Math.random().toString(36).slice(2)}`);
    const product = await store.createProduct("Widget", { clientId: client.id });
    const env = await store.startEnvironmentDeploy(product.id, "do-copy-aaaaaaa-0001", { namespace: "ns", sha: "aaa", requestedBy: "session:s1" });
    const installs = async () => (await store.getEnvironment(product.id, env.name))!.installs;
    return { store, product, env, installs };
  }

  it("settles a deploy's set in place of those added before it, keeping those added after it, in either order", async () => {
    const { store, env, installs } = await row();
    expect(await installs()).toEqual([]);
    await store.addEnvironmentInstall(env.id, set("a", "aaa"));
    await store.addEnvironmentInstall(env.id, set("b", "bbb"));
    // The same deploy adding again takes its own place, last.
    await store.addEnvironmentInstall(env.id, set("a", "aaa", "2"));
    expect((await installs())!.map((s) => s.deploy)).toEqual(["b", "a"]);
    await store.settleEnvironmentInstall(env.id, set("b", "bbb", "3"));
    expect(await installs()).toEqual([set("b", "bbb", "3"), set("a", "aaa", "2")]);
    await store.settleEnvironmentInstall(env.id, set("a", "aaa", "4"));
    expect(await installs()).toEqual([set("a", "aaa", "4")]);

    // The other order: the later deploy settles first, then the earlier one, whose set is gone, keeps what it finds.
    await store.addEnvironmentInstall(env.id, set("c", "ccc"));
    await store.addEnvironmentInstall(env.id, set("d", "ddd"));
    await store.settleEnvironmentInstall(env.id, set("d", "ddd"));
    expect(await installs()).toEqual([set("d", "ddd")]);
    await store.settleEnvironmentInstall(env.id, set("c", "ccc"));
    expect(await installs()).toEqual([set("c", "ccc"), set("d", "ddd")]);
  });

  it("reads and writes the record inside one transaction, each write", async () => {
    const { store, env } = await row();
    for (const write of [() => store.addEnvironmentInstall(env.id, set("e", "eee")), () => store.settleEnvironmentInstall(env.id, set("e", "eee"))]) {
      const { statements } = await countStatements(write);
      const begin = statements.findIndex((t) => /^BEGIN$|^SAVEPOINT/.test(t));
      const read = statements.findIndex((t) => /^SELECT installs FROM environments/.test(t));
      const written = statements.findIndex((t) => /^UPDATE environments SET installs/.test(t));
      expect(statements.some((t) => /pg_advisory_xact_lock/.test(t))).toBe(true);
      expect(begin).toBeGreaterThanOrEqual(0);
      expect(begin).toBeLessThan(read);
      expect(read).toBeLessThan(written);
    }
  });

  it("keeps the record across a re-aim, a redeploy and an interrupt at boot, and starts it afresh where the caller says so", async () => {
    const { store, product, env, installs } = await row();
    await store.addEnvironmentInstall(env.id, set("f", "aaa"));
    await store.updateEnvironment(env.id, { state: "failed", output: "✗ the build failed" });
    await store.startEnvironmentDeploy(product.id, env.name, { namespace: "ns", sha: "bbb", requestedBy: "session:s1", afresh: () => false });
    await store.updateEnvironment(env.id, { state: "deployed" });
    await store.redeployEnvironment(env.id, "bbb");
    await store.interruptEnvironmentDeploys();
    expect(await installs()).toEqual([set("f", "aaa")]);
    let seen = null as string | null;
    await store.startEnvironmentDeploy(product.id, env.name, {
      namespace: "ns",
      sha: "ccc",
      requestedBy: "session:s1",
      afresh: (prior) => {
        seen = prior.state;
        return true;
      },
    });
    expect(seen).toBe("interrupted");
    expect(await installs()).toEqual([]);
  });
});
