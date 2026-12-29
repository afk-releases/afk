import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFile, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect } from "vitest";
import { parse } from "yaml";

// The local sample's sandbox (AFK-2632): stand-ins for the install scripts
// up.sh calls, and for docker, kind, kubectl and helm, which record every
// call, with the fixtures deploy/local's up*.test.ts files share (AFK-14021).
// openssl is the real one, so the CA is really signed. Nothing here reaches
// a Docker, a cluster or this checkout's own .state.
export const LOCAL = __dirname;
export const NODE = "afk-local-control-plane";
// The real openssl, and two archive keys that a file whose cases run up.sh's
// RSA genpkey makes once, by calling archiveKeysMade, and keeps outside every
// sandbox, where a case's scan of the sandbox's files can't meet them: the
// sandbox's openssl hands up.sh's RSA genpkey the first, then the second, in
// turn, so a key made again in one sandbox is another key, and every other call
// goes to the real openssl (AFK-13122).
export const OPENSSL = (process.env.PATH ?? "").split(path.delimiter).map((d) => path.join(d, "openssl")).find((f) => existsSync(f))!;
let rsaKeys = "";
export function archiveKeysMade() {
  beforeAll(async () => {
    rsaKeys = mkdtempSync(path.join(tmpdir(), "afk-local-keys-"));
    await Promise.all([1, 2].map((n) => promisify(execFile)(OPENSSL, ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:4096", "-out", path.join(rsaKeys, `${n}.pem`)], { cwd: tmpdir() })));
  });
  afterAll(() => rmSync(rsaKeys, { recursive: true, force: true }));
}
// The signing key's public half the stand-in move.py prints: an Ed25519 key's, as one base64 line.
export const SIGNING = "MCowBQYDK2VwAyEA" + "s".repeat(43) + "=";

export function exe(file: string, body: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
}

// afk-hub's afk-pg, as `helm get manifest` gives the chart's render of the
// sample's values with query_history on (AFK-10248), cut to what
// history-roles.py reads. hub-pg-connections-chart.test.ts holds APPLY to
// what history-roles.py reads from the chart's own render.
export const ROLE_SQL = (role: string) => [
  `ALTER ROLE ${role} SET default_transaction_read_only = on`,
  `ALTER ROLE ${role} SET statement_timeout = '10s'`,
  `ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '15s'`,
  `ALTER ROLE ${role} SET temp_file_limit = '1GB'`,
];
export const APPLY = [
  ...ROLE_SQL("afk_history"),
  ...ROLE_SQL("afk_history_client"),
  "ALTER ROLE afk_history_client SET track_activities = off",
  "REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC",
  "GRANT EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) TO afk",
];
export const MANIFEST = `---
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
export function historyPg(dir: string) {
  writeFileSync(path.join(dir, "pg-settings"), "0\n");
  writeFileSync(path.join(dir, "pg-grants"), "0\n");
  writeFileSync(path.join(dir, "manifest.yaml"), MANIFEST);
}

// The kubectl stand-in's cases for that afk-pg: psql in its primary, the
// Cluster's primary, and afk-hub's restart, which grants the roles.
export const historyKubectl = (dir: string) => `  *" exec -i "*" psql "*)
    sql=$(cat)
    case "$sql" in
      *"FROM pg_roles WHERE"*) echo 2 ;;
      *has_table_privilege*) cat "${dir}/pg-grants" ;;
      *pg_db_role_setting*) cat "${dir}/pg-settings" ;;
      *) printf '%s\\n' "$sql" >> "${dir}/applied.sql"; [ -f "${dir}/pg-stuck" ] || echo 0 > "${dir}/pg-settings" ;;
    esac ;;
  *"get cluster.postgresql.cnpg.io afk-pg"*) echo afk-pg-1 ;;
  *"rollout restart deployment/afk-hub"*) echo 0 > "${dir}/pg-grants" ;;`;

// CoreDNS's Corefile as kind makes it, and as a sample made since AFK-15203
// holds it: the afk.localhost rewrites and the AAAA template after \`ready\`.
export const COREFILE_KIND = `.:53 {
    errors
    health {
       lameduck 5s
    }
    ready
    kubernetes cluster.local in-addr.arpa ip6.arpa {
       pods insecure
       fallthrough in-addr.arpa ip6.arpa
       ttl 30
    }
    prometheus :9153
    forward . /etc/resolv.conf {
       max_concurrent 1000
    }
    cache 30
    loop
    reload
    loadbalance
}
`;
export const REWRITES = [
  "    rewrite name exact zot.afk.localhost zot.afk.svc.cluster.local",
  "    rewrite name exact zot.local.afk.localhost zot.afk-cell-local.svc.cluster.local",
  "    rewrite name exact dex.afk.localhost dex.dex.svc.cluster.local",
  "    rewrite name regex ^(.+\\.)?afk\\.localhost\\.$ afk-door.envoy-gateway-system.svc.cluster.local answer auto",
];
export const TEMPLATE = "    template IN AAAA . { rcode NOERROR }";
export const COREFILE_REWRITTEN = COREFILE_KIND.replace("    ready\n", `    ready\n${REWRITES.join("\n")}\n`);
export const COREFILE_MADE = COREFILE_KIND.replace("    ready\n", `    ready\n${TEMPLATE}\n${REWRITES.join("\n")}\n`);

// Docker as up.sh and down.sh call it: the VM's size from `vm`, the node
// running or not, the builder, exec into the node, and the runs on the VM.
export function docker(dir: string, log: string) {
  // The VM's inotify limits, at their floors unless a case lowers them (AFK-14078).
  mkdirSync(path.join(dir, "inotify"), { recursive: true });
  writeFileSync(path.join(dir, "inotify", "max_user_instances"), "1024\n");
  writeFileSync(path.join(dir, "inotify", "max_user_watches"), "1048576\n");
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
  # The VM's inotify limits (AFK-14078): vm-inotify.sh runs on \`inotify\`, a stand-in for
  # /proc/sys/fs/inotify, and \`inotify-fails\` fails it as a VM's read-only /proc/sys would.
  run) case "$*" in
    *" vm-inotify /proc/sys/fs/inotify "*)
      [ ! -f "${dir}/inotify-fails" ] || { echo "sh: 1: cannot create /proc/sys/fs/inotify/max_user_instances: Read-only file system" >&2; exit 2; }
      while [ "$1" != -c ]; do shift; done
      s=$2; shift 4; sh -c "$s" vm-inotify "${dir}/inotify" "$@"; exit ;;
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
export type Tailnet = { running?: boolean; https?: boolean; funnel?: boolean; name?: string };
export function sandbox(opts: { cluster: boolean; node?: boolean; builder?: boolean; vm?: string; tailnet?: Tailnet; kindnet?: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-local-"));
  const local = path.join(dir, "deploy", "local");
  mkdirSync(local, { recursive: true });
  for (const f of ["up.sh", "vm-inotify.sh", "published.sh", "stop.sh", "down.sh", "tailnet.sh", "history-roles.py", "kind.yaml", "calico.yaml", "hub", "cells"]) cpSync(path.join(LOCAL, f), path.join(local, f), { recursive: true });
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
  kubectl(dir, log);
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

// kubectl as up.sh calls it, with afk-pg as a sample made with history on
// has it, and CoreDNS's Corefile seeded as a sample made since AFK-15203 holds it.
export function kubectl(dir: string, log: string) {
  historyPg(dir);
  writeFileSync(path.join(dir, "Corefile"), COREFILE_MADE);
  exe(path.join(dir, "bin", "kubectl"), `${log}
args="$*"
case "$args" in
${historyKubectl(dir)}
  # The CA's Secret, there unless \`ca-secret-gone\` says the cluster lost it; \`ca-read-fails\` fails the read (AFK-11865).
  *"get secret afk-local-ca --ignore-not-found -o name"*) [ ! -f "${dir}/ca-read-fails" ] || exit 1; [ -f "${dir}/ca-secret-gone" ] || echo secret/afk-local-ca ;;
  *"get secret afk-local-ca -o jsonpath"*) base64 < "${dir}/ca.key" ;;
  *"get service afk-door"*) [ -f "${dir}/door-holds-dex" ] && echo "30443 30556" || echo 30443 ;;
  # CoreDNS's Corefile, kept in \`Corefile\`: a create of its ConfigMap from a file writes it (AFK-15203).
  *"get configmap coredns"*) cat "${dir}/Corefile" ;;
  *"create configmap coredns --from-file=Corefile="*) cp "$(printf '%s\\n' "$@" | sed -n 's/^--from-file=Corefile=//p')" "${dir}/Corefile"; echo "kind: ConfigMap" ;;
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
}

// The node's crictl: it lists crictl-images.json less what it removed, and
// fails a removal of any id in rmi-fails as a missed deadline does, or of
// any in rmi-late as one containerd finishes after crictl gives up.
export function crictl(dir: string, calls: string) {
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
export function archiveKeys(dir: string) {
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
export function calico(dir: string, log: string, kindnet?: boolean) {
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
export function tailscale(dir: string, calls: string, t: Tailnet) {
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
export function ca(sb: { dir: string; state: string }, days: number) {
  const r = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", path.join(sb.dir, "ca.key"), "-subj", "/CN=afk local sample CA", "-days", String(days),
    "-addext", "basicConstraints=critical,CA:true,pathlen:0", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
    "-addext", "nameConstraints=critical,permitted;DNS:afk.localhost", "-out", path.join(sb.state, "ca.crt")], { cwd: tmpdir(), encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
}

export function run(sb: { dir: string; local: string }, script: string, args: string[] = [], env: Record<string, string> = {}) {
  const r = spawnSync("bash", [path.join(sb.local, script), ...args], {
    cwd: sb.dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { HOME: sb.dir, PATH: `${path.join(sb.dir, "bin")}:${process.env.PATH}`, NODE_ENV: "test", ...env },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

// Run under a pseudo-terminal of its own, as a person runs it: what prints only to a terminal prints.
export function runTty(sb: { dir: string; local: string }, script: string, args: string[] = [], env: Record<string, string> = {}) {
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
export const CALICO_CRDS_SHA256 = readFileSync(path.join(LOCAL, "up.sh"), "utf8").match(/^CALICO_CRDS_SHA256=([0-9a-f]{64})$/m)![1];

export const calls = (sb: { calls: string }) => (existsSync(sb.calls) ? readFileSync(sb.calls, "utf8").trim().split("\n") : []);
export const openssl = (...args: string[]) => spawnSync("openssl", args, { cwd: tmpdir(), encoding: "utf8" }).stdout.trim();
export const pubkey = (cert: string) => openssl("x509", "-in", cert, "-noout", "-pubkey");
// A certificate's days from its start to its end, as openssl signed it with the real clock,
// never against the test's own, which the clock-skew check moves (AFK-3207).
export const dateOf = (cert: string, which: "startdate" | "enddate") => Date.parse(openssl("x509", "-in", cert, "-noout", `-${which}`).split("=")[1]);
export const daysLong = (cert: string) => (dateOf(cert, "enddate") - dateOf(cert, "startdate")) / 86_400_000;
// What up.sh fed psql in afk-pg's primary, and each psql call (AFK-10248).
export const psqlCalls = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("kubectl") && c.includes(" psql "));
export const applied = (sb: { dir: string }) => {
  const f = path.join(sb.dir, "applied.sql");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : [];
};
// The percentile up.sh wrote into the cell's values (AFK-13820).
export const percentileOf = (sb: { state: string }) => readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8").match(/^ {2}learnedPercentile: (.*)$/m)?.[1];
// What builds, installs or upgrades: none of it may run on a start.
export const BUILDS = /^(images\.sh|install\.sh|publish\.sh|package\.sh|helm|kind create)/;

// The kubelet's profile, as up.sh writes it for a new cluster (AFK-2628, AFK-6901).
export const kubelet = (sb: { state: string }) => {
  const kind = parse(readFileSync(path.join(sb.state, "kind.yaml"), "utf8"));
  return parse(kind.kubeadmConfigPatches[0]);
};
export const V137 = "kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5";
