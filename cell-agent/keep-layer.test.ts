import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A kept copy as an image in the cell's Zot (AFK-5239): the pod that names
 * it by digest and copies it from the node's pull, the copy run for real,
 * the image the agent makes of a copy only once it is kept, against a
 * registry of the test's own, and the fall back to keep-fetch where the
 * image can't be made or pulled.
 */

// Read at import, so set first: quick polls.
vi.stubEnv("CELL_CHECK_POLL_MS", "10");
vi.stubEnv("CELL_KEEP_PULL_WAIT_MS", "400");
vi.stubEnv("CELL_KEEP_NODE_HOLD_MS", "60000");
const { Agent, Keeps, checkPod, keepBack, keepCopyScript, keepKey, keepLinkScript, keepMountOf, pullPolicyPatch, readConfig, KEEP_COPIED, KEEP_LINKED, KEEP_READ_LANES, KEEP_UNMOUNTED } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;
const sh = promisify(execFile);

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "acme", name: "Acme" };
const keep = { product: "shop", repo: "app", paths: ["node_modules", "/cache/tool"], inputs: "i".repeat(64), landing: "landing-1" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: "set -e\npnpm install --frozen-lockfile",
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
  keep,
};
const DIGEST = `sha256:${"d".repeat(64)}`;
const LAYER = `zot.fixture.test/products/shop/keep@sha256:${"a".repeat(64)}`;
const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const names = (pod: Record<string, any>) => pod.spec.initContainers.map((c: any) => c.name);

describe("a check pod whose kept copy has an image (AFK-5239)", () => {
  const sandboxed = { ...cfg, sandbox: { runtimeClass: "kata-vm-isolation" } } as typeof cfg;

  it("copies it from the image, named by digest, into the pod's own volumes, with nothing fetched, on a sandboxed cell", () => {
    const pod = checkPod(sandboxed, client, args, { net: null, gatewayCa: null, handBack: null, keep: { read: null, stage: null, layer: LAYER } });
    expect(names(pod)).toEqual(["tree", "keep-copy", "setup"]);
    const copy = pod.spec.initContainers[1];
    expect(copy.image).toBe(LAYER);
    expect(copy.command[2]).not.toContain("/keeps/");
    expect(copy.command[2]).toBe(keepCopyScript(["work/node_modules", "cache/tool"]));
    expect(copy.volumeMounts).toEqual([
      { name: "work", mountPath: "/afk-keep/work" },
      { name: "cache", mountPath: "/afk-keep/cache" },
    ]);
    expect(copy.securityContext).toEqual({ allowPrivilegeEscalation: false });
    // No directory of the node, and nothing shared: the pod's own empty volumes.
    for (const v of ["work", "cache"]) expect(pod.spec.volumes.find((x: any) => x.name === v)).toEqual({ name: v, emptyDir: {} });
    expect(pod.spec.volumes.some((v: any) => v.hostPath || v.persistentVolumeClaim || v.image)).toBe(false);
  });

  it("links it from the image, mounted read-only by digest inside the kept node_modules, where the cell mounts image volumes (AFK-13785)", () => {
    const pod = checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: null, keep: { read: null, stage: null, layer: LAYER } });
    expect(names(pod)).toEqual(["tree", "keep-copy", "setup"]);
    const [tree, copy, setup] = pod.spec.initContainers;
    expect(copy.image).toBe(LAYER);
    expect(copy.command[2]).toBe(keepLinkScript(["work/node_modules", "cache/tool"]));
    expect(copy.command[2]).toContain('KEEP_MOUNT="/work/node_modules/.afk-kept/"');
    // keep-copy mounts it too, where its own work sits, so a failed pull of it is keep-copy's, as its image's is.
    expect(copy.volumeMounts).toEqual([
      { name: "work", mountPath: "/afk-keep/work" },
      { name: "cache", mountPath: "/afk-keep/cache" },
      { name: "afk-kept", mountPath: "/afk-keep/work/node_modules/.afk-kept", readOnly: true },
    ]);
    // Where the links point, in every container after it that reads the work or the cache; the tree's fetch, before it, has none.
    const kept = { name: "afk-kept", mountPath: "/work/node_modules/.afk-kept", readOnly: true };
    expect(setup.volumeMounts).toContainEqual(kept);
    expect(pod.spec.containers[0].volumeMounts).toContainEqual(kept);
    expect(tree.volumeMounts.some((m: any) => m.name === "afk-kept")).toBe(false);
    // The image itself, read-only, and the pod's own empty volumes: no directory of the node, nothing shared that is written.
    expect(pod.spec.volumes.filter((v: any) => v.image)).toEqual([{ name: "afk-kept", image: { reference: LAYER, pullPolicy: "IfNotPresent" } }]);
    for (const v of ["work", "cache"]) expect(pod.spec.volumes.find((x: any) => x.name === v)).toEqual({ name: v, emptyDir: {} });
    expect(pod.spec.volumes.some((v: any) => v.hostPath || v.persistentVolumeClaim)).toBe(false);
    // The fence's patch pulls it Always, as it pulls keep-copy's image, so a node's pull is no way round the client's reader.
    const index = pod.spec.volumes.findIndex((v: any) => v.image);
    expect(pullPolicyPatch(cfg, pod)).toContainEqual({ op: "add", path: `/spec/volumes/${index}/image/pullPolicy`, value: "Always" });
  });

  it("leaves the image out of a container beside the check that reads neither the work nor the cache", () => {
    const pod = checkPod(cfg, client, { ...args, report: "report.json" }, { net: null, gatewayCa: null, handBack: "h".repeat(32), keep: { read: null, stage: null, layer: LAYER } });
    const handBack = pod.spec.containers.find((c: any) => c.name === "hand-back");
    expect(handBack.volumeMounts.map((m: any) => m.name)).toEqual(["hand-back-state", "report"]);
    expect(pod.spec.containers.find((c: any) => c.name === "check").volumeMounts.some((m: any) => m.name === "afk-kept")).toBe(true);
  });

  it("mounts it outside the checkout where no kept path is in it", () => {
    expect(keepMountOf(["cache/tool", "work/vendor/bundle"])).toBe("/work/vendor/bundle/.afk-kept");
    expect(keepMountOf(["cache/tool"])).toBe("/afk-kept");
  });

  it("mounts nothing of the image in a pod with no kept image", () => {
    const pod = checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: null, keep: { read: "r".repeat(32), stage: null } });
    expect(names(pod)).toEqual(["tree", "keep-fetch", "setup"]);
    expect(pod.spec.volumes.some((v: any) => v.image)).toBe(false);
    expect(JSON.stringify(pod)).not.toContain("/afk-kept");
  });

  it("refuses an image named by tag, or anywhere but a product's keep repository", () => {
    for (const layer of ["zot.fixture.test/products/shop/keep:latest", `zot.fixture.test/afk/runner@sha256:${"a".repeat(64)}`, `docker.io/products/shop/keep@sha256:${"a".repeat(64)}`]) {
      expect(() => checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: null, keep: { read: null, stage: null, layer } })).toThrow("a kept copy's image is not one the agent made");
    }
  });

  it("says it copied only where keep-copy said so and ended 0", () => {
    const ended = (code: number) => ({ status: { initContainerStatuses: [{ name: "keep-copy", state: { terminated: { exitCode: code } } }] } });
    const tokens = { read: null, stage: null, layer: LAYER };
    expect(keepBack({ tokens, note: null }, ended(0), KEEP_COPIED, null)).toEqual({ restored: true, staged: false, note: null });
    expect(keepBack({ tokens, note: null }, ended(1), KEEP_COPIED, null).restored).toBe(false);
    expect(keepBack({ tokens, note: null }, ended(0), KEEP_LINKED, null)).toEqual({ restored: true, staged: false, note: null });
    expect(keepBack({ tokens, note: null }, ended(0), "[afk] the kept copy couldn't be linked", null).restored).toBe(false);
  });
});

describe("keep-copy, run for real (AFK-5239)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-keep-copy-"));
    // The layer's files, as the image holds them at the container's root.
    mkdirSync(`${dir}/layer/work/node_modules/.pnpm/pkg`, { recursive: true });
    writeFileSync(`${dir}/layer/work/node_modules/.pnpm/pkg/index.js`, "module.exports = 1;\n");
    mkdirSync(`${dir}/layer/cache/tool`, { recursive: true });
    writeFileSync(`${dir}/layer/cache/tool/bin`, "tool\n");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const pod = (name: string) => {
    const root = `${dir}/${name}/`;
    for (const d of ["work", "cache"]) mkdirSync(root + d, { recursive: true });
    return root;
  };
  const copy = (to: string) => sh("sh", ["-c", keepCopyScript(["work/node_modules", "cache/tool"], `${dir}/layer/`, to)], { cwd: dir });

  it("copies each kept path, and what a check writes under node_modules leaves the layer as it was for the next pod", async () => {
    const a = pod("a");
    expect((await copy(a)).stdout).toContain(KEEP_COPIED);
    expect(readFileSync(`${a}work/node_modules/.pnpm/pkg/index.js`, "utf8")).toBe("module.exports = 1;\n");
    expect(readFileSync(`${a}cache/tool/bin`, "utf8")).toBe("tool\n");
    // The check writes under node_modules: vitest's cache, and a file changed in place.
    mkdirSync(`${a}work/node_modules/.vite`, { recursive: true });
    writeFileSync(`${a}work/node_modules/.vite/results.json`, "{}");
    writeFileSync(`${a}work/node_modules/.pnpm/pkg/index.js`, "module.exports = 2;\n");
    expect(readFileSync(`${dir}/layer/work/node_modules/.pnpm/pkg/index.js`, "utf8")).toBe("module.exports = 1;\n");
    const b = pod("b");
    await copy(b);
    expect(readFileSync(`${b}work/node_modules/.pnpm/pkg/index.js`, "utf8")).toBe("module.exports = 1;\n");
    expect(existsSync(`${b}work/node_modules/.vite`)).toBe(false);
  });

  it("reads the kept paths ahead of the copy in its lanes, waits for them, and copies all the same where they fail (AFK-8719)", async () => {
    const d = pod("d");
    // An xargs of the test's own that is slow, says what it was asked and fails.
    const bin = `${dir}/bin`;
    mkdirSync(bin, { recursive: true });
    writeFileSync(`${bin}/xargs`, `#!/bin/sh\ntr '\\0' '\\n' > "${dir}/read"; sleep 0.3; echo "$@" > "${dir}/asked"; exit 1\n`);
    chmodSync(`${bin}/xargs`, 0o755);
    const r = await sh("sh", ["-c", keepCopyScript(["work/node_modules", "cache/tool"], `${dir}/layer/`, d)], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    expect(r.stdout).toContain(KEEP_COPIED);
    expect(readFileSync(`${d}work/node_modules/.pnpm/pkg/index.js`, "utf8")).toBe("module.exports = 1;\n");
    expect(readFileSync(`${dir}/asked`, "utf8")).toContain(`-P ${KEEP_READ_LANES}`);
    expect(readFileSync(`${dir}/read`, "utf8").split("\n").filter(Boolean).sort()).toEqual([`${dir}/layer/cache/tool/bin`, `${dir}/layer/work/node_modules/.pnpm/pkg/index.js`]);
  });

  it("leaves nothing half-copied where a copy fails", async () => {
    const c = pod("c");
    // A cache that is a file can't take the tool's directory.
    rmSync(`${c}cache`, { recursive: true });
    writeFileSync(`${c}cache`, "");
    const r = await copy(c);
    expect(r.stdout).toContain("couldn't be copied");
    expect(existsSync(`${c}work/node_modules`)).toBe(false);
  });
});

describe("keep-copy's link, run for real (AFK-13785)", () => {
  let dir: string;
  const big = "x".repeat(5000);
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-keep-link-"));
    // The image as keep-copy reads it at its root: pnpm's records at the top, a package's files deeper down, its links.
    const nm = `${dir}/image/work/node_modules`;
    mkdirSync(`${nm}/.pnpm/pkg@1/node_modules/pkg/lib`, { recursive: true });
    mkdirSync(`${nm}/.bin`);
    writeFileSync(`${nm}/.modules.yaml`, big);
    writeFileSync(`${nm}/.pnpm/lock.yaml`, big);
    writeFileSync(`${nm}/.bin/pkg`, "#!/bin/sh\n");
    chmodSync(`${nm}/.bin/pkg`, 0o755);
    writeFileSync(`${nm}/.pnpm/pkg@1/node_modules/pkg/package.json`, '{"name":"pkg"}');
    writeFileSync(`${nm}/.pnpm/pkg@1/node_modules/pkg/lib/index.js`, big);
    // Packages with bins, which pnpm chmods on every install, by each way a manifest names them (AFK-13976).
    const pkgs = `${nm}/.pnpm/bins@1/node_modules`;
    mkdirSync(`${pkgs}/one/lib`, { recursive: true });
    writeFileSync(`${pkgs}/one/package.json`, '{"name":"one","bin":"./lib/cli.js"}');
    mkdirSync(`${pkgs}/many/bin`, { recursive: true });
    writeFileSync(`${pkgs}/many/package.json`, '{"name":"many","bin":{"a":"bin/a.js","b":"./bin/../b.js","out":"../one/lib/util.js"},"directories":{"bin":"bin"}}');
    mkdirSync(`${pkgs}/dir/scripts/sub`, { recursive: true });
    writeFileSync(`${pkgs}/dir/package.json`, '{"name":"dir","directories":{"bin":"scripts"}}');
    mkdirSync(`${pkgs}/@scope/tool`, { recursive: true });
    writeFileSync(`${pkgs}/@scope/tool/package.json`, '{"name":"@scope/tool","bin":{"tool":"tool.js"}}');
    // A manifest that won't parse, and one below a package's root, as a package's test fixtures ship them, name no bins.
    mkdirSync(`${pkgs}/bad`);
    writeFileSync(`${pkgs}/bad/package.json`, '{"bin": ');
    mkdirSync(`${pkgs}/one/test/fixture`, { recursive: true });
    writeFileSync(`${pkgs}/one/test/fixture/package.json`, '{"bin":"x.js"}');
    for (const f of ["one/lib/cli.js", "one/lib/util.js", "one/test/fixture/x.js", "many/bin/a.js", "many/bin/c.js", "many/b.js", "dir/scripts/x", "dir/scripts/sub/y", "@scope/tool/tool.js", "bad/cli.js"]) writeFileSync(`${pkgs}/${f}`, "#!/usr/bin/env node\n");
    symlinkSync(".pnpm/pkg@1/node_modules/pkg", `${nm}/pkg`);
    mkdirSync(`${dir}/image/cache/tool`, { recursive: true });
    writeFileSync(`${dir}/image/cache/tool/bin`, "tool\n");
    chmodSync(`${nm}/.pnpm/pkg@1`, 0o750);
    // Its files read-only, as an image's are under its volume; its directories keep the modes an image's have.
    await sh("sh", ["-c", `find "${dir}/image" -type f -exec chmod a-w {} +`], { cwd: dir });
  });
  afterAll(async () => {
    await sh("chmod", ["-R", "u+w", dir], { cwd: dir });
    rmSync(dir, { recursive: true, force: true });
  });
  // A pod's volumes, with the mount's own directory already in its node_modules, as the kubelet makes it for keep-copy's mount.
  const pod = (name: string) => {
    const root = `${dir}/${name}/`;
    mkdirSync(`${root}work/node_modules/.afk-kept`, { recursive: true });
    mkdirSync(`${root}cache`);
    return root;
  };
  // The links name the image where the test keeps it, standing for the mount.
  const link = (to: string, paths = ["work/node_modules", "cache/tool", "work/absent"]) => sh("sh", ["-c", keepLinkScript(paths, { root: `${dir}/image/`, to, mount: `${dir}/image/`, seen: `${dir}/image/` })], { cwd: dir });

  it("makes the directories, copies the records and the links, and links every file of a package to the mount", async () => {
    const a = pod("a");
    expect((await link(a)).stdout).toContain(KEEP_LINKED);
    const nm = `${a}work/node_modules`;
    // pnpm's records and its bins, directly in node_modules or a dot directory there, are the pod's own, so its install can rewrite them.
    for (const f of [".modules.yaml", ".pnpm/lock.yaml", ".bin/pkg"]) expect(lstatSync(`${nm}/${f}`).isFile()).toBe(true);
    expect(lstatSync(`${nm}/.bin/pkg`).mode & 0o777).toBe(0o555);
    // Each directory keeps the image's mode, set once what is under it is made.
    expect(lstatSync(`${nm}/.pnpm/pkg@1`).mode & 0o777).toBe(0o750);
    // Every file of a package, small or not, is a link to the mount, so it has one path however it is reached.
    for (const f of ["package.json", "lib/index.js"]) expect(readlinkSync(`${nm}/.pnpm/pkg@1/node_modules/pkg/${f}`)).toBe(`${dir}/image/work/node_modules/.pnpm/pkg@1/node_modules/pkg/${f}`);
    expect(readFileSync(`${nm}/pkg/lib/index.js`, "utf8")).toBe(big);
    // A link stays the link it was, pointing inside the pod's own tree.
    expect(readlinkSync(`${nm}/pkg`)).toBe(".pnpm/pkg@1/node_modules/pkg");
    expect(readFileSync(`${a}cache/tool/bin`, "utf8")).toBe("tool\n");
    expect(existsSync(`${a}work/absent`)).toBe(false);
  });

  it("copies each bin a package's manifest names, as pnpm's install chmods them, and links the rest of the package (AFK-13976)", async () => {
    const g = pod("g");
    expect((await link(g)).stdout).toContain(KEEP_LINKED);
    const pkgs = `${g}work/node_modules/.pnpm/bins@1/node_modules`;
    // A string bin, an object's bins and a bins directory's files, nested ones too, are the pod's own.
    const copied = ["one/lib/cli.js", "many/bin/a.js", "many/b.js", "dir/scripts/x", "dir/scripts/sub/y", "@scope/tool/tool.js"];
    for (const f of copied) expect(lstatSync(`${pkgs}/${f}`).isFile()).toBe(true);
    // A manifest with bins never reads its bins directory, as pnpm doesn't; a bin outside its own package, a manifest that won't parse and one below a package's root count for nothing.
    for (const f of ["many/bin/c.js", "one/lib/util.js", "one/package.json", "one/test/fixture/x.js", "bad/cli.js"]) expect(lstatSync(`${pkgs}/${f}`).isSymbolicLink()).toBe(true);
    // So pnpm's chmod of each bin, as its install makes it, writes nothing under the mount.
    for (const f of copied) await sh("chmod", ["755", `${pkgs}/${f}`], { cwd: dir });
    for (const f of copied) expect(lstatSync(`${dir}/image/work/node_modules/.pnpm/bins@1/node_modules/${f}`).mode & 0o777).toBe(0o444);
  });

  it("lets a check add and replace files, and rewrite pnpm's records, while the image stays as it was for the next pod", async () => {
    const b = pod("b");
    await link(b);
    const nm = `${b}work/node_modules`;
    await sh("chmod", ["-R", "u+w", nm], { cwd: dir });
    mkdirSync(`${nm}/.vite`);
    writeFileSync(`${nm}/.vite/results.json`, "{}");
    writeFileSync(`${nm}/.modules.yaml`, "rewritten");
    // A file replaced, as an atomic write replaces it, is the pod's own.
    writeFileSync(`${nm}/index.js.tmp`, "replaced");
    renameSync(`${nm}/index.js.tmp`, `${nm}/.pnpm/pkg@1/node_modules/pkg/lib/index.js`);
    expect(readFileSync(`${dir}/image/work/node_modules/.modules.yaml`, "utf8")).toBe(big);
    expect(readFileSync(`${dir}/image/work/node_modules/.pnpm/pkg@1/node_modules/pkg/lib/index.js`, "utf8")).toBe(big);
    const c = pod("c");
    await link(c);
    expect(existsSync(`${c}work/node_modules/.vite`)).toBe(false);
    expect(readFileSync(`${c}work/node_modules/.modules.yaml`, "utf8")).toBe(big);
  });

  it("never writes into the mount's own directory, where an image holds one of its own", async () => {
    const own = `${dir}/own/`;
    mkdirSync(`${own}work/node_modules/.afk-kept`, { recursive: true });
    writeFileSync(`${own}work/node_modules/.afk-kept/stale`, "");
    writeFileSync(`${own}work/node_modules/.modules.yaml`, "records");
    const f = pod("f");
    const r = await sh("sh", ["-c", keepLinkScript(["work/node_modules"], { root: own, to: f, mount: own, seen: own })], { cwd: dir });
    expect(r.stdout).toContain(KEEP_LINKED);
    expect(readdirSync(`${f}work/node_modules/.afk-kept`)).toEqual([]);
    expect(readFileSync(`${f}work/node_modules/.modules.yaml`, "utf8")).toBe("records");
  });

  it("copies the whole tree where its mount of the image holds nothing", async () => {
    const e = pod("e");
    mkdirSync(`${dir}/unmounted`);
    const r = await sh("sh", ["-c", keepLinkScript(["work/node_modules"], { root: `${dir}/image/`, to: e, mount: `${dir}/image/`, seen: `${dir}/unmounted/` })], { cwd: dir });
    expect(r.stdout).toContain(KEEP_UNMOUNTED);
    expect(r.stdout).toContain(KEEP_COPIED);
    expect(lstatSync(`${e}work/node_modules/.pnpm/pkg@1/node_modules/pkg/lib/index.js`).isFile()).toBe(true);
  });

  it("leaves nothing half-linked where a link fails, and the mount's own directory where it was", async () => {
    const d = pod("d");
    // A cache that is a file can't take the tool's directory.
    rmSync(`${d}cache`, { recursive: true });
    writeFileSync(`${d}cache`, "");
    const r = await link(d);
    expect(r.stdout).toContain("couldn't be linked");
    expect(r.stdout).not.toContain(KEEP_LINKED);
    expect(readdirSync(`${d}work/node_modules`)).toEqual([".afk-kept"]);
  });
});

/** A registry of the test's own, holding what the agent pushes, as the cell's Zot does. */
function registry() {
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, { body: Buffer; type: string }>();
  const uploads = new Map<string, string>();
  const log: string[] = [];
  let failUploads = false;
  const body = (req: IncomingMessage) =>
    new Promise<Buffer>((resolve) => {
      const c: Buffer[] = [];
      req.on("data", (x) => c.push(x));
      req.on("end", () => resolve(Buffer.concat(c)));
    });
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    log.push(`${req.method} ${url.pathname}${url.search}`);
    const up = /^\/v2\/(.+)\/blobs\/uploads\/(.*)$/.exec(url.pathname);
    if (up) {
      const [, repo, id] = up;
      if (req.method === "POST") {
        if (failUploads) return res.writeHead(500).end();
        const mount = url.searchParams.get("mount");
        const from = url.searchParams.get("from");
        if (mount && from && blobs.has(`${from} ${mount}`)) {
          blobs.set(`${repo} ${mount}`, blobs.get(`${from} ${mount}`)!);
          return res.writeHead(201).end();
        }
        const n = String(uploads.size + 1);
        uploads.set(n, repo);
        return res.writeHead(202, { location: `/v2/${repo}/blobs/uploads/${n}` }).end();
      }
      if (req.method === "PUT") {
        const b = await body(req);
        const digest = url.searchParams.get("digest")!;
        if (sha(b) !== digest || uploads.get(id) !== repo) return res.writeHead(400).end();
        blobs.set(`${repo} ${digest}`, b);
        return res.writeHead(201).end();
      }
    }
    const m = /^\/v2\/(.+)\/(blobs|manifests)\/([^/]+)$/.exec(url.pathname);
    if (!m) return res.writeHead(404).end();
    const [, repo, kind, ref] = m;
    if (kind === "blobs") {
      const b = blobs.get(`${repo} ${ref}`);
      if (!b) return res.writeHead(404).end();
      res.writeHead(200, { "content-length": b.length });
      return res.end(req.method === "HEAD" ? undefined : b);
    }
    if (req.method === "PUT") {
      const b = await body(req);
      const entry = { body: b, type: String(req.headers["content-type"]) };
      manifests.set(`${repo} ${ref}`, entry);
      manifests.set(`${repo} ${sha(b)}`, entry);
      return res.writeHead(201, { "docker-content-digest": sha(b) }).end();
    }
    if (req.method === "DELETE") {
      const had = manifests.delete(`${repo} ${ref}`);
      return res.writeHead(had ? 202 : 404).end();
    }
    const got = manifests.get(`${repo} ${ref}`);
    if (!got) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": got.type, "docker-content-digest": sha(got.body) });
    res.end(req.method === "HEAD" ? undefined : got.body);
  });
  // The node image, mirrored: an index over two platforms and an attestation, in Docker's types.
  const BASE = "mirror/docker.io/library/node";
  const platforms: Record<string, any>[] = [];
  for (const arch of ["amd64", "arm64"]) {
    const layer = Buffer.from(`base layer ${arch}`);
    const config = Buffer.from(JSON.stringify({ architecture: arch, os: "linux", rootfs: { type: "layers", diff_ids: [sha(layer)] }, history: [{ created_by: "base" }] }));
    blobs.set(`${BASE} ${sha(layer)}`, layer);
    blobs.set(`${BASE} ${sha(config)}`, config);
    const manifest = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.docker.distribution.manifest.v2+json",
        config: { mediaType: "application/vnd.docker.container.image.v1+json", size: config.length, digest: sha(config) },
        layers: [{ mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip", size: layer.length, digest: sha(layer) }],
      }),
    );
    manifests.set(`${BASE} ${sha(manifest)}`, { body: manifest, type: "application/vnd.docker.distribution.manifest.v2+json" });
    platforms.push({ mediaType: "application/vnd.docker.distribution.manifest.v2+json", size: manifest.length, digest: sha(manifest), platform: { os: "linux", architecture: arch } });
  }
  platforms.push({ mediaType: "application/vnd.oci.image.manifest.v1+json", size: 1, digest: `sha256:${"f".repeat(64)}`, platform: { os: "unknown", architecture: "unknown" } });
  const list = { body: Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.docker.distribution.manifest.list.v2+json", manifests: platforms })), type: "application/vnd.docker.distribution.manifest.list.v2+json" };
  manifests.set(`${BASE} 24-alpine`, list);
  manifests.set(`${BASE} ${sha(list.body)}`, list);
  return { server, blobs, manifests, log, failUploads: (v: boolean) => (failUploads = v), baseDigest: sha(list.body) };
}

describe("the image the agent makes of a kept copy (AFK-5239)", () => {
  let dir: string;
  let reg: ReturnType<typeof registry>;
  let port: number;
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-keep-layer-"));
    reg = registry();
    await new Promise<void>((r) => reg.server.listen(0, "127.0.0.1", r));
    port = (reg.server.address() as AddressInfo).port;
  });
  afterAll(() => {
    reg.server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const agentAt = (sub: string, nodeImage = cfg.nodeImage) => {
    const a = new Agent({ ...cfg, nodeImage, keepDir: path.join(dir, sub) }, {} as never);
    a.zotDigest = async () => DIGEST;
    a.zotAuth = () => ({});
    a.zotUrl = (p: string) => `http://127.0.0.1:${port}/v2/${p}`;
    return a;
  };
  const key = keepKey("c1", keep, DIGEST);

  it("makes none of a copy its landing staged and never landed, and one, named by digest, once a landing lands", async () => {
    const a = agentAt("landed");
    const first = await a.keepFor(client, args);
    expect(first.tokens).toEqual({ read: null, stage: expect.any(String) });
    a.keeps!.stages.get(first.tokens!.stage!)!.done = true;
    writeFileSync(a.keeps!.stages.get(first.tokens!.stage!)!.file, "the kept archive");
    a.keeps!.forget(first.tokens!.stage);
    // Staged and unsettled, and then discarded: no image, and nothing pushed.
    expect(a.keepLayerMaking.size).toBe(0);
    expect(a.keeps!.settle("c1", "landing-1", false)).toEqual({ published: 0, discarded: 1 });
    await a.keepFor(client, args).then((k) => a.keeps!.forget(k.tokens?.stage ?? null));
    expect(a.keepLayerMaking.size).toBe(0);
    expect(reg.log.some((l) => l.includes("products/shop/keep"))).toBe(false);

    // Kept once its landing lands: the first check fetches it, saying why, while the image is made.
    writeFileSync(a.keeps!.kept(key), "the kept archive");
    const before = await a.keepFor(client, args);
    expect(before.tokens?.read).toBeTruthy();
    expect(before.how).toBe("[afk] the kept copy has no image in the cell's Zot yet, so keep-fetch fetched it from the cell's agent");
    await a.keepLayerMaking.get(key);
    const made = a.keeps!.layer(key)!;
    expect(made.image).toBe(`zot.fixture.test/products/shop/keep@${made.digest}`);

    // The index, at the key's tag, over the node image's two platforms, each its layers and the archive as one more.
    const index = JSON.parse(reg.manifests.get(`products/shop/keep ${key}`)!.body.toString());
    expect(sha(reg.manifests.get(`products/shop/keep ${key}`)!.body)).toBe(made.digest);
    expect(index.manifests.map((m: any) => m.platform.architecture)).toEqual(["amd64", "arm64"]);
    const tar = Buffer.from("the kept archive");
    for (const m of index.manifests) {
      const manifest = JSON.parse(reg.manifests.get(`products/shop/keep ${m.digest}`)!.body.toString());
      expect(manifest.layers.map((l: any) => l.mediaType)).toEqual(["application/vnd.oci.image.layer.v1.tar+gzip", "application/vnd.oci.image.layer.v1.tar"]);
      expect(manifest.layers[1]).toMatchObject({ digest: sha(tar), size: tar.length });
      for (const l of manifest.layers) expect(reg.blobs.has(`products/shop/keep ${l.digest}`)).toBe(true);
      const config = JSON.parse(reg.blobs.get(`products/shop/keep ${manifest.config.digest}`)!.toString());
      expect(config.architecture).toBe(m.platform.architecture);
      expect(config.rootfs.diff_ids.at(-1)).toBe(sha(tar));
    }
    // The node image's layers were mounted, never pushed again.
    expect(reg.log.some((l) => l.includes("mount=") && l.includes("from=mirror%2Fdocker.io%2Flibrary%2Fnode"))).toBe(true);

    // Later checks copy it by digest, and fetch nothing.
    const later = await a.keepFor(client, args);
    expect(later.tokens).toEqual({ read: null, stage: null, layer: made.image });
    expect(names(checkPod(cfg, client, later.args, { net: null, gatewayCa: null, handBack: null, keep: later.tokens }))).toEqual(["tree", "keep-copy", "setup"]);
  });

  it("makes it from the node image as the chart pins it, by tag and digest", async () => {
    const a = agentAt("pinned", `docker.io/library/node:24-alpine@${reg.baseDigest}`);
    writeFileSync(a.keeps!.kept(key), "a pinned archive");
    await a.keepFor(client, args);
    await a.keepLayerMaking.get(key);
    expect(a.keeps!.layerTry(key)).toBeNull();
    const made = a.keeps!.layer(key)!;
    const index = JSON.parse(reg.manifests.get(`products/shop/keep ${made.digest}`)!.body.toString());
    expect(index.manifests).toHaveLength(2);
    expect(reg.log).toContain(`GET /v2/mirror/docker.io/library/node/manifests/${reg.baseDigest}`);
  });

  it("fetches as before, saying why, where the image can't be made, and makes it again once the Zot has pruned it", async () => {
    const a = agentAt("failed");
    writeFileSync(a.keeps!.kept(key), "another archive");
    reg.failUploads(true);
    await a.keepFor(client, args);
    await a.keepLayerMaking.get(key);
    reg.failUploads(false);
    const failed = await a.keepFor(client, args);
    expect(failed.tokens?.read).toBeTruthy();
    expect(failed.how).toContain("the kept copy's image couldn't be made");
    expect(names(checkPod(cfg, client, failed.args, { net: null, gatewayCa: null, handBack: null, keep: failed.tokens }))).toEqual(["tree", "keep-fetch", "setup"]);

    // Made, then pruned from the Zot: the next check, once the read is due, fetches and makes it again.
    a.keeps!.dropLayerTry(key);
    await a.keepFor(client, args);
    await a.keepLayerMaking.get(key);
    const made = a.keeps!.layer(key)!;
    reg.manifests.delete(`products/shop/keep ${made.digest}`);
    a.keepLayerSeen.clear();
    const pruned = await a.keepFor(client, args);
    expect(pruned.tokens?.read).toBeTruthy();
    await a.keepLayerMaking.get(key);
    expect(a.keeps!.layer(key)).toBeTruthy();
  });

  it("deletes the image with the copy it was made of, when the copy is trimmed", async () => {
    const a = agentAt("trim");
    writeFileSync(a.keeps!.kept(key), "a third archive");
    await a.keepFor(client, args);
    await a.keepLayerMaking.get(key);
    const made = a.keeps!.layer(key)!;
    a.keeps!.capBytes = 1;
    a.keeps!.trim();
    expect(a.keeps!.layer(key)).toBeNull();
    await new Promise((r) => setTimeout(r, 100));
    expect(reg.log).toContain(`DELETE /v2/products/shop/keep/manifests/${made.digest}`);
  });
});

describe("a check whose node can't pull its kept copy's image (AFK-5239)", () => {
  it("runs as a new pod that fetches the copy from the agent, and setup's output says so", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-keep-unpulled-"));
    try {
      const made: Record<string, any>[] = [];
      let gone = false;
      let second = false;
      const kube = {
        create: async (_p: string, b: Record<string, any>) => {
          if (b.kind === "Pod") made.push(b);
          return b;
        },
        get: async (p: string) => {
          if (!p.endsWith(`/pods/${args.name}`)) return null;
          if (made.length === 1 && !second) return gone ? null : { metadata: { creationTimestamp: "2026-11-05T10:00:00Z" }, status: { phase: "Pending", initContainerStatuses: [{ name: "keep-copy", state: { waiting: { reason: "ImagePullBackOff", message: `Back-off pulling image "${LAYER}": ErrImagePull: failed to resolve reference "${LAYER}": ${LAYER}: not found` } } }] } };
          return {
            metadata: { creationTimestamp: "2026-11-05T10:01:00Z" },
            status: {
              phase: "Succeeded",
              initContainerStatuses: [
                { name: "keep-fetch", state: { terminated: { exitCode: 0 } } },
                { name: "setup", state: { terminated: { exitCode: 0, startedAt: "2026-11-05T10:01:10Z", finishedAt: "2026-11-05T10:01:20Z" } } },
              ],
              containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0 } } }],
            },
          };
        },
        text: async () => "",
        remove: async () => {
          gone = true;
        },
        list: async () => [],
      } as unknown as Kube;
      const a = new Agent({ ...cfg, keepDir: dir }, kube);
      a.served.set(client.id, client);
      a.zotDigest = async () => DIGEST;
      const key = keepKey("c1", keep, DIGEST);
      writeFileSync(a.keeps!.kept(key), "kept");
      a.keeps!.setLayer(key, { image: LAYER, digest: `sha256:${"a".repeat(64)}` });
      a.keepLayerSeen.set(key, Date.now());
      const r = await a.check(args);
      expect(names(made[0])).toContain("keep-copy");
      expect(made).toHaveLength(2);
      expect(names(made[1])).toEqual(["tree", "keep-fetch", "setup"]);
      expect(r.setup?.output).toContain("the node couldn't pull the kept copy's image (ImagePullBackOff), so keep-fetch fetched it from the cell's agent");
      expect(r.check).toMatchObject({ code: 0 });
      expect(r.error).toBeNull();
      // The next check doesn't name the image again for a while: it fetches at once, saying why.
      made.length = 0;
      second = true;
      const next = await a.check(args);
      expect(made).toHaveLength(1);
      expect(names(made[0])).toEqual(["tree", "keep-fetch", "setup"]);
      expect(next.setup?.output).toContain("a node couldn't pull the kept copy's image 0 minutes ago (ImagePullBackOff), so keep-fetch fetched it from the cell's agent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pushing a kept copy to a Zot that reads slowly (AFK-5344)", () => {
  /** A Zot that takes an upload at about 16 MB/s. */
  const slowZot = () =>
    createServer((req, res) => {
      if (req.method === "HEAD") return res.writeHead(404).end();
      if (req.method === "POST") return res.writeHead(202, { location: "/v2/products/shop/keep/blobs/uploads/1" }).end();
      req.on("data", (c: Buffer) => {
        req.pause();
        setTimeout(() => req.resume(), Math.ceil(c.length / 16384));
      });
      req.on("end", () => res.writeHead(201).end());
    });
  /**
   * An agent in a process of its own pushing the file, with what it still
   * held of it once the collector had run, sampled through the push. Its
   * own process, because fetch held a whole body only on the first push in
   * a process, as an agent's first after each restart was. With array
   * buffers swept inside `gc()` (`--no-concurrent-array-buffer-sweeping`):
   * swept concurrently, the hash's freed read chunks kept their backing
   * stores until after `gc()` returned, so `arrayBuffers` went on counting
   * them, 20 to 57 MiB under load, and the test failed with nothing held.
   */
  const PUSH = `
    const { Agent, readConfig } = await import(process.env.AGENT);
    const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
    const a = new Agent({ ...cfg, keepDir: process.env.KEEPS }, {});
    a.zotAuth = () => ({});
    a.zotUrl = (p) => process.env.ZOT + p;
    gc();
    const base = process.memoryUsage().arrayBuffers;
    let peak = 0;
    const sample = setInterval(() => {
      gc();
      peak = Math.max(peak, process.memoryUsage().arrayBuffers - base);
    }, 100);
    const pushed = await a.zotPushFile("products/shop/keep", process.env.FILE);
    clearInterval(sample);
    console.log(JSON.stringify({ size: pushed.size, peak }));
    process.exit(0);
  `;

  it("holds a fixed bound of the file in memory while it pushes, however big the file", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-keep-slow-"));
    const SIZE = 64 * 1024 ** 2;
    const file = path.join(dir, "kept.tar");
    writeFileSync(file, Buffer.alloc(SIZE, 7));
    const zot = slowZot();
    await new Promise<void>((r) => zot.listen(0, "127.0.0.1", r));
    try {
      const { stdout } = await promisify(execFile)(process.execPath, ["--expose-gc", "--no-concurrent-array-buffer-sweeping", "--input-type=module", "-e", PUSH], {
        env: { ...process.env, AGENT: new URL("./agent.mts", import.meta.url).href, KEEPS: path.join(dir, "keeps"), FILE: file, ZOT: `http://127.0.0.1:${(zot.address() as AddressInfo).port}/v2/` },
      });
      const { size, peak } = JSON.parse(stdout.trim().split("\n").at(-1)!) as { size: number; peak: number };
      expect(size).toBe(SIZE);
      // Under fetch, the whole file.
      expect(peak, `${Math.round(peak / 1024 ** 2)} MiB held`).toBeLessThan(16 * 1024 ** 2);
    } finally {
      zot.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("a kept copy's image make cut off by the agent's restart (AFK-5344)", () => {
  it("isn't started again by the next check within the retry window, which fetches and says why", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-keep-restart-"));
    let uploads = 0;
    // A Zot that takes an upload and never answers it: the make is still pushing when the agent dies.
    const server = createServer((req, res) => {
      if (req.method === "HEAD") return res.writeHead(404).end();
      if (req.method === "POST") {
        uploads++;
        return res.writeHead(202, { location: "/v2/products/shop/keep/blobs/uploads/1" }).end();
      }
      req.resume();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const agentOver = () => {
      const a = new Agent({ ...cfg, keepDir: dir }, {} as never);
      a.zotDigest = async () => DIGEST;
      a.zotAuth = () => ({});
      a.zotUrl = (p: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/${p}`;
      return a;
    };
    try {
      const key = keepKey("c1", keep, DIGEST);
      const first = agentOver();
      writeFileSync(first.keeps!.kept(key), "the kept archive");
      await first.keepFor(client, args);
      expect(first.keepLayerMaking.has(key)).toBe(true);
      for (let i = 0; i < 100 && uploads === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(uploads).toBe(1);

      // The agent restarts over the same disk: a new process, nothing in memory.
      const next = agentOver();
      const after = await next.keepFor(client, args);
      expect(next.keepLayerMaking.size).toBe(0);
      expect(after.tokens?.read).toBeTruthy();
      expect(after.how).toBe("[afk] the kept copy's image couldn't be made 0 minutes ago (the agent restarted while making it), so keep-fetch fetched it from the cell's agent");
      expect(names(checkPod(cfg, client, after.args, { net: null, gatewayCa: null, handBack: null, keep: after.tokens }))).toEqual(["tree", "keep-fetch", "setup"]);
      await new Promise((r) => setTimeout(r, 50));
      expect(uploads).toBe(1);

      // Once the window has passed, the next check tries again.
      next.keeps!.setLayerTry(key, "the agent restarted while making it", Date.now() - 31 * 60_000);
      await next.keepFor(client, args);
      expect(next.keepLayerMaking.has(key)).toBe(true);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("a check whose node alone fails to pull its kept copy's image (AFK-11694)", () => {
  const TLS = `failed to pull and unpack image "${LAYER}": failed to copy: httpReadSeeker: failed open: failed to do request: local error: tls: bad record MAC`;
  const failing = (node: string, reason: string, message: string) => ({ spec: { nodeName: node }, status: { phase: "Pending", initContainerStatuses: [{ name: "keep-copy", state: { waiting: { reason, message } } }] } });
  const done = (node: string, first: string) => ({
    spec: { nodeName: node },
    status: {
      phase: "Succeeded",
      initContainerStatuses: [
        { name: first, state: { terminated: { exitCode: 0 } } },
        { name: "setup", state: { terminated: { exitCode: 0, startedAt: "2026-11-29T05:40:10Z", finishedAt: "2026-11-29T05:40:20Z" } } },
      ],
      containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0 } } }],
    },
  });
  /** The kubelet's `Failed` event for `count` failed pulls of the image, the first at `at`. */
  const pullFailed = (count: number, at: string) => [{ reason: "Failed", type: "Warning", message: `Failed to pull image "${LAYER}": ${TLS}`, count, firstTimestamp: at }, { reason: "Failed", type: "Warning", message: "Error: ErrImagePull", count }];
  const copies = (pod: Record<string, any>) => names(pod).includes("keep-copy");
  type Reads = (pod: Record<string, any>, i: number, n: number) => Record<string, any>;
  /** An agent whose `i`th check pod reads, at its `n`th read, as `reads` says, with its own uid, and whose events are `events(i, n)`. */
  const agentWith = (dir: string, reads: Reads, events: (i: number, n: number, at: string) => Record<string, any>[] = () => []) => {
    const made: Record<string, any>[] = [];
    const gets: number[] = [];
    let gone = true;
    // When each pod's first failure was, as its events keep it.
    const firsts: string[] = [];
    const kube = {
      create: async (_p: string, b: Record<string, any>) => {
        if (b.kind === "Pod") {
          made.push(b);
          gets.push(0);
          gone = false;
        }
        return b;
      },
      get: async (p: string) => {
        if (!p.endsWith(`/pods/${args.name}`) || gone) return null;
        const i = made.length - 1;
        const r = reads(made[i], i, gets[i]++);
        return { ...r, metadata: { uid: `uid-${i}`, creationTimestamp: "2026-11-29T05:39:00Z" }, spec: { ...made[i].spec, ...r.spec } };
      },
      list: async (p: string) => {
        const uid = /involvedObject\.uid%3Duid-(\d+)/.exec(p);
        if (!uid) return [];
        const i = Number(uid[1]);
        firsts[i] ??= new Date().toISOString();
        return events(i, gets[i], firsts[i]);
      },
      text: async () => "",
      remove: async (p: string) => {
        if (p.endsWith(`/pods/${args.name}`)) gone = true;
      },
    } as unknown as Kube;
    const a = new Agent({ ...cfg, keepDir: dir }, kube);
    a.served.set(client.id, client);
    a.zotDigest = async () => DIGEST;
    a.zotHolds = async () => true;
    a.makeKeepLayer = async () => {};
    const key = keepKey("c1", keep, DIGEST);
    writeFileSync(a.keeps!.kept(key), "kept");
    a.keeps!.setLayer(key, { image: LAYER, digest: `sha256:${"a".repeat(64)}` });
    a.keepLayerSeen.set(key, Date.now());
    return { a, made, gets, key };
  };
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-keep-node-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("waits on the kubelet's next try after a transfer's failure, and copies from the image once that try pulls it", async () => {
    const { a, made } = agentWith(
      path.join(dir, "retry"),
      (_pod, _i, n) => (n < 2 ? failing("n1", "ErrImagePull", TLS) : n < 4 ? failing("n1", "ImagePullBackOff", `Back-off pulling image "${LAYER}": ErrImagePull: ${TLS}`) : done("n1", "keep-copy")),
      (_i, _n, at) => pullFailed(1, at),
    );
    const r = await a.check(args);
    expect(made.map(copies)).toEqual([true]);
    expect(r.check).toMatchObject({ code: 0 });
    expect(r.error).toBeNull();
    expect(a.keepLayerUnpulled.size).toBe(0);
    expect(a.keepNodeUnpulled.size).toBe(0);
  });

  it("fetches on a node whose next try failed too and holds only that node, while a check on a node that holds the image copies from it", async () => {
    // Pod 0 on n1 fails, and its next try fails too; pod 2 lands on n2; pod 3 on n1 fails once.
    const { a, made, gets } = agentWith(
      path.join(dir, "node"),
      (pod, i) => (!copies(pod) ? done("n1", "keep-fetch") : i === 2 ? done("n2", "keep-copy") : failing("n1", "ErrImagePull", TLS)),
      (i, n, at) => pullFailed(i === 0 && n >= 3 ? 2 : 1, at),
    );
    const first = await a.check(args);
    expect(made.map(copies)).toEqual([true, false]);
    expect(gets[0]).toBeGreaterThanOrEqual(3);
    expect(first.setup?.output).toContain("the node couldn't pull the kept copy's image (ErrImagePull), so keep-fetch fetched it from the cell's agent");
    expect([...a.keepNodeUnpulled.keys()]).toEqual(["n1"]);
    expect(a.keepLayerUnpulled.size).toBe(0);

    const other = await a.check(args);
    expect(made.map(copies)).toEqual([true, false, true]);
    expect(other.check).toMatchObject({ code: 0 });

    // On n1 again within its hold: no wait on the kubelet, it fetches at the first failure.
    await a.check(args);
    expect(made.map(copies)).toEqual([true, false, true, true, false]);
    expect(gets[3]).toBe(1);
  });

  it("fetches once the wait passes with the kubelet's next try still unended", async () => {
    const { a, made, gets } = agentWith(path.join(dir, "late"), (pod) => (copies(pod) ? failing("n1", "ImagePullBackOff", `Back-off pulling image "${LAYER}": ErrImagePull: ${TLS}`) : done("n1", "keep-fetch")), (_i, _n, at) => pullFailed(1, at));
    const started = Date.now();
    await a.check(args);
    expect(made.map(copies)).toEqual([true, false]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(gets[0]).toBeGreaterThan(3);
    expect([...a.keepNodeUnpulled.keys()]).toEqual(["n1"]);
  });

  it("ends the wait of a pod on a node another pod's failure held", async () => {
    // Its kubelet's first failure always reads as just now, so only the hold can end the wait.
    const { a, made, gets } = agentWith(
      path.join(dir, "beside"),
      (pod, _i, n) => {
        if (n === 3) a.keepNodeUnpulled.set("n1", { at: Date.now(), why: "ErrImagePull: tls" });
        return copies(pod) ? failing("n1", "ErrImagePull", TLS) : done("n1", "keep-fetch");
      },
      () => pullFailed(1, new Date().toISOString()),
    );
    await a.check(args);
    expect(made.map(copies)).toEqual([true, false]);
    expect(gets[0]).toBe(4);
  });

  it("fetches at once and holds only its node where the failure is its node's own, as CreateContainerError is", async () => {
    const { a, made, gets } = agentWith(path.join(dir, "local"), (pod, i) => (i === 2 ? done("n2", "keep-copy") : copies(pod) ? failing("n1", "CreateContainerError", "failed to reserve container name") : done("n1", "keep-fetch")));
    await a.check(args);
    expect(made.map(copies)).toEqual([true, false]);
    expect(gets[0]).toBe(1);
    expect([...a.keepNodeUnpulled.keys()]).toEqual(["n1"]);
    await a.check(args);
    expect(made.map(copies)).toEqual([true, false, true]);
  });

  it("holds the image off every node where the registry refused it, without reading the Zot", async () => {
    let read = 0;
    const { a, made } = agentWith(path.join(dir, "refused"), (pod) => (copies(pod) ? failing("n1", "ErrImagePull", `failed to pull and unpack image "${LAYER}": failed to resolve reference "${LAYER}": unexpected status from HEAD request to https://zot.fixture.test/v2/products/shop/keep/manifests/sha256:${"a".repeat(64)}: 401 Unauthorized`) : done("n1", "keep-fetch")));
    a.zotHolds = async () => {
      read++;
      return true;
    };
    await a.check(args);
    expect(read).toBe(0);
    expect(a.keepLayerUnpulled.size).toBe(1);
    expect(a.keepNodeUnpulled.size).toBe(0);
    const next = await a.check(args);
    expect(made.map(copies)).toEqual([true, false, false]);
    expect(next.setup?.output).toContain("a node couldn't pull the kept copy's image 0 minutes ago (ErrImagePull)");
  });

  it("drops the image where the Zot no longer holds it, so it is made again, holding nothing", async () => {
    const { a, made, key } = agentWith(path.join(dir, "gone"), (pod) => (copies(pod) ? failing("n1", "ErrImagePull", TLS) : done("n1", "keep-fetch")), (_i, _n, at) => pullFailed(1, at));
    a.zotHolds = async () => false;
    await a.check(args);
    expect(made.map(copies)).toEqual([true, false]);
    expect(a.keeps!.layer(key)).toBeNull();
    expect(a.keepLayerUnpulled.size).toBe(0);
    expect(a.keepNodeUnpulled.size).toBe(0);
    const next = await a.check(args);
    expect(made.map(copies)).toEqual([true, false, false]);
    expect(next.setup?.output).toContain("the kept copy has no image in the cell's Zot yet");
  });

  it("fetches at once where the Zot can't be read, holding nothing, and names the image again once it is read", async () => {
    const { a, made, gets, key } = agentWith(path.join(dir, "unread"), (pod, i) => (i === 2 ? done("n1", "keep-copy") : copies(pod) ? failing("n1", "ErrImagePull", TLS) : done("n1", "keep-fetch")), (_i, _n, at) => pullFailed(1, at));
    let reads = 0;
    a.zotHolds = async () => {
      if (reads++ === 0) throw new Error("reading the Zot timed out");
      return true;
    };
    await a.check(args);
    expect(made.map(copies)).toEqual([true, false]);
    expect(gets[0]).toBe(1);
    expect(a.keepLayerSeen.has(key)).toBe(false);
    expect(a.keepLayerUnpulled.size + a.keepNodeUnpulled.size).toBe(0);
    await a.check(args);
    expect(made.map(copies)).toEqual([true, false, true]);
  });

  it("goes on waiting on the kubelet's next try in a pod watched again after the agent's restart", async () => {
    const pod = checkPod(cfg, client, { ...args, setupImage: `node:24@${DIGEST}` }, { net: null, gatewayCa: null, handBack: null, keep: { read: null, stage: null, layer: LAYER } });
    const { a } = agentWith(path.join(dir, "rewatch"), (_pod, _i, n) => (n < 3 ? failing("n1", "ErrImagePull", TLS) : done("n1", "keep-copy")), (_i, _n, at) => pullFailed(1, at));
    // The pod the agent's last life made, read as it stands.
    (a.kube as any).create("", pod);
    const r = await a.watchRewatched("ns", args.name, { tree: "t", report: null, handBack: null, candidate: null, setup: true, until: Date.now() + 60_000 }, { listeners: new Set() });
    expect(r.error).toBeNull();
    expect(r.check).toMatchObject({ code: 0 });
  });
});
