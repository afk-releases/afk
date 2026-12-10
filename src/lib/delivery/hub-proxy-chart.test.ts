import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { helmTemplate } from "./helm-template.fixture";

// The hub chart, where helm is on the machine (not in the lander's container).
const has = (bin: string, ...args: string[]) => {
  try {
    execFileSync(bin, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const helm = has("helm", "version", "--short");
const openssl = has("openssl", "version") && has("git", "--version");

const ROOT = path.join(__dirname, "../../..");
const BUNDLE = "/etc/afk-ca-bundle/bundle.crt";
const ROOTS = "/etc/ssl/certs/ca-certificates.crt";

describe.skipIf(!helm)("the hub's git behind the installation's proxy and its CA (AFK-3816)", () => {
  const render = (...set: string[]) => {
    const out = helmTemplate(["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml"), ...set.flatMap((s) => ["--set", s])]);
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const server = (docs: any[]) => docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-hub").spec.template.spec;
  const env = (c: any) => Object.fromEntries((c.env ?? []).map((e: any) => [e.name, e.value]));
  const behind = ["proxy.url=http://proxy.corp.example:8080", "trust.caConfigMap=corp-ca"];

  it("gathers the system's roots and the CA into a bundle, and names it to git and OpenSSL", () => {
    const spec = server(render(...behind));
    const init = spec.initContainers.find((c: any) => c.name === "ca-bundle");
    expect(init.command).toEqual(["sh", "-c", `cat ${ROOTS} /etc/afk-ca/ca.crt > ${BUNDLE}`]);
    expect(init.volumeMounts).toEqual([
      { name: "ca", mountPath: "/etc/afk-ca", readOnly: true },
      { name: "ca-bundle", mountPath: "/etc/afk-ca-bundle" },
    ]);
    const afk = spec.containers.find((c: any) => c.name === "afk");
    expect(env(afk)).toMatchObject({ GIT_SSL_CAINFO: BUNDLE, SSL_CERT_FILE: BUNDLE, NODE_EXTRA_CA_CERTS: "/etc/afk-ca/ca.crt", HTTPS_PROXY: "http://proxy.corp.example:8080" });
    expect(afk.volumeMounts).toContainEqual({ name: "ca-bundle", mountPath: "/etc/afk-ca-bundle", readOnly: true });
    expect(spec.volumes).toContainEqual({ name: "ca-bundle", emptyDir: { sizeLimit: "8Mi" } });
  });

  // After home-dirs (AFK-5551), which the example's nested App and accounts mounts render first.
  it("gathers it before the seed, which reads it too, and alone where there is no seed", () => {
    const spec = server(render(...behind));
    expect(spec.initContainers.map((c: any) => c.name)).toEqual(["home-dirs", "ca-bundle", "seed"]);
    expect(env(spec.initContainers[2]).GIT_SSL_CAINFO).toBe(BUNDLE);
    expect(server(render(...behind, "seedFixture=false")).initContainers.map((c: any) => c.name)).toEqual(["home-dirs", "ca-bundle"]);
  });

  it("gathers it for a CA with no proxy too, as a network that re-signs TLS needs (AFK-3817)", () => {
    const spec = server(render("trust.caConfigMap=corp-ca"));
    expect(spec.initContainers.map((c: any) => c.name)).toEqual(["home-dirs", "ca-bundle", "seed"]);
    expect(env(spec.containers[0]).GIT_SSL_CAINFO).toBe(BUNDLE);
    expect(env(spec.containers[0]).HTTPS_PROXY).toBeUndefined();
  });

  it("renders none of it without a CA", () => {
    for (const set of [[], ["proxy.url=http://proxy.corp.example:8080"]]) {
      const spec = server(render(...set));
      expect(JSON.stringify(spec), set.join(" ")).not.toMatch(/ca-bundle|GIT_SSL_CAINFO|SSL_CERT_FILE/);
      expect(spec.initContainers.map((c: any) => c.name), set.join(" ")).toEqual(["home-dirs", "seed"]);
    }
  });
});

// git's curl reads GIT_SSL_CAINFO, never SSL_CERT_FILE, which the hub sets for
// OpenSSL's and Go's tools beside it.
describe.skipIf(!openssl)("git trusts a CA only through the bundle (AFK-3816)", () => {
  let dir = "";
  let https: Server;
  let url = "";
  const run = promisify(execFile);
  // The machine's environment without any CA setting of its own.
  const bare = () => {
    const { GIT_SSL_CAINFO: _g, SSL_CERT_FILE: _s, CURL_CA_BUNDLE: _c, ...rest } = process.env;
    return rest;
  };
  const clone = (env: Record<string, string>, into: string) =>
    run("git", ["clone", "-q", url, path.join(dir, into)], { env: { ...bare(), HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...env } });

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-hub-git-ca-"));
    const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
    // A CA standing in for a company's proxy, and the certificate it signs for the loopback server.
    ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk test proxy CA");
    ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=127.0.0.1");
    writeFileSync(path.join(dir, "ext"), "subjectAltName=IP:127.0.0.1\n");
    ssl("x509", "-req", "-in", "srv.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.crt", "-days", "1", "-extfile", "ext");
    // A repo served over git's dumb HTTP protocol: plain files.
    const work = path.join(dir, "work");
    mkdirSync(work);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: work, stdio: "ignore", env: { ...process.env, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(work, "README"), "hello\n");
    git("add", "README");
    git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "one");
    execFileSync("git", ["clone", "-q", "--bare", work, path.join(dir, "srv/repo.git")], { stdio: "ignore", env: { ...process.env, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } });
    execFileSync("git", ["update-server-info"], { cwd: path.join(dir, "srv/repo.git"), stdio: "ignore" });
    https = createServer({ key: readFileSync(path.join(dir, "srv.key")), cert: readFileSync(path.join(dir, "srv.crt")) }, (req, res) => {
      const file = path.join(dir, "srv", path.normalize(decodeURIComponent((req.url ?? "/").split("?")[0])));
      if (!file.startsWith(path.join(dir, "srv") + path.sep) || !existsSync(file)) return void res.writeHead(404).end();
      res.writeHead(200).end(readFileSync(file));
    });
    await new Promise<void>((ok) => https.listen(0, "127.0.0.1", ok));
    url = `https://127.0.0.1:${(https.address() as AddressInfo).port}/repo.git`;
    // The bundle as the hub's `ca-bundle` init container gathers it: the system's roots, then the CA.
    const roots = existsSync(ROOTS) ? readFileSync(ROOTS, "utf8") : "";
    writeFileSync(path.join(dir, "bundle.crt"), roots + readFileSync(path.join(dir, "ca.crt"), "utf8"));
  });

  afterAll(() => {
    https?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("clones with the bundle named by GIT_SSL_CAINFO", async () => {
    await clone({ GIT_SSL_CAINFO: path.join(dir, "bundle.crt") }, "with");
    expect(readFileSync(path.join(dir, "with/README"), "utf8")).toBe("hello\n");
  });

  it("is refused the server's certificate without it", async () => {
    await expect(clone({}, "without")).rejects.toThrow(/certificate|SSL/i);
    expect(existsSync(path.join(dir, "without/README"))).toBe(false);
  });
});
