import { describe, expect, it } from "vitest";
import { Agent, readConfig, type Kube } from "./agent.mts";

// What a Do's environment builds never reaches `release/` (AFK-4395, decision
// 11 of AFK-4352's plan): the agent picks every `env-build` push ref itself,
// under the product's `env-` path, whatever the hub names its images, so a
// copy that takes a release's runner by digest pulls `release/` read-only and
// nothing a branch builds is ever named there.

describe("an environment's build pushes only under its product's env- path (AFK-4395)", () => {
  const cfg = readConfig({
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: "zot.fixture.example.test",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  });
  const client = { id: "c1", slug: "c1", name: "C1" };

  const cell = () => {
    const agent = new Agent(cfg, { get: async () => ({}), list: async () => [] } as unknown as Kube);
    agent.served.set(client.id, client as never);
    agent.unpackTree = async () => {};
    agent.inBuildKit = (async (_w: unknown, _p: unknown, fn: () => Promise<unknown>) => fn()) as never;
    agent.call = (async () => {}) as never;
    const pushed: string[] = [];
    agent.buildctl = (async (_dir: string, _image: unknown, ref: string) => (pushed.push(ref), { digest: `sha256:${"c".repeat(64)}`, output: "built" })) as never;
    return { agent, pushed };
  };
  const image = (name: string) => ({ name, dockerfile: `images/${name}/Dockerfile`, context: ".", target: null, args: {} });
  const sha = "a".repeat(40);

  it("names a copy's hub, runner and default, and an image called release, under products/<slug>/env-", async () => {
    const { agent, pushed } = cell();
    const got = await agent.envBuild({ clientId: client.id, product: "afk", env: "do-copy-aaaaaaa-96da", sha, tree: "t".repeat(20), images: ["hub", "runner", "default", "release"].map(image) } as never, "task-1");
    expect(pushed).toEqual(["hub", "runner", "default", "release"].map((n) => `zot.fixture.example.test/products/afk/env-${n}:${sha}`));
    for (const i of Object.values(got.images)) expect(i.repository).not.toMatch(/\/release\//);
  });

  it("refuses a name that would leave the env- path, building nothing", async () => {
    for (const name of ["../release/hub", "release/hub", "/release/runner", "x/../../release/default"]) {
      const { agent, pushed } = cell();
      await expect(agent.envBuild({ clientId: client.id, product: "afk", env: "do-copy-aaaaaaa-96da", sha, tree: "t".repeat(20), images: [image(name)] } as never, "task-1"), name).rejects.toThrow(/not an image name/);
      expect(pushed).toEqual([]);
    }
  });
});
