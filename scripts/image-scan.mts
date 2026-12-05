/**
 * A release's images read into a directory for the public guard
 * (AFK-12416), in a process of its own beside the server:
 * seed/image-scan.mjs in the hub image, which `readReleaseImages` in
 * src/lib/delivery/image-scan.ts starts. What it reads, and where it
 * writes it, is src/lib/delivery/image-read.ts's.
 *
 * stdin: one line of JSON, `{images, source, out}`. `source` is a hub's
 * Zot as a kubeconfig file's path and a context (`Side` in
 * src/lib/delivery/zot-copy.ts), reached through a port-forward, or
 * `{url}`, a registry this machine reaches itself, as a kind copy's pod
 * reaches its own at https://127.0.0.1:443. Each base is read from its
 * public registry itself, with an anonymous token (`publicBases` in
 * src/lib/delivery/image-bases.ts), since a hub's Zot mirrors none
 * (AFK-13249). The stdin stays open while the server waits; its end means
 * the server went.
 *
 * stdout: a line of JSON for each line of the log (`{log}`), then `{read}`,
 * what it read (`ImageRead`), or `{failed}`, why it stopped. Never a byte
 * of what it reads, nor a credential.
 */
import { publicBases } from "../src/lib/delivery/image-bases";
import { readRelease, ACCEPT, type Registry, type ReleaseImage } from "../src/lib/delivery/image-read";
import { serveSpec } from "../src/lib/delivery/spec-child";
import { CHUNK, deps, Refused, Zot, type Side } from "../src/lib/delivery/zot-copy";

const HELP = `usage: image-scan < {"images": [...], "source": {...}, "out": "<dir>"}

Reads each image of a release, on every platform, with its config and attestations, and the
text files of each layer it adds over its base, read from the base's public registry, into <dir>. Started by afk's server, or by a
Do on a kind copy with {"url": "https://127.0.0.1:443"} as its source.`;

/** The most a manifest, a config or an attestation may be: a shell image's SBOM is about 70 MB. */
const JSON_MAX = 256 << 20;

interface Spec {
  images: ReleaseImage[];
  source: Side | { url: string };
  out: string;
}

/** One request to the registry, as the Zot reader's `req` takes it. */
interface Request {
  what: string;
  path: string;
  headers?: Record<string, string>;
  max?: number;
}

type Req = (r: Request) => Promise<{ status: number; headers: Headers; body: Buffer }>;

/** A registry this machine reaches itself, its certificate unchecked as a Zot's on loopback is. */
function urlReq(url: string): Req {
  return async ({ path: p, headers = {}, max }) => {
    const r = await deps.fetch(`${url.replace(/\/$/, "")}${p}`, { method: "GET", headers, max });
    return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
  };
}

async function* ranges(req: Req, repo: string, digest: string, size: number): AsyncIterable<Buffer> {
  for (let offset = 0; offset < size; offset += CHUNK) {
    const endAt = Math.min(offset + CHUNK, size) - 1;
    const r = await req({ what: `get ${digest.slice(0, 19)} at ${offset}`, path: `/v2/${repo}/blobs/${digest}`, headers: { Range: `bytes=${offset}-${endAt}` }, max: CHUNK + 1 });
    const whole = r.status === 200 && offset === 0 && r.body.length === size;
    if (r.status !== 206 && !whole) throw new Refused(`the registry answered ${r.status} to a range of ${digest.slice(0, 19)}`);
    yield whole ? r.body : r.body.subarray(0, endAt - offset + 1);
    if (whole) return;
  }
}

function registryOf(req: Req): Registry {
  return {
    get: async (p, accept) => {
      const r = await req({ what: `get ${p}`, path: p, headers: accept ? { Accept: accept } : {}, max: JSON_MAX });
      if (r.status !== 200) throw new Refused(`the registry answered ${r.status} to ${p}`);
      return r.body;
    },
    chunks: (repo, digest, size) => ranges(req, repo, digest, size),
  };
}

async function run(spec: Spec, log: (line: string) => void): Promise<unknown> {
  let req: Req;
  if ("url" in spec.source) req = urlReq(spec.source.url);
  else {
    const zot = new Zot(spec.source, log);
    await zot.up();
    req = (r) => zot.req(r.what, "GET", r.path, r.headers, undefined, r.max);
  }
  const registry = registryOf(req);
  return await readRelease({ images: spec.images, registry, bases: publicBases(ACCEPT), out: spec.out, log });
}

serveSpec<Spec>({ help: HELP, what: "the image scan", done: "read", run });
