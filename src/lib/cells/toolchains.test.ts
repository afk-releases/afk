import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initRepo, writeCommit } from "../git-objects-testing";

/**
 * Products' toolchains in cells (AFK-1070), the hub's side: what a build's
 * inputs are, when a cell is asked to build, what is kept of it, and a Do's
 * services carved from its size. The cell's side is
 * `cell-agent/toolchains.test.ts`, the builder's `images/builder/`.
 */

const askCell = vi.fn();
const awaitGatewayRoute = vi.fn(async (..._a: unknown[]) => 0);
vi.mock("./ask", () => ({ askCell: (...a: unknown[]) => askCell(...a), awaitGatewayRoute: (...a: unknown[]) => awaitGatewayRoute(...a) }));

const db = { ...(await import("../store/bound/cells")), ...(await import("../store/bound/clients")), ...(await import("../store/bound/images")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { noteCellSandbox } = await import("./sandbox");
const { toolchainGroupKey } = await import("./build-failures");
const { log } = await import("../log");
const { hubBuildFailureReadings } = await import("./hub-build-failures");
const { buildInCell, toolchainBuild, toolchainDay, cellImageName, coversArchitectures, cellSetupOf, cellToolchain, cellToolchainsInFlight, filesOf, lifecycleOf, sidecarsFor, SIDECAR_FLOOR, SIDECAR_MEMORY, toolchainPaths } = await import("./toolchains");

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { cwd: dir, encoding: "utf8" }).trim();
}

const FILES: Record<string, string> = {
  ".devcontainer/devcontainer.json": '// a comment\n{ "dockerComposeFile": ["compose.yml"], "service": "workspace", "remoteUser": "fixture", "postCreateCommand": "make setup" }\n',
  ".devcontainer/Dockerfile": "FROM debian:bookworm-slim\nCOPY tools/ /tools/\n",
  ".devcontainer/compose.yml": "services:\n  workspace:\n    build: { context: ., dockerfile: Dockerfile }\n  kc:\n    build: { context: .., dockerfile: kc/Dockerfile }\n",
  "kc/Dockerfile": "FROM quay.io/keycloak/keycloak:26\nCOPY kc/theme /opt/theme\n",
  "kc/theme/a.css": "body{}",
  "README.md": "hi",
};

async function world(files: Record<string, string> = FILES, clientId?: string, main = "main") {
  const p = await db.createProduct(`tc ${Math.random().toString(36).slice(2)}`, { clientId });
  const repo = await db.createProductRepo(p.id, "app");
  await db.updateProductRepo(p.id, "app", { toolchain: true });
  mkdirSync(repo.localPath, { recursive: true });
  initRepo(repo.localPath, { branch: main });
  const sha = commit(repo.localPath, files, "init", main);
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "app");
  await prepareBare(bare, repo.localPath);
  return { product, repo: repo.localPath, bare, sha };
}

/**
 * Commit `files` on `branch` in the checkout at `repo`, written to its work
 * tree too, in process (AFK-11633), where `git add` and `git commit` forked
 * git for each: nothing packs a checkout's objects, so each parent reads loose.
 */
function commit(repo: string, files: Record<string, string>, message: string, branch = "main"): string {
  for (const [f, t] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    writeFileSync(path.join(repo, f), t);
  }
  return writeCommit(path.join(repo, ".git"), { files, message: `${message}\n`, branch });
}

const digest = `sha256:${"a".repeat(64)}`;
const answer = (slug: string) => ({
  digest,
  repository: `products/${slug}/toolchain`,
  spec: {
    configPath: ".devcontainer/devcontainer.json",
    name: null,
    build: { kind: "dockerfile", dockerfile: ".devcontainer/Dockerfile", context: ".devcontainer", args: {}, target: null },
    features: {},
    user: "fixture",
    workspaceFolder: null,
    env: {},
    lifecycle: { postCreateCommand: "make setup" },
    services: [
      { name: "kc", image: null, build: { context: ".", dockerfile: "kc/Dockerfile", args: {}, target: null }, command: null, entrypoint: null, env: {}, ports: [8080], aliases: ["kc"], health: null, user: null, workingDir: null, files: [{ source: "kc/realm.json", target: "/opt/realm.json" }], scratch: [], memoryBytes: null },
    ],
    unsupported: [],
    composeFiles: [".devcontainer/compose.yml"],
  },
  facts: { uid: 1000, gid: 1000, path: "/usr/bin:/bin", caCertificates: true, musl: true },
  serviceImages: { kc: `products/${slug}/toolchain/kc@sha256:${"b".repeat(64)}` },
  files: { "kc/realm.json": Buffer.from("{}").toString("base64") },
  output: "built",
});

afterEach(() => {
  askCell.mockReset();
  awaitGatewayRoute.mockClear();
  delete process.env.AFK_CELL_BUILDER_IMAGE;
});

describe("a toolchain's inputs", () => {
  it("are the config's folder, its Compose files and what each Dockerfile copies, never the rest of the repo", async () => {
    const { bare, sha } = await world();
    const paths = await toolchainPaths(bare, sha);
    expect(paths).toEqual(expect.arrayContaining([".devcontainer", ".devcontainer/compose.yml", ".devcontainer/Dockerfile", ".devcontainer/tools", "kc/Dockerfile", "kc/theme"]));
    expect(paths).not.toContain("README.md");
  });

  it("are none where the repo has no devcontainer.json", async () => {
    const { bare, sha } = await world({ "README.md": "hi" });
    expect(await toolchainPaths(bare, sha)).toBeNull();
  });
});

describe("building in the cell", () => {
  beforeEach(() => {
    noteCellSandbox("cell-1", null);
    noteCellSandbox("cell-2", null);
  });

  it("asks the cell once for main's inputs, keeps what it answers, and builds nothing again until they change", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const { product, repo, sha } = await world();
    askCell.mockResolvedValue(answer(product.slug));
    const first = await buildInCell(product, "cell-1");
    expect(first?.state).toBe("built");
    expect(askCell).toHaveBeenCalledTimes(1);
    const [cellId, task] = askCell.mock.calls[0];
    expect(cellId).toBe("cell-1");
    expect(task).toMatchObject({ action: "toolchain-build", args: { product: product.slug, sha, config: ".devcontainer/devcontainer.json", builderImage: "afk/builder:abc" } });

    const t = (await cellToolchain(product, "cell-1"))!;
    expect(t.image).toBe(`products/${product.slug}/toolchain@${digest}`);
    expect(t.uid).toBe(1000);
    expect(t.musl).toBe(true);
    expect(t.files?.keys).toEqual({ "kc/realm.json": "f0" });
    // Another cell's build is its own.
    expect(await cellToolchain(product, "cell-2")).toBeNull();

    // A landing that touches none of its inputs builds nothing.
    commit(repo, { "README.md": "changed" }, "readme");
    await prepareBare(bareRepoPath(product.slug, "app"), repo);
    await buildInCell(product, "cell-1");
    expect(askCell).toHaveBeenCalledTimes(1);

    // One that changes the Dockerfile builds again.
    commit(repo, { ".devcontainer/Dockerfile": "FROM debian:trixie-slim\n" }, "dockerfile");
    await prepareBare(bareRepoPath(product.slug, "app"), repo);
    await buildInCell(product, "cell-1");
    expect(askCell).toHaveBeenCalledTimes(2);
  });

  it("builds main's inputs again on the next UTC day, its files unchanged, and tells a Do it needn't wait for that build (AFK-10753)", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const { product, repo } = await world();
    askCell.mockResolvedValue(answer(product.slug));
    // Only the clock is faked, so git and the store's queries run as ever.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-28T23:50:00Z"));
      // Nothing built yet, so a Do waits for the first build.
      const first = toolchainBuild(product, "cell-1");
      expect(await first.behind).toBe(true);
      expect((await first.built)?.state).toBe("built");
      expect(askCell).toHaveBeenCalledTimes(1);
      const key = { kind: "toolchain" as const, productId: product.id, repoName: "app", name: cellImageName("cell-1") };
      const day1 = (await db.latestImage(key))!;
      // Later that day, nothing is due.
      vi.setSystemTime(new Date("2026-11-28T23:59:59Z"));
      const again = toolchainBuild(product, "cell-1");
      expect(await again.behind).toBe(false);
      await again.built;
      expect(askCell).toHaveBeenCalledTimes(1);

      // The next day builds again, and the Do runs on without it.
      vi.setSystemTime(new Date("2026-11-29T00:00:01Z"));
      let finish!: (v: unknown) => void;
      askCell.mockReturnValueOnce(new Promise((r) => (finish = r)));
      const daily = toolchainBuild(product, "cell-1");
      expect(await daily.behind).toBe(false);
      await vi.waitFor(() => expect(askCell).toHaveBeenCalledTimes(2));
      finish(answer(product.slug));
      const day2 = (await daily.built)!;
      expect(day2.state).toBe("built");
      expect(day2.inputs).not.toBe(day1.inputs);
      expect((day2.detail as { fileInputs?: string }).fileInputs).toBe((day1.detail as { fileInputs?: string }).fileInputs);

      // A change to its files makes the Do wait, whatever the day.
      commit(repo, { ".devcontainer/Dockerfile": "FROM debian:trixie-slim\n" }, "dockerfile");
      await prepareBare(bareRepoPath(product.slug, "app"), repo);
      const changed = toolchainBuild(product, "cell-1");
      expect(await changed.behind).toBe(true);
      await changed.built;
      expect(askCell).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a build from before the day was in its inputs as having the files its inputs name, so the first daily build holds no Do (AFK-10753)", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const { product } = await world();
    askCell.mockResolvedValue(answer(product.slug));
    await buildInCell(product, "cell-1");
    const key = { kind: "toolchain" as const, productId: product.id, repoName: "app", name: cellImageName("cell-1") };
    const built = (await db.latestImage(key))!;
    const fileInputs = (built.detail as { fileInputs: string }).fileInputs;
    // A row as an older hub kept it: keyed to the files alone, with no fileInputs in its detail.
    const { fileInputs: _, ...detail } = built.detail as Record<string, unknown>;
    const old = await db.startImageBuild({ ...key, inputs: fileInputs, sha: built.sha, repository: built.repository });
    await db.finishImageBuild(old.id, { state: "built", digest, detail, output: "" });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(Date.now() + 24 * 60 * 60_000));
      const b = toolchainBuild(product, "cell-1");
      expect(await b.behind).toBe(false);
      await b.built;
      expect(askCell).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the UTC day, whatever the hour (AFK-10753)", () => {
    expect(toolchainDay(new Date("2026-11-28T23:59:59Z"))).toBe("2026-11-28");
    expect(toolchainDay(new Date("2026-11-29T00:00:00Z"))).toBe("2026-11-29");
  });

  it("asks the cell only once its gateway carries the build's route, so a newly assigned client's first build isn't refused (AFK-9982)", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const { product } = await world();
    let routed: () => void = () => {};
    awaitGatewayRoute.mockImplementationOnce(() => new Promise((r) => (routed = () => r(0))));
    askCell.mockResolvedValue(answer(product.slug));
    const built = buildInCell(product, "cell-1");
    await vi.waitFor(() => expect(awaitGatewayRoute).toHaveBeenCalledTimes(1));
    const [cellId, , need, since] = awaitGatewayRoute.mock.calls[0];
    expect(cellId).toBe("cell-1");
    expect(need).toEqual({ client: product.clientId, product: product.id, job: "build", account: null });
    expect(since).toBeGreaterThan(Date.now() - 60_000);
    expect(askCell).not.toHaveBeenCalled();
    routed();
    expect((await built)?.state).toBe("built");
    expect(askCell).toHaveBeenCalledTimes(1);
  });

  it("builds main's commit on a repo whose main is master, as afk's remote names it (AFK-2617)", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const { product, bare, sha } = await world(FILES, undefined, "master");
    expect(git(bare, "symbolic-ref", "HEAD")).toBe("refs/heads/master");
    askCell.mockResolvedValue(answer(product.slug));
    expect((await buildInCell(product, "cell-1"))?.state).toBe("built");
    expect(askCell.mock.calls.at(-1)?.[1]).toMatchObject({ action: "toolchain-build", args: { product: product.slug, sha } });
  });

  it("builds nothing for a cell that hasn't reported yet, and keeps a sandboxed cell's builds apart (AFK-1135)", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const { product } = await world();
    askCell.mockResolvedValue(answer(product.slug));
    expect(await buildInCell(product, "cell-3")).toBeNull();
    expect(askCell).not.toHaveBeenCalled();

    expect((await buildInCell(product, "cell-1"))?.state).toBe("built");
    expect(cellImageName("cell-1")).toBe("cell-cell-1");
    // Sandboxed, the cell runs on x86: its old builds aren't its toolchain, and main's inputs build again.
    noteCellSandbox("cell-1", "kata-vm-isolation");
    expect(cellImageName("cell-1")).toBe("cell-cell-1-sandboxed");
    expect(await cellToolchain(product, "cell-1")).toBeNull();
    expect((await buildInCell(product, "cell-1"))?.state).toBe("built");
    expect(askCell).toHaveBeenCalledTimes(2);
    // Off again, its earlier builds stand, with nothing to build.
    noteCellSandbox("cell-1", null);
    expect(await cellToolchain(product, "cell-1")).not.toBeNull();
    await buildInCell(product, "cell-1");
    expect(askCell).toHaveBeenCalledTimes(2);
  });

  it("builds a built toolchain again, its inputs unchanged, once its cell reports an architecture it lacks, and nothing once that cell reports fewer (AFK-5532)", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const { product } = await world();
    const id = `move-${Math.random().toString(36).slice(2, 8)}`;
    await db.addCell(id, "Moving cell");
    noteCellSandbox(id, null);
    const report = (architectures: string[]) => db.reportCell(id, { name: "Moving cell", provider: "", cluster: "", poolType: "", sessionBudget: 1, chartVersion: "", agentVersion: "", architectures, environments: null });
    await report(["arm64"]);
    // A cell's agent from before names no platforms: built for its one architecture.
    askCell.mockResolvedValueOnce(answer(product.slug));
    expect((await buildInCell(product, id))?.state).toBe("built");
    await buildInCell(product, id);
    expect(askCell).toHaveBeenCalledTimes(1);
    // Its values name the pool its sessions move to: both reported, and built again as one image for both.
    await report(["amd64", "arm64"]);
    askCell.mockResolvedValueOnce({ ...answer(product.slug), platforms: ["arm64", "amd64"] });
    const both = await buildInCell(product, id);
    expect(askCell).toHaveBeenCalledTimes(2);
    expect(both?.detail).toMatchObject({ platforms: ["arm64", "amd64"] });
    await buildInCell(product, id);
    expect(askCell).toHaveBeenCalledTimes(2);
    // Once moved, the cell reports amd64 alone, and the image for both serves it.
    await report(["amd64"]);
    await buildInCell(product, id);
    expect(askCell).toHaveBeenCalledTimes(2);
  });

  it("reads a build from before platforms were kept as covering a cell of one architecture alone (AFK-5532)", () => {
    expect(coversArchitectures({ detail: { cell: "c" } }, ["arm64"])).toBe(true);
    expect(coversArchitectures({ detail: null }, [])).toBe(true);
    expect(coversArchitectures({ detail: { cell: "c" } }, ["amd64", "arm64"])).toBe(false);
    expect(coversArchitectures({ detail: { platforms: ["arm64"] } }, ["amd64", "arm64"])).toBe(false);
    expect(coversArchitectures({ detail: { platforms: ["arm64", "amd64"] } }, ["amd64"])).toBe(true);
  });

  it("records a failure with the cell's words, and doesn't ask again within the hour", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const { product } = await world();
    askCell.mockRejectedValue(new Error("the build failed:\nno space left"));
    const r = await buildInCell(product, "cell-1");
    expect(r?.state).toBe("failed");
    expect(r?.output).toMatch(/no space left/);
    await buildInCell(product, "cell-1");
    expect(askCell).toHaveBeenCalledTimes(1);
    expect(await cellToolchain(product, "cell-1")).toBeNull();
  });

  it("logs a failure's reason from the cell's later lines, as one line (AFK-9983)", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const { product } = await world();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      const long = "x".repeat(400);
      askCell.mockRejectedValue(new Error(`the build failed:\n#1 one\n\n#2 two\n   \n#3 three\n#4 ${long}\n#5 five\nE: Unable to locate package nosuch\n`));
      await buildInCell(product, "cell-1");
      const line = warn.mock.calls.find(([module]) => module === "cells")?.[1] as string;
      expect(line).not.toContain("\n");
      expect(line).toContain(`${product.slug}'s toolchain did not build in cell cell-1: the build failed: | `);
      const pieces = line.split(" | ").slice(1);
      expect(pieces).toEqual(["#2 two", "#3 three", `#4 ${"x".repeat(296)}…`, "#5 five", "E: Unable to locate package nosuch"]);
      expect(pieces.every((p) => p.length <= 300)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("backs off a failure that repeats, doubling from an hour, and builds new inputs at once (AFK-2140)", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    // Its client served by the cell, so the alert poll's reading finds it.
    if (!(await db.getCell("cell-1"))) await db.addCell("cell-1", "west");
    const client = await db.createClient(`tc client ${Math.random().toString(36).slice(2)}`);
    await db.updateClient(client.id, { cellId: "cell-1" });
    const { product, repo, bare } = await world(FILES, client.id);
    const reading = async () => (await hubBuildFailureReadings()).find((r) => r.groupKey === toolchainGroupKey(product.id, "cell-1"));
    askCell.mockRejectedValue(new Error("the build failed:\nE: Unable to locate package nosuch"));
    // Only the clock is faked, so git and the store's queries run as ever.
    vi.useFakeTimers({ toFake: ["Date"] });
    // Early in a UTC day, so its hours stay on one day and the day in the inputs never moves (AFK-10753).
    vi.setSystemTime(new Date("2026-11-20T06:00:00Z"));
    const t0 = Date.now();
    const at = (ms: number) => vi.setSystemTime(t0 + ms);
    const H = 60 * 60_000;
    try {
      await buildInCell(product, "cell-1");
      at(H - 60_000);
      await buildInCell(product, "cell-1");
      expect(askCell).toHaveBeenCalledTimes(1);
      at(H + 60_000);
      await buildInCell(product, "cell-1");
      expect(askCell).toHaveBeenCalledTimes(2);
      expect(await reading()).toMatchObject({ bad: false, details: { failures: 2 } });
      // The second failure in a row waits two hours from its end.
      at(H + 60_000 + 2 * H - 60_000);
      await buildInCell(product, "cell-1");
      expect(askCell).toHaveBeenCalledTimes(2);
      at(H + 60_000 + 2 * H + 60_000);
      await buildInCell(product, "cell-1");
      expect(askCell).toHaveBeenCalledTimes(3);
      const key = { kind: "toolchain" as const, productId: product.id, repoName: "app", name: cellImageName("cell-1") };
      const newest = (await db.newestImage(key))!;
      expect((await db.imageAttempts(key, newest.inputs)).map((a) => a.state)).toEqual(["failed", "failed", "failed"]);
      expect(await reading()).toMatchObject({ bad: true, details: { failures: 3, cell: "west", output: expect.stringContaining("Unable to locate package nosuch") } });
      // New inputs at main are tried at once.
      commit(repo, { ".devcontainer/Dockerfile": "FROM debian:bookworm-slim\n" }, "fix");
      await prepareBare(bare, repo);
      askCell.mockResolvedValue(answer(product.slug));
      expect((await buildInCell(product, "cell-1"))?.state).toBe("built");
      expect(askCell).toHaveBeenCalledTimes(4);
      expect(await reading()).toMatchObject({ bad: false, details: { failures: 0 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a service image the cell put under another product", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const { product } = await world();
    askCell.mockResolvedValue({ ...answer(product.slug), serviceImages: { kc: `products/other/toolchain/kc@sha256:${"b".repeat(64)}` } });
    expect((await buildInCell(product, "cell-1"))?.state).toBe("failed");
  });

  it("builds nothing where the hub names no builder, and one build at a time per product and cell", async () => {
    const { product } = await world();
    expect(await buildInCell(product, "cell-1")).toBeNull();
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    let finish!: (v: unknown) => void;
    askCell.mockReturnValue(new Promise((r) => (finish = r)));
    const a = buildInCell(product, "cell-1");
    const b = buildInCell(product, "cell-1");
    expect(a).toBe(b);
    await new Promise((r) => setTimeout(r, 50));
    finish(answer(product.slug));
    expect((await a)?.state).toBe("built");
    expect(askCell).toHaveBeenCalledTimes(1);
  });
});

describe("a Do's services", () => {
  const t = {
    image: "x",
    uid: 1000,
    gid: 1000,
    path: "/bin",
    musl: false,
    sha: "s",
    serviceImages: { pg: "postgres:18-alpine@sha256:" + "c".repeat(64) },
    files: filesOf("p", digest, { "pg/init.sql": "c2VsZWN0IDE=" }),
    spec: {
      services: [
        { name: "pg", image: "postgres:18-alpine", build: null, command: null, entrypoint: null, env: {}, ports: [5432], aliases: ["pg"], health: null, user: null, workingDir: null, files: [{ source: "pg/init.sql", target: "/docker-entrypoint-initdb.d/init.sql" }], scratch: [], memoryBytes: null },
        { name: "mail", image: "axllent/mailpit:v1", build: null, command: null, entrypoint: null, env: {}, ports: [1025], aliases: ["mail"], health: null, user: null, workingDir: null, files: [], scratch: [], memoryBytes: 64 * 1024 ** 2 },
      ],
    } as never,
  };

  it("come out of the Do's size, each its mem_limit or the default, with their files by key", () => {
    const r = sidecarsFor(t, 4608 * 1024 ** 2);
    expect(r.refused).toBeNull();
    expect(r.services.map((s) => [s.name, s.memoryBytes])).toEqual([["pg", SIDECAR_MEMORY], ["mail", 64 * 1024 ** 2]]);
    expect(r.sessionBytes).toBe(4608 * 1024 ** 2 - SIDECAR_MEMORY - 64 * 1024 ** 2);
    expect(r.services[0].image).toBe(t.serviceImages.pg);
    expect(r.services[0].files).toEqual([{ key: "f0", target: "/docker-entrypoint-initdb.d/init.sql" }]);
  });

  it("take at least the floor the cell agent gives a sidecar, so the pod asks what admission counted (AFK-1291)", () => {
    const small = { ...t, spec: { services: [{ ...(t.spec as any).services[1], memoryBytes: 48 * 1024 ** 2 }] } as never };
    const r = sidecarsFor(small, 4608 * 1024 ** 2);
    expect(r.services[0].memoryBytes).toBe(SIDECAR_FLOOR);
    expect(r.sessionBytes + SIDECAR_FLOOR).toBe(4608 * 1024 ** 2);
  });

  it("are left out, saying why, where they'd leave the session under its floor", () => {
    const r = sidecarsFor(t, 2600 * 1024 ** 2);
    expect(r.services).toEqual([]);
    expect(r.sessionBytes).toBe(2600 * 1024 ** 2);
    expect(r.refused).toMatch(/pg, mail/);
  });

  it("are a ConfigMap named for the build, keyed f0…", () => {
    expect(t.files).toEqual({ name: `toolchain-files-p-${"a".repeat(12)}`, data: { f0: "c2VsZWN0IDE=" }, keys: { "pg/init.sql": "f0" } });
    expect(filesOf("p", digest, {})).toBeNull();
  });
});

describe("its lifecycle commands", () => {
  it("are create's in devcontainer order, then start's, each a shell line", () => {
    expect(
      lifecycleOf({
        lifecycle: { onCreateCommand: "a", updateContentCommand: ["b", "it's"], postCreateCommand: { x: "c", y: ["d", "e"] }, postStartCommand: "f" },
      } as never),
    ).toEqual({ create: ["a", "'b' 'it'\\''s'", "c", "'d' 'e'"], start: ["f"] });
  });
});

describe("a session's setup in its own clone (AFK-4626)", () => {
  it("is its cell's newest build's lifecycle, in its toolchain repo; none before a build, or with no toolchain repo", async () => {
    process.env.AFK_CELL_BUILDER_IMAGE = "afk/builder:abc";
    const cell = await db.addCell(`setup-${Math.random().toString(36).slice(2, 8)}`, "Setup cell");
    const client = await db.createClient(`Setup client ${Math.random()}`);
    await db.updateClient(client.id, { cellId: cell.id });
    noteCellSandbox(cell.id, null);
    const { product } = await world(FILES, client.id);
    expect(await cellSetupOf(product)).toBeNull();
    askCell.mockResolvedValue(answer(product.slug));
    expect((await buildInCell(product, cell.id))?.state).toBe("built");
    expect(await cellSetupOf(product)).toEqual({ repo: "app", create: ["make setup"], start: [] });
    const bare = await db.createProduct(`tc ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    await db.createProductRepo(bare.id, "app");
    expect(await cellSetupOf((await db.getProduct(bare.id))!)).toBeNull();
  });
});

describe("a hub's toolchain builds in flight (AFK-2013)", () => {
  it("are interrupted at boot on a hub, rather than left building", async () => {
    const p = await db.createProduct(`inflight ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(p.id, "app");
    const left = await db.startImageBuild({ kind: "toolchain", productId: p.id, repoName: "app", name: cellImageName("cell-1"), inputs: "x", sha: "a".repeat(40), repository: `products/${p.slug}/toolchain` });
    expect(cellToolchainsInFlight.on).toBe("hub");
    expect((await cellToolchainsInFlight.takeOver()).lost).toBeGreaterThanOrEqual(1);
    expect((await db.getImage(left.id))?.state).toBe("interrupted");
  });
});
