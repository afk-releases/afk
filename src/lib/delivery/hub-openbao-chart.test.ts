import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseInstallOutput } from "./install-output";
import { hubTree } from "./cluster-base-tree.fixture";

/**
 * deploy/hub/install.sh installs OpenBao's chart from a file it fetched and
 * checked against the sha256 deploy/copy/sources.json names, on every path
 * (AFK-14803): from the list's URL, from a copy's AFK_CHARTS_DIR, and in the
 * take-down. The real script runs from a tree of its own (hubTree) against
 * stand-ins for kubectl, helm and curl that log every call, curl serving the
 * tree's fixture chart.
 */
const dir = mkdtempSync(path.join(tmpdir(), "hub-openbao-chart-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CHART = "openbao-0.30.8.tgz";
const URL = "https://github.com/openbao/openbao-helm/releases/download/openbao-0.30.8/openbao-0.30.8.tgz";
const AZURE = "AFK_TENANT_ID=tenant\nAFK_OPENBAO_CLIENT_ID=client\nAFK_KEY_VAULT=vault\nAFK_SNAPSHOT_ACCOUNT=acct\nAFK_SNAPSHOT_CONTAINER=c\nAFK_SNAPSHOT_PREFIX=p\n";
const DOWN = "AFK_CLOUD=aws\nAFK_OPENBAO_KMS_KEY_ID=key-id\nAFK_AWS_REGION=eu-west-2\nAFK_HUB_DOWN=1\n";

let runs = 0;
/**
 * One run, from a tree of its own, in `mode`, on `hubEnv`. `charts` says
 * whether AFK_CHARTS_DIR names the tree's charts, `served` changes what is
 * served for OpenBao's chart after the list was written, `missing` takes it
 * out of what is served, and `pin` moves OPENBAO_CHART_VERSION.
 */
function install(o: { mode?: "diff" | "apply"; hubEnv?: string; charts?: boolean; served?: string; missing?: boolean; pin?: string } = {}) {
  const at = path.join(dir, `run-${++runs}`);
  const bin = path.join(at, "bin");
  mkdirSync(bin, { recursive: true });
  const tree = hubTree(at);
  if (o.served !== undefined) writeFileSync(path.join(tree.charts, CHART), o.served);
  if (o.missing) rmSync(path.join(tree.charts, CHART));
  if (o.pin) writeFileSync(tree.install, readFileSync(tree.install, "utf8").replace(/^OPENBAO_CHART_VERSION=\S+/m, `OPENBAO_CHART_VERSION=${o.pin}`));
  const log = path.join(at, "calls");
  writeFileSync(log, "");
  const stand = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}exit 0\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  // A chart named as a file must be there, as helm reads it from the directory the script runs in. A template renders
  // one ConfigMap, and openbao-0's StatefulSet where asked for it, as the restore check reads it (AFK-5749).
  stand(
    "helm",
    `while [ "$1" = --kube-context ]; do shift 2; done
for a in "$@"; do case "$a" in *.tgz) [ -f "$a" ] || { echo "helm: no chart $a here" >&2; exit 1; } ;; esac; done
case "$*" in
  *server-statefulset.yaml*) printf 'kind: StatefulSet\\nspec:\\n  template:\\n    spec:\\n      containers:\\n        - name: openbao\\n          image: "quay.io/openbao/openbao:2.7.3"\\n          resources:\\n            limits:\\n              memory: 256Mi\\n  volumeClaimTemplates:\\n    - metadata:\\n        name: data\\n      spec:\\n        resources:\\n          requests:\\n            storage: 2Gi\\n' ;;
  template*) printf 'apiVersion: v1\\nkind: ConfigMap\\nmetadata:\\n  name: %s\\n' "$2" ;;
esac
`,
  );
  stand("kubectl", `case "$*" in *"get secret afk-internal-ca"*) echo 'Error from server (NotFound): secrets "afk-internal-ca" not found' >&2; exit 1 ;; *" -f -"*) cat >/dev/null ;; esac\n`);
  stand("curl", `while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\n[ -e "${tree.charts}/$(basename "$out")" ] || exit 22\ncp "${tree.charts}/$(basename "$out")" "$out"\n`);
  const inst = path.join(at, "hub");
  mkdirSync(inst);
  writeFileSync(path.join(inst, "values.yaml"), "name: fixture\n");
  writeFileSync(path.join(inst, "hub.env"), `AFK_KUBE_CONTEXT=fixture\nAFK_HUB_VALUES=values.yaml\n${o.hubEnv ?? AZURE}`);
  const r = spawnSync("bash", [tree.install, inst], {
    cwd: at,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...(o.charts ? tree.env : { AFK_CHARTS_DIR: "" }), AFK_DELIVERY_MODE: o.mode ?? "diff", AFK_DELIVERY_ID: "hub@test" },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls, at };
}
/**
 * The calls that change the cluster or render a release: an apply, an
 * upgrade, a template. The promote guard's render of afk-pg's Cluster, which
 * reads and refuses before anything is fetched (AFK-3355), is no change.
 */
const changes = (calls: string[]) =>
  calls.filter((c) => /^kubectl .* (apply|create|delete|patch) |^helm .*( upgrade --install | template )/.test(c) && !/ template afk-hub .* --show-only templates\/postgres\.yaml$/.test(c));
/** Each helm call that renders or installs OpenBao. */
const openbao = (calls: string[]) => calls.filter((c) => /^helm .*( upgrade --install | template )openbao /.test(c));

describe("the hub's OpenBao chart, by sha256 (AFK-14803)", () => {
  it("installs OpenBao from the file it fetched from the list's URL and checked, by its version, with no chart repository", () => {
    const r = install();
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.some((c) => / repo (add|update) /.test(c))).toBe(false);
    expect(r.calls.filter((c) => c.startsWith("curl "))).toEqual([expect.stringContaining(` ${URL}`)]);
    const named = openbao(r.calls);
    // The size read, the release and the restore check's render.
    expect(named.length).toBe(3);
    for (const c of named) {
      expect(c).toContain(` openbao ${CHART} `);
      expect(c).toContain(" --version 0.30.8 ");
    }
  });

  it("names OpenBao's version in a delivery's change set, and the same chart on every run", () => {
    const a = install();
    const b = install();
    expect(a.status, a.stderr).toBe(0);
    const release = parseInstallOutput(a.stdout).blocks.find((x) => x.release?.name === "openbao")!.release!;
    expect([release.chart, release.version]).toEqual([CHART, "0.30.8"]);
    // Each run's tree is its own, so the afk-hub chart's path is read past it.
    expect(b.stdout.split(b.at).join("<run>")).toBe(a.stdout.split(a.at).join("<run>"));
  });

  it("takes the chart from AFK_CHARTS_DIR, checked, and fetches nothing", () => {
    const r = install({ charts: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.filter((c) => c.startsWith("curl ") || / repo (add|update) |^helm .* pull /.test(c))).toEqual([]);
    expect(openbao(r.calls).length).toBe(3);
  });

  it("installs the take-down's OpenBao from the fetched file too", () => {
    const r = install({ hubEnv: DOWN });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.some((c) => / repo (add|update) /.test(c))).toBe(false);
    const release = parseInstallOutput(r.stdout).blocks.find((x) => x.release?.name === "openbao")!.release!;
    expect([release.chart, release.version]).toEqual([CHART, "0.30.8"]);
  });

  it.each([
    ["from the list's URL", false, AZURE],
    ["from AFK_CHARTS_DIR", true, AZURE],
    ["from the list's URL, in the take-down", false, DOWN],
    ["from AFK_CHARTS_DIR, in the take-down", true, DOWN],
  ] as const)("refuses a chart taken %s that hashes to another sha256, with nothing applied in apply mode", (_how, charts, hubEnv) => {
    const r = install({ mode: "apply", charts, hubEnv, served: "moved upstream\n" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`✗ ${CHART} hashes `);
    expect(changes(r.calls)).toEqual([]);
    expect(r.stdout).toBe("");
  });

  it("refuses a copy whose AFK_CHARTS_DIR lacks the chart, before applying anything", () => {
    const r = install({ mode: "apply", charts: true, missing: true });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`holds no ${CHART}`);
    expect(changes(r.calls)).toEqual([]);
  });

  it("refuses a version no sources list names, before applying anything", () => {
    const r = install({ mode: "apply", pin: "9.9.9" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("✗ no sources list names openbao-9.9.9.tgz");
    expect(changes(r.calls)).toEqual([]);
  });
});
