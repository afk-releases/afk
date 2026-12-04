import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, buildctlArgv, buildctlEnv, DELIVERY_BUILD_CA, deliveryBuildPod, readConfig, upstreamBuildArgs, withUpstreamArgs, writeBuildctlCa, type DeliveryBuildArgs, type Kube } from "./agent.mts";

/**
 * Builds on the cell's unfenced BuildKit behind the installation's own proxy
 * (AFK-3816): a delivery's, an environment's and a release's RUN steps reach
 * the internet themselves, so they take the proxy as BuildKit's predefined
 * build args. The CA reaches them through the chart's afk-runc
 * (upstream-chart.test.ts).
 */

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
};
// The chart's list (afk-cell.noProxy), which names no ::1.
const CHART_NO_PROXY = "localhost,127.0.0.1,.svc,.cluster.local,zot.fixture.example.test,.corp.example";
const NO_PROXY = "localhost,127.0.0.1,::1,.svc,.cluster.local,zot.fixture.example.test,.corp.example";
const behind = readConfig({ ...env, CELL_GATEWAY: "1", CELL_GATEWAY_UPSTREAM: "proxy.corp.example:8080", CELL_GATEWAY_UPSTREAM_TOKEN: "0", CELL_GATEWAY_UPSTREAM_NO_PROXY: CHART_NO_PROXY });
const open = readConfig(env);
const PROXY = {
  HTTPS_PROXY: "http://proxy.corp.example:8080",
  HTTP_PROXY: "http://proxy.corp.example:8080",
  https_proxy: "http://proxy.corp.example:8080",
  http_proxy: "http://proxy.corp.example:8080",
  NO_PROXY,
  no_proxy: NO_PROXY,
};
const buildArgs = (p: Record<string, string>) => Object.entries(p).flatMap(([k, v]) => ["--opt", `build-arg:${k}=${v}`]);

const client = { id: "c1", slug: "personal", name: "Personal" };
const args: DeliveryBuildArgs = {
  clientId: "c1",
  product: "fixture",
  target: "stg",
  sha: "0123456789abcdef0123456789abcdef01234567",
  tree: "abcdefghijklmnop1234",
  platform: "linux/amd64",
  images: [
    { name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: { GREETING: "hi" } },
    { name: "own", dockerfile: "own/Dockerfile", context: "own", target: null, args: { HTTPS_PROXY: "http://its-own:3128" } },
  ],
};

describe("the installation's proxy as a build's args", () => {
  it("names the proxy and what goes past it", () => {
    expect(upstreamBuildArgs(behind.gatewayUpstream)).toEqual(PROXY);
  });

  // afk-runc turns NODE_USE_ENV_PROXY on only where a step's NO_PROXY names all three (AFK-3799).
  it("sends loopback past it, ::1 included, where the chart's list names no ::1", () => {
    expect(upstreamBuildArgs(behind.gatewayUpstream).NO_PROXY.split(",").slice(0, 3)).toEqual(["localhost", "127.0.0.1", "::1"]);
    const bare = readConfig({ ...env, CELL_GATEWAY: "1", CELL_GATEWAY_UPSTREAM: "proxy.corp.example:8080", CELL_GATEWAY_UPSTREAM_TOKEN: "0" });
    expect(upstreamBuildArgs(bare.gatewayUpstream).NO_PROXY).toBe("localhost,127.0.0.1,::1");
  });

  it("is nothing without a proxy, or for AFK-1562's outer gateway, which takes a token no build holds", () => {
    expect(upstreamBuildArgs(open.gatewayUpstream)).toEqual({});
    const outer = readConfig({ ...env, CELL_GATEWAY: "1", CELL_GATEWAY_UPSTREAM: "outer.example.test:8443" });
    expect(upstreamBuildArgs(outer.gatewayUpstream)).toEqual({});
  });
});

describe("a delivery's build steps behind the installation's proxy", () => {
  const steps = (cfg: typeof open) => deliveryBuildPod(cfg, client, withUpstreamArgs(args, cfg.gatewayUpstream), "afk-delivery-abc123", "afk-delivery-abc123", cfg.buildctlImage).spec.initContainers.slice(1);

  it("passes the proxy's variables to each image's build", () => {
    const [web, own] = steps(behind);
    expect(web.args.join("\n")).toContain(buildArgs(PROXY).join("\n"));
    expect(web.args).toContain("build-arg:GREETING=hi");
    // A target that names a proxy of its own keeps it.
    expect(own.args).toContain("build-arg:HTTPS_PROXY=http://its-own:3128");
    expect(own.args).not.toContain("build-arg:HTTPS_PROXY=http://proxy.corp.example:8080");
    expect(own.args).toContain("build-arg:https_proxy=http://proxy.corp.example:8080");
  });

  it("builds as before without a proxy", () => {
    expect(withUpstreamArgs(args, open.gatewayUpstream)).toBe(args);
    const before = deliveryBuildPod(open, client, args, "afk-delivery-abc123", "afk-delivery-abc123", open.buildctlImage);
    expect(steps(open)).toEqual(before.spec.initContainers.slice(1));
    expect(JSON.stringify(before)).not.toMatch(/proxy\.corp\.example|NO_PROXY/i);
  });
});

describe("an environment's and a release's build steps behind the installation's proxy", () => {
  const image = { name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: {} };
  const unfenced = { fenced: false, buildkit: { addr: "tcp://buildkit.afk-cell-fixture.svc:1234", client: null }, gateway: null, proxy: {} };
  const argv = (cfg: typeof open, way = unfenced) => buildctlArgv("/tmp/tree", image, "zot.fixture.example.test/release/web:1", way, "/tmp/tree/.meta.json", cfg.gatewayUpstream, { attest: true });

  it("passes the proxy's variables on the unfenced BuildKit", () => {
    expect(argv(behind).join("\n")).toContain(buildArgs(PROXY).join("\n"));
  });

  it("gives a fenced run's steps the step forwarder's proxy, never the run's token nor the installation's proxy (AFK-10183)", () => {
    const token = "afkgw1.run-1.c1.p1.check.1700000000.1700003600.abcdef";
    const fenced = { fenced: true, buildkit: { addr: "tcp://fenced:1234", client }, gateway: { id: "run-1", token }, proxy: { HTTPS_PROXY: `http://run-1:${token}@gw:3128` } };
    const step = `http://run-1:afkst1.${"x".repeat(43)}@afk-cell-agent.afk-cell-fixture.svc:8085`;
    const a = buildctlArgv("/tmp/tree", image, "zot.fixture.example.test/release/web:1", fenced as any, "/tmp/tree/.meta.json", behind.gatewayUpstream, { steps: { HTTPS_PROXY: step, NO_PROXY: "localhost", AFK_OTHER: "x" } });
    expect(a).toContain(`build-arg:HTTPS_PROXY=${step}`);
    expect(a).toContain("build-arg:NO_PROXY=localhost");
    expect(a.join(" ")).not.toMatch(/afkgw|gw:3128|proxy\.corp\.example|AFK_OTHER/);
    // Never without the step forwarder's proxy, and never a gateway token as its steps' proxy.
    expect(() => argv(behind, fenced as any)).toThrow(/step forwarder/);
    expect(() => buildctlArgv("/tmp/tree", image, "r", fenced as any, "/tmp/m.json", null, { steps: { HTTPS_PROXY: `http://run-1:${token}@gw:3128` } })).toThrow(/never handed a gateway token/);
    // A fenced run with no token passes no proxy at all.
    expect(argv(behind, { ...fenced, gateway: null, proxy: {} } as any).join(" ")).not.toMatch(/PROXY/i);
  });

  it("is the same argv as before without a proxy", () => {
    expect(argv(open)).toEqual([
      "--addr", "tcp://buildkit.afk-cell-fixture.svc:1234",
      "build", "--frontend", "dockerfile.v0",
      "--local", "context=/tmp/tree",
      "--local", "dockerfile=/tmp/tree",
      "--opt", "filename=Dockerfile",
      "--opt", expect.stringMatching(/^attest:sbom=generator=/),
      "--opt", "attest:provenance=mode=max,version=v1",
      "--output", "type=image,name=zot.fixture.example.test/release/web:1,push=true,oci-mediatypes=true",
      "--metadata-file", "/tmp/tree/.meta.json",
    ]);
  });
});

// BuildKit asks its client for each registry's token, so buildctl fetches it
// from the registry's realm itself, which behind the proxy only the proxy reaches (AFK-3799).
const UPSTREAM_CA = "-----BEGIN CERTIFICATE-----\nMIIBupstream\n-----END CERTIFICATE-----";

describe("buildctl's own environment as the agent runs it", () => {
  it("carries the installation's proxy beside the Zot's credentials", () => {
    expect(buildctlEnv(behind.gatewayUpstream)).toEqual({ DOCKER_CONFIG: "/etc/zot-builder", ...PROXY });
  });

  it("is the Zot's credentials alone without a proxy, or behind AFK-1562's outer gateway", () => {
    expect(buildctlEnv(open.gatewayUpstream)).toEqual({ DOCKER_CONFIG: "/etc/zot-builder" });
    const outer = readConfig({ ...env, CELL_GATEWAY: "1", CELL_GATEWAY_UPSTREAM: "outer.example.test:8443" });
    expect(buildctlEnv(outer.gatewayUpstream)).toEqual({ DOCKER_CONFIG: "/etc/zot-builder" });
  });

  it("sends the cell's BuildKit and its Zot past the proxy", () => {
    const no = buildctlEnv(behind.gatewayUpstream).NO_PROXY.split(",");
    expect(no).toEqual(expect.arrayContaining([".svc", "zot.fixture.example.test"]));
  });

  // An inspecting proxy whose CA is set only as upstream.caConfigMap re-signs the registries' realms (AFK-11032).
  it("names the upstream bundle as SSL_CERT_FILE where one is written, with the proxy or without", () => {
    expect(buildctlEnv(behind.gatewayUpstream, "/tmp/ca.crt")).toEqual({ DOCKER_CONFIG: "/etc/zot-builder", ...PROXY, SSL_CERT_FILE: "/tmp/ca.crt" });
    expect(buildctlEnv(open.gatewayUpstream, "/tmp/ca.crt")).toEqual({ DOCKER_CONFIG: "/etc/zot-builder", SSL_CERT_FILE: "/tmp/ca.crt" });
    expect(buildctlEnv(behind.gatewayUpstream, null)).toEqual({ DOCKER_CONFIG: "/etc/zot-builder", ...PROXY });
  });

  it("writes the first system bundle found, then the upstream CA, and nothing without a CA", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-buildctl-ca-"));
    try {
      const system = path.join(dir, "system.pem");
      writeFileSync(system, "SYSTEM ROOTS"); // no closing newline
      const file = path.join(dir, "bundle.crt");
      expect(writeBuildctlCa(UPSTREAM_CA, file, [path.join(dir, "absent.pem"), system])).toBe(file);
      expect(readFileSync(file, "utf8")).toBe(`SYSTEM ROOTS\n${UPSTREAM_CA}\n`);
      expect(writeBuildctlCa(UPSTREAM_CA, file, [path.join(dir, "absent.pem")])).toBe(file);
      expect(readFileSync(file, "utf8")).toBe(`${UPSTREAM_CA}\n`);
      expect(writeBuildctlCa(null, path.join(dir, "none.crt"), [system])).toBeNull();
      expect(() => statSync(path.join(dir, "none.crt"))).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs the agent's buildctl with the bundle as SSL_CERT_FILE where the cell trusts an upstream CA, and without one where it doesn't", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-buildctl-env-"));
    const inherited = process.env.SSL_CERT_FILE;
    try {
      // A stand-in buildctl that records its SSL_CERT_FILE and what it holds, and names a digest as BuildKit's metadata.
      const bin = path.join(dir, "buildctl");
      writeFileSync(bin, `#!/bin/sh\nfor a; do [ "$prev" = --metadata-file ] && meta="$a"; prev="$a"; done\nprintf '%s' "\${SSL_CERT_FILE:-unset}" > "$OUT"\n[ -z "\${SSL_CERT_FILE:-}" ] || cat "$SSL_CERT_FILE" >> "$OUT"\nprintf '{"containerimage.digest":"sha256:%064d"}' 0 > "$meta"\n`, { mode: 0o755 });
      const image = { name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: {} };
      const way = { fenced: false, buildkit: { addr: "tcp://buildkit.afk-cell-fixture.svc:1234", client: null }, gateway: null, proxy: {} };
      const kube = {} as unknown as Kube;
      const out = path.join(dir, "seen");
      process.env.OUT = out;
      // The agent's container sets no SSL_CERT_FILE of its own, whatever the pod running this test does.
      delete process.env.SSL_CERT_FILE;
      const trusting = new Agent(readConfig({ ...env, CELL_GATEWAY: "1", CELL_GATEWAY_UPSTREAM: "proxy.corp.example:8080", CELL_GATEWAY_UPSTREAM_TOKEN: "0", CELL_GATEWAY_UPSTREAM_CA: UPSTREAM_CA }), kube);
      trusting.buildctlBin = bin;
      await trusting.buildctl(dir, image, "zot.fixture.example.test/release/web:1", way);
      const seen = readFileSync(out, "utf8");
      expect(seen.startsWith(trusting.buildctlCa!)).toBe(true);
      expect(seen.endsWith(`${UPSTREAM_CA}\n`)).toBe(true);
      rmSync(trusting.buildctlCa!, { force: true });
      const plain = new Agent(readConfig(env), kube);
      plain.buildctlBin = bin;
      await plain.buildctl(dir, image, "zot.fixture.example.test/release/web:1", way);
      expect(readFileSync(out, "utf8")).toBe("unset");
      expect(plain.buildctlCa).toBeNull();
    } finally {
      delete process.env.OUT;
      if (inherited === undefined) delete process.env.SSL_CERT_FILE;
      else process.env.SSL_CERT_FILE = inherited;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The delivery's own buildctl, in its build pod, fetches registry tokens as the agent's does (AFK-10843).
describe("a delivery's buildctl behind the installation's proxy and CA", () => {
  const CA = "-----BEGIN CERTIFICATE-----\nMIIBfixture\n-----END CERTIFICATE-----";
  const withCa = readConfig({ ...env, CELL_GATEWAY: "1", CELL_GATEWAY_UPSTREAM: "proxy.corp.example:8080", CELL_GATEWAY_UPSTREAM_TOKEN: "0", CELL_GATEWAY_UPSTREAM_NO_PROXY: CHART_NO_PROXY, CELL_GATEWAY_UPSTREAM_CA: CA });
  const caAlone = readConfig({ ...env, CELL_GATEWAY_UPSTREAM_CA: CA });
  const pod = (cfg: typeof open) => deliveryBuildPod(cfg, client, args, "afk-delivery-abc123", "afk-delivery-abc123", cfg.buildctlImage);
  const envOf = (c: { env?: { name: string; value: string }[] }) => Object.fromEntries((c.env ?? []).map((e) => [e.name, e.value]));
  const builds = (p: ReturnType<typeof pod>) => p.spec.initContainers.filter((c: { name: string }) => c.name.startsWith("build-"));
  const tree = (p: ReturnType<typeof pod>) => p.spec.initContainers.find((c: { name: string }) => c.name === "tree");

  it("gives each build the proxy, with loopback leading what goes past it, and the bundle as its SSL_CERT_FILE", () => {
    const p = pod(withCa);
    expect(builds(p)).toHaveLength(2);
    for (const b of builds(p)) {
      expect(envOf(b)).toEqual({ DOCKER_CONFIG: "/push", HOME: "/tmp", ...PROXY, SSL_CERT_FILE: DELIVERY_BUILD_CA.bundle });
      expect(envOf(b).NO_PROXY.split(",").slice(0, 3)).toEqual(["localhost", "127.0.0.1", "::1"]);
      expect(b.volumeMounts).toContainEqual({ name: "upstream", mountPath: DELIVERY_BUILD_CA.dir, readOnly: true });
    }
    // The CA is written by tree, which takes no proxy: it fetches the tree from the agent.
    expect(envOf(tree(p))).toEqual({ AFK_UPSTREAM_CA: CA });
    expect(tree(p).volumeMounts).toContainEqual({ name: "upstream", mountPath: DELIVERY_BUILD_CA.dir });
    expect(p.spec.volumes).toContainEqual({ name: "upstream", emptyDir: { sizeLimit: "1Mi" } });
    // Tree stays first, as the agent's log loop reads it.
    expect(p.spec.initContainers[0].name).toBe("tree");
  });

  it("trusts a CA with no proxy to name, as a network that re-signs TLS (AFK-3817)", () => {
    for (const b of builds(pod(caAlone))) expect(envOf(b)).toEqual({ DOCKER_CONFIG: "/push", HOME: "/tmp", SSL_CERT_FILE: DELIVERY_BUILD_CA.bundle });
  });

  it("takes the proxy alone where the installation names no CA", () => {
    const p = pod(behind);
    for (const b of builds(p)) expect(envOf(b)).toEqual({ DOCKER_CONFIG: "/push", HOME: "/tmp", ...PROXY });
    expect(JSON.stringify(p)).not.toMatch(/"upstream"|SSL_CERT_FILE|AFK_UPSTREAM_CA/);
  });

  it("adds nothing where the chart sets neither", () => {
    const p = pod(open);
    for (const b of builds(p)) expect(envOf(b)).toEqual({ DOCKER_CONFIG: "/push", HOME: "/tmp" });
    expect(tree(p).env).toBeUndefined();
    expect(JSON.stringify(p)).not.toMatch(/proxy\.corp\.example|NO_PROXY|"upstream"|SSL_CERT_FILE|AFK_UPSTREAM_CA/);
  });

  it("writes the system bundle, then the CA, where tree runs", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-10843-"));
    const system = path.join(dir, "system.pem");
    writeFileSync(system, "-----BEGIN CERTIFICATE-----\nMIIBpublic\n-----END CERTIFICATE-----");
    const script = String(tree(pod(withCa)).command[2])
      .split("mkdir -p /work/.afk-meta")[0]
      .replace(/for f in [^;]*;/, `for f in /nowhere/bundle.pem ${system};`)
      .replaceAll(DELIVERY_BUILD_CA.bundle, path.join(dir, "bundle.crt"));
    execFileSync("sh", ["-c", script], { cwd: tmpdir(), env: { ...process.env, AFK_UPSTREAM_CA: CA } });
    expect(readFileSync(path.join(dir, "bundle.crt"), "utf8")).toBe(`-----BEGIN CERTIFICATE-----\nMIIBpublic\n-----END CERTIFICATE-----\n${CA}\n`);
  });
});
