import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { baseListFor, PUBLIC_IMAGE_REGISTRIES } from "../../src/lib/gateway/base-list.ts";
import { cliEnv, forwarderAuth, mirrorReference, mirrorRoute, refusalWords, routeRegistryReads } from "./registry-mirror.mts";

/** A toolchain build's registry reads on a cell with registries of its own, through its Zot's mirrors (AFK-14923). */

const MIRRORS = ["docker.io", "ghcr.io", "quay.io", "registry.k8s.io", "public.ecr.aws"];
const dir = mkdtempSync(path.join(tmpdir(), "afk-mirror-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("where a registry read goes", () => {
  it("goes under mirror/<registry>/ where Zot mirrors the registry, Docker Hub's hosts as docker.io", () => {
    expect(mirrorRoute("ghcr.io", "/v2/devcontainers/features/node/manifests/1", MIRRORS)).toEqual({ path: "/v2/mirror/ghcr.io/devcontainers/features/node/manifests/1" });
    expect(mirrorRoute("registry-1.docker.io", "/v2/library/debian/manifests/bookworm-slim", MIRRORS)).toEqual({ path: "/v2/mirror/docker.io/library/debian/manifests/bookworm-slim" });
    expect(mirrorRoute("Index.Docker.io", `/v2/library/debian/blobs/sha256:${"a".repeat(64)}`, MIRRORS)).toEqual({ path: `/v2/mirror/docker.io/library/debian/blobs/sha256:${"a".repeat(64)}` });
    expect(mirrorRoute("ghcr.io", "/v2/", MIRRORS)).toEqual({ path: "/v2/" });
  });

  it("is refused by name on a public image registry Zot doesn't mirror, such as MCR", () => {
    expect(mirrorRoute("mcr.microsoft.com", "/v2/devcontainers/base/manifests/bookworm", MIRRORS)).toEqual({ refused: "mcr.microsoft.com/devcontainers/base:bookworm" });
    expect(mirrorRoute("mcr.microsoft.com", `/v2/devcontainers/base/blobs/sha256:${"b".repeat(64)}`, MIRRORS)).toEqual({ refused: `mcr.microsoft.com/devcontainers/base@sha256:${"b".repeat(64)}` });
    expect(mirrorRoute("ghcr.io", "/v2/devcontainers/features/node/manifests/1", ["docker.io"])).toEqual({ refused: "ghcr.io/devcontainers/features/node:1" });
  });

  it("is left alone for any other host, and for anything outside the registry API", () => {
    expect(mirrorRoute("registry.example.test", "/v2/team/base/manifests/1", MIRRORS)).toBeNull();
    expect(mirrorRoute("ghcr.io", "/token?scope=repository:devcontainers/features/node:pull", MIRRORS)).toBeNull();
    expect(mirrorRoute("github.com", "/devcontainers/features/releases/download/x.tgz", MIRRORS)).toBeNull();
  });

  it("refuses every public image registry the hub drops from a registries cell's base list, as base-list.ts decides them, where Zot mirrors none", () => {
    const registries = { codeartifact: { domain: "afk-fixture", owner: "444455556666", region: "eu-west-2", npm: "npm", pypi: "pypi", assets: "assets-444455556666-eu-west-2" } };
    const dropped = baseListFor(null).map((e) => e.host).filter((h) => !baseListFor(registries).some((e) => e.host === h));
    // Every one the builder refuses is dropped there, and each is refused here.
    expect(PUBLIC_IMAGE_REGISTRIES.filter((h) => !dropped.includes(h))).toEqual([]);
    expect(PUBLIC_IMAGE_REGISTRIES.map((h) => mirrorRoute(h, "/v2/x/y/manifests/1", []))).toEqual(PUBLIC_IMAGE_REGISTRIES.map((h) => ({ refused: `${h === "registry-1.docker.io" ? "docker.io" : h}/x/y:1` })));
  });
});

describe("a Compose service's image, pinned through its mirror", () => {
  it("names its mirror's repository and tag, Docker Hub's official images under library/", () => {
    expect(mirrorReference("postgres:17-alpine", MIRRORS)).toEqual({ repository: "mirror/docker.io/library/postgres", ref: "17-alpine" });
    expect(mirrorReference("docker.io/bitnami/redis", MIRRORS)).toEqual({ repository: "mirror/docker.io/bitnami/redis", ref: "latest" });
    expect(mirrorReference("quay.io/keycloak/keycloak:26.0", MIRRORS)).toEqual({ repository: "mirror/quay.io/keycloak/keycloak", ref: "26.0" });
  });

  it("is null for a pinned image, an unmirrored registry and another host", () => {
    expect(mirrorReference(`postgres@sha256:${"c".repeat(64)}`, MIRRORS)).toBeNull();
    expect(mirrorReference("mcr.microsoft.com/mssql/server:2022-latest", MIRRORS)).toBeNull();
    expect(mirrorReference("registry.example.test:5000/team/db:1", MIRRORS)).toBeNull();
  });
});

describe("the CLI's env", () => {
  it("loads the reroute only where the cell names mirrors, so a build on any other cell runs as it did", () => {
    const plain = { HOME: "/home/node", NODE_OPTIONS: "--max-old-space-size=1024" };
    expect(cliEnv(plain, "afk-cell-agent.x.svc:8084", "/tmp/r")).toBe(plain);
    expect(cliEnv({ ...plain, AFK_IMAGE_MIRRORS: "" }, "afk-cell-agent.x.svc:8084", "/tmp/r")).toEqual({ ...plain, AFK_IMAGE_MIRRORS: "" });
    const on = cliEnv({ ...plain, AFK_IMAGE_MIRRORS: "docker.io,ghcr.io" }, "afk-cell-agent.x.svc:8084", "/tmp/r", "/opt/afk-builder/images/builder/registry-mirror.mts");
    expect(on).toMatchObject({
      NODE_OPTIONS: "--max-old-space-size=1024 --import=/opt/afk-builder/images/builder/registry-mirror.mts",
      AFK_MIRROR_FORWARDER: "afk-cell-agent.x.svc:8084",
      AFK_MIRROR_REFUSALS: "/tmp/r",
    });
  });

  it("is refused where the build's sign-in names no forwarder", () => {
    expect(forwarderAuth(JSON.stringify({ auths: { "fwd:8084": { auth: "YnVpbGQ6dG9r" } } }), "fwd:8084")).toBe("Basic YnVpbGQ6dG9r");
    expect(forwarderAuth(JSON.stringify({ auths: {} }), "fwd:8084")).toBeNull();
  });
});

describe("why a build failed on an unmirrored registry", () => {
  it("names each image once, by the first reference read of it, its registry, and the mirrors the cell reads through", () => {
    const read = ["mcr.microsoft.com/devcontainers/base:bookworm", `mcr.microsoft.com/devcontainers/base@sha256:${"a".repeat(64)}`, "mcr.microsoft.com/devcontainers/base:bookworm", ""];
    expect(refusalWords(read, ["docker.io", "ghcr.io"])).toBe(
      "mcr.microsoft.com/devcontainers/base:bookworm is on mcr.microsoft.com, which this cell's Zot doesn't mirror: a cell with registries of its own reads images and Features only through its mirrors of docker.io, ghcr.io (the AWS pack's Known limits)",
    );
    expect(refusalWords(["mcr.microsoft.com/a:1", "mcr.microsoft.com/b@sha256:" + "b".repeat(64)], ["docker.io"])).toMatch(/^mcr\.microsoft\.com\/a:1, mcr\.microsoft\.com\/b@sha256:b{64} are on mcr\.microsoft\.com,/);
    expect(refusalWords([""], ["docker.io"])).toBeNull();
  });
});

describe("the reroute in the CLI's Node", () => {
  /** A forwarder stand-in, answering each read with what it was asked. */
  async function forwarder(): Promise<{ host: string; seen: { method: string; url: string; headers: IncomingHttpHeaders }[]; close: () => void }> {
    const seen: { method: string; url: string; headers: IncomingHttpHeaders }[] = [];
    const server = createServer((req, res) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      res.writeHead(200, { "content-type": "application/json", "docker-content-digest": `sha256:${"d".repeat(64)}` });
      res.end(JSON.stringify({ url: req.url }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
  }

  /** The env the builder hands the CLI, with the build's sign-in on the forwarder. */
  function envFor(host: string, mirrors = "docker.io,ghcr.io"): Record<string, string> {
    const docker = path.join(dir, `docker-${host.replace(/\W/g, "-")}`);
    mkdirSync(docker, { recursive: true });
    writeFileSync(path.join(docker, "config.json"), JSON.stringify({ auths: { [host]: { auth: Buffer.from("build:tok").toString("base64") } } }));
    return { DOCKER_CONFIG: docker, AFK_IMAGE_MIRRORS: mirrors, AFK_MIRROR_FORWARDER: host, AFK_MIRROR_REFUSALS: path.join(docker, "refused") };
  }

  /** A read as the CLI's follow-redirects makes it: node:https's request, with options, a proxy agent and a callback. */
  function read(mod: { request: typeof https.request }, hostname: string, p: string, method = "GET"): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = mod.request(
        { hostname, host: hostname, port: "", path: p, method, headers: { accept: "application/vnd.oci.image.manifest.v1+json", authorization: "Bearer from-ghcr", "user-agent": "devcontainer" }, agent: new https.Agent() },
        (res) => {
          const parts: Buffer[] = [];
          res.on("data", (c) => parts.push(c));
          res.on("end", () => resolve(Buffer.concat(parts).toString()));
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  it("sends a Feature's and a Docker Hub base's reads to the forwarder's mirror, signed in as the build", async () => {
    const fwd = await forwarder();
    const mod = { request: https.request, get: https.get };
    const undo = routeRegistryReads(envFor(fwd.host), mod);
    try {
      await read(mod, "ghcr.io", "/v2/devcontainers/features/node/manifests/1");
      await read(mod, "registry-1.docker.io", "/v2/library/debian/manifests/bookworm-slim", "HEAD");
      await new Promise<void>((resolve) => mod.get({ hostname: "ghcr.io", path: `/v2/devcontainers/features/common-utils/blobs/sha256:${"e".repeat(64)}` }, (res) => (res.resume(), res.on("end", resolve))));
    } finally {
      undo();
      fwd.close();
    }
    expect(fwd.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET /v2/mirror/ghcr.io/devcontainers/features/node/manifests/1",
      "HEAD /v2/mirror/docker.io/library/debian/manifests/bookworm-slim",
      `GET /v2/mirror/ghcr.io/devcontainers/features/common-utils/blobs/sha256:${"e".repeat(64)}`,
    ]);
    for (const s of fwd.seen) {
      expect(s.headers.authorization).toBe(`Basic ${Buffer.from("build:tok").toString("base64")}`);
      expect(s.headers.host).toBe(fwd.host);
    }
    expect(fwd.seen[0].headers).toMatchObject({ accept: "application/vnd.oci.image.manifest.v1+json", "user-agent": "devcontainer" });
    expect(mod.request).toBe(https.request);
  });

  it("writes down a read of an unmirrored public registry and lets every other request go as it was", async () => {
    const fwd = await forwarder();
    const asked: unknown[][] = [];
    const original = ((...a: unknown[]) => (asked.push(a), { end() {}, on() {} })) as unknown as typeof https.request;
    const mod = { request: original, get: https.get };
    const env = envFor(fwd.host, "docker.io");
    routeRegistryReads(env, mod);
    try {
      mod.request({ hostname: "ghcr.io", path: "/v2/devcontainers/features/node/manifests/1" });
      mod.request({ hostname: "mcr.microsoft.com", path: "/v2/devcontainers/base/manifests/bookworm" });
      mod.request("https://registry.example.test/v2/team/base/manifests/1");
    } finally {
      fwd.close();
    }
    expect(asked).toHaveLength(3);
    expect(fwd.seen).toEqual([]);
    expect(readFileSync(env.AFK_MIRROR_REFUSALS!, "utf8").trim().split("\n")).toEqual(["ghcr.io/devcontainers/features/node:1", "mcr.microsoft.com/devcontainers/base:bookworm"]);
  });

  it("puts nothing in place on a cell that names no mirrors", () => {
    const mod = { request: https.request, get: https.get };
    routeRegistryReads({ AFK_MIRROR_FORWARDER: "fwd:8084" }, mod);
    expect(mod.request).toBe(https.request);
    expect(mod.get).toBe(https.get);
  });
});

describe("the CLI it was read against", () => {
  it("is the builder's pinned @devcontainers/cli 0.90.0, whose registry reads go through node:https's request", () => {
    // A new CLI is read again before this moves: one that reads registries any other way skips the reroute, and a registries cell's builds fail at the gateway.
    const dockerfile = readFileSync(path.join(__dirname, "Dockerfile"), "utf8");
    expect(/^ARG DEVCONTAINERS_CLI_VERSION=(\S+)$/m.exec(dockerfile)?.[1]).toBe("0.90.0");
    expect(dockerfile).toMatch(/^COPY images\/builder\/build\.mts images\/builder\/gateway\.mts images\/builder\/registry-mirror\.mts \/opt\/afk-builder\/images\/builder\/$/m);
  });
});
