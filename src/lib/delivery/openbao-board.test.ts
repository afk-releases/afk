import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

// deploy/hub/openbao/board.py (AFK-5931): the board's jwt-board, its policies
// and roles, as a hub makes them. Its plan is run against a stand-in OpenBao
// that keeps what is written, so a second run reads the first one's writes.
const ROOT = path.join(__dirname, "../../..");
const SCRIPTS = path.join(ROOT, "deploy/hub/openbao");
const PUB = "-----BEGIN PUBLIC KEY-----\nboard-key\n-----END PUBLIC KEY-----\n";
const ROOT_TOKEN = "root-token-of-the-run";

interface Write {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

// The answers of a node that leads by Raft before its core turns active (AFK-10817):
// a 307 to the active node's cluster address, which no port-forward reaches, then a
// 500 saying it isn't active, by turns.
const NOT_ACTIVE: [number, Record<string, string>, string][] = [
  [307, { location: "https://openbao-0.openbao-internal.invalid:8200/v1/sys/auth" }, ""],
  [500, { "content-type": "application/json" }, JSON.stringify({ errors: ["local node not active but active cluster node not found"] })],
];

/** A stand-in OpenBao: the KV mounts init.py made, and whatever `state` holds besides; its first `inactive` answers are NOT_ACTIVE's. */
function openbao(state: Record<string, Record<string, unknown>> = {}, auths: Record<string, string> = {}, inactive = 0) {
  const store = new Map(Object.entries(state));
  const auth = new Map(Object.entries({ "kubernetes/": "auth_kubernetes_0", ...auths }));
  const writes: Write[] = [];
  let turnedAway = 0;
  const server = createServer((req, res) => {
    if (turnedAway < inactive) {
      const [status, headers, body] = NOT_ACTIVE[turnedAway++ % 2];
      req.resume();
      res.writeHead(status, headers);
      return res.end(body);
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const p = (req.url ?? "").replace(/^\/v1\//, "");
      const json = (status: number, body: unknown) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(body));
      };
      if (req.method !== "GET") {
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        writes.push({ method: req.method ?? "", path: p, body });
        if (p.startsWith("sys/auth/")) auth.set(`${p.slice("sys/auth/".length)}/`, "auth_jwt_new");
        else store.set(p, body);
        return json(204, {});
      }
      if (p === "sys/mounts") return json(200, { data: Object.fromEntries(["afk", "working", "environment", "delivery", "export"].map((m) => [`${m}/`, { type: "kv" }])) });
      if (p === "sys/auth") return json(200, { data: Object.fromEntries([...auth].map(([m, accessor]) => [m, { accessor }])) });
      const list = p.match(/^(.*)\?list=true$/);
      if (list) {
        const keys = [...store.keys()].filter((k) => k.startsWith(`${list[1]}/`)).map((k) => k.slice(list[1].length + 1));
        return keys.length ? json(200, { data: { keys } }) : json(404, { errors: [] });
      }
      const held = store.get(p);
      return held ? json(200, { data: held }) : json(404, { errors: [] });
    });
  });
  return new Promise<{ server: Server; port: number; writes: Write[]; store: typeof store; turnedAway: () => number }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, writes, store, turnedAway: () => turnedAway })),
  );
}

/**
 * board.py's plan, shown, and written where `apply`: its own code, with the stand-in's root,
 * under a clock of the test's own, whose every sleep, cells.py's call's 1 s in production, takes 70 ms.
 */
async function run(port: number, apply: boolean): Promise<string> {
  const harness = `
import sys, time
_sleep = time.sleep
time.sleep = lambda s: _sleep(0.07)
sys.argv = ["board.py", "--context", "stand-in"]
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import board
p, left = board.plan("http://127.0.0.1:${port}", ${JSON.stringify(ROOT_TOKEN)}, ${JSON.stringify(PUB)})
board.show(p, left)
if ${apply ? "True" : "False"}:
    for _, _, write in p.changes:
        write()
`;
  const { stdout } = await promisify(execFile)("python3", ["-I", "-c", harness], { encoding: "utf8", cwd: tmpdir() });
  return stdout;
}

let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
});

const paths = (policy: string) => [...policy.matchAll(/path "([^"]+)" \{ capabilities = \[([^\]]*)\] \}/g)].map((m) => [m[1], m[2]]);

describe("board.py on a hub with no jwt-board (AFK-5931)", () => {
  it("names what it would make, and its plan alone writes nothing", async () => {
    const bao = await openbao();
    server = bao.server;
    const out = await run(bao.port, false);
    expect(out.trim().split("\n")).toEqual([
      "+ auth jwt-board/ (JWT), for afk's server and its sessions",
      "+ jwt-board/config: trusts this hub's board key alone (RS256)",
      "+ policy server-board",
      "+ policy session-board",
      "+ role jwt-board/server",
      "+ role jwt-board/session",
    ]);
    expect(bao.writes).toEqual([]);
    expect(out).not.toContain(ROOT_TOKEN);
  });

  it("makes a board whose sessions read only their own working secrets, and whose server never reads them back", async () => {
    const bao = await openbao();
    server = bao.server;
    await run(bao.port, true);
    expect(bao.writes[0]).toMatchObject({ path: "sys/auth/jwt-board", body: { type: "jwt" } });
    expect(bao.store.get("auth/jwt-board/config")).toEqual({ jwt_validation_pubkeys: [PUB], jwt_supported_algs: ["RS256"] });
    const accessor = "auth_jwt_new";
    const session = paths(bao.store.get("sys/policies/acl/session-board")!.policy as string);
    const meta = (k: string) => `{{identity.entity.aliases.${accessor}.metadata.${k}}}`;
    expect(session).toEqual([
      [`working/data/board/products/${meta("product")}/${meta("job")}/*`, '"read"'],
      [`working/metadata/board/products/${meta("product")}/${meta("job")}/*`, '"list"'],
      [`working/data/board/clients/${meta("client")}/${meta("job")}/*`, '"read"'],
      [`working/metadata/board/clients/${meta("client")}/${meta("job")}/*`, '"list"'],
    ]);
    const serverPaths = paths(bao.store.get("sys/policies/acl/server-board")!.policy as string);
    for (const [at, caps] of serverPaths.filter(([at]) => at.startsWith("working/"))) {
      expect(at).toMatch(/^working\/(data|metadata)\/board\/\*$/);
      expect(caps).not.toContain('"read"');
    }
    // A client's delivery secret is deleted only on a person's Remove (AFK-8310): metadata, every version, never a data path's delete.
    expect(serverPaths.find(([at]) => at === "delivery/metadata/board/clients/*")?.[1]).toBe('"list", "delete"');
    expect(serverPaths.find(([at]) => at === "delivery/data/board/clients/*")?.[1]).not.toContain('"delete"');
    expect(bao.store.get("auth/jwt-board/role/server")).toMatchObject({ bound_subject: "afk-server", bound_claims: { kind: "server" }, token_policies: ["server-board"] });
    expect(bao.store.get("auth/jwt-board/role/session")).toMatchObject({
      bound_claims: { kind: "session" },
      user_claim: "alias",
      claim_mappings: { product: "product", client: "client", job: "job" },
      token_policies: ["session-board"],
    });
  });
});

describe("board.py on an OpenBao whose node isn't active yet (AFK-10817)", () => {
  it("asks again through cells.py's call until the node answers, follows no redirect, and writes what it would have", async () => {
    const steady = await openbao();
    server = steady.server;
    await run(steady.port, true);
    server.close();
    const bao = await openbao({}, {}, 4);
    server = bao.server;
    const out = await run(bao.port, true);
    expect({ turnedAway: bao.turnedAway(), writes: bao.writes, redirect: out.includes("openbao-internal") }).toEqual({ turnedAway: 4, writes: steady.writes, redirect: false });
  });
});

describe("board.py on a hub that already has it", () => {
  it("changes nothing a second time, keeps cells.py's release-signing, and names the M5's leftovers without touching them", async () => {
    const bao = await openbao({}, { "jwt-dev-2351/": "auth_jwt_tier" });
    server = bao.server;
    await run(bao.port, true);
    const role = bao.store.get("auth/jwt-board/role/server")!;
    // As OpenBao reads a role back: durations in seconds, and cells.py's policy added.
    bao.store.set("auth/jwt-board/role/server", { ...role, token_ttl: 900, token_max_ttl: 3600, token_policies: ["server-board", "release-signing"] });
    bao.store.set("auth/jwt-board/role/session", { ...bao.store.get("auth/jwt-board/role/session")!, token_period: 86400 });
    bao.store.set("sys/policies/acl/eso-afk", { policy: 'path "afk/data/cluster/backup-azure" { capabilities = ["read"] }' });
    bao.store.set("auth/kubernetes/role/eso-zot", { bound_service_account_names: ["openbao-reader"] });
    const before = bao.writes.length;
    const out = await run(bao.port, true);
    expect(out.trim().split("\n")).toEqual([
      "· auth jwt-dev-2351/: left from the M5, not managed here",
      "· policy eso-afk: left from the M5, not managed here",
      "· kubernetes role eso-zot: left from the M5, not managed here",
      "✓ no change: jwt-board, its policies and roles, and the KV mounts are as this script makes them",
    ]);
    expect(bao.writes.length).toBe(before);
  });

  it("names each drift it would put right, line by line and field by field", async () => {
    const bao = await openbao();
    server = bao.server;
    await run(bao.port, true);
    const policy = bao.store.get("sys/policies/acl/server-board")!.policy as string;
    bao.store.set("sys/policies/acl/server-board", { policy: policy.replace('clients/*" { capabilities = ["list", "delete"] }', 'clients/*" { capabilities = ["list"] }') });
    bao.store.set("auth/jwt-board/role/server", { ...bao.store.get("auth/jwt-board/role/server")!, token_ttl: 1800, token_policies: ["server-board", "default-extra"] });
    bao.store.set("auth/jwt-board/config", { jwt_validation_pubkeys: ["-----BEGIN PUBLIC KEY-----\nthe M5's\n-----END PUBLIC KEY-----"], jwt_supported_algs: ["RS256"] });
    const out = await run(bao.port, false);
    expect(out.trim().split("\n")).toEqual([
      "~ jwt-board/config: trusts another key; it would trust this hub's board key alone (RS256)",
      "~ policy server-board",
      '    - path "delivery/metadata/board/clients/*" { capabilities = ["list"] }',
      '    + path "delivery/metadata/board/clients/*" { capabilities = ["list", "delete"] }',
      "~ role jwt-board/server",
      '    token_policies: ["server-board", "default-extra"] → ["server-board"]',
      "    token_ttl: 1800s → 900s",
    ]);
  });
});

describe("board.py's command line", () => {
  /* AFK-10249: deploy/local/up.sh pipes the sample's two recovery keys, as it does to cells.py, so no prompt waits on a person. */
  it("takes the recovery keys from stdin with --keys-stdin, and asks for none", async () => {
    const harness = `
import json, sys, types
sys.argv = ["board.py", "--context", "stand-in", "--keys-stdin", "--yes"]
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import board, cells
got = {}
class Forward:
    def terminate(self): pass
cells.tls_context = lambda *a: None
cells.board_public_key = lambda: "pub"
cells.free_port = lambda: 1
cells.subprocess.Popen = lambda *a, **k: Forward()
cells.call = lambda *a, **k: {}
def generate_root(addr, keys=None):
    got["keys"] = keys
    return "root"
cells.generate_root = generate_root
board.plan = lambda addr, root, pub: (types.SimpleNamespace(changes=[]), [])
board.show = lambda p, left: None
board.main()
print(json.dumps(got))
`;
    const child = execFile("python3", ["-I", "-c", harness], { encoding: "utf8", cwd: tmpdir() });
    child.stdin!.end("key-one\nkey-two\n");
    const out = await new Promise<string>((resolve, reject) => {
      let text = "";
      child.stdout!.on("data", (c) => (text += c));
      child.on("close", (code) => (code === 0 ? resolve(text) : reject(new Error(`board.py exited ${code}`))));
    });
    expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({ keys: ["key-one", "key-two"] });
  });

  it("requires the hub's context, as cells.py does", async () => {
    const r = await promisify(execFile)("python3", ["-I", path.join(SCRIPTS, "board.py")], { encoding: "utf8", cwd: tmpdir() }).catch((e: { stderr: string; code: number }) => e);
    expect((r as { code: number }).code).not.toBe(0);
    expect((r as { stderr: string }).stderr).toContain("--context");
  });
});
