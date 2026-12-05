import type { Product, ProductRepo } from "../domain/products";
import { guardOfImages, type ImageScan } from "../lander";
import type { ImageRead, ReleaseImage } from "./image-read";
import { runSpec, scriptCommand } from "./spec-run";
import type { Side } from "./zot-copy";

/**
 * What a release's images carry that a public reader mustn't see
 * (AFK-12416): the server's half of the release-image scan. It starts
 * scripts/image-scan.mts, which reads the images into a directory
 * (image-read.ts says how), and `guardOfImages` in lander.ts runs the public
 * guard's three checks over that directory as a tree, as `scan_public` runs
 * them over a repo's: other clients' names and the product's private
 * identifiers by git grep, and gitleaks at the product's check place with
 * main's `.gitleaks.toml`, and image-findings.ts puts each finding back
 * on the images and platforms holding it.
 */

/** The scan's process's heap: a shell image's SBOM, about 70 MB of JSON, is parsed whole. */
export const SCAN_HEAP_MB = 1536;

/** How the server starts the scan's process, as `scriptCommand` finds it. */
export function scanCommand(cwd = process.cwd()): { command: string; args: string[] } {
  return scriptCommand({ name: "image-scan", what: "release-image scan", heapMb: SCAN_HEAP_MB }, cwd);
}

/** What the server starts the scan's process by; a test stands it in. */
export const scanDeps = { command: scanCommand };

/**
 * What of the server's own environment reaches the scan's process, which
 * reads each base from its public registry (AFK-13249): the installation's
 * proxy, which Node's fetch takes only with NODE_USE_ENV_PROXY, and its CA.
 * The shell's environment `runSpec` starts from holds none of them.
 */
const OUTBOUND = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];

/** The server's own values of OUTBOUND, those it has. */
export function outboundEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return Object.fromEntries(OUTBOUND.flatMap((k) => (env[k] ? [[k, env[k]!]] : [])));
}

/**
 * Read one release's images into `out`, in a process of its own: from a
 * hub's Zot reached as `source` (a kubeconfig and a context, as
 * `copyRelease`'s sides are), each base from its public registry, since a
 * hub's Zot mirrors none (AFK-13249).
 */
export async function readReleaseImages(o: { images: ReleaseImage[]; source: Side; out: string; log: (line: string) => void }): Promise<ImageRead> {
  return await runSpec<ImageRead>({ command: scanDeps.command(), spec: { images: o.images, source: o.source, out: o.out }, env: outboundEnv(), what: "release-image scan", done: "read", log: o.log });
}

/**
 * What one release's images carry that a public reader mustn't see: the
 * images read from a cell's Zot (`readReleaseImages`) and the public guard of
 * `repo` run over them (`guardOfImages`). What a copy to an outside registry
 * calls on each version before it copies it; any finding refuses it.
 */
export function scanReleaseImages(product: Product, repo: ProductRepo, o: { images: ReleaseImage[]; source: Side; log: (line: string) => void }): Promise<ImageScan> {
  return guardOfImages(product, repo, (out) => readReleaseImages({ ...o, out }));
}
