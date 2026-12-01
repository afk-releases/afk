import { describe, expect, it } from "vitest";
import { buildConfig, composeFilesOf, composeSeconds, dockerfileSources, parseJsonc, readToolchain } from "./devcontainer";

const REPO = "/w/shop";

/** A product's devcontainer.json, shaped as a client product's Do wrote one. */
const CONFIG = `// shop's toolchain
{
  "name": "shop",
  "dockerComposeFile": ["../docker-compose.yml", "compose.yml"],
  "service": "workspace",
  "runServices": ["workspace", "postgres", "keycloak", "mailpit"],
  "workspaceFolder": "/workspaces/shop",
  "features": {
    // kubectl and helm
    "ghcr.io/devcontainers/features/kubectl-helm-minikube:1": { "minikube": "none" },
    "ghcr.io/devcontainers/features/azure-cli:1": {},
  },
  "remoteUser": "node",
  "postCreateCommand": "pnpm install --frozen-lockfile"
}`;

/** `docker compose config --format json` over its two files, trimmed. */
const COMPOSE = {
  services: {
    workspace: {
      build: { context: `${REPO}/.devcontainer`, dockerfile: "Dockerfile" },
      command: ["sleep", "infinity"],
      environment: { SHOP_PG_ADMIN_URL: "postgres://shop:shop@postgres:5432/postgres" },
      volumes: [{ type: "bind", source: REPO, target: "/workspaces/shop" }],
      depends_on: { postgres: { condition: "service_healthy" } },
    },
    postgres: {
      image: "postgres:18-alpine",
      environment: { POSTGRES_USER: "shop", POSTGRES_PASSWORD: "shop" },
      ports: [{ mode: "ingress", target: 5432, published: "5433", protocol: "tcp" }],
      volumes: [{ type: "volume", source: "postgres-data", target: "/var/lib/postgresql" }],
      healthcheck: { test: ["CMD-SHELL", "pg_isready -U shop"], interval: "2s", timeout: "3s", retries: 30 },
      networks: { default: null },
    },
    keycloak: {
      image: "shop-keycloak:dev",
      build: { context: REPO, dockerfile: "apps/keycloak-theme/Dockerfile" },
      command: ["start-dev", "--import-realm", "--http-port=8081"],
      ports: [{ target: 8081, published: "8081" }],
      volumes: [{ type: "bind", source: `${REPO}/tools/dev/keycloak/subjects.json`, target: "/opt/keycloak/data/import/subjects.json", read_only: true }],
      healthcheck: { test: ["CMD-SHELL", "exec 3<>/dev/tcp/127.0.0.1/9000"], interval: "3s", timeout: "5s", retries: 40 },
    },
    mailpit: {
      image: "axllent/mailpit:v1.31.2",
      ports: [{ target: 1025 }, { target: 8025 }],
      networks: { default: { aliases: ["shop-mailpit"] } },
      healthcheck: { test: ["CMD", "/mailpit", "readyz"], interval: "2s", timeout: "3s", retries: 30 },
    },
  },
};

describe("reading a devcontainer.json (AFK-641)", () => {
  it("parses JSON with comments and trailing commas, leaving strings alone", () => {
    expect(parseJsonc(`{ "a": "http://x//y", /* c */ "b": [1, 2,], }`)).toEqual({ a: "http://x//y", b: [1, 2] });
    expect(composeFilesOf(CONFIG)).toEqual(["docker-compose.yml", ".devcontainer/compose.yml"]);
  });

  it("takes shop's toolchain from its Compose main service, and its services as sidecars", () => {
    const spec = readToolchain({ configText: CONFIG, repoDir: REPO, compose: COMPOSE });
    expect(spec.build).toEqual({ kind: "dockerfile", context: ".devcontainer", dockerfile: ".devcontainer/Dockerfile", args: {}, target: null });
    expect(spec.user).toBe("node");
    expect(spec.env).toEqual({ SHOP_PG_ADMIN_URL: "postgres://shop:shop@postgres:5432/postgres" });
    expect([spec.containerEnv, spec.remoteEnv]).toEqual([{ SHOP_PG_ADMIN_URL: "postgres://shop:shop@postgres:5432/postgres" }, {}]);
    expect(spec.lifecycle).toEqual({ postCreateCommand: "pnpm install --frozen-lockfile" });
    expect(spec.unsupported).toEqual([]);
    expect(spec.services.map((s) => s.name)).toEqual(["postgres", "keycloak", "mailpit"]);

    const [pg, kc, mp] = spec.services;
    expect(pg).toMatchObject({ image: "postgres:18-alpine", build: null, ports: [5432], scratch: ["/var/lib/postgresql"] });
    expect(pg.health).toEqual({ exec: ["sh", "-c", "pg_isready -U shop"], intervalSeconds: 2, timeoutSeconds: 3, retries: 30, startPeriodSeconds: 0 });
    expect(kc.build).toEqual({ context: ".", dockerfile: "apps/keycloak-theme/Dockerfile", args: {}, target: null });
    expect(kc.command).toEqual(["start-dev", "--import-realm", "--http-port=8081"]);
    expect(kc.files).toEqual([{ source: "tools/dev/keycloak/subjects.json", target: "/opt/keycloak/data/import/subjects.json" }]);
    expect(mp.aliases).toEqual(["mailpit", "shop-mailpit"]);
    expect(mp.health?.exec).toEqual(["/mailpit", "readyz"]);
  });

  it("names what it won't run, and runs the rest", () => {
    const compose = {
      services: {
        ...COMPOSE.services,
        docker: { image: "docker:dind", privileged: true },
        host: { image: "busybox", volumes: [{ type: "bind", source: "/var/run/docker.sock", target: "/var/run/docker.sock" }] },
        other: { image: "redis", ports: [{ target: 5432 }] },
      },
    };
    const config = CONFIG.replace(`"runServices": ["workspace", "postgres", "keycloak", "mailpit"],`, "");
    const spec = readToolchain({ configText: config, repoDir: REPO, compose });
    expect(spec.services.map((s) => s.name)).toEqual(["postgres", "keycloak", "mailpit"]);
    expect(spec.unsupported).toEqual([
      { service: "docker", key: "privileged", why: "not in the subset afk runs beside a session" },
      { service: "host", key: "volumes", why: "/var/run/docker.sock is not a file inside the repo" },
      { service: "other", key: "ports", why: "5432 is already postgres's in the pod" },
    ]);
  });

  it("reads a plain image or Dockerfile config, and derives the config it builds", () => {
    const spec = readToolchain({
      configText: `{ "build": { "dockerfile": "Dockerfile", "context": ".." }, "features": { "f:1": {} }, "containerEnv": { "A": "1" }, "remoteEnv": { "A": "2" } }`,
      repoDir: REPO,
    });
    expect(spec.build).toEqual({ kind: "dockerfile", dockerfile: ".devcontainer/Dockerfile", context: ".", args: {}, target: null });
    expect(spec.env).toEqual({ A: "2" });
    // Kept apart too, for a session's env to layer (AFK-5869).
    expect([spec.containerEnv, spec.remoteEnv]).toEqual([{ A: "1" }, { A: "2" }]);
    expect(buildConfig(spec)).toEqual({ name: "toolchain", build: { dockerfile: "Dockerfile", context: ".." }, features: { "f:1": {} } });

    const compose = readToolchain({ configText: CONFIG, repoDir: REPO, compose: COMPOSE });
    expect(buildConfig(compose)).toEqual({
      name: "shop",
      build: { dockerfile: "Dockerfile", context: "." },
      features: compose.features,
      remoteUser: "node",
    });
    expect(readToolchain({ configText: `{ "image": "mcr.microsoft.com/devcontainers/base:bookworm" }`, repoDir: REPO }).build).toEqual({
      kind: "image",
      image: "mcr.microsoft.com/devcontainers/base:bookworm",
    });
  });

  it("reads a Dockerfile's inputs from its COPY lines, as keycloak-inputs.sh does", () => {
    const text = [
      "FROM node:24 AS theme",
      "COPY package.json pnpm-lock.yaml ./",
      "COPY packages/design-tokens packages/design-tokens",
      'COPY ["apps/keycloak-theme", "apps/keycloak-theme"]',
      "FROM keycloak",
      "COPY --from=theme /app/x.jar /opt/",
      "ADD --chown=1000 tools/dev/a.mjs \\",
      "  tools/dev/a.mjs",
    ].join("\n");
    expect(dockerfileSources(text)).toEqual(["package.json", "pnpm-lock.yaml", "packages/design-tokens", "apps/keycloak-theme", "tools/dev/a.mjs"]);
    expect(dockerfileSources("COPY src/*.ts /app/")).toBeNull();
    expect(composeSeconds("1m30s", 0)).toBe(90);
    expect(composeSeconds("500ms", 0)).toBe(1);
  });
});
