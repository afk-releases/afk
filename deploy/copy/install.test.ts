import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// install.sh's rollout(), cut from the script and run against a stand-in for
// kubectl that times the wait out and serves a namespace's workload, pods and
// warnings from files, as a full copy's afk-copy-node met them (AFK-7908).
const INSTALL = readFileSync(path.join(__dirname, "install.sh"), "utf8");
const ROLLOUT = INSTALL.match(/^rollout\(\) \{\n[\s\S]*?\n\}\n/m)![0];
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const why = "dial tcp: lookup registry-cdn.example on 127.0.0.53:53: server misbehaving";
const pull = `failed to pull and unpack image "docker.io/library/debian@sha256:${"a".repeat(64)}": failed to copy: httpReadSeeker: failed open: failed to do request: Get "https://registry-cdn.example/blobs/sha256/${"b".repeat(64)}/data?Expires=x": ${why}`;

function run(opts: { rolls: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-copy-rollout-"));
  dirs.push(dir);
  const node = (name: string, labels: Record<string, string>, status: unknown) => ({ metadata: { name, labels }, spec: { nodeName: "aks-copy-0" }, status });
  // A namespace's worth of other pods, past what one argument may hold.
  const others = Array.from({ length: 400 }, (_, i) => node(`coredns-${i}`, { app: "coredns" }, { phase: "Running", note: "x".repeat(400) }));
  writeFileSync(path.join(dir, "workload.json"), JSON.stringify({ spec: { selector: { matchLabels: { app: "afk-copy-node" } } } }));
  writeFileSync(path.join(dir, "pods.json"), JSON.stringify({ items: [...others, node("afk-copy-node-x1", { app: "afk-copy-node" }, {
    phase: "Pending",
    initContainerStatuses: [{ name: "names", ready: false, state: { waiting: { reason: "ImagePullBackOff", message: `Back-off pulling image: ${pull}` } } }],
    containerStatuses: [{ name: "hold", ready: false, state: { waiting: { reason: "PodInitializing" } } }],
  })] }));
  writeFileSync(path.join(dir, "events.json"), JSON.stringify({ items: [
    { involvedObject: { name: "afk-copy-node-x1" }, reason: "Failed", count: 5, lastTimestamp: "2026-01-01T00:00:01Z", message: `Failed to pull image: ${pull}` },
    { involvedObject: { name: "coredns-1" }, reason: "Unhealthy", lastTimestamp: "2026-01-01T00:00:02Z", message: "not this one" },
  ] }));
  const script = `set -euo pipefail
STATE=${dir}
k() {
  case "$*" in
    *"rollout status"*) ${opts.rolls ? "return 0" : 'echo "error: timed out waiting for the condition" >&2; return 1'} ;;
    *"get pods"*) cat ${dir}/pods.json ;;
    *"get events"*) cat ${dir}/events.json ;;
    *) cat ${dir}/workload.json ;;
  esac
}
${ROLLOUT}
rollout kube-system daemonset/afk-copy-node 10m
echo "went on"
`;
  return spawnSync("bash", ["-c", script], { encoding: "utf8" });
}

describe("a full copy's rollout wait (AFK-7908)", () => {
  it("says, where it times out, which pod waits on what and why, and stops the install", () => {
    const r = run({ rolls: false });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain("went on");
    expect(r.stdout).toContain("✗ kube-system/daemonset/afk-copy-node didn't roll out in 10m:");
    expect(r.stdout).toContain("pod afk-copy-node-x1 on aks-copy-0: Pending");
    expect(r.stdout).toMatch(/names: ImagePullBackOff: Back-off pulling image: failed to pull/);
    // A long message keeps its tail, where a pull says why it failed.
    expect(r.stdout).toContain(`${why}\n`);
    expect(r.stdout).toContain("afk-copy-node-x1 Failed x5:");
    expect(r.stdout).not.toContain("coredns");
    expect(r.stdout).not.toContain("hold:");
    expect(r.stderr).not.toMatch(/Argument list too long|Traceback/);
  });

  it("says nothing where the workload rolls out", () => {
    const r = run({ rolls: true });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("went on\n");
  });
});

describe("the copy's cell agent and its API server (AFK-3161)", () => {
  it("names the API server's private address, which denyCidrs holds, as install.sh reads it", () => {
    const values = readFileSync(path.join(__dirname, "cells/copy/values.yaml"), "utf8");
    expect(values).toMatch(/^ {2}denyCidrs: \[.*10\.98\.0\.0\/16/m);
    expect(values).toMatch(/^ {2}apiServerCidrs: \[__API_SERVER__\/32, 10\.0\.0\.1\/32\]$/m);
    expect(INSTALL).toContain("endpointslices -l kubernetes.io/service-name=kubernetes");
    expect(INSTALL).toMatch(/sed -i "s\|__API_SERVER__\|\$API_SERVER\|" "\$COPY\/cells\/copy\/values\.yaml"\n *\[ -z "\$\{AFK_COPY_EGRESS:-\}" \] \|\| egress_out "\$COPY\/cells\/copy\/values\.yaml" "\$AFK_COPY_EGRESS"\n *CELL_CHART=/);
  });
});

// The agent's own image (AFK-4677) reaches the copy's new cell through
// deploy/cell/install.sh, which mints the cell Zot's builder password into
// the file handed it and copies the image in (AFK-7337,
// deploy/cell/install-direct.test.ts).
const fn = (name: string) => INSTALL.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m"))![0];

describe("the cell step around the agent's image (AFK-3161, AFK-7337)", () => {
  it("hands the cell's install the release's chart and a file of its own state to mint the Zot's builder password into, and copies nothing itself", () => {
    expect(INSTALL).toContain('AFK_CELL_ZOT_BUILDER_FILE="$STATE/zot-builder" AFK_CELL_CHART="$CELL_CHART" "$ROOT/deploy/cell/install.sh" "$COPY/cells/copy"\n');
    expect(INSTALL).not.toMatch(/zot-copy\.py|create secret generic zot-builder/);
  });
});

// egress_out(), cut from install.sh, on a cell's values in the documentation
// range: the sandbox's egress appliance taken out of the denied range that
// holds it (AFK-3161).
function egressOut(deny: string, address: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-copy-egress-"));
  dirs.push(dir);
  const values = path.join(dir, "values.yaml");
  writeFileSync(values, `network:\n  denyCidrs: [${deny}]\n  apiServerCidrs: [__API_SERVER__/32]\n`);
  const r = spawnSync("bash", ["-c", `set -euo pipefail\n${fn("egress_out")}\negress_out ${values} ${address}`], { encoding: "utf8" });
  return { ...r, values: readFileSync(values, "utf8") };
}

describe("the copy's way out through the sandbox's egress appliance (AFK-3161)", () => {
  it("denies the range that holds the appliance but for its one address, and leaves the other ranges as they were", () => {
    const r = egressOut("10.244.0.0/16, 192.0.2.0/24, 169.254.169.254/32", "192.0.2.4");
    expect(r.status, r.stderr).toBe(0);
    const deny = /^ {2}denyCidrs: \[(.*)\]$/m.exec(r.values)![1].split(", ");
    expect(deny).toEqual([
      "10.244.0.0/16",
      "192.0.2.0/30", "192.0.2.5/32", "192.0.2.6/31", "192.0.2.8/29", "192.0.2.16/28", "192.0.2.32/27", "192.0.2.64/26", "192.0.2.128/25",
      "169.254.169.254/32",
    ]);
    expect(r.values).toContain("  apiServerCidrs: [__API_SERVER__/32]\n");
  });

  it("changes nothing where no denied range holds the address", () => {
    const r = egressOut("10.244.0.0/16, 169.254.169.254/32", "192.0.2.4");
    expect(r.status, r.stderr).toBe(0);
    expect(r.values).toContain("  denyCidrs: [10.244.0.0/16, 169.254.169.254/32]\n");
  });

  it("names the sandbox's range in the copy's values, for the install to take the appliance out of", () => {
    const values = readFileSync(path.join(__dirname, "cells/copy/values.yaml"), "utf8");
    expect(values).toMatch(/^ {2}denyCidrs: \[.*10\.98\.0\.0\/16/m);
  });
});

// The cell phase (AFK-10931), the whole script from a tree of its own, with
// stand-ins for kubectl, helm and curl, and for the cell's own install and
// check: what a `rejoin` move run has it do on a copy an import has made the
// exported one's.
describe("the cell phase, a rejoin after an installation's move (AFK-10931)", () => {
  function cellPhase(o: { released: boolean }) {
    const root = mkdtempSync(path.join(tmpdir(), "afk-copy-cell-"));
    dirs.push(root);
    const log = path.join(root, "calls.log");
    spawnSync("mkdir", ["-p", path.join(root, "deploy", "cell"), path.join(root, "bin")]);
    spawnSync("cp", ["-R", __dirname, path.join(root, "deploy", "copy")]);
    const stub = (file: string, body: string) => writeFileSync(file, `#!/usr/bin/env bash\necho "$(basename "$0") $*" >> ${log}\n${body}\n`, { mode: 0o755 });
    stub(path.join(root, "bin", "kubectl"), `case "$*" in
  *"get deploy afk-hub"*) echo 0.42.0 ;;
  *endpointslices*) echo 10.0.0.7 ;;
  *"logs deploy/afk-cell-agent"*) echo "hello: joined" ;;
esac
exit 0`);
    stub(path.join(root, "bin", "helm"), `case "$*" in *"status afk-cell "*) exit ${o.released ? 0 : 1} ;; esac\nexit 0`);
    stub(path.join(root, "bin", "curl"), "printf 200");
    stub(path.join(root, "deploy", "cell", "install.sh"), `echo "AFK_CELL_CHART=$AFK_CELL_CHART" >> ${log}`);
    stub(path.join(root, "deploy", "cell", "check.sh"), "exit 0");
    const r = spawnSync("bash", [path.join(root, "deploy", "copy", "install.sh")], {
      encoding: "utf8",
      env: { PATH: `${path.join(root, "bin")}:${process.env.PATH}`, HOME: root, AFK_COPY_PHASE: "cell", AFK_COPY_CREDENTIAL: root } as unknown as NodeJS.ProcessEnv,
    });
    return { r, calls: readFileSync(log, "utf8").split("\n").filter(Boolean), root };
  }

  it("undoes the cell's join, then joins it as a first install does, at the chart the hub names, with no images or sources", () => {
    const { r, calls, root } = cellPhase({ released: true });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const at = (pattern: RegExp) => calls.findIndex((c) => pattern.test(c));
    const uninstall = at(/^helm .*uninstall afk-cell --namespace afk-cell-copy/);
    const forget = at(/^kubectl --context copy -n afk-cell-copy delete secret afk-cell-identity/);
    const pull = at(/^helm pull oci:\/\/127\.0\.0\.1:\d+\/afk\/charts\/afk-cell --version 0\.42\.0 /);
    const join = at(/^install\.sh /);
    const check = at(/^check\.sh .*cells\/copy joined$/);
    expect([uninstall, forget, pull, join, check].every((i) => i >= 0)).toBe(true);
    expect(uninstall).toBeLessThan(forget);
    expect(forget).toBeLessThan(pull);
    expect(pull).toBeLessThan(join);
    expect(join).toBeLessThan(check);
    expect(calls).toContain(`AFK_CELL_CHART=${path.join(root, "deploy", "copy", ".state", "afk-cell-0.42.0.tgz")}`);
    // Nothing of the hub's install, the cluster base's or OpenBao's.
    expect(r.stdout).not.toMatch(/== The hub|== The cluster base|== OpenBao/);
    expect(r.stdout).toContain("✓ the copy's cell is joined to its hub again");
    expect(r.stdout).not.toContain("AFK-RECOVERY");
    expect(readFileSync(path.join(root, "deploy", "copy", "cells", "copy", "values.yaml"), "utf8")).toContain("10.0.0.7");
  });

  it("deletes the identity where the cell's release has already gone", () => {
    const { r, calls } = cellPhase({ released: false });
    expect(r.status).toBe(0);
    expect(calls.some((c) => /uninstall/.test(c))).toBe(false);
    expect(calls.some((c) => /delete secret afk-cell-identity/.test(c))).toBe(true);
  });

  it("is the rest phase's own join, so a rejoin can't drift from a first one", () => {
    expect(INSTALL.match(/^join_cell /gm)).toHaveLength(1);
    expect(INSTALL).toContain('join_cell "$(image chart version)"\necho "✓ the copy is up"');
    expect(INSTALL).toContain('  join_cell "$VERSION"\n');
  });
});
