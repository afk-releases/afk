import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// deploy/local/images-fetch.py (AFK-6948): an image from a registry into the
// OCI layout images.sh's build writes, against a registry stood in for over
// TLS with a certificate made here, as a kind copy's pod serves one.
const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { cwd: tmpdir(), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const dirs: string[] = [];
let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});

/** A registry holding afk/hub:t as an index of two platforms, whose arm64 layer answers `armLayer`, and afk/hub:p as the arm64 manifest alone. */
async function registry(armLayer?: Buffer) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-fetch-"));
  dirs.push(dir);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=registry", "-keyout", `${dir}/key`, "-out", `${dir}/crt`], { cwd: dir, stdio: "ignore" });
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, { body: Buffer; type: string }>();
  const image = (arch: string) => {
    const config = Buffer.from(JSON.stringify({ architecture: arch }));
    const layer = Buffer.from(`layer of ${arch}`);
    blobs.set(sha(config), config);
    blobs.set(sha(layer), arch === "arm64" && armLayer ? armLayer : layer);
    const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { digest: sha(config) }, layers: [{ digest: sha(layer) }] }));
    manifests.set(sha(body), { body, type: "application/vnd.oci.image.manifest.v1+json" });
    return { digest: sha(body), layer: sha(layer), platform: { os: "linux", architecture: arch } };
  };
  const arm = image("arm64");
  const amd = image("amd64");
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, manifests: [amd, arm].map(({ digest, platform }) => ({ digest, platform })) }));
  manifests.set("t", { body: index, type: "application/vnd.oci.image.index.v1+json" });
  // A one-platform build with no attestations, as a cell's buildctl pushes one: a plain manifest at its tag.
  manifests.set("p", manifests.get(arm.digest)!);
  const asked: string[] = [];
  server = createServer({ key: readFileSync(`${dir}/key`), cert: readFileSync(`${dir}/crt`) }, (req, res) => {
    asked.push(req.url ?? "");
    const m = /^\/v2\/afk\/hub\/(manifests|blobs)\/(.+)$/.exec(req.url ?? "");
    const hit = m?.[1] === "manifests" ? manifests.get(m[2]) : m ? { body: blobs.get(m[2]), type: "application/octet-stream" } : undefined;
    if (!hit?.body) return void res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": hit.type }).end(hit.body);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return { at: `127.0.0.1:${(server!.address() as AddressInfo).port}`, arm, amd, asked, dir };
}

function fetch(at: string, out: string, tag = "t"): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    // Run from deploy/hub, which images-fetch.py imports from by its own path, out of the recorder's sight.
    const child = spawn("python3", ["-I", path.join(__dirname, "images-fetch.py"), at, "afk/hub", tag, "linux/arm64", out], { cwd: path.join(__dirname, "..", "hub") });
    let text = "";
    child.stdout.on("data", (c) => (text += c));
    child.stderr.on("data", (c) => (text += c));
    child.on("close", (code) => resolve({ code, out: text }));
  });
}

describe.skipIf(!hasOpenssl)("deploy/local/images-fetch.py", () => {
  it("writes this machine's platform alone as an OCI layout whose index names the tag, each blob as its digest", async () => {
    const reg = await registry();
    const out = path.join(reg.dir, "hub-t");
    const r = await fetch(reg.at, out);
    expect(r.code, r.out).toBe(0);
    const index = JSON.parse(readFileSync(path.join(out, "index.json"), "utf8"));
    expect(index.manifests).toEqual([expect.objectContaining({ digest: reg.arm.digest, annotations: { "io.containerd.image.name": "afk/hub:t", "org.opencontainers.image.ref.name": "t" } })]);
    const blob = (d: string) => path.join(out, "blobs", "sha256", d.slice(7));
    expect(sha(readFileSync(blob(reg.arm.digest)))).toBe(reg.arm.digest);
    expect(readFileSync(blob(reg.arm.layer), "utf8")).toBe("layer of arm64");
    expect(existsSync(blob(reg.amd.layer))).toBe(false);
    expect(reg.asked.some((u) => u.includes(reg.amd.digest))).toBe(false);
  });

  it("names a plain manifest at the tag by its own digest, as it does a platform's manifest in an index", async () => {
    const reg = await registry();
    const out = path.join(reg.dir, "hub-p");
    const r = await fetch(reg.at, out, "p");
    expect(r.code, r.out).toBe(0);
    const index = JSON.parse(readFileSync(path.join(out, "index.json"), "utf8"));
    expect(index.manifests).toEqual([expect.objectContaining({ digest: reg.arm.digest, annotations: { "io.containerd.image.name": "afk/hub:p", "org.opencontainers.image.ref.name": "p" } })]);
    expect(sha(readFileSync(path.join(out, "blobs", "sha256", reg.arm.digest.slice(7))))).toBe(reg.arm.digest);
    expect(readFileSync(path.join(out, "blobs", "sha256", reg.arm.layer.slice(7)), "utf8")).toBe("layer of arm64");
  });

  it("refuses a blob that doesn't hash as its digest, and leaves none of it", async () => {
    const reg = await registry(Buffer.from("not the layer"));
    const out = path.join(reg.dir, "hub-t");
    const r = await fetch(reg.at, out);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/doesn't hash as named/);
    expect(existsSync(path.join(out, "blobs", "sha256", reg.arm.layer.slice(7)))).toBe(false);
    expect(existsSync(path.join(out, "index.json"))).toBe(false);
  });
});
