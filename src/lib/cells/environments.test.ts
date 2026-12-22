import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An environment's deploy in a cell, the hub's side (AFK-814): what it asks
 * of the cell's agent, in order, and what it fills before it asks.
 */

const asked: { cellId: string; action: string; args: Record<string, any>; timeoutMs: number }[] = [];
vi.mock("./ask", () => ({
  askCell: async (cellId: string, task: { action: string; args: Record<string, any> }, timeoutMs: number, onProgress?: (p: Record<string, unknown>) => void) => {
    asked.push({ cellId, ...task, timeoutMs });
    if (task.action === "env-build") {
      onProgress?.({ output: "waiting for the fenced BuildKit behind another build since 14:28 UTC, 1 ahead" });
      return {
        output: "built",
        images: { web: { ref: "zot.devsquad.x/products/fixture/env-web@sha256:aa", repository: "zot.devsquad.x/products/fixture/env-web", digest: "sha256:aa", tag: "t" } },
      };
    }
    return { output: "installed" };
  },
}));
const offered: string[] = [];
vi.mock("./checks", () => ({
  offerTree: (cellId: string, gitDir: string, sha: string) => {
    offered.push(`${cellId}:${sha}`);
    return `token-${offered.length}`;
  },
  withdrawTree: (t: string) => offered.push(`withdrawn:${t}`),
  runGateway: (o: { job: string; runId: string; ttlMs: number }) => ({ id: o.runId, token: `afkgw1.${o.runId}.${o.job}.${o.ttlMs}` }),
  runGatewayLifeMs: (ttlMs: number) => ttlMs + 3_600_000,
}));

const { buildInCell, deployInCell, readCellEnvironments, secretInCell } = await import("./environments");
const { parseEnvironmentSpec } = await import("../environments/spec");
const { BUILDKIT_WAIT_MS, INSTALL_WAIT_MINUTES, SECRET_STEP_MS } = await import("./types");
const { MAIN_SCAN_ENV } = await import("../vuln-monitor-sweep");

const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-env-"));
const git = (...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
git("init", "-q", "-b", "main");
mkdirSync(path.join(dir, "deploy"));
writeFileSync(path.join(dir, "deploy", "web.yaml"), "image: ${image.web}\nhost: ${host}\nparent: ${gateway.namespace}/${gateway.name}\n");
git("add", ".");
git("commit", "-q", "-m", "x");
const sha = git("rev-parse", "HEAD");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const repo = { id: "r", name: "fixture", localPath: dir, cloned: true } as never;
const product = { id: "p", slug: "fixture", name: "Fixture", clientId: "c1", repos: [repo] } as never;
const names = {
  place: { kind: "cell", cellId: "cell-1", environments: { cell: "devsquad", domain: "cell.afk.example.com", ingress: "gateway", gateway: { name: "environments", namespace: "afk-cell-devsquad" } } },
  namespace: "devsquad-fixture-integration",
  host: "integration-fixture.cell.afk.example.com",
  scheme: "https",
  port: 443,
  gateway: { name: "environments", namespace: "afk-cell-devsquad" },
} as never;

beforeEach(() => {
  asked.length = 0;
  offered.length = 0;
});

describe("an environment's deploy in a cell", () => {
  it("builds in the cell, then installs the manifests it filled with the digests and the cell's names, then withdraws the tree", async () => {
    const spec = parseEnvironmentSpec("images:\n  web:\n    args: { SHA: \"${sha}\" }\nmanifests: deploy/\nhealth: /\ncluster: virtual\n");
    const log: string[] = [];
    const images = await deployInCell({ product, env: "integration", spec: spec as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log, gitDir: () => dir, runId: "env-1" });
    expect(asked.map((a) => a.action)).toEqual(["env-build", "env-install"]);
    expect(asked.every((a) => a.cellId === "cell-1")).toBe(true);
    expect(asked[0].args).toMatchObject({ clientId: "c1", product: "fixture", env: "integration", sha, tree: "token-1" });
    // Integration's build is no Do's: it waits as it did, and its ask with it (AFK-7862).
    expect(asked[0].args.turnWait).toBeUndefined();
    expect(asked[0].timeoutMs).toBe(45 * 60_000 + BUILDKIT_WAIT_MS);
    expect(asked[0].args.images[0].args).toEqual({ SHA: sha });
    expect(asked[1].args).toMatchObject({ virtual: true, health: "/" });
    expect(asked[1].args.manifests).toBe(
      "image: zot.devsquad.x/products/fixture/env-web@sha256:aa\nhost: integration-fixture.cell.afk.example.com\nparent: afk-cell-devsquad/environments\n",
    );
    expect(images).toEqual({ web: "zot.devsquad.x/products/fixture/env-web@sha256:aa" });
    expect(offered).toEqual([`cell-1:${sha}`, "withdrawn:token-1"]);
  });

  it("names the images it will install after its builds and before it asks the cell to install them (AFK-11168)", async () => {
    const spec = parseEnvironmentSpec("images:\n  web: {}\n  runner: {}\nmanifests: deploy/\n");
    const prebuilt = { runner: { ref: "zot.devsquad.x/release/runner@sha256:bb", repository: "zot.devsquad.x/release/runner", digest: "sha256:bb", tag: "t" } };
    const named: { images: Record<string, string>; askedBefore: string[] }[] = [];
    const installing = async (images: Record<string, string>) => void named.push({ images, askedBefore: asked.map((a) => a.action) });
    const images = await deployInCell({ product, env: "integration", spec: spec as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1", prebuilt, installing });
    expect(named).toEqual([{ images, askedBefore: ["env-build"] }]);
    expect(images).toEqual({ runner: "zot.devsquad.x/release/runner@sha256:bb", web: "zot.devsquad.x/products/fixture/env-web@sha256:aa" });
    expect(asked.map((a) => a.action)).toEqual(["env-build", "env-install"]);
  });

  it("builds nothing where its images were built already, and installs those (AFK-1842)", async () => {
    const spec = parseEnvironmentSpec("images:\n  web: {}\nmanifests: deploy/\n");
    const prebuilt = { web: { ref: "zot.devsquad.x/release/web@sha256:bb", repository: "zot.devsquad.x/release/web", digest: "sha256:bb", tag: sha.slice(0, 12) } };
    const images = await deployInCell({ product, env: "integration", spec: spec as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1", prebuilt });
    expect(asked.map((a) => a.action)).toEqual(["env-install"]);
    expect(asked[0].args.manifests).toContain("image: zot.devsquad.x/release/web@sha256:bb\n");
    expect(images).toEqual({ web: "zot.devsquad.x/release/web@sha256:bb" });
  });

  it("builds only the images not taken, and installs both (AFK-4395)", async () => {
    const spec = parseEnvironmentSpec("images:\n  web: {}\n  runner: {}\nmanifests: deploy/\n");
    const prebuilt = { runner: { ref: "zot.devsquad.x/release/runner@sha256:bb", repository: "zot.devsquad.x/release/runner", digest: "sha256:bb", tag: "t" } };
    const images = await deployInCell({ product, env: "do-copy-aaaaaaa-96da", spec: spec as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1", prebuilt });
    expect(asked.map((a) => a.action)).toEqual(["env-build", "env-install"]);
    expect(asked[0].args.images.map((i: { name: string }) => i.name)).toEqual(["web"]);
    expect(asked[1].args.manifests).toContain("image: zot.devsquad.x/products/fixture/env-web@sha256:aa\n");
    expect(images).toEqual({ runner: "zot.devsquad.x/release/runner@sha256:bb", web: "zot.devsquad.x/products/fixture/env-web@sha256:aa" });
  });

  it("offers a chart's tree and hands over its sets filled, commas escaped", async () => {
    const spec = parseEnvironmentSpec("chart:\n  path: chart\n  values: [chart/values.yaml]\n  set: { image: \"${image.web}\", hosts: \"${host},auth-${host}\" }\nimages:\n  web: {}\n");
    await deployInCell({ product, env: "integration", spec: spec as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1" });
    // The build's tree is withdrawn once the build ends, before the chart's is offered (AFK-10394).
    expect(offered).toEqual([`cell-1:${sha}`, "withdrawn:token-1", `cell-1:${sha}`, "withdrawn:token-3"]);
    expect(asked[1].args.tree).toBe("token-3");
    expect(asked[1].args.chart).toEqual({
      path: "chart",
      values: ["chart/values.yaml"],
      set: [
        "image=zot.devsquad.x/products/fixture/env-web@sha256:aa",
        "hosts=integration-fixture.cell.afk.example.com\\,auth-integration-fixture.cell.afk.example.com",
      ],
    });
  });

  it("deploys a copy with the file's values and integration's, though no product keeps an integration (AFK-10070)", async () => {
    const spec = parseEnvironmentSpec(
      "follows_main: false\nchart:\n  path: chart\n  values: [chart/values.yaml]\n  set: { image: \"${image.web}\" }\nimages:\n  web: {}\nintegration:\n  values: [chart/values-integration.yaml]\n  set: { manager.password: shop }\n",
    );
    await deployInCell({ product, env: "do-copy-aaaaaaa-96da", spec: spec as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1" });
    expect(asked[1].args.chart).toEqual({
      path: "chart",
      values: ["chart/values.yaml", "chart/values-integration.yaml"],
      set: ["image=zot.devsquad.x/products/fixture/env-web@sha256:aa", "manager.password=shop"],
    });
  });

  it("hands the install its declared wait, and waits that much longer for it (AFK-7861)", async () => {
    await deployInCell({ product, env: "do-copy-aaaaaaa-96da", spec: parseEnvironmentSpec("chart: { path: chart }\ninstall_wait: 25m\n") as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1" });
    expect(asked[0].args.wait).toBe(25);
    expect(asked[0].timeoutMs).toBe(45 * 60_000);
    // One that declares none waits as every install did before.
    asked.length = 0;
    await deployInCell({ product, env: "integration", spec: parseEnvironmentSpec("chart: { path: chart }\n") as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1" });
    expect(asked[0].args.wait).toBe(INSTALL_WAIT_MINUTES);
    expect(asked[0].timeoutMs).toBe(30 * 60_000);
  });

  it("fills `${install_wait}` with the same wait it hands the agent, 10 where none is declared (AFK-10057)", async () => {
    await deployInCell({ product, env: "do-copy-aaaaaaa-96da", spec: parseEnvironmentSpec("chart:\n  path: chart\n  set: { installWait: \"${install_wait}\" }\ninstall_wait: 25m\n") as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1" });
    expect(asked[0].args.chart.set).toEqual(["installWait=25"]);
    expect(asked[0].args.wait).toBe(25);
    asked.length = 0;
    await deployInCell({ product, env: "integration", spec: parseEnvironmentSpec("chart:\n  path: chart\n  set: { installWait: \"${install_wait}\" }\n") as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1" });
    expect(asked[0].args.chart.set).toEqual([`installWait=${INSTALL_WAIT_MINUTES}`]);
    expect(asked[0].args.wait).toBe(INSTALL_WAIT_MINUTES);
  });
});

describe("a Do's own environment in a cell (AFK-1562)", () => {
  it("hands its build a token of job build and its install one of job environment, both naming its record", async () => {
    const spec = parseEnvironmentSpec("images:\n  web: {}\nmanifests: deploy/\n");
    await deployInCell({ product, env: "do-afk-1562", spec: spec as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-9" });
    // The build's token and its ask allow for a wait for its BuildKit's turn (AFK-4217).
    expect(asked[0].args.gateway).toEqual({ id: "env-9", token: `afkgw1.env-9.build.${45 * 60_000 + BUILDKIT_WAIT_MS}` });
    // It keeps its place while the line moves for as long as the token still covers its own 45 minutes, and the ask lasts the token's life (AFK-7862).
    expect(asked[0].args.turnWait).toBe(BUILDKIT_WAIT_MS + 3_600_000);
    expect(asked[0].timeoutMs).toBe(45 * 60_000 + BUILDKIT_WAIT_MS + 3_600_000);
    expect(asked[1].args.gateway).toEqual({ id: "env-9", token: `afkgw1.env-9.environment.${14 * 24 * 3600_000}` });
  });

  it("shows a build waiting for its BuildKit's turn as the deploy's step (AFK-4217)", async () => {
    const spec = parseEnvironmentSpec("images:\n  web: {}\nmanifests: deploy/\n");
    const steps: string[] = [];
    await deployInCell({ product, env: "do-afk-1562", spec: spec as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async (s) => void steps.push(s), log: [], gitDir: () => dir, runId: "env-9" });
    expect(steps).toContain("building web in its cell: waiting for the fenced BuildKit behind another build since 14:28 UTC, 1 ahead");
  });

  it("builds the monitor's main fenced, as a Do's, installing nothing (AFK-10394)", async () => {
    const spec = parseEnvironmentSpec("images:\n  web:\n    args: { SHA: \"${sha}\" }\nmanifests: deploy/\n");
    const built = await buildInCell({ product, env: MAIN_SCAN_ENV, cellId: "cell-1", fileRepo: repo, sha, images: spec.kind === "cluster" ? spec.images : [], f: { sha }, gitDir: () => dir, runId: "scan-1" });
    expect(asked.map((a) => a.action)).toEqual(["env-build"]);
    expect(asked[0].args).toMatchObject({ env: MAIN_SCAN_ENV, gateway: { id: "scan-1", token: `afkgw1.scan-1.build.${45 * 60_000 + BUILDKIT_WAIT_MS}` }, images: [{ name: "web", args: { SHA: sha } }] });
    expect(built.images.web.ref).toBe("zot.devsquad.x/products/fixture/env-web@sha256:aa");
    expect(offered).toEqual([`cell-1:${sha}`, "withdrawn:token-1"]);
  });

  it("hands integration's, which runs main, none", async () => {
    const spec = parseEnvironmentSpec("images:\n  web: {}\nmanifests: deploy/\n");
    await deployInCell({ product, env: "integration", spec: spec as never, names, fileRepo: repo, sha, count: 1, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1" });
    expect(asked.every((a) => a.args.gateway === undefined)).toBe(true);
  });
});

describe("a cell's report of its environments", () => {
  it("is kept only where it names a cell and a domain", () => {
    expect(readCellEnvironments({ cell: "devsquad", domain: "cell.afk.example.com", ingress: "gateway", gateway: { name: "environments", namespace: "afk-cell-devsquad" } })).toEqual({
      cell: "devsquad",
      domain: "cell.afk.example.com",
      ingress: "gateway",
      gateway: { name: "environments", namespace: "afk-cell-devsquad" },
    });
    expect(readCellEnvironments({ cell: "Dev Squad", domain: "x.y" })).toBeNull();
    expect(readCellEnvironments({ cell: "acme", domain: "acme.afk.dev-squad.com", ingress: "nginx" })).toMatchObject({ ingress: "nginx", gateway: null });
    expect(readCellEnvironments(null)).toBeNull();
  });
});

describe("an image taking `previous` in a cell (AFK-1080)", () => {
  it("hands the cell the commits before, nearest first, and nothing for an image that doesn't take it", async () => {
    writeFileSync(path.join(dir, "n"), "1\n");
    git("add", "n");
    git("commit", "-q", "-m", "y");
    const next = git("rev-parse", "HEAD");
    const spec = parseEnvironmentSpec("images:\n  web:\n    contexts: { previous: previous }\n  api: {}\nmanifests: deploy/\n");
    await deployInCell({ product, env: "integration", spec: spec as never, names, fileRepo: repo, sha: next, count: 2, chart: null, step: async () => {}, log: [], gitDir: () => dir, runId: "env-1" });
    const [web, api] = asked[0].args.images;
    expect(web).toMatchObject({ name: "web", contexts: { previous: "previous" }, before: [sha] });
    expect(api.before).toBeUndefined();
  });
});

describe("a value put into a copy's Secret in a cell (AFK-7610)", () => {
  it("waits on the cell for every key's apply and every workload's rollout in turn, and a minute more", async () => {
    const limitMs = 5 * 60_000;
    const values = [{ key: "a", data: "eA==" }, { key: "b", data: "eQ==" }, { key: "c", data: "eg==" }];
    await secretInCell(names, product, "do-copy-0123456-abcd", { secret: "s", values, restart: ["deployment/one", "deployment/two"], limitMs });
    expect(asked[0].action).toBe("env-secret");
    expect(asked[0].timeoutMs).toBe(3 * SECRET_STEP_MS + 2 * (SECRET_STEP_MS + limitMs + 10_000) + 60_000);
    expect(asked[0].timeoutMs).toBeGreaterThan(2 * limitMs + 60_000);
  });
});
