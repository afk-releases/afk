import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { stampStandIn } from "../../../cell-agent/chart-image.fixture";

// The charts and scripts on EKS beside AKS (AFK-2143): `cloud: aws`.
const ROOT = path.join(__dirname, "../../..");
const DEPLOY = path.join(ROOT, "deploy");
const EXAMPLE = path.join(ROOT, "examples/azure");

const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// snapshot.py's functions, driven from a few lines of Python with its network stood in.
const snapshot = (script: string, env: Record<string, string>) => {
  const r = spawnSync("python3", ["-I", "-c", script, path.join(DEPLOY, "hub/openbao/snapshot.py")], {
    encoding: "utf8",
    env: { ...process.env, AFK_SNAPSHOT_BUCKET: "", AFK_SNAPSHOT_PREFIX: "openbao-x/", ...env },
  });
  expect(r.stderr).toBe("");
  return r.stdout;
};
const LOAD = `import importlib.util, sys, datetime as dt
spec = importlib.util.spec_from_file_location("snap", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
`;

describe("OpenBao's snapshot on S3 (AFK-2143)", () => {
  it("signs a request as AWS's own SigV4 examples do", () => {
    const out = snapshot(
      `${LOAD}creds = {"key": "AKIAIOSFODNN7EXAMPLE", "secret": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"}
now = dt.datetime(2013, 5, 24, tzinfo=dt.timezone.utc)
e = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
h = {"host": "examplebucket.s3.amazonaws.com", "x-amz-content-sha256": e, "x-amz-date": "20130524T000000Z"}
print(m.sigv4("GET", "https://examplebucket.s3.amazonaws.com/test.txt", "us-east-1", "s3", creds, {**h, "Range": "bytes=0-9"}, e, now))
print(m.sigv4("GET", "https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J", "us-east-1", "s3", creds, h, e, now))`,
      { AFK_SNAPSHOT_BUCKET: "examplebucket", AFK_SNAPSHOT_REGION: "us-east-1" },
    );
    const [get, list] = out.trim().split("\n");
    expect(get).toMatch(/SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
    expect(list).toMatch(/Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
  });

  // main() with OpenBao and the store stood in: what it asks of each, in order.
  const run = (store: string, env: Record<string, string>) =>
    snapshot(
      `${LOAD}calls = []
m.open = lambda p, *a: type("F", (), {"read": lambda self: "jwt"})()
def bao(method, path, token=None, body=None, raw=False):
    calls.append(f"bao {method} {path}"); return b"SNAP" if raw else {"auth": {"client_token": "t"}}
m.bao = bao
old, other = "openbao-x/20000101T000000Z.snap", "openbao-y/20000101T000000Z.snap"
${store}
m.main()
for c in calls: print(c)`,
      env,
    )
      .trim()
      .split("\n")
      .filter((l) => !l.startsWith("✓"))
      .map((l) => l.replace("openbao-x/20000101T000000Z", "OLD").replace(/\d{8}T\d{6}Z/g, "NOW").trimEnd());

  it("uploads to S3 and prunes only its own prefix's old snapshots, page by page", () => {
    const ns = `xmlns="http://s3.amazonaws.com/doc/2006-03-01/"`;
    expect(
      run(
        `m.aws_credentials = lambda: {"key": "k", "secret": "s", "token": "t"}
pages = ['<ListBucketResult ${ns}><Contents><Key>' + old + '</Key></Contents><NextContinuationToken>n</NextContinuationToken></ListBucketResult>',
         '<ListBucketResult ${ns}><Contents><Key>' + other + '</Key></Contents></ListBucketResult>']
def s3(creds, method, name="", query="", data=None, headers=None):
    calls.append(f"s3 {method} {name} {query} {sorted((headers or {}))}"); return pages.pop(0).encode() if method == "GET" else b""
m.s3 = s3`,
        { AFK_SNAPSHOT_BUCKET: "b", AFK_SNAPSHOT_REGION: "eu-west-2" },
      ),
    ).toEqual([
      "bao POST auth/kubernetes/login",
      "bao GET sys/storage/raft/snapshot",
      "bao POST auth/token/revoke-self",
      "s3 PUT openbao-x/NOW.snap  ['content-type', 'x-amz-checksum-sha256']",
      "s3 GET  list-type=2&prefix=openbao-x%2F []",
      "s3 GET  continuation-token=n&list-type=2&prefix=openbao-x%2F []",
      "s3 DELETE OLD.snap  []",
    ]);
  });

  it("still uploads to Blob, and prunes there as before, where no bucket is named", () => {
    expect(
      run(
        `m.storage_token = lambda: "tok"
def az(token, method, name="", query="", data=None, headers=None):
    calls.append(f"az {method} {name} {query}")
    return ("<E><Blobs><Blob><Name>" + old + "</Name></Blob><Blob><Name>" + other + "</Name></Blob></Blobs></E>").encode() if method == "GET" else b""
m.azure = az`,
        { AFK_SNAPSHOT_ACCOUNT: "acct", AFK_SNAPSHOT_CONTAINER: "c" },
      ),
    ).toEqual([
      "bao POST auth/kubernetes/login",
      "bao GET sys/storage/raft/snapshot",
      "bao POST auth/token/revoke-self",
      "az PUT openbao-x/NOW.snap",
      "az GET  restype=container&comp=list&prefix=openbao-x/",
      "az DELETE OLD.snap",
    ]);
  });
});

// aws_credentials() with the network stood in (AFK-2146): Pod Identity's agent where EKS gave the
// pod its environment, IRSA's STS exchange where it didn't.
describe("OpenBao's snapshot credentials on EKS (AFK-2146)", () => {
  const creds = (env: Record<string, string>, calls = 1) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-creds-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const token = path.join(dir, "token");
    writeFileSync(token, "token-1\n");
    const out = snapshot(
      `${LOAD}import io, json, os, urllib.parse
class Res(io.BytesIO):
    def __enter__(self): return self
    def __exit__(self, *a): pass
seen = []
def urlopen(req, timeout=None, context=None):
    if isinstance(req, str):
        q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(req).query))
        seen.append(f"sts {urllib.parse.urlsplit(req).netloc} {q['Action']} {q['RoleArn']} {q['WebIdentityToken']}")
        return Res(b'<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>IK</AccessKeyId><SecretAccessKey>IS</SecretAccessKey><SessionToken>IT</SessionToken></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>')
    seen.append(f"{req.get_method()} {req.full_url} {req.get_header('Authorization')}")
    return Res(json.dumps({"AccessKeyId": "PK", "SecretAccessKey": "PS", "Token": "PT", "Expiration": "2026-10-28T12:00:00Z"}).encode())
m.urllib.request.urlopen = urlopen
for i in range(${calls}):
    try:
        print(json.dumps(m.aws_credentials(), separators=(",", ":")))
    except RuntimeError as e:
        print(f"refused: {e}")
    with open(os.environ["TOKEN_FILE"], "w") as f: f.write(f"token-{i + 2}\\n")
for c in seen: print(c)`,
      {
        AFK_SNAPSHOT_BUCKET: "b",
        AFK_SNAPSHOT_REGION: "eu-west-2",
        TOKEN_FILE: token,
        AWS_CONTAINER_CREDENTIALS_FULL_URI: "",
        AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "",
        AWS_ROLE_ARN: "",
        AWS_WEB_IDENTITY_TOKEN_FILE: "",
        ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace("$TOKEN", token)])),
      },
    );
    return out.trim().split("\n");
  };
  const POD = {
    AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials",
    AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "$TOKEN",
  };

  it("takes Pod Identity's keys from the agent, the token read afresh for each", () => {
    expect(creds(POD, 2)).toEqual([
      JSON.stringify({ key: "PK", secret: "PS", token: "PT" }),
      JSON.stringify({ key: "PK", secret: "PS", token: "PT" }),
      "GET http://169.254.170.23/v1/credentials token-1",
      "GET http://169.254.170.23/v1/credentials token-2",
    ]);
  });

  it("prefers Pod Identity where IRSA's environment is there too", () => {
    const out = creds({ ...POD, AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/openbao", AWS_WEB_IDENTITY_TOKEN_FILE: "$TOKEN" });
    expect(out).toEqual([JSON.stringify({ key: "PK", secret: "PS", token: "PT" }), "GET http://169.254.170.23/v1/credentials token-1"]);
  });

  it("sends the token to no address but the agent's, or https", () => {
    for (const uri of ["http://example.com/v1/credentials", "http://169.254.169.254/latest/meta-data/", "file:///etc/passwd"]) {
      const out = creds({ ...POD, AWS_CONTAINER_CREDENTIALS_FULL_URI: uri });
      expect(out).toEqual([expect.stringMatching(/^refused: AWS_CONTAINER_CREDENTIALS_FULL_URI is .*: not Pod Identity's agent/)]);
    }
    expect(creds({ ...POD, AWS_CONTAINER_CREDENTIALS_FULL_URI: "https://creds.example.com/v1" })).toEqual([
      JSON.stringify({ key: "PK", secret: "PS", token: "PT" }),
      "GET https://creds.example.com/v1 token-1",
    ]);
  });

  it("falls back to IRSA's web identity through STS where Pod Identity's environment is absent", () => {
    const out = creds({ AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/openbao", AWS_WEB_IDENTITY_TOKEN_FILE: "$TOKEN" });
    expect(out).toEqual([
      JSON.stringify({ key: "IK", secret: "IS", token: "IT" }),
      "sts sts.eu-west-2.amazonaws.com AssumeRoleWithWebIdentity arn:aws:iam::111122223333:role/openbao token-1",
    ]);
  });
});

// restore.py's snapshot() with kubectl stood in (AFK-3006): the CronJob it reads, the fetch pod it
// makes, and the script it runs there, run here against a stubbed S3 and STS.
const restore = (cronEnv: Record<string, string>, extraArgs: string[] = [], identity: "pod" | "irsa" = "pod") => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-restore-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const script = String.raw`import importlib.util, io, json, os, subprocess, sys, urllib.parse, urllib.request
path, extra = sys.argv[1], json.loads(sys.argv[2])
sys.argv = [path, "--context", "afk-example", *extra]
spec = importlib.util.spec_from_file_location("restore", path); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
cron = {"spec": {"jobTemplate": {"spec": {"template": {"spec": {"containers": [{"env": [{"name": k, "value": v} for k, v in json.loads(os.environ["CRON_ENV"]).items()]}]}}}}}}
pod, calls = {}, []
def kubectl(*args, input=None):
    if args[:2] == ("apply", "-f"): pod.update(json.loads(input))
    return json.dumps(cron).encode() if "cronjob" in args else b""
m.kubectl = kubectl
S3 = "{http://s3.amazonaws.com/doc/2006-03-01/}"
def listing(keys, token=None):
    body = "".join(f"<Contents><Key>{k}</Key></Contents>" for k in keys)
    more = f"<NextContinuationToken>{token}</NextContinuationToken>" if token else ""
    return f'<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">{body}{more}</ListBucketResult>'.encode()
class Res(io.BytesIO):
    def __enter__(self): return self
    def __exit__(self, *a): pass
def urlopen(req, timeout=None, context=None):
    url = req if isinstance(req, str) else req.full_url
    u = urllib.parse.urlsplit(url); q = dict(urllib.parse.parse_qsl(u.query))
    if u.netloc == "169.254.170.23":
        calls.append(f"pod-identity {req.get_method()} {url} {req.get_header('Authorization')}")
        return Res(json.dumps({"AccessKeyId": "AK", "SecretAccessKey": "SK", "Token": "ST", "Expiration": "2026-10-28T12:00:00Z"}).encode())
    if u.netloc == "sts.eu-west-2.amazonaws.com":
        calls.append(f"sts {q['Action']} {q['RoleArn']} {q['WebIdentityToken']}")
        return Res(b'<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>AK</AccessKeyId><SecretAccessKey>SK</SecretAccessKey><SessionToken>ST</SessionToken></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>')
    h = {k.lower(): v for k, v in req.header_items()}
    signed = h["authorization"].startswith("AWS4-HMAC-SHA256 Credential=AK/") and h["x-amz-security-token"] == "ST"
    calls.append(f"{req.get_method()} {u.netloc}{u.path} {u.query} signed={signed}")
    if q.get("list-type") == "2" and "continuation-token" not in q:
        return Res(listing(["openbao-x/20261001T023000Z.snap", "openbao-x/notes.txt"], "n"))
    if q.get("list-type") == "2":
        return Res(listing(["openbao-x/20261026T023000Z.snap", "openbao-x/20261025T023000Z.snap"]))
    return Res(b"SNAP:" + u.path.encode())
def run(cmd, input=None, capture_output=False, **kw):
    if "exec" not in cmd:
        return subprocess.CompletedProcess(cmd, 0, b"", b"")
    if "azure.workload.identity/use" in pod["metadata"]["labels"]:
        calls.append("azure fetch")  # Azure's own script, as it was: only which it is.
        return subprocess.CompletedProcess(cmd, 0, b"AZ", b"openbao/20261026T023000Z.snap\n" if input.decode() == m.FETCH_AZURE else b"?\n")
    env = {e["name"]: e["value"] for e in pod["spec"]["containers"][0]["env"]}
    if os.environ["IDENTITY"] == "pod":
        # What EKS adds to a pod whose service account has a Pod Identity association.
        env.update(AWS_CONTAINER_CREDENTIALS_FULL_URI="http://169.254.170.23/v1/credentials", AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE=os.environ["TOKEN_FILE"])
    else:
        # What EKS's IRSA webhook adds to a pod of an annotated service account.
        env.update(AWS_ROLE_ARN="arn:aws:iam::111122223333:role/openbao", AWS_WEB_IDENTITY_TOKEN_FILE=os.environ["TOKEN_FILE"])
    saved, out, err = dict(os.environ), io.BytesIO(), io.StringIO()
    for k in ("AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", "AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE"):
        os.environ.pop(k, None)
    os.environ.update(env)
    stdout, stderr, real = sys.stdout, sys.stderr, urllib.request.urlopen
    sys.stdout, sys.stderr = type("Out", (io.StringIO,), {"buffer": out})(), err
    urllib.request.urlopen, code = urlopen, 0
    try:
        exec(compile(input.decode(), "fetch", "exec"), {"__name__": "__main__"})
    except SystemExit as e:
        code = 1; print(e, file=sys.stderr)
    finally:
        sys.stdout, sys.stderr, urllib.request.urlopen = stdout, stderr, real
        os.environ.clear(); os.environ.update(saved)
    return subprocess.CompletedProcess(cmd, code, out.getvalue(), err.getvalue().encode())
m.subprocess.run = run
data, what = m.snapshot()
print(json.dumps({"data": data.decode(), "what": what, "calls": calls, "pod": pod}))`;
  const token = path.join(dir, "token");
  writeFileSync(token, `${identity}-jwt`);
  const r = spawnSync("python3", ["-I", "-c", script, path.join(DEPLOY, "hub/openbao/restore.py"), JSON.stringify(extraArgs)], {
    encoding: "utf8",
    env: { ...process.env, CRON_ENV: JSON.stringify(cronEnv), TOKEN_FILE: token, IDENTITY: identity },
  });
  expect(r.stderr).toBe("");
  return JSON.parse(r.stdout) as { data: string; what: string; calls: string[]; pod: any };
};

describe("OpenBao's restore on S3 (AFK-3006)", () => {
  const S3_CRON = { AFK_SNAPSHOT_BUCKET: "afk-example-backups", AFK_SNAPSHOT_REGION: "eu-west-2", AFK_SNAPSHOT_PREFIX: "openbao-x/" };
  const HOST = "afk-example-backups.s3.eu-west-2.amazonaws.com";

  it("fetches the newest of its prefix's snapshots, every page listed, as openbao/openbao's Pod Identity role (AFK-2146)", () => {
    const out = restore(S3_CRON);
    expect(out.calls).toEqual([
      "pod-identity GET http://169.254.170.23/v1/credentials pod-jwt",
      `GET ${HOST}/ list-type=2&prefix=openbao-x%2F signed=True`,
      `GET ${HOST}/ continuation-token=n&list-type=2&prefix=openbao-x%2F signed=True`,
      `GET ${HOST}/openbao-x/20261026T023000Z.snap  signed=True`,
    ]);
    expect(out.data).toBe("SNAP:/openbao-x/20261026T023000Z.snap");
    expect(out.what).toBe("s3://afk-example-backups/openbao-x/20261026T023000Z.snap");
    expect(out.pod.metadata.labels).toEqual({});
    expect(out.pod.spec.serviceAccountName).toBe("openbao");
    expect(out.pod.spec.containers[0].env).toEqual([
      { name: "AFK_SNAPSHOT_BUCKET", value: "afk-example-backups" },
      { name: "AFK_SNAPSHOT_REGION", value: "eu-west-2" },
      { name: "AFK_SNAPSHOT_PREFIX", value: "openbao-x/" },
      { name: "BLOB", value: "" },
    ]);
  });

  it("fetches as openbao/openbao's IRSA role where EKS gave the pod IRSA's token instead", () => {
    const out = restore(S3_CRON, [], "irsa");
    expect(out.calls).toEqual([
      "sts AssumeRoleWithWebIdentity arn:aws:iam::111122223333:role/openbao irsa-jwt",
      `GET ${HOST}/ list-type=2&prefix=openbao-x%2F signed=True`,
      `GET ${HOST}/ continuation-token=n&list-type=2&prefix=openbao-x%2F signed=True`,
      `GET ${HOST}/openbao-x/20261026T023000Z.snap  signed=True`,
    ]);
    expect(out.data).toBe("SNAP:/openbao-x/20261026T023000Z.snap");
  });

  it("fetches the object --blob names without listing", () => {
    const out = restore(S3_CRON, ["--blob", "openbao-x/20261001T023000Z.snap"]);
    expect(out.calls.slice(1)).toEqual([`GET ${HOST}/openbao-x/20261001T023000Z.snap  signed=True`]);
    expect(out.what).toBe("s3://afk-example-backups/openbao-x/20261001T023000Z.snap");
  });

  // With no --blob, the M5's fresh snapshot after its moved mark: openbao-restore.test.ts (AFK-3356).
  it("still fetches the M5's snapshots from Blob, as Azure's workload identity, where the CronJob names an account", () => {
    const out = restore({ AFK_SNAPSHOT_ACCOUNT: "acct", AFK_SNAPSHOT_CONTAINER: "c", AFK_SNAPSHOT_PREFIX: "openbao-x/" }, ["--blob", "openbao/20261026T023000Z.snap"]);
    expect(out.pod.metadata.labels).toEqual({ "azure.workload.identity/use": "true" });
    expect(out.pod.spec.containers[0].env).toEqual([
      { name: "ACCOUNT", value: "acct" },
      { name: "CONTAINER", value: "c" },
      { name: "PREFIX", value: "openbao/" },
      { name: "BLOB", value: "openbao/20261026T023000Z.snap" },
    ]);
    expect(out.calls).toEqual(["azure fetch"]);
    expect(out.what).toBe("acct/c/openbao/20261026T023000Z.snap");
  });
});

// restore-drill.sh with kubectl stood in (AFK-3006): what it applies, on each cloud.
const jq = (() => {
  try {
    execFileSync("jq", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!jq)("afk-pg's restore drill on each cloud (AFK-3006)", () => {
  // The cell fence's hold on the namespace, as its admission policy and a probe pod show it (AFK-6561): absent, as on a
  // cell that fences nothing, unless named.
  type Fence = { refused: boolean; phase: "Succeeded" | "Failed" };
  const HELD = "a NetworkPolicy a session's identity writes in a fenced namespace has no egress rule";
  // The M5's afk-pg was made by initdb; the hub's own was recovered from the M5's archive (AFK-3958).
  const run = (env: string, dest: string, bootstrap: object = { initdb: { database: "afk" } }, fence?: Fence) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-drill-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, "hub"));
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "hub/hub.env"), `AFK_KUBE_CONTEXT=afk-example\n${env}`);
    const pg = {
      spec: {
        plugins: [{ name: "barman-cloud.cloudnative-pg.io", parameters: { serverName: "afk-pg-1" } }],
        imageName: "ghcr.io/cloudnative-pg/postgresql:17",
        bootstrap,
        storage: { size: "20Gi", storageClass: "a-class" },
        walStorage: { size: "5Gi" },
      },
    };
    const backups = { items: [{ metadata: { name: "b1" }, spec: { cluster: { name: "afk-pg" } }, status: { phase: "completed", startedAt: "2026-10-26T00:00:00Z", stoppedAt: "2026-10-26T00:10:00Z" } }] };
    writeFileSync(path.join(dir, "pg.json"), JSON.stringify(pg));
    writeFileSync(path.join(dir, "backups.json"), JSON.stringify(backups));
    const policy = { spec: { variables: [{ name: "fenced", expression: '[{"identity":"ops-manager","namespace":"afk-restore-drill"}]' }], validations: [{ message: HELD }] } };
    writeFileSync(path.join(dir, "vap.json"), fence ? JSON.stringify(policy) : "");
    // Answers the drill's reads, keeps what it applies and the calls it makes, and has the cluster never come Ready.
    writeFileSync(
      path.join(dir, "bin/kubectl"),
      `#!/bin/sh
echo "$*" >> "${dir}/calls.log"
case "$*" in
  *"get validatingadmissionpolicy afk-sessions-kube"*) cat "${dir}/vap.json" ;;
  *"--dry-run=server"*) ${fence?.refused ? `echo "denied request: ${HELD}" >&2; exit 1` : "echo created"} ;;
  *" apply -f - "*|*" apply -f -") cat > "${dir}/probe.yaml" ;;
  *"get pod fence-probe"*) printf ${fence?.phase ?? "Failed"} ;;
  *"logs fence-probe"*) echo "probe: github.com not resolved" ;;
  *" -l afk.dev-squad.com/drill=fence "*) cat > "${dir}/fence.yaml" ;;
  *" apply "*) cat > "${dir}/applied.yaml" ;;
  *"get cluster.postgresql.cnpg.io afk-pg -o json"*) cat "${dir}/pg.json" ;;
  *"get objectstore"*) printf %s '${dest}' ;;
  *"get backups"*) cat "${dir}/backups.json" ;;
  *"auth can-i"*) echo yes ;;
  *" wait "*) exit 1 ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    const r = spawnSync("bash", [path.join(DEPLOY, "hub/restore-drill.sh"), path.join(dir, "hub")], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${path.join(dir, "bin")}:${process.env.PATH}` },
    });
    const read = (f: string) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), "utf8") : "");
    return { stdout: r.stdout, calls: read("calls.log").split("\n"), probe: read("probe.yaml"), applied: read("applied.yaml") };
  };
  const drill = (env: string, dest: string, bootstrap?: object, fence?: Fence) => {
    const r = run(env, dest, bootstrap, fence);
    expect(r.stdout).toMatch(/RESULT failed: the drill cluster wasn't Ready within 2 hours/);
    const all = parseAllDocuments(r.applied).map((d) => d.toJS());
    return (kind: string) => all.find((d) => d.kind === kind);
  };
  const AZURE = "AFK_RESTORE_DRILL_CLIENT_ID=11111111-1111-1111-1111-111111111111\n";
  const BLOB = "https://acct.blob.core.windows.net/pgbackups/example-hub";

  describe("probes the cell fence's hold on where its pods send, before anything reads the backups (AFK-6561)", () => {
    it("applies the fence's objects alone first, probes, and only then the drill", () => {
      const r = run(AZURE, BLOB, undefined, { refused: true, phase: "Succeeded" });
      expect(r.stdout).toMatch(/RESULT failed: the drill cluster wasn't Ready/);
      expect(r.stdout).toContain("probe: github.com not resolved");
      const at = (re: RegExp) => r.calls.findIndex((c) => re.test(c));
      expect(at(/apply --server-side .* -l afk.dev-squad.com\/drill=fence/)).toBeGreaterThan(-1);
      expect(at(/apply --server-side .* -l afk.dev-squad.com\/drill=fence/)).toBeLessThan(at(/--dry-run=server/));
      expect(at(/--dry-run=server/)).toBeLessThan(at(/apply -f -$/));
      expect(at(/apply -f -$/)).toBeLessThan(at(/apply --server-side --field-manager=afk-restore-drill -f -$/));
      const pod = parse(r.probe);
      expect(pod.spec.automountServiceAccountToken).toBe(false);
      expect(pod.spec.serviceAccountName).toBeUndefined();
      expect(pod.spec.containers[0].image).toBe("ghcr.io/cloudnative-pg/postgresql:17");
      expect(pod.spec.containers[0].env).toEqual([{ name: "REACH", value: "acct.blob.core.windows.net login.microsoftonline.com" }]);
      const script = pod.spec.containers[0].command[2];
      expect(script).toContain("getent hosts github.com");
      expect(script).toContain("tcp 1.1.1.1 5");
    });

    it.each([
      ["a probe that reaches what it mustn't, or misses what it must", { refused: true, phase: "Failed" as const }, /the fence probe in afk-restore-drill ended Failed/],
      ["a NetworkPolicy there that may add egress", { refused: false, phase: "Succeeded" as const }, /the fence let a NetworkPolicy in afk-restore-drill add egress/],
    ])("fails the drill, before the board's copy is restored, on %s", (_, fence, why) => {
      const r = run(AZURE, BLOB, undefined, fence);
      expect(r.stdout).toMatch(new RegExp(`RESULT failed: ${why.source}`));
      // Only the fence's objects were applied: no ObjectStore or Cluster reads the backups.
      expect(r.applied).toBe("");
    });

    it("goes on unprobed where the cell's fence doesn't fence the namespace yet, and on aws", () => {
      for (const env of [AZURE, "AFK_CLOUD=aws\n"]) {
        const r = run(env, env === AZURE ? BLOB : "s3://b/example-hub");
        expect(r.stdout).toMatch(/RESULT failed: the drill cluster wasn't Ready/);
        expect(r.calls.some((c) => /fence-probe/.test(c))).toBe(false);
        if (env === AZURE) expect(r.stdout).toContain("afk-restore-drill's egress isn't held yet");
      }
    });
  });

  it("reads Blob as the drill's Azure identity where hub.env names no cloud, as before", () => {
    const find = drill("AFK_RESTORE_DRILL_CLIENT_ID=11111111-1111-1111-1111-111111111111\n", "https://acct.blob.core.windows.net/pgbackups/example-hub");
    expect(find("ObjectStore").spec.configuration).toEqual({
      destinationPath: "https://acct.blob.core.windows.net/pgbackups/example-hub",
      azureCredentials: { inheritFromAzureAD: true },
      wal: { compression: "gzip" },
      data: { compression: "gzip" },
    });
    const cluster = find("Cluster").spec;
    expect(cluster.inheritedMetadata).toEqual({ labels: { "azure.workload.identity/use": "true" } });
    expect(cluster.serviceAccountTemplate.metadata.annotations).toEqual({ "azure.workload.identity/client-id": "11111111-1111-1111-1111-111111111111" });
  });

  it.each([
    ["recovery, as the hub's own afk-pg was from the M5's archive", { recovery: { database: "afk", owner: "afk", source: "origin" } }],
    ["pg_basebackup", { pg_basebackup: { database: "board", owner: "afk", source: "origin" } }],
  ])("recovers into the database afk-pg names where it bootstrapped by %s (AFK-3958)", (_, bootstrap) => {
    const find = drill("AFK_RESTORE_DRILL_CLIENT_ID=11111111-1111-1111-1111-111111111111\n", "https://acct.blob.core.windows.net/pgbackups/example-hub", bootstrap);
    expect(find("Cluster").spec.bootstrap.recovery).toEqual({ source: "afk-pg", database: Object.values(bootstrap)[0].database, owner: "afk" });
  });

  it("reads S3 as the drill's Pod Identity role where hub.env says AFK_CLOUD=aws, the service account annotated with nothing (AFK-2146)", () => {
    const find = drill("AFK_CLOUD=aws\n", "s3://afk-example-hub-backups/example-hub");
    expect(find("ObjectStore").spec.configuration).toEqual({
      destinationPath: "s3://afk-example-hub-backups/example-hub",
      s3Credentials: { inheritFromIAMRole: true },
      wal: { compression: "gzip" },
      data: { compression: "gzip" },
    });
    const cluster = find("Cluster").spec;
    expect(cluster.inheritedMetadata).toBeUndefined();
    expect(cluster.serviceAccountTemplate).toBeUndefined();
    expect(cluster.bootstrap.recovery).toEqual({ source: "afk-pg", database: "afk", owner: "afk" });
  });

  it("reads S3 as an IRSA role where an aws hub.env names AFK_RESTORE_DRILL_ROLE_ARN", () => {
    const role = "arn:aws:iam::111122223333:role/afk/afk-example-hub/afk-example-hub-pg-restore-drill";
    const find = drill(`AFK_CLOUD=aws\nAFK_RESTORE_DRILL_ROLE_ARN=${role}\n`, "s3://afk-example-hub-backups/example-hub");
    expect(find("ObjectStore").spec.configuration).toEqual({
      destinationPath: "s3://afk-example-hub-backups/example-hub",
      s3Credentials: { inheritFromIAMRole: true },
      wal: { compression: "gzip" },
      data: { compression: "gzip" },
    });
    const cluster = find("Cluster").spec;
    expect(cluster.inheritedMetadata).toBeUndefined();
    expect(cluster.serviceAccountTemplate.metadata.annotations).toEqual({ "eks.amazonaws.com/role-arn": role });
    expect(cluster.bootstrap.recovery).toEqual({ source: "afk-pg", database: "afk", owner: "afk" });
  });
});

describe("OpenBao's AWS copies keep to Azure's but for the cloud's own (AFK-2143)", () => {
  const read = (f: string) => readFileSync(path.join(DEPLOY, "hub/openbao", f), "utf8");

  it("values-aws.yaml differs from values.yaml only in identity, storage class, plugin and seal", () => {
    const azure = parse(read("values.yaml"));
    const aws = parse(read("values-aws.yaml"));
    // The config's listener and storage, and its addresses: all but the plugin and the seal.
    const config = (c: string) => [c.slice(0, c.indexOf("plugin_directory")), c.slice(c.indexOf("api_addr"))];
    const strip = (v: any) => {
      const s = structuredClone(v);
      delete s.server.extraLabels;
      delete s.server.serviceAccount.annotations;
      delete s.server.dataStorage.storageClass;
      delete s.server.standalone.config;
      return s;
    };
    expect(strip(aws)).toEqual(strip(azure));
    expect(aws.server.extraLabels).toBeUndefined();
    // Pod Identity's association names openbao/openbao, so its service account carries no role (AFK-2146).
    expect(aws.server.serviceAccount.annotations).toBeUndefined();
    expect(read("values-aws.yaml")).not.toMatch(/__ROLE_ARN__|AWS_ROLE_ARN|AWS_WEB_IDENTITY_TOKEN_FILE|role-arn/);
    const plugin = /plugin "kms" "awskms" \{[^}]*env = \[([^\]]*)\]/.exec(aws.server.standalone.config)![1];
    expect([...plugin.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual([
      "AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE=/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token",
      "AWS_REGION=__REGION__",
    ]);
    expect(config(aws.server.standalone.config).map((s) => s.replace(/^ *#.*\n/gm, ""))).toEqual(
      config(azure.server.standalone.config).map((s) => s.replace(/^ *#.*\n/gm, "")),
    );
    expect(aws.server.standalone.config).toMatch(/plugin "kms" "awskms" \{\n {2}image = "ghcr\.io\/openbao\/openbao-plugin-kms-aws:v0\.1\.0@sha256:[0-9a-f]{64}"/);
    expect(aws.server.standalone.config).toMatch(/seal "awskms" \{\n {2}region {5}= "__REGION__"\n {2}kms_key_id = "__KMS_KEY__"\n\}/);
  });

  it("restore-drill-aws.yaml is restore-drill.yaml but for reading S3, an IRSA role's annotation marked to leave out (AFK-3006)", () => {
    const docs = (f: string) => parseAllDocuments(readFileSync(path.join(DEPLOY, "hub", f), "utf8")).map((d) => d.toJS());
    const azure = docs("restore-drill.yaml");
    const aws = docs("restore-drill-aws.yaml");
    const store = (all: any[]) => all.find((d) => d.kind === "ObjectStore").spec.configuration;
    const cluster = (all: any[]) => all.find((d) => d.kind === "Cluster").spec;
    expect(store(aws).s3Credentials).toEqual({ inheritFromIAMRole: true });
    expect(cluster(aws).inheritedMetadata).toBeUndefined();
    expect(cluster(aws).serviceAccountTemplate.metadata.annotations).toEqual({ "eks.amazonaws.com/role-arn": "__ROLE_ARN__" });
    const raw = readFileSync(path.join(DEPLOY, "hub/restore-drill-aws.yaml"), "utf8");
    expect(raw.split("\n").filter((l) => l.endsWith("# IRSA only")).map((l) => l.trim().split(":")[0])).toEqual([
      "serviceAccountTemplate",
      "metadata",
      "annotations",
      "eks.amazonaws.com/role-arn",
    ]);
    const strip = (all: any[]) => {
      const s = structuredClone(all);
      delete store(s).azureCredentials;
      delete store(s).s3Credentials;
      delete cluster(s).inheritedMetadata;
      delete cluster(s).serviceAccountTemplate.metadata.annotations;
      return s;
    };
    expect(strip(aws)).toEqual(strip(azure));
  });

  it("snapshot-aws.yaml is snapshot.yaml's CronJob, writing to a bucket", () => {
    const job = (f: string) => parse(read(f)).spec.jobTemplate.spec.template;
    const azure = job("snapshot.yaml");
    const aws = job("snapshot-aws.yaml");
    expect(aws.metadata.labels).toEqual({ "app.kubernetes.io/name": "openbao-snapshot" });
    const env = (t: any) => t.spec.containers[0].env;
    expect(env(aws).filter((e: any) => e.name.startsWith("AFK_SNAPSHOT_")).map((e: any) => e.name)).toEqual([
      "AFK_SNAPSHOT_BUCKET",
      "AFK_SNAPSHOT_REGION",
      "AFK_SNAPSHOT_PREFIX",
    ]);
    const rest = (t: any) => ({
      ...t,
      metadata: undefined,
      spec: { ...t.spec, containers: [{ ...t.spec.containers[0], env: env(t).filter((e: any) => !/ACCOUNT|CONTAINER|BUCKET|REGION/.test(e.name)) }] },
    });
    expect(rest(aws)).toEqual(rest(azure));
  });
});

describe.skipIf(!helm)("the charts on EKS (AFK-2143)", () => {
  const docs = (out: string) => parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  const find = (all: any[], kind: string, name: string) => all.find((d) => d.kind === kind && d.metadata.name === name);
  const AWS = [
    "cloud=aws",
    "aws.ebsKmsKeyId=arn:aws:kms:eu-west-2:111122223333:key/example",
    "aws.efsFileSystemId=fs-0123456789abcdef0",
    "aws.vpcCidr=10.0.0.0/16",
    "backup.destinationPath=s3://afk-example-backups/pg",
    "deliverer.namespace=afk-deliver-hub",
  ];
  const hub = (...set: string[]) =>
    docs(
      execFileSync(
        "helm",
        ["template", "afk-hub", path.join(DEPLOY, "hub/chart"), "-n", "afk", "-f", path.join(EXAMPLE, "hub/values.yaml"), ...set.flatMap((s) => ["--set", s])],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    );

  it("keeps the hub on AKS's own where cloud says nothing, and refuses a cloud it doesn't know", () => {
    const azure = hub("deliverer.namespace=afk-deliver-hub", "diskEncryptionSetId=/subscriptions/x/des");
    expect(find(azure, "StorageClass", "managed-csi-cmk").provisioner).toBe("disk.csi.azure.com");
    expect(find(azure, "ObjectStore", "afk-backups").spec.configuration.azureCredentials).toEqual({ inheritFromAzureAD: true });
    expect(find(azure, "CiliumNetworkPolicy", "afk-pg-disk-egress")).toBeDefined();
    expect(() => hub("cloud=gcp")).toThrow(/cloud is azure or aws/);
  });

  it("makes the hub's EKS classes, backups through Pod Identity, an NLB door and a VPC-bounded disk reader", () => {
    const aws = hub(...AWS, "server.replicas=2", "server.sharedHome.mode=nfs");
    expect(JSON.stringify(aws)).not.toMatch(/azure/i);
    expect(find(aws, "StorageClass", "gp3-cmk")).toMatchObject({
      provisioner: "ebs.csi.aws.com",
      parameters: { type: "gp3", encrypted: "true", kmsKeyId: "arn:aws:kms:eu-west-2:111122223333:key/example" },
    });
    expect(find(aws, "StorageClass", "afk-home-nfs")).toMatchObject({
      provisioner: "efs.csi.aws.com",
      parameters: { provisioningMode: "efs-ap", fileSystemId: "fs-0123456789abcdef0", uid: "1000", gid: "1000" },
    });
    expect(find(aws, "ObjectStore", "afk-backups").spec.configuration.s3Credentials).toEqual({ inheritFromIAMRole: true });
    const pg = find(aws, "Cluster", "afk-pg").spec;
    expect(pg.inheritedMetadata).toBeUndefined();
    // Pod Identity's association names afk/afk-pg, so its service account carries nothing (AFK-2146).
    expect(pg.serviceAccountTemplate).toBeUndefined();
    expect(find(aws, "Gateway", "afk-hub").spec.infrastructure.parametersRef.name).toBe("afk-hub-door");
    expect(find(aws, "EnvoyProxy", "afk-hub-door").spec.provider.kubernetes.envoyService).toEqual({
      type: "LoadBalancer",
      loadBalancerClass: "service.k8s.aws/nlb",
      annotations: {
        "service.beta.kubernetes.io/aws-load-balancer-scheme": "internet-facing",
        "service.beta.kubernetes.io/aws-load-balancer-nlb-target-type": "ip",
      },
    });
    expect(find(aws, "CiliumNetworkPolicy", "afk-pg-disk-egress")).toBeUndefined();
    expect(find(aws, "NetworkPolicy", "afk-pg-disk-egress").spec.egress).toEqual([
      { to: [{ ipBlock: { cidr: "10.0.0.0/16" } }], ports: [{ port: 443, protocol: "TCP" }, { port: 10250, protocol: "TCP" }] },
    ]);
    const rules = find(aws, "ClusterRole", "afk-deliver-hub").rules;
    expect(rules.find((r: any) => r.resources?.includes("storageclasses") && r.resourceNames).resourceNames).toEqual(["gp3-cmk"]);
  });

  // EKS's kubernetes Service sits outside the VPC's range (AFK-6718): every in-cluster reader of the API reaches it on 443.
  it("lets the hub's API readers reach aws.apiServerCidrs on EKS, and only the VPC where it is empty", () => {
    const readers = ["afk-pg-disk-egress", "afk-backup-reader-egress", "afk-home-snapshot-egress", "afk-home-restore-claim-egress"];
    const vpc443 = { to: [{ ipBlock: { cidr: "10.0.0.0/16" } }], ports: [{ port: 443, protocol: "TCP" }] };
    const vpc = (name: string) =>
      name === "afk-pg-disk-egress" ? { ...vpc443, ports: [...vpc443.ports, { port: 10250, protocol: "TCP" }] } : vpc443;
    const set = hub(...AWS, "server.homeSnapshots.enabled=true", "aws.apiServerCidrs={10.96.0.1/32,10.97.0.1/32}");
    for (const name of readers) {
      expect(find(set, "NetworkPolicy", name).spec.egress).toEqual([
        vpc(name),
        { to: [{ ipBlock: { cidr: "10.96.0.1/32" } }, { ipBlock: { cidr: "10.97.0.1/32" } }], ports: [{ port: 443, protocol: "TCP" }] },
      ]);
    }
    const unset = hub(...AWS, "server.homeSnapshots.enabled=true", "aws.apiServerCidrs=null");
    for (const name of readers) expect(find(unset, "NetworkPolicy", name).spec.egress).toEqual([vpc(name)]);
  });

  // Step ① (AFK-2148): the door behind PrivateLink, open to the VPC alone.
  it("makes the door's NLB internal, cross-zone and VPC-bounded where door.internal", () => {
    const service = find(hub(...AWS, "door.internal=true"), "EnvoyProxy", "afk-hub-door").spec.provider.kubernetes.envoyService;
    expect(service).toEqual({
      type: "LoadBalancer",
      loadBalancerClass: "service.k8s.aws/nlb",
      annotations: {
        "service.beta.kubernetes.io/aws-load-balancer-scheme": "internal",
        "service.beta.kubernetes.io/aws-load-balancer-nlb-target-type": "ip",
        "service.beta.kubernetes.io/load-balancer-source-ranges": "10.0.0.0/16",
        "service.beta.kubernetes.io/aws-load-balancer-attributes": "load_balancing.cross_zone.enabled=true",
        "service.beta.kubernetes.io/aws-load-balancer-inbound-sg-rules-on-private-link-traffic": "off",
      },
    });
  });

  it("keeps an installation's own door proxy on EKS", () => {
    const own = hub(...AWS, "door.envoyProxy.provider.type=Kubernetes", "door.envoyProxy.provider.kubernetes.envoyService.type=NodePort");
    expect(find(own, "EnvoyProxy", "afk-hub-door").spec.provider.kubernetes.envoyService).toEqual({ type: "NodePort" });
  });

  it("annotates afk-pg's service account with an IRSA role only where backup.roleArn names one", () => {
    const role = "arn:aws:iam::111122223333:role/afk-example-pg-backup";
    const pg = find(hub(...AWS, `backup.roleArn=${role}`), "Cluster", "afk-pg").spec;
    expect(pg.serviceAccountTemplate.metadata.annotations).toEqual({ "eks.amazonaws.com/role-arn": role });
    expect(pg.inheritedMetadata).toBeUndefined();
  });

  it("refuses to archive into the S3 archive it recovers from, a trailing slash naming the same folder (AFK-3109)", () => {
    const origin = "s3://afk-example-backups/pg";
    const same = ["postgres.recovery.enabled=true", "postgres.recovery.serverName=afk-pg", "backup.serverName=afk-pg"];
    const refusal = new RegExp(`destinationPath ${origin}/? and serverName afk-pg`);
    expect(() => hub(...AWS, ...same, `postgres.recovery.destinationPath=${origin}`)).toThrow(refusal);
    expect(() => hub(...AWS, ...same, `postgres.recovery.destinationPath=${origin}/`)).toThrow(refusal);
    const beside = hub(...AWS, ...same, `postgres.recovery.destinationPath=${origin}`, "backup.serverName=example-hub-afk");
    expect(find(beside, "ObjectStore", "afk-origin").spec.configuration).toMatchObject({ destinationPath: origin, s3Credentials: { inheritFromIAMRole: true } });
    expect(find(beside, "Cluster", "afk-pg").spec.serviceAccountTemplate).toBeUndefined();
  });

  // The cell chart as a release packages it: its values naming the agent's image (a stand-in here, AFK-4677).
  const cell = (values: string, ...set: string[]) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-aws-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    cpSync(path.join(DEPLOY, "cell/chart"), path.join(dir, "afk-cell"), { recursive: true });
    // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
    stampStandIn(path.join(dir, "afk-cell"));
    const pool = '{"key":"afk.dev-squad.com/environments","value":"example","spot":true}';
    const render = (part: string) =>
      docs(
        execFileSync(
          "helm",
          [
            "template", `afk-cell-${part}`, path.join(dir, "afk-cell"), "-n", "afk-cell-example", "-f", path.resolve(EXAMPLE, values),
            "--set", `part=${part}`, "--set", "chart.version=0.0.0", "--set", "environments.domain=env.example.com",
            "--set-json", `environments.pool=${pool}`, ...set.flatMap((s) => ["--set", s]),
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ),
      );
    return { fence: render("fence"), cell: render("cell") };
  };
  const envPool = (all: any[]) =>
    JSON.parse(find(all, "Deployment", "afk-cell-agent").spec.template.spec.containers[0].env.find((e: any) => e.name === "CELL_ENV_POOL").value);
  const spotToleration = (all: any[]) => JSON.stringify(all.filter((d) => d.kind === "MutatingAdmissionPolicy")).includes("scalesetpriority");

  it("adds AKS's Spot toleration on AKS alone, by policy and by the agent's webhook, and makes the cell's gp3 class on EKS", () => {
    const azure = cell("cells/example/values.yaml");
    expect(spotToleration(azure.fence)).toBe(true);
    expect(envPool(azure.cell).spot).toBe(true);
    expect(azure.fence.find((d) => d.kind === "StorageClass")).toBeUndefined();

    const aws = cell("cells/example/values.yaml", "cloud=aws", "aws.ebsKmsKeyId=arn:aws:kms:eu-west-2:111122223333:key/example");
    expect(spotToleration(aws.fence)).toBe(false);
    expect(envPool(aws.cell)).toEqual({ key: "afk.dev-squad.com/environments", value: "example" });
    expect(find(aws.fence, "StorageClass", "afk-cell-example-gp3-cmk")).toMatchObject({
      provisioner: "ebs.csi.aws.com",
      parameters: { type: "gp3", encrypted: "true", kmsKeyId: "arn:aws:kms:eu-west-2:111122223333:key/example" },
    });
    expect(aws.cell.find((d) => d.kind === "StorageClass")).toBeUndefined();
  });

  // EKS's API endpoints sit in the VPC denyCidrs keeps the cell from (AFK-2146): the agent alone reaches them, on 443.
  it("lets the agent alone reach the API server on EKS, and makes no such policy on AKS", () => {
    const azure = cell("cells/example/values.yaml");
    expect(find(azure.cell, "NetworkPolicy", "afk-cell-egress")).toBeDefined();
    expect(azure.cell.find((d) => d.metadata?.name === "afk-cell-agent-api")).toBeUndefined();
    const aws = cell(path.join(ROOT, "examples/aws/cells/example/values.yaml"));
    expect(aws.fence.find((d) => d.metadata?.name === "afk-cell-agent-api")).toBeUndefined();
    expect(find(aws.cell, "NetworkPolicy", "afk-cell-agent-api").spec).toEqual({
      podSelector: { matchLabels: { app: "afk-cell-agent" } },
      policyTypes: ["Egress"],
      egress: [{ to: [{ ipBlock: { cidr: "10.41.0.0/16" } }, { ipBlock: { cidr: "172.20.0.1/32" } }], ports: [{ port: 443, protocol: "TCP" }] }],
    });
  });

  // A closed network's Bedrock endpoint sits in a range denyCidrs keeps the cell from (AFK-2148): the gateway alone reaches it, on 443.
  it("lets the gateway alone reach the VPC's endpoints range on EKS, and makes no such policy on AKS", () => {
    const azure = cell("cells/example/values.yaml");
    expect(azure.cell.find((d) => d.metadata?.name === "afk-cell-gateway-endpoints")).toBeUndefined();
    const aws = cell(path.join(ROOT, "examples/aws/cells/example/values.yaml"));
    expect(aws.fence.find((d) => d.metadata?.name === "afk-cell-gateway-endpoints")).toBeUndefined();
    expect(find(aws.cell, "NetworkPolicy", "afk-cell-gateway-endpoints").spec).toEqual({
      podSelector: { matchLabels: { app: "afk-gateway" } },
      policyTypes: ["Egress"],
      egress: [{ to: [{ ipBlock: { cidr: "10.41.192.0/24" } }], ports: [{ port: 443, protocol: "TCP" }] }],
    });
    expect(find(aws.cell, "NetworkPolicy", "afk-cell-egress").spec.egress[0].to[0].ipBlock.except).toContain("10.41.0.0/16");
  });

  // examples/aws (AFK-2144) as these charts read it: its hub.env says AFK_CLOUD=aws to the
  // scripts, and its values must say `cloud: aws` to the charts, or they render Azure's objects.
  it("renders the AWS sample's hub and cell as EKS's, every disk on a class under its key", () => {
    const sample = path.join(ROOT, "examples/aws");
    const hubDocs = docs(
      execFileSync("helm", ["template", "afk-hub", path.join(DEPLOY, "hub/chart"), "-n", "afk", "-f", path.join(sample, "hub/values.yaml")], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    const { fence, cell: cellDocs } = cell(path.join(sample, "cells/example/values.yaml"));
    for (const all of [hubDocs, fence, cellDocs]) {
      // Every object but the ConfigMaps that carry source (the agent's, the snapshot's), whose text names both clouds.
      expect(JSON.stringify(all.filter((d) => d.kind !== "ConfigMap"))).not.toMatch(/azure|managed-csi"/i);
      expect(all.find((d) => d.kind === "CiliumNetworkPolicy")).toBeUndefined();
    }
    const classes = (all: any[]) =>
      new Set(
        all.flatMap((d) => [
          ...(d.kind === "PersistentVolumeClaim" ? [d.spec.storageClassName] : []),
          ...(d.kind === "Cluster" ? [d.spec.storage.storageClass, d.spec.walStorage.storageClass] : []),
          ...(d.spec?.volumeClaimTemplates ?? []).map((t: any) => t.spec.storageClassName),
        ]),
      );
    expect(classes(hubDocs)).toEqual(new Set(["gp3-cmk"]));
    expect(find(hubDocs, "StorageClass", "gp3-cmk").provisioner).toBe("ebs.csi.aws.com");
    // The sample names EKS's kubernetes Service, which the hub's API readers dial (AFK-6718).
    const { apiServerCidrs } = parse(readFileSync(path.join(sample, "hub/values.yaml"), "utf8")).aws;
    expect(apiServerCidrs).toHaveLength(1);
    expect(find(hubDocs, "NetworkPolicy", "afk-backup-reader-egress").spec.egress[1].to).toEqual([{ ipBlock: { cidr: apiServerCidrs[0] } }]);
    expect(find(fence, "StorageClass", "afk-cell-example-gp3-cmk").provisioner).toBe("ebs.csi.aws.com");
    const cellClasses = classes(cellDocs);
    cellClasses.delete(undefined);
    expect(cellClasses).toEqual(new Set(["afk-cell-example-gp3-cmk"]));
    // Its Terraform runs as jobs in the cluster that delivers it: no Role for a job in this one,
    // and none in a namespace nothing makes (AFK-2146).
    expect(hubDocs.filter((d) => /^afk-terraform/.test(d.metadata?.name ?? "") || d.metadata?.namespace === "afk-terraform")).toEqual([]);
  });

  // The take-down (AFK-2146): down 1 renders only the kept claims, without keep, and in a cell the
  // fenced BuildKit's policy too, so it never runs unfenced while install.sh removes it (AFK-6763);
  // down 2 renders nothing.
  it("renders only the kept claims at down 1, without keep, and nothing at down 2", () => {
    const sample = path.join(ROOT, "examples/aws");
    const hub = (...set: string[]) =>
      docs(
        execFileSync(
          "helm",
          ["template", "afk-hub", path.join(DEPLOY, "hub/chart"), "-n", "afk", "-f", path.join(sample, "hub/values.yaml"), ...set.flatMap((s) => ["--set", s])],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ),
      );
    const kept = (all: any[]) => all.filter((d) => d.metadata?.annotations?.["helm.sh/resource-policy"] === "keep").map((d) => `${d.kind}/${d.metadata.name}`);
    const up = hub();
    expect(kept(up).sort()).toEqual(["PersistentVolumeClaim/afk-home", "PersistentVolumeClaim/zot-data"]);
    const one = hub("down=1");
    expect(one.map((d) => `${d.kind}/${d.metadata.name}`).sort()).toEqual(kept(up).sort());
    expect(kept(one)).toEqual([]);
    for (const d of one) expect(d.spec).toEqual(find(up, d.kind, d.metadata.name).spec);
    expect(hub("down=2")).toEqual([]);

    const cellUp = cell(path.join(sample, "cells/example/values.yaml"));
    expect(kept(cellUp.cell)).toEqual(["PersistentVolumeClaim/zot-data"]);
    const cellOne = cell(path.join(sample, "cells/example/values.yaml"), "down=1");
    expect(cellOne.fence).toEqual([]);
    expect(cellOne.cell.map((d) => `${d.kind}/${d.metadata.name}`)).toEqual(["NetworkPolicy/buildkit-fenced", "PersistentVolumeClaim/zot-data"]);
    expect(kept(cellOne.cell)).toEqual([]);
    for (const d of cellOne.cell) expect(d.spec).toEqual(find(cellUp.cell, d.kind, d.metadata.name).spec);
    const cellTwo = cell(path.join(sample, "cells/example/values.yaml"), "down=2");
    expect([...cellTwo.fence, ...cellTwo.cell]).toEqual([]);
  });
});
