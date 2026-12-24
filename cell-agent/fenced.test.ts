import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  Agent,
  buildPod,
  buildSecret,
  caScript,
  checkPod,
  checkSecret,
  clientManifests,
  DNS_LABEL,
  fencedBuildkitManifests,
  fencedBuildkitPatch,
  fencedBuildkitTemplate,
  PROXY_KEY,
  PROXY_VARS,
  readConfig,
  RUN_CA,
  RUN_FORWARDER,
  STEP_KEY,
  wayOut,
  type ToolchainBuildArgs,
  type CheckArgs,
  type Kube,
} from "./agent.mts";
import { PROXY_ROUTES, renderGateway, tokenLua, type GatewayOrders } from "./gateway.mts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// Check and build pods leave only through the cell's gateway (AFK-1457),
// as session pods do (AFK-1000): a check runs a branch nobody has reviewed,
// and a build reads the product's own files.

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  CELL_GATEWAY: "1",
  CELL_BUILDKIT_FENCED: "tcp://buildkit-fenced.afk-cell-fixture.svc:1234",
};
const cfg = readConfig(env);
const open = readConfig({ ...env, CELL_GATEWAY: "0", CELL_BUILDKIT_FENCED: "" });
const client = { id: "c1", slug: "c1", name: "C1" };
const net = { resolver: "10.0.0.53", zot: "10.0.0.5" };
const gateway = { token: "afkgw1.run-1.c1.p1.check.1700000000.1700003600.abcdef", id: "run-1" };
const check: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "npm test",
  setup: "npm ci",
  setupImage: "node:24",
  env: { CI: "1", HTTPS_PROXY: "http://elsewhere.example:3128", no_proxy: "*" },
  memoryBytes: 1 << 30,
  cpuMillis: null,
  setupMemoryBytes: 1 << 30,
  setupCpuMillis: null,
  timeoutMs: 600_000,
  services: [{ name: "postgres", image: "postgres:17", command: null, env: {}, ports: [5432], files: [], aliases: ["db"], health: null, memoryBytes: 1 << 28, cpuMillis: null }],
  tree: "t".repeat(32),
  repos: [],
  gateway,
};
const build: ToolchainBuildArgs = {
  clientId: "c1",
  product: "afk",
  sha: "a".repeat(40),
  tree: "t".repeat(32),
  config: ".devcontainer/devcontainer.json",
  builderImage: "afk/builder:abc",
  gateway: { token: "afkgw1.img-1.c1.p1.build.1700000000.1700003600.abcdef", id: "img-1" },
};
const envOf = (c: Record<string, any>) => Object.fromEntries((c.env ?? []).map((e: { name: string; value: string }) => [e.name, e.value]));
/** Where a container's proxy variables come from: the Secret and key each names (AFK-1531). */
const proxyFrom = (c: Record<string, any>) => Object.fromEntries((c.env ?? []).filter((e: any) => e.valueFrom).map((e: any) => [e.name, `${e.valueFrom.secretKeyRef.name}/${e.valueFrom.secretKeyRef.key}`]));

describe("a check's pod behind the gateway (AFK-1457)", () => {
  it("sends setup and the check through the gateway by the pod's forwarder, overriding the file's proxy", () => {
    const pod = checkPod(cfg, client, check, { net, gatewayCa: "CA PEM" });
    const setup = pod.spec.initContainers.find((c: any) => c.name === "setup");
    const main = pod.spec.containers[0];
    // The token rides in the check's own Secret, never in the pod's spec (AFK-1531).
    expect(checkSecret(cfg, client, check.name, gateway).stringData[PROXY_KEY]).toBe(`http://run-1:${gateway.token}@afk-gateway.afk-cell-fixture.svc.cluster.local:3128`);
    expect(checkSecret(cfg, client, check.name, gateway).metadata.namespace).toBe(pod.metadata.namespace);
    expect(JSON.stringify(pod)).not.toContain("afkgw1.");
    for (const c of [setup, main]) {
      const e = envOf(c);
      // The forwarder's loopback address, with no credential (AFK-9774).
      expect(proxyFrom(c)).toEqual({});
      for (const k of PROXY_VARS) expect(e[k], k).toBe("http://127.0.0.1:23128");
      expect(c.env.filter((v: any) => /^https?_proxy$/i.test(v.name))).toHaveLength(4);
      expect(e.NODE_USE_ENV_PROXY).toBe("1");
      expect(e.CI).toBe("1");
      // Its services are on its loopback, and the agent and Zot are reached directly.
      for (const h of ["postgres", "db", "localhost", "afk-cell-agent.afk-cell-fixture.svc", "zot.fixture.example.test"]) expect(e.NO_PROXY.split(",")).toContain(h);
      expect(e.no_proxy).toBe(e.NO_PROXY);
      expect(e.AFK_GATEWAY_CA).toBe("CA PEM");
      expect(e.SSL_CERT_FILE).toBe("/afk-ca/bundle.crt");
      // The check's own command is the wrapper's argument (AFK-4595), the CA script still ahead of it.
      expect((c.name === "check" ? c.command[4] : c.command[2]).startsWith(caScript())).toBe(true);
      expect(c.volumeMounts.some((m: any) => m.mountPath === "/afk-ca")).toBe(true);
    }
    expect(setup.command[2].endsWith("npm ci")).toBe(true);
    expect(main.command[4].endsWith("npm test")).toBe(true);
    // The tree comes from the agent, off the proxy, and its services get no proxy at all.
    expect(envOf(pod.spec.initContainers.find((c: any) => c.name === "tree")).HTTPS_PROXY).toBeUndefined();
    expect(envOf(pod.spec.initContainers.find((c: any) => c.name === "svc-postgres")).HTTPS_PROXY).toBeUndefined();
  });

  it("gives the run's Secret to its forwarder alone, which starts ahead of setup in a container of its own (AFK-9774)", () => {
    const pod = checkPod(cfg, client, { ...check, hold: undefined }, { net, gatewayCa: "CA PEM", handBack: "h".repeat(32) });
    const all = [...pod.spec.initContainers, ...pod.spec.containers];
    const names = pod.spec.initContainers.map((c: any) => c.name);
    expect(names.indexOf(RUN_FORWARDER.name)).toBe(1);
    expect(names.indexOf(RUN_FORWARDER.name)).toBeLessThan(names.indexOf("setup"));
    const forwarder = all.find((c: any) => c.name === RUN_FORWARDER.name);
    expect(forwarder.restartPolicy).toBe("Always");
    expect(forwarder.startupProbe.exec.command.join(" ")).toContain("23128");
    expect(forwarder.command.slice(0, 2)).toEqual(["node", "-e"]);
    expect(forwarder.command.slice(3)).toEqual(["23128"]);
    expect(proxyFrom(forwarder)).toEqual({ [RUN_FORWARDER.env]: `${check.name}/${PROXY_KEY}` });
    expect(forwarder.volumeMounts).toBeUndefined();
    expect(forwarder.securityContext).toEqual({ runAsUser: 65534, runAsGroup: 65534, runAsNonRoot: true, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
    // No other container names the run's Secret, by env or volume, and none shares its process namespace.
    for (const c of all.filter((c: any) => c.name !== RUN_FORWARDER.name)) {
      expect(JSON.stringify(c), c.name).not.toContain(check.name);
      expect(proxyFrom(c), c.name).toEqual({});
      expect(c.envFrom, c.name).toBeUndefined();
      // The Security lead's term: no container keeps NET_RAW to capture the forwarder's hop to the gateway.
      expect(c.securityContext.capabilities.drop, c.name).toContain("NET_RAW");
    }
    expect(JSON.stringify(pod.spec.volumes)).not.toContain(check.name);
    expect(pod.spec.shareProcessNamespace).toBeUndefined();
    expect(pod.spec.hostPID).toBeUndefined();
  });

  it("refuses a service on the forwarder's port, and leaves an open cell's pod without one", () => {
    const svc = { ...check.services[0], ports: [23128] };
    expect(() => checkPod(cfg, client, { ...check, services: [svc] }, { net })).toThrow(/forwarder/);
    expect(checkPod(open, client, { ...check, services: [svc] }, { net: null }).spec.initContainers.map((c: any) => c.name)).not.toContain(RUN_FORWARDER.name);
  });

  it("resolves only through the cell's resolver, with Zot and its services in its hosts", () => {
    const pod = checkPod(cfg, client, check, { net, gatewayCa: null });
    expect(pod.metadata.labels[DNS_LABEL]).toBe("cell");
    expect(pod.spec.dnsPolicy).toBe("None");
    expect(pod.spec.dnsConfig.nameservers).toEqual(["10.0.0.53"]);
    expect(pod.spec.hostAliases).toEqual([
      { ip: "127.0.0.1", hostnames: ["postgres", "db"] },
      { ip: "10.0.0.5", hostnames: ["zot.fixture.example.test"] },
    ]);
  });

  it("sends a lookup again every 200 ms of its two seconds, where a build's pod keeps 3 sends (AFK-15086)", () => {
    const options = (pod: Record<string, any>) => Object.fromEntries(pod.spec.dnsConfig.options.map((o: { name: string; value?: string }) => [o.name, o.value ?? true]));
    expect(options(checkPod(cfg, client, check, { net }))).toEqual({ ndots: "5", "single-request": true, timeout: "2", attempts: "10" });
    expect(options(checkPod(cfg, client, { ...check, hold: true }, { net }))).toMatchObject({ attempts: "10" });
    expect(options(buildPod(cfg, client, build, { name: "afk-build-abc", secret: "afk-build-abc", platform: "linux/arm64", net }))).toMatchObject({ timeout: "2", attempts: "3" });
  });

  it("is never made open: no token, or no resolver, and the agent refuses it", () => {
    expect(() => checkPod(cfg, client, { ...check, gateway: undefined }, { net })).toThrow(/no gateway token/);
    expect(() => checkPod(cfg, client, check, { net: null })).toThrow(/resolver/);
    expect(() => checkPod(cfg, client, { ...check, gateway: { ...gateway, token: "not-a-token" } }, { net })).toThrow(/not a gateway token/);
  });

  it("is as it was in a cell with no gateway, whatever the hub sends", () => {
    const pod = checkPod(open, client, check, { net: null });
    const e = envOf(pod.spec.containers[0]);
    expect(e.HTTPS_PROXY).toBe("http://elsewhere.example:3128");
    expect(pod.spec.dnsPolicy).toBeUndefined();
    expect(pod.spec.containers[0].command.slice(3)).toEqual(["check", "npm test"]);
  });
});

describe("a toolchain build's pod behind the gateway (AFK-1457)", () => {
  it("builds on the fenced BuildKit, through the gateway by its forwarder, the only container holding the build's token (AFK-10183)", () => {
    const pod = buildPod(cfg, client, build, { name: "afk-build-abc", secret: "afk-build-abc", platform: "linux/arm64", net, gatewayCa: "CA PEM" });
    const builder = pod.spec.containers[0];
    const e = envOf(builder);
    // Its own client's fenced BuildKit (AFK-1532).
    expect(e.AFK_BUILDKIT).toBe("tcp://buildkit-fenced-c1.afk-cell-fixture.svc:1234");
    // The builder's own reads go by its forwarder's loopback address, with no credential (AFK-9774's sidecar).
    for (const k of PROXY_VARS) expect(e[k], k).toBe("http://127.0.0.1:23128");
    // Its steps' proxy comes from the build's Secret, never the pod's spec (AFK-1531), and the token's key is the forwarder's alone.
    expect(proxyFrom(builder)).toEqual({ AFK_STEP_PROXY: `afk-build-abc/${STEP_KEY}` });
    const forwarder = pod.spec.initContainers.find((c: any) => c.name === RUN_FORWARDER.name);
    expect(forwarder).toMatchObject({ restartPolicy: "Always", securityContext: { runAsUser: 65534, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } } });
    expect(proxyFrom(forwarder)).toEqual({ [RUN_FORWARDER.env]: `afk-build-abc/${PROXY_KEY}` });
    const readers = [...pod.spec.initContainers, ...pod.spec.containers].filter((c: any) => (c.env ?? []).some((v: any) => v.valueFrom?.secretKeyRef?.key === PROXY_KEY));
    expect(readers.map((c: any) => c.name)).toEqual([RUN_FORWARDER.name]);
    expect(pod.spec.volumes.filter((v: any) => v.secret).map((v: any) => v.secret.items.map((i: any) => i.key))).toEqual([["config.json"]]);
    // The builder holds no capability, NET_RAW and NET_ADMIN among them, so it can't read the forwarder's hop in clear.
    expect(builder.securityContext).toMatchObject({ allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
    expect(builder.securityContext.capabilities.add).toBeUndefined();
    expect(pod.spec.shareProcessNamespace).toBeUndefined();
    expect(JSON.stringify(pod)).not.toMatch(/afkgw[12]\.|afkst1\./);
    const credential = `afkst1.${"k".repeat(43)}`;
    const secret = buildSecret(cfg, client, "afk-build-abc", "push-token", build.gateway!, credential);
    expect(secret.stringData[PROXY_KEY]).toBe(`http://img-1:${build.gateway!.token}@afk-gateway.afk-cell-fixture.svc.cluster.local:3128`);
    // The steps' proxy is the agent's step forwarder, with the build's step credential and no token.
    expect(secret.stringData[STEP_KEY]).toBe(`http://img-1:${credential}@afk-cell-agent.afk-cell-fixture.svc:8085`);
    expect(() => buildSecret(cfg, client, "afk-build-abc", "push-token", build.gateway!)).toThrow(/step credential/);
    expect(buildSecret(open, client, "afk-build-abc", "push-token", build.gateway!).stringData[PROXY_KEY]).toBeUndefined();
    expect(buildSecret(open, client, "afk-build-abc", "push-token", build.gateway!).stringData[STEP_KEY]).toBeUndefined();
    // buildx's gRPC to BuildKit honours the proxy variables, so BuildKit is kept off it.
    expect(e.NO_PROXY.split(",")).toContain("buildkit-fenced-c1.afk-cell-fixture.svc");
    // Its CA bundle under /tmp, which the builder (uid 1000) can write.
    expect(e.SSL_CERT_FILE).toBe("/tmp/afk-ca/bundle.crt");
    expect(e.NODE_EXTRA_CA_CERTS).toBe("/tmp/afk-ca/gateway.crt");
    expect(pod.metadata.labels[DNS_LABEL]).toBe("cell");
    expect(pod.spec.dnsConfig.nameservers).toEqual(["10.0.0.53"]);
  });

  it("reads images and Features through Zot's mirrors on a cell with registries of its own, and as before on any other (AFK-14923)", () => {
    const registries = JSON.stringify({ codeartifact: { domain: "afk-fixture", owner: "444455556666", region: "eu-west-2", npm: "npm", pypi: "pypi", assets: "assets-444455556666-eu-west-2" } });
    const own = readConfig({ ...env, CELL_REGISTRIES: registries, CELL_MIRRORS: JSON.stringify(["docker.io", "ghcr.io", "quay.io"]) });
    const e = envOf(buildPod(own, client, build, { name: "afk-build-abc", secret: "afk-build-abc", platform: "linux/arm64", net }).spec.containers[0]);
    expect(e.AFK_IMAGE_MIRRORS).toBe("docker.io,ghcr.io,quay.io");
    // The push forwarder it reads them through is kept off the proxy, as its pushes are.
    expect(e.NO_PROXY.split(",")).toContain("afk-cell-agent.afk-cell-fixture.svc");
    // A cell that names no registries of its own reads the public registries through the gateway, as before.
    expect(envOf(buildPod(cfg, client, build, { name: "afk-build-abc", secret: "afk-build-abc", platform: "linux/arm64", net }).spec.containers[0])).not.toHaveProperty("AFK_IMAGE_MIRRORS");
  });

  it("is never made open, and is as it was in a cell with no gateway", () => {
    expect(() => buildPod(cfg, client, { ...build, gateway: undefined }, { name: "afk-build-abc", secret: "afk-build-abc", platform: "linux/arm64", net })).toThrow(/no gateway token/);
    expect(() => buildPod({ ...cfg, fencedBuildkit: false }, client, build, { name: "afk-build-abc", secret: "afk-build-abc", platform: "linux/arm64", net })).toThrow(/no fenced BuildKit/);
    const plain = envOf(buildPod(open, client, build, { name: "afk-build-abc", secret: "afk-build-abc", platform: "linux/arm64" }).spec.containers[0]);
    expect(plain.AFK_BUILDKIT).toBe("tcp://buildkit.afk-cell-fixture.svc:1234");
    expect(plain.HTTPS_PROXY).toBeUndefined();
  });

  it("sets the fenced BuildKit's DNS, Zot's address and the sandbox before it scales up", () => {
    expect(fencedBuildkitPatch(cfg, net)).toMatchObject({
      dnsPolicy: "None",
      dnsConfig: { nameservers: ["10.0.0.53"] },
      hostAliases: [{ ip: "10.0.0.5", hostnames: ["zot.fixture.example.test"] }],
      runtimeClassName: null,
    });
    const kata = readConfig({ ...env, CELL_SANDBOX_RUNTIME_CLASS: "kata-vm-isolation" });
    expect(fencedBuildkitPatch(kata, net).runtimeClassName).toBe("kata-vm-isolation");
  });
});

// One client's unreviewed build never shares a BuildKit with another's
// (AFK-1532): no process namespace, so no `/proc/<pid>/environ` and the run's
// proxy token in it, and no cache, so no layer or cache mount it wrote.
describe("each client's own fenced BuildKit (AFK-1532)", () => {
  const other = { id: "c2", slug: "c2", name: "C2" };
  const template = {
    metadata: { name: "buildkit-fenced", annotations: { "afk.dev-squad.com/storage": "16Gi", "afk.dev-squad.com/storage-class": "fast" } },
    template: {
      metadata: { labels: { app: "buildkit-fenced", [DNS_LABEL]: "cell" }, annotations: { "container.apparmor.security.beta.kubernetes.io/buildkitd": "unconfined" } },
      spec: { containers: [{ name: "buildkitd", image: "moby/buildkit:rootless" }], volumes: [{ name: "config", configMap: { name: "buildkitd-fenced" } }] },
    },
  };
  const kinds = (c: typeof client) => Object.fromEntries(fencedBuildkitManifests(cfg, c, template, net).map((m) => [m.body.kind, m.body]));

  it("gives each client its own daemon, disk, address and way in", () => {
    const a = kinds(client);
    const b = kinds(other);
    expect(a.Deployment.metadata.name).toBe("buildkit-fenced-c1");
    expect(b.Deployment.metadata.name).toBe("buildkit-fenced-c2");
    // Its own pods, never the other client's.
    expect(a.Deployment.spec.selector.matchLabels).toEqual({ app: "buildkit-fenced", "afk.dev-squad.com/client": "c1" });
    expect(a.Service.spec.selector).toEqual(a.Deployment.spec.selector.matchLabels);
    expect(a.Deployment.spec.template.metadata.labels).toMatchObject({ ...a.Deployment.spec.selector.matchLabels, [DNS_LABEL]: "cell" });
    // Its own cache: a disk of the template's size and class, mounted as its state.
    expect(a.PersistentVolumeClaim.metadata.name).toBe("buildkit-fenced-c1-state");
    expect(a.PersistentVolumeClaim.spec).toMatchObject({ storageClassName: "fast", resources: { requests: { storage: "16Gi" } } });
    const claim = (d: any) => d.spec.template.spec.volumes.find((v: any) => v.name === "state").persistentVolumeClaim.claimName;
    expect(claim(a.Deployment)).toBe("buildkit-fenced-c1-state");
    expect(claim(b.Deployment)).toBe("buildkit-fenced-c2-state");
    // Only its own client's builds namespace reaches it.
    expect(a.NetworkPolicy.spec.podSelector.matchLabels).toEqual(a.Deployment.spec.selector.matchLabels);
    expect(a.NetworkPolicy.spec.ingress).toEqual([
      {
        from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "fixture-c1-builds" } }, podSelector: { matchLabels: { "afk.dev-squad.com/task": "build" } } }],
        ports: [{ port: 1234, protocol: "TCP" }],
      },
    ]);
    // And each client's build and check images are sent to its own.
    const addr = (c: typeof client) => envOf(buildPod(cfg, c, build, { name: "afk-build-abc", secret: "afk-build-abc", platform: "linux/arm64", net }).spec.containers[0]).AFK_BUILDKIT;
    expect(addr(client)).toBe("tcp://buildkit-fenced-c1.afk-cell-fixture.svc:1234");
    expect(addr(other)).toBe("tcp://buildkit-fenced-c2.afk-cell-fixture.svc:1234");
  });

  it("carries the agent's DNS, Zot's address and the sandbox, and leaves its scale to the agent", () => {
    const d = kinds(client).Deployment;
    expect(d.spec.replicas).toBeUndefined();
    expect(d.spec.template.spec).toMatchObject({ dnsPolicy: "None", dnsConfig: { nameservers: ["10.0.0.53"] }, hostAliases: [{ ip: "10.0.0.5", hostnames: ["zot.fixture.example.test"] }] });
    expect(d.spec.template.spec).not.toHaveProperty("runtimeClassName");
    const kata = readConfig({ ...env, CELL_SANDBOX_RUNTIME_CLASS: "kata-vm-isolation" });
    expect(fencedBuildkitManifests(kata, client, template, net).find((m) => m.body.kind === "Deployment")!.body.spec.template.spec.runtimeClassName).toBe("kata-vm-isolation");
    expect(() => fencedBuildkitManifests(cfg, client, { template: { spec: {} } }, net)).toThrow(/no fenced BuildKit pod/);
  });

  it("is made for a client's build, and removed with its disk once its hub releases the client (AFK-3154)", async () => {
    const calls: string[] = [];
    const kube = {
      get: async (p: string) => (calls.push(`get ${p}`), p.endsWith("/podtemplates/buildkit-fenced") ? template : { status: { readyReplicas: 1 } }),
      apply: async (p: string) => void calls.push(`apply ${p}`),
      patch: async (p: string) => void (p.endsWith("/scale") && calls.push(`scale ${p}`)),
      list: async (p: string) => (
        calls.push(`list ${decodeURIComponent(p)}`),
        p.includes("/persistentvolumeclaims")
          ? [
              { metadata: { name: "buildkit-fenced-c1-state", labels: { "afk.dev-squad.com/client": "c1" } } },
              { metadata: { name: "buildkit-fenced-c2-state", labels: { "afk.dev-squad.com/client": "c2" } } },
            ]
          : [
              { metadata: { name: "buildkit-fenced-c1", labels: { "afk.dev-squad.com/client": "c1" } } },
              { metadata: { name: "buildkit-fenced-c2", labels: { "afk.dev-squad.com/client": "c2" } } },
              // A sandboxed cell's, whose state is in memory and has no disk (AFK-3011).
              { metadata: { name: "buildkit-fenced-c3", labels: { "afk.dev-squad.com/client": "c3" } } },
            ]
      ),
      remove: async (p: string) => void calls.push(`remove ${p}`),
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.fencedNet = async () => net;
    expect(await agent.withBuildKit(wayOut(cfg, "toolchain-build", build, client), async () => "built")).toBe("built");
    const ns = "/namespaces/afk-cell-fixture";
    expect(calls.filter((c) => !c.startsWith("get /apis/apps"))).toEqual([
      // Its claim first, for a grown disk that waits for a detach (AFK-10765).
      `get /api/v1${ns}/persistentvolumeclaims/buildkit-fenced-c1-state`,
      `get /api/v1${ns}/podtemplates/buildkit-fenced`,
      `apply /api/v1${ns}/persistentvolumeclaims/buildkit-fenced-c1-state`,
      `apply /apis/apps/v1${ns}/deployments/buildkit-fenced-c1`,
      `apply /api/v1${ns}/services/buildkit-fenced-c1`,
      `apply /apis/networking.k8s.io/v1${ns}/networkpolicies/buildkit-fenced-c1`,
      `scale /apis/apps/v1${ns}/deployments/buildkit-fenced-c1/scale`,
    ]);
    calls.length = 0;
    // Released from nobody: c2's is unclaimed, and kept.
    await agent.removeFencedBuildkits(new Set());
    expect(calls.filter((c) => c.startsWith("remove"))).toEqual([]);
    calls.length = 0;
    await agent.removeFencedBuildkits(new Set(["c2", "c3"]));
    expect(calls).toEqual([
      `list /api/v1${ns}/persistentvolumeclaims?labelSelector=app=buildkit-fenced,afk.dev-squad.com/client`,
      `list /apis/apps/v1${ns}/deployments?labelSelector=app=buildkit-fenced,afk.dev-squad.com/client`,
      `remove /apis/apps/v1${ns}/deployments/buildkit-fenced-c2`,
      `remove /api/v1${ns}/services/buildkit-fenced-c2`,
      `remove /apis/networking.k8s.io/v1${ns}/networkpolicies/buildkit-fenced-c2`,
      `remove /api/v1${ns}/persistentvolumeclaims/buildkit-fenced-c2-state`,
      // Found by its Deployment, with no disk to remove.
      `remove /apis/apps/v1${ns}/deployments/buildkit-fenced-c3`,
      `remove /api/v1${ns}/services/buildkit-fenced-c3`,
      `remove /apis/networking.k8s.io/v1${ns}/networkpolicies/buildkit-fenced-c3`,
    ]);
  });

  it("makes no disk for a template whose state is in memory, and keeps its own state volume (AFK-3011)", () => {
    const memory = {
      metadata: { name: "buildkit-fenced-sandboxed", annotations: { "afk.dev-squad.com/state": "memory" } },
      template: {
        ...template.template,
        spec: { ...template.template.spec, volumes: [...template.template.spec.volumes, { name: "state", emptyDir: { medium: "Memory", sizeLimit: "4Gi" } }] },
      },
    };
    const kata = readConfig({ ...env, CELL_SANDBOX_RUNTIME_CLASS: "kata-vm-isolation" });
    const ms = fencedBuildkitManifests(kata, client, memory, net);
    expect(ms.map((m) => m.body.kind)).toEqual(["Deployment", "Service", "NetworkPolicy"]);
    const vols = ms[0].body.spec.template.spec.volumes;
    expect(vols.find((v: any) => v.name === "state")).toEqual({ name: "state", emptyDir: { medium: "Memory", sizeLimit: "4Gi" } });
    expect(JSON.stringify(vols)).not.toContain("persistentVolumeClaim");
  });

  it("is copied from the rootful template in a sandboxed cell, and refuses to build without it (AFK-3011)", async () => {
    const kata = readConfig({ ...env, CELL_SANDBOX_RUNTIME_CLASS: "kata-vm-isolation" });
    expect(fencedBuildkitTemplate(cfg)).toBe("buildkit-fenced");
    expect(fencedBuildkitTemplate(kata)).toBe("buildkit-fenced-sandboxed");
    const read: string[] = [];
    const kube = (has: boolean) =>
      ({
        get: async (p: string) => (read.push(p), p.includes("/podtemplates/") ? (has ? template : null) : { status: { readyReplicas: 1 } }),
        apply: async () => {},
        patch: async () => {},
      }) as unknown as Kube;
    const agent = new Agent(kata, kube(true));
    agent.fencedNet = async () => net;
    expect(await agent.withBuildKit(wayOut(kata, "toolchain-build", build, client), async () => "built")).toBe("built");
    expect(read.filter((p) => p.includes("/podtemplates/"))).toEqual(["/api/v1/namespaces/afk-cell-fixture/podtemplates/buildkit-fenced-sandboxed"]);
    // A fence older than the template never falls back to the rootless pod, which can't start under Kata.
    const old = new Agent(kata, kube(false));
    old.fencedNet = async () => net;
    await expect(old.withBuildKit(wayOut(kata, "toolchain-build", build, client), async () => "built")).rejects.toThrow(/no buildkit-fenced-sandboxed to copy/);
  });
});

describe("checks' and builds' namespaces behind the gateway (AFK-1457)", () => {
  const egressOf = (purpose: "checks" | "builds", c = cfg) => clientManifests(c, client, purpose).find((m) => m.body.kind === "NetworkPolicy")!.body.spec;
  const to = (spec: any) => spec.egress.map((r: any) => [r.to[0].podSelector?.matchLabels?.app ?? "ipBlock", ...(r.ports ?? []).map((p: any) => p.port)].join(":"));

  it("reach only the agent's forwarders, the resolver, the gateway's proxy, and Zot or the fenced BuildKit", () => {
    const checks = egressOf("checks");
    expect(checks.ingress).toEqual([]);
    expect(to(checks)).toEqual(["afk-cell-agent:8082", "afk-dns:5353:5353", "afk-gateway:3128", "zot:5000"]);
    const builds = egressOf("builds");
    expect(to(builds)).toEqual(["afk-cell-agent:8082:8084", "afk-dns:5353:5353", "afk-gateway:3128", "buildkit-fenced:1234"]);
    // Its own client's fenced BuildKit, never another's (AFK-1532).
    expect(builds.egress[3].to[0].podSelector.matchLabels).toEqual({ app: "buildkit-fenced", "afk.dev-squad.com/client": "c1" });
    // Never the gateway's model listener, never an address outside the cell, never the cluster's DNS.
    for (const s of [checks, builds]) {
      expect(JSON.stringify(s)).not.toContain("8080");
      expect(JSON.stringify(s)).not.toContain("ipBlock");
      expect(JSON.stringify(s)).not.toContain("kube-dns");
    }
  });

  it("keep their old reach in a cell with no gateway", () => {
    expect(JSON.stringify(egressOf("checks", open))).toContain("0.0.0.0/0");
  });
});

describe("the gateway's refusals for checks and builds (AFK-1457)", () => {
  const orders: GatewayOrders = {
    publicKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString(),
    revoked: {},
    base: [{ host: "registry.npmjs.org", mode: "tunnel" }],
    clients: [{ id: "c1", products: [{ id: "p1", open: false, entries: [] }, { id: "p1", job: "check", open: false, entries: [] }], model: null }],
    credentials: [],
  };

  it("give a check or a build no model, and mark its private hosts for refusal after its identity is set", () => {
    const lua = tokenLua(orders, false);
    expect(lua).toContain('local UNREVIEWED = {["check"]=true,["build"]=true,["environment"]=true,["replay"]=true}');
    expect(lua).toContain("a check, a build or a Do environment reaches no model");
    // Marked, never answered in Lua: the route's 403 is logged under the run.
    expect(lua.indexOf('hd:replace("x-afk-refuse"')).toBeGreaterThan(lua.indexOf("pcall(identity"));
    expect(lua).toContain('hd:remove("x-afk-refuse")');
  });

  it("refuse a marked request on every host before any list is read, and strip the mark upstream", () => {
    const f = renderGateway(orders, new Set(), new Set()).files;
    // The proxy's routes, which its listener reads by RDS (AFK-8921).
    const config = JSON.parse(f[PROXY_ROUTES]).resources[0];
    for (const v of config.virtual_hosts as any[]) {
      expect(v.routes[0].match.headers).toEqual([{ name: "x-afk-refuse", string_match: { exact: "1" } }]);
      expect(v.routes[0].direct_response.status).toBe(403);
      expect(v.routes[1].match.headers[0].name).toBe("x-afk-refuse");
    }
    // Stripped once for every host, on the route config (AFK-7821).
    expect(config.request_headers_to_remove).toContain("x-afk-refuse");
  });
});

// The fenced BuildKit's runc wrapper (AFK-1604), on a spec as BuildKit 0.34
// writes it (compact JSON), with a stand-in for runc.
const WRAPPER = path.join(__dirname, "../deploy/cell/chart/scripts/afk-runc.sh");

describe("the fenced BuildKit's RUN steps trust the cell's CA (AFK-1604)", () => {
  const spec = (env: string[], mounts = [{ destination: "/proc", type: "bind", source: "/proc", options: ["rbind"] }, { destination: "/dev", type: "tmpfs", source: "tmpfs", options: ["nosuid", "mode=755"] }, { destination: "/dev/pts", type: "devpts", source: "devpts", options: ["gid=5"] }]) =>
    JSON.stringify({ ociVersion: "1.3.0", process: { args: ["/bin/sh", "-c", 'echo "env":[ SSL_CERT_FILE=x'], env, cwd: "/" }, root: { path: "rootfs" }, mounts });
  // `root` is the step's root, as BuildKit mounts it in the bundle: a file's
  // text, or a symlink's target. The stand-in runc runs `step` there, with
  // $SEEN to copy what the step saw into, and exits with `exit`.
  type Root = { files?: Record<string, string | { link: string }>; step?: string; exit?: number };
  const runc = (config: string, args: (bundle: string) => string[], ca = "CA PEM", root: Root = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-runc-"));
    try {
      mkdirSync(path.join(dir, "bundle/rootfs"), { recursive: true });
      mkdirSync(path.join(dir, "ca"));
      mkdirSync(path.join(dir, "outside"));
      writeFileSync(path.join(dir, "outside/ca-certificates.crt"), "OUT\n");
      writeFileSync(path.join(dir, "bundle/config.json"), config);
      if (ca) writeFileSync(path.join(dir, "ca/ca.crt"), ca);
      for (const [f, v] of Object.entries(root.files ?? {})) {
        const at = path.join(dir, "bundle/rootfs", f);
        mkdirSync(path.dirname(at), { recursive: true });
        if (typeof v === "string") {
          writeFileSync(at, v);
          utimesSync(at, 1_000_000, 1_000_000);
        } else symlinkSync(v.link.replace("$OUTSIDE", path.join(dir, "outside")), at);
      }
      writeFileSync(path.join(dir, "runc"), `#!/bin/sh\necho "runc $*"\ncd "${path.join(dir, "bundle/rootfs")}" && ${root.step ?? ":"}\nexit ${root.exit ?? 0}\n`, { mode: 0o755 });
      let out = "";
      let status = 0;
      try {
        out = execFileSync("sh", [WRAPPER, ...args(path.join(dir, "bundle"))], { encoding: "utf8", stdio: "pipe", env: { ...process.env, AFK_RUNC: path.join(dir, "runc"), AFK_CA_DIR: path.join(dir, "ca"), SEEN: path.join(dir, "seen") } });
      } catch (e: any) {
        status = e.status;
        out = String(e.stderr);
      }
      const read = (f: string) => (existsSync(f) && statSync(f).isFile() ? readFileSync(f, "utf8") : null);
      const after = Object.fromEntries(Object.keys(root.files ?? {}).map((f) => [f, read(path.join(dir, "bundle/rootfs", f))]));
      const mtime = Object.fromEntries(Object.keys(after).filter((f) => after[f] !== null).map((f) => [f, statSync(path.join(dir, "bundle/rootfs", f)).mtimeMs]));
      return { out, status, spec: JSON.parse(readFileSync(path.join(dir, "bundle/config.json"), "utf8")), ca: path.join(dir, "ca"), after, mtime, seen: read(path.join(dir, "seen")), bundle: readdirSync(path.join(dir, "bundle")), outside: read(path.join(dir, "outside/ca-certificates.crt")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const run = (b: string) => ["--log", "/x/runc-log.json", "--log-format", "json", "run", "--bundle", b, "--keep", "abc"];

  it("binds the CA into each step's /dev and names it where the step doesn't, then runs runc as asked", () => {
    const r = runc(spec(["PATH=/bin", "SSL_CERT_FILE=/own.pem"]), run);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/^runc --log \/x\/runc-log.json --log-format json run --bundle \S+ --keep abc$/m);
    expect(r.spec.mounts.map((m: any) => m.destination)).toEqual(["/proc", "/dev", "/dev/afk-gateway", "/dev/pts"]);
    expect(r.spec.mounts[2]).toEqual({ destination: "/dev/afk-gateway", type: "bind", source: r.ca, options: ["rbind", "ro", "nosuid", "nodev", "noexec"] });
    // The image's own bundle stays its own; the rest point at the CA's.
    expect(r.spec.process.env).toEqual([
      "CURL_CA_BUNDLE=/dev/afk-gateway/bundle.crt",
      "GIT_SSL_CAINFO=/dev/afk-gateway/bundle.crt",
      "REQUESTS_CA_BUNDLE=/dev/afk-gateway/bundle.crt",
      "CARGO_HTTP_CAINFO=/dev/afk-gateway/bundle.crt",
      "NODE_EXTRA_CA_CERTS=/dev/afk-gateway/ca.crt",
      "PATH=/bin",
      "SSL_CERT_FILE=/own.pem",
    ]);
    // A string that looks like the env is left as it is.
    expect(r.spec.process.args).toEqual(["/bin/sh", "-c", 'echo "env":[ SSL_CERT_FILE=x']);
  });

  it("fills an empty env, and leaves every other runc call alone", () => {
    expect(runc(spec([]), run).spec.process.env).toHaveLength(6);
    const del = runc(spec(["PATH=/bin"]), () => ["--log", "/x", "delete", "abc"]);
    expect(del.out.trim()).toBe("runc --log /x delete abc");
    // With no CA written, a step runs as BuildKit made it, and an inspected host fails it closed.
    expect(runc(spec(["PATH=/bin"]), run, "").spec.process.env).toEqual(["PATH=/bin"]);
  });

  // Node's fetch, corepack's since 0.35, takes the step's *_proxy args only with NODE_USE_ENV_PROXY=1 (AFK-4984).
  it("turns Node's proxy on where the step keeps loopback off the proxy, and keeps a step's own setting", () => {
    const LOOP = "NO_PROXY=localhost,127.0.0.1,::1,zot.example.test";
    const env = (e: string[]) => runc(spec(e), run).spec.process.env as string[];
    const on = env(["PATH=/bin", "HTTPS_PROXY=http://gw:3128", LOOP]);
    expect(on.filter((v) => v.startsWith("NODE_USE_ENV_PROXY="))).toEqual(["NODE_USE_ENV_PROXY=1"]);
    // The CA variables are as they were.
    expect(on.filter((v) => v.includes("/dev/afk-gateway/"))).toHaveLength(6);
    expect(env(["HTTPS_PROXY=http://gw:3128", "no_proxy=localhost,127.0.0.1,::1"])).toContain("NODE_USE_ENV_PROXY=1");
    // As a Do's environment's build hands its steps the proxy, its NO_PROXY among them.
    const way = wayOut(cfg, "env-build", { env: "do-afk-1", gateway } as any, client);
    expect(env(Object.entries(way.proxy).filter(([k]) => /^(https?_proxy|no_proxy)$/i.test(k)).map(([k, v]) => `${k}=${v}`))).toContain("NODE_USE_ENV_PROXY=1");
    // A step's own value, 0 or empty, stays as it set it.
    for (const own of ["NODE_USE_ENV_PROXY=0", "NODE_USE_ENV_PROXY="]) expect(env([LOOP, own]).filter((v) => v.startsWith("NODE_USE_ENV_PROXY="))).toEqual([own]);
    // Without loopback in NO_PROXY, Node would send a step's own local server to the proxy, so it stays off.
    for (const e of [["HTTPS_PROXY=http://gw:3128"], ["NO_PROXY=localhost,127.0.0.1"], ["NO_PROXY=localhost,127.0.0.1,::1.example"]]) expect(env(e).some((v) => v.startsWith("NODE_USE_ENV_PROXY="))).toBe(false);
  });

  const DEBIAN = "etc/ssl/certs/ca-certificates.crt";
  const see = (f: string) => `cp ${f} "$SEEN"`;

  it("adds the CA to the image's own bundle while the step runs, then puts the bundle back as it was", () => {
    const r = runc(spec(["PATH=/bin"]), run, "CA PEM\n", { files: { [DEBIAN]: "ROOTS\n" }, step: see(DEBIAN) });
    expect(r.status).toBe(0);
    expect(r.seen).toBe("ROOTS\nCA PEM\n");
    expect(r.after[DEBIAN]).toBe("ROOTS\n");
    // Its times too, so a layer differ that compares them sees nothing new.
    expect(r.mtime[DEBIAN]).toBe(1_000_000_000);
    // Nothing of the wrapper's is left beside the spec.
    expect(r.bundle.sort()).toEqual(["config.json", "rootfs"]);
  });

  it("starts the CA on a line of its own", () => {
    expect(runc(spec([]), run, "CA PEM\n", { files: { [DEBIAN]: "ROOTS" }, step: see(DEBIAN) }).seen).toBe("ROOTS\nCA PEM\n");
  });

  it("keeps what a step appends after the CA, and a bundle a step rewrote (update-ca-certificates' rename), with the step's exit", () => {
    const appended = runc(spec([]), run, "CA PEM\n", { files: { [DEBIAN]: "ROOTS\n" }, step: `printf 'MINE\\n' >> ${DEBIAN}` });
    expect(appended.after[DEBIAN]).toBe("ROOTS\nMINE\n");
    const renamed = runc(spec([]), run, "CA PEM\n", { files: { [DEBIAN]: "ROOTS\n" }, step: `printf 'NEW ROOTS\\n' > ${DEBIAN}.new && mv -f ${DEBIAN}.new ${DEBIAN}`, exit: 3 });
    expect(renamed.status).toBe(3);
    expect(renamed.after[DEBIAN]).toBe("NEW ROOTS\n");
  });

  it("adds it once to a RHEL bundle, whichever names reach it", () => {
    const pem = "etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem";
    const r = runc(spec([]), run, "CA PEM\n", { files: { [pem]: "ROOTS\n", "etc/pki/tls/certs/ca-bundle.crt": { link: "../../ca-trust/extracted/pem/tls-ca-bundle.pem" } }, step: see("etc/pki/tls/certs/ca-bundle.crt") });
    expect(r.seen).toBe("ROOTS\nCA PEM\n");
    expect(r.after[pem]).toBe("ROOTS\n");
  });

  it("touches no bundle reached through a symlink, which could lead out of the step's root", () => {
    const r = runc(spec([]), run, "CA PEM\n", { files: { "etc/ssl/certs": { link: "$OUTSIDE" } } });
    expect(r.status).toBe(0);
    expect(r.outside).toBe("OUT\n");
    const linked = runc(spec([]), run, "CA PEM\n", { files: { [DEBIAN]: { link: "$OUTSIDE/ca-certificates.crt" } } });
    expect(linked.outside).toBe("OUT\n");
  });

  it("leaves the bundle alone where runc doesn't wait on the step, and runs runc as asked", () => {
    for (const args of [(b: string) => ["run", "--detach", "--bundle", b, "abc"], (b: string) => ["create", "--bundle", b, "abc"]]) {
      const r = runc(spec([]), args, "CA PEM\n", { files: { [DEBIAN]: "ROOTS\n" }, step: see(DEBIAN) });
      expect(r.seen).toBe("ROOTS\n");
      expect(r.spec.process.env).toHaveLength(6);
    }
  });

  it("refuses to run a step whose spec has no /dev tmpfs, rather than running it without the CA", () => {
    const r = runc(spec(["PATH=/bin"], []), run);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/no \/dev tmpfs/);
    expect(r.spec.process.env).toEqual(["PATH=/bin"]);
  });
});

describe("a check's commands trust the cell's CA in the image's own bundle (AFK-2846)", () => {
  // caScript run with sh, its absolute paths moved under a temporary root.
  const script = (root: string, ca: string) => {
    const moved = caScript().replaceAll("/etc/", `${root}/etc/`).replaceAll(RUN_CA.dir, `${root}${RUN_CA.dir}`);
    execFileSync("sh", ["-c", moved], { env: { ...process.env, AFK_GATEWAY_CA: ca } });
  };
  const CA = "-----BEGIN CERTIFICATE-----\nGATEWAY\n-----END CERTIFICATE-----";

  it("appends the CA once to each system bundle it may write, after the bundle it points the variables at", () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-check-ca-"));
    try {
      mkdirSync(path.join(root, "etc/ssl/certs"), { recursive: true });
      mkdirSync(path.join(root, "etc/pki/tls/certs"), { recursive: true });
      writeFileSync(path.join(root, "etc/ssl/certs/ca-certificates.crt"), "ROOTS");
      writeFileSync(path.join(root, "etc/pki/tls/certs/ca-bundle.crt"), "READ ONLY\n", { mode: 0o444 });
      script(root, CA);
      expect(readFileSync(path.join(root, "afk-ca/bundle.crt"), "utf8")).toBe(`ROOTS\n${CA}\n`);
      script(root, CA);
      expect(readFileSync(path.join(root, "etc/ssl/certs/ca-certificates.crt"), "utf8")).toBe(`ROOTS\n${CA}\n`);
      // Root may write it all the same.
      if (process.getuid?.() !== 0) expect(readFileSync(path.join(root, "etc/pki/tls/certs/ca-bundle.crt"), "utf8")).toBe("READ ONLY\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves the system bundle alone while the pod has no CA", () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-check-ca-"));
    try {
      mkdirSync(path.join(root, "etc/ssl/certs"), { recursive: true });
      writeFileSync(path.join(root, "etc/ssl/certs/ca-certificates.crt"), "ROOTS\n");
      script(root, "");
      expect(readFileSync(path.join(root, "etc/ssl/certs/ca-certificates.crt"), "utf8")).toBe("ROOTS\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell chart's fenced BuildKit (AFK-1457)", () => {
  const render = (values: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-fenced-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", "part=cell"]);
      return out.split(/\n---\n/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
`;
  const of = (docs: string[], kind: string, name: string) => docs.find((d) => d.includes(`kind: ${kind}\n`) && d.includes(`\n  name: ${name}\n`)) ?? "";

  it("pulls only through Zot's mirrors, holds no credential, and is named to the agent", () => {
    const docs = render(`${base}sessions: { memory: 12Gi }\n`);
    const toml = of(docs, "ConfigMap", "buildkitd-fenced");
    expect(toml).toContain('[registry."docker.io"]\n      mirrors = ["zot.fixture.example.test/mirror/docker.io"]');
    expect(toml).toContain('[registry."ghcr.io"]');
    // One per client, which the agent makes from this template (AFK-1532): the chart runs no shared one.
    expect(of(docs, "Deployment", "buildkit-fenced")).toBe("");
    expect(of(docs, "PersistentVolumeClaim", "buildkit-fenced-state")).toBe("");
    const tpl = of(docs, "PodTemplate", "buildkit-fenced");
    expect(tpl).not.toContain("zot-builder");
    expect(tpl).not.toContain("_PROXY");
    expect(of(docs, "Deployment", "afk-cell-agent")).toContain('CELL_BUILDKIT_FENCED, value: "1"');
    // The API server refuses a PodTemplate with a mount whose volume it doesn't carry (AFK-1558).
    const spec = parseYaml(tpl).template.spec;
    const volumes = spec.volumes.map((v: any) => v.name);
    for (const m of spec.containers.flatMap((c: any) => c.volumeMounts)) expect(volumes).toContain(m.name);
    // The agent's copy of the rendered template is a client's own daemon on its own disk.
    const d = fencedBuildkitManifests(cfg, client, parseYaml(tpl), net).find((m) => m.body.kind === "Deployment")!.body;
    const c = d.spec.template.spec.containers[0];
    expect(c.args).toContain("--oci-worker-no-process-sandbox");
    expect(c.volumeMounts.map((m: any) => m.name)).toEqual(["state", "config", "gateway-ca"]);
    expect(d.spec.template.spec.volumes).toEqual([
      { name: "config", configMap: { name: "buildkitd-fenced", defaultMode: 0o555 } },
      { name: "gateway-ca", emptyDir: { sizeLimit: "1Mi" } },
      { name: "state", persistentVolumeClaim: { claimName: "buildkit-fenced-c1-state" } },
    ]);
    expect(fencedBuildkitManifests(cfg, client, parseYaml(tpl), net).find((m) => m.body.kind === "PersistentVolumeClaim")!.body.spec).toMatchObject({ storageClassName: "managed-csi", resources: { requests: { storage: "32Gi" } } });
  });

  it("runs its RUN steps through the runc wrapper, with the CA the agent gives its init container (AFK-1604)", () => {
    const docs = render(`${base}sessions: { memory: 12Gi }\n`);
    const cm = parseYaml(of(docs, "ConfigMap", "buildkitd-fenced"));
    expect(cm.data["afk-runc"]).toBe(readFileSync(WRAPPER, "utf8"));
    const tpl = parseYaml(of(docs, "PodTemplate", "buildkit-fenced"));
    const args: string[] = tpl.template.spec.containers[0].args;
    expect(args[args.indexOf("--oci-worker-binary") + 1]).toBe("/etc/buildkit/afk-runc");
    const d = fencedBuildkitManifests(cfg, client, tpl, net, "CA PEM").find((m) => m.body.kind === "Deployment")!.body;
    const init = d.spec.template.spec.initContainers;
    expect(init.map((c: any) => c.name)).toEqual(["gateway-ca"]);
    expect(init[0].env).toEqual([{ name: "AFK_GATEWAY_CA", value: "CA PEM" }]);
    expect(init[0].volumeMounts).toEqual([{ name: "gateway-ca", mountPath: "/opt/afk-gateway" }]);
    expect(d.spec.template.spec.containers[0].volumeMounts).toContainEqual({ name: "gateway-ca", mountPath: "/opt/afk-gateway", readOnly: true });
  });

  it("reaches only the agent's step and push forwarders, the resolver and Zot, never the gateway, and is outside the cell's wide egress (AFK-10183)", () => {
    const docs = render(`${base}sessions: { memory: 12Gi }\n`);
    const policy = of(docs, "NetworkPolicy", "buildkit-fenced");
    const egress = parseYaml(policy).spec.egress;
    expect(egress).toEqual([
      { to: [{ podSelector: { matchLabels: { app: "afk-dns" } } }], ports: [{ port: 5353, protocol: "UDP" }, { port: 5353, protocol: "TCP" }] },
      { to: [{ podSelector: { matchLabels: { app: "zot" } } }], ports: [{ port: 5000, protocol: "TCP" }] },
      { to: [{ podSelector: { matchLabels: { app: "afk-cell-agent" } } }], ports: [{ port: 8084, protocol: "TCP" }, { port: 8085, protocol: "TCP" }] },
    ]);
    // The step forwarder's port on the agent takes the fenced BuildKit alone.
    const agent = parseYaml(of(docs, "NetworkPolicy", "afk-cell-agent")).spec.ingress;
    expect(agent.filter((r: any) => (r.ports ?? []).some((p: any) => p.port === 8085))).toEqual([{ from: [{ podSelector: { matchLabels: { app: "buildkit-fenced" } } }], ports: [{ port: 8085 }] }]);
    const service = parseYaml(of(docs, "Service", "afk-cell-agent"));
    expect(service.spec.ports).toContainEqual({ name: "steps", port: 8085, targetPort: "steps" });
    expect(of(docs, "Deployment", "afk-cell-agent")).toContain("{ name: steps, containerPort: 8085 }");
    // Only the agent comes in here; each client's own builds come in by the agent's policy beside each (AFK-1532).
    const ingress = policy.slice(policy.indexOf("ingress:"), policy.indexOf("egress:"));
    expect(ingress.match(/(app|purpose): [a-z-]+/g)).toEqual(["app: afk-cell-agent"]);
    expect(of(docs, "NetworkPolicy", "afk-cell-egress")).toContain("values: [afk-dns, buildkit-fenced]");
    // The gateway takes checks', builds' and the step forwarder's requests on its proxy alone, and none of the fenced BuildKit's.
    const gw = parseYaml(of(docs, "NetworkPolicy", "afk-gateway")).spec.ingress;
    const proxy = gw.find((r: any) => r.from.some((f: any) => f.namespaceSelector?.matchLabels?.["afk.dev-squad.com/purpose"] === "checks"));
    expect(proxy.ports).toEqual([{ port: 3128 }]);
    expect(proxy.from).toContainEqual({ podSelector: { matchLabels: { app: "afk-cell-agent" } } });
    expect(JSON.stringify(gw)).not.toContain("buildkit-fenced");
  });

  it("runs rootful in a sandboxed cell, adding SYS_ADMIN alone or, by its flag, privileged (AFK-3011)", () => {
    const docs = render(`${base}sessions: { memory: 12Gi }\n`);
    const tpl = parseYaml(of(docs, "PodTemplate", "buildkit-fenced-sandboxed"));
    expect(tpl.template.metadata.labels).toEqual(parseYaml(of(docs, "PodTemplate", "buildkit-fenced")).template.metadata.labels);
    const spec = tpl.template.spec;
    const volumes = spec.volumes.map((v: any) => v.name);
    for (const m of spec.containers.flatMap((c: any) => c.volumeMounts)) expect(volumes).toContain(m.name);
    const c = spec.containers[0];
    expect(c.name).toBe("buildkitd");
    expect(c.image).toMatch(/^docker\.io\/moby\/buildkit:v[0-9.]+@sha256:/);
    expect(c.securityContext).toMatchObject({ runAsUser: 0, capabilities: { add: ["SYS_ADMIN"] } });
    expect(c.securityContext).not.toHaveProperty("privileged");
    // Its RUN steps get their own namespaces from BuildKit's runc, through the CA wrapper.
    expect(c.args).not.toContain("--oci-worker-no-process-sandbox");
    expect(c.args[c.args.indexOf("--oci-worker-binary") + 1]).toBe("/etc/buildkit/afk-runc");
    expect(c.volumeMounts).toContainEqual({ name: "state", mountPath: "/var/lib/buildkit" });
    expect(spec.initContainers.map((i: any) => i.name)).toEqual(["gateway-ca"]);
    expect(spec.initContainers[0].securityContext).toMatchObject({ runAsUser: 1000, allowPrivilegeEscalation: false });
    // The agent's copy under Kata names the sandbox's RuntimeClass, which admission holds it to.
    const kata = readConfig({ ...env, CELL_SANDBOX_RUNTIME_CLASS: "kata-vm-isolation" });
    const d = fencedBuildkitManifests(kata, client, tpl, net).find((m) => m.body.kind === "Deployment")!.body;
    expect(d.spec.template.spec.runtimeClassName).toBe("kata-vm-isolation");
    expect(d.spec.template.metadata.labels.app).toBe("buildkit-fenced");
    const priv = parseYaml(of(render(`${base}sessions: { memory: 12Gi }\nbuildkit: { fenced: { sandboxed: { privileged: true } } }\n`), "PodTemplate", "buildkit-fenced-sandboxed"));
    expect(priv.template.spec.containers[0].securityContext.privileged).toBe(true);
    expect(priv.template.spec.containers[0].securityContext).not.toHaveProperty("capabilities");
  });

  it("keeps a sandboxed cell's state in its pod's memory, which its limit holds, never on a disk (AFK-3011)", () => {
    const kata = `${base}sessions: { memory: 12Gi }\nsandbox: { runtimeClassName: kata-vm-isolation }\n`;
    const docs = render(kata);
    const tpl = parseYaml(of(docs, "PodTemplate", "buildkit-fenced-sandboxed"));
    // Under AKS's Kata a disk reaches the guest over virtiofs, with no extended attributes.
    expect(tpl.metadata.annotations).toEqual({ "afk.dev-squad.com/state": "memory" });
    expect(tpl.template.spec.volumes.find((v: any) => v.name === "state")).toEqual({ name: "state", emptyDir: { medium: "Memory", sizeLimit: "3Gi" } });
    const c = tpl.template.spec.containers[0];
    expect(c.args[c.args.indexOf("--config") + 1]).toBe("/etc/buildkit/buildkitd-sandboxed.toml");
    expect(c.resources.limits.memory).toBe("6Gi");
    // Its state is half its limit, all the guest's tmpfs holds (AFK-8053), and its GC holds the cache to half of that; the disk's is unchanged.
    const cm = parseYaml(of(docs, "ConfigMap", "buildkitd-fenced"));
    expect(cm.data["buildkitd-sandboxed.toml"]).toContain('maxUsedSpace = "1536MB"');
    expect(cm.data["buildkitd-sandboxed.toml"]).toContain('minFreeSpace = "384MB"');
    expect(cm.data["buildkitd.toml"]).toContain('maxUsedSpace = "16GB"');
    expect(cm.data["buildkitd-sandboxed.toml"].slice(cm.data["buildkitd-sandboxed.toml"].indexOf("# The agent's push"))).toBe(cm.data["buildkitd.toml"].slice(cm.data["buildkitd.toml"].indexOf("# The agent's push")));
    // The agent's copy of it gets no disk.
    const kataCfg = readConfig({ ...env, CELL_SANDBOX_RUNTIME_CLASS: "kata-vm-isolation" });
    expect(fencedBuildkitManifests(kataCfg, client, tpl, net).map((m) => m.body.kind)).toEqual(["Deployment", "Service", "NetworkPolicy"]);
    // The rootless template still gets its disk.
    expect(parseYaml(of(docs, "PodTemplate", "buildkit-fenced")).metadata.annotations["afk.dev-squad.com/storage"]).toBe("32Gi");
    // A stateSize over half the limit refuses to render, in a sandboxed cell alone (AFK-8053).
    const sized = (v: string) => `buildkit: { fenced: { sandboxed: ${v} } }\n`;
    expect(() => render(kata + sized("{ stateSize: 4Gi }"))).toThrow(/stateSize of 4Gi is more than half its memory limit of 6Gi/);
    expect(() => render(kata + sized("{ stateSize: 3073Mi }"))).toThrow(/more than half/);
    const sandboxedOf = (v: string) => parseYaml(of(render(kata + sized(v)), "PodTemplate", "buildkit-fenced-sandboxed")).template.spec;
    const big = sandboxedOf("{ stateSize: 4Gi, resources: { limits: { memory: 8Gi } } }");
    expect(big.containers[0].resources.limits.memory).toBe("8Gi");
    expect(big.volumes.find((v: any) => v.name === "state").emptyDir.sizeLimit).toBe("4Gi");
    // A smaller stateSize, and an odd limit's half, in Mi; the GC follows either.
    expect(sandboxedOf("{ stateSize: 2Gi }").volumes.find((v: any) => v.name === "state").emptyDir.sizeLimit).toBe("2Gi");
    expect(parseYaml(of(render(kata + sized("{ stateSize: 2Gi }")), "ConfigMap", "buildkitd-fenced")).data["buildkitd-sandboxed.toml"]).toContain('maxUsedSpace = "1024MB"');
    const odd = render(kata + sized("{ resources: { limits: { memory: 7Gi } } }"));
    expect(parseYaml(of(odd, "PodTemplate", "buildkit-fenced-sandboxed")).template.spec.volumes.find((v: any) => v.name === "state").emptyDir.sizeLimit).toBe("3584Mi");
    expect(parseYaml(of(odd, "ConfigMap", "buildkitd-fenced")).data["buildkitd-sandboxed.toml"]).toContain('maxUsedSpace = "1792MB"');
    expect(() => render(kata + sized("{ resources: { limits: { memory: 6144Mi } } }"))).toThrow(/whole number of Gi/);
    // A malformed stateSize refuses rather than falling back, and so does one too small for a GC figure.
    for (const bad of ["5G", "4096M", "foo"]) expect(() => render(kata + sized(`{ stateSize: ${bad} }`))).toThrow(/stateSize \(.+\) is a whole number of Gi or Mi/);
    expect(() => render(kata + sized("{ stateSize: 1Mi }"))).toThrow(/less than 1Gi/);
    expect(sandboxedOf("{ stateSize: 1024Mi }").volumes.find((v: any) => v.name === "state").emptyDir.sizeLimit).toBe("1Gi");
    expect(of(render(`${base}sessions: { memory: 12Gi }\n` + sized("{ resources: { limits: { memory: 6144Mi } } }")), "PodTemplate", "buildkit-fenced")).not.toBe("");
  });

  it("is the only pod in the cell's namespace admission lets hold SYS_ADMIN, and only under the sandbox (AFK-3011)", () => {
    const fence = (values: string) => {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-fenced-chart-"));
      try {
        cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
        writeFileSync(path.join(dir, "v.yaml"), values);
        const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", "part=fence", "--show-only", "templates/admission.yaml"]);
        return out.split(/\n---\n/).map((d) => parseYaml(d)).filter((d) => d?.metadata?.name === "afk-cell-fixture-buildkit-grant");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const [policy, binding] = fence(`${base}sandbox: { runtimeClassName: kata-vm-isolation }\n`);
    expect(policy.kind).toBe("ValidatingAdmissionPolicy");
    expect(binding).toMatchObject({ kind: "ValidatingAdmissionPolicyBinding", spec: { policyName: "afk-cell-fixture-buildkit-grant", validationActions: ["Deny"] } });
    expect(policy.spec.failurePolicy).toBe("Fail");
    expect(policy.spec.matchConstraints.namespaceSelector.matchExpressions).toEqual([{ key: "kubernetes.io/metadata.name", operator: "In", values: ["afk-cell-fixture"] }]);
    expect(policy.spec.matchConstraints.resourceRules[0].resources).toEqual(["pods", "pods/ephemeralcontainers"]);
    const v = Object.fromEntries(policy.spec.variables.map((x: any) => [x.name, x.expression.trim()]));
    expect(v.sandboxedBuildkit).toBe('variables.app == "buildkit-fenced" && has(object.spec.runtimeClassName) && object.spec.runtimeClassName == "kata-vm-isolation"');
    // Every container list is held: the grant is checked in each, never merged across types.
    for (const l of ["containers", "initContainers", "ephemeralContainers"]) expect(v.granted).toContain(`object.spec.${l}.exists(c,`);
    const rules = policy.spec.validations.map((x: any) => x.expression);
    expect(rules[0]).toContain('c.name == "buildkitd"');
    expect(rules[0]).toContain('c.securityContext.capabilities.add.all(a, a == "SYS_ADMIN")');
    // binfmt's install keeps its image's own entrypoint, in a pod that mounts nothing.
    expect(rules[1]).toContain('variables.app == "binfmt" && c.name == "install" && !has(c.command)');
    expect(rules[1]).toContain("size(object.spec.volumes) == 0");
    // Exact pins only: the chart's, and any the fence lists ahead of a bump; never a repository or a tag.
    const admitted = (rule: string) => JSON.parse(rule.match(/c\.image in (\[[^\]]*\])/)![1]) as string[];
    expect(admitted(rules[1])).toEqual(["docker.io/tonistiigi/binfmt:qemu-v10.0.4@sha256:8f58e6214f4cc9dc83ce8f5acad1ece508eb6b20e696a8c1e9f274481982c541"]);
    expect(rules[1]).not.toContain("startsWith");
    const next = "docker.io/tonistiigi/binfmt:qemu-v10.1.0@sha256:" + "0".repeat(64);
    const [ahead] = fence(`${base}sandbox: { runtimeClassName: kata-vm-isolation }\nbuildkit: { binfmtAdmitted: [${JSON.stringify(next)}] }\n`);
    const list = admitted(ahead.spec.validations[1].expression);
    expect(list).toEqual([admitted(rules[1])[0], next]);
    for (const loose of ["docker.io/tonistiigi/binfmt:latest", "docker.io/tonistiigi/binfmt:qemu-v10.0.4", "docker.io/tonistiigi/binfmt"]) expect(list).not.toContain(loose);
    expect(rules[3]).toContain("v.hostPath");
    // A cell with no sandbox lets no fenced BuildKit hold it at all.
    const [none] = fence(base);
    expect(none.spec.variables.find((x: any) => x.name === "sandboxedBuildkit").expression.trim()).toBe("false");
  });

  it("trusts the hub's own CA for the cell's Zot alone, in all three BuildKits, where the cell names one (AFK-9763)", () => {
    const entry = '[registry."zot.fixture.example.test"]\n  ca = ["/etc/afk/hub-ca/ca.crt"]';
    const mount = { name: "hub-ca", mountPath: "/etc/afk/hub-ca", readOnly: true };
    const volume = { name: "hub-ca", configMap: { name: "afk-local-ca", items: [{ key: "ca.crt", path: "ca.crt" }] } };
    const tomls = (docs: string[]) => [
      parseYaml(of(docs, "ConfigMap", "buildkitd")).data["buildkitd.toml"],
      parseYaml(of(docs, "ConfigMap", "buildkitd-fenced")).data["buildkitd.toml"],
      parseYaml(of(docs, "ConfigMap", "buildkitd-fenced")).data["buildkitd-sandboxed.toml"],
    ] as string[];
    const pods = (docs: string[]) => [
      parseYaml(of(docs, "Deployment", "buildkit")).spec.template.spec,
      parseYaml(of(docs, "PodTemplate", "buildkit-fenced")).template.spec,
      parseYaml(of(docs, "PodTemplate", "buildkit-fenced-sandboxed")).template.spec,
    ];
    const local = render(base.replace("join: https://j.example.test", "join: https://j.example.test, caConfigMap: afk-local-ca") + "sessions: { memory: 12Gi }\n");
    // One entry for the Zot's host, which BuildKit reads for its mirrors' pulls, its pushes and its named contexts.
    for (const t of tomls(local)) {
      expect(t).toContain(entry);
      expect(t.match(/ca = /g)).toHaveLength(1);
    }
    for (const spec of pods(local)) {
      expect(spec.containers[0].volumeMounts).toContainEqual(mount);
      expect(spec.volumes).toContainEqual(volume);
    }
    // The agent's copy of the template, each client's own fenced BuildKit, keeps both.
    const tpl = parseYaml(of(local, "PodTemplate", "buildkit-fenced"));
    const d = fencedBuildkitManifests(cfg, client, tpl, net).find((m) => m.body.kind === "Deployment")!.body.spec.template.spec;
    expect(d.containers[0].volumeMounts).toContainEqual(mount);
    expect(d.volumes).toContainEqual(volume);
    // A hosted cell, whose Zot a public CA signed, names none of it.
    const hosted = render(`${base}sessions: { memory: 12Gi }\n`);
    for (const t of tomls(hosted)) expect(t).not.toContain("ca = ");
    for (const spec of pods(hosted)) {
      expect(JSON.stringify(spec)).not.toContain("hub-ca");
    }
  });

  it("runs only where the gateway does", () => {
    expect(of(render(base), "PodTemplate", "buildkit-fenced")).toBe("");
    expect(of(render(base), "PodTemplate", "buildkit-fenced-sandboxed")).toBe("");
    expect(of(render(`${base}sessions: { memory: 12Gi }\ngateway: { enabled: false }\n`), "PodTemplate", "buildkit-fenced")).toBe("");
    expect(of(render(`${base}sessions: { memory: 12Gi }\ngateway: { enabled: false }\n`), "Deployment", "afk-cell-agent")).not.toContain("CELL_BUILDKIT_FENCED");
  });
});
