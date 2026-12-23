import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  Agent,
  buildPod,
  buildResult,
  buildSecret,
  clientManifests,
  filesConfigMap,
  meterProbe,
  platformOf,
  pushForwardable,
  pushLocation,
  readConfig,
  sessionSandbox,
  BUILD_RESULT_MARK,
  type ToolchainBuildArgs,
  type Kube,
  type SessionArgs,
  type SidecarArgs,
  templateRequest,
  CPU,
} from "./agent.mts";

/**
 * Products' toolchains in cells (AFK-1070), off-cluster: the build's pod and
 * its one credential, what the push forwarder lets a build reach, and a Do's
 * Compose services and mise, on its own disk, in its Sandbox.
 */

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_ZOT_READERS: "1",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
  CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
});
const client = { id: "c1", slug: "personal", name: "Personal" };
const sha = "0123456789abcdef0123456789abcdef01234567";
const build: ToolchainBuildArgs = { clientId: "c1", product: "fixture", sha, tree: "abcdefghijklmnop1234", config: ".devcontainer/devcontainer.json", builderImage: "afk/builder:62c0eabcb005" };

describe("a toolchain build's pod", () => {
  it("runs the builder in the client's builds namespace, with its tree, BuildKit and the push forwarder, and no token of the cluster's", () => {
    const pod = buildPod(cfg, client, build, { name: "afk-build-abc123", secret: "afk-build-abc123", platform: "linux/arm64" });
    expect(pod.metadata.namespace).toBe("fixture-personal-builds");
    expect(pod.metadata.labels).toMatchObject({ "afk.dev-squad.com/task": "build", "afk.dev-squad.com/product": "fixture" });
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.imagePullSecrets).toEqual([{ name: "zot-pull" }]);
    expect(pod.spec.restartPolicy).toBe("Never");
    const c = pod.spec.containers[0];
    expect(c.image).toBe("zot.fixture.example.test/afk/builder:62c0eabcb005");
    const env = Object.fromEntries(c.env.map((e: { name: string; value: string }) => [e.name, e.value]));
    expect(env).toMatchObject({
      AFK_TREE: "http://afk-cell-agent.afk-cell-fixture.svc:8082/trees/abcdefghijklmnop1234",
      AFK_REPOSITORY: "afk-cell-agent.afk-cell-fixture.svc:8084/products/fixture/toolchain",
      // Read back through the forwarder, on the build's token (AFK-6259), never from the Zot itself.
      AFK_PULL: "afk-cell-agent.afk-cell-fixture.svc:8084/products/fixture/toolchain",
      AFK_TAG: sha,
      AFK_BUILDKIT: "tcp://buildkit.afk-cell-fixture.svc:1234",
      AFK_PLATFORM: "linux/arm64",
    });
    // Its one Secret is its own sign-in, mounted read-only.
    expect(pod.spec.volumes.filter((v: Record<string, unknown>) => v.secret)).toEqual([
      { name: "push", secret: { secretName: "afk-build-abc123", items: [{ key: "config.json", path: "config.json" }] } },
    ]);
    expect(pod.spec.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "fixture" });
  });

  it("is refused a config outside the repo, a non-commit, or another platform", () => {
    expect(() => buildPod(cfg, client, { ...build, config: "../x.json" }, { name: "afk-build-a", secret: "s", platform: "linux/arm64" })).toThrow(/not a devcontainer.json/);
    expect(() => buildPod(cfg, client, { ...build, sha: "main" }, { name: "afk-build-a", secret: "s", platform: "linux/arm64" })).toThrow(/not a commit/);
    expect(() => buildPod(cfg, client, build, { name: "afk-build-a", secret: "s", platform: "windows/amd64" })).toThrow(/not a platform/);
    expect(() => buildPod(cfg, client, { ...build, builderImage: "ghcr.io/evil/builder:1" }, { name: "afk-build-a", secret: "s", platform: "linux/arm64" })).toThrow(/not an image in the cell's Zot/);
  });

  it("signs in to the push forwarder alone, with the build's token", () => {
    const s = buildSecret(cfg, client, "afk-build-abc123", "tok");
    expect(s.metadata.namespace).toBe("fixture-personal-builds");
    expect(JSON.parse(s.stringData["config.json"])).toEqual({ auths: { "afk-cell-agent.afk-cell-fixture.svc:8084": { auth: Buffer.from("build:tok").toString("base64") } } });
  });

  it("builds for the cell's own nodes", () => {
    expect(platformOf(["arm64"])).toBe("linux/arm64");
    expect(platformOf(["amd64"])).toBe("linux/amd64");
  });

  it("reads its result from the end of its log", () => {
    const result = { digest: `sha256:${"a".repeat(64)}`, facts: { uid: 1000 } };
    const log = `▶ building\nstuff\n${BUILD_RESULT_MARK}${Buffer.from(JSON.stringify(result)).toString("base64")}\n`;
    expect(buildResult(log)).toEqual(result);
    expect(buildResult("no result")).toBeNull();
  });

  it("is a namespace that holds no standing Secret, and none where the cell runs no sessions", () => {
    expect(clientManifests(cfg, client, "builds").some((x) => x.body.kind === "Secret" || x.body.kind === "SecretStore")).toBe(false);
  });
});

describe("the push forwarder's scope", () => {
  const repo = "products/fixture/toolchain";
  const ok = (m: string, u: string) => pushForwardable(m, u, repo);

  it("passes the ping, and the toolchain's and its services' manifests, blobs, uploads and tags", () => {
    expect(ok("GET", "/v2/")).toEqual({ path: "/v2/", name: null });
    expect(ok("PUT", `/v2/${repo}/manifests/${sha}`)).toEqual({ path: `/v2/${repo}/manifests/${sha}`, name: repo });
    expect(ok("HEAD", `/v2/${repo}/blobs/sha256:${"b".repeat(64)}`)?.name).toBe(repo);
    expect(ok("POST", `/v2/${repo}/blobs/uploads/`)?.path).toBe(`/v2/${repo}/blobs/uploads/`);
    expect(ok("PATCH", `/v2/${repo}/blobs/uploads/0a1b-2c3d`)?.name).toBe(repo);
    expect(ok("PUT", `/v2/${repo}/blobs/uploads/0a1b?digest=sha256:${"c".repeat(64)}`)?.path).toBe(`/v2/${repo}/blobs/uploads/0a1b?digest=sha256%3A${"c".repeat(64)}`);
    // An upload under way keeps the registry's own state (registry:2's `_state`).
    expect(ok("PUT", `/v2/${repo}/blobs/uploads/0a1b?_state=abc&digest=sha256:${"c".repeat(64)}&mount=x`)?.path).toBe(`/v2/${repo}/blobs/uploads/0a1b?_state=abc&digest=sha256%3A${"c".repeat(64)}`);
    expect(ok("PUT", `/v2/${repo}/cache/manifests/${sha}`)?.name).toBe(`${repo}/cache`);
    expect(ok("GET", `/v2/${repo}/tags/list?n=10`)?.path).toBe(`/v2/${repo}/tags/list?n=10`);
  });

  it("passes reads of Zot's mirrors, by tag or digest, and nothing else under mirror/ (AFK-14923)", () => {
    const d = `sha256:${"f".repeat(64)}`;
    const node = "mirror/ghcr.io/devcontainers/features/node";
    const debian = "mirror/docker.io/library/debian";
    const passed: [string, string, { path: string; name: string }][] = [
      ["GET", `/v2/${node}/manifests/1`, { path: `/v2/${node}/manifests/1`, name: node }],
      ["HEAD", `/v2/${debian}/manifests/${d}`, { path: `/v2/${debian}/manifests/${d}`, name: debian }],
      ["GET", `/v2/${debian}/blobs/${d}`, { path: `/v2/${debian}/blobs/${d}`, name: debian }],
      // Its query goes nowhere.
      ["GET", `/v2/${node}/manifests/1?ns=x`, { path: `/v2/${node}/manifests/1`, name: node }],
    ];
    expect(passed.map(([m, u]) => ok(m, u))).toEqual(passed.map(([, , want]) => want));
    const refused: [string, string][] = [
      // Never written, listed, uploaded to or deleted.
      ["PUT", `/v2/${node}/manifests/1`],
      ["DELETE", `/v2/${debian}/blobs/${d}`],
      ["POST", `/v2/${debian}/blobs/uploads/`],
      ["GET", `/v2/${debian}/tags/list`],
      ["GET", `/v2/${debian}/referrers/${d}`],
      // A registry with no repository, a climb, and another tree of the Zot.
      ["GET", "/v2/mirror/docker.io/manifests/latest"],
      ["GET", "/v2/mirror/../products/other/toolchain/manifests/latest"],
      ["GET", "/v2/mirrors/docker.io/library/debian/manifests/latest"],
      ["GET", "/v2/afk/mirror/docker.io/library/debian/manifests/latest"],
    ];
    expect(refused.filter(([m, u]) => ok(m, u) !== null)).toEqual([]);
  });

  it("strips a cross-repository mount, so BuildKit uploads the blob instead", () => {
    const r = ok("POST", `/v2/${repo}/blobs/uploads/?mount=sha256:${"d".repeat(64)}&from=products/other/toolchain`);
    expect(r?.path).toBe(`/v2/${repo}/blobs/uploads/`);
  });

  it("refuses the catalog, Zot's extensions, the referrers API and every other name", () => {
    expect(ok("GET", "/v2/_catalog")).toBeNull();
    expect(ok("GET", "/v2/_zot/ext/search?query={ImageList}")).toBeNull();
    expect(ok("GET", `/v2/${repo}/referrers/sha256:${"e".repeat(64)}`)).toBeNull();
    expect(ok("GET", "/v2/products/other/toolchain/tags/list")).toBeNull();
    expect(ok("PUT", `/v2/products/other/env-web/manifests/${sha}`)).toBeNull();
    expect(ok("GET", `/v2/afk/runner/manifests/latest`)).toBeNull();
  });

  it("refuses an encoded slash, a climb, a doubled slash and a prefix lookalike", () => {
    expect(ok("GET", `/v2/${repo}%2F..%2Fother/tags/list`)).toBeNull();
    expect(ok("GET", `/v2/${repo}/../other/tags/list`)).toBeNull();
    expect(ok("GET", `/v2/${repo}//tags/list`)).toBeNull();
    expect(ok("PUT", `/v2/${repo}-evil/manifests/latest`)).toBeNull();
    expect(ok("PUT", `/v2/${repo}evil/manifests/latest`)).toBeNull();
    expect(ok("PUT", `/v2/${repo}/a/b/manifests/latest`)).toBeNull();
  });

  it("refuses a method the route has no business with", () => {
    expect(ok("DELETE", `/v2/${repo}/manifests/${sha}`)).toBeNull();
    expect(ok("PUT", "/v2/")).toBeNull();
    expect(ok("DELETE", `/v2/${repo}/blobs/sha256:${"b".repeat(64)}`)).toBeNull();
  });

  it("keeps an upload's Location under its own name, or refuses it", () => {
    expect(pushLocation(`/v2/${repo}/blobs/uploads/abc?state=x`, repo)).toBe(`/v2/${repo}/blobs/uploads/abc?state=x`);
    expect(pushLocation(`https://zot.fixture.example.test/v2/${repo}/blobs/uploads/abc`, repo)).toBe(`/v2/${repo}/blobs/uploads/abc`);
    expect(pushLocation(`/v2/products/other/toolchain/blobs/uploads/abc`, repo)).toBeNull();
    // A finished upload or manifest answers 201 with what it made, by digest.
    const d = `sha256:${"a".repeat(64)}`;
    expect(pushLocation(`/v2/${repo}/blobs/${d}`, repo)).toBe(`/v2/${repo}/blobs/${d}`);
    expect(pushLocation(`https://zot.fixture.example.test/v2/${repo}/manifests/${d}`, repo)).toBe(`/v2/${repo}/manifests/${d}`);
    expect(pushLocation(`/v2/products/other/toolchain/blobs/${d}`, repo)).toBeNull();
    expect(pushLocation(`/v2/${repo}/manifests/latest`, repo)).toBeNull();
    expect(pushLocation(`/v2/${repo}/blobs/../../other/blobs/${d}`, repo)).toBeNull();
  });

  it("is reached only with a running build's token", () => {
    const agent = new Agent(cfg, {} as Kube);
    agent.pushTokens.set("tok-1234567890", repo);
    const basic = (s: string) => `Basic ${Buffer.from(s).toString("base64")}`;
    expect(agent.pushScope(basic("build:tok-1234567890"))).toBe(repo);
    expect(agent.pushScope(basic("build:tok-0000000000"))).toBeNull();
    expect(agent.pushScope(basic("builder:tok-1234567890"))).toBeNull();
    expect(agent.pushScope(undefined)).toBeNull();
    agent.pushTokens.delete("tok-1234567890");
    expect(agent.pushScope(basic("build:tok-1234567890"))).toBeNull();
  });
});

describe("a Do's toolchain in its Sandbox", () => {
  const session = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
  const cache: SidecarArgs = {
    name: "cache",
    image: "redis:7-alpine@sha256:" + "f".repeat(64),
    command: ["redis-server", "/usr/local/etc/redis/redis.conf"],
    entrypoint: null,
    env: {},
    ports: [6379],
    aliases: ["cache", "redis"],
    health: { exec: ["redis-cli", "ping"], intervalSeconds: 2, timeoutSeconds: 3, retries: 30, startPeriodSeconds: 0 },
    user: null,
    workingDir: null,
    files: [{ key: "f0", target: "/usr/local/etc/redis/redis.conf" }],
    scratch: ["/data"],
    memoryBytes: 128 * 1024 ** 2,
  };
  const args: SessionArgs = {
    clientId: "c1",
    session,
    name: `s-${session}`.slice(0, 42),
    job: "do",
    product: "fixture",
    runnerImage: "afk/runner:689cdc740d75",
    toolchain: { image: `products/fixture/toolchain@sha256:${"a".repeat(64)}`, uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
    resources: { requests: { cpu: "250m", memory: "4480Mi" }, limits: { cpu: "2000m", memory: "4480Mi" } },
    memoryBytes: 4608 * 1024 ** 2,
    ticket: "afkboot.abcdefghijklmnopqrstuvwxyz012345",
    services: [cache],
    files: { name: "toolchain-files-fixture-aaaaaaaaaaaa", data: { f0: Buffer.from("port 6379\n").toString("base64") } },
    mise: true,
  };

  it("runs on its product's toolchain, with its services as native sidecars on the pod's loopback", async () => {
    const pod = sessionSandbox(cfg, client, args).spec.podTemplate.spec;
    expect(pod.containers[0].image).toBe(`zot.fixture.example.test/products/fixture/toolchain@sha256:${"a".repeat(64)}`);
    const svc = pod.initContainers.find((c: { name: string }) => c.name === "svc-cache");
    expect(svc).toMatchObject({
      image: `zot.fixture.example.test/mirror/docker.io/library/redis:7-alpine@sha256:${"f".repeat(64)}`,
      restartPolicy: "Always",
      args: ["redis-server", "/usr/local/etc/redis/redis.conf"],
      resources: { requests: { cpu: "50m", memory: String(128 * 1024 ** 2) }, limits: { memory: String(128 * 1024 ** 2) } },
    });
    expect(svc.startupProbe.exec.command).toEqual(["redis-cli", "ping"]);
    // Its pod asks the session's CPU and each service's SIDECAR_MILLIS, the hub's figure, which a Do's request is carved for (AFK-13336).
    const { SIDECAR_MILLIS } = await import("../src/lib/cells/toolchains.ts");
    expect(templateRequest({ spec: pod }, CPU)).toBe(250 + args.services!.length * SIDECAR_MILLIS);
    expect(svc.volumeMounts).toContainEqual({ name: "toolchain-files", mountPath: "/usr/local/etc/redis/redis.conf", subPath: "f0", readOnly: true });
    expect(pod.hostAliases).toEqual([{ ip: "127.0.0.1", hostnames: ["cache", "redis"] }]);
    expect(pod.volumes).toContainEqual({ name: "toolchain-files", configMap: { name: "toolchain-files-fixture-aaaaaaaaaaaa" } });
    // Its /tmp is emptied first (AFK-8992), the runner's musl loader copied in, then the services start, then the session.
    expect(pod.initContainers.slice(0, 2).map((c: { name: string }) => c.name)).toEqual(["afk-tmp", "afk-musl"]);
  });

  it("gives each sidecar a probe that copies its cgroup peak into the pod's meter, which the runner reads (AFK-1291)", () => {
    const pod = sessionSandbox(cfg, client, args).spec.podTemplate.spec;
    const svc = pod.initContainers.find((c: { name: string }) => c.name === "svc-cache");
    expect(svc.readinessProbe.exec.command.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(svc.readinessProbe.exec.command[2]).toContain("m=/afk-meter/svc-cache;");
    expect(svc.volumeMounts).toContainEqual({ name: "afk-meter", mountPath: "/afk-meter" });
    expect(pod.volumes).toContainEqual({ name: "afk-meter", emptyDir: { sizeLimit: "1Mi" } });
    const session = pod.containers[0];
    expect(session.env).toContainEqual({ name: "AFK_SIDECARS", value: "svc-cache" });
    expect(session.volumeMounts).toContainEqual({ name: "afk-meter", mountPath: "/afk-meter", readOnly: true });
    // A session with no services has no meter.
    const plain = sessionSandbox(cfg, client, { ...args, services: [], files: undefined }).spec.podTemplate.spec;
    expect(plain.volumes.some((v: { name: string }) => v.name === "afk-meter")).toBe(false);
    expect(plain.containers[0].env.some((e: { name: string }) => e.name === "AFK_SIDECARS")).toBe(false);
  });

  it("copies the kernel's peak where it keeps one, and keeps the highest it read where it doesn't (AFK-6628)", () => {
    const d = mkdtempSync(path.join(os.tmpdir(), "meter-"));
    const cg = path.join(d, "cg");
    const meter = path.join(d, "meter");
    mkdirSync(cg);
    mkdirSync(meter);
    const script = String(meterProbe("svc-db").exec.command[2]).replaceAll("/sys/fs/cgroup", cg).replaceAll("/afk-meter", meter);
    const probe = (current: string) => {
      writeFileSync(path.join(cg, "memory.current"), `${current}\n`);
      execFileSync("sh", ["-c", script], { cwd: os.tmpdir() });
      return readFileSync(path.join(meter, "svc-db"), "utf8").trim();
    };
    // Before 5.19: the highest memory.current, never a lower one after it.
    expect(probe("300")).toBe("300");
    expect(probe("900")).toBe("900");
    expect(probe("500")).toBe("900");
    // A write a timeout killed, leaving the file empty or garbled, is read as nothing kept yet.
    writeFileSync(path.join(meter, "svc-db"), "");
    expect(probe("400")).toBe("400");
    writeFileSync(path.join(meter, "svc-db"), "12ab");
    expect(probe("450")).toBe("450");
    expect(readdirSync(meter)).toEqual(["svc-db"]);
    // Where the kernel keeps memory.peak, that is copied as it is.
    writeFileSync(path.join(cg, "memory.peak"), "1200\n");
    expect(probe("100")).toBe("1200");
    rmSync(d, { recursive: true, force: true });
    expect(() => meterProbe("svc; rm")).toThrow();
  });

  it("keeps its mise on a folder of its own disk, never on a disk another session writes (AFK-1934)", () => {
    const pod = sessionSandbox(cfg, client, args).spec.podTemplate.spec;
    expect(pod.containers[0].volumeMounts).toContainEqual({ name: "disk", mountPath: "/opt/mise", subPath: "mise" });
    expect(pod.volumes.some((v: { name: string }) => v.name === "mise")).toBe(false);
    expect(pod.volumes.some((v: { persistentVolumeClaim?: unknown }) => v.persistentVolumeClaim)).toBe(false);
  });

  it("removes the mise cache its product's pods once shared, once no Sandbox names it (AFK-1934)", async () => {
    const removed: string[] = [];
    let sandboxes: unknown[] = [{ spec: { podTemplate: { spec: { volumes: [{ name: "mise", persistentVolumeClaim: { claimName: "mise-fixture" } }] } } } }];
    const kube = {
      get: async (p: string) => (p.endsWith("/persistentvolumeclaims/mise-fixture") && !removed.length ? { metadata: { name: "mise-fixture" } } : null),
      list: async () => sandboxes,
      remove: async (p: string) => void removed.push(p),
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    // A Sandbox still naming it keeps it: its pod would hold the claim in Terminating.
    await agent.removeSharedMise("fixture-personal-sessions", "fixture");
    expect(removed).toEqual([]);
    sandboxes = [{ spec: { podTemplate: { spec: { volumes: [{ name: "disk", persistentVolumeClaim: { claimName: "s-1-disk" } }] } } } }];
    await agent.removeSharedMise("fixture-personal-sessions", "fixture");
    expect(removed).toEqual(["/api/v1/namespaces/fixture-personal-sessions/persistentvolumeclaims/mise-fixture"]);
    // Gone, nothing more is asked.
    await agent.removeSharedMise("fixture-personal-sessions", "fixture");
    expect(removed).toHaveLength(1);
  });

  it("refuses a service image under another product's toolchain, or any other registry", () => {
    expect(() => sessionSandbox(cfg, client, { ...args, services: [{ ...cache, image: `products/other/toolchain/cache@sha256:${"f".repeat(64)}` }] })).toThrow(/not fixture's/);
    expect(() => sessionSandbox(cfg, client, { ...args, services: [{ ...cache, image: "evil.example/redis:7" }] })).toThrow(/doesn't mirror/);
  });

  it("mounts the runner's tree from the runner image itself, copying nothing of it (AFK-1609)", () => {
    const pod = sessionSandbox(cfg, client, args).spec.podTemplate.spec;
    expect(pod.volumes).toContainEqual({ name: "afk-runner", image: { reference: "zot.fixture.example.test/afk/runner:689cdc740d75", pullPolicy: "IfNotPresent" } });
    // An image volume mounts the whole image, so the session takes only its /opt/afk.
    expect(pod.containers[0].volumeMounts).toContainEqual({ name: "afk-runner", mountPath: "/opt/afk", subPath: "opt/afk", readOnly: true });
    expect(pod.initContainers.some((c: { name: string }) => c.name === "afk-runner")).toBe(false);
  });

  it("mounts the runner's musl loader where its CLI looks, on an image with no musl of its own (AFK-1052)", () => {
    const spec = (musl: boolean | undefined) => sessionSandbox(cfg, client, { ...args, toolchain: { ...args.toolchain, musl } }).spec.podTemplate.spec;
    const loaders = (musl: boolean | undefined) => spec(musl).containers[0].volumeMounts.filter((m: { mountPath: string }) => m.mountPath.startsWith("/lib/"));
    // A toolchain whose build never said is a glibc one, as every image before AFK-1052 was taken to be.
    for (const musl of [false, undefined]) {
      // An image volume takes only a directory as its subPath, so the one file is copied out of it (AFK-1609).
      expect(loaders(musl)).toEqual([
        { name: "afk-musl", mountPath: "/lib/ld-musl-aarch64.so.1", subPath: "ld-musl.so", readOnly: true },
        { name: "afk-musl", mountPath: "/lib/ld-musl-x86_64.so.1", subPath: "ld-musl.so", readOnly: true },
      ]);
      expect(spec(musl).initContainers[1]).toMatchObject({ name: "afk-musl", image: "zot.fixture.example.test/afk/runner:689cdc740d75", command: ["cp", "/opt/afk/lib/ld-musl.so", "/mnt/musl/ld-musl.so"] });
      expect(spec(musl).volumes).toContainEqual({ name: "afk-musl", emptyDir: { sizeLimit: "8Mi" } });
    }
    expect(loaders(true)).toEqual([]);
    expect(spec(true).initContainers.some((c: { name: string }) => c.name === "afk-musl")).toBe(false);
    expect(spec(true).volumes.some((v: { name: string }) => v.name === "afk-musl")).toBe(false);
  });

  it("runs a conversation, or a product with no toolchain, as before", () => {
    const pod = sessionSandbox(cfg, client, { ...args, services: undefined, files: undefined, mise: undefined }).spec.podTemplate.spec;
    expect(pod.initContainers.map((c: { name: string }) => c.name)).toEqual(["afk-tmp", "afk-musl"]);
    expect(pod.hostAliases).toBeUndefined();
  });

  it("keeps the files in the sessions namespace", () => {
    const cm = filesConfigMap(cfg, client, "toolchain-files-fixture-aaaaaaaaaaaa", { f0: "cG9ydA==" });
    expect(cm.metadata.namespace).toBe("fixture-personal-sessions");
    expect(cm.binaryData).toEqual({ f0: "cG9ydA==" });
    expect(() => filesConfigMap(cfg, client, "kube-root-ca.crt", {})).toThrow(/not a toolchain's files/);
  });
});

describe("a fence older than the chart", () => {
  const order = { clientId: "c1", pool: "warm-conversation", replicas: 1, runnerImage: "afk/runner:1", toolchain: { image: "afk/default:1", uid: 1000, gid: 1000, path: "/bin" }, resources: { requests: {}, limits: {} }, memoryBytes: 1 };

  it("leaves warm pools alone once refused, says so, and asks again ten minutes on", async () => {
    let applies = 0;
    const kube = {
      apply: async () => {
        applies++;
        throw new Error("PUT /apis/extensions.agents.x-k8s.io/…/sandboxtemplates/warm-conversation: 403 forbidden");
      },
      list: async () => [],
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.served.set("c1", client);
    await agent.reconcileWarm([order]);
    expect(applies).toBe(1);
    expect([...agent.fenceShort.keys()]).toEqual(["warm pools"]);
    await agent.reconcileWarm([order]);
    expect(applies).toBe(1);
    expect(agent.mayTry("warm pools", Date.now() + 11 * 60_000)).toBe(true);
  });

  it("forgets the refusal once a delivered fence allows warm pools", async () => {
    let refuse = true;
    const kube = {
      apply: async () => {
        if (refuse) throw new Error("PUT /apis/extensions.agents.x-k8s.io/…/sandboxtemplates/warm-conversation: 403 forbidden");
      },
      list: async () => [],
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.served.set("c1", client);
    await agent.reconcileWarm([order]);
    expect([...agent.fenceShort.keys()]).toEqual(["warm pools"]);
    refuse = false;
    agent.fenceShort.set("warm pools", Date.now() - 11 * 60_000);
    await agent.reconcileWarm([order]);
    expect(agent.fenceShort.size).toBe(0);
  });

  it("isn't blamed for anything else", () => {
    const agent = new Agent(cfg, {} as Kube);
    expect(agent.refusedByFence("warm pools", new Error("GET …: 500 boom"))).toBe(false);
    expect(agent.fenceShort.size).toBe(0);
  });
});
