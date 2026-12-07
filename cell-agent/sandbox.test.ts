import { describe, expect, it } from "vitest";
import {
  Agent,
  checkPod,
  miseClaimName,
  poolArchitectures,
  readConfig,
  runtimeOverheadBytes,
  bytesOf,
  sandboxOf,
  sessionSandbox,
  warmPool,
  type CheckArgs,
  type Kube,
  type SandboxArgs,
} from "./agent.mts";

// A cell's sandboxed runtime (AFK-1135).

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
  CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  CELL_GATEWAY: "1",
};
const plain = readConfig(env);
const kata = readConfig({ ...env, CELL_SANDBOX_RUNTIME_CLASS: "kata-vm-isolation" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const session = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
const args: SandboxArgs = {
  clientId: "c1",
  session,
  name: `s-${session}`.slice(0, 42),
  job: "do",
  product: "afk",
  runnerImage: "afk/runner:689cdc740d75",
  toolchain: { image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
  resources: { requests: { cpu: "250m", memory: "4608Mi" }, limits: { cpu: "2000m", memory: "4608Mi" } },
  memoryBytes: 4608 * 1024 ** 2,
  ticket: "afkboot.abcdefghijklmnopqrstuvwxyz012345",
  mise: true,
};
const check: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "alpine:3",
  run: "true",
  setup: null,
  setupImage: "alpine:3",
  env: {},
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: 1500,
  setupMemoryBytes: 0,
  setupCpuMillis: null,
  timeoutMs: 120_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
} as unknown as CheckArgs;

/**
 * A pod spec without its runtime class, and with the mise claim's name, which follows the sandbox, and how
 * it has the runner's tree, which a sandbox copies (AFK-1609), set aside.
 */
function bare(spec: Record<string, any>): Record<string, any> {
  const { runtimeClassName: _, ...rest } = structuredClone(spec);
  const runner = (o: { name: string }) => o.name === "afk-runner" || o.name === "afk-musl";
  for (const v of rest.volumes ?? []) if (v.persistentVolumeClaim) v.persistentVolumeClaim.claimName = "mise";
  rest.volumes = rest.volumes?.filter((v: { name: string }) => !runner(v));
  rest.initContainers = rest.initContainers?.filter((c: { name: string }) => !runner(c));
  for (const c of rest.containers ?? []) c.volumeMounts = c.volumeMounts?.filter((m: { name: string }) => !runner(m));
  return rest;
}

describe("a cell's sandbox (AFK-1135)", () => {
  it("copies the runner's tree into the pod, since no Kata pool has proved it mounts an image volume (AFK-1609)", () => {
    const [mounted, copied] = [plain, kata].map((c) => sessionSandbox(c, client, args, null, "10.0.0.53").spec.podTemplate.spec);
    expect(mounted.volumes).toContainEqual({ name: "afk-runner", image: { reference: "zot.fixture.example.test/afk/runner:689cdc740d75", pullPolicy: "IfNotPresent" } });
    expect(copied.volumes).toContainEqual({ name: "afk-runner", emptyDir: {} });
    // After the init container that empties its /tmp (AFK-8992).
    expect(copied.initContainers[1]).toMatchObject({ name: "afk-runner", command: ["sh", "-c", "cp -RP /opt/afk/. /mnt/afk/"] });
    expect(copied.containers[0].volumeMounts).toContainEqual({ name: "afk-runner", mountPath: "/opt/afk", readOnly: true });
    expect(copied.containers[0].volumeMounts).toContainEqual({ name: "afk-runner", mountPath: "/lib/ld-musl-x86_64.so.1", subPath: "lib/ld-musl.so", readOnly: true });
  });

  it("is read from the fence's ConfigMap, as the agent's environment, and is off where it names none", () => {
    expect(plain.sandbox).toBeNull();
    expect(kata.sandbox).toEqual({ runtimeClass: "kata-vm-isolation" });
    expect(sandboxOf({ CELL_SANDBOX_RUNTIME_CLASS: "  " })).toBeNull();
    expect(() => sandboxOf({ CELL_SANDBOX_RUNTIME_CLASS: "Kata VM" })).toThrow(/not a RuntimeClass/);
  });

  it("runs a session's pod, cold or warm, under the runtime class, and changes nothing else about it", () => {
    const cold = [sessionSandbox(plain, client, args, null, "10.0.0.53"), sessionSandbox(kata, client, args, null, "10.0.0.53")].map((s) => s.spec.podTemplate.spec);
    expect(cold[0].runtimeClassName).toBeUndefined();
    expect(cold[1].runtimeClassName).toBe("kata-vm-isolation");
    // Not one fence relaxed: the user, capabilities, seccomp, no token, the pool, the gateway.
    expect(bare(cold[1])).toEqual(bare(cold[0]));
    expect(cold[1].automountServiceAccountToken).toBe(false);
    expect(cold[1].containers[0].securityContext).toMatchObject({ runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
    expect(cold[1].containers[0].env.some((e: { name: string }) => e.name === "AFK_GATEWAY")).toBe(true);
    // Kata sizes the pod's VM from its limits: every container names one.
    for (const c of [...cold[1].initContainers, ...cold[1].containers]) expect(c.resources.limits.memory).toBeTruthy();

    const order = { clientId: "c1", pool: "warm-conversation", replicas: 1, runnerImage: args.runnerImage, toolchain: args.toolchain, resources: args.resources, memoryBytes: args.memoryBytes };
    const warm = [warmPool(plain, client, order, null, "10.0.0.53"), warmPool(kata, client, order, null, "10.0.0.53")].map((w) => w.template.spec.podTemplate.spec);
    expect(warm[1].runtimeClassName).toBe("kata-vm-isolation");
    expect(bare(warm[1])).toEqual(bare(warm[0]));
  });

  it("runs a check's pod under it too, since a check runs a branch nobody has reviewed, and changes nothing else", () => {
    const fenced = { ...check, gateway: { token: "afkgw1.r1.c1.p1.check.1.2.ab", id: "r1" } };
    const net = { resolver: "10.0.0.53", zot: "10.0.0.5" };
    const [a, b] = [checkPod(plain, client, fenced, { net }), checkPod(kata, client, fenced, { net })].map((p) => p.spec);
    expect(a.runtimeClassName).toBeUndefined();
    expect(b.runtimeClassName).toBe("kata-vm-isolation");
    expect(bare(b)).toEqual(bare(a));
  });

  it("names the mise cache a sandboxed cell's pods once shared apart from the old one's, so the agent can remove both", () => {
    expect(miseClaimName("afk")).toBe("mise-afk");
    expect(miseClaimName("afk", kata)).toBe("mise-afk-sandboxed");
    expect(miseClaimName("a".repeat(63), kata).length).toBeLessThanOrEqual(63);
    // Its pod keeps its mise on its own disk, as every cell's does (AFK-1934).
    const pod = sessionSandbox(kata, client, args, null, "10.0.0.53").spec.podTemplate.spec;
    expect(pod.volumes.some((v: any) => v.persistentVolumeClaim)).toBe(false);
  });

  it("reads the overhead a pod costs from its RuntimeClass", () => {
    expect(runtimeOverheadBytes({ overhead: { podFixed: { memory: "600Mi", cpu: "0" } } }, bytesOf)).toBe(600 * 1024 ** 2);
    expect(runtimeOverheadBytes({ handler: "runc" }, bytesOf)).toBe(0);
    expect(runtimeOverheadBytes(null, bytesOf)).toBe(0);
  });
});

describe("a cell's architecture", () => {
  const node = (arch: string, labels: Record<string, string>) => ({ metadata: { labels }, status: { nodeInfo: { architecture: arch } } });
  const system = node("arm64", { "kubernetes.azure.com/mode": "system" });
  const fixture = node("amd64", { "afk.dev-squad.com/cell": "fixture" });
  const devsquad = node("arm64", { "afk.dev-squad.com/cell": "devsquad" });

  it("is its own pool's, never another cell's in the same cluster", () => {
    expect(poolArchitectures([system, fixture, devsquad], kata)).toEqual(["amd64"]);
    const ds = { ...plain, nodeSelector: { "afk.dev-squad.com/cell": "devsquad" } };
    expect(poolArchitectures([system, fixture, devsquad], ds)).toEqual(["arm64"]);
  });

  it("is, with its pool scaled to zero, amd64 where sandboxed, else the cluster's own nodes', outside every cell's pool", () => {
    expect(poolArchitectures([system, devsquad], kata)).toEqual(["amd64"]);
    const ds = { ...plain, nodeSelector: { "afk.dev-squad.com/cell": "devsquad" }, toleration: { key: "afk.dev-squad.com/cell", value: "devsquad" } };
    expect(poolArchitectures([system, fixture], ds)).toEqual(["arm64"]);
    expect(poolArchitectures([fixture], ds)).toEqual(["amd64"]);
    expect(poolArchitectures([system, fixture], { nodeSelector: {}, toleration: null, sandbox: null })).toEqual(["amd64", "arm64"]);
  });
});

describe("a sandboxed cell's report", () => {
  function kube(rc: Record<string, any> | null): Kube {
    return {
      async get(p) {
        return p.includes("/runtimeclasses/") ? rc : null;
      },
      async apply(_p, b) {
        return b;
      },
      async create(_p, b) {
        return b;
      },
      async patch(_p, b) {
        return b;
      },
      async remove() {},
      async text() {
        return "";
      },
      async list() {
        return [];
      },
    };
  }

  it("names its runtime and the overhead each pod costs, which the hub counts on every session", async () => {
    const r = await new Agent(kata, kube({ overhead: { podFixed: { memory: "600Mi" } } })).sessionReport();
    expect(r!.budget).toEqual({ memoryBytes: 9 * 1024 ** 3, reserveBytes: 1536 * 1024 ** 2, overheadBytes: 600 * 1024 ** 2 });
    expect(r!.sandbox).toBe("kata-vm-isolation");
    // Its CPU too, where the RuntimeClass names one (AFK-13336).
    const cpu = await new Agent(kata, kube({ overhead: { podFixed: { memory: "600Mi", cpu: "250m" } } })).sessionReport();
    expect(cpu!.budget).toEqual({ memoryBytes: 9 * 1024 ** 3, reserveBytes: 1536 * 1024 ** 2, overheadBytes: 600 * 1024 ** 2, overheadMillis: 250 });
    const { sessionReport } = await import("../src/lib/cells/session-report.ts");
    expect(sessionReport(JSON.parse(JSON.stringify(cpu)))!.budget.overheadMillis).toBe(250);
  });

  it("counts Kata's figure until its RuntimeClass reads, and nothing where it isn't sandboxed", async () => {
    expect((await new Agent(kata, kube(null)).sessionReport())!.budget.overheadBytes).toBe(600 * 1024 ** 2);
    const r = await new Agent(plain, kube(null)).sessionReport();
    expect(r!.budget).toEqual({ memoryBytes: 9 * 1024 ** 3, reserveBytes: 1536 * 1024 ** 2 });
    expect(r!.sandbox).toBeUndefined();
  });
});
