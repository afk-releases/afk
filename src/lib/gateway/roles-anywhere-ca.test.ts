import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The installation's CA for Bedrock through IAM Roles Anywhere (AFK-2634):
// `deploy/hub/openbao/cells.py` makes it in OpenBao's PKI mount
// `pki-gateway/`, and its key is never read out of OpenBao, by that script or
// by afk's server. Proved on a stand-in OpenBao that records every call.
const ROOT = path.join(__dirname, "../../..");
const CELLS = path.join(ROOT, "deploy/hub/openbao");

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

let server: Server;
let port = 0;
const calls: Call[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const p = (req.url ?? "").replace(/^\/v1\//, "");
      calls.push({ method: req.method ?? "", path: p, body: raw ? JSON.parse(raw) : null });
      res.setHeader("content-type", "application/json");
      if (p === "sys/auth") return res.end(JSON.stringify({ "jwt-cells/": { accessor: "auth_jwt_0123abcd" } }));
      // A fresh OpenBao: no mounts, so the PKI mount and its CA are made; no issuers listed yet.
      if (p === "sys/mounts") return res.end(JSON.stringify({ data: {} }));
      if (p === "pki-gateway/issuers?list=true") {
        res.statusCode = 404;
        return res.end(JSON.stringify({ errors: [] }));
      }
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as { port: number }).port;
  const harness = `
import sys
sys.argv = ["cells.py", "--context", "stand-in"]
sys.path.insert(0, ${JSON.stringify(CELLS)})
import cells
cells.configure("http://127.0.0.1:${port}", "root", "-----BEGIN PUBLIC KEY-----\\nstand-in\\n-----END PUBLIC KEY-----\\n")
`;
  // Asynchronously, so the stand-in in this process can answer it.
  await promisify(execFile)("python3", ["-I", "-c", harness], { cwd: tmpdir(), encoding: "utf8" });
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const pki = () => calls.filter((c) => c.path.startsWith("pki-gateway/") || c.path === "sys/mounts/pki-gateway");

describe("the installation's CA, as cells.py makes it (AFK-2634)", () => {
  it("mounts PKI of its own and generates its root inside OpenBao, never exported", () => {
    expect(calls.find((c) => c.path === "sys/mounts/pki-gateway")?.body).toMatchObject({ type: "pki" });
    const root = pki().filter((c) => c.path.includes("/root/generate/"));
    expect(root.map((c) => c.path)).toEqual(["pki-gateway/root/generate/internal"]);
    expect(root[0].body).toMatchObject({ key_type: "ec", ttl: "87600h" });
    // Nothing asks for a key back: no exported or kms root, no key read, no issuer's key.
    for (const c of pki()) expect(c.path).not.toMatch(/exported|\/keys?\b|\/key\/|import|kms/);
  });

  it("issues only a day's client certificate whose subject names the issuing JWT's cell, kept nowhere", () => {
    const role = calls.find((c) => c.path === "pki-gateway/roles/gateway")!.body!;
    expect(role).toMatchObject({
      allowed_domains: ["cell:{{identity.entity.aliases.auth_jwt_0123abcd.metadata.cell}} account:*"],
      allowed_domains_template: true,
      allow_globs_in_identity_templates: true,
      cn_validations: ["hostname"],
      enforce_hostnames: false,
      server_flag: false,
      client_flag: true,
      ttl: "24h",
      max_ttl: "24h",
      no_store: true,
      allow_ip_sans: false,
      allowed_uri_sans: [],
    });
    // Only jwt-cells' role gateway-pki may issue, and only through that one role.
    const policy = calls.find((c) => c.path === "sys/policies/acl/cells-gateway-pki")!.body!.policy as string;
    expect(policy.trim()).toBe('path "pki-gateway/issue/gateway" { capabilities = ["update"] }');
    const login = calls.find((c) => c.path === "auth/jwt-cells/role/gateway-pki")!.body!;
    expect(login).toMatchObject({ bound_claims: { purpose: "gateway-pki" }, token_policies: ["cells-gateway-pki"], claim_mappings: { cell: "cell" } });
    // No other role's policy reaches the PKI mount.
    const others = calls.filter((c) => c.path.startsWith("sys/policies/acl/") && c.path !== "sys/policies/acl/cells-gateway-pki");
    for (const c of others) expect(String(c.body?.policy ?? "")).not.toContain("pki-gateway");
  });

  it("is read by afk's server only as its public certificate, and as a leaf it issues", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const f = path.join(d, n);
        if (statSync(f).isDirectory()) walk(f);
        else if (/\.(ts|tsx|mts|mjs)$/.test(n) && !/\.(test|guard)\./.test(n)) files.push(f);
      }
    };
    for (const d of ["src", "cell-agent", "runner"]) walk(path.join(ROOT, d));
    const touches = files.flatMap((f) => [...readFileSync(f, "utf8").matchAll(/`\$\{PKI_MOUNT\}\/([^`]+)`|"pki-gateway\/([^"]+)"/g)].map((m) => m[1] ?? m[2]));
    expect(new Set(touches)).toEqual(new Set(["issue/${PKI_ROLE}", "ca/pem"]));
  });
});
