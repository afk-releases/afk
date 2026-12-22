import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseInstallOutput } from "./install-output";
import { bundleTree } from "./cluster-base-tree.fixture";

/**
 * deploy/cluster-base/install.sh installs each chart and agent-sandbox's
 * manifest from a file it fetched and checked against the sha256 a sources
 * list names, on every path (AFK-14793): from the list's URL, from a copy's
 * AFK_CHARTS_DIR, and on EKS. The real script runs from a tree of its own
 * (bundleTree) against stand-ins for kubectl, helm and curl that log every
 * call, helm's pull and curl serving the tree's fixture files.
 */
const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-sources-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CERT_MANAGER = "cert-manager-v1.21.3.tgz";
const LB = "aws-load-balancer-controller-3.6.2.tgz";
const AUTOSCALER = "cluster-autoscaler-9.59.0.tgz";

let runs = 0;
/**
 * One run, from a tree of its own, in `mode`, on `hubEnv`. `charts` says
 * whether AFK_CHARTS_DIR names the tree's charts, `served` changes what is
 * served for a name after the lists were written, `missing` takes a name
 * out of what is served, and `pin` moves one of install.sh's pins.
 */
function install(o: { mode?: "diff" | "apply"; hubEnv?: string; charts?: boolean; served?: Record<string, string>; missing?: string; pin?: [string, string] } = {}) {
  const at = path.join(dir, `run-${++runs}`);
  const bin = path.join(at, "bin");
  mkdirSync(bin, { recursive: true });
  const tree = bundleTree(at);
  for (const [name, body] of Object.entries(o.served ?? {})) writeFileSync(path.join(tree.charts, name), body);
  if (o.missing) rmSync(path.join(tree.charts, o.missing));
  if (o.pin) writeFileSync(tree.install, readFileSync(tree.install, "utf8").replace(new RegExp(`^${o.pin[0]}=\\S+`, "m"), `${o.pin[0]}=${o.pin[1]}`));
  const log = path.join(at, "calls");
  writeFileSync(log, "");
  const stand = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}exit 0\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  stand("kubectl", `case "$*" in *" -f -"*) cat >/dev/null ;; esac\n`);
  // helm pull <ref> --version <v> -d <dir> serves <chart>-<v>.tgz into <dir>; a template renders one ConfigMap.
  stand("helm", `[ "$1" = --kube-context ] && shift 2\nif [ "$1" = pull ]; then n=\${2##*/}-$4.tgz; [ -e "${tree.charts}/$n" ] || exit 1; cp "${tree.charts}/$n" "$6/$n"; fi\n[ "$1" = template ] && printf 'apiVersion: v1\\nkind: ConfigMap\\nmetadata:\\n  name: %s\\n' "$2"\n`);
  stand("curl", `while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\n[ -e "${tree.charts}/$(basename "$out")" ] || exit 22\ncp "${tree.charts}/$(basename "$out")" "$out"\n`);
  const inst = path.join(at, "hub");
  mkdirSync(inst);
  writeFileSync(path.join(inst, "issuers.yaml"), "# the installation's own issuers\n");
  writeFileSync(path.join(inst, "hub.env"), `AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\n${o.hubEnv ?? ""}`);
  const r = spawnSync("bash", [tree.install, inst], {
    cwd: at,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...(o.charts ? tree.env : { AFK_CHARTS_DIR: "" }), AFK_DELIVERY_MODE: o.mode ?? "diff", AFK_DELIVERY_ID: "hub-bundle@test" },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls };
}
const EKS = "AFK_CLOUD=aws\nAFK_AWS_REGION=eu-west-2\nAFK_EKS_CLUSTER=afk-example\nAFK_VPC_ID=vpc-0123456789abcdef0\n";
/** The calls that change the cluster or render a release: an apply, an upgrade, a template. */
const changes = (calls: string[]) => calls.filter((c) => /^kubectl .* apply |^helm .*( upgrade --install | template | show crds )/.test(c));
/** Each helm call that names a chart, by the chart it names. */
const charted = (calls: string[]) => calls.filter((c) => /^helm .*( upgrade --install | template | show crds )/.test(c));

describe("the bundle's charts and manifest, each by sha256 (AFK-14793)", () => {
  it("installs every chart from the file it fetched from the list's URL and checked, by its version, with no chart repository", () => {
    const r = install({ hubEnv: EKS });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.some((c) => / repo (add|update) /.test(c))).toBe(false);
    expect(r.calls.filter((c) => c.startsWith("helm pull ")).map((c) => c.split(" ")[2])).toEqual([
      "oci://quay.io/jetstack/charts/cert-manager",
      "oci://docker.io/envoyproxy/gateway-crds-helm",
      "oci://docker.io/envoyproxy/gateway-helm",
    ]);
    expect(r.calls.filter((c) => c.startsWith("curl ")).map((c) => path.basename(c.split(" ").pop()!))).toEqual([
      "cloudnative-pg-0.29.2.tgz",
      "plugin-barman-cloud-0.9.0.tgz",
      "external-secrets-2.15.0.tgz",
      "sandbox-with-extensions.yaml",
      LB,
      "cluster-autoscaler-9.59.0.tgz",
    ]);
    const named = charted(r.calls);
    expect(named.length).toBe(9);
    for (const c of named) expect(c, c).toMatch(/ (show crds|template \S+|upgrade --install \S+) [a-z-]+-v?\d+\.\d+\.\d+\.tgz( |$)/);
    // The LB Controller's CRDs and its release both come from the fetched file.
    expect(named.filter((c) => c.includes(` ${LB}`)).map((c) => c.split(" ").slice(3, 5).join(" "))).toEqual(["show crds", "template aws-load-balancer-controller"]);
    expect(named.find((c) => c.includes(` template cluster-autoscaler ${AUTOSCALER} `))).toContain(" --version 9.59.0 ");
  });

  it("names each release's version in a delivery's change set, and the same chart on every run", () => {
    const a = install();
    const b = install();
    expect(a.status, a.stderr).toBe(0);
    const releases = parseInstallOutput(a.stdout).blocks.flatMap((x) => (x.release ? [x.release] : []));
    expect(releases.map((x) => [x.name, x.chart, x.version])).toEqual([
      ["cert-manager", CERT_MANAGER, "v1.21.3"],
      ["cnpg", "cloudnative-pg-0.29.2.tgz", "0.29.2"],
      ["barman-cloud", "plugin-barman-cloud-0.9.0.tgz", "0.9.0"],
      ["external-secrets", "external-secrets-2.15.0.tgz", "2.15.0"],
      ["envoy-gateway", "gateway-helm-v1.9.5.tgz", "v1.9.5"],
    ]);
    expect(b.stdout).toBe(a.stdout);
  });

  it("takes every file from AFK_CHARTS_DIR, checked, and fetches nothing", () => {
    const r = install({ charts: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.filter((c) => c.startsWith("curl ") || c.startsWith("helm pull "))).toEqual([]);
    expect(charted(r.calls).length).toBe(6);
  });

  it.each([
    ["from the list's URL", CERT_MANAGER, false],
    ["from the list's URL", "sandbox-with-extensions-v1.0.13.yaml", false],
    ["from AFK_CHARTS_DIR", "gateway-helm-v1.9.5.tgz", true],
    ["from AFK_CHARTS_DIR", "external-secrets-2.15.0.tgz", true],
  ] as const)("refuses a file taken %s, %s, that hashes to another sha256, with nothing applied in apply mode", (_how, name, charts) => {
    const r = install({ mode: "apply", charts, served: { [name]: "moved upstream\n" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`✗ ${name} hashes `);
    expect(changes(r.calls)).toEqual([]);
    expect(r.stdout).toBe("");
  });

  it("refuses an EKS chart that hashes to another sha256 before applying anything", () => {
    const r = install({ mode: "apply", hubEnv: EKS, served: { [LB]: "moved upstream\n" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`✗ ${LB} hashes `);
    expect(changes(r.calls)).toEqual([]);
  });

  it("refuses a copy whose AFK_CHARTS_DIR lacks a file, before applying anything", () => {
    const r = install({ mode: "apply", charts: true, missing: AUTOSCALER, hubEnv: EKS });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`holds no ${AUTOSCALER}`);
    expect(changes(r.calls)).toEqual([]);
  });

  it("refuses a version no sources list names, before applying anything", () => {
    const r = install({ mode: "apply", pin: ["CNPG_CHART_VERSION", "9.9.9"] });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("✗ no sources list names cloudnative-pg-9.9.9.tgz");
    expect(changes(r.calls)).toEqual([]);
  });
});
