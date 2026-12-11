import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

// The local sample's stop, start and CA renewal (AFK-2632) and its sizing
// (AFK-2673), run in a scratch copy of deploy/local beside stand-ins for the
// install scripts it calls, and for docker, kind, kubectl and helm, which
// record every call. openssl is the real one, so the CA is really signed.
// Nothing here reaches a Docker, a cluster or this checkout's own .state.
const LOCAL = __dirname;
const NODE = "afk-local-control-plane";
// The real openssl, and two archive keys the file makes once and keeps outside
// every sandbox, where a case's scan of the sandbox's files can't meet them: the
// sandbox's openssl hands up.sh's RSA genpkey the first, then the second, in
// turn, so a key made again in one sandbox is another key, and every other call
// goes to the real openssl (AFK-13122).
const OPENSSL = (process.env.PATH ?? "").split(path.delimiter).map((d) => path.join(d, "openssl")).find((f) => existsSync(f))!;
let rsaKeys = "";
beforeAll(async () => {
  rsaKeys = mkdtempSync(path.join(tmpdir(), "afk-local-keys-"));
  await Promise.all([1, 2].map((n) => promisify(execFile)(OPENSSL, ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:4096", "-out", path.join(rsaKeys, `${n}.pem`)], { cwd: tmpdir() })));
});
afterAll(() => rmSync(rsaKeys, { recursive: true, force: true }));
// The signing key's public half the stand-in move.py prints: an Ed25519 key's, as one base64 line.
const SIGNING = "MCowBQYDK2VwAyEA" + "s".repeat(43) + "=";

function exe(file: string, body: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
}

// afk-hub's afk-pg, as `helm get manifest` gives the chart's render of the
// sample's values with query_history on (AFK-10248), cut to what
// history-roles.py reads. hub-pg-connections-chart.test.ts holds APPLY to
// what history-roles.py reads from the chart's own render.
const ROLE_SQL = (role: string) => [
  `ALTER ROLE ${role} SET default_transaction_read_only = on`,
  `ALTER ROLE ${role} SET statement_timeout = '10s'`,
  `ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '15s'`,
  `ALTER ROLE ${role} SET temp_file_limit = '1GB'`,
];
const APPLY = [
  ...ROLE_SQL("afk_history"),
  ...ROLE_SQL("afk_history_client"),
  "ALTER ROLE afk_history_client SET track_activities = off",
  "REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC",
  "GRANT EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) TO afk",
];
const MANIFEST = `---
# Source: afk-hub/templates/postgres.yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: afk-pg
spec:
  bootstrap:
    initdb:
      database: afk
      owner: afk
      postInitSQL:
        - CREATE ROLE afk_history NOLOGIN
${ROLE_SQL("afk_history").map((l) => `        - ${l}\n`).join("")}        - CREATE ROLE afk_history_client NOLOGIN
${APPLY.slice(4, 9).map((l) => `        - ${l}\n`).join("")}      postInitApplicationSQL:
${APPLY.slice(9).map((l) => `        - ${l}\n`).join("")}`;

// afk-pg as a sample made with history on has it (AFK-10248): every
// setting holds and both roles read the board. pg-settings and pg-grants
// count what doesn't; what psql is fed to apply goes to applied.sql.
function historyPg(dir: string) {
  writeFileSync(path.join(dir, "pg-settings"), "0\n");
  writeFileSync(path.join(dir, "pg-grants"), "0\n");
  writeFileSync(path.join(dir, "manifest.yaml"), MANIFEST);
}

// The kubectl stand-in's cases for that afk-pg: psql in its primary, the
// Cluster's primary, and afk-hub's restart, which grants the roles.
const historyKubectl = (dir: string) => `  *" exec -i "*" psql "*)
    sql=$(cat)
    case "$sql" in
      *"FROM pg_roles WHERE"*) echo 2 ;;
      *has_table_privilege*) cat "${dir}/pg-grants" ;;
      *pg_db_role_setting*) cat "${dir}/pg-settings" ;;
      *) printf '%s\\n' "$sql" >> "${dir}/applied.sql"; [ -f "${dir}/pg-stuck" ] || echo 0 > "${dir}/pg-settings" ;;
    esac ;;
  *"get cluster.postgresql.cnpg.io afk-pg"*) echo afk-pg-1 ;;
  *"rollout restart deployment/afk-hub"*) echo 0 > "${dir}/pg-grants" ;;`;

// Docker as up.sh and down.sh call it: the VM's size from `vm`, the node
// running or not, the builder, exec into the node, and the runs on the VM.
function docker(dir: string, log: string) {
  exe(path.join(dir, "bin", "docker"), `${log}
case "$1" in
  info) [ -n "\${2:-}" ] && cat "${dir}/vm" ;;
  inspect) [ -f "${dir}/cluster" ] || exit 1; case "$*" in *Mounts*) cat "${dir}/mount-src" 2>/dev/null ;; *) cat "${dir}/running" ;; esac ;;
  start) echo true > "${dir}/running" ;;
  stop) [ "$*" = "stop builder-id" ] && rm -f "${dir}/builder" || echo false > "${dir}/running" ;;
  ps) [ -f "${dir}/builder" ] && echo builder-id ;;
  exec) [ "$2" = -i ] && cat > /dev/null
    [ "$*" = "exec ${NODE} test -d /afk-backups" ] && [ -f "${dir}/no-mount" ] && exit 1
    [ "$*" = "exec ${NODE} stat -c %g /afk-backups" ] && echo 20
    case "$*" in "exec ${NODE} setpriv --reuid=1000 --regid=1000 --groups=20 "*) [ -f "${dir}/unwritable" ] && exit 1 ;; esac
    case "$3 $4" in
      "crictl "*) shift 3; PATH="${dir}/node-bin:$PATH" crictl "$@" ;;
      "sh -c") case "$5" in *crictl*) shift 4; PATH="${dir}/node-bin:$PATH" sh -c "$@" ;; esac ;;
    esac ;;
  # The swap up.sh makes in Docker's VM (AFK-13822): \`swap-fails\` fails it as a VM with no loop devices would,
  # and \`own-swap\` is a VM with swap of its own; /proc/swaps lists either.
  run) case "$*" in
    *afk-local-swap:/swap*) echo "\${@: -1}" > "${dir}/swap-gib"
      [ ! -f "${dir}/swap-fails" ] || { echo "losetup: /swap/swap: failed to set up loop device: No such file or directory" >&2; exit 1; }
      [ ! -f "${dir}/own-swap" ] || exit 3
      touch "${dir}/swapped" ;;
    *min_free_kbytes*) echo 67584 ;;
    *swaps*) echo "Filename Type Size Used Priority"; [ ! -f "${dir}/swapped" ] && [ ! -f "${dir}/own-swap" ] || echo "/dev/dm-0 partition 8388604 0 -2" ;;
  esac ;;
  context) cat "${dir}/docker-host" 2>/dev/null ;;
  # The swap's volume where \`swap-volume\` is, and the node's image where \`node-image\` is, for down.sh.
  volume) case "$2" in inspect) [ -f "${dir}/swap-volume" ] ;; rm) rm -f "${dir}/swap-volume" ;; esac; exit ;;
  images) [ ! -f "${dir}/node-image" ] || echo "kindest/node 0ddba11" ;;
  buildx) [ "$2" = inspect ] && exit 1; [ "$2" = version ] && [ -f "${dir}/no-buildx" ] && exit 1 ;;
esac
exit 0`);
}

// A sandbox: <dir>/deploy/local is the sample's scripts and settings, the rest
// of <dir>/deploy stand-ins, <dir>/bin the tools, <dir>/calls their record.
// Each stand-in records its call, then runs <dir>/more/<its name> where a
// helper such as `calico` wrote one.
// `cluster` makes the kind cluster exist; `node` is whether its container runs.
// `vm` is the memory and CPUs Docker reports, "bytes cpus": a 16 GiB, 6-CPU Colima VM's unless given.
// `kindnet` makes the cluster one made with kind's kindnet, before Calico (AFK-10529).
// `tailnet` puts a tailscale stand-in on PATH (AFK-8589): this Mac on a
// tailnet as mac.tail1234.ts.net, running, with HTTPS certificates and no
// Funnel unless it says otherwise.
type Tailnet = { running?: boolean; https?: boolean; funnel?: boolean; name?: string };
function sandbox(opts: { cluster: boolean; node?: boolean; builder?: boolean; vm?: string; tailnet?: Tailnet; kindnet?: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-local-"));
  const local = path.join(dir, "deploy", "local");
  mkdirSync(local, { recursive: true });
  for (const f of ["up.sh", "published.sh", "stop.sh", "down.sh", "tailnet.sh", "history-roles.py", "kind.yaml", "calico.yaml", "hub", "cells"]) cpSync(path.join(LOCAL, f), path.join(local, f), { recursive: true });
  const calls = path.join(dir, "calls");
  const log = `me=\${0##*/}; echo "$me $*" >> "${calls}"; [ ! -f "${dir}/more/$me" ] || . "${dir}/more/$me"`;
  exe(path.join(local, "images.sh"), `${log}
[ "\${1:-}" = push ] || printf 'HUB_DIGEST=sha256:00\\nSHELL_DIGEST=sha256:5e11\\nRUNNER=afk/runner:abc\\nTOOLCHAIN=afk/default:abc\\nAGENT_IMAGE=afk/agent:abc@sha256:a6e\\n' > "${local}/.state/images.env"`);
  for (const s of ["cluster-base/install.sh", "hub/install.sh", "cell/publish.sh", "cell/check.sh"]) exe(path.join(dir, "deploy", s), log);
  // The cell's two say what agent image and builder file they were handed (AFK-7337).
  const handed = `echo "  AFK_AGENT_IMAGE=\${AFK_AGENT_IMAGE:-} AFK_CELL_ZOT_BUILDER_FILE=\${AFK_CELL_ZOT_BUILDER_FILE:-}" >> "${calls}"`;
  exe(path.join(dir, "deploy", "cell", "install.sh"), `${log}\n${handed}`);
  exe(path.join(dir, "deploy", "cell", "package.sh"), `${log}\n${handed}\necho "0.1.0 sha256:00"`);
  // OpenBao's set-up for cells, which up.sh runs again whenever it changes.
  mkdirSync(path.join(dir, "deploy", "hub", "openbao"), { recursive: true });
  // It records its arguments, and the keys it was piped in a file of their own.
  writeFileSync(path.join(dir, "deploy", "hub", "openbao", "cells.py"),
    `import sys\nopen("${path.join(dir, "keys")}", "w").write(sys.stdin.read())\nopen("${calls}", "a").write(" ".join(["cells.py", *sys.argv[1:]]) + "\\n")\n`);
  // And for the board (AFK-10249), which records its arguments and the keys it was piped.
  writeFileSync(path.join(dir, "deploy", "hub", "openbao", "board.py"),
    `import sys\nopen("${path.join(dir, "board-keys")}", "w").write(sys.stdin.read())\nopen("${calls}", "a").write(" ".join(["board.py", *sys.argv[1:]]) + "\\n")\n`);
  exe(path.join(dir, "deploy", "hub", "export.sh"), log);
  // The export's signing key (AFK-10245): move.py new-keys records its call and
  // the recovery keys AFK_MOVE_RECOVERY_KEYS named, and prints a public half
  // as the real one does, or fails as OpenBao holding one already would.
  writeFileSync(path.join(dir, "deploy", "hub", "openbao", "move.py"),
    `import os, sys\nopen("${calls}", "a").write(" ".join(["move.py", *sys.argv[1:]]) + "\\n")\n` +
    `open("${path.join(dir, "move-keys")}", "w").write(open(os.environ["AFK_MOVE_RECOVERY_KEYS"]).read())\n` +
    `if os.path.exists("${path.join(dir, "move-fails")}"): sys.exit("✗ the signing key wasn't made: OpenBao already holds a signing key")\n` +
    `print("✓ export/seal already holds the static seal's key")\nprint("\\nThe hub's signing key's public half.\\n")\nprint("  ${SIGNING}\\n")\nprint("✓ root token revoked")\n`);
  writeFileSync(path.join(dir, "running"), opts.node ? "true" : "false");
  writeFileSync(path.join(dir, "real"), "true");
  writeFileSync(path.join(dir, "vm"), `${opts.vm ?? "16732164096 6"}\n`);
  if (opts.cluster) writeFileSync(path.join(dir, "cluster"), "");
  if (opts.builder) writeFileSync(path.join(dir, "builder"), "");
  docker(dir, log);
  crictl(dir, calls);
  exe(path.join(dir, "bin", "kind"), `${log}
case "$1 $2" in
  "get clusters") [ -f "${dir}/cluster" ] && echo afk-local ;;
  "delete cluster") rm -f "${dir}/cluster" ;;
esac
exit 0`);
  historyPg(dir);
  exe(path.join(dir, "bin", "kubectl"), `${log}
args="$*"
case "$args" in
${historyKubectl(dir)}
  # The CA's Secret, there unless \`ca-secret-gone\` says the cluster lost it; \`ca-read-fails\` fails the read (AFK-11865).
  *"get secret afk-local-ca --ignore-not-found -o name"*) [ ! -f "${dir}/ca-read-fails" ] || exit 1; [ -f "${dir}/ca-secret-gone" ] || echo secret/afk-local-ca ;;
  *"get secret afk-local-ca -o jsonpath"*) base64 < "${dir}/ca.key" ;;
  *"get service afk-door"*) [ -f "${dir}/door-holds-dex" ] && echo "30443 30556" || echo 30443 ;;
  *"get configmap coredns"*) printf '    ready\\n    rewrite name exact zot.afk.localhost zot.afk.svc.cluster.local\\n' ;;
  *"version -o json"*) printf '{"serverVersion":{"gitVersion":"%s"}}' "$(cat "${dir}/kube-version" 2>/dev/null || echo v1.36.4)" ;;
  *"create secret tls afk-local-ca"*)
    cert=$(printf '%s\\n' "$@" | sed -n 's/^--cert=//p'); cp "$cert" "${dir}/secret.crt"; echo "kind: Secret" ;;
  *"--dry-run=client"*) echo "kind: Object" ;;
  *"apply -f -"*) cat > /dev/null ;;
  *" logs "*) echo "hello: ok" ;;
  # The hub as it runs (AFK-10249): already the real board unless \`real\` says otherwise, an export where \`export\` is.
  *"get deploy afk-hub -o jsonpath"*) [ -f "${dir}/no-hub" ] || cat "${dir}/real" ;;
  *"get deploy afk-hub"*) [ ! -f "${dir}/no-hub" ] || exit 1 ;;
  *"get cronjob afk-export"*) [ -f "${dir}/export" ] || exit 1 ;;
  *"cat /data/secrets/openbao-jwt.pub.pem"*) echo "-----BEGIN PUBLIC KEY-----" ;;
  *"cat /data/secrets/openbao-moved.json"*) [ -f "${dir}/moved.json" ] && cat "${dir}/moved.json" || exit 1 ;;
  *" -- sh -c "*) shift 13; for f; do grep -qx -- "$f" "${dir}/left" 2>/dev/null && echo "$f"; done ;;
esac
exit 0`);
  exe(path.join(dir, "bin", "helm"), `${log}\n[ -f "${dir}/helm-fails" ] && exit 1\ncase "$*" in *"get manifest afk-hub"*) cat "${dir}/manifest.yaml" ;; esac\nexit 0`);
  exe(path.join(dir, "bin", "git"), `${log}\necho abc123def456`);
  archiveKeys(dir);
  if (opts.tailnet) tailscale(dir, calls, opts.tailnet);
  calico(dir, log, opts.kindnet);
  // A sample made before: OpenBao initialised and set up for cells.
  const state = path.join(local, ".state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(state, "openbao-init.txt"), "made before\n");
  writeFileSync(path.join(state, "openbao-cells.done"), "");
  return { dir, local, state, calls };
}

// The node's crictl: it lists crictl-images.json less what it removed, and
// fails a removal of any id in rmi-fails as a missed deadline does, or of
// any in rmi-late as one containerd finishes after crictl gives up.
function crictl(dir: string, calls: string) {
  exe(path.join(dir, "node-bin", "crictl"), `echo "crictl $*" >> "${calls}"
case "$*" in
  "images -o json") touch "${dir}/rmi-done"; [ -f "${dir}/crictl-images.json" ] && python3 -I -c 'import json, sys; i = json.load(open(sys.argv[1])); gone = set(open(sys.argv[2]).read().split()); print(json.dumps({"images": [x for x in i["images"] if x["id"] not in gone]}))' \\
    "${dir}/crictl-images.json" "${dir}/rmi-done" 2>/dev/null || echo '{"images":[]}' ;;
  "ps -a -o json") cat "${dir}/crictl-ps.json" 2>/dev/null || echo '{"containers":[]}' ;;
  "--timeout "*" rmi "*) id=\${*: -1}
    grep -qx "$id" "${dir}/rmi-late" 2>/dev/null && echo "$id" >> "${dir}/rmi-done"
    cat "${dir}/rmi-fails" "${dir}/rmi-late" 2>/dev/null | grep -qx "$id" && { echo "rpc error: code = DeadlineExceeded" >&2; exit 1; }
    echo "$id" >> "${dir}/rmi-done" ;;
esac
exit 0`);
}

// The sandbox's openssl, which hands an RSA genpkey the file's archive keys in turn.
function archiveKeys(dir: string) {
  exe(path.join(dir, "bin", "openssl"), `if [ "\${1:-} \${2:-} \${3:-}" = "genpkey -algorithm RSA" ]; then
  n=0; [ ! -f "${dir}/keys-made" ] || read -r n < "${dir}/keys-made"; echo $((n + 1)) > "${dir}/keys-made"
  exec cat "${rsaKeys}/$((n % 2 + 1)).pem"
fi
exec "${OPENSSL}" "$@"`);
}

// Calico's stand-ins (AFK-10529): a curl that copies its CRD chart to its -o,
// the chart as its release packs it, holding one CRD, and a shasum that names the
// sum up.sh pins for it, unless `crds-sum` names another. `kindnet` marks the
// cluster as one made with kind's kindnet, its DaemonSet and CNI config there.
function calico(dir: string, log: string, kindnet?: boolean) {
  if (kindnet) for (const f of ["kindnet", "kindnet-conf"]) writeFileSync(path.join(dir, f), "");
  // kindnet's DaemonSet and CNI config, which the move deletes unless `kindnet-stays`,
  // and the pods the node's restart brought back, from `pods.json` where it is written.
  mkdirSync(path.join(dir, "more"), { recursive: true });
  writeFileSync(path.join(dir, "more", "docker"), `case "$1 $3 $4 \${5:-}" in
  "exec test -e /etc/cni/net.d/10-kindnet.conflist") [ -f "${dir}/kindnet-conf" ]; exit ;;
  "exec rm -f /etc/cni/net.d/10-kindnet.conflist") [ -f "${dir}/kindnet-stays" ] || rm -f "${dir}/kindnet-conf"; exit 0 ;;
esac
`);
  writeFileSync(path.join(dir, "more", "kubectl"), `case "$*" in
  *"get daemonset kindnet"*) [ -f "${dir}/kindnet" ]; exit ;;
  *"delete daemonset kindnet"*) [ -f "${dir}/kindnet-stays" ] || rm -f "${dir}/kindnet"; exit 0 ;;
  *"get pods --all-namespaces --field-selector=status.phase=Running"*) cat "${dir}/pods.json" 2>/dev/null || echo '{"items":[]}'; exit 0 ;;
esac
`);
  exe(path.join(dir, "bin", "curl"), `${log}
out=$(printf '%s\\n' "$@" | sed -n '/^-o$/{n;p;}')
[ -z "$out" ] || cp "${dir}/calico-crds.tgz" "$out"
exit 0`);
  const chart = path.join(dir, "chart", "crd.projectcalico.org.v1", "templates", "calico");
  mkdirSync(chart, { recursive: true });
  writeFileSync(path.join(chart, "crd.projectcalico.org_ippools.yaml"), "kind: CustomResourceDefinition\n");
  spawnSync("tar", ["-czf", path.join(dir, "calico-crds.tgz"), "-C", path.join(dir, "chart"), "crd.projectcalico.org.v1"], { cwd: dir });
  exe(path.join(dir, "bin", "shasum"), `case "$*" in
  *crds.tgz) echo "$(cat "${dir}/crds-sum" 2>/dev/null || echo ${CALICO_CRDS_SHA256})  $3" ;;
  *) exec sha256sum "\${@:3}" ;;
esac`);
}

// A tailscale stand-in, which records each call and answers its two status reads.
function tailscale(dir: string, calls: string, t: Tailnet) {
  const name = t.name ?? "mac.tail1234.ts.net";
  const status = {
    BackendState: t.running === false ? "Stopped" : "Running",
    Self: { DNSName: `${name}.`, Capabilities: t.https === false ? ["funnel"] : ["https", "funnel"] },
  };
  const serve = t.funnel ? { AllowFunnel: { [`${name}:443`]: true } } : {};
  writeFileSync(path.join(dir, "ts-status.json"), JSON.stringify(status));
  writeFileSync(path.join(dir, "ts-serve.json"), JSON.stringify(serve));
  exe(path.join(dir, "bin", "tailscale"), `echo "tailscale $*" >> "${calls}"
case "$*" in
  "status --json") cat "${dir}/ts-status.json" ;;
  "serve status --json") cat "${dir}/ts-serve.json" ;;
esac
exit 0`);
}

// The sample's CA, as up.sh made it, with `days` left; its key stays where
// the stand-in kubectl hands it out, as the cluster's Secret would.
function ca(sb: { dir: string; state: string }, days: number) {
  const r = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", path.join(sb.dir, "ca.key"), "-subj", "/CN=afk local sample CA", "-days", String(days),
    "-addext", "basicConstraints=critical,CA:true,pathlen:0", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
    "-addext", "nameConstraints=critical,permitted;DNS:afk.localhost", "-out", path.join(sb.state, "ca.crt")], { cwd: tmpdir(), encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
}

function run(sb: { dir: string; local: string }, script: string, args: string[] = [], env: Record<string, string> = {}) {
  const r = spawnSync("bash", [path.join(sb.local, script), ...args], {
    cwd: sb.dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { HOME: sb.dir, PATH: `${path.join(sb.dir, "bin")}:${process.env.PATH}`, NODE_ENV: "test", ...env },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

// Run under a pseudo-terminal of its own, as a person runs it: what prints only to a terminal prints.
function runTty(sb: { dir: string; local: string }, script: string, args: string[] = [], env: Record<string, string> = {}) {
  const pty = `import os, pty, sys\nsys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))`;
  const r = spawnSync("python3", ["-I", "-c", pty, "bash", path.join(sb.local, script), ...args], {
    cwd: sb.dir,
    encoding: "utf8",
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: sb.dir, PATH: `${path.join(sb.dir, "bin")}:${process.env.PATH}`, NODE_ENV: "test", ...env },
  });
  return { status: r.status, out: (r.stdout + r.stderr).replace(/\r\n/g, "\n") };
}

// The sum up.sh pins for Calico's CRD chart.
const CALICO_CRDS_SHA256 = readFileSync(path.join(LOCAL, "up.sh"), "utf8").match(/^CALICO_CRDS_SHA256=([0-9a-f]{64})$/m)![1];

const calls = (sb: { calls: string }) => (existsSync(sb.calls) ? readFileSync(sb.calls, "utf8").trim().split("\n") : []);
const openssl = (...args: string[]) => spawnSync("openssl", args, { cwd: tmpdir(), encoding: "utf8" }).stdout.trim();
const pubkey = (cert: string) => openssl("x509", "-in", cert, "-noout", "-pubkey");
// A certificate's days from its start to its end, as openssl signed it with the real clock,
// never against the test's own, which the clock-skew check moves (AFK-3207).
const dateOf = (cert: string, which: "startdate" | "enddate") => Date.parse(openssl("x509", "-in", cert, "-noout", `-${which}`).split("=")[1]);
const daysLong = (cert: string) => (dateOf(cert, "enddate") - dateOf(cert, "startdate")) / 86_400_000;
// What up.sh fed psql in afk-pg's primary, and each psql call (AFK-10248).
const psqlCalls = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("kubectl") && c.includes(" psql "));
const applied = (sb: { dir: string }) => {
  const f = path.join(sb.dir, "applied.sql");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : [];
};
// The percentile up.sh wrote into the cell's values (AFK-13820).
const percentileOf = (sb: { state: string }) => readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8").match(/^ {2}learnedPercentile: (.*)$/m)?.[1];
// What builds, installs or upgrades: none of it may run on a start.
const BUILDS = /^(images\.sh|install\.sh|publish\.sh|package\.sh|helm|kind create)/;

// The kubelet's profile, as up.sh writes it for a new cluster (AFK-2628, AFK-6901).
const kubelet = (sb: { state: string }) => {
  const kind = parse(readFileSync(path.join(sb.state, "kind.yaml"), "utf8"));
  return parse(kind.kubeadmConfigPatches[0]);
};
const V137 = "kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5";

describe("deploy/local", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("up.sh --start starts a stopped node and waits for the sample, building and upgrading nothing", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    const before = readFileSync(path.join(sb.state, "ca.crt"), "utf8");
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
    expect(calls(sb)).toContain(`docker start ${NODE}`);
    expect(calls(sb).filter((c) => BUILDS.test(c))).toEqual([]);
    for (const wait of ["pod/openbao-0", "cluster.postgresql.cnpg.io/afk-pg", "deployment/zot", "deployment/afk-hub", "deployment/afk-cell-agent"]) {
      expect(calls(sb).some((c) => c.startsWith("kubectl") && c.includes(wait))).toBe(true);
    }
    expect(calls(sb)).toContain(`check.sh ${path.join(sb.local, "cells", "local")} joined`);
    expect(r.out).toContain("local sample is back");
    expect(r.out).not.toContain("Renewing");
    expect(readFileSync(path.join(sb.state, "ca.crt"), "utf8")).toBe(before);
  });

  it("up.sh --start leaves a running node alone", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("docker start"))).toEqual([]);
  });

  it("up.sh --start with no sample refuses, and says to run up.sh", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`there's no sample here to start: run ${path.join(sb.local, "up.sh")} to make one`);
    expect(calls(sb).filter((c) => /^docker (start|cp|exec)|^kubectl/.test(c) || BUILDS.test(c))).toEqual([]);
  });

  it("up.sh takes no other argument", () => {
    const sb = sandbox({ cluster: true });
    dir = sb.dir;
    const r = run(sb, "up.sh", ["--stop"]);
    expect(r.status).toBe(2);
    expect(r.out).toContain("usage:");
  });

  it("up.sh --start re-signs a CA within 30 days of its end with the same key, and says to trust it again", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 10);
    const crt = path.join(sb.state, "ca.crt");
    const key = pubkey(crt);
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("Renewing the sample's CA");
    expect(daysLong(crt)).toBeGreaterThan(360);
    expect(pubkey(crt)).toBe(key);
    // openssl 3 writes "CN = …", openssl 4 "CN=…".
    expect(openssl("x509", "-in", crt, "-noout", "-subject")).toMatch(/^subject=CN ?= ?afk local sample CA$/);
    expect(openssl("x509", "-in", crt, "-noout", "-ext", "nameConstraints")).toContain("DNS:afk.localhost");
    // The cluster's issuer, the node and the pods' trust all take the new one.
    expect(readFileSync(path.join(sb.dir, "secret.crt"), "utf8")).toBe(readFileSync(crt, "utf8"));
    expect(calls(sb)).toContain(`docker cp ${crt} ${NODE}:/usr/local/share/ca-certificates/afk-local.crt`);
    for (const ns of ["afk", "dex", "afk-cell-local"]) {
      expect(calls(sb).some((c) => c.includes(`-n ${ns} create configmap afk-local-ca`))).toBe(true);
    }
    expect(r.out).toContain(`Its CA was renewed: trust ${crt} again`);
    // The key went no further than a file deleted straight after.
    expect(readdirSync(sb.state).filter((f) => f.startsWith("ca.key") || f.endsWith(".new"))).toEqual([]);
    expect(calls(sb).filter((c) => BUILDS.test(c))).toEqual([]);
  });

  it("up.sh re-signs a CA due for renewal too, before it upgrades the sample", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 10);
    const crt = path.join(sb.state, "ca.crt");
    const key = pubkey(crt);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(daysLong(crt)).toBeGreaterThan(360);
    expect(pubkey(crt)).toBe(key);
    expect(r.out).toContain(`Its CA was renewed: trust ${crt} again`);
    expect(calls(sb)).toContain("images.sh ");
  });

  it("up.sh leaves a CA with more than 30 days left as it is", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 40);
    const before = readFileSync(path.join(sb.state, "ca.crt"), "utf8");
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(path.join(sb.state, "ca.crt"), "utf8")).toBe(before);
    expect(r.out).not.toContain("renewed");
  });

  it("stop.sh stops the node and the builder, and keeps everything", () => {
    const sb = sandbox({ cluster: true, node: true, builder: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "stop.sh");
    expect(r.status, r.out).toBe(0);
    expect(calls(sb)).toContain(`docker stop -t 120 ${NODE}`);
    expect(calls(sb)).toContain("docker stop builder-id");
    expect(calls(sb).filter((c) => /^kind delete|^docker (rm|rmi|volume|buildx rm)/.test(c))).toEqual([]);
    expect(existsSync(path.join(sb.state, "ca.crt"))).toBe(true);
    expect(existsSync(path.join(sb.state, "openbao-init.txt"))).toBe(true);
    // And up.sh --start brings it back.
    const back = run(sb, "up.sh", ["--start"]);
    expect(back.status, back.out).toBe(0);
    expect(calls(sb)).toContain(`docker start ${NODE}`);
  });

  it("stop.sh with no sample refuses", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "stop.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain("there's no sample here to stop");
  });

  // A network whose DNS answers with its egress appliance's private address (AFK-6948).
  it("up.sh takes AFK_LOCAL_EGRESS out of the cell's denied ranges, keeping the rest of its range denied", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_EGRESS: "10.100.0.9" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✓ the cell's pods reach 10.100.0.9, this machine's way out");
    const deny = readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8").match(/^ {2}denyCidrs: \[(.*)\]$/m)?.[1].split(", ");
    expect(deny).toEqual(["10.244.0.0/16", "10.96.0.0/14", "10.100.0.0/29", "10.100.0.8/32", "10.100.0.10/31", "10.100.0.12/30", "10.100.0.16/28", "10.100.0.32/27", "10.100.0.64/26", "10.100.0.128/25", "10.100.1.0/24", "10.100.2.0/23", "10.100.4.0/22", "10.100.8.0/21", "10.100.16.0/20", "10.100.32.0/19", "10.100.64.0/18", "10.100.128.0/17", "10.101.0.0/16", "10.102.0.0/15", "10.104.0.0/13", "169.254.169.254/32"]);
  });

  it.each(["10.100.0.0/16", "999.1.1.1"])("up.sh refuses an AFK_LOCAL_EGRESS of %s, which isn't one IPv4 address, before its first step", (egress) => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_EGRESS: egress });
    expect(r.status).toBe(2);
    expect(r.out).toContain(`AFK_LOCAL_EGRESS is one IPv4 address: not ${egress}`);
    expect(r.out).not.toContain("Traceback");
    expect(r.out).not.toContain("== ");
  });

  // A company proxy at an address inside kind's ranges (AFK-3799), which the cell's gateway, Zot and BuildKit chain through.
  const denied = (sb: { state: string }) =>
    readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8").match(/^ {2}denyCidrs: \[(.*)\]$/m)?.[1].split(", ");
  it("up.sh takes AFK_PROXY's address out of the cell's denied ranges where one holds it", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://10.244.255.254:8080" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✓ the cell's pods reach 10.244.255.254, the installation's proxy");
    expect(denied(sb)).toEqual(["10.244.0.0/17", "10.244.128.0/18", "10.244.192.0/19", "10.244.224.0/20", "10.244.240.0/21", "10.244.248.0/22", "10.244.252.0/23", "10.244.254.0/24", "10.244.255.0/25", "10.244.255.128/26", "10.244.255.192/27", "10.244.255.224/28", "10.244.255.240/29", "10.244.255.248/30", "10.244.255.252/31", "10.244.255.255/32", "10.96.0.0/12", "169.254.169.254/32"]);
  });

  it.each([
    ["a name", "http://proxy.corp.example:3128"],
    ["an address outside them", "http://172.18.0.1:8080"],
  ])("up.sh leaves the cell's denied ranges as they are for an AFK_PROXY at %s", (_, proxy) => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: proxy });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("the installation's proxy");
    expect(denied(sb)).toEqual(["10.244.0.0/16", "10.96.0.0/12", "169.254.169.254/32"]);
  });

  it("up.sh takes AFK_PROXY's address and AFK_LOCAL_EGRESS out together, each from the range that holds it", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://10.244.255.254:8080", AFK_LOCAL_EGRESS: "10.100.0.9" });
    expect(r.status, r.out).toBe(0);
    const deny = denied(sb) ?? [];
    expect(deny).toContain("10.244.255.252/31");
    expect(deny).toContain("10.100.0.8/32");
    expect(deny).not.toContain("10.244.0.0/16");
    expect(deny).not.toContain("10.96.0.0/12");
  });

  it("a rerun of up.sh keeps the sizing, and leaves the rest of the cell's values as values.yaml has them", () => {
    const sb = sandbox({ cluster: true, node: true, vm: "25769803776 8" });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    const first = readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8");
    expect(run(sb, "up.sh").status).toBe(0);
    expect(readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8")).toBe(first);
    const values = readFileSync(path.join(sb.local, "cells", "local", "values.yaml"), "utf8");
    const unsized = (v: string) => v.replace(/^(sessions:\n {2}memory: ).*$/m, "$1");
    expect(unsized(first)).toBe(unsized(values));
  });

  // A person's terminal in the sample (AFK-8591): up.sh fills the shell
  // image's digest beside the hub's, on the one node, and counts its pod.
  it("up.sh fills the shell image's digest in the hub's values, naming the sample's one node for it", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    const values = parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8"));
    expect(values.shells).toEqual({ image: { digest: "sha256:5e11" }, nodeSelector: { "kubernetes.io/hostname": NODE } });
    expect(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8")).not.toMatch(/__[A-Z]+_[A-Z_]+__/);
  });

  it("the hub chart's own default names no node for shell pods: only the sample's values do", () => {
    const chart = parse(readFileSync(path.join(LOCAL, "..", "hub", "chart", "values.yaml"), "utf8"));
    expect(chart.shells.nodeSelector).toEqual({});
    expect(chart.shells.image.digest).toBe("");
  });

  it("up.sh counts one shell pod's memory request, as podSpec asks for it, among the sample's own parts", () => {
    const pods = readFileSync(path.join(LOCAL, "..", "..", "src", "lib", "shell-pods", "pods.ts"), "utf8");
    expect(pods).toMatch(/requests: \{ cpu: "50m", memory: "256Mi"/);
    expect(pods).not.toMatch(/priorityClassName/);
    // 9690 MiB the version matrix read on the node before the terminal (AFK-6901), its 256 MiB, the server's limit raised by
    // 1 GiB (AFK-10249), and Calico's 192 and 96 MiB in place of kindnet's 50 (AFK-10529).
    expect(readFileSync(path.join(LOCAL, "up.sh"), "utf8")).toContain(`BASE_MIB, CONVERSATION_MIB = ${9690 + 256 + 1024 - 50 + 192 + 96}, 1536`);
  });

  it("a rerun of up.sh on a sample made before the terminal installs the hub with it, with nothing done by hand", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    // What up.sh filled before AFK-8591: no shells at all.
    writeFileSync(path.join(sb.state, "hub-values.yaml"), "name: local\nimage:\n  digest: sha256:00\n");
    expect(run(sb, "up.sh").status).toBe(0);
    expect(parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8")).shells.image.digest).toBe("sha256:5e11");
    const made = calls(sb);
    const install = made.findIndex((c) => c.startsWith("install.sh") && c.endsWith(path.join(sb.local, "hub")));
    expect(install).toBeGreaterThan(made.indexOf("images.sh"));
    expect(made.indexOf("images.sh push")).toBeGreaterThan(install);
  });

  it("up.sh stamps the cell's chart with the agent's image images.sh built, and hands the cell's install a builder file in its own state (AFK-7337)", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    const made = calls(sb);
    const after = (script: string) => made[made.findIndex((c) => c.startsWith(script)) + 1];
    expect(after("package.sh")).toBe("  AFK_AGENT_IMAGE=afk/agent:abc@sha256:a6e AFK_CELL_ZOT_BUILDER_FILE=");
    expect(after(`install.sh ${path.join(sb.local, "cells/local")}`)).toBe(`  AFK_AGENT_IMAGE=afk/agent:abc@sha256:a6e AFK_CELL_ZOT_BUILDER_FILE=${sb.state}/zot-builder`);
  });

  // The node's images (AFK-10028), as crictl lists them on a sample made
  // before: last commit's hub and toolchain, unused; this commit's hub, run;
  // kind's preloaded helper and its pinned pause image; and an image named
  // both on a Zot and on Docker Hub.
  it("a rerun of up.sh removes the node's unused images from the Zots, and keeps kind's and any in use", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const image = (id: string, tags: string[], extra: Record<string, unknown> = {}) => ({ id, repoTags: tags, repoDigests: [], size: String(2 ** 30), ...extra });
    writeFileSync(path.join(sb.dir, "crictl-images.json"), JSON.stringify({ images: [
      image("sha256:oldhub", [], { repoDigests: ["zot.afk.localhost/afk/hub@sha256:aa"] }),
      image("sha256:oldtool", ["zot.local.afk.localhost:443/afk/default:abc000"]),
      image("sha256:newhub", [], { repoDigests: ["zot.afk.localhost/afk/hub@sha256:bb"] }),
      image("sha256:newrunner", ["zot.local.afk.localhost/afk/runner:abc123"]),
      image("sha256:helper", ["docker.io/kindest/local-path-helper:v20250930"]),
      image("sha256:pause", ["registry.k8s.io/pause:3.10"], { pinned: true }),
      image("sha256:both", ["zot.afk.localhost/afk/shell:abc000", "docker.io/library/busybox:1"]),
    ] }));
    // One container by the image's id, one by the name it was pulled by.
    writeFileSync(path.join(sb.dir, "crictl-ps.json"), JSON.stringify({ containers: [
      { imageRef: "sha256:newhub", image: { image: "sha256:newhub" } },
      { imageRef: "", image: { image: "zot.local.afk.localhost/afk/runner:abc123" } },
    ] }));
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    const made = calls(sb);
    // One removal each, each with room past crictl's 2 s default for
    // containerd's garbage collection.
    expect(made.filter((c) => c.startsWith("crictl ") && c.includes(" rmi "))).toEqual(["crictl --timeout 120s rmi sha256:oldhub", "crictl --timeout 120s rmi sha256:oldtool"]);
    expect(made.findIndex((c) => c.startsWith("crictl ") && c.includes(" rmi "))).toBeGreaterThan(made.findIndex((c) => c.startsWith("check.sh")));
    expect(r.out).toContain("✓ removed 2 unused images from the Zots, 2.0 GiB");
    expect(r.out).not.toContain("kept");
    expect(readdirSync(sb.state).filter((f) => f.startsWith("node-"))).toEqual([]);
  });

  // A removal that misses its deadline (AFK-10666), and one containerd
  // finished after crictl gave up on it, which the node no longer lists.
  it("a rerun of up.sh counts only what went, keeps what it can't remove, and still serves the tailnet and ends on its banner", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    const image = (id: string, size: number) => ({ id, repoTags: [`zot.afk.localhost/afk/hub:${id.slice(7)}`], repoDigests: [], size: String(size) });
    writeFileSync(path.join(sb.dir, "crictl-images.json"), JSON.stringify({ images: [
      image("sha256:a", 2 ** 30), image("sha256:stuck", 2 ** 32), image("sha256:late", 2 ** 31),
    ] }));
    writeFileSync(path.join(sb.dir, "rmi-fails"), "sha256:stuck\n");
    writeFileSync(path.join(sb.dir, "rmi-late"), "sha256:late\n");
    const r = run(sb, "up.sh", [], { AFK_LOCAL_TAILNET: "1" });
    expect(r.status, r.out).toBe(0);
    const made = calls(sb);
    expect(made.filter((c) => c.startsWith("crictl ") && c.includes(" rmi "))).toEqual(["sha256:a", "sha256:stuck", "sha256:late"].map((id) => `crictl --timeout 120s rmi ${id}`));
    expect(r.out).toContain("✓ removed 2 unused images from the Zots, 3.0 GiB");
    expect(r.out).toContain("kept 1 unused images from the Zots that couldn't be removed: the next up.sh tries them again");
    expect(made.findIndex((c) => c.startsWith("tailscale serve --bg"))).toBeGreaterThan(made.findIndex((c) => c.startsWith("crictl ") && c.includes(" rmi ")));
    expect(r.out).toContain("✓ afk's local sample is up");
    expect(readdirSync(sb.state).filter((f) => f.startsWith("node-"))).toEqual([]);
  });

  it("a rerun of up.sh with nothing left unused on the node removes nothing", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("crictl ") && c.includes(" rmi "))).toEqual([]);
    expect(r.out).toContain("✓ no image from the Zots is left unused on the node");
  });

  // A network that re-signs TLS with no proxy to name (AFK-3817): AFK_CA_BUNDLE alone.
  it("up.sh takes AFK_CA_BUNDLE with no AFK_PROXY, and has the cell trust it going straight out", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const corp = path.join(sb.dir, "corp-ca.pem");
    cpSync(path.join(sb.state, "ca.crt"), corp);
    const r = run(sb, "up.sh", [], { AFK_CA_BUNDLE: corp });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("with no proxy");
    const values = readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8");
    expect(values).toMatch(/\nupstream:\n {2}caConfigMap: afk-install-ca\n/);
    expect(values).not.toContain("proxy:");
    expect(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8")).not.toMatch(/^proxy:/m);
    const made = calls(sb);
    expect(made.some((c) => c.startsWith("kubectl") && c.includes("create configmap afk-install-ca"))).toBe(true);
    expect(made.some((c) => c.startsWith("docker cp") && c.endsWith(`${NODE}:/usr/local/share/ca-certificates/afk-install.crt`))).toBe(true);
  });

  it("up.sh still refuses an AFK_CA_BUNDLE that isn't PEM certificates", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const junk = path.join(sb.dir, "junk.pem");
    writeFileSync(junk, "not a certificate\n");
    const r = run(sb, "up.sh", [], { AFK_CA_BUNDLE: junk });
    expect(r.status).toBe(1);
    expect(r.out).toContain("isn't a file of PEM certificates");
  });

  it("up.sh with no proxy and no CA gives the cell no upstream", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8")).not.toContain("upstream:");
    expect(calls(sb).some((c) => c.includes("afk-install-ca"))).toBe(false);
  });

  it("down.sh still deletes the cluster and .state", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "down.sh");
    expect(r.status, r.out).toBe(0);
    expect(calls(sb)).toContain("kind delete cluster --name afk-local");
    expect(existsSync(sb.state)).toBe(false);
  });

  // What only a build needs (AFK-8549): each stops a plain up.sh before its first step.
  const WHAT_YOU_NEED = "see docs/INSTALL-local.md's What you need";
  const stoppedBeforeFirstStep = (sb: { calls: string }, r: { status: number | null; out: string }) => {
    expect(r.status).toBe(1);
    expect(r.out).not.toContain("== ");
    expect(calls(sb).filter((c) => /^(kind|kubectl|helm|openssl)|^docker (info|run|start|cp|exec)/.test(c) || BUILDS.test(c))).toEqual([]);
  };

  it("up.sh stops before its first step where Docker's buildx plugin isn't installed", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "no-buildx"), "");
    const r = run(sb, "up.sh");
    stoppedBeforeFirstStep(sb, r);
    expect(r.out).toContain(`Docker's buildx plugin isn't installed: ${WHAT_YOU_NEED}`);
  });

  it("up.sh asks for no node, since nothing the sample runs here needs one since package.sh stopped packing the agent (AFK-7337)", () => {
    expect(readFileSync(path.join(LOCAL, "up.sh"), "utf8")).not.toMatch(/command -v node|process\.features\.typescript/);
  });

  it("up.sh --start checks for no buildx, since it builds nothing", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "no-buildx"), "");
    ca(sb, 300);
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
  });

  it("up.sh, run under a terminal, hands cells.py OpenBao's two recovery keys through --keys-stdin", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    // init.py's output: three keys, of which the threshold's two go to cells.py.
    writeFileSync(path.join(sb.state, "openbao-init.txt"), "Recovery keys:\n  1. key-one\n  2. key-two\n  3. key-three\n");
    // A pseudo-terminal of its own, as a person's: getpass would read it and wait there, not the pipe.
    const pty = `import os, pty, sys\nsys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))`;
    const r = spawnSync("python3", ["-I", "-c", pty, "bash", path.join(sb.local, "up.sh")], {
      cwd: sb.dir,
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { HOME: sb.dir, PATH: `${path.join(sb.dir, "bin")}:${process.env.PATH}`, NODE_ENV: "test" },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(calls(sb)).toContain("cells.py --context kind-afk-local --keys-stdin");
    expect(readFileSync(path.join(sb.dir, "keys"), "utf8")).toBe("key-one\nkey-two\n");
    expect(r.stdout).not.toContain("Recovery key");
  });

  it("a command that fails in up.sh, inside a function included, prints its line and the command", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "helm-fails"), "");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    // Dex's install, through the function h.
    const line = readFileSync(path.join(sb.local, "up.sh"), "utf8").split("\n").findIndex((l) => l.startsWith('h() { helm')) + 1;
    expect(r.out).toContain(`✗ up.sh:${line}: helm --kube-context "$CTX" "$@"`);
  });

  // Over the tailnet (AFK-8589).
  const NAME = "mac.tail1234.ts.net";
  const SERVES = ["443 https+insecure://127.0.0.1:9443", "8443 https+insecure://127.0.0.1:5556", "5556 https+insecure://127.0.0.1:5556"];
  const tsCalls = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("tailscale"));
  const served = SERVES.map((s) => `tailscale serve --bg --https=${s}`);
  const off = ["443", "8443", "5556"].map((p) => `tailscale serve --https=${p} off`);
  const dexInstalls = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("helm") && c.includes("upgrade --install dex"));

  it("up.sh with AFK_LOCAL_TAILNET=1 serves the sample on the Mac's tailnet name, through Serve alone", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_TAILNET: "1" });
    expect(r.status, r.out).toBe(0);
    expect(tsCalls(sb)).toEqual(["tailscale status --json", "tailscale serve status --json", ...served]);
    expect(readFileSync(path.join(sb.state, "tailnet"), "utf8").trim()).toBe(NAME);
    expect(dexInstalls(sb)).toHaveLength(1);
    expect(dexInstalls(sb)[0]).toContain(`--set-string tailnet=${NAME}`);
    // The board and designs at the name too, each on a listener that takes Serve's hop with no SNI, and the
    // browser's sign-in at Dex there; this Mac keeps its own names, and Dex's on the door (AFK-8628).
    // Machines, join and Zot, the issuer and the token endpoint stay.
    const hub = readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8");
    expect(hub).toContain("  board: afk.localhost\n");
    expect(hub).toContain("  designs: designs.afk.localhost\n");
    expect(hub).toContain("  authorizationEndpoint: https://dex.afk.localhost:5556/dex/auth\n");
    expect(hub).toContain("  issuer: https://dex.afk.localhost:5556/dex\n");
    expect(hub).toContain("  tokenEndpoint: https://dex.afk.localhost:5556/dex/token\n");
    expect(hub).toContain(
      `  port: 9443\n  alias:\n    name: ${NAME}\n    designsPort: 8443\n    authorizationEndpoint: https://${NAME}:5556/dex/auth\n` +
        "  extraListeners:\n    - { name: dex, hostname: dex.afk.localhost, port: 8443 }\n",
    );
    expect(hub).toMatch(/- \{ port: 443, nodePort: 30443 \}\n +- \{ port: 8443, nodePort: 30556 \}\n/);
    expect(r.out).toContain("and at https://afk.localhost:9443 on this Mac");
    expect(r.out).toContain(`open https://${NAME} and sign in`);
  });

  it("up.sh without the setting never calls tailscale, and leaves the hub's values as values.yaml has them", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(tsCalls(sb)).toEqual([]);
    expect(dexInstalls(sb)).toEqual(["helm --kube-context kind-afk-local upgrade --install dex " + path.join(sb.local, "dex") + " --namespace dex --wait --timeout 5m --reset-values --set priorityClassName=afk-platform -f " + path.join(sb.state, "dex-people.yaml")]);
    const hub = readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8");
    expect(hub).toContain("  board: afk.localhost\n");
    expect(hub).not.toContain("listeners:");
    expect(r.out).toContain("open https://afk.localhost:9443 and sign in");
  });

  it.each([
    ["Funnel is on for the name", { funnel: true }, `Funnel is on for ${NAME}:443`],
    ["the tailnet issues no HTTPS certificates", { https: false }, "Turn on HTTPS Certificates at https://login.tailscale.com/admin/dns"],
    ["Tailscale isn't running", { running: false }, "Tailscale is Stopped on this Mac"],
  ])("up.sh with AFK_LOCAL_TAILNET=1 stops before its first step where %s", (_, t, says) => {
    const sb = sandbox({ cluster: true, node: true, tailnet: t });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_TAILNET: "1" });
    expect(r.status).toBe(1);
    expect(r.out).toContain(says);
    expect(r.out).not.toContain("== ");
    expect(calls(sb).filter((c) => /^(kind|kubectl|helm)|^docker (info|start|cp|exec)/.test(c) || BUILDS.test(c))).toEqual([]);
    expect(tsCalls(sb).filter((c) => c.startsWith("tailscale serve --"))).toEqual([]);
  });

  it("up.sh without the setting switches a tailnet sample back: Serve's settings off, and Dex on its port once the door gives it up", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.state, "tailnet"), `${NAME}\n`);
    writeFileSync(path.join(sb.dir, "door-holds-dex"), "");
    // The hub's upgrade drops the door's tailnet listener, and with it Dex's port.
    exe(path.join(sb.dir, "deploy", "hub", "install.sh"), `echo "hub install.sh $*" >> "${sb.calls}"\nrm -f "${path.join(sb.dir, "door-holds-dex")}"`);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(tsCalls(sb)).toEqual(off);
    expect(existsSync(path.join(sb.state, "tailnet"))).toBe(false);
    const dex = dexInstalls(sb);
    expect(dex).toHaveLength(2);
    expect(dex[0]).toContain("--set nodePort=0");
    // Helm would otherwise reuse nodePort=0 from the first, leaving Dex with no port.
    for (const d of dex) expect(d).toContain("--reset-values");
    expect(dex[1]).not.toMatch(/nodePort|tailnet/);
    const order = calls(sb);
    const hub = order.findIndex((c) => c.startsWith("hub install.sh"));
    expect(order.indexOf(dex[0])).toBeLessThan(hub);
    expect(hub).toBeLessThan(order.lastIndexOf(dex[1]));
    expect(r.out).toContain("open https://afk.localhost:9443 and sign in");
  });

  // Dex and kind's volume provisioner in the bundle's class with the rest (AFK-10872).
  const provisionerPatch = (sb: { calls: string }) =>
    calls(sb).filter((c) => c.startsWith("kubectl") && c.includes("-n local-path-storage patch deployment local-path-provisioner"));

  it("up.sh puts Dex and the volume provisioner in afk-platform, after the cluster base makes it", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    expect(readFileSync(path.join(sb.local, "hub", "hub.env"), "utf8")).not.toContain("AFK_PLATFORM_PRIORITY");
    writeFileSync(path.join(sb.state, "tailnet"), `${NAME}\n`);
    writeFileSync(path.join(sb.dir, "door-holds-dex"), "");
    exe(path.join(sb.dir, "deploy", "hub", "install.sh"), `echo "hub install.sh $*" >> "${sb.calls}"\nrm -f "${path.join(sb.dir, "door-holds-dex")}"`);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    const dex = dexInstalls(sb);
    expect(dex).toHaveLength(2);
    for (const d of dex) expect(d).toContain("--set priorityClassName=afk-platform");
    expect(dex[0]).toContain("--set nodePort=0");
    const patch = provisionerPatch(sb);
    expect(patch).toHaveLength(1);
    expect(patch[0]).toContain(`-p {"spec":{"template":{"spec":{"priorityClassName":"afk-platform"}}}}`);
    const order = calls(sb);
    expect(order.findIndex((c) => c.startsWith("install.sh") && c.includes("hub"))).toBeLessThan(order.indexOf(patch[0]));
  });

  it("up.sh names the class on Dex and the volume provisioner whatever the shell's AFK_PLATFORM_PRIORITY, which nothing reads (AFK-10893)", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_TAILNET: "1", AFK_PLATFORM_PRIORITY: "" });
    expect(r.status, r.out).toBe(0);
    const dex = dexInstalls(sb);
    expect(dex).toHaveLength(1);
    expect(dex[0]).toContain("--set priorityClassName=afk-platform");
    expect(dex[0]).toContain(`--set-string tailnet=${NAME}`);
    expect(provisionerPatch(sb)).toEqual([
      `kubectl --context kind-afk-local -n local-path-storage patch deployment local-path-provisioner --type merge -p {"spec":{"template":{"spec":{"priorityClassName":"afk-platform"}}}}`,
    ]);
  });

  it("stop.sh takes a tailnet sample off Serve, up.sh --start serves it again, and down.sh takes it off for good", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.state, "tailnet"), `${NAME}\n`);
    expect(run(sb, "stop.sh").status).toBe(0);
    expect(tsCalls(sb)).toEqual(off);
    writeFileSync(sb.calls, "");
    const back = run(sb, "up.sh", ["--start"]);
    expect(back.status, back.out).toBe(0);
    expect(tsCalls(sb)).toEqual(["tailscale status --json", "tailscale serve status --json", ...served]);
    expect(back.out).toContain(`local sample is back, in`);
    expect(back.out).toContain(`s: https://${NAME}`);
    writeFileSync(sb.calls, "");
    expect(run(sb, "down.sh").status).toBe(0);
    expect(tsCalls(sb)).toEqual(off);
    expect(existsSync(sb.state)).toBe(false);
  });

  it("up.sh --start leaves a sample that was never on the tailnet off it", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh", ["--start"], { AFK_LOCAL_TAILNET: "1" }).status).toBe(0);
    expect(run(sb, "stop.sh").status).toBe(0);
    expect(tsCalls(sb)).toEqual([]);
  });

  it("up.sh --start brings a tailnet sample back but serves nothing where Funnel is on, or the Mac's name has changed", () => {
    for (const [t, says] of [
      [{ funnel: true }, `Funnel is on for ${NAME}:443`],
      [{ name: "other.tail1234.ts.net" }, `this Mac's tailnet name is other.tail1234.ts.net now, not ${NAME}`],
    ] as const) {
      const sb = sandbox({ cluster: true, node: false, tailnet: t });
      dir = sb.dir;
      ca(sb, 300);
      writeFileSync(path.join(sb.state, "tailnet"), `${NAME}\n`);
      const r = run(sb, "up.sh", ["--start"], { AFK_LOCAL_TAILNET_WAIT: "0" });
      expect(r.status).toBe(1);
      expect(r.out).toContain(says);
      expect(calls(sb)).toContain(`docker start ${NODE}`);
      expect(tsCalls(sb).filter((c) => c.startsWith("tailscale serve --"))).toEqual([]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("calls tailscale serve and never tailscale funnel, in every script of the sample", () => {
    for (const f of ["up.sh", "stop.sh", "down.sh", "tailnet.sh"]) {
      const code = readFileSync(path.join(LOCAL, f), "utf8").split("\n").filter((l) => !/^\s*#/.test(l) && !/sys\.exit|echo /.test(l));
      expect(code.filter((l) => /\bfunnel\b/.test(l)), f).toEqual([]);
    }
  });

  it("turns Memory QoS throttling on in no chart, and nowhere else but the sample's kubelet (AFK-3602, AFK-6901)", () => {
    // The local sample's kind node throttles where its profile is qos, since
    // AFK-6901's matrix saw a stalled session moved by AFK-3602's way out
    // there; a hosted cell's kubelet is its cloud's.
    const repo = path.resolve(LOCAL, "../..");
    const on: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== ".state" && e.name !== "node_modules" && file !== LOCAL) walk(file);
        } else if (/\.(ya?ml|tpl|sh|json|tf)$/.test(e.name) && /MemoryQoS\s*[:=]\s*"?true|memoryThrottlingFactor/.test(readFileSync(file, "utf8"))) on.push(path.relative(repo, file));
      }
    };
    walk(path.join(repo, "deploy"));
    walk(path.join(repo, "k8s"));
    expect(on).toEqual([]);
  });

  it("up.sh's qos profile turns Memory QoS throttling on at AFK_LOCAL_THROTTLE, beside the swap profile's eviction", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_KUBELET: "qos", AFK_LOCAL_THROTTLE: "0.5" });
    const k = kubelet(sb);
    expect(k.featureGates).toEqual({ MemoryQoS: true });
    expect(k.memoryThrottlingFactor).toBe(0.5);
    expect(k.memorySwap).toEqual({ swapBehavior: "NoSwap" });
    expect(k.evictionHard["memory.available"]).toBe(`${Math.floor((67584 * 9) / 10)}Ki`);
  });

  it("up.sh's kubelet holds back what Docker reports past AFK_LOCAL_MEMORY_GIB, raising each eviction threshold by it", () => {
    const sb = sandbox({ cluster: false, vm: "33575952384 8" });
    dir = sb.dir;
    const r = run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_KUBELET: "swap", AFK_LOCAL_MEMORY_GIB: "16" });
    const held = 33575952384 / 1024 - 16 * 1048576;
    const k = kubelet(sb);
    expect(k.evictionHard["memory.available"]).toBe(`${Math.floor((67584 * 9) / 10) + held}Ki`);
    expect(k.evictionSoft["memory.available"]).toBe(`${524288 + held}Ki`);
    expect(r.out).toContain(`kubelet: ${Math.floor(held / 1024)} MiB held back`);
  });

  it.each([
    ["v1.34.11", "places its pods by its agent's webhook", { placeByPolicy: false }],
    ["v1.36.4", "leaves its placing to MutatingAdmissionPolicy", undefined],
  ])("up.sh's cell on Kubernetes %s %s", (version, _, pool) => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "kube-version"), version);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(parse(readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8")).pool).toEqual(pool);
  });

  it.each([
    ["the sample's own 1.37 node", {}, { MemoryQoS: true }, 0.4],
    ["a 1.36 node", { AFK_LOCAL_NODE_IMAGE: "kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed" }, undefined, undefined],
  ])("up.sh's kubelet on %s throttles as the version matrix chose, unnamed", (_, env, gates, factor) => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], env);
    const k = kubelet(sb);
    expect(k.featureGates).toEqual(gates);
    expect(k.memoryThrottlingFactor).toBe(factor);
    expect(k.failSwapOn).toBe(false);
  });

  it("up.sh's swap profile throttles nothing", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_KUBELET: "swap" });
    const k = kubelet(sb);
    expect(k.featureGates).toBeUndefined();
    expect(k.memoryThrottlingFactor).toBeUndefined();
    expect(k.failSwapOn).toBe(false);
    expect(k.evictionSoft["memory.available"]).toBe("524288Ki");
  });

  it.each([
    ["a node before 1.37", { AFK_LOCAL_NODE_IMAGE: "kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed" }, "needs a node image at 1.37 or later"],
    ["a factor past 1", { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_THROTTLE: "1.5" }, "AFK_LOCAL_THROTTLE is a factor from 0 to 1"],
  ])("up.sh's qos profile refuses %s, and makes no cluster", (_, env, words) => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "up.sh", [], { AFK_LOCAL_KUBELET: "qos", ...env });
    expect(r.status).toBe(1);
    expect(r.out).toContain(words);
    expect(calls(sb).filter((c) => c.startsWith("kind create"))).toEqual([]);
  });

  // The nightly export's switch (AFK-10245).
  describe("AFK_LOCAL_BACKUPS", () => {
    const values = (sb: { state: string }) => parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8"));
    const kept = (sb: { state: string }) => readFileSync(path.join(sb.state, "backups.env"), "utf8");
    const moves = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("move.py"));
    const installs = (sb: { calls: string; local: string }) => calls(sb).filter((c) => c === `install.sh ${path.join(sb.local, "hub")}`);
    // The archive key's private half as up.sh printed it: the one long base64 line under its heading.
    const printed = (out: string) => out.split("The archive key's private half")[1]?.split("\n").map((l) => l.trim()).find((l) => /^[A-Za-z0-9+/]{1000,}=*$/.test(l)) ?? null;
    const publicOf = (privateLine: string) => {
      const kind = "PRIVATE KEY";
      const pem = `-----BEGIN ${kind}-----\n${privateLine.match(/.{1,64}/g)!.join("\n")}\n-----END ${kind}-----\n`;
      return spawnSync("openssl", ["pkey", "-pubout", "-outform", "DER"], { cwd: tmpdir(), input: pem }).stdout.toString("base64");
    };
    // Every file under the sandbox, .state and the backups folder among them.
    const files = (root: string): string[] =>
      readdirSync(root, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(root, e.name)) : [path.join(root, e.name)]));
    const up = (opts: Parameters<typeof sandbox>[0] = { cluster: true, node: true }) => {
      const sb = sandbox(opts);
      dir = sb.dir;
      ca(sb, 300);
      writeFileSync(path.join(sb.state, "openbao-init.txt"), "Recovery keys:\n  1. key-one\n  2. key-two\n  3. key-three\n");
      writeFileSync(path.join(sb.dir, "mount-src"), path.join(sb.dir, "afk-local-backups"));
      return sb;
    };

    it("=1 makes both keys from OpenBao's recovery keys, asking nothing, prints the two halves once, keeps no private half, and schedules the export", () => {
      const sb = up();
      const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(r.status, r.out).toBe(0);
      expect(moves(sb)).toEqual(["move.py --context kind-afk-local new-keys"]);
      expect(readFileSync(path.join(sb.dir, "move-keys"), "utf8")).toBe("key-one\nkey-two\n");
      const key = printed(r.out);
      expect(key).not.toBeNull();
      expect(r.out.split(key!)).toHaveLength(2);
      expect(r.out).toContain(`The signing key's public half ("afk local signing key"):\n\n    ${SIGNING}`);
      expect(r.out).toMatch(/Keep both in your password manager now/);
      // The hub's values name the public half of the key printed, and the export runs at 03:00 into the mount, keeping seven.
      expect(values(sb).export).toEqual({ archiveKey: publicOf(key!), signingKey: SIGNING, keep: 7, schedule: "0 3 * * *", hostPath: "/afk-backups", hostPathGroup: 20 });
      expect(statSync(path.join(sb.dir, "afk-local-backups")).mode & 0o777).toBe(0o770);
      expect(r.out).not.toContain("can't write to");
      // cluster-base's and the hub's, then the hub's again with its export.
      expect(installs(sb)).toEqual(["install.sh " + path.join(sb.local, "hub"), "install.sh " + path.join(sb.local, "hub"), "install.sh " + path.join(sb.local, "hub")]);
      expect(r.out).toContain(`the nightly export writes to ${path.join(sb.dir, "afk-local-backups")}`);
      // The switch and the public halves are kept, mode 600; the private half nowhere on disk.
      expect(kept(sb)).toBe(`LOCAL_BACKUPS=on\nLOCAL_ARCHIVE_KEY="${publicOf(key!)}"\nLOCAL_SIGNING_KEY="${SIGNING}"\n`);
      expect(statSync(path.join(sb.state, "backups.env")).mode & 0o777).toBe(0o600);
      expect(files(sb.dir).filter((f) => readFileSync(f, "latin1").includes(key!.slice(100, 200)))).toEqual([]);
    });

    it("a later run, with or without the variable, and up.sh --start, make no new keys and keep the export on", () => {
      const sb = up();
      expect(runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" }).status).toBe(0);
      const first = values(sb).export;
      for (const [args, env] of [[[], {}], [[], { AFK_LOCAL_BACKUPS: "1" }], [["--start"], {}]] as const) {
        const r = run(sb, "up.sh", [...args], env);
        expect(r.status, r.out).toBe(0);
        expect(printed(r.out)).toBeNull();
        expect(values(sb).export).toEqual(first);
      }
      expect(moves(sb)).toHaveLength(1);
    });

    it("=0 turns the export off and says so, keeping the keys; =1 then turns it on again with them, printing nothing new", () => {
      const sb = up();
      expect(runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" }).status).toBe(0);
      const first = values(sb).export;
      const off = run(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "0" });
      expect(off.status, off.out).toBe(0);
      expect(off.out).toContain("the nightly export is off (AFK_LOCAL_BACKUPS=0)");
      expect(values(sb).export).toBeUndefined();
      expect(kept(sb)).toMatch(/^LOCAL_BACKUPS=off\nLOCAL_ARCHIVE_KEY="[A-Za-z0-9+/]{500,}=*"\n/);
      // Left out, it stays off.
      expect(values((run(sb, "up.sh"), sb)).export).toBeUndefined();
      const on = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(on.status, on.out).toBe(0);
      expect(printed(on.out)).toBeNull();
      expect(values(sb).export).toEqual(first);
      expect(moves(sb)).toHaveLength(1);
    });

    it("a folder in place of 1 turns it on into that folder, and a folder given after the cluster was made is named as not the one archives go to", () => {
      const sb = up({ cluster: false, node: true });
      const elsewhere = path.join(sb.dir, "synced", "afk");
      writeFileSync(path.join(sb.dir, "mount-src"), elsewhere);
      const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: elsewhere });
      expect(r.status, r.out).toBe(0);
      expect(readFileSync(path.join(sb.state, "kind.yaml"), "utf8")).toContain(`hostPath: "${elsewhere}", containerPath: /afk-backups`);
      expect(values(sb).export.hostPath).toBe("/afk-backups");
      expect(r.out).toContain(`the nightly export writes to ${elsewhere}`);
      writeFileSync(path.join(sb.dir, "cluster"), "");
      const later = path.join(sb.dir, "other");
      const again = run(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: later });
      expect(again.status, again.out).toBe(0);
      expect(again.out).toContain(`archives go to ${elsewhere}, the folder this cluster mounted when it was made, not ${later}`);
      expect(again.out).toContain(`the nightly export writes to ${elsewhere}`);
    });

    it("keys hub.env names keep working, and the switch makes no others", () => {
      const sb = up();
      const named = { AFK_EXPORT_ARCHIVE_KEY: "QVJDSElWRQ==", AFK_EXPORT_SIGNING_KEY: "U0lHTklORw==" };
      for (const env of [named, { ...named, AFK_LOCAL_BACKUPS: "1" }]) {
        const r = run(sb, "up.sh", [], env);
        expect(r.status, r.out).toBe(0);
        expect(values(sb).export).toMatchObject({ archiveKey: "QVJDSElWRQ==", signingKey: "U0lHTklORw==", schedule: "0 3 * * *" });
      }
      expect(moves(sb)).toEqual([]);
      // cluster-base's and the hub's, once a run: never the hub's again.
      expect(installs(sb)).toHaveLength(4);
    });

    it("on a cluster with no backups folder, makes the keys but schedules nothing, and prints the remake through an export and an import", () => {
      const sb = up();
      writeFileSync(path.join(sb.dir, "no-mount"), "");
      const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(r.status, r.out).toBe(0);
      expect(printed(r.out)).not.toBeNull();
      expect(values(sb).export).not.toHaveProperty("schedule");
      expect(values(sb).export).not.toHaveProperty("hostPath");
      expect(r.out).toContain("only\n  export.sh exports, by hand");
      const steps = ["deploy/hub/export.sh deploy/local/hub --out", "cp openbao-init.txt backups.env ~/afk-local-keep/", "deploy/local/down.sh", "deploy/local/up.sh", "deploy/hub/import.sh deploy/local/hub", "rm -f deploy/local/.state/openbao-cells.done deploy/local/.state/openbao-board.done"];
      const at = steps.map((s) => r.out.indexOf(s));
      expect(at.every((i) => i > 0), r.out).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    });

    it("prints and keeps nothing where the signing key can't be made", () => {
      const sb = up();
      writeFileSync(path.join(sb.dir, "move-fails"), "");
      const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(r.status).toBe(1);
      expect(printed(r.out)).toBeNull();
      expect(r.out).toContain("OpenBao already holds a signing key");
      expect(r.out).toContain("the signing key wasn't made, so the export isn't on");
      expect(kept(sb)).toMatch(/^LOCAL_BACKUPS=on\nLOCAL_ARCHIVE_KEY=""\n/);
    });

    it("makes no keys, and changes nothing, where its output isn't a terminal", () => {
      const sb = up();
      const r = run(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(r.status).toBe(1);
      expect(r.out).toContain("so it runs only in a terminal");
      expect(moves(sb)).toEqual([]);
      expect(calls(sb).filter((c) => /^(kind|install\.sh|helm|images\.sh)/.test(c))).toEqual([]);
      expect(existsSync(path.join(sb.state, "backups.env"))).toBe(false);
      // Keys already made print nothing, so a later run needs no terminal.
      expect(runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" }).status).toBe(0);
      expect(run(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" }).status).toBe(0);
    });

    // bash before 5.1, as macOS's /bin/bash 3.2, writes a here-document's or here-string's
    // expanded body to a file in TMPDIR, so none may carry the private half to disk.
    it("feeds the private half through no here-document or here-string", () => {
      const code = readFileSync(path.join(LOCAL, "up.sh"), "utf8");
      const step = code.slice(code.indexOf('step "The nightly export\'s keys"'), code.indexOf("unset ARCHIVE_PRIVATE"));
      expect(step).toContain("$ARCHIVE_PRIVATE");
      expect(step.split("\n").filter((l) => !/^\s*#/.test(l) && /<<|\$\(\s*</.test(l))).toEqual([]);
    });

    it("keeps the private half out of bash -x's trace", () => {
      const sb = up();
      const r = spawnSync("python3", ["-I", "-c", `import os, pty, sys\nsys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))`, "bash", "-x", path.join(sb.local, "up.sh")], {
        cwd: sb.dir,
        encoding: "utf8",
        timeout: 60_000,
        stdio: ["ignore", "pipe", "pipe"],
        env: { HOME: sb.dir, PATH: `${path.join(sb.dir, "bin")}:${process.env.PATH}`, NODE_ENV: "test", AFK_LOCAL_BACKUPS: "1" },
      });
      const out = (r.stdout + r.stderr).replace(/\r\n/g, "\n");
      expect(r.status, out).toBe(0);
      const key = printed(out)!;
      expect(key).not.toBeNull();
      expect(out.split(key)).toHaveLength(2);
      expect(out).toContain("+ export_values");
    });

    it("says so where the export's user, in the folder's group as the node sees it, can't write there", () => {
      const sb = up();
      writeFileSync(path.join(sb.dir, "unwritable"), "");
      const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("✗ but the export's user (uid 1000, in the folder's group 20 as the node sees it) can't write to");
      expect(calls(sb)).toContain(`docker exec ${NODE} setpriv --reuid=1000 --regid=1000 --groups=20 sh -c touch /afk-backups/.afk-write-check && rm /afk-backups/.afk-write-check`);
    });

    it("says how to turn it on where nothing has", () => {
      const sb = up();
      const r = run(sb, "up.sh");
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("no nightly export: AFK_LOCAL_BACKUPS=1 turns it on");
      expect(values(sb).export).toBeUndefined();
      expect(moves(sb)).toEqual([]);
    });
  });
});

describe("deploy/local, in a checkout of afk-releases/afk (AFK-12421)", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("in a checkout of afk-releases/afk, up.sh needs no buildx, packages nothing, and hands the release's chart to the hub and the cell", () => {
    // A checkout of afk-releases/afk (AFK-12421): images.sh pulled afk's
    // published images and the release's own chart package, so nothing is
    // built or packaged here, and buildx isn't needed.
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "no-buildx"), "");
    const chart = path.join(sb.dir, "chart");
    mkdirSync(path.join(chart, "afk-cell"), { recursive: true });
    writeFileSync(path.join(chart, "afk-cell", "Chart.yaml"), "apiVersion: v2\nname: afk-cell\nversion: 0.3.9\n");
    const tgz = path.join(sb.dir, "afk-cell-0.3.9.tgz");
    spawnSync("tar", ["-czf", tgz, "-C", chart, "afk-cell"], { cwd: sb.dir });
    const digest = `sha256:${createHash("sha256").update(readFileSync(tgz)).digest("hex")}`;
    mkdirSync(path.join(sb.dir, "more"), { recursive: true });
    writeFileSync(path.join(sb.dir, "more", "git"), `case "$*" in *trailers:key=Published-from*) echo fedcba9876543210fedcba9876543210fedcba98; exit 0 ;; esac\n`);
    writeFileSync(path.join(sb.dir, "more", "images.sh"),
      `[ "\${1:-}" = push ] || printf 'HUB_DIGEST=sha256:00\\nSHELL_DIGEST=sha256:5e11\\nRUNNER=afk/runner:fedcba987654\\nTOOLCHAIN=afk/default:fedcba987654\\nAGENT_IMAGE=afk/agent:0a9e00000000@sha256:a6e\\nCHART_TGZ=${tgz}\\n' > "${sb.local}/.state/images.env"; exit 0\n`);
    for (const s of ["install.sh", "publish.sh"]) writeFileSync(path.join(sb.dir, "more", s), `echo "$me AFK_CELL_CHART=\${AFK_CELL_CHART:-}" >> "${sb.dir}/charts-handed"\n`);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("== afk's images, as afk published fedcba987654");
    expect(calls(sb).filter((c) => c.startsWith("package.sh"))).toEqual([]);
    const handed = readFileSync(path.join(sb.dir, "charts-handed"), "utf8").trim().split("\n");
    expect(handed).toContain(`publish.sh AFK_CELL_CHART=${tgz}`);
    expect(handed.filter((l) => l.startsWith("install.sh")).at(-1)).toBe(`install.sh AFK_CELL_CHART=${tgz}`);
    const values = readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8");
    expect(values).toContain("version: 0.3.9");
    expect(values).toContain(`digest: ${digest}`);
  });
});

// A kind cluster gone while .state was kept (AFK-11865): its CA key and OpenBao went with it.
describe("deploy/local: a kind cluster gone with .state kept", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const KEY_GONE = "✗ the kind cluster that held the sample's CA key and OpenBao is gone";
  const INSTALLS = /^(images\.sh|install\.sh|publish\.sh|package\.sh|helm)/;

  it("up.sh on a new cluster, with .state's CA kept and its key gone, stops with a line saying to start again", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "ca-secret-gone"), "");
    const crt = path.join(sb.state, "ca.crt");
    const before = readFileSync(crt, "utf8");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain(`${KEY_GONE}, and ${sb.state} was kept: run deploy/local/down.sh, then deploy/local/up.sh, and trust the new ${crt}`);
    expect(r.out).not.toContain("nightly export's keys");
    expect(readFileSync(crt, "utf8")).toBe(before);
    expect(calls(sb).filter((c) => INSTALLS.test(c) || c.includes("create secret tls"))).toEqual([]);
  });

  it("up.sh, stopping on a lost CA key, says to keep backups.env across the remake where there is one", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "ca-secret-gone"), "");
    writeFileSync(path.join(sb.state, "backups.env"), "LOCAL_BACKUPS=\n");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain(`To keep the nightly export's keys, copy ${path.join(sb.state, "backups.env")} out before down.sh`);
  });

  it("up.sh with no CA Secret but the key still in .state goes on and puts the key into the cluster", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "ca-secret-gone"), "");
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain(KEY_GONE);
    expect(calls(sb).some((c) => c.includes("-n cert-manager create secret tls afk-local-ca"))).toBe(true);
    expect(readdirSync(sb.state).filter((f) => f.startsWith("ca.key"))).toEqual([]);
  });

  it("up.sh stops without the line where the cluster's API fails reading the CA Secret", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "ca-read-fails"), "");
    const r = run(sb, "up.sh");
    expect(r.status).not.toBe(0);
    expect(r.out).not.toContain(KEY_GONE);
    expect(calls(sb).filter((c) => INSTALLS.test(c))).toEqual([]);
  });
});

/*
 * The sample as the real board (AFK-10249): its hub runs with realBoard
 * true, OpenBao set up for the board by board.py, and a sample that ran as a
 * fixture board exports before its first boot as the real board, which
 * moves its secrets into OpenBao; or, with no export set up, stays a fixture
 * board until told.
 */
describe("deploy/local's colleagues (AFK-13408)", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ADA = "ada@acme.example";
  const GRACE = "grace@globex.example";
  const sample = () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    return sb;
  };
  const listed = (sb: { state: string }) => {
    const f = path.join(sb.state, "people");
    return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : null;
  };
  const dexPeople = (sb: { state: string }) => parse(readFileSync(path.join(sb.state, "dex-people.yaml"), "utf8")).people;
  const digest = (sb: { state: string }) => parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8")).shells.image.digest;
  // The Secret the chart names for a colleague: the first 10 hex of the email's sha256.
  const secretOf = (email: string) => `dex-person-${createHash("sha256").update(email).digest("hex").slice(0, 10)}`;
  const shellCalls = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("kubectl") && c.includes("afk-shells"));

  it("keeps the list in .state/people at mode 600, lowercased and once each, and hands it to both of Dex's installs", () => {
    const sb = sample();
    writeFileSync(path.join(sb.state, "tailnet"), "mac.tail1234.ts.net\n");
    writeFileSync(path.join(sb.dir, "door-holds-dex"), "");
    exe(path.join(sb.dir, "deploy", "hub", "install.sh"), `echo "hub install.sh $*" >> "${sb.calls}"\nrm -f "${path.join(sb.dir, "door-holds-dex")}"`);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: `Ada@Acme.example, ${GRACE} ${ADA}` });
    expect(r.status, r.out).toBe(0);
    expect(listed(sb)).toEqual([ADA, GRACE]);
    expect(statSync(path.join(sb.state, "people")).mode & 0o777).toBe(0o600);
    expect(dexPeople(sb)).toEqual([ADA, GRACE]);
    const dex = calls(sb).filter((c) => c.startsWith("helm") && c.includes("upgrade --install dex"));
    expect(dex).toHaveLength(2);
    for (const d of dex) expect(d).toContain(`-f ${path.join(sb.state, "dex-people.yaml")}`);
  });

  it("keeps the list on a run without the setting and on up.sh --start, replaces it with a list, and empties it with none", () => {
    const sb = sample();
    expect(run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: `${ADA},${GRACE}` }).status).toBe(0);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(listed(sb)).toEqual([ADA, GRACE]);
    expect(dexPeople(sb)).toEqual([ADA, GRACE]);
    const r = run(sb, "up.sh", ["--start"], { AFK_LOCAL_PEOPLE: "none" });
    expect(r.status, r.out).toBe(0);
    expect(listed(sb)).toEqual([ADA, GRACE]);
    expect(run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: GRACE }).status).toBe(0);
    expect(listed(sb)).toEqual([GRACE]);
    expect(dexPeople(sb)).toEqual([GRACE]);
    expect(run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: "none" }).status).toBe(0);
    expect(listed(sb)).toEqual([]);
    expect(dexPeople(sb)).toEqual([]);
  });

  it.each([
    ["something that isn't an email", `${ADA} grace`, "not grace"],
    ["the Admin", `${ADA},admin@afk.localhost`, "never admin@afk.localhost"],
  ])("refuses %s before changing anything, keeping the list", (_, given, says) => {
    const sb = sample();
    writeFileSync(path.join(sb.state, "people"), `${GRACE}\n`);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: given });
    expect(r.status).toBe(1);
    expect(r.out).toContain(says);
    expect(r.out).not.toContain("== ");
    expect(calls(sb).filter((c) => /^(kind|kubectl|helm)/.test(c) || BUILDS.test(c))).toEqual([]);
    expect(listed(sb)).toEqual([GRACE]);
  });

  it("prints the command that reads each colleague's password, and reads none itself", () => {
    const sb = sample();
    const r = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: `${ADA} ${GRACE}` });
    expect(r.status, r.out).toBe(0);
    for (const email of [ADA, GRACE]) {
      expect(r.out).toContain(`    ${email}\n      kubectl --context kind-afk-local -n dex get secret ${secretOf(email)} -o jsonpath='{.data.password}' | base64 -d; echo\n`);
    }
    expect(calls(sb).filter((c) => c.includes("dex-person-") || c.includes("secret dex-admin"))).toEqual([]);
    expect(secretOf(ADA)).toBe("dex-person-2a1322415f");
    // Prints nothing of colleagues where there are none.
    const none = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: "none" });
    expect(none.out).not.toContain("dex-person-");
  });

  it("takes the terminal away while anyone is listed, deleting afk-shells' pods once the hub is upgraded, and puts it back once the list is emptied", () => {
    const sb = sample();
    const r = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: ADA });
    expect(r.status, r.out).toBe(0);
    expect(digest(sb)).toBe("");
    expect(r.out).toContain("no terminal of anyone's own while colleagues are on the sample");
    const made = calls(sb);
    const shells = shellCalls(sb);
    expect(shells).toEqual([
      "kubectl --context kind-afk-local -n afk-shells delete pods --all --ignore-not-found",
      "kubectl --context kind-afk-local wait --for=delete namespace/afk-shells --timeout=300s",
    ]);
    const install = made.findIndex((c) => c.startsWith("install.sh") && c.endsWith(path.join(sb.local, "hub")));
    const rollout = made.findIndex((c) => c.includes("rollout status deployment/afk-hub"));
    expect(install).toBeGreaterThan(-1);
    expect(rollout).toBeGreaterThan(install);
    expect(made.indexOf(shells[0])).toBeGreaterThan(rollout);
    expect(made.indexOf(shells[1])).toBeGreaterThan(made.indexOf(shells[0]));

    rmSync(sb.calls);
    const back = run(sb, "up.sh", [], { AFK_LOCAL_PEOPLE: "none" });
    expect(back.status, back.out).toBe(0);
    expect(digest(sb)).toBe("sha256:5e11");
    expect(shellCalls(sb)).toEqual([]);
    expect(back.out).not.toContain("no terminal of anyone's own");
  });
});

describe("deploy/local's real board", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const values = (sb: { state: string }) => parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8"));
  const keys = "Recovery keys:\n  1. key-one\n  2. key-two\n  3. key-three\n";
  const LEFT = ["/data/afk/accounts/personal.token", "/data/secrets/connections/acme/k1.json"];
  // A sample that has run as a fixture board, and the server's record of its move, written after up.sh began.
  function fixtureSample(opts: { export: boolean }) {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.state, "openbao-init.txt"), keys);
    writeFileSync(path.join(sb.dir, "real"), "false");
    if (opts.export) writeFileSync(path.join(sb.dir, "export"), "");
    writeFileSync(path.join(sb.dir, "moved.json"), JSON.stringify({ at: new Date(Date.now() + 60_000).toISOString(), files: [...LEFT, "/data/afk/accounts/gone.token"], failed: [] }));
    writeFileSync(path.join(sb.dir, "left"), LEFT.join("\n") + "\n");
    return sb;
  }

  it("exports a sample that ran as a fixture board, sets OpenBao up for the board, then upgrades it to the real board, and lists the files the move left", () => {
    const sb = fixtureSample({ export: true });
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(values(sb).realBoard).toBe(true);
    const made = calls(sb);
    const exported = made.findIndex((c) => c.startsWith(`export.sh ${path.join(sb.local, "hub")} --out ${path.join(sb.dir, "afk-local-backups")}/afk-local-before-openbao-`));
    const board = made.indexOf("board.py --context kind-afk-local --keys-stdin --yes");
    // cluster-base's install.sh and then the hub's both take the hub directory: only the first comes before board.py.
    const installs = made.flatMap((c, i) => (c.startsWith("install.sh") && c.endsWith(path.join(sb.local, "hub")) ? [i] : []));
    expect(exported).toBeGreaterThan(-1);
    expect(board).toBeGreaterThan(exported);
    expect(installs).toHaveLength(2);
    expect(installs[1]).toBeGreaterThan(board);
    expect(readFileSync(path.join(sb.dir, "board-keys"), "utf8")).toBe("key-one\nkey-two\n");
    // Each file still there, and the command that deletes them; up.sh deletes none.
    expect(r.out).toContain(`    ${LEFT[0]}\n    ${LEFT[1]}\n`);
    expect(r.out).not.toContain("gone.token");
    expect(r.out).toContain(`kubectl --context kind-afk-local -n afk exec deploy/afk-hub -c afk -- rm -f ${LEFT.join(" ")}`);
    expect(made.filter((c) => c.includes("rm -f /data"))).toEqual([]);
  });

  it("with no export set up, keeps the hub a fixture board, moves nothing, and says how to go on", () => {
    const sb = fixtureSample({ export: false });
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(values(sb).realBoard).toBe(false);
    expect(calls(sb).filter((c) => /^(export\.sh|board\.py)/.test(c))).toEqual([]);
    // The rest of the sample is upgraded as ever.
    expect(calls(sb).some((c) => c.startsWith("install.sh") && c.endsWith(path.join(sb.local, "cells", "local")))).toBe(true);
    expect(r.out).toContain("turn its nightly export on");
    expect(r.out).toContain("AFK_LOCAL_BACKUPS=1");
    expect(r.out).toContain("AFK_LOCAL_MOVE_WITHOUT_EXPORT=1");
    expect(r.out).not.toContain("secrets are in OpenBao");
  });

  it("with the switch turning the export on this run, moves nothing yet and says the next run exports, then moves (AFK-10245)", () => {
    const sb = fixtureSample({ export: false });
    writeFileSync(path.join(sb.state, "openbao-init.txt"), "Recovery keys:\n  1. key-one\n  2. key-two\n  3. key-three\n");
    const r = runTty(sb, "up.sh", [], { AFK_LOCAL_BACKUPS: "1" });
    expect(r.status).toBe(1);
    expect(values(sb).realBoard).toBe(false);
    expect(values(sb).export).toMatchObject({ signingKey: SIGNING });
    expect(calls(sb).filter((c) => /^(export\.sh|board\.py)/.test(c))).toEqual([]);
    expect(r.out).toContain("Its nightly export is on now, so run");
    expect(r.out).not.toContain("AFK_LOCAL_MOVE_WITHOUT_EXPORT=1");
  });

  it("goes on without an export where AFK_LOCAL_MOVE_WITHOUT_EXPORT=1 says so", () => {
    const sb = fixtureSample({ export: false });
    const r = run(sb, "up.sh", [], { AFK_LOCAL_MOVE_WITHOUT_EXPORT: "1" });
    expect(r.status, r.out).toBe(0);
    expect(values(sb).realBoard).toBe(true);
    expect(calls(sb).filter((c) => c.startsWith("export.sh"))).toEqual([]);
    expect(calls(sb)).toContain("board.py --context kind-afk-local --keys-stdin --yes");
    expect(r.out).toContain("secrets are in OpenBao");
  });

  it("on a sample already the real board, exports nothing, lists nothing, and runs board.py again only once it changes", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.state, "openbao-init.txt"), keys);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("board.py"))).toHaveLength(1);
    expect(calls(sb).filter((c) => c.startsWith("export.sh"))).toEqual([]);
    writeFileSync(path.join(sb.dir, "deploy", "hub", "openbao", "board.py"), readFileSync(path.join(sb.dir, "deploy", "hub", "openbao", "board.py"), "utf8") + "\n# changed\n");
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("board.py"))).toHaveLength(2);
    expect(r.out).not.toContain("secrets are in OpenBao");
  });

  it("stops where the server's move hasn't ended, naming its log", () => {
    const sb = fixtureSample({ export: true });
    rmSync(path.join(sb.dir, "moved.json"));
    exe(path.join(sb.dir, "bin", "sleep"), "exit 0");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain("hasn't finished moving the board's secrets into OpenBao");
  });

  it("names AFK_TIME_ZONE as the hub's timeZone, and refuses one that isn't a time zone before changing anything", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh", [], { AFK_TIME_ZONE: "Europe/Paris" }).status).toBe(0);
    expect(values(sb).timeZone).toBe("Europe/Paris");
    expect(run(sb, "up.sh").status).toBe(0);
    expect(values(sb).timeZone).toBeUndefined();
    const before = calls(sb).length;
    const r = run(sb, "up.sh", [], { AFK_TIME_ZONE: "Mars/Olympus" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("AFK_TIME_ZONE is an IANA time zone, such as Europe/Paris: not Mars/Olympus");
    expect(calls(sb).slice(before).filter((c) => /^(kind|kubectl|helm)|install\.sh/.test(c))).toEqual([]);
  });
});

describe("deploy/local's OpenBao", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a sample whose first init.py failed after its keys is set up by the next up.sh, never initialised again (AFK-10817)", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    // A new sample: no OpenBao yet, so up.sh runs init.py, which prints the keys
    // and then fails, as an OpenBao not yet active refused its first mount.
    rmSync(path.join(sb.state, "openbao-init.txt"));
    rmSync(path.join(sb.state, "openbao-cells.done"));
    const init = path.join(sb.dir, "deploy", "hub", "openbao", "init.py");
    writeFileSync(init, `import sys\nopen("${sb.calls}", "a").write("init.py\\n")\n` +
      `print("Recovery keys:\\n  1. key-one\\n  2. key-two\\n  3. key-three", flush=True)\nsys.exit("✗ POST sys/mounts/afk: HTTP 307")\n`);
    const first = run(sb, "up.sh");
    const set = (r: { status: number | null; out: string }) => ({
      failed: r.status !== 0,
      refused: r.out.includes("✗ POST sys/mounts/afk: HTTP 307"),
      inits: calls(sb).filter((c) => c === "init.py").length,
      board: calls(sb).includes("board.py --context kind-afk-local --keys-stdin --yes"),
      cells: calls(sb).includes("cells.py --context kind-afk-local --keys-stdin"),
    });
    expect(set(first), first.out).toEqual({ failed: true, refused: true, inits: 1, board: false, cells: false });
    // Run again: the keys are kept, so board.py and cells.py make the mounts and roles from them.
    const again = run(sb, "up.sh");
    const piped = (f: string) => readFileSync(path.join(sb.dir, f), "utf8");
    expect({ ...set(again), keys: [piped("board-keys"), piped("keys")] }, again.out).toEqual({
      failed: false, refused: false, inits: 1, board: true, cells: true, keys: ["key-one\nkey-two\n", "key-one\nkey-two\n"],
    });
  });
});

// The sample's CNI (AFK-10529): Calico, never kindnet, whose policy missed pods made after its first sync.
describe("deploy/local's Calico", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const calicoApplied = (sb: { local: string; calls: string }) =>
    calls(sb).some((c) => c.startsWith("kubectl") && c.includes("apply --server-side --force-conflicts -f " + path.join(sb.local, "calico.yaml")));

  it("up.sh makes a cluster without kindnet, over kind's pod range, and installs Calico on it", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    const made = parse(readFileSync(path.join(sb.state, "kind.yaml"), "utf8"));
    expect(made.networking).toEqual({ disableDefaultCNI: true, podSubnet: "10.244.0.0/16" });
    expect(calls(sb)).toContain(`curl -fsSL -o ${calls(sb).find((c) => c.startsWith("curl"))!.split(" ")[3]} https://github.com/projectcalico/calico/releases/download/v3.33.1/crd.projectcalico.org.v1-v3.33.1.tgz`);
    expect(calls(sb).some((c) => c.startsWith("kubectl") && /apply --server-side --force-conflicts -f .*\/crd\.projectcalico\.org\.v1\/templates\/calico$/.test(c))).toBe(true);
    expect(calicoApplied(sb)).toBe(true);
    expect(calls(sb).some((c) => c.includes("rollout status daemonset/calico-node"))).toBe(true);
    // Calico goes in before CoreDNS is waited on, which runs only once pods have a network.
    const at = (re: RegExp) => calls(sb).findIndex((c) => re.test(c));
    expect(at(/calico\.yaml$/)).toBeLessThan(at(/rollout status deployment\/coredns/));
    expect(calls(sb).filter((c) => c === `docker stop ${NODE}`)).toEqual([]);
    expect(r.out).toContain("✓ Calico v3.33.1\n");
    expect(readdirSync(sb.state).filter((f) => f.startsWith("calico."))).toEqual([]);
  });

  it("a rerun of up.sh on a sample made with kindnet moves it to Calico in place, restarting the node once", () => {
    const sb = sandbox({ cluster: true, node: true, kindnet: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    const c = calls(sb);
    const at = (s: string) => c.findIndex((x) => x.includes(s));
    expect(at("delete daemonset kindnet")).toBeGreaterThan(c.findIndex((x) => x.endsWith("calico.yaml")));
    expect(at(`docker exec ${NODE} rm -f /etc/cni/net.d/10-kindnet.conflist`)).toBeGreaterThan(at("delete daemonset kindnet"));
    expect(c.filter((x) => x === `docker stop ${NODE}`)).toHaveLength(1);
    expect(c.indexOf(`docker start ${NODE}`)).toBeGreaterThan(c.indexOf(`docker stop ${NODE}`));
    expect(c.filter((x) => x.includes("rollout status daemonset/calico-node"))).toHaveLength(2);
    expect(at("wait --for=condition=Ready node --all")).toBeGreaterThan(c.indexOf(`docker start ${NODE}`));
    // It waits on the pods the restart brought back, after Calico is up again.
    expect(at("get pods --all-namespaces --field-selector=status.phase=Running")).toBeGreaterThan(c.findLastIndex((x) => x.includes("rollout status daemonset/calico-node")));
    expect(r.out).toContain("moving the sample from kindnet to Calico: the node restarts once");
    expect(r.out).toContain("✓ Calico v3.33.1, in kindnet's place");
    // A second rerun finds Calico alone, and restarts nothing.
    writeFileSync(sb.calls, "");
    expect(run(sb, "up.sh").status).toBe(0);
    expect(calls(sb).filter((x) => x === `docker stop ${NODE}` || x.includes("delete daemonset kindnet"))).toEqual([]);
  });

  it("up.sh stops, before the cluster base, where kindnet is still there after the move", () => {
    const sb = sandbox({ cluster: true, node: true, kindnet: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "kindnet-stays"), "");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain("kindnet is still in the sample after its move to Calico, so its sessions' egress isn't held");
    expect(calls(sb).some((c) => c.startsWith("install.sh"))).toBe(false);
  });

  it("up.sh refuses a Calico CRD chart whose sha256 isn't the one it pins, and applies nothing of Calico", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "crds-sum"), "0".repeat(64));
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain(`crd.projectcalico.org.v1-v3.33.1.tgz hashes ${"0".repeat(64)}, not the ${CALICO_CRDS_SHA256} up.sh names`);
    expect(calls(sb).some((c) => c.startsWith("kubectl") && c.includes("calico"))).toBe(false);
    expect(readdirSync(sb.state).filter((f) => f.startsWith("calico."))).toEqual([]);
  });

  it("up.sh takes Calico's CRD chart from AFK_CHARTS_DIR where it's set, fetching nothing", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const charts = path.join(sb.dir, "charts");
    mkdirSync(charts);
    cpSync(path.join(sb.dir, "calico-crds.tgz"), path.join(charts, "crd.projectcalico.org.v1-v3.33.1.tgz"));
    const r = run(sb, "up.sh", [], { AFK_CHARTS_DIR: charts });
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("curl") && c.includes("calico"))).toEqual([]);
    expect(calicoApplied(sb)).toBe(true);
  });

  it("calico.yaml pins every image by digest, holds no CRD, and pools kind's pod range with no tunnel", () => {
    const docs = readFileSync(path.join(LOCAL, "calico.yaml"), "utf8").split(/^---$/m).map((d) => parse(d)).filter(Boolean);
    expect(docs.some((d) => d.kind === "CustomResourceDefinition")).toBe(false);
    const images = readFileSync(path.join(LOCAL, "calico.yaml"), "utf8").match(/^\s*image: .*$/gm)!.map((l) => l.trim().slice(7));
    expect(images.length).toBeGreaterThan(0);
    for (const i of images) expect(i).toMatch(/^quay\.io\/calico\/[a-z-]+:v3\.33\.1@sha256:[0-9a-f]{64}$/);
    const node = docs.find((d) => d.kind === "DaemonSet" && d.metadata.name === "calico-node");
    const env = Object.fromEntries(node.spec.template.spec.containers[0].env.map((e: { name: string; value?: string }) => [e.name, e.value]));
    expect(env).toMatchObject({ CALICO_IPV4POOL_CIDR: "10.244.0.0/16", CALICO_IPV4POOL_IPIP: "Never", CALICO_IPV4POOL_VXLAN: "Never" });
  });

  it("a kind copy is handed the same Calico CRD chart up.sh pins", () => {
    const sources = JSON.parse(readFileSync(path.join(LOCAL, "..", "copy", "kind", "sources.json"), "utf8")) as { name: string; sha256: string }[];
    expect(sources.find((s) => s.name === "crd.projectcalico.org.v1-v3.33.1.tgz")?.sha256).toBe(CALICO_CRDS_SHA256);
  });
});

describe("deploy/local: query_history's roles", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // query_history on the sample (AFK-10248): the chart's roles' settings,
  // applied once to an afk-pg made before history was on.
  it("up.sh gives an afk-pg made before history its roles' settings once, as superuser in the primary, and restarts afk-hub to grant them", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "pg-settings"), "12\n");
    writeFileSync(path.join(sb.dir, "pg-grants"), "2\n");
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(applied(sb)).toEqual(APPLY.map((l) => `${l};`));
    expect(psqlCalls(sb).every((c) => c === "kubectl --context kind-afk-local -n afk exec -i afk-pg-1 -c postgres -- psql -U postgres -d afk -v ON_ERROR_STOP=1 -qAt")).toBe(true);
    const made = calls(sb);
    expect(made).toContain("helm --kube-context kind-afk-local get manifest afk-hub --namespace afk");
    const restart = made.indexOf("kubectl --context kind-afk-local -n afk rollout restart deployment/afk-hub");
    expect(restart).toBeGreaterThan(made.findIndex((c) => c.includes(" psql ")));
    expect(restart).toBeGreaterThan(made.findIndex((c) => c.startsWith("install.sh") && c.endsWith(path.join(sb.local, "hub"))));
    expect(r.out).toContain("✓ query_history's roles' settings, applied to afk-pg once");
    expect(r.out).toContain("✓ afk-hub restarted, to grant query_history's roles");
    expect(readdirSync(sb.state).filter((f) => f.startsWith("history."))).toEqual([]);

    // Again, and on a start: nothing applied, nothing restarted.
    writeFileSync(sb.calls, "");
    const again = run(sb, "up.sh");
    expect(again.status, again.out).toBe(0);
    expect(applied(sb)).toHaveLength(APPLY.length);
    expect(calls(sb).filter((c) => c.includes("rollout restart"))).toEqual([]);
    expect(again.out).not.toContain("query_history's roles");
    writeFileSync(sb.calls, "");
    expect(run(sb, "up.sh", ["--start"]).status).toBe(0);
    expect(psqlCalls(sb)).toEqual([]);
    expect(applied(sb)).toHaveLength(APPLY.length);
  });

  it("up.sh on a sample made with history on applies nothing and restarts nothing", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(psqlCalls(sb).length).toBeGreaterThan(0);
    expect(applied(sb)).toEqual([]);
    expect(calls(sb).filter((c) => c.includes("rollout restart"))).toEqual([]);
  });

  it("up.sh restarts afk-hub where the roles' settings hold but the server never granted them", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "pg-grants"), "2\n");
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(applied(sb)).toEqual([]);
    expect(calls(sb)).toContain("kubectl --context kind-afk-local -n afk rollout restart deployment/afk-hub");
  });

  it("up.sh stops, saying so, where the settings still don't hold once applied", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "pg-settings"), "1\n");
    writeFileSync(path.join(sb.dir, "pg-stuck"), "");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain("afk-pg still lacks query_history's roles' settings after applying them");
    expect(calls(sb).filter((c) => c.startsWith("install.sh") && c.includes(path.join("cells", "local")))).toEqual([]);
  });

  it("up.sh touches no afk-pg where the hub's values leave history off", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "manifest.yaml"), MANIFEST.replace(/^ {6}post[\s\S]*$/m, ""));
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(psqlCalls(sb)).toEqual([]);
  });
});

// The cell's sessions sized to the VM (AFK-2673), with no Do counted (AFK-11092).
describe("deploy/local's sizing", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // The cell's values, as up.sh wrote them for install.sh (AFK-2673).
  const sizing = (sb: { state: string }, v = readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8")) =>
    ({ budget: v.match(/^sessionBudget: (.*)$/m)?.[1] ?? null, memory: v.match(/^sessions:\n {2}memory: (.*)$/m)?.[1], reserve: v.match(/^ {2}reserve: (.*)$/m)?.[1] });

  // What the node holds beside the sample's own parts, and no Do counted at a size of afk's (AFK-11092).
  it.each([
    ["a 16 GiB, 6-CPU VM", "16732164096 6", "4749Mi", "4.6 GiB for sessions in 15.6 GiB and 6 CPUs"],
    ["a 24 GiB, 8-CPU VM", "25769803776 8", "13368Mi", "13.1 GiB for sessions in 24.0 GiB and 8 CPUs"],
    ["a 40 GiB, 10-CPU VM", "42949672960 10", "29752Mi", "29.1 GiB for sessions in 40.0 GiB and 10 CPUs"],
    ["a 40 GiB, 4-CPU VM", "42949672960 4", "29752Mi", "29.1 GiB for sessions in 40.0 GiB and 4 CPUs"],
  ])("up.sh sizes the cell to %s", (_, vm, memory, line) => {
    const sb = sandbox({ cluster: true, node: true, vm });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(sizing(sb)).toEqual({ budget: null, memory, reserve: "4096Mi" });
    expect(r.out).toContain(`✓ ${line}, Dos at their learned sizes, keeping 4.0 GiB for roles, Verifies and checks`);
  });

  it("up.sh counts no Do at a size of its own: its sizing names no Do's figure", () => {
    const sizer = readFileSync(path.join(LOCAL, "up.sh"), "utf8");
    const py = sizer.slice(sizer.indexOf("BASE_MIB, CONVERSATION_MIB"), sizer.indexOf("def take_out"));
    expect(py).not.toMatch(/DO_MIB|4608|sessionBudget/);
    expect(readFileSync(path.join(LOCAL, "cells", "local", "values.yaml"), "utf8")).not.toMatch(/^sessionBudget:/m);
  });

  it("up.sh refuses a VM that leaves its sessions less than one conversation, saying how big to make it", () => {
    const sb = sandbox({ cluster: true, node: true, vm: "8589934592 6" });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("8.0 GiB leaves the cell's sessions 0 MiB beside the sample's own 10.9 GiB, less than one conversation's 1536 MiB: give the VM at least 16 GiB");
    expect(r.out).not.toContain("Traceback");
  });

  it("up.sh sizes the cell to AFK_LOCAL_MEMORY_GIB and AFK_LOCAL_CPUS where they're set", () => {
    const sb = sandbox({ cluster: true, node: true, vm: "42949672960 10" });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_MEMORY_GIB: "24", AFK_LOCAL_CPUS: "8" });
    expect(r.status, r.out).toBe(0);
    expect(sizing(sb)).toEqual({ budget: null, memory: "13368Mi", reserve: "4096Mi" });
    expect(r.out).toContain("✓ 13.1 GiB for sessions in 24.0 GiB and 8 CPUs, Dos at their learned sizes, keeping 4.0 GiB for roles, Verifies and checks");
  });
});

// A person's terminal behind the installation's proxy (AFK-8593): the hub chart's shells.proxyEgress and shells.caBundle.
describe("deploy/local, the terminal behind the installation's proxy", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const shellsValues = (sb: { state: string }) => parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8")).shells;
  it("up.sh lets the terminal reach AFK_PROXY's address and port, and trusts AFK_CA_BUNDLE's certificates alone", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    // A CA of the installation's own, which isn't the sample's.
    const corpKey = path.join(sb.dir, "corp.key");
    const corpPem = path.join(sb.dir, "corp.crt");
    spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", corpKey, "-out", corpPem, "-days", "30", "-subj", "/CN=corp fixture CA"], { cwd: tmpdir() });
    const corpCert = readFileSync(corpPem, "utf8").trim();
    const corp = path.join(sb.dir, "corp-ca.pem");
    writeFileSync(corp, `Bag Attributes: exported\n${corpCert}\n`);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://10.20.0.5:3128", AFK_CA_BUNDLE: corp });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✓ the sample's terminal reaches the proxy at 10.20.0.5:3128");
    const shells = shellsValues(sb);
    expect(shells.proxyEgress).toEqual({ address: "10.20.0.5", port: 3128 });
    // The installation's certificates alone: not the line beside them, and never the sample's own CA from trust.pem.
    expect(shells.caBundle.trim()).toBe(corpCert);
    expect(shells.caBundle).not.toContain(readFileSync(path.join(sb.state, "ca.crt"), "utf8").trim().split("\n")[1]);
    // What the sample already set beside them.
    expect(shells.image.digest).toBe("sha256:5e11");
    expect(shells.nodeSelector).toEqual({ "kubernetes.io/hostname": "afk-local-control-plane" });
  });

  it("up.sh takes the proxy's address from AFK_PROXY_ADDRESS where AFK_PROXY names it by a hostname", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://proxy.corp.example:8080", AFK_PROXY_ADDRESS: "172.18.0.9" });
    expect(r.status, r.out).toBe(0);
    expect(shellsValues(sb).proxyEgress).toEqual({ address: "172.18.0.9", port: 8080 });
    expect(shellsValues(sb).caBundle).toBeUndefined();
  });

  it("up.sh opens no way for the terminal to a proxy named by a hostname alone, and says so", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://proxy.corp.example:8080" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("the sample's terminal reaches proxy.corp.example only where it is at a public address");
    expect(shellsValues(sb).proxyEgress).toBeUndefined();
  });

  it("up.sh trusts AFK_CA_BUNDLE in the terminal with no AFK_PROXY, opening no way", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const corp = path.join(sb.dir, "corp-ca.pem");
    cpSync(path.join(sb.state, "ca.crt"), corp);
    expect(run(sb, "up.sh", [], { AFK_CA_BUNDLE: corp }).status).toBe(0);
    expect(shellsValues(sb).caBundle.trim()).toBe(readFileSync(corp, "utf8").trim());
    expect(shellsValues(sb).proxyEgress).toBeUndefined();
  });

  it("up.sh refuses an AFK_PROXY_ADDRESS that isn't one address", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://proxy.corp.example:8080", AFK_PROXY_ADDRESS: "10.20.0.0/24" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("AFK_PROXY_ADDRESS is one IPv4 or IPv6 address, the proxy's: not 10.20.0.0/24");
  });

  it("up.sh with no proxy and no CA writes neither into the terminal's values", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(Object.keys(shellsValues(sb))).toEqual(["image", "nodeSelector"]);
  });
});

// A person's terminal on a network whose DNS answers with its egress
// appliance's private address (AFK-10884): its one way out, on 443.
describe("deploy/local's way out for a terminal", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("up.sh gives a person's terminal AFK_LOCAL_EGRESS as its way out, and none where it is unset", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_EGRESS: "10.100.0.9" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✓ a person's terminal reaches 10.100.0.9 on 443, this machine's way out");
    const values = () => parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8"));
    expect(values().shells).toEqual({ wayOut: "10.100.0.9/32", image: { digest: "sha256:5e11" }, nodeSelector: { "kubernetes.io/hostname": NODE } });
    expect(run(sb, "up.sh").status).toBe(0);
    expect(values().shells.wayOut).toBeUndefined();
  });
});

// A Do here asks its product's median use (AFK-13820), or what
// AFK_LOCAL_LEARNED_PERCENTILE names, for this run alone.
describe("deploy/local's percentile", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("up.sh sizes the cell's Dos at the median, or at the percentile AFK_LOCAL_LEARNED_PERCENTILE names for that run", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(percentileOf(sb)).toBe("50");
    const r = run(sb, "up.sh", [], { AFK_LOCAL_LEARNED_PERCENTILE: "75" });
    expect(r.status, r.out).toBe(0);
    expect(percentileOf(sb)).toBe("75");
    expect(run(sb, "up.sh", [], { AFK_LOCAL_LEARNED_PERCENTILE: "099" }).status).toBe(0);
    expect(percentileOf(sb)).toBe("99");
    expect(run(sb, "up.sh").status).toBe(0);
    expect(percentileOf(sb)).toBe("50");
  });

  it.each(["49", "100", "62.5", "p50", "-60"])("up.sh refuses an AFK_LOCAL_LEARNED_PERCENTILE of %s before its first step", (percentile) => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_LEARNED_PERCENTILE: percentile });
    expect(r.status).toBe(2);
    expect(r.out).toContain(`AFK_LOCAL_LEARNED_PERCENTILE is a whole number from 50 to 99: not ${percentile}`);
    expect(r.out).not.toContain("== ");
    expect(existsSync(path.join(sb.state, "cell-values.yaml"))).toBe(false);
  });

  it("up.sh --start reads no AFK_LOCAL_LEARNED_PERCENTILE, keeping the percentile the last run set", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh", [], { AFK_LOCAL_LEARNED_PERCENTILE: "75" }).status).toBe(0);
    const r = run(sb, "up.sh", ["--start"], { AFK_LOCAL_LEARNED_PERCENTILE: "p50" });
    expect(r.status, r.out).toBe(0);
    expect(percentileOf(sb)).toBe("75");
  });
});

// The swap up.sh gives Docker's VM (AFK-13822).
describe("deploy/local: the VM's swap", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const COLIMA = "unix:///Users/fixture/.colima/afk-local/docker.sock";
  const swapRuns = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("docker run") && c.includes("afk-local-swap:/swap"));
  const madeAt = (sb: { dir: string }) => readFileSync(path.join(sb.dir, "swap-gib"), "utf8").trim();
  const vmSwap = (sb: { state: string }) => path.join(sb.state, "vm-swap");

  it("on a Colima VM with none, makes half Docker's memory of it, encrypted, before the cluster, and the kubelet takes LimitedSwap", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137 });
    const all = calls(sb);
    expect({
      runs: swapRuns(sb).length,
      madeAt: madeAt(sb),
      recorded: readFileSync(vmSwap(sb), "utf8").trim(),
      beforeCluster: all.findIndex((c) => c.includes("afk-local-swap:/swap")) < all.findIndex((c) => c.startsWith("kind create")),
      memorySwap: kubelet(sb).memorySwap,
    }).toEqual({ runs: 1, madeAt: String(Math.floor(16732164096 / 2 ** 31)), recorded: "7", beforeCluster: true, memorySwap: { swapBehavior: "LimitedSwap" } });
    expect(swapRuns(sb)[0]).toContain(`--privileged -v /dev:/dev -v afk-local-swap:/swap --entrypoint bash ${V137}`);
    expect(r.out).toContain("✓ 7 GiB of swap in Docker's VM, encrypted with a key made for this boot");
  });

  it("on Docker named by DOCKER_HOST under ~/.colima, does the same", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, DOCKER_HOST: COLIMA });
    expect(madeAt(sb)).toBe("7");
    expect(kubelet(sb).memorySwap).toEqual({ swapBehavior: "LimitedSwap" });
  });

  it("on any other Docker, adds none unless AFK_LOCAL_SWAP_GIB names some, and keeps NoSwap", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137 });
    expect(swapRuns(sb)).toEqual([]);
    expect(existsSync(vmSwap(sb))).toBe(false);
    expect(kubelet(sb).memorySwap).toEqual({ swapBehavior: "NoSwap" });
  });

  it("makes none under the plain kubelet, which takes none, even on a Colima VM", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_KUBELET: "plain", AFK_LOCAL_SWAP_GIB: "4" });
    expect(swapRuns(sb)).toEqual([]);
    expect(existsSync(vmSwap(sb))).toBe(false);
  });

  it("makes the size AFK_LOCAL_SWAP_GIB names, on any Docker", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_SWAP_GIB: "4" });
    expect(madeAt(sb)).toBe("4");
    expect(kubelet(sb).memorySwap).toEqual({ swapBehavior: "LimitedSwap" });
  });

  it("=0 makes none on a Colima VM, and keeps NoSwap", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_SWAP_GIB: "0" });
    expect(swapRuns(sb)).toEqual([]);
    expect(kubelet(sb).memorySwap).toEqual({ swapBehavior: "NoSwap" });
  });

  it("where none can be added, says so with the VM's reason, keeps NoSwap and still makes the cluster", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    writeFileSync(path.join(sb.dir, "swap-fails"), "");
    const r = run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137 });
    expect(r.out).toContain("Docker's VM has no swap, and up.sh couldn't add any: losetup: /swap/swap: failed to set up loop device");
    expect({
      recorded: existsSync(vmSwap(sb)),
      memorySwap: kubelet(sb).memorySwap,
      clusters: calls(sb).filter((c) => c.startsWith("kind create")).length,
    }).toEqual({ recorded: false, memorySwap: { swapBehavior: "NoSwap" }, clusters: 1 });
  });

  it("leaves a VM with swap of its own as it is, records nothing to remake, and takes LimitedSwap", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    writeFileSync(path.join(sb.dir, "own-swap"), "");
    const r = run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137 });
    expect(r.out).not.toContain("swap in Docker's VM");
    expect(existsSync(vmSwap(sb))).toBe(false);
    expect(kubelet(sb).memorySwap).toEqual({ swapBehavior: "LimitedSwap" });
  });

  it.each([["--start", ["--start"]], ["a rerun of up.sh", []]])("%s makes it again, at the size it was made with, before the node starts", (_, args) => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(vmSwap(sb), "6\n");
    const r = run(sb, "up.sh", args as string[]);
    expect(r.status, r.out).toBe(0);
    expect(madeAt(sb)).toBe("6");
    const all = calls(sb);
    expect(all.findIndex((c) => c.includes("afk-local-swap:/swap"))).toBeLessThan(all.indexOf(`docker start ${NODE}`));
  });

  it("--start makes none where the sample was made without it, whatever the VM", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
    expect(swapRuns(sb)).toEqual([]);
  });

  it("--start with AFK_LOCAL_SWAP_GIB=0 makes none, and none from then on", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(vmSwap(sb), "6\n");
    const r = run(sb, "up.sh", ["--start"], { AFK_LOCAL_SWAP_GIB: "0" });
    expect(r.status, r.out).toBe(0);
    expect(swapRuns(sb)).toEqual([]);
    expect(existsSync(vmSwap(sb))).toBe(false);
  });

  it("refuses an AFK_LOCAL_SWAP_GIB that isn't a whole number, before its first step", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "up.sh", [], { AFK_LOCAL_SWAP_GIB: "4.5" });
    expect(r.status).toBe(2);
    expect(r.out).toContain("AFK_LOCAL_SWAP_GIB is a whole number of GiB, 0 for none: not 4.5");
    expect(r.out).not.toContain("== ");
  });

  it("down.sh turns it off by the node's image and removes its volume", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    for (const f of ["swap-volume", "node-image"]) writeFileSync(path.join(sb.dir, f), "");
    const r = run(sb, "down.sh");
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).find((c) => c.startsWith("docker run"))).toContain("--privileged -v /dev:/dev -v afk-local-swap:/swap --entrypoint bash 0ddba11");
    expect(r.out).toContain("✓ removed the VM's swap");
    const all = calls(sb);
    expect({ removed: all.includes("docker volume rm afk-local-swap"), beforeImage: all.indexOf("docker volume rm afk-local-swap") < all.indexOf("docker rmi 0ddba11") })
      .toEqual({ removed: true, beforeImage: true });
  });

  it("down.sh keeps the volume and says why where the swap can't come off, and touches none where there is none", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "swap-volume"), "");
    const r = run(sb, "down.sh");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("kept the VM's swap: it goes at the VM's next boot");
    expect(calls(sb)).not.toContain("docker volume rm afk-local-swap");
    rmSync(path.join(sb.dir, "swap-volume"));
    rmSync(sb.calls);
    expect(run(sb, "down.sh").out).not.toContain("swap");
    expect(calls(sb).filter((c) => c.startsWith("docker run"))).toEqual([]);
  });

  // The script itself, with /proc/swaps and the swap's file written by the
  // case and every command it runs a stand-in that records it. Inside the
  // container, with /dev bind-mounted, /proc/swaps names the swap
  // /mapper/afk-local-swap, as the kind copy's Docker showed (AFK-13822).
  it.each([
    ["/mapper/afk-local-swap", 0, []],
    ["/dev/mapper/afk-local-swap", 0, []],
    ["/dev/dm-0", 0, []],
    ["/swapfile", 3, ["dmsetup remove afk-local-swap"]],
  ])("keeps the swap it made when /proc/swaps names it %s, and makes none past another", (dev, status, removes) => {
    const box = mkdtempSync(path.join(tmpdir(), "vm-swap-"));
    dir = box;
    const bin = path.join(box, "bin");
    for (const c of ["losetup", "fallocate", "chmod", "blockdev", "mkswap", "swapon"]) exe(path.join(bin, c), `echo "${c} $*" >> "${box}/ran"`);
    exe(path.join(bin, "dmsetup"), `echo "dmsetup $*" >> "${box}/ran"\ncase $1 in info) [ "$2" = -c ] && echo "  0"; exit 0 ;; esac`);
    const swaps = dev === "/swapfile" ? "/swapfile                               file\t\t1024\t0\t-2" : `${dev}                  partition\t4194300\t0\t-2`;
    writeFileSync(path.join(box, "swaps"), `Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n${swaps}\n`);
    const sh = readFileSync(path.join(LOCAL, "up.sh"), "utf8").match(/^VM_SWAP_SH='([^']*)'$/m)![1]
      .replaceAll("/proc/swaps", path.join(box, "swaps")).replace("f=/swap/swap", `f=${box}/swap`);
    const r = spawnSync("bash", ["-c", sh, "vm-swap", "4"], { cwd: box, encoding: "utf8", env: { HOME: box, PATH: `${bin}:${process.env.PATH}`, NODE_ENV: "test" } });
    expect(r.status).toBe(status);
    const ran = existsSync(path.join(box, "ran")) ? readFileSync(path.join(box, "ran"), "utf8").trim().split("\n") : [];
    expect(ran.filter((l) => l.startsWith("dmsetup remove"))).toEqual(removes);
    expect(ran.filter((l) => /^(dmsetup create|swapon|fallocate)/.test(l))).toEqual([]);
  });

  it("feeds the key to dmsetup from a builtin, so it is in no command line and no file", () => {
    const sh = readFileSync(path.join(LOCAL, "up.sh"), "utf8").match(/^VM_SWAP_SH='([^']*)'$/m)![1];
    const keyed = sh.split("\n").filter((l) => l.includes("$key"));
    expect(keyed).toEqual([`printf "0 %s crypt aes-xts-plain64 %s 0 %s 0\\n" "$(blockdev --getsz "$loop")" "$key" "$loop" | dmsetup create --noudevsync "$name"`]);
    expect(sh).toContain('key=$(od -An -tx1 -N64 /dev/urandom | tr -d " \\n")');
  });
});
