import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signatureTag } from "../../src/lib/release-signing";

/**
 * install.sh's check that a cell's Zot holds the agent's image a chart names
 * (AFK-4677), before a fence delivery installs it: run against a stand-in
 * Zot over TLS, as through the port-forward. It reads, and never pushes.
 */

const SCRIPT = path.join(__dirname, "agent-image-held.py");
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const D = (c: string) => `sha256:${c.repeat(64)}`;
const TAG = "0123456789ab";

const openssl = (() => {
  try {
    execFileSync("openssl", ["version"], { cwd: tmpdir(), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!openssl)("whether a cell's Zot holds the agent's image (agent-image-held.py)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-held-"));
  const manifest = (config: string, layers: string[]) => Buffer.from(JSON.stringify({ schemaVersion: 2, config: { digest: config }, layers: layers.map((digest) => ({ digest })) }));
  const arm = manifest(D("1"), [D("2")]);
  const amd = manifest(D("3"), [D("4")]);
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, manifests: [{ digest: sha(arm) }, { digest: sha(amd) }] }));
  const ref = `afk/agent:${TAG}@${sha(index)}`;
  let manifests: Record<string, Buffer>;
  let blobs: string[];
  const methods: string[] = [];
  let server: Server;
  let url: string;

  beforeAll(async () => {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=zot", "-days", "1", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem")], { cwd: dir, stdio: "ignore" });
    server = createServer({ key: readFileSync(path.join(dir, "k.pem")), cert: readFileSync(path.join(dir, "c.pem")) }, (req, res) => {
      methods.push(req.method ?? "");
      const m = /^\/v2\/afk\/agent\/(manifests|blobs)\/(.+)$/.exec(req.url ?? "");
      const body = m?.[1] === "manifests" ? manifests[m[2]] : m?.[1] === "blobs" && blobs.includes(m[2]) ? Buffer.from("blob") : undefined;
      res.writeHead(body ? 200 : 404);
      res.end(req.method === "HEAD" ? undefined : body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `https://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const held = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) =>
      execFile("python3", ["-I", SCRIPT, url, ...args], { cwd: dir, encoding: "utf8" }, (e, stdout) => resolve({ code: e ? Number((e as { code?: number }).code) : 0, out: stdout.trim() })),
    );
  const whole = () => {
    manifests = { [sha(index)]: index, [sha(arm)]: arm, [sha(amd)]: amd, [signatureTag(sha(index))]: Buffer.from("{}") }; // at the hub's tag for the signature, which the script names itself (AFK-4181)
    blobs = ["1", "2", "3", "4"].map(D);
  };

  it("says nothing where every platform's manifest and blob, and the signature, are held, and only reads", async () => {
    whole();
    expect(await held(ref, "signed")).toEqual({ code: 0, out: "" });
    expect(new Set(methods)).toEqual(new Set(["GET", "HEAD"]));
  });

  it("names the first part missing, refusing", async () => {
    whole();
    delete manifests[sha(amd)];
    expect(await held(ref)).toEqual({ code: 1, out: `afk/agent@${sha(amd)}, which afk/agent@${sha(index)} names, is not in the cell's Zot` });
    whole();
    blobs = blobs.filter((b) => b !== D("4"));
    expect(await held(ref)).toEqual({ code: 1, out: `afk/agent@${sha(amd)}'s blob ${D("4")} is not in the cell's Zot` });
    whole();
    delete manifests[signatureTag(sha(index))];
    expect((await held(ref)).code).toBe(0);
    expect(await held(ref, "signed")).toEqual({ code: 1, out: `afk/agent:${signatureTag(sha(index))}, the signature of afk/agent@${sha(index)}, is not in the cell's Zot` });
    whole();
    expect(await held(`afk/agent:${TAG}@${D("e")}`)).toEqual({ code: 1, out: `afk/agent@${D("e")} is not in the cell's Zot` });
    expect((await held(`afk/agent:${TAG}`)).code).toBe(1);
  });
});
