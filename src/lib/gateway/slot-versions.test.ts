import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

// deploy/hub/openbao/cells.py keeps one version of each gateway slot
// (AFK-2974): the gateway role reads every version the mount keeps, so a
// replaced credential must go at the slot's next write. Run against a
// stand-in OpenBao that records every call.
const CELLS = path.join(__dirname, "../../../deploy/hub/openbao");

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

/** A stand-in OpenBao with the mounts given, keeping what gateway/config is set to. */
function openbao(mounts: string[], upgrading = 0) {
  const calls: Call[] = [];
  let config: Record<string, unknown> = { max_versions: 0 };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const p = (req.url ?? "").replace(/^\/v1\//, "");
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method ?? "", path: p, body });
      res.setHeader("content-type", "application/json");
      if (p === "sys/auth") return res.end(JSON.stringify({ "jwt-cells/": { accessor: "auth_jwt_0123abcd" } }));
      if (p === "sys/mounts") return res.end(JSON.stringify({ data: Object.fromEntries(mounts.map((m) => [m, { type: "kv" }])) }));
      if (p === "gateway/config" && upgrading > 0) {
        upgrading -= 1;
        res.statusCode = 400;
        return res.end(JSON.stringify({ errors: ["Upgrading from non-versioned to versioned data. This backend will be unavailable for a brief period and will resume service shortly."] }));
      }
      if (p === "gateway/config" && req.method === "POST") config = { ...config, ...body };
      if (p === "gateway/config" && req.method === "GET") return res.end(JSON.stringify({ data: config }));
      if (p === "pki-gateway/issuers?list=true") {
        res.statusCode = 404;
        return res.end(JSON.stringify({ errors: [] }));
      }
      res.end("{}");
    });
  });
  return new Promise<{ server: Server; port: number; calls: Call[] }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, calls })),
  );
}

/**
 * cells.py's configure, its own code, against the stand-in. `instant` has its
 * waits between tries return at once, as the stand-in answers the next try
 * without one: two real seconds were all of the upgrading case (AFK-9667).
 */
async function configure(port: number, opts: { instant?: boolean } = {}): Promise<string> {
  const harness = `
import sys${opts.instant ? "\nimport time\ntime.sleep = lambda _s: None" : ""}
sys.argv = ["cells.py", "--context", "stand-in"]
sys.path.insert(0, ${JSON.stringify(CELLS)})
import cells
cells.configure("http://127.0.0.1:${port}", "root", "-----BEGIN PUBLIC KEY-----\\nstand-in\\n-----END PUBLIC KEY-----\\n")
`;
  const { stdout } = await promisify(execFile)("python3", ["-I", "-c", harness], { cwd: tmpdir(), encoding: "utf8" });
  return stdout;
}

let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
});

describe("cells.py keeps one version of each gateway slot (AFK-2974)", () => {
  it.each([
    ["a fresh OpenBao, where it mounts gateway/", []],
    ["an OpenBao whose gateway/ is already mounted", ["gateway/", "pki-gateway/"]],
  ])("sets max_versions 1 on %s, and prints what it reads back", async (_, mounts) => {
    const bao = await openbao(mounts);
    server = bao.server;
    const out = await configure(bao.port);
    const sets = bao.calls.filter((c) => c.path === "gateway/config" && c.method === "POST");
    expect(sets.map((c) => c.body)).toEqual([{ max_versions: 1 }]);
    const mounted = bao.calls.findIndex((c) => c.path === "sys/mounts/gateway");
    if (mounted >= 0) expect(bao.calls.indexOf(sets[0])).toBeGreaterThan(mounted);
    expect(out).toContain("✓ gateway/ max_versions 1\n");
  });
});

describe("cells.py on a gateway/ mount still upgrading to version 2 (AFK-3161)", () => {
  it("waits for the mount and sets max_versions once it answers", async () => {
    const bao = await openbao([], 2);
    server = bao.server;
    const out = await configure(bao.port, { instant: true });
    const sets = bao.calls.filter((c) => c.path === "gateway/config" && c.method === "POST");
    expect(sets).toHaveLength(3);
    expect(out).toContain("✓ gateway/ max_versions 1");
  });
});
