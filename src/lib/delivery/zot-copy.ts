import { type ChildProcess, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { createHash, type Hash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { responseOf } from "../ca-fetch";

/**
 * The copy of a release's images and chart from one Zot to another, by
 * digest (AFK-2146): what `copyRelease` in release-copy.ts runs, in a child
 * process of its own (scripts/release-copy.mts, AFK-9501), so no byte of it
 * passes through the server's thread. It imports nothing of afk's store or
 * delivery modules, so that child's bundle is this file and Node alone.
 *
 * Each Zot is reached through a `kubectl port-forward` to its svc/zot
 * under its own target's kubeconfig, the source's cell as the source
 * target, the target's hub Zot (namespace afk) as the target, so no script
 * ever holds both credentials.
 *
 * As deploy/cell/zot-copy.py does, and for its reasons: neither Zot's push
 * side is routed, and a hub's Zot pushes anonymously to whoever reaches its
 * port, which only the cluster's API lets anyone do (templates/zot.yaml),
 * so the copy carries no registry credential. The port-forward's TLS is the
 * hub's own certificate for the zot hostname, met here at 127.0.0.1, so it
 * isn't verified: the tunnel is the cluster API's, which is. A port-forward
 * drops long streams, so a blob is read in ranges and pushed as a chunked
 * OCI upload, at most CHUNK in memory, resumed from the registry's own
 * offset after a fresh port-forward. Each manifest is checked against its
 * digest as read, each blob's bytes are hashed as they pass and its
 * digest read back once pushed, and each entry's tag is read back at its
 * digest.
 */

/** One image or chart the release names, as hub/release.json gives it (deploy/hub/publish-release.py). */
export interface ReleaseEntry {
  from: string;
  digest: string;
  to: string;
  tag: string;
  /** Its cosign signature's manifest, where the release is signed (AFK-1874): copied as an entry of its own. */
  signature?: string;
}

export const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** How large a range one request carries: zot-copy.py's, which a port-forward carries whole, pinned equal by zot-copy.test.ts. */
export const CHUNK = 16 << 20;
/**
 * Room left on the hub's Zot for uploads in flight and what Zot writes
 * beside the blobs: publish-release.py's `MARGIN`, which a release's
 * publishing leaves on the same disk, pinned equal by zot-copy.test.ts
 * (AFK-8998). A copy that wouldn't leave it refuses in words naming it.
 */
export const MARGIN = 2 ** 31;
const MANIFEST_MAX = 4 << 20;
export const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.cncf.helm.config.v1+json",
].join(",");

/** A fetch whose reply is held to `max` bytes, as one range or one manifest is. */
type ZotFetch = (url: string, init: { method: string; headers?: Record<string, string>; body?: Uint8Array; max?: number }) => Promise<Response>;

/**
 * Node's fetch can't skip a certificate's check without undici, so this is
 * https (or the disk sidecar's http) by hand, refusing a reply past `max`.
 */
const zotFetch: ZotFetch = (url, init) =>
  new Promise<Response>((resolve, reject) => {
    const u = new URL(url);
    const max = init.max ?? MANIFEST_MAX;
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(
      u,
      { method: init.method, headers: init.headers, ...(u.protocol === "https:" ? { rejectUnauthorized: false } : {}), timeout: 120_000 },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > max) return req.destroy(new Error(`${init.method} ${u.pathname} answered more than ${max} bytes`));
          chunks.push(c);
        });
        res.on("end", () => {
          try {
            const r = responseOf(res.statusCode ?? 500, Buffer.concat(chunks));
            const headers = new Headers();
            for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
            resolve(new Response(r.body, { status: r.status, headers }));
          } catch (e) {
            reject(e);
          }
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${init.method} ${u.pathname} timed out`)));
    req.on("error", reject);
    if (init.body) req.write(init.body);
    req.end();
  });

/** What the copy reaches Zot by; a test stands it in. */
export const deps: { fetch: ZotFetch } = { fetch: zotFetch };

/** A refusal the copy doesn't retry: a reply that says something is wrong rather than a dropped stream. */
export class Refused extends Error {}

/** One side of the copy: a Zot in a target's cluster, reached as that target. */
export interface Side {
  /** What the log calls it: `hub's cell devsquad`, `rehearsal's hub`. */
  name: string;
  /** The namespace its svc/zot is in: afk for a hub's, afk-cell-<name> for a cell's. */
  namespace: string;
  /** kubectl's arguments that reach its cluster: its kubeconfig where it has one, and its context. */
  kube: string[];
  env: Record<string, string>;
}

/** A side as `kubeAs` hands it over. */
export const sideOf = (name: string, namespace: string, context: string, env: Record<string, string>): Side => ({
  name,
  namespace,
  kube: [...(env.KUBECONFIG ? ["--kubeconfig", env.KUBECONFIG] : []), "--context", context],
  env,
});

/** The port-forwards open now, so the copy's process closes each before it exits (`closeForwards`). */
const forwards = new Set<ChildProcess>();

/** Every port-forward still open, closed: what the copy's process runs as it ends, however it ends. */
export function closeForwards(): void {
  for (const child of forwards) if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
  forwards.clear();
}

/**
 * A `kubectl port-forward` to a Service in the side's namespace, on a port
 * kubectl picks, held until closed. kubectl is `AFK_KUBECTL` where set, as
 * `tool` in exec.ts reads it, in this process's environment, which the
 * server starts the copy's process with (`commandEnv`).
 */
async function portForward(side: Side, service: string, port: number): Promise<{ port: number; close: () => void }> {
  const env = { ...process.env, ...side.env };
  const child: ChildProcess = spawn(/*turbopackIgnore: true*/ process.env.AFK_KUBECTL ?? "kubectl", [...side.kube, "-n", side.namespace, "port-forward", `svc/${service}`, `:${port}`], { cwd: tmpdir(), env, stdio: ["ignore", "pipe", "pipe"] });
  forwards.add(child);
  child.on("exit", () => forwards.delete(child));
  const close = () => {
    forwards.delete(child);
    if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
  };
  try {
    const local = await new Promise<number>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error(`no port-forward to ${side.name}'s svc/${service} after 30s`)), 30_000);
      const read = (c: Buffer) => {
        out += c.toString();
        const m = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      };
      child.stdout!.on("data", read);
      child.stderr!.on("data", (c: Buffer) => (out += c.toString()));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`the port-forward to ${side.name}'s svc/${service} exited ${code}: ${out.trim().slice(-500)}`));
      });
    });
    return { port: local, close };
  } catch (e) {
    close();
    throw e;
  }
}

const pathOf = (location: string) => (/^https?:\/\//.test(location) ? location.replace(/^https?:\/\/[^/]+/, "") : location);

/** A hub's Zot through a port-forward that is opened again whenever a request drops: the copy's, and the release-image scan's reader (AFK-12416). */
export class Zot {
  private fwd: { port: number; close: () => void } | null = null;
  constructor(
    readonly side: Side,
    private readonly log: (line: string) => void,
  ) {}

  async up(): Promise<void> {
    this.down();
    this.fwd = await portForward(this.side, "zot", 443);
    for (let i = 0; ; i++) {
      try {
        // A hub's gate answers 502 until Zot listens behind it: only an answer below 500 is Zot (AFK-8519).
        const r = await this.raw("GET", "/v2/");
        if (r.status < 500) return;
        throw new Error(`GET /v2/ answered ${r.status}`);
      } catch (e) {
        if (i >= 29) throw new Error(`${this.side.name}'s Zot doesn't answer through its port-forward: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  down(): void {
    this.fwd?.close();
    this.fwd = null;
  }

  /** Whether a port-forward is open to it now. */
  get reached(): boolean {
    return this.fwd !== null;
  }

  raw(method: string, p: string, headers: Record<string, string> = {}, body?: Uint8Array, max?: number): Promise<Response> {
    if (!this.fwd) throw new Error(`${this.side.name}'s Zot isn't reached yet`);
    return deps.fetch(`https://127.0.0.1:${this.fwd.port}${p}`, { method, headers, body, max });
  }

  /** `fn` again after a fresh port-forward, where a request dropped; a refusal is thrown at once. */
  async retry<T>(what: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof Refused || attempt >= 20) throw e;
        this.log(`  ${what} on ${this.side.name}'s Zot: ${(e as Error).message}; again through a fresh port-forward`);
        await this.up();
      }
    }
  }

  /** A request, retried; its reply read whole. */
  req(what: string, method: string, p: string, headers: Record<string, string> = {}, body?: Uint8Array, max?: number): Promise<{ status: number; headers: Headers; body: Buffer }> {
    return this.retry(what, async () => {
      const r = await this.raw(method, p, headers, body, max);
      return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
    });
  }
}

interface Manifest {
  mediaType?: string;
  manifests?: { digest: string; size?: number }[];
  config?: { digest: string; size: number };
  layers?: { digest: string; size: number }[];
}

/** One entry's manifests, children before the one that names them, and the blobs they name. */
export interface Plan {
  entry: ReleaseEntry;
  manifests: { digest: string; body: Buffer; type: string }[];
  blobs: Map<string, number>;
}

const sha256 = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/** A manifest of the source's, by digest, checked against it. */
async function manifestOf(src: Zot, repo: string, digest: string): Promise<{ body: Buffer; type: string }> {
  const r = await src.req(`manifest ${digest.slice(0, 19)}`, "GET", `/v2/${repo}/manifests/${digest}`, { Accept: ACCEPT });
  if (r.status !== 200) throw new Refused(`${src.side.name}'s Zot doesn't hold ${repo}@${digest.slice(0, 19)}, which the release names (it answered ${r.status})`);
  if (sha256(r.body) !== digest) throw new Refused(`${src.side.name}'s Zot answered ${repo}@${digest.slice(0, 19)} with a manifest of another digest`);
  const type = r.headers.get("content-type") ?? (JSON.parse(r.body.toString()) as Manifest).mediaType ?? "application/vnd.oci.image.manifest.v1+json";
  return { body: r.body, type };
}

export async function planOf(src: Zot, entry: ReleaseEntry): Promise<Plan> {
  const plan: Plan = { entry, manifests: [], blobs: new Map() };
  const walk = async (digest: string, depth: number): Promise<void> => {
    if (depth > 4) throw new Refused(`${entry.to}@${entry.digest.slice(0, 19)} nests indexes deeper than a release does`);
    const m = await manifestOf(src, entry.from, digest);
    const parsed = JSON.parse(m.body.toString()) as Manifest;
    for (const child of parsed.manifests ?? []) await walk(child.digest, depth + 1);
    for (const b of [...(parsed.config ? [parsed.config] : []), ...(parsed.layers ?? [])]) {
      if (!DIGEST.test(b.digest) || !Number.isSafeInteger(b.size) || b.size < 0) throw new Refused(`${entry.to}@${digest.slice(0, 19)} names a blob that isn't one: ${JSON.stringify(b)}`);
      plan.blobs.set(b.digest, b.size);
    }
    if (!plan.manifests.some((x) => x.digest === digest)) plan.manifests.push({ digest, ...m });
  };
  await walk(entry.digest, 0);
  return plan;
}

const holds = async (dst: Zot, repo: string, digest: string) => (await dst.req(`head ${digest.slice(0, 19)}`, "HEAD", `/v2/${repo}/blobs/${digest}`)).status === 200;

/** The digest a tag reads at in the target's Zot, or null. */
async function tagged(dst: Zot, repo: string, tag: string): Promise<string | null> {
  const r = await dst.req(`head ${repo}:${tag}`, "HEAD", `/v2/${repo}/manifests/${tag}`, { Accept: ACCEPT });
  return r.status === 200 ? r.headers.get("docker-content-digest") : null;
}

/**
 * Whether the copy fits, from what Zot's disk sidecar says of its volume
 * (templates/zot.yaml), less publish-release.py's margin; said where the
 * sidecar doesn't answer. The chart's grow of zot-data comes later, in the
 * script, so only what is free now counts.
 */
async function fits(target: Side, need: number, log: (line: string) => void): Promise<void> {
  const gb = (n: number) => `${(n / 2 ** 30).toFixed(1)} GiB`;
  let d: { availableBytes?: unknown } | null = null;
  let fwd: { port: number; close: () => void } | null = null;
  try {
    fwd = await portForward(target, "zot-disk", 5001);
    for (let i = 0; i < 15 && !d; i++) {
      try {
        const r = await deps.fetch(`http://127.0.0.1:${fwd.port}/`, { method: "GET" });
        d = r.status === 200 ? ((await r.json()) as { availableBytes?: unknown }) : null;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  } catch {
    d = null;
  } finally {
    fwd?.close();
  }
  if (!d || typeof d.availableBytes !== "number") {
    log(`! the copy's ${gb(need)} isn't weighed against the free space on ${target.name}'s Zot: its disk sidecar doesn't answer`);
    return;
  }
  if (need > d.availableBytes - MARGIN) {
    throw new Refused(`the release's copy needs ${gb(need)} of new blobs and ${target.name}'s Zot has ${gb(d.availableBytes)} free, less a ${gb(MARGIN)} margin: it won't fit. Make room first (zot.storage, zot.keepReleases)`);
  }
  log(`✓ the copy fits: ${gb(need)} of new blobs, ${gb(d.availableBytes)} free`);
}

/**
 * One blob into `repo`: mounted from another of the release's repositories
 * where the target holds it there, else read in ranges and pushed as a
 * chunked upload, resumed from the registry's offset where a request drops.
 */
async function copyBlob(src: Zot, dst: Zot, srcRepo: string, repo: string, digest: string, size: number, others: string[], log: (line: string) => void): Promise<number> {
  if (await holds(dst, repo, digest)) return 0;
  let mountFrom: string | null = null;
  for (const o of others) if (o !== repo && (await holds(dst, o, digest))) mountFrom = o;
  const start = async (): Promise<string | null> => {
    const q = mountFrom ? `?mount=${digest}&from=${mountFrom}` : "";
    const r = await dst.req("start upload", "POST", `/v2/${repo}/blobs/uploads/${q}`, { "Content-Length": "0" });
    if (r.status === 201 && mountFrom) return null;
    const loc = r.headers.get("location");
    if (r.status !== 202 || !loc) throw new Refused(`${dst.side.name}'s Zot refused an upload to ${repo} (${r.status}): ${r.body.toString().slice(0, 300)}`);
    return pathOf(loc);
  };
  const first = await start();
  if (first === null) {
    log(`  ${digest.slice(0, 19)} mounted from ${mountFrom}`);
    return 0;
  }
  // A blob copied whole from here on: no mount.
  mountFrom = null;
  let loc: string = first;
  let hash: Hash = createHash("sha256");
  let offset = 0;
  while (offset < size) {
    const end = Math.min(offset + CHUNK, size) - 1;
    const r = await src.req(`get ${digest.slice(0, 19)} at ${offset}`, "GET", `/v2/${srcRepo}/blobs/${digest}`, { Range: `bytes=${offset}-${end}` }, undefined, CHUNK + 1);
    if (r.status !== 206 && !(r.status === 200 && offset === 0 && r.body.length === size)) {
      throw new Refused(`${src.side.name}'s Zot answered ${r.status} to a range of ${digest.slice(0, 19)}`);
    }
    const data = r.body;
    if (data.length !== end - offset + 1) throw new Refused(`${src.side.name}'s Zot answered ${data.length} bytes for ${end - offset + 1} of ${digest.slice(0, 19)}`);
    const acked = hash.copy();
    try {
      const at = loc;
      const p = await dst.raw("PATCH", at, { "Content-Type": "application/octet-stream", "Content-Range": `${offset}-${end}`, "Content-Length": String(data.length) }, data);
      if (p.status !== 202) throw new Refused(`${dst.side.name}'s Zot refused ${digest.slice(0, 19)} at ${offset} (${p.status}): ${(await p.text()).slice(0, 300)}`);
      loc = pathOf(p.headers.get("location") ?? at);
      hash.update(data);
      offset = end + 1;
    } catch (e) {
      if (e instanceof Refused) throw e;
      log(`  ${digest.slice(0, 19)} at ${offset}: ${(e as Error).message}; resuming through a fresh port-forward`);
      await dst.up();
      const at = loc;
      const s = await dst.req("upload status", "GET", at);
      // Zot says "0-0" of an upload holding nothing yet, as zot-copy.py reads it.
      const range = s.status === 204 ? /^(?:bytes=)?0-(\d+)$/.exec(s.headers.get("range") ?? "") : null;
      const now = range && range[0].replace(/^bytes=/, "") !== "0-0" ? Number(range[1]) + 1 : 0;
      if (s.status === 204 && now >= offset && now <= end + 1) {
        // What of this range the registry kept counts as sent.
        hash = acked;
        hash.update(data.subarray(0, now - offset));
        loc = pathOf(s.headers.get("location") ?? at);
        offset = now;
      } else {
        // Its offset says nothing this hash can follow: the blob starts again in a new upload.
        hash = createHash("sha256");
        offset = 0;
        loc = (await start()) ?? at;
      }
    }
  }
  if (`sha256:${hash.digest("hex")}` !== digest) throw new Refused(`${digest.slice(0, 19)} read from ${src.side.name}'s Zot hashes to another digest`);
  const at = loc;
  const done = await dst.req("finish upload", "PUT", `${at}${at.includes("?") ? "&" : "?"}digest=${digest}`, { "Content-Length": "0" });
  if (done.status !== 201 && !(await holds(dst, repo, digest))) throw new Refused(`${dst.side.name}'s Zot refused to finish ${digest.slice(0, 19)} (${done.status}): ${done.body.toString().slice(0, 300)}`);
  const back = await dst.req(`head ${digest.slice(0, 19)}`, "HEAD", `/v2/${repo}/blobs/${digest}`);
  const length = Number(back.headers.get("content-length") ?? "-1");
  if (back.status !== 200 || (length >= 0 && length !== size)) throw new Refused(`${dst.side.name}'s Zot doesn't read ${repo}@${digest.slice(0, 19)} back at ${size} bytes`);
  log(`  ${digest.slice(0, 19)} ${size >> 20} MB copied`);
  return size;
}

/**
 * Copy each entry the target's Zot doesn't hold at its tag from the
 * source's Zot, by digest, and read each tag back. Returns the entries
 * it copied.
 */
export async function copyRelease(o: { entries: ReleaseEntry[]; source: Side; target: Side; log: (line: string) => void }): Promise<ReleaseEntry[]> {
  const { entries, log } = o;
  const dst = new Zot(o.target, log);
  const src = new Zot(o.source, log);
  try {
    await dst.up();
    const todo: ReleaseEntry[] = [];
    for (const e of entries) if ((await tagged(dst, e.to, e.tag)) !== e.digest) todo.push(e);
    if (!todo.length) {
      log(`${o.target.name}'s Zot holds every digest the release names: nothing to copy from ${o.source.name}`);
      return [];
    }
    await src.up();
    const plans: Plan[] = [];
    for (const e of todo) plans.push(await planOf(src, e));
    const repos = [...new Set(entries.map((e) => e.to))];
    const missing = new Map<string, number>();
    for (const p of plans) {
      for (const [d, size] of p.blobs) {
        if (missing.has(d)) continue;
        let held = false;
        for (const r of repos) if (!held && (await holds(dst, r, d))) held = true;
        if (!held) missing.set(d, size);
      }
    }
    await fits(o.target, [...missing.values()].reduce((a, b) => a + b, 0), log);
    let bytes = 0;
    for (const p of plans) {
      const e = p.entry;
      log(`• copying ${e.from}@${e.digest.slice(0, 19)} from ${o.source.name}'s Zot as ${e.to}:${e.tag}`);
      for (const [d, size] of p.blobs) bytes += await copyBlob(src, dst, e.from, e.to, d, size, repos, log);
      for (const [i, m] of p.manifests.entries()) {
        const ref = i === p.manifests.length - 1 ? e.tag : m.digest;
        const put = await dst.req(`put ${e.to}:${ref}`, "PUT", `/v2/${e.to}/manifests/${ref}`, { "Content-Type": m.type }, m.body);
        if (put.status !== 201) throw new Refused(`${o.target.name}'s Zot refused ${e.to}:${ref.slice(0, 19)} (${put.status}): ${put.body.toString().slice(0, 300)}`);
        const said = put.headers.get("docker-content-digest");
        if (said && said !== m.digest) throw new Refused(`${o.target.name}'s Zot stored ${e.to}:${ref.slice(0, 19)} as ${said.slice(0, 19)}, not ${m.digest.slice(0, 19)}`);
      }
    }
    const left = [];
    for (const e of todo) if ((await tagged(dst, e.to, e.tag)) !== e.digest) left.push(e);
    if (left.length) throw new Error(`${o.target.name}'s Zot doesn't hold ${left.map((e) => `${e.to}:${e.tag} at ${e.digest.slice(0, 19)}`).join(", ")} after the copy`);
    log(`✓ copied ${todo.length} of the release's ${entries.length} from ${o.source.name}'s Zot: ${(bytes / 2 ** 20).toFixed(0)} MB of new blobs`);
    return todo;
  } finally {
    src.down();
    dst.down();
  }
}
