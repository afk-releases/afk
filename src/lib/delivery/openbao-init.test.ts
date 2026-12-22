import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// deploy/hub/openbao/init.py's --disposable mode (AFK-2146): a session's own
// init of an OpenBao that comes down with its cluster. Its recovery keys and
// root token stay in the script's memory, never printed or written; it does
// cells.py's set-up with that one root token, then revokes it.
const ROOT = path.join(__dirname, "../../..");
const INIT = path.join(ROOT, "deploy/hub/openbao/init.py");

const KEYS = ["recovery-key-one", "recovery-key-two", "recovery-key-three"];
const ROOT_TOKEN = "root-token-in-memory";

interface Seen {
  method: string;
  path: string;
  token: string | undefined;
  body: string;
}

// What the stand-in reads back once its node is active; every other path answers {}.
// sys/auth as OpenBao answers once cells.py has mounted its JWT auth.
const CANNED: Record<string, unknown> = { "sys/auth": { "jwt-cells/": { accessor: "auth_jwt_xxxxxxxx" } } };

/** A node not active yet turning a request away: a 307 to the active node's cluster address, or a 500 saying so. */
function turnAway(res: ServerResponse, p: string, redirect: boolean) {
  if (redirect) {
    res.writeHead(307, { location: `https://openbao-0.openbao-internal.invalid:8200/v1/${p}` });
    return res.end();
  }
  res.writeHead(500, { "content-type": "application/json" });
  return res.end(JSON.stringify({ errors: ["local node not active but active cluster node not found"] }));
}

/** A stand-in OpenBao on a port of its own, answering `init` with `answer`. */
function openbao(answer: unknown, standbyReads = 0, inactive = 0): Promise<{ server: Server; port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  let initialised = false;
  // As Raft answers before its election: a standby, for this many reads of sys/leader.
  let standby = standbyReads;
  // As a node that leads by Raft before its core turns active (AFK-10817): the init
  // arms `inactive` answers, past sys/seal-status and sys/leader, each a 307 to the
  // active node's cluster address, which no port-forward reaches, or a 500 saying it
  // isn't active.
  let notActive = 0;
  const server = createServer((req: IncomingMessage, res) => {
    const p = (req.url ?? "").replace(/^\/v1\//, "");
    const entry = { method: req.method ?? "", path: p, token: req.headers["x-vault-token"] as string | undefined, body: "" };
    seen.push(entry);
    req.on("data", (c: Buffer) => (entry.body += c.toString()));
    req.on("end", () => {
      const json = (body: unknown) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(body));
      };
      if (p === "sys/seal-status") return json({ initialized: initialised, sealed: false, type: "awskms" });
      if (p === "sys/init") {
        initialised = true;
        notActive = inactive;
        return json(answer);
      }
      if (p === "sys/leader") return json({ ha_enabled: true, is_self: standby-- <= 0 });
      return notActive-- > 0 ? turnAway(res, p, notActive % 2 === 1) : json(CANNED[p] ?? {});
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, seen })));
}

/** A kubectl that forwards to the stand-in, has no internal CA, and hands back a cells key; `pods` is what it lists of afk-hub's pods, null where that read fails. */
function fakeKubectl(dir: string, port: number, keyLate = 0, pods: string | null = "afk-hub-5d9c7b-x2x7q Pending ImagePullBackOff"): string {
  const forward = path.join(dir, "forward.mjs");
  writeFileSync(
    forward,
    `import net from "node:net";
const [local, target] = process.argv.slice(2).map(Number);
net.createServer((c) => { const u = net.connect(target, "127.0.0.1"); c.pipe(u); u.pipe(c); c.on("error", () => {}); u.on("error", () => {}); }).listen(local, "127.0.0.1");
`,
  );
  const kubectl = path.join(dir, "kubectl");
  writeFileSync(
    kubectl,
    `#!/bin/sh
echo "$@" >> "${dir}/kubectl.log"
case "$*" in
  *port-forward*) local=$(echo "$*" | sed -E 's/.* ([0-9]+):8200.*/\\1/'); exec node "${forward}" "$local" ${port} ;;
  *configmap*) exit 0 ;;
  *"get pods"*) ${pods === null ? "echo 'the server has asked for the client to provide credentials' >&2; exit 1" : `printf '${pods}\\n'`} ;;
  *openbao-jwt.pub.pem*)
    n=$(cat "${dir}/key-reads" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/key-reads"
    [ "$n" -ge ${keyLate} ] || { echo 'cat: no such file' >&2; exit 1; }
    printf -- '-----BEGIN PUBLIC KEY-----\\nxxxxxxxx\\n-----END PUBLIC KEY-----\\n' ;;
esac
`,
  );
  chmodSync(kubectl, 0o755);
  return dir;
}

// init.py as its own __main__, under a clock of the test's own: every 1 s sleep,
// its own and cells.py's, takes 70 ms, and every 2 s one 5 ms. The retries' bounds
// are counts, so they hold, and the seal-status wait's 30 tries of 1 s still give
// the port-forward's stand-in 2.1 s to start (Verification standard 5.9), while
// cells.py's 30 reads of a key that never comes take well under a second.
const UNDER_CLOCK = `
import runpy, sys, time
_sleep = time.sleep
time.sleep = lambda s: _sleep(0.07 if s < 2 else 0.005)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;

function run(dir: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("python3", ["-I", "-c", UNDER_CLOCK, INIT, ...args], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
}

let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
});

describe("init.py --disposable (AFK-2146)", () => {
  it("initialises, sets up the cells' auth, revokes the root token, and never shows a key or the token", async () => {
    const bao = await openbao({ recovery_keys_base64: KEYS, root_token: ROOT_TOKEN });
    server = bao.server;
    const dir = mkdtempSync(path.join(tmpdir(), "bao-init-"));
    fakeKubectl(dir, bao.port);
    const r = await run(dir, ["--context", "afk-example", "--kubeconfig", path.join(dir, "kubeconfig"), "--disposable"]);
    expect(r.code).toBe(0);
    for (const secret of [...KEYS, ROOT_TOKEN]) expect(r.out).not.toContain(secret);
    expect(r.out).toContain("recovery keys were dropped unseen");
    // The cells' JWT auth, with the root token, and the token revoked last.
    const withRoot = bao.seen.filter((s) => s.token === ROOT_TOKEN).map((s) => `${s.method} ${s.path}`);
    expect(withRoot).toContain("POST auth/jwt-cells/config");
    expect(withRoot).toContain("POST auth/kubernetes/role/snapshot");
    // The installation's export's role (AFK-2636), bound to afk/afk-export alone,
    // reading a mount of its own that no other policy written here reaches.
    expect(withRoot).toContain("POST sys/mounts/export");
    expect(withRoot).toContain("POST auth/kubernetes/role/export");
    const policies = bao.seen.filter((s) => s.token === ROOT_TOKEN && s.method === "PUT" && s.path.startsWith("sys/policies/acl/"));
    const exportPolicy = JSON.parse(policies.find((s) => s.path === "sys/policies/acl/export")!.body).policy as string;
    expect([...exportPolicy.matchAll(/path "([^"]+)"/g)].map((m) => m[1])).toEqual(["sys/storage/raft/snapshot", "export/data/signing", "export/data/seal"]);
    for (const other of policies.filter((s) => s.path !== "sys/policies/acl/export")) {
      for (const [, at] of JSON.parse(other.body).policy.matchAll(/path "([^"]+)"/g)) expect(at).not.toMatch(/^(export\/|\*|\+)/);
    }
    const role = JSON.parse(bao.seen.find((s) => s.path === "auth/kubernetes/role/export")!.body);
    expect(role).toMatchObject({ bound_service_account_names: ["afk-export"], bound_service_account_namespaces: ["afk"], token_policies: ["export"] });
    expect(withRoot.at(-1)).toBe("POST auth/token/revoke-self");
    // Every kubectl call names the kubeconfig and the context.
    const calls = readFileSync(path.join(dir, "kubectl.log"), "utf8").trim().split("\n");
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toMatch(/^--kubeconfig \S+\/kubeconfig --context afk-example /);
  }, 60_000);

  it("writes nothing until its node leads, unsealed while Raft still elects (AFK-6901)", async () => {
    const bao = await openbao({ recovery_keys_base64: KEYS, root_token: ROOT_TOKEN }, 2);
    server = bao.server;
    const dir = mkdtempSync(path.join(tmpdir(), "bao-init-"));
    fakeKubectl(dir, bao.port);
    const r = await run(dir, ["--context", "afk-example", "--kubeconfig", path.join(dir, "kubeconfig"), "--disposable"]);
    expect(r.code, r.out).toBe(0);
    const paths = bao.seen.map((s) => `${s.method} ${s.path}`);
    expect(paths.filter((s) => s === "GET sys/leader")).toHaveLength(3);
    expect(paths.lastIndexOf("GET sys/leader")).toBeLessThan(paths.findIndex((s) => s.startsWith("POST sys/mounts/")));
  }, 60_000);

  it("writes the mounts once its node turns active, through 307s and 500s that say it isn't yet (AFK-10817)", async () => {
    const bao = await openbao({ recovery_keys_base64: KEYS, root_token: ROOT_TOKEN }, 0, 4);
    server = bao.server;
    const dir = mkdtempSync(path.join(tmpdir(), "bao-init-"));
    fakeKubectl(dir, bao.port);
    const r = await run(dir, ["--context", "afk-example", "--kubeconfig", path.join(dir, "kubeconfig"), "--disposable"]);
    expect(r.code, r.out).toBe(0);
    const paths = bao.seen.map((s) => `${s.method} ${s.path}`);
    // The first reads and writes were turned away, and asked again until they were taken.
    expect(paths.filter((s) => s === "GET sys/mounts").length).toBeGreaterThan(1);
    for (const name of ["afk", "working", "environment", "delivery", "export"]) expect(paths).toContain(`POST sys/mounts/${name}`);
    expect(paths.at(-1)).toBe("POST auth/token/revoke-self");
    expect(r.out).not.toContain("openbao-internal");
  }, 60_000);

  it("waits for a cells key the server hasn't written yet, as one just rolled out may not have (AFK-6901)", async () => {
    const bao = await openbao({ recovery_keys_base64: KEYS, root_token: ROOT_TOKEN });
    server = bao.server;
    const dir = mkdtempSync(path.join(tmpdir(), "bao-init-"));
    fakeKubectl(dir, bao.port, 2);
    const r = await run(dir, ["--context", "afk-example", "--kubeconfig", path.join(dir, "kubeconfig"), "--disposable"]);
    expect(r.code, r.out).toBe(0);
    expect(Number(readFileSync(path.join(dir, "key-reads"), "utf8"))).toBeGreaterThan(2);
    expect(bao.seen.map((s) => s.path)).toContain("auth/jwt-cells/config");
  }, 60_000);

  it("initialises nothing while afk's server can't hand over its cells key, and names its pods' state (AFK-7133)", async () => {
    const bao = await openbao({ recovery_keys_base64: KEYS, root_token: ROOT_TOKEN });
    server = bao.server;
    const dir = mkdtempSync(path.join(tmpdir(), "bao-init-"));
    // Past cells.py's 30 tries: the server's pod never answers the exec.
    fakeKubectl(dir, bao.port, 99);
    const r = await run(dir, ["--context", "afk-example", "--kubeconfig", path.join(dir, "kubeconfig"), "--disposable"]);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain("nothing done");
    expect(r.out).toContain("afk-hub-5d9c7b-x2x7q Pending ImagePullBackOff");
    expect(r.out).not.toContain("Traceback");
    expect(bao.seen.map((s) => s.path)).not.toContain("sys/init");
  }, 60_000);

  it.each([
    [null, "its pods couldn't be read: the server has asked for the client to provide credentials"],
    ["", "no afk-hub pod in namespace afk"],
  ])("still stops having done nothing where reading afk-hub's pods gives %j (AFK-7133)", async (pods, said) => {
    const bao = await openbao({ recovery_keys_base64: KEYS, root_token: ROOT_TOKEN });
    server = bao.server;
    const dir = mkdtempSync(path.join(tmpdir(), "bao-init-"));
    fakeKubectl(dir, bao.port, 99, pods);
    const r = await run(dir, ["--context", "afk-example", "--disposable"]);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain(said);
    expect(r.out).toContain("nothing done");
    expect(r.out).not.toContain("Traceback");
    expect(bao.seen.map((s) => s.path)).not.toContain("sys/init");
  }, 60_000);

  it("keeps nothing of an answer it doesn't know, and says the OpenBao must be wiped", async () => {
    const bao = await openbao({ keys: KEYS, root_token: ROOT_TOKEN });
    server = bao.server;
    const dir = mkdtempSync(path.join(tmpdir(), "bao-init-"));
    fakeKubectl(dir, bao.port);
    const r = await run(dir, ["--context", "afk-example", "--disposable"]);
    expect(r.code).not.toBe(0);
    for (const secret of [...KEYS, ROOT_TOKEN]) expect(r.out).not.toContain(secret);
    expect(r.out).toContain("must be wiped and initialised again");
  }, 60_000);
});

describe("the export's own mount (AFK-2636)", () => {
  it("is named by no policy afk's scripts write but the export's", () => {
    const root = path.join(__dirname, "../../..");
    for (const file of ["deploy/hub/openbao/init.py", "deploy/hub/openbao/cells.py", "deploy/hub/openbao/board.py"]) {
      const text = readFileSync(path.join(root, file), "utf8");
      const paths = [...text.matchAll(/path \\?"([^"\\]+)\\?"/g)].map((m) => m[1]);
      expect(paths.length).toBeGreaterThan(0);
      const reaching = paths.filter((p) => /^(export\/|\*|\+)/.test(p));
      expect(reaching).toEqual(file.endsWith("init.py") ? ["export/data/signing", "export/data/seal"] : []);
    }
  });
});

