import { describe, expect, it, vi } from "vitest";
import type { ClickOpRunArgs } from "../src/lib/cells/types.ts";
import { RUN_CODE, RUN_CODE_DIR, RUN_CODE_KEY } from "../src/lib/click-op-device.ts";
import { isRunCode, RUN_CODE_MOUNT } from "./templates.mts";

// Read at import, so set first.
vi.stubEnv("CELL_CHECK_PROGRESS_MS", "0");
const { Agent, clickOpRunManifests, PROXY_KEY, readConfig, RUN_FORWARDER } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

/*
 * A click op's device-code run in the cell (AFK-10223, the Security
 * standard's *Click ops › A device-code run*): its pod signs a person in
 * with the platform's command line, keeps the token on a memory-backed
 * volume, reaches the gateway by a forwarder that alone holds the run's
 * token, has no service-account token and lives an hour at most; and the
 * agent removes it, its Secret and its ConfigMap once it ends.
 */
const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_GATEWAY: "1",
};
const cfg = readConfig(env);
const client = { id: "c1", slug: "acme", name: "Acme" };
const net = { resolver: "10.0.0.53", zot: "10.0.0.5" };
const RUN = "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
const TOKEN = "afkgw1.6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f.c1.p1.click_op.1700000000.1700003600.abcdef";
const args: ClickOpRunArgs = {
  clientId: "c1",
  runId: RUN,
  image: "afk/shell:abc123",
  files: { entrypoint: "say hi", script: "#!/bin/sh\ntrue\n" },
  env: { AFK_ACCOUNT: "ops@fixture.example.test" },
  gateway: { id: RUN, token: TOKEN },
  deadlineS: 3600,
};

describe("a click op run's pod (AFK-10223)", () => {
  const { secret, configMap, pod } = clickOpRunManifests(cfg, client, args, { net, gatewayCa: "CA PEM" });
  const spec = pod.spec;
  const run = spec.containers[0];

  it("is in the client's checks namespace, under its gateway-only policy's DNS", () => {
    expect(pod.metadata).toMatchObject({ name: "afk-click-op-6f1c2d3e4b5a4c6d8e7f", namespace: "fixture-acme-checks", labels: { "afk.dev-squad.com/task": "click-op-run", "afk.dev-squad.com/dns": "cell" } });
    expect(spec.dnsConfig.nameservers).toEqual(["10.0.0.53"]);
  });

  it("takes the class a checks namespace admits, as a build's pod does", () => {
    const placed = readConfig({ ...env, CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi", placement: "kubernetes" }) });
    expect(clickOpRunManifests(placed, client, args, { net, gatewayCa: null }).pod.spec.priorityClassName).toBe("afk-cell-fixture-landing");
  });

  it("mounts no service-account token, and lives an hour at most (criterion 7)", () => {
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(spec.activeDeadlineSeconds).toBe(3600);
    expect(() => clickOpRunManifests(cfg, client, { ...args, deadlineS: 7200 }, { net, gatewayCa: null })).toThrow(/an hour at most/);
  });

  it("keeps the command line's home, its token cache, on a memory-backed volume that ends with the pod (criterion 6)", () => {
    expect(spec.volumes.find((v: { name: string }) => v.name === "home")).toEqual({ name: "home", emptyDir: { medium: "Memory", sizeLimit: "64Mi" } });
    expect(run.env).toEqual(expect.arrayContaining([{ name: "HOME", value: "/run-home" }, { name: "AZURE_CONFIG_DIR", value: "/run-home/.azure" }]));
    expect(run.securityContext).toMatchObject({ readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
    expect(spec.securityContext).toMatchObject({ runAsUser: 1000, runAsNonRoot: true });
  });

  it("gives the run's token to its forwarder alone, never to the command line (criterion 7)", () => {
    expect(secret.stringData[PROXY_KEY]).toContain(TOKEN);
    expect(spec.initContainers.map((c: { name: string }) => c.name)).toEqual([RUN_FORWARDER.name]);
    expect(JSON.stringify(run)).not.toContain(TOKEN);
    expect(JSON.stringify(configMap)).not.toContain(TOKEN);
    expect(run.env).toEqual(expect.arrayContaining([{ name: "HTTPS_PROXY", value: "http://127.0.0.1:23128" }]));
  });

  it("runs afk's entrypoint and the script read-only from its ConfigMap, on the shell image in the cell's Zot (criterion 8)", () => {
    expect(configMap.data).toEqual({ "entrypoint.sh": "say hi", script: "#!/bin/sh\ntrue\n" });
    expect(spec.volumes.find((v: { name: string }) => v.name === "run")).toEqual({ name: "run", configMap: { name: pod.metadata.name, defaultMode: 0o555 } });
    expect(run.volumeMounts).toContainEqual({ name: "run", mountPath: "/afk-run", readOnly: true });
    expect(run.image).toBe("zot.fixture.example.test/afk/shell:abc123");
    expect(run.command[2]).toMatch(/exec sh \/afk-run\/entrypoint\.sh$/);
  });

  it("runs a copy's stand-in on the cell's own Node image", () => {
    expect(clickOpRunManifests(cfg, client, { ...args, image: null }, { net, gatewayCa: null }).pod.spec.containers[0].image).toContain("node");
  });

  it("sends a full copy's stand-in past no NO_PROXY entry, so its requests go through the gateway, and keeps loopback's (AFK-11432)", () => {
    const envOf = (a: ClickOpRunArgs) => Object.fromEntries(clickOpRunManifests(cfg, client, a, { net, gatewayCa: null }).pod.spec.containers[0].env.map((e: { name: string; value: string }) => [e.name, e.value]));
    const plain = envOf(args);
    expect(plain.NO_PROXY.split(",")).toContain("localhost");
    const standIn = envOf({ ...args, image: null, env: { ...args.env, AFK_STAND_IN: "https://afk.localhost" } });
    expect(standIn.AFK_STAND_IN).toBe("https://afk.localhost");
    for (const k of ["NO_PROXY", "no_proxy"]) {
      const list = standIn[k].split(",");
      expect(list).not.toContain("localhost");
      expect(list).toEqual(plain[k].split(",").filter((e: string) => e !== "localhost"));
      expect(list).toEqual(expect.arrayContaining(["127.0.0.1", "::1", "zot.fixture.example.test"]));
    }
    expect(standIn.HTTPS_PROXY).toBe("http://127.0.0.1:23128");
    // A stand-in at a name no entry covers leaves the list as every run has it.
    expect(envOf({ ...args, image: null, env: { ...args.env, AFK_STAND_IN: "https://copy.example.test" } }).NO_PROXY).toBe(plain.NO_PROXY);
  });

  it("is refused a variable that isn't one afk tells a run, and a cell with no gateway", () => {
    expect(() => clickOpRunManifests(cfg, client, { ...args, env: { PATH: "/evil" } }, { net, gatewayCa: null })).toThrow(/not a variable/);
    expect(() => clickOpRunManifests(readConfig({ ...env, CELL_GATEWAY: "" }), client, args, { net, gatewayCa: null })).toThrow(/no gateway/);
  });
});

describe("the agent's run (AFK-10223)", () => {
  /** A cluster whose run pod prints `log` and ends `phase`. */
  function cluster(log: string, phase: string) {
    const calls: string[] = [];
    let made = false;
    const kube: Kube = {
      get: async (p) => (p.includes("/pods/") && made ? { status: { phase } } : null),
      apply: async (_p, b) => b,
      create: async (p, b) => {
        calls.push(`create ${p}`);
        if (p.endsWith("/pods")) made = true;
        return b;
      },
      patch: async (_p, b) => b,
      remove: async (p) => void calls.push(`remove ${p}`),
      list: async () => [],
      text: async () => log,
    };
    return { kube, calls };
  }

  it("answers how its pod ended and what it printed, and removes the pod, its ConfigMap and its Secret", async () => {
    const { kube, calls } = cluster("afk-run: signed-in\nafk-run: exit 0\n", "Succeeded");
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    agent.fencedNet = async () => net;
    const r = await agent.clickOpRun(args);
    expect(r).toEqual({ ended: "succeeded", output: "afk-run: signed-in\nafk-run: exit 0\n" });
    const ns = "/api/v1/namespaces/fixture-acme-checks";
    expect(calls).toEqual([
      `create ${ns}/secrets`,
      `create ${ns}/configmaps`,
      `create ${ns}/pods`,
      `remove ${ns}/pods/afk-click-op-6f1c2d3e4b5a4c6d8e7f`,
      `remove ${ns}/configmaps/afk-click-op-6f1c2d3e4b5a4c6d8e7f`,
      `remove ${ns}/secrets/afk-click-op-6f1c2d3e4b5a4c6d8e7f`,
    ]);
    expect(agent.clickOpRuns.size).toBe(0);
  });

  it("ends at once on a Stop, its pod removed", async () => {
    const { kube, calls } = cluster("", "Running");
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    agent.fencedNet = async () => net;
    const running = agent.clickOpRun(args);
    await vi.waitFor(() => expect(agent.clickOpRuns.size).toBe(1));
    expect(await agent.clickOpRunStop({ clientId: "c1", runId: RUN })).toEqual({ stopped: true });
    expect(await running).toEqual({ ended: "stopped", output: "" });
    expect(calls.filter((c) => c.startsWith("remove") && c.includes("/pods/"))).toHaveLength(2);
  });

  it("sweeps a run's pod, ConfigMap and Secret no run of its own watches, and leaves one it does", async () => {
    const removed: string[] = [];
    const left = (name: string) => ({ metadata: { name, labels: { "afk.dev-squad.com/task": "click-op-run" } } });
    const kube: Kube = {
      get: async () => null,
      apply: async (_p, b) => b,
      create: async (_p, b) => b,
      patch: async (_p, b) => b,
      remove: async (p) => void removed.push(p),
      list: async () => [left("afk-click-op-gone"), left("afk-click-op-live")],
      text: async () => "",
    };
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    agent.clickOpRuns.set("fixture-acme-checks/afk-click-op-live", { stopped: false });
    await agent.sweepClickOpRuns();
    const ns = "/api/v1/namespaces/fixture-acme-checks";
    expect(removed).toEqual([`${ns}/pods/afk-click-op-gone`, `${ns}/configmaps/afk-click-op-gone`, `${ns}/secrets/afk-click-op-gone`]);
  });
});

/*
 * AFK-11666 (the Security standard's *Click ops* as AFK-11904 amends it): a
 * code-back run's pod mounts a code Secret of its own in its run container
 * alone, and the agent writes the approver's code into it once, while it
 * watches the run, logging nothing of it.
 */
describe("a code-back run's code (AFK-11666)", () => {
  const coded: ClickOpRunArgs = { ...args, codeBack: true };
  const CODE = `4/0Ab${"q".repeat(60)}`;

  it("writes the code where the hub's entrypoint reads it, and takes exactly the codes the hub takes", () => {
    expect(RUN_CODE_MOUNT).toEqual({ dir: RUN_CODE_DIR, key: RUN_CODE_KEY });
    const cases = [CODE, `4/${"a".repeat(19)}`, `4/${"a".repeat(400)}`, `4/${"a".repeat(401)}`, `5/0Ab${"q".repeat(60)}`, `4/0Ab q${"q".repeat(60)}`, ` ${CODE}`, 42];
    expect(cases.map((c) => isRunCode(c))).toEqual(cases.map((c) => typeof c === "string" && RUN_CODE.test(c)));
  });

  it("mounts the run's own code Secret, empty, read-only in its run container and nowhere else", () => {
    const { pod, codeSecret, secret } = clickOpRunManifests(cfg, client, coded, { net, gatewayCa: null });
    expect(codeSecret).toMatchObject({ kind: "Secret", metadata: { name: "afk-click-op-6f1c2d3e4b5a4c6d8e7f-code", namespace: "fixture-acme-checks", labels: { "afk.dev-squad.com/task": "click-op-run" } }, data: {} });
    const named = (list: { name: string }[]) => list.find((v) => v.name === "code");
    expect({ volume: named(pod.spec.volumes), mount: named(pod.spec.containers[0].volumeMounts) }).toEqual({
      volume: { name: "code", secret: { secretName: "afk-click-op-6f1c2d3e4b5a4c6d8e7f-code", defaultMode: 0o440 } },
      mount: { name: "code", mountPath: "/afk-code", readOnly: true },
    });
    expect({ initReads: JSON.stringify(pod.spec.initContainers).includes("-code"), runs: secret.metadata.name }).toEqual({ initReads: false, runs: pod.metadata.name });
    // A device-code run has none.
    const plain = clickOpRunManifests(cfg, client, args, { net, gatewayCa: null });
    expect(plain.codeSecret).toBeNull();
    expect(JSON.stringify(plain.pod)).not.toContain("/afk-code");
  });

  it("writes the code into that Secret once, while it watches the run, nudges the pod, logs nothing of it, and removes the Secret at the end", async () => {
    const calls: string[] = [];
    const patched: { path: string; body: Record<string, any> }[] = [];
    let made = false;
    let phase = "Running";
    const kube: Kube = {
      get: async (p) => (p.includes("/pods/") && made ? { status: { phase } } : null),
      apply: async (_p, b) => b,
      create: async (p, b) => {
        calls.push(`create ${p} ${b.metadata.name}`);
        if (p.endsWith("/pods")) made = true;
        return b;
      },
      patch: async (p, b) => (patched.push({ path: p, body: b }), b),
      remove: async (p) => void calls.push(`remove ${p}`),
      list: async () => [],
      text: async () => "",
    };
    const said = vi.spyOn(process.stdout, "write");
    const warned = vi.spyOn(process.stderr, "write");
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    agent.fencedNet = async () => net;
    // Before the run starts, no code goes anywhere.
    expect(await agent.clickOpRunCode({ clientId: "c1", runId: RUN, code: CODE })).toEqual({ sent: false });
    const running = agent.clickOpRun(coded);
    await vi.waitFor(() => expect(agent.clickOpRuns.size).toBe(1));
    await expect(agent.clickOpRunCode({ clientId: "c1", runId: RUN, code: "not a code" })).rejects.toThrow(/not a code/);
    expect(await agent.clickOpRunCode({ clientId: "c1", runId: RUN, code: CODE })).toEqual({ sent: true });
    expect(await agent.clickOpRunCode({ clientId: "c1", runId: RUN, code: CODE })).toEqual({ sent: false });
    const ns = "/api/v1/namespaces/fixture-acme-checks";
    expect(patched[0]).toEqual({ path: `${ns}/secrets/afk-click-op-6f1c2d3e4b5a4c6d8e7f-code`, body: { data: { code: Buffer.from(CODE).toString("base64") } } });
    expect(patched[1].path).toBe(`${ns}/pods/afk-click-op-6f1c2d3e4b5a4c6d8e7f`);
    expect(patched).toHaveLength(2);
    phase = "Succeeded";
    await running;
    expect(calls).toContain(`create ${ns}/secrets afk-click-op-6f1c2d3e4b5a4c6d8e7f-code`);
    expect(calls).toContain(`remove ${ns}/secrets/afk-click-op-6f1c2d3e4b5a4c6d8e7f-code`);
    const logged = JSON.stringify([...said.mock.calls, ...warned.mock.calls]);
    expect(logged).toContain("wrote the code for click op run");
    expect(logged).not.toContain(CODE);
    expect(logged).not.toContain(Buffer.from(CODE).toString("base64"));
    said.mockRestore();
    warned.mockRestore();
  });

  it("sweeps a code Secret by its run, leaving one whose run it watches", async () => {
    const removed: string[] = [];
    const left = (name: string) => ({ metadata: { name, labels: { "afk.dev-squad.com/task": "click-op-run" } } });
    const kube: Kube = {
      get: async () => null,
      apply: async (_p, b) => b,
      create: async (_p, b) => b,
      patch: async (_p, b) => b,
      remove: async (p) => void removed.push(p),
      list: async (p) => (p.includes("/secrets") ? [left("afk-click-op-live-code"), left("afk-click-op-gone-code")] : []),
      text: async () => "",
    };
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    agent.clickOpRuns.set("fixture-acme-checks/afk-click-op-live", { stopped: false });
    await agent.sweepClickOpRuns();
    expect(removed).toEqual(["/api/v1/namespaces/fixture-acme-checks/secrets/afk-click-op-gone-code"]);
  });
});
