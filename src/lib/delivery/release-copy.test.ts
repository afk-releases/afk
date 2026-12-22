import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { getPriority, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "../domain/releases";

/**
 * A hub target's release copied from the release's cell in another
 * target's cluster (AFK-2146). kubectl is a script that logs each call with
 * the kubeconfig it was handed and answers a port-forward on a port named
 * by namespace and Service; fetch is two Zots in memory behind those ports.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-release-copy-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { confirmDelivery, contextFor, evaluateDelivery } = await import("./deliver");
const { helmTarget } = await import("./helm");
const { waitDown } = await import("./health");
const { copyDeps, copyRelease: copyOffThread, releaseCell, releaseEntries } = await import("./release-copy");
const { copyRelease, deps, sideOf } = await import("./zot-copy");
const { describeTarget, helmTargetSchema, releaseFromProblem, targetProblem } = await import("./targets");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

const HUB_PORT = 40001;
const CELL_PORT = 40002;
const DISK_PORT = 40003;

/**
 * kubectl that logs `<KUBECONFIG>|<args>` and holds a port-forward open on a port its namespace and Service name, read
 * from the files `ports` writes (the fixed ports `standIn` answers on, until `serveZots` writes its own). Each
 * port-forward also logs `<pid> <parent's pid> <nice>|<args>` to `forwards`: who started it, and at what priority.
 */
function fakeKubectl(dir: string): { bin: string; calls: () => string[]; forwards: () => { pid: number; parent: number; nice: number; args: string }[]; ports: (p: { hub: number; cell: number; disk: number }) => void } {
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "kubectl");
  const forward = (port: string, to: number) =>
    `echo "$$ $PPID $(ps -o ni= -p $$ | tr -d ' ')|$*" >> "${dir}/forwards"; echo "Forwarding from 127.0.0.1:$(cat "${dir}/port-${port}") -> ${to}"; exec sleep 30`;
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$KUBECONFIG|$*" >> "${dir}/calls"
case "$*" in
  *"-n afk get service zot"*) [ -f "${dir}/no-zot" ] && exit 1 ;;
  *"get namespace going"*) exit 1 ;;
  *"-n afk port-forward svc/zot-disk"*) ${forward("disk", 5001)} ;;
  *"-n afk port-forward svc/zot"*) ${forward("hub", 5000)} ;;
  *"-n afk-cell-"*"port-forward svc/zot"*) ${forward("cell", 5000)} ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  const ports = (p: { hub: number; cell: number; disk: number }) => {
    for (const [k, v] of Object.entries(p)) writeFileSync(path.join(dir, `port-${k}`), String(v));
  };
  ports({ hub: HUB_PORT, cell: CELL_PORT, disk: DISK_PORT });
  const forwards = () =>
    (existsSync(path.join(dir, "forwards")) ? readFileSync(path.join(dir, "forwards"), "utf8").trim().split("\n") : []).map((l) => {
      const [who, args] = l.split("|");
      const [pid, parent, nice] = who.split(" ").map(Number);
      return { pid, parent, nice, args };
    });
  return { bin, calls: () => readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n"), forwards, ports };
}

/** A Zot in memory: blobs and manifests per repository, chunked uploads, ranged reads. */
class FakeZot {
  blobs = new Map<string, Map<string, Buffer>>();
  manifests = new Map<string, Map<string, { body: Buffer; type: string }>>();
  uploads = new Map<string, { repo: string; data: Buffer }>();
  patches: string[] = [];
  mounts: string[] = [];
  next = 0;
  /** A file each manifest put is written to, beside the install script's calls. */
  journal: string | null = null;

  blob(repo: string, data: Buffer) {
    if (!this.blobs.has(repo)) this.blobs.set(repo, new Map());
    this.blobs.get(repo)!.set(sha(data), data);
    return { digest: sha(data), size: data.length };
  }

  manifest(repo: string, ref: string, body: Buffer, type: string) {
    if (!this.manifests.has(repo)) this.manifests.set(repo, new Map());
    this.manifests.get(repo)!.set(ref, { body, type });
    this.manifests.get(repo)!.set(sha(body), { body, type });
  }

  handle(method: string, url: URL, headers: Record<string, string>, body?: Uint8Array): Response {
    const p = url.pathname;
    if (p === "/v2/") return new Response("{}", { status: 200 });
    let m = /^\/v2\/(.+)\/manifests\/([^/]+)$/.exec(p);
    if (m) {
      const [, repo, ref] = m;
      if (method === "PUT") {
        if (this.journal) writeFileSync(this.journal, `zot|put ${repo}:${ref}\n`, { flag: "a" });
        this.manifest(repo, ref, Buffer.from(body!), headers["Content-Type"]);
        return new Response(null, { status: 201, headers: { "Docker-Content-Digest": sha(Buffer.from(body!)) } });
      }
      const held = this.manifests.get(repo)?.get(ref);
      if (!held) return new Response(method === "HEAD" ? null : "{}", { status: 404 });
      return new Response(method === "HEAD" ? null : new Uint8Array(held.body), { status: 200, headers: { "Content-Type": held.type, "Docker-Content-Digest": sha(held.body) } });
    }
    m = /^\/v2\/(.+)\/blobs\/uploads\/([^/]*)$/.exec(p);
    if (m) {
      const [, repo, id] = m;
      if (method === "POST") {
        const mount = url.searchParams.get("mount");
        const from = url.searchParams.get("from");
        const held = mount && from ? this.blobs.get(from)?.get(mount) : undefined;
        if (held) {
          this.blob(repo, held);
          this.mounts.push(`${from}->${repo}`);
          return new Response(null, { status: 201 });
        }
        const u = `u${this.next++}`;
        this.uploads.set(u, { repo, data: Buffer.alloc(0) });
        return new Response(null, { status: 202, headers: { Location: `/v2/${repo}/blobs/uploads/${u}` } });
      }
      const up = this.uploads.get(id)!;
      if (method === "PATCH") {
        this.patches.push(`${repo} ${headers["Content-Range"]}`);
        up.data = Buffer.concat([up.data, Buffer.from(body!)]);
        return new Response(null, { status: 202, headers: { Location: `/v2/${repo}/blobs/uploads/${id}` } });
      }
      if (method === "GET") return new Response(null, { status: 204, headers: { Range: up.data.length ? `0-${up.data.length - 1}` : "0-0" } });
      if (method === "PUT") {
        if (sha(up.data) !== url.searchParams.get("digest")) return new Response("digest", { status: 400 });
        this.blob(repo, up.data);
        return new Response(null, { status: 201 });
      }
    }
    m = /^\/v2\/(.+)\/blobs\/(sha256:[0-9a-f]{64})$/.exec(p);
    if (m) {
      const data = this.blobs.get(m[1])?.get(m[2]);
      if (!data) return new Response(null, { status: 404 });
      if (method === "HEAD") return new Response(null, { status: 200, headers: { "Content-Length": String(data.length) } });
      const r = /^bytes=(\d+)-(\d+)$/.exec(headers.Range ?? "");
      if (!r) return new Response(new Uint8Array(data), { status: 200 });
      return new Response(new Uint8Array(data.subarray(Number(r[1]), Number(r[2]) + 1)), { status: 206 });
    }
    return new Response("unknown", { status: 400 });
  }
}

/**
 * fetch as the two Zots and the hub's disk sidecar, by port; `drop` makes the first PATCH fail as a dropped stream, and the
 * hub's gate answers its first `gate` GETs of /v2/ with 502, as it does until Zot listens behind it (AFK-8519).
 */
function standIn(hub: FakeZot, cell: FakeZot, o: { availableBytes?: number; drop?: boolean; gate?: number } = {}) {
  let dropped = !o.drop;
  let gate = o.gate ?? 0;
  vi.spyOn(deps, "fetch").mockImplementation(async (url, init) => {
    const u = new URL(url);
    if (Number(u.port) === DISK_PORT) return new Response(JSON.stringify({ sizeBytes: 1, usedBytes: 0, availableBytes: o.availableBytes ?? 2 ** 40 }));
    if (Number(u.port) === HUB_PORT && u.pathname === "/v2/" && gate > 0) {
      gate--;
      return new Response(null, { status: 502 });
    }
    if (init.method === "PATCH" && !dropped) {
      dropped = true;
      throw new Error("socket hang up");
    }
    return (Number(u.port) === HUB_PORT ? hub : cell).handle(init.method, u, init.headers ?? {}, init.body);
  });
}

/** A certificate for 127.0.0.1, made once for the file: the stand-in Zots' TLS, which the copy doesn't verify, as a port-forward's. */
let tls: { key: string; cert: string } | null = null;
function selfSigned(): { key: string; cert: string } {
  if (tls) return tls;
  const dir = mkdtempSync(path.join(sandbox.home, "tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=zot", "-keyout", "zot.key", "-out", "zot.crt"], { cwd: dir, stdio: "ignore" });
  return (tls = { key: readFileSync(path.join(dir, "zot.key"), "utf8"), cert: readFileSync(path.join(dir, "zot.crt"), "utf8") });
}

/** What a server took of a request, as FakeZot reads one: the headers it names, as fetch's callers give them. */
const asked = (h: NodeJS.Dict<string | string[]>) => {
  const out: Record<string, string> = {};
  for (const [name, key] of [["Content-Type", "content-type"], ["Content-Range", "content-range"], ["Range", "range"]] as const) if (typeof h[key] === "string") out[name] = h[key] as string;
  return out;
};

/**
 * The two Zots and the hub's disk sidecar as servers on ports of their own, for a copy in its own process, which no
 * `deps.fetch` of this one reaches (AFK-9501); kubectl's port-forwards name their ports. Closed after each case.
 */
async function serveZots(hub: FakeZot, cell: FakeZot, k: ReturnType<typeof fakeKubectl>, o: { availableBytes?: number; hold?: string } = {}) {
  const zot = (z: FakeZot) =>
    createTlsServer(selfSigned(), (req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", async () => {
        // A request `hold` names is never answered, as a copy's upload is caught mid-stream.
        if (req.method === o.hold) return;
        const body = parts.length ? Buffer.concat(parts) : undefined;
        const r = z.handle(req.method!, new URL(req.url!, "https://127.0.0.1"), asked(req.headers), body);
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(Buffer.from(await r.arrayBuffer()));
      });
    });
  const disk = createServer((_req, res) => res.end(JSON.stringify({ sizeBytes: 1, usedBytes: 0, availableBytes: o.availableBytes ?? 2 ** 40 })));
  const servers = [zot(hub), zot(cell), disk];
  const [h, c, d] = await Promise.all(servers.map((sv) => new Promise<number>((r) => sv.listen(0, "127.0.0.1", () => r((sv.address() as AddressInfo).port)))));
  k.ports({ hub: h, cell: c, disk: d });
  serving.push(...servers);
}
const serving: { close: () => unknown }[] = [];

const INDEX = "application/vnd.oci.image.index.v1+json";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";

/** A cell holding an image of two platforms under release/hub, and a chart under release/charts/afk-cell; and the release naming both. */
function builtRelease() {
  const cell = new FakeZot();
  const shared = cell.blob("release/hub", Buffer.from("layer shared by both platforms"));
  const platform = (arch: string) => {
    const config = cell.blob("release/hub", Buffer.from(`{"architecture":"${arch}"}`));
    const layer = cell.blob("release/hub", Buffer.from(`layer of ${arch}`));
    const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config, layers: [shared, layer] }));
    cell.manifest("release/hub", sha(body), body, MANIFEST);
    return { digest: sha(body), size: body.length, mediaType: MANIFEST, platform: { architecture: arch, os: "linux" } };
  };
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: INDEX, manifests: [platform("amd64"), platform("arm64")] }));
  cell.manifest("release/hub", "build", index, INDEX);
  const chartConfig = cell.blob("release/charts/afk-cell", Buffer.from('{"name":"afk-cell"}'));
  const chartLayer = cell.blob("release/charts/afk-cell", Buffer.from("chart archive"));
  const chart = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config: { ...chartConfig, mediaType: "application/vnd.cncf.helm.config.v1+json" }, layers: [chartLayer] }));
  cell.manifest("release/charts/afk-cell", "0.1.26", chart, MANIFEST);
  const release = {
    commit: "a".repeat(40),
    cell: "example",
    images: [{ from: "release/hub", digest: sha(index), to: "afk/hub", tag: "abc1234" }],
    chart: { from: "release/charts/afk-cell", digest: sha(chart), to: "afk/charts/afk-cell", tag: "0.1.26" },
  };
  return { cell, release, shared };
}

const side = (name: string, namespace: string, context: string, kubeconfig: string) => sideOf(name, namespace, context, { KUBECONFIG: kubeconfig });

afterEach(() => {
  for (const sv of serving.splice(0)) sv.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("a helm target's release.from (AFK-2146)", () => {
  const product = { name: "afk", repos: [{ name: "afk-deploy" }] } as never;
  const hub: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "afk-example", credential: "openbao:delivery/x/clients/c/hub", health: null };
  const rehearsal = helmTargetSchema.parse({ ...hub, script: "deploy/hub/install.sh rehearsal", context: "afk-rehearsal", release: { from: "hub" } });

  it("names another helm target installing a hub, never itself, on deploy/hub/install.sh, and never with a Job", () => {
    expect(rehearsal.release).toEqual({ from: "hub" });
    expect(helmTargetSchema.safeParse({ ...rehearsal, release: { from: "Not A Name" } }).success).toBe(false);
    expect(helmTargetSchema.safeParse({ ...rehearsal, release: null }).success).toBe(true);
    expect(targetProblem(product, "rehearsal", rehearsal)).toBeNull();
    expect(targetProblem(product, "hub", { ...rehearsal, release: { from: "hub" } })).toMatch(/names hub itself/);
    expect(targetProblem(product, "rehearsal", { ...rehearsal, script: "deploy/cluster-base/install.sh" })).toMatch(/is for a hub's install \(deploy\/hub\/install.sh\)/);
    expect(targetProblem(product, "rehearsal", { ...rehearsal, job: { namespace: "afk-deliver-hub", serviceAccount: "afk-deliver-hub", like: "afk/afk-hub/afk" } })).toMatch(/drop job, or release/);

    const targets = [{ name: "hub", spec: hub }, { name: "base", spec: { ...hub, script: "deploy/cluster-base/install.sh" } }, { name: "tf", spec: { kind: "terraform-job", repo: "afk-deploy", directory: "t", context: "c", namespace: "n", credential: null, health: null } as never }];
    expect(releaseFromProblem("rehearsal", rehearsal, targets)).toBeNull();
    expect(releaseFromProblem("rehearsal", { ...rehearsal, release: { from: "nope" } }, targets)).toMatch(/no delivery target nope/);
    expect(releaseFromProblem("rehearsal", { ...rehearsal, release: { from: "base" } }, targets)).toMatch(/base runs deploy\/cluster-base\/install.sh, not deploy\/hub\/install.sh/);
    expect(releaseFromProblem("rehearsal", { ...rehearsal, release: { from: "tf" } }, targets)).toMatch(/tf is a terraform-job target/);
    expect(releaseFromProblem("rehearsal", { ...rehearsal, release: { from: "rehearsal" } }, targets)).toMatch(/itself/);
    expect(releaseFromProblem("hub", hub, targets)).toBeNull();
  });

  it("is a line of the card", () => {
    expect(describeTarget("rehearsal", rehearsal).join("\n")).toContain("its release copied from hub's cluster, from the Zot of the cell hub/release.json names");
    expect(describeTarget("hub", hub).join("\n")).not.toContain("release copied");
  });

  it("reads the release's cell as publish-release.py does, and refuses one outside the source's cluster", async () => {
    const inst = mkdtempSync(path.join(tmpdir(), "afk-release-inst-"));
    mkdirSync(path.join(inst, "hub"));
    mkdirSync(path.join(inst, "cells/example"), { recursive: true });
    writeFileSync(path.join(inst, "cells/example/cell.env"), 'CELL_NAME="example"   # the cell\nCELL_KUBE_CONTEXT=afk-example\n');
    expect(await releaseCell(path.join(inst, "hub"), "example", "afk-example", "hub")).toEqual({ name: "example", namespace: "afk-cell-example" });
    await expect(releaseCell(path.join(inst, "hub"), "example", "afk-other", "hub")).rejects.toThrow(/isn't in hub's cluster \(afk-other\)/);
    await expect(releaseCell(path.join(inst, "hub"), "../x", "afk-example", "hub")).rejects.toThrow(/isn't a cell's directory/);
    await expect(releaseCell(path.join(inst, "hub"), "globex", "afk-example", "hub")).rejects.toThrow(/no cells\/globex\/cell.env/);
  });

  it("refuses a release.json entry that isn't a release image", () => {
    const { release } = builtRelease();
    expect(releaseEntries(release)).toHaveLength(2);
    expect(() => releaseEntries({ images: [{ ...release.images[0], to: "other/hub" }] })).toThrow(/isn't a release image/);
    expect(() => releaseEntries({ images: [{ ...release.images[0], digest: "sha256:xxxxxxxx" }] })).toThrow(/isn't a release image/);
  });

  it("copies a signed entry's signature beside it, at cosign's tag for its digest (AFK-1874)", () => {
    const { release } = builtRelease();
    const sig = `sha256:${"9".repeat(64)}`;
    const [hub] = release.images;
    const entries = releaseEntries({ images: [{ ...hub, signature: sig }] });
    expect(entries).toEqual([
      { from: hub.from, digest: hub.digest, to: hub.to, tag: hub.tag },
      { from: hub.from, digest: sig, to: hub.to, tag: `sha256-${hub.digest.slice(7)}.sig` },
    ]);
    expect(() => releaseEntries({ images: [{ ...hub, signature: "sha256:short" }] })).toThrow(/signature that isn't a digest/);
  });

  it("reads each release.json as publish-release.py's release_entries.py does, refusals included (AFK-4181)", () => {
    const { release } = builtRelease();
    const [hub] = release.images;
    const sig = `sha256:${"9".repeat(64)}`;
    /** release_entries.entries on a release.json, run as publish-release.py runs it: its entries, or the words it refuses with. */
    const python = (rel: unknown): unknown => {
      const script = "import json, sys\nsys.path.insert(0, sys.argv[1])\nimport release_entries\ntry:\n    print(json.dumps(release_entries.entries(json.load(sys.stdin))))\nexcept ValueError as e:\n    print(json.dumps({'refused': str(e).split(': {')[0]}))";
      return JSON.parse(execFileSync("python3", ["-I", "-c", script, path.join(process.cwd(), "deploy/hub")], { cwd: tmpdir(), input: JSON.stringify(rel), encoding: "utf8" }));
    };
    const typescript = (rel: Parameters<typeof releaseEntries>[0]): unknown => {
      try {
        return releaseEntries(rel);
      } catch (e) {
        // Each side prints the entry after its words in its own JSON spacing, so the words alone are compared.
        return { refused: (e as Error).message.split(": {")[0] };
      }
    };
    const releases = [
      release,
      { ...release, chart: null },
      { images: [] },
      { images: [{ ...hub, signature: sig }], chart: { ...release.chart, signature: `sha256:${"8".repeat(64)}` } },
      { images: [{ ...hub, signature: null }] },
      { images: [{ ...hub, signature: "sha256:short" }] },
      { images: [{ ...hub, digest: "latest", signature: sig }] },
      { images: [{ ...hub, to: "other/hub" }] },
      { images: [{ ...hub, from: "products/x/hub" }] },
      { images: [{ ...hub, digest: "sha256:xxxxxxxx" }] },
      { images: [{ ...hub, tag: "-leading-dash" }] },
    ];
    for (const rel of releases) {
      const [py, ts] = [python(rel), typescript(rel as Parameters<typeof releaseEntries>[0])];
      expect(py, JSON.stringify(rel)).toEqual(ts);
    }
    // Each kind of answer is among them: entries with a signature's, and both refusals.
    expect(python(releases[3])).toContainEqual({ from: hub.from, digest: sig, to: hub.to, tag: `sha256-${hub.digest.slice(7)}.sig` });
    expect(JSON.stringify(python(releases[5]))).toMatch(/signature that isn't a digest/);
    expect(JSON.stringify(python(releases[7]))).toMatch(/isn't a release image/);
  });
});

describe("copyRelease (AFK-2146)", () => {
  it("copies an index, its platforms and the chart from the cell into the hub, by digest, skipping blobs the hub holds", async () => {
    const { cell, release, shared } = builtRelease();
    const hub = new FakeZot();
    // The hub holds a blob the release shares already, in the same repository.
    hub.blob("afk/hub", cell.blobs.get("release/hub")!.get(shared.digest)!);
    standIn(hub, cell);
    const k = fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-")));
    vi.stubEnv("AFK_KUBECTL", k.bin);
    const log: string[] = [];
    const copied = await copyRelease({ entries: releaseEntries(release), source: side("hub's cell example", "afk-cell-example", "afk-example", "/src/kubeconfig"), target: side("rehearsal's hub", "afk", "afk-rehearsal", "/dst/kubeconfig"), log: (l) => log.push(l) });
    expect(copied.map((e) => e.to)).toEqual(["afk/hub", "afk/charts/afk-cell"]);
    expect(hub.manifests.get("afk/hub")!.get("abc1234")!.body.toString()).toBe(cell.manifests.get("release/hub")!.get("build")!.body.toString());
    expect(sha(hub.manifests.get("afk/charts/afk-cell")!.get("0.1.26")!.body)).toBe(release.chart.digest);
    for (const [repo, from] of [["afk/hub", "release/hub"], ["afk/charts/afk-cell", "release/charts/afk-cell"]]) {
      for (const [d, data] of cell.blobs.get(from)!) expect(hub.blobs.get(repo)!.get(d)).toEqual(data);
    }
    // Seven blobs in the release, one held already: six uploads, none of the shared one.
    expect(hub.patches).toHaveLength(6);
    expect(log.join("\n")).toContain("✓ the copy fits");
    const calls = k.calls();
    expect(calls).toContain("/src/kubeconfig|--kubeconfig /src/kubeconfig --context afk-example -n afk-cell-example port-forward svc/zot :443");
    expect(calls).toContain("/dst/kubeconfig|--kubeconfig /dst/kubeconfig --context afk-rehearsal -n afk port-forward svc/zot :443");
    expect(calls.filter((c) => c.startsWith("/src/")).every((c) => !c.includes("/dst/"))).toBe(true);
  });

  it("copies nothing, and never reaches the cell, where the hub holds every digest at its tag", async () => {
    const { cell, release } = builtRelease();
    const hub = new FakeZot();
    standIn(hub, cell);
    const k = fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-")));
    vi.stubEnv("AFK_KUBECTL", k.bin);
    const entries = releaseEntries(release);
    await copyRelease({ entries, source: side("cell", "afk-cell-example", "a", "/src/k"), target: side("hub", "afk", "b", "/dst/k"), log: () => {} });
    const before = hub.patches.length;
    const log: string[] = [];
    expect(await copyRelease({ entries, source: side("cell", "afk-cell-example", "a", "/src/k"), target: side("hub", "afk", "b", "/dst/k"), log: (l) => log.push(l) })).toEqual([]);
    expect(hub.patches.length).toBe(before);
    expect(log.join("\n")).toMatch(/holds every digest the release names: nothing to copy/);
    expect(k.calls().filter((c) => c.includes("afk-cell-example"))).toHaveLength(1);
  });

  it("mounts a blob the hub holds in another of the release's repositories rather than copying it", async () => {
    const { cell, release, shared } = builtRelease();
    const hub = new FakeZot();
    hub.blob("afk/charts/afk-cell", cell.blobs.get("release/hub")!.get(shared.digest)!);
    standIn(hub, cell);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-"))).bin);
    await copyRelease({ entries: releaseEntries(release), source: side("cell", "afk-cell-example", "a", "/src/k"), target: side("hub", "afk", "b", "/dst/k"), log: () => {} });
    expect(hub.mounts).toEqual(["afk/charts/afk-cell->afk/hub"]);
    expect(hub.patches).toHaveLength(6);
  });

  it("resumes an upload from the registry's offset after a dropped stream", async () => {
    const { cell, release } = builtRelease();
    const hub = new FakeZot();
    standIn(hub, cell, { drop: true });
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-"))).bin);
    const log: string[] = [];
    await copyRelease({ entries: releaseEntries(release), source: side("cell", "afk-cell-example", "a", "/src/k"), target: side("hub", "afk", "b", "/dst/k"), log: (l) => log.push(l) });
    expect(log.join("\n")).toMatch(/socket hang up; resuming through a fresh port-forward/);
    expect(sha(hub.manifests.get("afk/hub")!.get("abc1234")!.body)).toBe(release.images[0].digest);
  });

  it("waits out the hub's gate answering 502 before Zot listens behind it, and copies only once Zot answers", async () => {
    const { cell, release } = builtRelease();
    const hub = new FakeZot();
    standIn(hub, cell, { gate: 2 });
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-"))).bin);
    const gets = vi.mocked(deps.fetch).mock.calls;
    await copyRelease({ entries: releaseEntries(release), source: side("cell", "afk-cell-example", "a", "/src/k"), target: side("hub", "afk", "b", "/dst/k"), log: () => {} });
    const hubCalls = gets.filter(([url]) => Number(new URL(url).port) === HUB_PORT).map(([url, init]) => `${init.method} ${new URL(url).pathname}`);
    // Two 502s from the gate, then Zot's 200, before anything else reaches the hub.
    expect(hubCalls.slice(0, 3)).toEqual(["GET /v2/", "GET /v2/", "GET /v2/"]);
    expect(hubCalls[3]).not.toBe("GET /v2/");
    expect(sha(hub.manifests.get("afk/hub")!.get("abc1234")!.body)).toBe(release.images[0].digest);
  }, 15_000);

  it("refuses a copy that won't fit on the hub's Zot, and a digest the cell doesn't hold, before uploading anything", async () => {
    const { cell, release } = builtRelease();
    const hub = new FakeZot();
    standIn(hub, cell, { availableBytes: 2 ** 31 });
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-"))).bin);
    const o = { source: side("cell", "afk-cell-example", "a", "/src/k"), target: side("hub", "afk", "b", "/dst/k"), log: () => {} };
    await expect(copyRelease({ ...o, entries: releaseEntries(release) })).rejects.toThrow(/won't fit/);
    const missing = { ...release.images[0], digest: `sha256:${"0".repeat(64)}` };
    await expect(copyRelease({ ...o, entries: [missing] })).rejects.toThrow(/cell's Zot doesn't hold release\/hub@sha256:000000000000/);
    expect(hub.patches).toEqual([]);
  });
});

/** Whether a process is still there. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Until `ok` holds, every 50 ms for up to `ms`. */
async function until(ok: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) throw new Error("it never came");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("the copy off the server's thread (AFK-9501)", { timeout: 30_000 }, () => {
  const sides = (kube: string) => ({ source: side("hub's cell example", "afk-cell-example", "afk-example", `${kube}/src`), target: side("rehearsal's hub", "afk", "afk-rehearsal", `${kube}/dst`) });

  it("runs the hub image's bundle beside the server, the repo's script through tsx elsewhere, and nothing in-process where neither is", () => {
    const dir = mkdtempSync(path.join(sandbox.home, "cwd-"));
    expect(() => copyDeps.command(dir)).toThrow(/no release copy to run: neither seed\/release-copy.mjs nor scripts\/release-copy.mts/);
    mkdirSync(path.join(dir, "scripts"));
    writeFileSync(path.join(dir, "scripts/release-copy.mts"), "");
    expect(copyDeps.command(dir)).toEqual({ command: process.execPath, args: ["--max-old-space-size=128", "--import", "tsx", path.join(dir, "scripts/release-copy.mts")] });
    mkdirSync(path.join(dir, "seed"));
    writeFileSync(path.join(dir, "seed/release-copy.mjs"), "");
    expect(copyDeps.command(dir)).toEqual({ command: process.execPath, args: ["--max-old-space-size=128", path.join(dir, "seed/release-copy.mjs")] });
  });

  it("hands back the copy's refusal, as the copy said it", async () => {
    const { cell, release } = builtRelease();
    const k = fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-")));
    vi.stubEnv("AFK_KUBECTL", k.bin);
    await serveZots(new FakeZot(), cell, k, { availableBytes: 2 ** 31 });
    // The copy runs in a process of its own: a fetch of this one would change the refusal.
    vi.spyOn(deps, "fetch").mockImplementation(async () => {
      throw new Error("the server's own process reached a Zot");
    });
    await expect(copyOffThread({ entries: releaseEntries(release), ...sides("/k"), log: () => {} })).rejects.toThrow(/the release's copy needs 0\.0 GiB of new blobs and rehearsal's hub's Zot has 2\.0 GiB free, less a 2\.0 GiB margin: it won't fit/);
  });

  it("leaves no port-forward behind where the copy is ended mid-upload", async () => {
    const { cell, release } = builtRelease();
    const k = fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-")));
    vi.stubEnv("AFK_KUBECTL", k.bin);
    await serveZots(new FakeZot(), cell, k, { hold: "PATCH" });
    const copying = copyOffThread({ entries: releaseEntries(release), ...sides("/k"), log: () => {} });
    const failed = copying.catch((e: Error) => e);
    // Both Zots are reached, and the first upload hangs.
    await until(() => k.forwards().some((f) => f.args.includes("afk-cell-example")));
    const [first] = k.forwards();
    process.kill(first.parent, "SIGTERM");
    expect(String(await failed)).toMatch(/the release copy's process ended (143|SIGTERM) without finishing/);
    await until(() => k.forwards().every((f) => !alive(f.pid)));
  });

  it("closes its port-forwards and exits once the server's end of its stdin closes", async () => {
    const { cell, release } = builtRelease();
    const k = fakeKubectl(mkdtempSync(path.join(sandbox.home, "kube-")));
    await serveZots(new FakeZot(), cell, k, { hold: "PATCH" });
    const { command, args } = copyDeps.command();
    const child = spawn(command, args, { env: { ...process.env, AFK_KUBECTL: k.bin }, stdio: ["pipe", "pipe", "inherit"] });
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    child.stdin.write(`${JSON.stringify({ entries: releaseEntries(release), ...sides("/k") })}\n`);
    await until(() => k.forwards().some((f) => f.args.includes("afk-cell-example")));
    child.stdin.end();
    expect(await exited).toBe(1);
    await until(() => k.forwards().every((f) => !alive(f.pid)));
  });
});

/**
 * The bound of every case here, each of which forks git, a take-down about fifteen times: the world's commit and bare repo, and a
 * clone for each context evaluate and confirm read (AFK-5827, AFK-7554). The lander's check pods stall spawns at times:
 * AFK-7554's sighting was a `suite` throttled in 38% of its periods, where the take-down cases timed out at 15 s. With a
 * `git` first on PATH that sleeps 1.2 s, both take-down cases timed out at 15 s on main, and took 18.5 s under this
 * bound; the first install took 13.6 s and the other cases 11.2 s at most.
 */
const SPAWN_HEAVY_BOUND = 30_000;

describe("a delivery to a target with release.from (AFK-2146)", { timeout: SPAWN_HEAVY_BOUND }, () => {
  /**
   * An install script whose diff prints, until it has applied, a ConfigMap in
   * a namespace that isn't there, so the change set has a line to carry, and
   * where it takes the target down (AFK-5452), `### afk-down`. Its apply
   * leaves nothing to change.
   */
  const installing = (down: boolean) => (state: string) => `#!/bin/sh
echo "script|$AFK_DELIVERY_MODE\${AFK_RELEASE_AFTER:+|after}" >> "${state}/calls"
if [ "$AFK_DELIVERY_MODE" = diff ]; then
  [ -f "${state}/applied" ] || printf '### afk-manifest client\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: door\n  namespace: going\n'
  ${down ? 'echo "### afk-down"' : ":"}
fi
[ "$AFK_DELIVERY_MODE" = apply ] && touch "${state}/applied"
exit 0
`;

  /** afk-deploy with hub and rehearsal hub directories, a cell's env, and an install script that records its calls and environment. */
  async function world(o: { script?: (state: string) => string; health?: string } = {}) {
    const p = await db.createProduct(`rehearsal ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "afk-deploy");
    const state = mkdtempSync(path.join(sandbox.home, "state-"));
    const { cell, release } = builtRelease();
    mkdirSync(path.join(repo.localPath, "deploy/hub"), { recursive: true });
    mkdirSync(path.join(repo.localPath, "rehearsal"), { recursive: true });
    mkdirSync(path.join(repo.localPath, "cells/example"), { recursive: true });
    git(repo.localPath, "init", "-q", "-b", "main");
    writeFileSync(path.join(repo.localPath, "rehearsal/release.json"), JSON.stringify(release));
    writeFileSync(path.join(repo.localPath, "cells/example/cell.env"), "CELL_NAME=example\nCELL_KUBE_CONTEXT=afk-example\n");
    writeFileSync(
      path.join(repo.localPath, "deploy/hub/install.sh"),
      o.script?.(state) ??
        `#!/bin/sh
echo "script|$AFK_DELIVERY_MODE\${AFK_RELEASE_AFTER:+|after}" >> "${state}/calls"
env > "${state}/env-$AFK_DELIVERY_MODE"
[ -n "$AFK_RELEASE_AFTER" ] && rm -f "${state}/kube/no-zot"
[ "$AFK_DELIVERY_MODE" = diff ] && echo "### afk-publish afk/hub:abc1234 ${release.images[0].digest} -"
exit 0
`,
      { mode: 0o755 },
    );
    git(repo.localPath, "add", ".");
    git(repo.localPath, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "hubs");
    const version = git(repo.localPath, "rev-parse", "HEAD");
    const product = (await db.getProduct(p.id))!;
    await prepareBare(bareRepoPath(product.slug, "afk-deploy"), repo.localPath);
    const cred = (who: string) => {
      const f = path.join(state, `${who}.json`);
      writeFileSync(f, JSON.stringify({ kubeconfig: `apiVersion: v1\nkind: Config\n# ${who}\n` }));
      return f;
    };
    await db.putDeliveryTarget(product.id, "hub", { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "afk-example", credential: cred("source"), health: null });
    const target = await db.putDeliveryTarget(product.id, "rehearsal", {
      kind: "helm",
      repo: "afk-deploy",
      script: "deploy/hub/install.sh rehearsal",
      context: "afk-rehearsal",
      credential: cred("target"),
      health: o.health ?? null,
      release: { from: "hub" },
    });
    const k = fakeKubectl(path.join(state, "kube"));
    vi.stubEnv("AFK_KUBECTL", k.bin);
    const hub = new FakeZot();
    hub.journal = path.join(state, "calls");
    await serveZots(hub, cell, k);
    // The copy runs in a process of its own: nothing of this one reads a blob or a manifest for it.
    vi.spyOn(deps, "fetch").mockImplementation(async () => {
      throw new Error("the server's own process reached a Zot");
    });
    return { product, target, version, state, hub, k };
  }

  it("names the source in evaluate's change set beside the images to publish", async () => {
    const w = await world();
    const ctx = await contextFor(w.product, w.target, w.version, []);
    const { items } = await helmTarget.evaluate(ctx);
    expect(items[0]).toMatchObject({ adapter: "image", what: "afk/hub:abc1234", where: "the hub's Zot" });
    expect(items[1]).toEqual({ adapter: "image", what: "afk's release, by the digests hub/release.json names", where: "the hub's Zot", from: null, to: "copied by afk from the release's cell in hub's cluster, before the script" });
    expect(readFileSync(path.join(w.state, "env-diff"), "utf8")).toContain("AFK_RELEASE_FROM=hub");
  });

  it("copies the release before the script applies, and the source's kubeconfig never reaches the script", async () => {
    const w = await world();
    const log: string[] = [];
    const ctx = await contextFor(w.product, w.target, w.version, log, "deadbeef-0000");
    await helmTarget.execute(ctx, { items: [{ adapter: "image", what: "afk/hub:abc1234", where: "the hub's Zot", from: null, to: "x" }], pins: {} });
    // The hub's Zot took the release, chart and image tags last, and only then did the script run.
    expect(readFileSync(path.join(w.state, "calls"), "utf8").trim().split("\n").filter((l) => !l.includes("sha256:"))).toEqual(["zot|put afk/hub:abc1234", "zot|put afk/charts/afk-cell:0.1.26", "script|apply"]);
    const calls = w.k.calls();
    const cellForward = calls.find((c) => c.includes("-n afk-cell-example port-forward svc/zot"))!;
    const hubForward = calls.find((c) => c.includes("-n afk port-forward svc/zot :443"))!;
    const sourceConfig = cellForward.split("|")[0];
    const targetConfig = hubForward.split("|")[0];
    // Each forward is under its own target's context and kubeconfig, written from its own credential.
    expect(cellForward).toContain(`--kubeconfig ${sourceConfig} --context afk-example`);
    expect(hubForward).toContain(`--kubeconfig ${targetConfig} --context afk-rehearsal`);
    expect(sourceConfig).not.toBe(targetConfig);
    // The script ran as the target alone, told where the release came from.
    const env = readFileSync(path.join(w.state, "env-apply"), "utf8");
    expect(env).toContain(`KUBECONFIG=${targetConfig}`);
    expect(env).toContain("AFK_RELEASE_FROM=hub");
    expect(env).not.toContain(path.dirname(sourceConfig));
    expect(env).not.toContain("source.json");
    expect(log.join("\n")).toMatch(/✓ copied 2 of the release's 2 from hub's cell example's Zot/);
    // The copy ran in a process of its own, at a lower priority its port-forwards inherit (AFK-9501).
    const forwards = w.k.forwards();
    expect(forwards.length).toBeGreaterThanOrEqual(3);
    for (const f of forwards) {
      expect(f.parent).not.toBe(process.pid);
      expect(f.nice).toBe(Math.min(19, getPriority(process.pid) + 10));
    }
    expect(new Set(forwards.map((f) => f.parent)).size).toBe(1);
  });

  it("on a hub's first install, installs once without the release, waits for its Zot, then copies and installs again", async () => {
    const w = await world();
    writeFileSync(path.join(w.state, "kube", "no-zot"), "");
    const log: string[] = [];
    const ctx = await contextFor(w.product, w.target, w.version, log, "deadbeef-0001");
    await helmTarget.execute(ctx, { items: [{ adapter: "image", what: "afk/hub:abc1234", where: "the hub's Zot", from: null, to: "x" }], pins: {} });
    // The chart brings the Zot; only then is the release copied into it, and the script run as any later delivery runs it.
    expect(readFileSync(path.join(w.state, "calls"), "utf8").trim().split("\n").filter((l) => !l.includes("sha256:"))).toEqual([
      "script|apply|after",
      "zot|put afk/hub:abc1234",
      "zot|put afk/charts/afk-cell:0.1.26",
      "script|apply",
    ]);
    expect(w.k.calls().some((c) => c.includes("-n afk rollout status deployment/zot"))).toBe(true);
    expect(log.join("\n")).toMatch(/the hub's Zot isn't installed yet/);
  });
  const POLICY = {
    opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as never,
    getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: rehearsal by do\n```\n" }) as never,
  };
  const DO = { sessionId: "sess-do", job: "do" };

  /** A server on a port of its own, answering every GET with `code`. */
  async function answering(code: number) {
    const server = createServer((_req, res) => {
      res.statusCode = code;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`, close: () => server.close() };
  }

  // Step 1 leaves the hub's Zot Service where it was; step 2 finds it gone. Port 1 refuses, as a door that has gone does.
  for (const [step, zot] of [
    ["1", "present"],
    ["2", "absent"],
  ] as const) {
    it(`delivers take-down step ${step}, its Zot ${zot} (AFK-5452): one apply, nothing copied, no first install, nothing answering at the health URL`, async () => {
      const w = await world({ script: installing(true), health: "http://127.0.0.1:1/health" });
      if (zot === "absent") writeFileSync(path.join(w.state, "kube", "no-zot"), "");
      const d = await evaluateDelivery(w.product, "rehearsal", w.version, DO, POLICY);
      expect(d.pins).toEqual({ down: "1" });
      expect(d.changes).toEqual([{ adapter: "workload", what: "ConfigMap/door", where: "going", from: null, to: "new" }]);
      const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: `the rehearsal hub's take-down, step ${step}` }, DO, undefined, { world: POLICY });
      expect(out.state).toBe("delivered");
      const calls = readFileSync(path.join(w.state, "calls"), "utf8").trim().split("\n");
      expect(calls.filter((c) => c.startsWith("script|apply"))).toEqual(["script|apply"]);
      expect(calls.some((c) => c.startsWith("zot|"))).toBe(false);
      expect(w.hub.manifests.size).toBe(0);
      const kube = w.k.calls();
      expect(kube.some((c) => c.includes("port-forward"))).toBe(false);
      expect(kube.some((c) => c.includes("rollout status deployment/zot"))).toBe(false);
      const record = (await db.listDeliveries(w.product.id)).find((x) => x.id === d.id)!;
      expect(record.state).toBe("delivered");
      expect(record.output).toMatch(/http:\/\/127\.0\.0\.1:1\/health no longer answers a success \(it answered nothing\), as a take-down leaves it/);
    });
  }

  it("still waits for a success at the health URL where the version declares no take-down", async () => {
    const up = await answering(200);
    try {
      const w = await world({ script: installing(false), health: up.url });
      writeFileSync(path.join(w.state, "applied"), "");
      const log: string[] = [];
      await helmTarget.verify(await contextFor(w.product, w.target, w.version, log, "deadbeef-0002"), { items: [], pins: {} });
      expect(log.join("\n")).toContain(`${up.url} answered 200`);
    } finally {
      up.close();
    }
  });

  it("fails the take-down's wait while the health URL still answers a success, and passes on an error's status", async () => {
    const up = await answering(200);
    const gone = await answering(503);
    try {
      await expect(waitDown(up.url, { ms: 300, every: 50 })).rejects.toThrow(/still answered a success after 300 ms, where the take-down had taken its door down/);
      expect(await waitDown(gone.url, { ms: 300, every: 50 })).toBe("503");
      expect(await waitDown("http://127.0.0.1:1/health", { ms: 300, every: 50 })).toBe("nothing");
    } finally {
      up.close();
      gone.close();
    }
  });
});
