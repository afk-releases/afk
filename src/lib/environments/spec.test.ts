import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EnvironmentSpecError, LOCAL_RETIRED, fill, installValues, parseEnvironmentSpec, type ClusterSpec } from "./spec";

describe(".afk/environment.yaml", () => {
  it("names where by-eye checks look: a delivery target, else nowhere (AFK-1953, AFK-10070)", () => {
    const cluster = "manifests: deploy/\n";
    expect(parseEnvironmentSpec(cluster).byEye).toBeNull();
    expect(parseEnvironmentSpec(`${cluster}by_eye: stg\n`).byEye).toBe("stg");
    expect(parseEnvironmentSpec(`${cluster}by_eye: integration\n`).byEye).toBeNull();
    // A `hub:` block is read in place of the top level, and the top level's by_eye with it.
    expect(parseEnvironmentSpec("manifests: deploy/\nby_eye: stg\nhub: { manifests: deploy/hub }\n").byEye).toBe("stg");
    expect(() => parseEnvironmentSpec(`${cluster}by_eye: Not A Name\n`)).toThrow(/by_eye names a delivery target/);
  });

  it("reads follows_main and makes nothing of it, since no product keeps an integration (AFK-10070)", () => {
    const cluster = "manifests: deploy/\n";
    const plain = parseEnvironmentSpec(cluster);
    // No key a product must set: a file with it or without it, either way, parses alike.
    for (const v of ["true", "false", '"no"']) expect(parseEnvironmentSpec(`${cluster}follows_main: ${v}\n`)).toEqual(plain);
    expect(plain).not.toHaveProperty("followsMain");
  });

  it("names the Secrets a Do may put values into in its own copy, and refuses a malformed one (AFK-7610)", () => {
    const cluster = "manifests: deploy/\n";
    expect(parseEnvironmentSpec(cluster).copySecrets).toEqual({});
    expect(parseEnvironmentSpec(`${cluster}copy_secrets:\n  shop-stripe:\n    keys: [secretKey, webhookSecret, secretKey]\n    restart: [deployment/shop-back-office]\n  other.one: { keys: [a_b.c-d] }\n`).copySecrets).toEqual({
      "shop-stripe": { keys: ["secretKey", "webhookSecret"], restart: ["deployment/shop-back-office"] },
      "other.one": { keys: ["a_b.c-d"], restart: [] },
    });
    expect(() => parseEnvironmentSpec(`${cluster}copy_secrets: [shop-stripe]\n`)).toThrow(/copy_secrets must be a map/);
    expect(() => parseEnvironmentSpec(`${cluster}copy_secrets: { Shop_Stripe: { keys: [a] } }\n`)).toThrow(/a Secret's name/);
    expect(() => parseEnvironmentSpec(`${cluster}copy_secrets: { shop-stripe: { keys: [] } }\n`)).toThrow(/keys must list/);
    expect(() => parseEnvironmentSpec(`${cluster}copy_secrets: { shop-stripe: { keys: ["a b"] } }\n`)).toThrow(/keys must list/);
    // A pod is no workload a rollout restarts.
    expect(() => parseEnvironmentSpec(`${cluster}copy_secrets: { shop-stripe: { keys: [a], restart: [pod/shop-0] } }\n`)).toThrow(/restart lists workloads/);
  });

  it("reads a chart from another repo, with images and per-environment overrides", () => {
    const spec = parseEnvironmentSpec(`
images:
  shop:
    args: { COMMIT_SHA: "\${sha}", BUNDLE_VERSION: "0.1.\${count}" }
    contexts: { previous: previous }
  keycloak:
    dockerfile: apps/keycloak-theme/Dockerfile
chart:
  repo: shop-compose
  path: ./charts/shop
  values: [charts/shop/values-integration.yaml]
  set: { backOffice.image: "\${image.shop.repository}", backOffice.tag: "\${image.shop.tag}" }
integration:
  set: { manager.password: shop }
health: health
replaces: [back-office]
`);
    expect(spec.kind).toBe("cluster");
    if (spec.kind !== "cluster") return;
    expect(spec.images).toEqual([
      { name: "shop", dockerfile: "Dockerfile", context: ".", target: null, args: { COMMIT_SHA: "${sha}", BUNDLE_VERSION: "0.1.${count}" }, contexts: { previous: "previous" } },
      { name: "keycloak", dockerfile: "apps/keycloak-theme/Dockerfile", context: ".", target: null, args: {}, contexts: {} },
    ]);
    expect(spec.deploy).toEqual({
      kind: "chart",
      repo: "shop-compose",
      path: "charts/shop",
      values: ["charts/shop/values-integration.yaml"],
      set: { "backOffice.image": "${image.shop.repository}", "backOffice.tag": "${image.shop.tag}" },
    });
    expect(spec.overrides.integration).toEqual({ values: [], set: { "manager.password": "shop" } });
    expect(spec.health).toBe("/health");
    expect(spec.open).toBe("${origin}/");
  });

  it("reads manifests", () => {
    const spec = parseEnvironmentSpec("images: { web: {} }\nmanifests: deploy/\n");
    expect(spec.kind === "cluster" && spec.deploy).toEqual({ kind: "manifests", repo: null, path: "deploy/" });
  });

  it("refuses a demo environment with the reason, and reads demo: false as nothing (AFK-1869)", () => {
    for (const demo of ["demo: true", "demo: {}", "demo: { set: { a: b } }", "demo: yes please"]) {
      expect(() => parseEnvironmentSpec(`images: { web: {} }\nmanifests: deploy/\n${demo}\n`)).toThrow(/the demo environment is retired \(AFK-1869\): drop `demo:`/);
    }
    expect(() => parseEnvironmentSpec("local: { command: x }\nhub: { manifests: deploy/, demo: true }\n")).toThrow(/demo environment is retired/);
    const spec = parseEnvironmentSpec("images: { web: {} }\nmanifests: deploy/\ndemo: false\n");
    expect(spec.kind === "cluster" && Object.keys(spec.overrides)).toEqual(["integration"]);
  });

  it("reads how long a chart's install waits, 10 minutes where it says nothing (AFK-7861)", () => {
    expect(parseEnvironmentSpec("chart: { path: c }\n").installWait).toBe(10);
    expect(parseEnvironmentSpec("chart: { path: c }\ninstall_wait: 25m\n").installWait).toBe(25);
    expect(parseEnvironmentSpec("chart: { path: c }\ninstall_wait: 15\n").installWait).toBe(15);
    for (const bad of ["0m", "61m", "1h", "2.5m", "soon"]) expect(() => parseEnvironmentSpec(`chart: { path: c }\ninstall_wait: ${bad}\n`), bad).toThrow(/install_wait is whole minutes from 1 to 60/);
    // afk's own copies seed their board inside it.
    expect(parseEnvironmentSpec(readFileSync(path.join(process.cwd(), ".afk/environment.yaml"), "utf8")).installWait).toBe(25);
  });

  it("refuses a local environment, which nothing runs now (AFK-2282)", () => {
    expect(() => parseEnvironmentSpec("local: { name: afk-integration, command: npm run tier, url: 'http://localhost:2351' }\n")).toThrow(LOCAL_RETIRED);
    expect(() => parseEnvironmentSpec("local: { command: x }\nchart: { path: c }\n")).toThrow(LOCAL_RETIRED);
  });

  it("reads a `hub:` block in place of the top level, so a commit of afk from before AFK-2282 reads as the hub ran it (AFK-1210)", () => {
    const text = `
local: { name: afk-integration, command: npm run tier }
replaces: [afk]
hub:
  images: { hub: { dockerfile: images/hub/Dockerfile, target: hub } }
  chart: { path: deploy/integration/chart }
  cluster: virtual
  demo: false
  health: /api/status
`;
    const hub = parseEnvironmentSpec(text) as ClusterSpec;
    expect(hub).toMatchObject({ kind: "cluster", virtual: true, health: "/api/status" });
    expect(hub.images).toEqual([{ name: "hub", dockerfile: "images/hub/Dockerfile", context: ".", target: "hub", args: {}, contexts: {} }]);
    expect(hub.deploy).toEqual({ kind: "chart", repo: null, path: "deploy/integration/chart", values: [], set: {} });
    // `replaces:`, which named the runs an environment retired, is read as nothing.
    expect(parseEnvironmentSpec("hub: { manifests: deploy/, replaces: [old] }\nreplaces: [afk]\n")).toMatchObject({ kind: "cluster" });
    expect(() => parseEnvironmentSpec("hub: { local: { command: x } }\n")).toThrow(/no local/);
    expect(() => parseEnvironmentSpec("hub: [x]\n")).toThrow(/hub must be a map/);
  });

  it("reads afk's own file as a hub with a slim cell (AFK-1210)", () => {
    const text = readFileSync(path.join(process.cwd(), ".afk/environment.yaml"), "utf8");
    const hub = parseEnvironmentSpec(text) as ClusterSpec;
    expect(hub).toMatchObject({ kind: "cluster", virtual: true });
    // Its by-eye checks look at staging's hub (AFK-4868, AFK-5519).
    expect(hub.byEye).toBe("stg-hub");
    for (const image of hub.images) expect(existsSync(path.join(process.cwd(), image.dockerfile)), image.dockerfile).toBe(true);
    // A copy's hub skips `next build`'s type check, as a release's does (AFK-5042).
    expect(hub.images.find((i) => i.name === "hub")?.args).toMatchObject({ AFK_BUILD_SKIP_TYPES: "1" });
    for (const i of hub.images.filter((i) => i.name !== "hub")) expect(i.args).not.toHaveProperty("AFK_BUILD_SKIP_TYPES");
    expect(hub.deploy.kind === "chart" && existsSync(path.join(process.cwd(), hub.deploy.path, "Chart.yaml"))).toBe(true);
    // Every value it sets fills from what a hub in a cell gives it.
    const install = Object.fromEntries(
      [...text.matchAll(/\$\{install\.([a-z0-9._-]+)\}/g)].map((m) => [m[1], "x"]),
    );
    const f = { sha: "a".repeat(40), count: 1, env: "integration", namespace: "n", host: "h", port: 443, scheme: "https", gateway: { name: "g", namespace: "gn" }, install, hub: { "environment-key": "k" }, installWait: hub.installWait, images: Object.fromEntries(hub.images.map((i) => [i.name, { repository: "r", digest: "d", tag: "t", ref: "r@d" }])) };
    if (hub.deploy.kind === "chart") for (const v of Object.values(hub.deploy.set)) expect(() => fill(v, f)).not.toThrow();
    for (const i of hub.images) for (const v of Object.values(i.args)) expect(() => fill(v, f)).not.toThrow();
  });

  it("fills what the installation gives its environments, and refuses a name it doesn't give (AFK-1210)", () => {
    expect(fill("${install.oidc-client-id}", { install: { "oidc-client-id": "abc" } })).toBe("abc");
    expect(() => fill("${install.nope}", { install: {} })).toThrow(/doesn't give its environments/);
    expect(installValues({ AFK_INSTALL_VALUES: '{"a":"1","admins":[{"oid":"x"}]}' })).toEqual({ a: "1", admins: '[{"oid":"x"}]' });
    expect(installValues({ AFK_INSTALL_VALUES: "not json" })).toEqual({});
  });

  it("fills what the hub gives an environment in a cell, and nothing on a Mac (AFK-1367)", () => {
    expect(fill("${hub.environment-key}", { hub: { "environment-key": "MFkw" } })).toBe("MFkw");
    expect(() => fill("${hub.environment-key}", {})).toThrow(/only by a hub/);
    expect(() => fill("${hub.nope}", { hub: { "environment-key": "MFkw" } })).toThrow(/only by a hub/);
  });

  it("fills the install's wait in whole minutes, and refuses it where the fill has none (AFK-10057)", () => {
    expect(fill("${install_wait}", { installWait: 25 })).toBe("25");
    expect(() => fill("${install_wait}", {})).toThrow(/isn't known yet/);
  });

  it("refuses what it can't deploy, and a path out of the repo", () => {
    expect(() => parseEnvironmentSpec("images: {}\n")).toThrow(EnvironmentSpecError);
    expect(() => parseEnvironmentSpec("chart: { path: ../elsewhere }\n")).toThrow(/inside the repo/);
    expect(() => parseEnvironmentSpec("chart: { path: c }\nmanifests: d\n")).toThrow(/not both/);
    expect(() => parseEnvironmentSpec("- not a map\n")).toThrow(/must be a map/);
  });
});

describe("filling placeholders", () => {
  const f = {
    sha: "8c41f2e0a1b2c3d4",
    count: 412,
    env: "integration" as const,
    namespace: "fixture-integration",
    host: "integration.fixture.localhost",
    port: 2380,
    images: { web: { ref: "127.0.0.1:5050/products/fixture/env-web@sha256:ab", repository: "127.0.0.1:5050/products/fixture/env-web", digest: "sha256:ab", tag: "8c41f2e0a1b2c3d4" } },
  };

  it("fills the commit, the environment and each image", () => {
    expect(fill("0.1.${count} ${short} ${env} ${namespace} http://${host}:${port}", f)).toBe(
      "0.1.412 8c41f2e integration fixture-integration http://integration.fixture.localhost:2380",
    );
    expect(fill("${image.web} ${image.web.repository}:${image.web.tag} ${image.web.digest}", f)).toBe(
      "127.0.0.1:5050/products/fixture/env-web@sha256:ab 127.0.0.1:5050/products/fixture/env-web:8c41f2e0a1b2c3d4 sha256:ab",
    );
  });

  it("refuses a placeholder it doesn't fill, rather than leaving it in", () => {
    expect(() => fill("${image.api}", f)).toThrow(/names nothing/);
    expect(() => fill("${nope}", f)).toThrow(/names nothing/);
    expect(() => fill("${sha}", { env: "demo" })).toThrow(/isn't known yet/);
  });
});

describe("environments in cells (AFK-814)", () => {
  it("reads `cluster: virtual`, and refuses any other kind of cluster", () => {
    expect((parseEnvironmentSpec("manifests: deploy/\ncluster: virtual\n") as ClusterSpec).virtual).toBe(true);
    expect((parseEnvironmentSpec("manifests: deploy/\ncluster: namespace\n") as ClusterSpec).virtual).toBe(false);
    expect((parseEnvironmentSpec("manifests: deploy/\n") as ClusterSpec).virtual).toBe(false);
    expect(() => parseEnvironmentSpec("manifests: deploy/\ncluster: vcluster\n")).toThrow(/namespace.*virtual/);
  });

  it("fills a cell's names: https on 443 with no port in the origin, and the Gateway a route attaches to", () => {
    const f = {
      env: "integration",
      host: "integration-fixture.devsquad.afk.dev-squad.com",
      port: 443,
      scheme: "https",
      gateway: { name: "environments", namespace: "afk-cell-devsquad" },
    };
    expect(fill("${origin}/ ${gateway.namespace}/${gateway.name}", f)).toBe("https://integration-fixture.devsquad.afk.dev-squad.com/ afk-cell-devsquad/environments");
    expect(fill("${origin}", { host: "integration.fixture.localhost", port: 2380, scheme: "http" })).toBe("http://integration.fixture.localhost:2380");
    expect(fill("[${gateway.name}]", { gateway: { name: "", namespace: "" } })).toBe("[]");
  });
});
