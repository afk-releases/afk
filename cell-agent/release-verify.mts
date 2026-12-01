/**
 * Checking afk's release signatures where a cell admits a pod (AFK-3764).
 *
 * afk's hub signs each release image's digest, and the cell chart's, with
 * its OpenBao's transit key (`src/lib/release-signing.ts`), and the cell
 * that built the release attaches each signature in cosign's tag-based
 * format: an image manifest at `sha256-<hex>.sig` in the artefact's own
 * repository, one layer per signature, each layer cosign's simple-signing
 * payload with the signature as its annotation. This is the other end:
 * whether a digest carries a signature by the release key that names that
 * digest. The cell agent answers its fence's verifying webhook with it, for
 * every afk image a pod in one of the cell's client namespaces names, and
 * checks its own chart with it before it upgrades to one.
 *
 * The signature is verified by Node's crypto (OpenSSL); what is afk's own is
 * reading cosign's format, so every way that can be wrong is refused: a
 * payload naming another digest (another image's valid signature replayed
 * beside this one), another type, a layer whose blob isn't its digest, a
 * signature by another key, and an afk image named only by tag, since what
 * a node pulls by tag may not be what was verified.
 *
 * Self-contained, as a guardrail file is (`.afk/guardrails.yaml`): it
 * imports nothing but Node's own modules.
 */

import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";

/** cosign's simple-signing payload's type, which `cosign verify` holds it to. */
export const COSIGN_TYPE = "cosign container image signature";
export const SIMPLE_SIGNING = "application/vnd.dev.cosign.simplesigning.v1+json";
export const SIGNATURE_ANNOTATION = "dev.cosignproject.cosign/signature";

/** The repositories of afk's own release images in a cell's Zot (AFK-3764's scope): `afk/runner`, `afk/default`, `afk/builder`. */
export const AFK_PREFIX = "afk/";

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REPOSITORY = /^[a-z0-9][a-z0-9._/-]{0,127}$/;

/** How the verifier reads a cell's Zot: a manifest by tag or digest, and a blob, each null where it isn't there. */
export interface ReleaseRegistry {
  manifest(repository: string, reference: string): Promise<Buffer | null>;
  blob(repository: string, digest: string): Promise<Buffer | null>;
}

/** The release key, from the PEM the chart's `releaseVerify.key` carries; refuses anything but an EC P-256 public key. */
export function releaseKey(pem: string): KeyObject {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("the release key is not an ECDSA P-256 public key");
  return key;
}

/** cosign's signature tag for a digest: `sha256-<hex>.sig`. */
export function signatureTag(digest: string): string {
  if (!DIGEST.test(digest)) throw new Error(`${digest} is not a digest`);
  return `${digest.replace(":", "-")}.sig`;
}

/** Whether a simple-signing payload is cosign's and names exactly this digest. */
export function payloadNames(payload: Buffer, digest: string): boolean {
  let parsed: any;
  try {
    parsed = JSON.parse(payload.toString("utf8"));
  } catch {
    return false;
  }
  const critical = parsed?.critical;
  return !!critical && typeof critical === "object" && critical.type === COSIGN_TYPE && critical.image?.["docker-manifest-digest"] === digest;
}

/** Whether `signature` (base64, ASN.1 DER, as transit's asn1 marshaling and cosign write it) is the key's over the payload. */
export function signatureHolds(key: KeyObject, payload: Buffer, signature: string): boolean {
  if (!/^[A-Za-z0-9+/]+=*$/.test(signature)) return false;
  try {
    return verify("sha256", payload, { key, dsaEncoding: "der" }, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

/**
 * Why `repository@digest` isn't signed by the release key, or null where it
 * is: some layer of its signature manifest is a simple-signing payload whose
 * blob is its own digest, that names this digest, and whose signature the
 * key verifies.
 */
export async function unsignedBecause(registry: ReleaseRegistry, key: KeyObject, repository: string, digest: string): Promise<string | null> {
  if (!REPOSITORY.test(repository) || repository.includes("..")) return `${repository} is not a repository`;
  if (!DIGEST.test(digest)) return `${digest} is not a digest`;
  const raw = await registry.manifest(repository, signatureTag(digest));
  if (!raw) return `${repository}@${digest} carries no signature`;
  let manifest: any;
  try {
    manifest = JSON.parse(raw.toString("utf8"));
  } catch {
    return `${repository}@${digest}'s signature manifest is not JSON`;
  }
  const layers: any[] = Array.isArray(manifest?.layers) ? manifest.layers : [];
  for (const layer of layers) {
    const signature = layer?.annotations?.[SIGNATURE_ANNOTATION];
    if (layer?.mediaType !== SIMPLE_SIGNING || typeof signature !== "string" || typeof layer.digest !== "string" || !DIGEST.test(layer.digest)) continue;
    const payload = await registry.blob(repository, layer.digest);
    if (!payload || `sha256:${createHash("sha256").update(payload).digest("hex")}` !== layer.digest) continue;
    if (!payloadNames(payload, digest)) continue;
    if (signatureHolds(key, payload, signature)) return null;
  }
  return `${repository}@${digest} carries no signature by the release key that names it`;
}

/** An image reference in the cell's Zot under afk/, split: its repository and its digest, null where it is named by tag alone. */
export function afkImage(zotHost: string, ref: string): { repository: string; digest: string | null } | null {
  // The registry's host as a node reads it: any case, and 443 named or not.
  const slash = ref.indexOf("/");
  if (slash < 0) return null;
  const host = ref.slice(0, slash).toLowerCase().replace(/:443$/, "");
  const rest = ref.slice(slash + 1);
  if (host !== zotHost.toLowerCase() || !rest.startsWith(AFK_PREFIX)) return null;
  const at = rest.indexOf("@");
  const name = at < 0 ? rest : rest.slice(0, at);
  const digest = at < 0 ? null : rest.slice(at + 1);
  const colon = name.lastIndexOf(":");
  return { repository: colon < 0 ? name : name.slice(0, colon), digest };
}

/** Every image a pod's spec names: its containers', init containers', ephemeral containers' and image volumes'. */
export function podImages(spec: any): string[] {
  const images: string[] = [];
  for (const list of [spec?.containers, spec?.initContainers, spec?.ephemeralContainers]) {
    for (const c of Array.isArray(list) ? list : []) if (typeof c?.image === "string") images.push(c.image);
  }
  for (const v of Array.isArray(spec?.volumes) ? spec.volumes : []) if (typeof v?.image?.reference === "string") images.push(v.image.reference);
  return images;
}

/**
 * The fence's verifying webhook's answer to an AdmissionReview for a pod:
 * allowed where every afk image it names is named by digest and signed by
 * the release key; refused, naming the first that isn't, otherwise. An image
 * outside afk/ in the cell's Zot is not this webhook's to judge.
 */
export async function verifyReview(
  zotHost: string,
  review: any,
  signed: (repository: string, digest: string) => Promise<string | null>,
): Promise<Record<string, unknown>> {
  const uid = String(review?.request?.uid ?? "");
  const answer = (allowed: boolean, message?: string) => ({
    apiVersion: "admission.k8s.io/v1",
    kind: "AdmissionReview",
    response: { uid, allowed, ...(message ? { status: { code: 403, message } } : {}) },
  });
  if (review?.request?.kind?.kind !== "Pod") return answer(true);
  for (const ref of podImages(review.request.object?.spec)) {
    const image = afkImage(zotHost, ref);
    if (!image) continue;
    if (!image.digest) return answer(false, `${ref} is an afk release image named by tag alone: the cell verifies afk's release signatures, so it is named by digest (AFK-3764)`);
    const why = await signed(image.repository, image.digest);
    if (why) return answer(false, `${why}: the cell verifies afk's release signatures (AFK-3764)`);
  }
  return answer(true);
}

/**
 * An afk image as the agent names it while the cell verifies: `afk/<name>:<tag>`
 * pinned to the digest its tag names (`afk/<name>:<tag>@sha256:…`), so the
 * node pulls exactly what the webhook verified. Anything outside afk/, or
 * already pinned, is left as it is.
 */
export async function pinned(ref: string, digestOf: (repository: string, tag: string) => Promise<string | null>): Promise<string> {
  if (!ref.startsWith(AFK_PREFIX) || ref.includes("@")) return ref;
  const colon = ref.lastIndexOf(":");
  if (colon < 0) throw new Error(`${ref} names no tag to pin`);
  const digest = await digestOf(ref.slice(0, colon), ref.slice(colon + 1));
  if (!digest || !DIGEST.test(digest)) throw new Error(`${ref} names nothing in the cell's Zot, so it can't be pinned to a digest`);
  return `${ref}@${digest}`;
}

/**
 * Why the afk-cell chart the agent pulled isn't signed by the release key,
 * or null where it is: the manifest its tag names in the cell's Zot carries
 * the package the agent pulled (`packageDigest`, the sha256 the hub named)
 * as a layer, and that manifest's digest is signed. The signature binds the
 * manifest, and the manifest binds the package.
 */
export async function chartUnsignedBecause(registry: ReleaseRegistry, key: KeyObject, repository: string, tag: string, packageDigest: string): Promise<string | null> {
  const raw = await registry.manifest(repository, tag);
  if (!raw) return `${repository}:${tag} is not in the cell's Zot`;
  let manifest: any;
  try {
    manifest = JSON.parse(raw.toString("utf8"));
  } catch {
    return `${repository}:${tag}'s manifest is not JSON`;
  }
  const layers: any[] = Array.isArray(manifest?.layers) ? manifest.layers : [];
  if (!layers.some((l) => l?.digest === packageDigest)) return `${repository}:${tag}'s manifest doesn't carry the package ${packageDigest}`;
  return unsignedBecause(registry, key, repository, `sha256:${createHash("sha256").update(raw).digest("hex")}`);
}
