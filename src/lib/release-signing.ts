import type { ReleaseBuild } from "./domain/delivery-chains";
import { bao, OpenBaoError, openBaoConfig, serverLogin } from "./openbao";

/**
 * afk's release signatures (AFK-1874): what makes an installation's release
 * gate mean anything. An installation pins a release by digest and checks
 * its signature before it installs or admits it, so code that quietly stops
 * signing, or signs something the cell didn't build, weakens the supply-chain
 * row of afk's controls with nothing else to hold it. Hence a guardrail file.
 *
 * The key is a non-exportable ECDSA P-256 key in the hub's OpenBao transit
 * engine, `transit/keys/afk-release`, made by `deploy/hub/openbao/cells.py`.
 * Its private half never leaves OpenBao: afk's server asks transit to sign
 * each payload, and the cell that built the release attaches the signature
 * beside its image or chart in its Zot (`release-sign`), in cosign's
 * tag-based form, `sha256-<hex>.sig`, so `cosign verify --key` reads it.
 *
 * Signing never holds the line: where the hub's server isn't on OpenBao, the
 * key isn't there or the cell's agent predates `release-sign`, the release is
 * built unsigned, and its output says why.
 */

/** The transit key's name. */
export const RELEASE_KEY = "afk-release";

/** The annotation each payload carries naming afk's commit: `cosign verify -a afk.commit=<sha>`. */
export const COMMIT_ANNOTATION = "afk.commit";

/** What a cell attaches: one artefact's payload and signature, both base64. */
export interface ReleaseSignature {
  repository: string;
  digest: string;
  payload: string;
  signature: string;
}

/** cosign's tag for a signature of `digest`, in the artefact's own repository. */
export function signatureTag(digest: string): string {
  const m = /^sha256:([0-9a-f]{64})$/.exec(digest);
  if (!m) throw new Error(`${digest} is not a sha256 digest`);
  return `sha256-${m[1]}.sig`;
}

/**
 * cosign's simple-signing payload for one digest, as `cosign generate` writes
 * it. cosign checks the digest it names against the image it verifies, and
 * nothing of the repository, so a mirror verifies it as the cell's Zot does.
 */
export function signingPayload(repository: string, digest: string, sha: string): Buffer {
  signatureTag(digest);
  return Buffer.from(
    JSON.stringify({
      critical: { identity: { "docker-reference": repository }, image: { "docker-manifest-digest": digest }, type: "cosign container image signature" },
      optional: { [COMMIT_ANNOTATION]: sha },
    }),
  );
}

/** Every artefact a release signs: each image's index and the chart's manifest, by name. */
export function releaseArtefacts(release: Pick<ReleaseBuild, "images" | "chart">): { name: string; repository: string; digest: string }[] {
  const images = Object.entries(release.images).map(([name, i]) => ({ name, repository: i.repository, digest: i.digest }));
  return release.chart ? [...images, { name: "chart", repository: release.chart.repository, digest: release.chart.manifest }] : images;
}

/** The transit key's newest version and its public half, PEM; null where the key isn't there. */
export async function releaseKey(world: { read: (path: string) => Promise<Record<string, unknown> | null> }): Promise<{ version: number; publicKey: string } | null> {
  const res = (await world.read(`transit/keys/${RELEASE_KEY}`)) as { data?: { latest_version?: number; type?: string; keys?: Record<string, { public_key?: string }> } } | null;
  const data = res?.data;
  if (!data) return null;
  if (data.type !== "ecdsa-p256") throw new Error(`transit/keys/${RELEASE_KEY} is ${data.type ?? "of no type"}, not ecdsa-p256`);
  const version = Number(data.latest_version);
  const publicKey = data.keys?.[String(version)]?.public_key;
  if (!publicKey?.includes("BEGIN PUBLIC KEY")) throw new Error(`transit/keys/${RELEASE_KEY} names no public key for version ${version}`);
  return { version, publicKey };
}

export interface SigningWorld {
  /** Read an OpenBao path as afk's server; null on 404. */
  read: (path: string) => Promise<Record<string, unknown> | null>;
  /** Write one, as afk's server. */
  write: (path: string, body: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  /** Ask the cell to attach the signatures: each one's signature manifest digest, by `<repository>@<digest>`. */
  attach: (signatures: ReleaseSignature[]) => Promise<Record<string, string>>;
}

/** A release's images and chart with each one's signature manifest digest, or why it is unsigned. */
export type SignedRelease =
  | { signed: true; images: ReleaseBuild["images"]; chart: ReleaseBuild["chart"]; publicKey: string; note: string }
  | { signed: false; images: ReleaseBuild["images"]; chart: ReleaseBuild["chart"]; note: string };

/** The agent's answer to a task it doesn't know (cell-agent/agent.mts `task`). */
const UNKNOWN_TASK = /no such task: release-sign/;

/**
 * Sign a built release. Unsigned, with the reason, where the world gives no
 * way to sign it (no OpenBao, no key, a cell too old to attach); any other
 * failure is unsigned too, so a broken key never stops the train, but the
 * note says it failed rather than that signing is off.
 */
export async function signRelease(release: Pick<ReleaseBuild, "sha" | "images" | "chart">, world: SigningWorld | null): Promise<SignedRelease> {
  const unsigned = (note: string): SignedRelease => ({ signed: false, images: release.images, chart: release.chart, note: `unsigned: ${note}` });
  if (!world) return unsigned("this hub's server isn't on OpenBao, which it is only as the real board, so it holds no release key");
  try {
    const key = await releaseKey(world);
    if (!key) return unsigned(`this hub's OpenBao has no transit key ${RELEASE_KEY}, which deploy/hub/openbao/cells.py makes`);
    const signatures: ReleaseSignature[] = [];
    for (const a of releaseArtefacts(release)) {
      const payload = signingPayload(a.repository, a.digest, release.sha);
      const res = (await world.write(`transit/sign/${RELEASE_KEY}/sha2-256`, {
        input: payload.toString("base64"),
        key_version: key.version,
        marshaling_algorithm: "asn1",
      })) as { data?: { signature?: string } } | null;
      const m = /^vault:v(\d+):([A-Za-z0-9+/=]+)$/.exec(res?.data?.signature ?? "");
      if (!m || Number(m[1]) !== key.version) throw new Error(`transit signed ${a.name} with no signature of version ${key.version}`);
      signatures.push({ repository: a.repository, digest: a.digest, payload: payload.toString("base64"), signature: m[2] });
    }
    let attached: Record<string, string>;
    try {
      attached = await world.attach(signatures);
    } catch (e) {
      if (UNKNOWN_TASK.test((e as Error).message)) return unsigned("its cell's agent predates release-sign, so it attaches no signature; it signs once the cell runs this release's chart");
      throw e;
    }
    const sig = (repository: string, digest: string) => {
      const d = attached[`${repository}@${digest}`];
      if (!/^sha256:[0-9a-f]{64}$/.test(d ?? "")) throw new Error(`the cell attached no signature to ${repository}@${digest}`);
      return d;
    };
    const images = Object.fromEntries(Object.entries(release.images).map(([n, i]) => [n, { ...i, signature: sig(i.repository, i.digest), signedBy: key.publicKey }]));
    const chart = release.chart ? { ...release.chart, signature: sig(release.chart.repository, release.chart.manifest), signedBy: key.publicKey } : null;
    return { signed: true, images, chart, publicKey: key.publicKey, note: `signed with transit/keys/${RELEASE_KEY} version ${key.version}: ${signatures.length} artefacts` };
  } catch (e) {
    return unsigned(`signing failed: ${(e as Error).message.split("\n")[0]}`);
  }
}

/** The world on this hub: its server's OpenBao, or null where it has none. */
export function openBaoSigning(attach: SigningWorld["attach"]): SigningWorld | null {
  const config = openBaoConfig();
  if (!config) return null;
  const as = async (method: string, path: string, body?: Record<string, unknown>) => {
    try {
      return await bao<Record<string, unknown>>(method, path, await serverLogin(config), body, config);
    } catch (e) {
      // A path the server's policy doesn't reach is the key not set up for it, as cells.py sets it.
      if (e instanceof OpenBaoError && e.status === 403) throw new Error(`${path}: afk's server may not use it; deploy/hub/openbao/cells.py grants it`);
      throw e;
    }
  };
  return { read: (p) => as("GET", p), write: (p, b) => as("POST", p, b), attach };
}
