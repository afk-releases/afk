import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

// What each backup identity reaches (AFK-1984): deploy/hub/backup-reach.sh
// with kubectl stood in, and backup-reach/probe.py against a stand-in store
// that confines it as the bootstrap's condition does.
const DEPLOY = path.join(__dirname, "../../../deploy");

const jq = (() => {
  try {
    execFileSync("jq", ["--version"], { cwd: tmpdir(), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// A store answering as a condition confining the caller to `folder` would,
// for blobs that don't exist; `batchOuter` is what it answers a batch with.
const STORE = String.raw`
import http.server, json, os, re, runpy, sys, threading, urllib.parse
folder, batch_outer = sys.argv[2], int(sys.argv[3])
seen = []
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, body=b""):
        self.send_response(code); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path.endswith("/oauth2/v2.0/token"):
            return self.send(200, json.dumps({"access_token": "t"}).encode())
        seen.append(body.decode())
        if batch_outer != 202:
            return self.send(batch_outer)
        part = body.decode()
        # Blob Batch refuses a part carrying x-ms-version, or one without x-ms-date.
        if "x-ms-version:" in part or "x-ms-date:" not in part:
            return self.send(202, b"--r\r\nHTTP/1.1 400 X\r\nx-ms-error-code: InvalidHeaderValue\r\n\r\n--r--")
        name = urllib.parse.unquote(re.search(r"DELETE /c/(\S+) HTTP/1.1", part).group(1))
        status, code = ("404", "BlobNotFound") if name.startswith(folder) else ("403", "AuthorizationPermissionMismatch")
        self.send(202, f"--r\r\nHTTP/1.1 {status} X\r\nx-ms-error-code: {code}\r\n\r\n--r--".encode())
    def coded(self, code, error):
        self.send_response(code); self.send_header("x-ms-error-code", error); self.send_header("Content-Length", "0"); self.end_headers()
    def do_DELETE(self):
        # A Delete Container: the role decides, before the container's absence.
        assert self.path.startswith("/afk-reach-probe-") and self.path.endswith("?restype=container"), self.path
        assert self.headers["Authorization"] == "Bearer t"
        if os.environ.get("STORE_CONTAINER_DELETE") == "allowed":
            return self.coded(404, "ContainerNotFound")
        self.coded(403, "AuthorizationPermissionMismatch")
    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        if q.get("comp") == "list":
            return self.send(200 if q.get("prefix", "").startswith(folder) and q.get("prefix") else 403)
        self.send(404 if urllib.parse.unquote(u.path).startswith("/c/" + folder) else 403)
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=s.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{s.server_address[1]}"
open(os.environ["AZURE_FEDERATED_TOKEN_FILE"], "w").write("jwt")
os.environ.update(AZURE_AUTHORITY_HOST=base, AZURE_TENANT_ID="t", AZURE_CLIENT_ID="c", BLOB_BASE=base + "/c")
runpy.run_path(sys.argv[1], run_name="__main__")
for b in seen:
    assert "Authorization: Bearer t" in b and "x-ms-client-request-id: " in b, b
`;

const probe = (env: Record<string, string>, folder: string, batchOuter = 202) => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-reach-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const r = spawnSync("python3", ["-I", "-c", STORE, path.join(DEPLOY, "hub/backup-reach/probe.py"), folder, String(batchOuter)], {
    encoding: "utf8",
    cwd: dir,
    env: { ...process.env, ACCOUNT: "acct", CONTAINER: "c", AZURE_FEDERATED_TOKEN_FILE: path.join(dir, "jwt"), ...env },
  });
  expect(r.stderr).toBe("");
  return r.stdout.trim().split("\n");
};

describe("backup-reach/probe.py (AFK-1984, AFK-4438)", () => {
  it("sees a confined writer reach its folder and be refused outside it, retention's batch deletes included", () => {
    const lines = probe({ FOLDER: "hub-afk/", OUTSIDE: "openbao-hub/", BATCH: "1" }, "hub-afk");
    expect(lines).toEqual([
      "CHECK read-inside 404 404",
      "CHECK read-outside 403 403",
      "CHECK list-inside 200 200",
      "CHECK list-outside 403 403",
      "CHECK list-root 403 403",
      "CHECK batch-inside 202/404 202/404",
      "CHECK batch-outside 202/403 202/403",
      "CHECK container-delete 403 403",
    ]);
  });

  it("tells a role that can delete the container apart (AFK-4438)", () => {
    const lines = probe({ FOLDER: "hub-afk/", OUTSIDE: "openbao-hub/", BATCH: "1", STORE_CONTAINER_DELETE: "allowed" }, "hub-afk");
    expect(lines.slice(-1)).toEqual(["CHECK container-delete 404:ContainerNotFound 403"]);
  });

  it("names a part's error code where the part is answered otherwise than expected", () => {
    const lines = probe({ FOLDER: "hub-afk/", OUTSIDE: "openbao-hub/", BATCH: "1" }, "");
    expect(lines.slice(-3, -1)).toEqual(["CHECK batch-inside 202/404 202/404", "CHECK batch-outside 202/404:BlobNotFound 202/403"]);
  });

  it("tells a refused batch request apart, as a condition refusing the outer request would show it", () => {
    const lines = probe({ FOLDER: "hub-afk/", OUTSIDE: "openbao-hub/", BATCH: "1" }, "hub-afk", 403);
    expect(lines.slice(-3, -1)).toEqual(["CHECK batch-inside 403/None 202/404", "CHECK batch-outside 403/None 202/403"]);
  });

  it("sends no batch or container delete for a reader, and shows an unconfined one reaching outside", () => {
    const lines = probe({ FOLDER: "hub-afk/", OUTSIDE: "openbao-hub/", BATCH: "0" }, "");
    expect(lines).toEqual([
      "CHECK read-inside 404 404",
      "CHECK read-outside 404 403",
      "CHECK list-inside 200 200",
      "CHECK list-outside 200 403",
      "CHECK list-root 403 403",
    ]);
  });
});

describe.skipIf(!jq)("backup-reach.sh (AFK-1984)", () => {
  // kubectl stood in: each pod's log is what `logs` names for its namespace.
  // az stood in too: `shared` is what it reads of allowSharedKeyAccess.
  const run = (opts: { env?: string; dest?: string; drillExists?: boolean; shared?: string; logs?: Record<string, string> } = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-reach-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, "hub"));
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(
      path.join(dir, "hub/hub.env"),
      opts.env ??
        "AFK_KUBE_CONTEXT=afk-example\nAFK_SNAPSHOT_ACCOUNT=acct\nAFK_SNAPSHOT_CONTAINER=pgbackups\nAFK_SNAPSHOT_PREFIX=openbao-example-hub/\nAFK_RESTORE_DRILL_CLIENT_ID=11111111-1111-1111-1111-111111111111\nAFK_SUBSCRIPTION=sub-example\n",
    );
    writeFileSync(path.join(dir, "pg.json"), JSON.stringify({ spec: { plugins: [{ name: "barman-cloud.cloudnative-pg.io", parameters: { serverName: "example-hub" } }] } }));
    const reads = "CHECK read-inside 404 404\nCHECK read-outside 403 403\nCHECK list-inside 200 200\nCHECK list-outside 403 403\nCHECK list-root 403 403\n";
    const writer = `${reads}CHECK batch-inside 202/404 202/404\nCHECK batch-outside 202/403 202/403\nCHECK container-delete 403 403\n`;
    const reader = reads;
    const logs = { afk: writer, openbao: writer, "afk-restore-drill": reader, ...opts.logs };
    for (const [ns, log] of Object.entries(logs)) writeFileSync(path.join(dir, `log-${ns}`), log);
    writeFileSync(
      path.join(dir, "bin/kubectl"),
      `#!/bin/sh
echo "$*" >> "${dir}/calls"
ns=$(echo "$*" | sed -n 's/.* -n \\([^ ]*\\) .*/\\1/p')
case "$*" in
  *" apply "*) cat >> "${dir}/applied.json" ;;
  *"get objectstore"*) printf %s '${opts.dest ?? "https://acct.blob.core.windows.net/pgbackups"}' ;;
  *"get cluster.postgresql.cnpg.io afk-pg -o json"*) cat "${dir}/pg.json" ;;
  *"get namespace afk-restore-drill"*) ${opts.drillExists ? "exit 0" : "exit 1"} ;;
  *"jsonpath={.status.phase}"*) echo Succeeded ;;
  *" logs "*) cat "${dir}/log-$ns" ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(dir, "bin/az"),
      `#!/bin/sh
echo "az $*" >> "${dir}/calls"
echo ${opts.shared ?? "false"}
`,
      { mode: 0o755 },
    );
    const r = spawnSync("bash", [path.join(DEPLOY, "hub/backup-reach.sh"), path.join(dir, "hub")], {
      encoding: "utf8",
      cwd: dir,
      env: { ...process.env, PATH: `${path.join(dir, "bin")}:${process.env.PATH}` },
    });
    const read = (f: string) => {
      try {
        return readFileSync(path.join(dir, f), "utf8");
      } catch {
        return "";
      }
    };
    const pods = read("applied.json")
      .split(/\n(?=\{)/)
      .filter(Boolean)
      .map((p) => JSON.parse(p));
    return { out: r.stdout, pods, calls: read("calls") };
  };

  it("runs each identity's pod as its service account, in its folder against another's, and passes on every refusal", () => {
    const { out, pods, calls } = run();
    expect(out).toMatch(/RESULT passed/);
    const env = (p: any) => Object.fromEntries(p.spec.containers[0].env.map((e: any) => [e.name, e.value]));
    expect(pods.map((p) => [p.metadata.namespace, p.spec.serviceAccountName, env(p).FOLDER, env(p).OUTSIDE, env(p).BATCH])).toEqual([
      ["afk", "afk-pg", "example-hub/", "openbao-example-hub/", "1"],
      ["openbao", "openbao", "openbao-example-hub/", "example-hub/", "1"],
      ["afk-restore-drill", "afk-pg-drill", "example-hub/", "openbao-example-hub/", "0"],
    ]);
    for (const p of pods) expect(p.metadata.labels).toEqual({ "azure.workload.identity/use": "true" });
    expect(calls).toMatch(/annotate serviceaccount afk-pg-drill azure.workload.identity\/client-id=11111111-1111-1111-1111-111111111111/);
    expect(calls).toMatch(/delete namespace afk-restore-drill/);
    expect(out).toMatch(/^openbao +batch-outside +202\/403 +expected 202\/403 +ok$/m);
    expect(out).toMatch(/^afk-pg +container-delete +403 +expected 403 +ok$/m);
    expect(calls).toMatch(/az storage account show --subscription sub-example -n acct --query allowSharedKeyAccess -o tsv/);
    expect(out).toMatch(/^account +shared-key +false +expected false +ok$/m);
  });

  it("fails where the account still takes a shared key (AFK-4438)", () => {
    const { out } = run({ shared: "true" });
    expect(out).toMatch(/^account +shared-key +true +expected false +WRONG$/m);
    expect(out).toMatch(/RESULT failed/);
  });

  it("fails where an identity reaches outside its folder", () => {
    const { out } = run({ logs: { openbao: "CHECK read-outside 404 403\n" } });
    expect(out).toMatch(/^openbao +read-outside +404 +expected 403 +WRONG$/m);
    expect(out).toMatch(/RESULT failed/);
  });

  it("leaves a running drill's namespace alone", () => {
    const { out, pods, calls } = run({ drillExists: true });
    expect(out).toMatch(/RESULT failed: namespace afk-restore-drill exists/);
    expect(pods).toEqual([]);
    expect(calls).not.toMatch(/delete namespace/);
  });

  it("refuses an archive that isn't an Azure container's root", () => {
    expect(run({ dest: "s3://bucket/example-hub" }).out).toMatch(/RESULT failed: afk-pg archives to s3:\/\/bucket\/example-hub/);
  });
});
