// Whether a fence delivery hands its cell afk's release key (AFK-3764,
// AFK-6787): the whole of that decision, for deploy/cell/install.sh's
// release_key, which runs this and passes the key to Helm where it writes it.
// With no key the cell chart renders no verifying webhook, so the cell checks
// no release signatures.
//
//   node live-release-key.mts <release.json> <key pem out> [<runner ref> <zot url>]
//
// The key is the `key` of the hub's release.json beside the cell's directory,
// where the release it names is signed. In a delivery, install.sh gives the
// runner the live hub names and its Zot's URL, through the chart pull's
// port-forward. Where that runner is the release's own, the key goes in.
// Where it is another, the key goes in only where the live runner carries a
// signature by it in the hub's Zot, which holds each signed release's cosign
// signatures beside its images (deploy/hub/publish-release.py): the runner's
// tag resolved to the digest Zot names for it, then that digest checked as a
// cell's verifying webhook checks it (unsignedBecause in
// cell-agent/release-verify.mts). So a commit behind the hub keeps the key,
// and one ahead of a hub still running an unsigned runner checks nothing.
//
// It writes the PEM only where the key goes in, prints the line saying
// which, and exits 0; with no release.json it prints nothing. Only a
// definite answer drops the key: anything else (no Zot to ask, the forward
// gone, a registry error, a tag Zot doesn't hold) exits 2 naming it, in diff
// mode too, so the delivery stops rather than leave the cell checking nothing.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { pathToFileURL } from "node:url";
import { releaseKey, unsignedBecause, type ReleaseRegistry } from "../../cell-agent/release-verify.mts";

const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

interface Got {
  status: number;
  body: Buffer;
  digest: string | null;
}

/** One GET of the hub's Zot over the port-forward, whose certificate names the service, not 127.0.0.1. */
function get(url: string): Promise<Got> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "GET", headers: { accept: ACCEPT }, rejectUnauthorized: false, timeout: 15_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const digest = res.headers["docker-content-digest"];
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), digest: typeof digest === "string" ? digest : null });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`${url} gave no answer in 15 s`)));
    req.on("error", reject);
    req.end();
  });
}

/** A manifest or blob, null only where Zot answers 404; any other answer can't say, so it throws. */
async function read(zot: string, path: string): Promise<Got | null> {
  const got = await get(`${zot}/v2/${path}`);
  if (got.status === 404) return null;
  if (got.status !== 200) throw new Error(`the hub's Zot answered ${got.status} for ${path}`);
  return got;
}

export async function liveRunner(zot: string, ref: string, pem: string): Promise<string> {
  const key = releaseKey(pem);
  const at = ref.indexOf("@");
  const named = at < 0 ? ref : ref.slice(0, at);
  const colon = named.lastIndexOf(":");
  if (colon < 0 && at < 0) throw new Error(`${ref} names neither a tag nor a digest`);
  const repository = colon < 0 ? named : named.slice(0, colon);
  let digest = at < 0 ? null : ref.slice(at + 1);
  if (!digest) {
    const tag = named.slice(colon + 1);
    const got = await read(zot, `${repository}/manifests/${tag}`);
    if (!got) throw new Error(`${repository}:${tag}, the runner the live hub names, isn't in the hub's Zot`);
    digest = got.digest ?? `sha256:${createHash("sha256").update(got.body).digest("hex")}`;
  }
  const registry: ReleaseRegistry = {
    manifest: async (repo, reference) => (await read(zot, `${repo}/manifests/${reference}`))?.body ?? null,
    blob: async (repo, d) => (await read(zot, `${repo}/blobs/${d}`))?.body ?? null,
  };
  const why = await unsignedBecause(registry, key, repository, digest);
  return why ? `unsigned ${digest} ${why}` : `signed ${digest}`;
}

interface Release {
  key?: unknown;
  images?: { to?: string; tag?: string }[];
}

/** The decision: the PEM to write, or none, and the line install.sh prints. Throws where only a definite answer could drop the key. */
export async function decide(release: Release, live: string, zot: string): Promise<{ pem: string | null; line: string }> {
  // A key is a string that isn't blank, as signingDropItem in src/lib/delivery/helm.ts reads the same field
  // and the cell chart's afk-cell.releaseKey trims it: hub-signing-drop.test.ts runs both on the same release.json (AFK-4181).
  const key = typeof release.key === "string" && release.key.trim() ? release.key : "";
  const given = (pem: string, why?: string) => ({
    pem,
    line: `${why ? `${why}\n` : ""}the release key from the hub's release.json: afk's release signatures are checked at admission unless the cell's releaseVerify is off`,
  });
  const none = (why: string) => ({ pem: null, line: `no release key from the hub's release.json (${why}): releaseVerify auto checks no signatures` });
  if (!key) return none("the release it names is unsigned");
  const runner = (release.images ?? []).find((i) => i.to === "afk/runner");
  if (!live || (runner && live === `afk/runner:${runner.tag}`)) return given(key);
  if (!zot) throw new Error(`the live hub names ${live}, not this release's runner, and there is no Zot to check it in`);
  let said: string;
  try {
    said = await liveRunner(zot, live, key);
  } catch (e) {
    throw new Error(`the live hub's runner couldn't be checked against the release key: ${(e as Error).message}\n${live}, the runner the live hub names, couldn't be checked against this release's key: not delivered (AFK-6787)`);
  }
  const [answer, digest, ...why] = said.split(" ");
  if (answer === "signed") return given(key, `the live hub names ${live} (${digest}), not this release's runner, and it is signed by this release's key`);
  return none(`the live hub names ${live} (${digest}), not this release's runner: ${why.join(" ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [json, out, live = "", zot = ""] = process.argv.slice(2);
  if (existsSync(json)) {
    decide(JSON.parse(readFileSync(json, "utf8")) as Release, live, zot).then(
      ({ pem, line }) => {
        if (pem) writeFileSync(out, pem, { mode: 0o600 });
        console.log(line);
      },
      (e: Error) => {
        console.error(e.message);
        process.exit(2);
      },
    );
  }
}
