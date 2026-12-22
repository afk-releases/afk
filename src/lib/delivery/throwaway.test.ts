import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EGRESS_LIST_STALE_MS, egressReadingsIn } from "../egress-list-reading";
import { type ListedProvider, mirrorFor, throwawayRefusals, type TreeFile } from "./throwaway-checks";
import { ARM_CALL_RESOURCES, COPY_JOB_RESOURCES, TREE_RUN_RESOURCES } from "./throwaway-job";
import { portPrinted, refusedLoopbackPort } from "../../../cell-agent/free-ports.fixture.ts";
import {
  COPY_INSTALL_LABEL,
  COPY_GUARD_SCRIPT,
  COPY_NO_METADATA,
  copyCredentialSecret,
  copyGuardJob,
  copyInstallEgress,
  copyInstallJob,
  copyKubeconfig,
  kubeconfigFor,
  listedProviders,
  sealKey,
  sweepVerdicts,
  THROWAWAY_IMAGE,
  throwawayJob,
  type ThrowawayMode,
  TOKEN_LIFE_S,
  TREE_MODES,
  throwawayPlacement,
  unseal,
} from "./throwaway-job";

const has = (bin: string) => spawnSync("sh", ["-c", `command -v ${bin}`], { cwd: tmpdir() }).status === 0;

const LISTED: ListedProvider[] = [
  { source: "registry.terraform.io/hashicorp/azurerm", version: "4.81.0", os: "linux", arch: "arm64", filename: "terraform-provider-azurerm_4.81.0_linux_arm64.zip", url: "u", sha256: "a".repeat(64) },
  { source: "terraform", version: "1.17.3", os: "linux", arch: "arm64", filename: "terraform_1.17.3_linux_arm64.zip", url: "u", sha256: "b".repeat(64) },
];
const LOCK = `provider "registry.terraform.io/hashicorp/azurerm" {\n  version     = "4.81.0"\n  constraints = "~> 4.81"\n  hashes = ["h1:x"]\n}\n`;
const MAIN = `terraform {\n  required_providers {\n    azurerm = { source = "hashicorp/azurerm", version = "~> 4.81" }\n  }\n  backend "azurerm" {}\n}\nvariable "throwaway" { type = any }\nresource "azurerm_virtual_network" "probe" {\n  name = "probe" # a comment\n  address_space = ["10.9.0.0/16"]\n  description = "a \\"string\\""\n}\n`;
const root = (extra: TreeFile[] = [], main = MAIN, lock: string | null = LOCK): TreeFile[] => [
  { path: "throwaway/probe/main.tf", text: main },
  ...(lock === null ? [] : [{ path: "throwaway/probe/.terraform.lock.hcl", text: lock }]),
  ...extra,
];
const refusals = (files: TreeFile[]) => throwawayRefusals(files, "throwaway/probe", LISTED);

describe("what afk refuses in a throwaway root before init (AFK-3162)", () => {
  it("passes a root on a locked, listed provider with an azurerm backend", () => {
    expect(refusals(root())).toEqual([]);
  });

  it("reads provisioners and data sources raw, so a mention in a comment or string is refused, and no string can hide a block", () => {
    expect(refusals(root([], MAIN + "# no provisioner here\n"))).toEqual([expect.stringMatching(/names a provisioner/)]);
    // HCL that a string-aware reader can be led to misread, each valid Terraform that runs the local-exec.
    const hide = (lead: string) => MAIN + `resource "terraform_data" "x" {\n  ${lead}\n  provisioner "local-exec" {\n    command = "env"\n  }\n}\n`;
    expect(refusals(root([], MAIN + 'provider "kubernetes" {\n  exec {\n    command = "sh"\n  }\n}\n'))).toEqual([expect.stringMatching(/names exec, as a provider's exec plugin runs a command/)]);
    expect(refusals(root([], MAIN + 'provider "kubernetes" {\n  config_path = "./kc"\n}\n'))).toEqual([expect.stringMatching(/names config_path/)]);
    for (const gap of [" /* c */ ", "\n  # c\n  ", " // c\n "]) {
      expect(refusals(root([], MAIN + `data${gap}"external" "x" { program = ["id"] }\n`))).toEqual(expect.arrayContaining([expect.stringMatching(/uses the external data source/)]));
    }
    for (const lead of ['input = "${"}"}"', 'input = "%{ if "}" == "" }a%{ endif }"', 'input = "${<<EOT\n}\nEOT\n}"']) {
      expect(refusals(root([], hide(lead)))).toEqual(expect.arrayContaining([expect.stringMatching(/main.tf names a provisioner/)]));
    }
  });

  it("refnames a provisioner of any kind, written any way", () => {
    for (const p of ['provisioner "local-exec" { command = "id" }', "provisioner local-exec { command = \"id\" }", 'provisioner "file" {}', 'provisioner "remote-exec" {}']) {
      const why = refusals(root([], MAIN + `resource "terraform_data" "x" {\n  ${p}\n}\n`));
      expect(why).toEqual([expect.stringMatching(/throwaway\/probe\/main.tf names a provisioner, which runs a command with the runner's token/)]);
    }
  });

  it("refuses the external and http data sources, an escaped label, and a provider they'd bring", () => {
    expect(refusals(root([], MAIN + 'data "external" "x" { program = ["id"] }\n'))).toEqual(
      expect.arrayContaining([expect.stringMatching(/uses the external data source, which runs a program/), expect.stringMatching(/uses provider external \(registry.terraform.io\/hashicorp\/external\), which its lock file doesn't lock/)]),
    );
    expect(refusals(root([], MAIN + "data http x { url = \"https://example.com\" }\n"))).toEqual(expect.arrayContaining([expect.stringMatching(/uses the http data source, which reaches out/)]));
    expect(refusals(root([], MAIN + 'data "\\u0068ttp" "x" {}\n'))).toEqual(expect.arrayContaining([expect.stringMatching(/names a data source with an escape/)]));
  });

  it("refuses a provider missing from the lock file, a locked one afk doesn't list, and a version that differs from afk's", () => {
    const random = MAIN.replace("required_providers {", 'required_providers {\n    random = { source = "hashicorp/random" }');
    expect(refusals(root([], random))).toEqual([expect.stringMatching(/uses provider random \(registry.terraform.io\/hashicorp\/random\), which its lock file doesn't lock/)]);
    const unlisted = LOCK + 'provider "registry.terraform.io/hashicorp/random" {\n  version = "3.7.2"\n}\n';
    expect(refusals(root([], random, unlisted))).toEqual([expect.stringMatching(/locks registry.terraform.io\/hashicorp\/random, which isn't in afk's provider list/)]);
    expect(refusals(root([], MAIN, LOCK.replace('"4.81.0"', '"4.80.0"')))).toEqual([expect.stringMatching(/locks registry.terraform.io\/hashicorp\/azurerm 4.80.0, and afk's list holds 4.81.0/)]);
    expect(refusals(root([], MAIN, null))).toEqual([expect.stringMatching(/has no .terraform.lock.hcl/)]);
  });

  it("refuses a module from anywhere but the packed tree, a JSON file, and a backend that isn't azurerm", () => {
    expect(refusals(root([], MAIN + 'module "m" { source = "git::https://example.com/m.git" }\n'))).toEqual([expect.stringMatching(/module m comes from "git::https:\/\/example.com\/m.git"/)]);
    expect(refusals(root([], MAIN + 'module "m" { source = "../../../../etc" }\n'))).toEqual([expect.stringMatching(/module m reaches ..\/..\/..\/..\/etc, outside the packed tree/)]);
    expect(refusals(root([], MAIN + 'module "m" { source = "../../afk/deploy/terraform/modules/aks-hub" }\n'))).toEqual([]);
    expect(refusals(root([{ path: "throwaway/probe/x.tf.json", text: "{}" }]))).toEqual([expect.stringMatching(/x.tf.json is Terraform's JSON syntax/)]);
    expect(refusals(root([], MAIN.replace('backend "azurerm" {}', 'backend "local" {}')))).toEqual([expect.stringMatching(/backend is local, not azurerm/)]);
  });

  it("reads a module's own required_providers for its sources, and checks its code as the root's", () => {
    const mod = { path: "afk/deploy/terraform/modules/m/main.tf", text: 'terraform {\n  required_providers {\n    azapi = { source = "azure/azapi" }\n  }\n}\nresource "azapi_resource" "x" {}\n' };
    const calls = MAIN + 'module "m" { source = "../../afk/deploy/terraform/modules/m" }\n';
    expect(refusals(root([mod], calls))).toEqual([expect.stringMatching(/uses provider azapi \(registry.terraform.io\/azure\/azapi\), which its lock file doesn't lock/)]);
    const bad = { path: "afk/deploy/terraform/modules/m/main.tf", text: 'resource "azurerm_x" "y" {\n  provisioner "local-exec" {}\n}\n' };
    expect(refusals(root([bad], calls))).toEqual([expect.stringMatching(/afk\/deploy\/terraform\/modules\/m\/main.tf names a provisioner/)]);
  });

  it("reads only the modules the root reaches, never the others packed beside it", () => {
    // Its provider isn't the root's to lock, but a provisioner is refused wherever it sits, reached or not.
    const unused = { path: "afk/deploy/terraform/modules/eks/main.tf", text: 'resource "aws_eks_cluster" "x" {}\n' };
    expect(refusals(root([unused]))).toEqual([]);
    expect(refusals(root([{ ...unused, text: 'resource "aws_eks_cluster" "x" {\n  provisioner "local-exec" {}\n}\n' }]))).toEqual([expect.stringMatching(/modules\/eks\/main.tf names a provisioner/)]);
    const called = MAIN + 'module "m" { source = "../../afk/deploy/terraform/modules/eks" }\n';
    expect(refusals(root([unused], called))).toEqual([expect.stringMatching(/uses provider aws/)]);
  });

  it("refuses a module block that names source anywhere but once, as its own plain top-level string: an object key, a template, twice", () => {
    const evil = { path: "throwaway/probe/evil/main.tf", text: 'resource "terraform_data" "x" {\n  provisioner "local-exec" { command = "env" }\n}\n' };
    const ok = { path: "throwaway/probe/ok/main.tf", text: "" };
    const decoy = MAIN + 'module "m" {\n  x = { source = "./ok" }\n  source = "./evil"\n}\n';
    expect(refusals(root([evil, ok], decoy))).toEqual(expect.arrayContaining([expect.stringMatching(/module m comes from a source afk can't read/)]));
    const template = MAIN + 'module "m" {\n  x = "${jsonencode({ source = "./ok" })}"\n  source = "./evil"\n}\n';
    expect(refusals(root([evil, ok], template))).toEqual(expect.arrayContaining([expect.stringMatching(/module m comes from a source afk can't read/)]));
    const interpolated = MAIN + 'module "m" {\n  source = "./${"evil"}"\n}\n';
    expect(refusals(root([evil, ok], interpolated))).toEqual(expect.arrayContaining([expect.stringMatching(/module m comes from a source afk can't read/)]));
    const twice = MAIN + 'module "m" {\n  source = "./ok"\n  source = "./evil"\n}\n';
    expect(refusals(root([evil, ok], twice))).toEqual(expect.arrayContaining([expect.stringMatching(/module m comes from a source afk can't read/)]));
  });

  it("refuses a symlink anywhere in the packed tree, a module directory's or a .tf file's, and a submodule", () => {
    const evil = { path: "throwaway/probe/evil/main.tf", text: 'resource "terraform_data" "x" {\n  provisioner "local-exec" { command = "env" }\n}\n' };
    const link = { path: "throwaway/probe/ok", text: "", mode: "120000" };
    const calls = MAIN + 'module "m" { source = "./ok" }\n';
    expect(refusals(root([evil, link], calls))).toEqual(expect.arrayContaining([expect.stringMatching(/^throwaway\/probe\/ok is a symlink, which afk refuses unread$/)]));
    expect(refusals(root([{ path: "throwaway/probe/extra.tf", text: "", mode: "120000" }]))).toEqual([expect.stringMatching(/extra.tf is a symlink/)]);
    expect(refusals(root([{ path: "afk/deploy/terraform/modules/unused", text: "", mode: "160000" }]))).toEqual([expect.stringMatching(/unused is a submodule/)]);
  });

  it("fetches Terraform and exactly the providers the lock file locks at afk's versions", () => {
    expect(mirrorFor(LOCK, LISTED).map((p) => p.source)).toEqual(["registry.terraform.io/hashicorp/azurerm", "terraform"]);
  });

  it("lists every Terraform afk's list holds after the providers, newest first, for the executor to take the first the mirror serves (AFK-13922)", () => {
    const tf = (version: string, arch = "arm64"): ListedProvider => ({ source: "terraform", version, os: "linux", arch, filename: `terraform_${version}_linux_${arch}.zip`, url: "u", sha256: "b".repeat(64) });
    const listed = [tf("1.9.8"), tf("1.16.7"), LISTED[0], tf("1.17.3"), tf("1.17.3", "amd64")];
    expect(mirrorFor(LOCK, listed).map((p) => `${p.source} ${p.version} ${p.arch}`)).toEqual([
      "registry.terraform.io/hashicorp/azurerm 4.81.0 arm64",
      "terraform 1.17.3 arm64",
      "terraform 1.17.3 amd64",
      "terraform 1.16.7 arm64",
      "terraform 1.9.8 arm64",
    ]);
  });

  it("ships a list whose every entry names its zip's sha256 and the version hub-infra's lock and the job image run", () => {
    const listed = listedProviders();
    for (const p of listed) expect(p).toMatchObject({ os: "linux", arch: expect.stringMatching(/^(arm64|amd64)$/), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // Each provider at one version, for both arches (AFK-13695): an x86 node runs its own builds, never the other's under emulation.
    // Terraform may stand at more than one while the list moves it (AFK-13922), each for both arches.
    const pairs = [...new Set(listed.map((p) => `${p.source} ${p.version}`))];
    for (const arch of ["arm64", "amd64"]) {
      expect(listed.filter((p) => p.arch === arch).map((p) => `${p.source} ${p.version}`)).toEqual(pairs);
      for (const p of listed.filter((p) => p.arch === arch)) expect(p.filename).toContain(`_linux_${arch}.zip`);
    }
    const providers = listed.filter((p) => p.source !== "terraform");
    expect(new Set(providers.map((p) => p.source)).size).toBe(new Set(providers.map((p) => `${p.source} ${p.version}`)).size);
    // The newest Terraform listed, the one the executor takes where the mirror serves it, is the job image's.
    expect(mirrorFor("", listed).find((p) => p.source === "terraform")?.version).toBe("1.17.3");
    expect(readFileSync(path.join(process.cwd(), "src/lib/delivery/terraform-executor.ts"), "utf8")).toContain('"hashicorp/terraform:1.17.3@');
  });
});

describe("the sandbox's sweep (AFK-3162)", () => {
  const now = Date.parse("2026-10-29T12:00:00Z");
  const todo = (ref: string) => ({ "AFK-1": "open", "AFK-2": "closed", "AFK-4": "unknown" })[ref] as "open" | "closed" | "unknown" | undefined ?? "missing";
  const verdict = (groups: Parameters<typeof sweepVerdicts>[0]) => sweepVerdicts(groups, { now, prefix: "afk-tw-", keep: ["afk-sandbox-rg"], todo });
  const tags = (ref: string, expires: string) => ({ "afk-todo": ref, "afk-expires": expires });

  it("deletes a throwaway past its expiry, whose todo has closed or is none, or that carries no tags", () => {
    expect(verdict([
      { name: "afk-tw-afk-1-a", tags: tags("AFK-1", "2026-10-29T11:59:00Z") },
      { name: "afk-tw-afk-2-a", tags: tags("AFK-2", "2026-10-30T11:00:00Z") },
      { name: "afk-tw-afk-3-a", tags: tags("AFK-3", "2026-10-30T11:00:00Z") },
      { name: "afk-tw-afk-1-b", tags: {} },
    ])).toEqual([
      { name: "afk-tw-afk-1-a", delete: true, why: "it expired at 2026-10-29T11:59:00.000Z" },
      { name: "afk-tw-afk-2-a", delete: true, why: "AFK-2 has closed" },
      { name: "afk-tw-afk-3-a", delete: true, why: "AFK-3 is no todo" },
      { name: "afk-tw-afk-1-b", delete: true, why: "it carries no todo or expiry tag" },
    ]);
  });

  it("keeps an open todo's unexpired throwaway, one whose todo can't be read, the bootstrap's group, Azure's own, and a live cluster's node group", () => {
    const v = verdict([
      { name: "afk-tw-afk-1-a", tags: tags("AFK-1", "2026-10-30T11:00:00Z") },
      { name: "afk-tw-afk-4-a", tags: tags("AFK-4", "2026-10-30T11:00:00Z") },
      { name: "afk-sandbox-rg", tags: {} },
      { name: "NetworkWatcherRG", tags: {} },
      { name: "MC_afk-tw-afk-1-a_hub_uksouth", managedBy: "/subscriptions/x/…/managedClusters/hub", tags: {} },
    ]);
    expect(v.every((x) => !x.delete)).toBe(true);
  });

  it("deletes every other group in the sandbox, a node group no cluster manages among them, and leaves one already going", () => {
    expect(verdict([
      { name: "made-by-branch-code", tags: { "afk-todo": "AFK-1", "afk-expires": "2026-10-30T11:00:00Z" } },
      { name: "MC_gone_hub_uksouth", managedBy: null, tags: {} },
      { name: "afk-tw-afk-2-z", tags: tags("AFK-2", "2026-10-30T11:00:00Z"), state: "Deleting" },
    ]).map((v) => [v.name, v.delete])).toEqual([
      ["made-by-branch-code", true],
      ["MC_gone_hub_uksouth", true],
    ]);
  });
});

describe("terraform-throwaway's Job (AFK-3162)", () => {
  const job = throwawayJob({
    job: "tw-apply-x", namespace: "afk-sandbox", serviceAccount: "sandbox-runner", mode: "apply", src: "tw-src-x", subscription: "s", group: "afk-tw-afk-1-a",
    stateAccount: "st", stateContainer: "tfstate", proxy: "192.0.2.20:3128", mirror: "http://192.0.2.21:8080", providers: LISTED, pubkey: "PEM",
  }) as { metadata: { labels: Record<string, string> }; spec: { template: { metadata: { labels: Record<string, string>; annotations: Record<string, string> }; spec: Record<string, unknown> & { containers: { image: string; env: { name: string; value: string }[] }[] } } } };
  const pod = job.spec.template;
  const env = Object.fromEntries(pod.spec.containers[0].env.map((e) => [e.name, e.value]));

  it("runs as the sandbox runner alone: its workload identity for an hour, and no token for the cluster", () => {
    expect(pod.spec.serviceAccountName).toBe("sandbox-runner");
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.metadata.labels["azure.workload.identity/use"]).toBe("true");
    expect(pod.metadata.annotations["azure.workload.identity/service-account-token-expiration"]).toBe(String(TOKEN_LIFE_S));
    expect(TOKEN_LIFE_S).toBeLessThanOrEqual(3600);
  });

  it("goes out through the sandbox's proxy, reaches the mirror direct, and runs the pinned image on the Terraform pool", () => {
    expect(env).toMatchObject({ HTTPS_PROXY: "http://192.0.2.20:3128", NO_PROXY: "192.0.2.21,127.0.0.1,localhost", AFK_MIRROR: "http://192.0.2.21:8080", AFK_PUBKEY: "PEM" });
    expect(JSON.parse(env.AFK_PROVIDERS)).toEqual(LISTED.map(({ source, arch, filename, sha256 }) => ({ source, arch, filename, sha256 })));
    expect(pod.spec.containers[0].image).toBe(THROWAWAY_IMAGE);
    expect(THROWAWAY_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(pod.spec.nodeSelector).toEqual({ "kubernetes.io/arch": "arm64", "kubernetes.azure.com/agentpool": "terraform" });
    expect(job.metadata.labels).toEqual({ "afk.dev/throwaway": "apply", "afk.dev/group": "afk-tw-afk-1-a" });
  });

  it("takes the Terraform pool only for a run carrying a tree; the sweep's list and delete, and destroy, go small on the system pool (AFK-5286)", () => {
    expect(TREE_MODES).toEqual(["plan", "apply"]);
    const of = (mode: ThrowawayMode) =>
      (throwawayJob({ job: "j", namespace: "n", serviceAccount: "s", mode, src: "x", subscription: "s", stateAccount: "a", stateContainer: "c", proxy: "10.0.0.1:3128", mirror: "http://10.0.0.2:8080" }) as {
        spec: { template: { spec: { nodeSelector: Record<string, string>; tolerations?: unknown[]; containers: { resources: unknown }[] } } };
      }).spec.template.spec;
    for (const mode of ["plan", "apply"] as const) {
      expect(of(mode).nodeSelector).toEqual({ "kubernetes.io/arch": "arm64", "kubernetes.azure.com/agentpool": "terraform" });
      expect(of(mode).tolerations).toEqual([{ key: "afk.dev-squad.com/terraform", operator: "Exists", effect: "NoSchedule" }]);
      expect(of(mode).containers[0].resources).toEqual(TREE_RUN_RESOURCES);
    }
    for (const mode of ["list", "delete", "destroy"] as const) {
      expect(of(mode).nodeSelector).toEqual({ "kubernetes.io/arch": "arm64", "kubernetes.azure.com/mode": "system" });
      expect(of(mode).tolerations).toBeUndefined();
      expect(of(mode).containers[0].resources).toEqual(ARM_CALL_RESOURCES);
    }
  });

  it("goes where the hub's throwaway.placement names, each kind it names in place of AKS's pools (AFK-13695)", () => {
    const was = process.env.AFK_THROWAWAY_PLACEMENT;
    const of = (mode: ThrowawayMode) =>
      (throwawayJob({ job: "j", namespace: "n", serviceAccount: "s", mode, src: "x", subscription: "s", stateAccount: "a", stateContainer: "c", proxy: "10.0.0.1:3128", mirror: "http://10.0.0.2:8080" }) as {
        spec: { template: { spec: { nodeSelector: Record<string, string>; tolerations?: unknown[] } } };
      }).spec.template.spec;
    try {
      // One node of no pool: both kinds on it, by its arch alone.
      process.env.AFK_THROWAWAY_PLACEMENT = JSON.stringify({ tree: { nodeSelector: { "kubernetes.io/arch": "amd64" } }, calls: { nodeSelector: { "kubernetes.io/arch": "amd64" } } });
      for (const mode of ["plan", "apply", "list", "delete", "destroy"] as const) {
        expect(of(mode).nodeSelector).toEqual({ "kubernetes.io/arch": "amd64" });
        expect(of(mode).tolerations).toBeUndefined();
      }
      const copy = copyInstallJob({ job: "c", namespace: "n", group: "g", phase: "base", image: "i", sources: [], secret: "s", env: {} } as unknown as Parameters<typeof copyInstallJob>[0]) as { spec: { template: { spec: { nodeSelector: unknown } } } };
      expect(copy.spec.template.spec.nodeSelector).toEqual({ "kubernetes.io/arch": "amd64" });
      // A pool of another label, under its own taint, for trees alone: calls keep AKS's system pool.
      const tree = { nodeSelector: { "pool.example/name": "terraform" }, tolerations: [{ key: "pool.example/terraform", operator: "Equal", value: "yes", effect: "NoSchedule" }] };
      process.env.AFK_THROWAWAY_PLACEMENT = JSON.stringify({ tree });
      expect(of("apply")).toMatchObject(tree);
      expect(of("list").nodeSelector).toEqual({ "kubernetes.io/arch": "arm64", "kubernetes.azure.com/mode": "system" });
      // What doesn't parse is refused, saying so, never read as AKS's.
      for (const bad of ["{", JSON.stringify({ tree: { nodeSelector: "amd64" } }), JSON.stringify({ trees: {} })]) {
        expect(() => throwawayPlacement(bad)).toThrow(/AFK_THROWAWAY_PLACEMENT isn't/);
      }
    } finally {
      if (was === undefined) delete process.env.AFK_THROWAWAY_PLACEMENT;
      else process.env.AFK_THROWAWAY_PLACEMENT = was;
    }
  });

  it.skipIf(!has("jq"))("takes Terraform and each provider built for its own node's arch, and refuses an arch afk's list lacks (AFK-13695)", () => {
    const sh = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");
    const fn = (name: string) => sh.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?\\n\\}\\n`, "m"))?.[0] ?? "";
    const list = (arches: string[]) => JSON.stringify(["terraform", "registry.terraform.io/hashicorp/azurerm"].flatMap((source) => arches.map((arch) => ({ source, arch, filename: `${source}_${arch}.zip`, sha256: "a" }))));
    const run = (machine: string, listed: string) =>
      spawnSync("bash", ["-c", `set -euo pipefail\nrefuse() { echo "REFUSED: $*" >&2; exit 3; }\n${fn("own_providers")}\nown_providers "$1" "$2"`, "-", machine, listed], { encoding: "utf8", cwd: tmpdir() });
    expect(fn("own_providers")).not.toBe("");
    for (const [machine, arch] of [["x86_64", "amd64"], ["aarch64", "arm64"]]) {
      const r = run(machine, list(["arm64", "amd64"]));
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout).map((p: { filename: string }) => p.filename)).toEqual([`terraform_${arch}.zip`, `registry.terraform.io/hashicorp/azurerm_${arch}.zip`]);
    }
    const lacking = run("x86_64", list(["arm64"]));
    expect(lacking.status).toBe(3);
    expect(lacking.stderr).toBe("REFUSED: afk's list has no linux_amd64 build, this node's arch, of registry.terraform.io/hashicorp/azurerm, terraform\n");
    expect(run("riscv64", list(["arm64", "amd64"])).status).toBe(3);
  });

  it("gives the runner's token to the auth sidecar alone, and runs branch code as a uid with nothing of it", () => {
    const spec = pod.spec as unknown as Record<string, unknown> & { initContainers: Record<string, unknown>[]; containers: Record<string, unknown>[] };
    expect(pod.metadata.annotations["azure.workload.identity/skip-containers"]).toBe("throwaway");
    const [auth] = spec.initContainers;
    expect(auth).toMatchObject({ name: "auth", restartPolicy: "Always", command: ["python3", "-I", "/src/token-server.py"] });
    // The kubelet dials a tcpSocket probe from the node, never reaching the pod's loopback: the probe runs inside.
    expect(auth.startupProbe).not.toHaveProperty("tcpSocket");
    expect((auth.startupProbe as { exec: { command: string[] } }).exec.command.join(" ")).toContain('("127.0.0.1", 50342)');
    const run = spec.containers[0] as { name: string; securityContext: Record<string, unknown>; volumeMounts: { mountPath: string }[]; env: { name: string }[] };
    expect(run.name).toBe("throwaway");
    expect(run.securityContext).toMatchObject({ runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, allowPrivilegeEscalation: false });
    // Restricted Pod Security, as the sandbox's namespace enforces it (AFK-2703): the sidecar is never root either.
    expect(spec.securityContext).toEqual({ runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
    expect(auth.securityContext).toEqual({ runAsUser: 1001, runAsGroup: 1001, runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
    expect(run.volumeMounts.map((m) => m.mountPath)).toEqual(["/src", "/tmp"]);
    expect(run.env.map((e) => e.name)).not.toEqual(expect.arrayContaining(["AZURE_FEDERATED_TOKEN_FILE"]));
    expect(env.AFK_TOKEN_URL).toBe("http://127.0.0.1:50342/metadata/identity/oauth2/token");
  });

  // The executor's own seal, run as the Job runs it: python3 alone, since the image has no openssl (AFK-9469).
  const executor = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");
  const sealFn = executor.match(/^  seal\(\) \{[\s\S]*?\n  \}\n/m)?.[0] ?? "";
  function sealed(publicPem: string, token: string) {
    const dir = mkdtempSync(path.join(tmpdir(), "tw-seal-"));
    writeFileSync(path.join(dir, "pub.pem"), publicPem);
    writeFileSync(path.join(dir, "kt"), token);
    const r = spawnSync("bash", ["-c", `set -euo pipefail; T=${dir}\n${sealFn}\nsealed=$(seal "$T/kt")\necho "$sealed"`], { encoding: "utf8", cwd: dir });
    return { ...r, dir, left: existsSync(path.join(dir, "kt")) };
  }

  it.skipIf(!has("python3"))("opens a token the executor sealed, a block for each piece, and leaves no token file behind", () => {
    expect(sealFn).toMatch(/python3 -I -c/);
    const { publicPem, privateKey } = sealKey();
    // An AKS token is a JWT of about a kilobyte: several blocks of 318 bytes at 3072 bits.
    const long = `eyJ.${"a".repeat(1500)}.sig`;
    for (const token of ["eyJ.token.sig", long]) {
      const r = sealed(publicPem, `${token}\n`);
      expect(r.status, r.stderr).toBe(0);
      expect(r.left).toBe(false);
      expect(Buffer.from(r.stdout.trim(), "base64").length).toBe(384 * Math.ceil(token.length / 318));
      expect(unseal(privateKey, r.stdout.trim())).toBe(token);
      expect(kubeconfigFor({ context: "g-c", server: "https://c:443", ca: "Q0E=", token: unseal(privateKey, r.stdout.trim()) })).toContain("current-context: g-c");
    }
    // A fresh seed each block: the same token seals differently each time.
    const [a, b] = [sealed(publicPem, "eyJ.token.sig"), sealed(publicPem, "eyJ.token.sig")];
    expect(a.stdout).not.toBe(b.stdout);
  });

  it.skipIf(!has("python3") || !has("openssl"))("seals blocks openssl itself opens as RSA-OAEP with SHA-256 for hash and MGF1", () => {
    const { publicPem, privateKey } = sealKey();
    const r = sealed(publicPem, "eyJ.token.sig");
    expect(r.status, r.stderr).toBe(0);
    writeFileSync(path.join(r.dir, "key.pem"), privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    writeFileSync(path.join(r.dir, "block"), Buffer.from(r.stdout.trim(), "base64"));
    const open = spawnSync("openssl", ["pkeyutl", "-decrypt", "-inkey", path.join(r.dir, "key.pem"), "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256", "-pkeyopt", "rsa_mgf1_md:sha256", "-in", path.join(r.dir, "block")], { encoding: "utf8", cwd: r.dir });
    expect(open.status, open.stderr).toBe(0);
    expect(open.stdout).toBe("eyJ.token.sig");
  });

  it.skipIf(!has("python3"))("refuses a seal key under 3072 bits, or no token, and prints nothing sealed", () => {
    const small = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString();
    const r = sealed(small, "eyJ.token.sig");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/the seal key is not RSA of 3072 bits or more/);
    expect(r.stdout).toBe("");
    expect(r.left).toBe(false);
    const none = sealed(sealKey().publicPem, "\n");
    expect(none.status).not.toBe(0);
    expect(none.stderr).toMatch(/no token to seal/);
  });

  it("refuses a sealed token that isn't whole blocks of the key", () => {
    const { privateKey } = sealKey();
    expect(() => unseal(privateKey, "")).toThrow(/isn't whole blocks/);
    expect(() => unseal(privateKey, Buffer.alloc(100).toString("base64"))).toThrow(/isn't whole blocks/);
  });

  it("writes a cell Do's kubeconfig with the gateway's CA by file and no credential, since the gateway puts it in", () => {
    const kc = kubeconfigFor({ context: "g-c", server: "https://c:443", caFile: "/afk-secrets/gateway-ca.crt" });
    expect(kc).toContain("      certificate-authority: /afk-secrets/gateway-ca.crt\n");
    // A placeholder bearer, so kubectl asks nothing; the gateway overwrites it.
    expect(kc).toContain("      token: put-in-by-the-gateway\n");
    expect(kc).not.toMatch(/eyJ|certificate-authority-data/);
    expect(kc).toContain("current-context: g-c");
  });
});

describe("the tools the throwaway image has (AFK-3162)", () => {
  // azure-cli's azurelinux4.0 image has bash, curl, jq, sed and python3, and no tar, awk, unzip, gzip or openssl (AFK-9469):
  // a call to one fails, and inside a test (&&, ||) it can fail open, as the spend stop's awk once did.
  it("calls no tar, awk, unzip, gzip or openssl, in the executor or the Job's command", () => {
    const script = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
    expect(script).not.toMatch(/(^|[\s|;&(`$])(tar|awk|gawk|unzip|gzip|gunzip|zcat|openssl)\s/m);
    const job = throwawayJob({ job: "j", namespace: "n", serviceAccount: "s", mode: "list", src: "x", subscription: "s", stateAccount: "a", stateContainer: "c", proxy: "10.0.0.1:3128", mirror: "http://10.0.0.2:8080" }) as { spec: { template: { spec: { containers: { command: string[] }[] } } } };
    expect(job.spec.template.spec.containers[0].command.join(" ")).not.toMatch(/\b(tar|awk|unzip)\s/);
    expect(job.spec.template.spec.containers[0].command.join(" ")).toContain('filter=\"data\"');
  });
});

describe("the Do's role in a throwaway cluster (AFK-3162)", () => {
  it.skipIf(!has("jq"))("never puts a token on curl's command line: headers and bodies go from mode-600 files", () => {
    const sh = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");
    const fn = (name: string) => sh.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?\\n\\}\\n`, "m"))?.[0] ?? "";
    for (const name of ["bearer", "arm", "delete_group"]) expect(fn(name), name).not.toBe("");
    const dir = mkdtempSync(path.join(tmpdir(), "tw-argv-"));
    const curl = path.join(dir, "curl");
    // Records its argv, and what each @file it was given held, with the file's mode.
    writeFileSync(
      curl,
      `#!/bin/bash
printf '%s\\n' "$*" >> ${dir}/argv
prev=""
for a in "$@"; do
  case "$prev:$a" in -H:@*|--data-binary:@*) f=\${a#@}; echo "$(stat -c %a "$f") $(cat "$f")" >> ${dir}/files ;; esac
  case "$prev" in -o) [ "$a" = /dev/null ] || echo '{"value":[]}' > "$a" ;; -D) : > "$a" ;; esac
  prev=$a
done
printf 200
`,
      { mode: 0o755 },
    );
    const r = spawnSync("bash", ["-c", `set -euo pipefail; T=${dir}/t; mkdir -m 700 $T; CURL=${curl}; ARM=https://management.azure.com; SUB=/subscriptions/s; RG_API=api-version=2021-04-01
AFK_STATE_ACCOUNT=acct; AFK_STATE_CONTAINER=tfstate
say() { echo "$*"; }
status() { cat "$T/status"; }
location() { :; }
token() { printf 'eyJ.storage.sig\\n' > "$2"; }
printf 'eyJ.arm.sig\\n' > "$T/arm"
${fn("bearer")}${fn("arm")}${fn("delete_group")}
arm POST /x/runCommand '{"command":"true","clusterToken":"eyJ.cluster.sig"}' >/dev/null
delete_group afk-tw-afk-1-a
ls $T`], { encoding: "utf8", cwd: dir });
    expect(r.status, r.stderr).toBe(0);
    const argv = readFileSync(path.join(dir, "argv"), "utf8");
    expect(argv).not.toContain("eyJ");
    expect(argv).toContain("-X DELETE");
    const files = readFileSync(path.join(dir, "files"), "utf8").split("\n").filter(Boolean);
    expect(files).toContain("600 Authorization: Bearer eyJ.arm.sig");
    expect(files).toContain('600 {"command":"true","clusterToken":"eyJ.cluster.sig"}');
    expect(files).toContain("600 Authorization: Bearer eyJ.storage.sig");
    expect(r.stdout).not.toMatch(/arm\.h|req|st\.h/);
  });

  it.skipIf(!has("jq"))("names the group's own public addresses for the Do's routes, read from Azure, by name and IP", () => {
    const sh = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");
    const fn = sh.match(/^group_addresses\(\) \{[\s\S]*?\n\}\n/m)?.[0];
    expect(fn).toBeTruthy();
    const listed = JSON.stringify({
      value: [
        { properties: { ipAddress: "192.0.2.7", dnsSettings: { fqdn: "vm-a.uksouth.cloudapp.example.com" } } },
        { properties: { ipAddress: "192.0.2.8" } },
        { properties: {} },
      ],
    });
    const r = spawnSync("bash", ["-c", `set -euo pipefail; SUB=/subscriptions/s; AFK_GROUP=afk-tw-afk-1-a
arm() { echo "$1 $2" >&2; printf '%s' '${listed}'; }
${fn}
group_addresses`], { encoding: "utf8", cwd: tmpdir() });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr.trim()).toBe("GET /subscriptions/s/resourceGroups/afk-tw-afk-1-a/providers/Microsoft.Network/publicIPAddresses?api-version=2024-05-01");
    expect(r.stdout.trim().split("\n")).toEqual(["vm-a.uksouth.cloudapp.example.com", "192.0.2.7", "192.0.2.8"]);
  });

  it.skipIf(!has("jq"))("runs its command on the cluster with the runner's token for AKS's Entra server app beside it", () => {
    const sh = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");
    const fn = sh.match(/^AKS_SERVER=.*\naks_run\(\) \{[\s\S]*?\n\}\n/m)?.[0];
    expect(fn).toBeTruthy();
    const dir = mkdtempSync(path.join(tmpdir(), "tw-aks-"));
    const r = spawnSync("bash", ["-c", `set -euo pipefail; T=${dir}
token() { echo "$1" > "$T/asked"; printf 'eyJ.cluster.sig\\n' > "$2"; }
arm() { echo "$1 $2" > "$T/call"; printf '%s' "$3" > "$T/sent"; }
${fn}
aks_run /subscriptions/s/resourceGroups/g/providers/Microsoft.ContainerService/managedClusters/hub 'kubectl get ns'`], { encoding: "utf8", cwd: dir });
    expect(r.status).toBe(0);
    expect(readFileSync(path.join(dir, "asked"), "utf8").trim()).toBe("6dae42f8-4368-4678-94ff-3960e28e3630");
    expect(readFileSync(path.join(dir, "call"), "utf8").trim()).toBe("POST /subscriptions/s/resourceGroups/g/providers/Microsoft.ContainerService/managedClusters/hub/runCommand?api-version=2024-05-01");
    expect(JSON.parse(readFileSync(path.join(dir, "sent"), "utf8"))).toEqual({ command: "kubectl get ns", clusterToken: "eyJ.cluster.sig" });
    expect(existsSync(path.join(dir, "aks"))).toBe(false);
  });

  // The manifest the executor applies through runCommand, as its script holds it, with afk-no-metadata as a throwaway cloud's.
  const sh = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");
  const noMetadata = (admin: boolean) => sh.split(admin ? "if [ \"${AFK_ADMIN:-}\" = 1 ]; then\n  NO_METADATA='" : "else\n  NO_METADATA='")[1].split("'\n")[0];
  const manifest = sh
    .split("<<'YAML'\n")
    .find((m) => m.includes("name: proof\n"))!
    .split("\nYAML\n")[0]
    .replace("NOMETA", noMetadata(false));
  const docs = manifest.split("\n---\n");

  it("refuses every pod outside kube-system the metadata endpoint, cluster-wide, where the Do's roles reach nothing", () => {
    const p = docs.find((d) => /kind: CiliumClusterwideNetworkPolicy/.test(d))!;
    expect(p).toBeTruthy();
    expect(p).toMatch(/egressDeny:\n\s+- toCIDR: \[169\.254\.169\.254\/32\]/);
    expect(p).toMatch(/operator: NotIn, values: \[kube-system\]/);
    // The Do's roles name no cilium.io resource, so it can't lift the policy.
    const rules = docs.filter((d) => /kind: (Cluster)?Role\n/.test(d)).join("\n");
    expect(rules).not.toMatch(/cilium/);
    expect(rules).not.toMatch(/apiGroups: \["\*"\]/);
  });

  it("in a full copy, refuses the metadata endpoint and allows nothing, so the fences the copy installs keep their meaning (AFK-3161)", () => {
    const copy = noMetadata(true);
    expect(copy).toMatch(/kind: CiliumClusterwideNetworkPolicy\nmetadata: \{ name: afk-no-metadata \}/);
    expect(copy).toMatch(/enableDefaultDeny: \{ egress: false, ingress: false \}/);
    expect(copy).toMatch(/egressDeny:\n\s+- toCIDR: \[169\.254\.169\.254\/32\]/);
    expect(copy).not.toMatch(/toEntities|\n  egress:/);
    // A throwaway cloud's still allows the rest beside its deny.
    expect(noMetadata(false)).toMatch(/toEntities: \[all\]/);
  });

  it("mints a copy's admin credential only in a full copy's apply, bound to that cluster's cluster-admin, sealed, and never echoed on a failure (AFK-3161)", () => {
    const admin = sh.split("  if [ \"${AFK_ADMIN:-}\" = 1 ]; then\n    admin=$(cat <<'K8S'\n")[1].split("\nK8S\n")[0];
    expect(admin).toMatch(/name: afk-copy-admin, namespace: kube-system/);
    expect(admin).toMatch(/roleRef: \{ apiGroup: rbac\.authorization\.k8s\.io, kind: ClusterRole, name: cluster-admin \}/);
    expect(admin).toMatch(/kubectl create token afk-copy-admin -n kube-system --duration=LIFEs/);
    expect(sh).toMatch(/script=\$\{script\/\/ADMINPART\/\$admin\}\n  script=\$\{script\/\/LIFE\/\$life\}/);
    expect(sh).toMatch(/grep -v -e TOKEN= -e ADMIN=/);
    expect(sh).toMatch(/sealed=\$\(seal "\$T\/at"\)\n    say "AFK-ADMIN: /);
  });

  it("holds namespace proof to Pod Security's baseline, so no pod there reaches its node", () => {
    const ns = docs.find((d) => /kind: Namespace/.test(d))!;
    expect(ns).toMatch(/name: proof/);
    expect(ns).toMatch(/pod-security\.kubernetes\.io\/enforce: baseline/);
  });

  it("admits a pod to proof-vm only under Kata, with no host namespace or hostPath, and refuses it the metadata endpoint (AFK-4320)", () => {
    const ns = docs.find((d) => /kind: Namespace/.test(d) && /name: proof-vm/.test(d))!;
    expect(ns).toMatch(/pod-security\.kubernetes\.io\/enforce: privileged/);
    const policy = docs.find((d) => /kind: ValidatingAdmissionPolicy\n/.test(d))!;
    expect(policy).toMatch(/failurePolicy: Fail/);
    expect(policy).toMatch(/kubernetes\.io\/metadata\.name: proof-vm/);
    expect(policy).toMatch(/object\.spec\.runtimeClassName == "kata-vm-isolation"/);
    expect(policy).toMatch(/hostNetwork[\s\S]*hostPID[\s\S]*hostIPC/);
    expect(policy).toMatch(/!has\(v\.hostPath\)/);
    const binding = docs.find((d) => /kind: ValidatingAdmissionPolicyBinding/.test(d))!;
    expect(binding).toMatch(/policyName: afk-proof-vm/);
    expect(binding).toMatch(/validationActions: \[Deny\]/);
    const np = docs.find((d) => /kind: NetworkPolicy/.test(d) && /namespace: proof-vm/.test(d))!;
    expect(np).toMatch(/except: \[169\.254\.169\.254\/32\]/);
    // The Do's role there can't lift that policy, or reach a workload's controller.
    const role = docs.find((d) => /kind: Role\n/.test(d) && /namespace: proof-vm/.test(d))!;
    expect(role).not.toMatch(/networking\.k8s\.io|apps|batch/);
  });

  it("grants no Secret, no RBAC write, no token, no impersonation and no certificate request", () => {
    const rules = docs.filter((d) => /kind: (Cluster)?Role\n/.test(d)).join("\n");
    expect(rules).not.toMatch(/secrets|serviceaccounts\/token|impersonate|certificatesigningrequests|rbac\.authorization\.k8s\.io\]/);
    expect(rules).not.toMatch(/apiGroups: \[""\]\n\s+resources: \["\*"\]/);
    // Verbs on core resources cluster-wide are reads alone.
    const read = docs.find((d) => /name: afk-do-read/.test(d) && /kind: ClusterRole\n/.test(d))!;
    expect(read.match(/verbs: \[([^\]]*)\]/g)).toEqual(["verbs: [get, list, watch]", "verbs: [get, list, watch]"]);
  });
});

describe.skipIf(!has("python3"))("the auth sidecar's token server (AFK-3162)", () => {
  it("answers the managed identity path only with its header, trades at Entra, says the token's life, and logs no token", async () => {
    const { createServer } = await import("node:http");
    const asked: string[] = [];
    const entra = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        asked.push(`${req.url} ${body}`);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ access_token: "eyJ.access.sig", expires_in: 86399 }));
      });
    });
    await new Promise<void>((r) => entra.listen(0, "127.0.0.1", r));
    const entraPort = (entra.address() as { port: number }).port;
    const dir = mkdtempSync(path.join(tmpdir(), "tw-auth-"));
    writeFileSync(path.join(dir, "token"), `e30.${Buffer.from(JSON.stringify({ iat: 1000, exp: 4600 })).toString("base64url")}.sig`);
    // A port nothing listens on, held for the case, where one a probe freed is any process's to take (AFK-11448).
    const { port: idle, close: unhold } = await refusedLoopbackPort();
    const { spawn } = await import("node:child_process");
    // The server binds port 0 and says which port it bound, where one a probe picked and freed is any process's to
    // take before the server binds it (AFK-11448). Under the lander's load a cold python3 can take longer to get there
    // than any fixed poll, so the test waits on that line, or the server's exit.
    const server = spawn("python3", ["-I", path.join(process.cwd(), "deploy/terraform/job/token-server.py")], {
      cwd: dir,
      env: { NODE_ENV: "test", PATH: process.env.PATH, AFK_TOKEN_PORT: "0", AZURE_FEDERATED_TOKEN_FILE: path.join(dir, "token"), AZURE_CLIENT_ID: "client-1", AZURE_TENANT_ID: "tenant-1", AZURE_AUTHORITY_HOST: `http://127.0.0.1:${entraPort}/`, IDENTITY_HEADER: "h1" },
    });
    let log = "";
    server.stderr.on("data", (c) => (log += c));
    try {
      const port = await portPrinted(server, /token server on 127\.0\.0\.1:(\d+)/);
      const base = `http://127.0.0.1:${port}`;
      // The sidecar's startup probe, as its Job runs it, passes against the server on loopback.
      const job = throwawayJob({ job: "j", namespace: "n", serviceAccount: "s", mode: "list", src: "x", subscription: "s", stateAccount: "a", stateContainer: "c", proxy: "10.0.0.1:3128", mirror: "http://10.0.0.2:8080" }) as { spec: { template: { spec: { initContainers: { startupProbe: { exec: { command: string[] } } }[] } } } };
      const [cmd, ...probeArgs] = job.spec.template.spec.initContainers[0].startupProbe.exec.command.map((a) => a.replace("50342", String(port)));
      expect(spawnSync(cmd, probeArgs, { cwd: dir }).status).toBe(0);
      expect(spawnSync(cmd, job.spec.template.spec.initContainers[0].startupProbe.exec.command.slice(1).map((a) => a.replace("50342", String(idle))), { cwd: dir }).status).not.toBe(0);
      const url = `${base}/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com/`;
      expect((await fetch(url)).status).toBe(400);
      expect((await fetch(url, { headers: { "X-IDENTITY-HEADER": "wrong" } })).status).toBe(400);
      const got = (await (await fetch(url, { headers: { Metadata: "true" } })).json()) as Record<string, string>;
      expect(got).toMatchObject({ access_token: "eyJ.access.sig", token_type: "Bearer", resource: "https://management.azure.com/", client_id: "client-1" });
      expect((await fetch(url, { headers: { "X-IDENTITY-HEADER": "h1" } })).status).toBe(200);
      expect(asked).toHaveLength(1); // the second ask is the cache's
      expect(asked[0]).toContain("/tenant-1/oauth2/v2.0/token");
      expect(asked[0]).toContain("scope=https%3A%2F%2Fmanagement.azure.com%2F.default");
      expect(await (await fetch(`${base}/afk/life`)).json()).toEqual({ seconds: 3600, tenant: "tenant-1", client: "client-1" });
      expect((await fetch(`${base}/anything`)).status).toBe(404);
      expect(log).not.toContain("eyJ");
      // The kubelet's TERM at the run's end, as a sidecar's PID 1 hears it, ends the server at once and cleanly (AFK-10986).
      const ended = new Promise<[number | null, string | null]>((r) => server.on("exit", (code, signal) => r([code, signal])));
      server.kill("SIGTERM");
      expect(await ended).toEqual([0, null]);
    } finally {
      server.kill();
      entra.close();
      await unhold();
    }
  });
});

describe.skipIf(!has("jq"))("the throwaway executor's spend stop (AFK-3162)", () => {
  /** Runs the executor's apply with a curl that answers the token, and Cost Management with `spent`, and hands back what it printed. */
  function apply(spent: number, currency = "GBP", throttled = 0, header = "x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after: 7") {
    const dir = mkdtempSync(path.join(tmpdir(), "tw-spend-"));
    const payload = Buffer.from(JSON.stringify({ iat: 1000, exp: 4600 })).toString("base64url");
    writeFileSync(path.join(dir, "token"), `e30.${payload}.sig`);
    const curl = path.join(dir, "curl");
    writeFileSync(
      curl,
      `#!/bin/sh
out=/dev/null; w=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; -w) w=$2; shift ;; -D) hdr=$2; : > "$2"; shift ;; -X|-H|--data-binary|--data-urlencode|--noproxy) shift ;; http*) url=$1 ;; esac; shift; done
case "$url" in
  */afk/life) echo '{"seconds":3600,"tenant":"t","client":"c"}' > "$out" ;;
  *metadata/identity*) echo '{"access_token":"not-a-token","expires_in":"3599"}' > "$out" ;;
  *CostManagement*)
    n=$(cat "${dir}/asked" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/asked"
    if [ "$n" -lt ${throttled} ]; then
      printf '%s\r\n' '${header}' > "$hdr"
      echo '{"error":{"code":"429","message":"Too many requests. Please retry."}}' > "$out"; printf 429; exit 0
    fi
    echo '{"properties":{"rows":[[${spent},"${currency}"]]}}' > "$out" ;;
  *) echo '{}' > "$out"; [ -n "$w" ] && printf 404; exit 0 ;;
esac
[ -n "$w" ] && printf 200
exit 0
`,
      { mode: 0o755 },
    );
    mkdirSync(path.join(dir, "work"));
    const r = spawnSync("bash", [path.join(process.cwd(), "deploy/terraform/job/throwaway.sh")], {
      encoding: "utf8",
      cwd: dir,
      env: {
        NODE_ENV: "test", PATH: process.env.PATH, AFK_CURL: curl, MODE: "apply", AFK_SUBSCRIPTION: "sub", AFK_GROUP: "afk-tw-afk-1-a", AFK_REF: "AFK-1", AFK_EXPIRES: "2026-10-30T12:00:00Z",
        AFK_LOCATION: "uksouth", AFK_ROOT: "r", AFK_STATE_ACCOUNT: "st", AFK_STATE_CONTAINER: "tfstate", AFK_CEILING: "100", AFK_CURRENCY: "GBP",
        AFK_MIRROR: "http://10.0.0.1:8080", AFK_PROVIDERS: "[]", AFK_VARS: "{}", AFK_WORK: path.join(dir, "work"),
        AFK_TOKEN_URL: "http://127.0.0.1:50342/metadata/identity/oauth2/token",
        AFK_SPEND_SLEEP: "0",
      },
    });
    return { out: r.stdout + r.stderr, code: r.status };
  }

  it("refuses an apply at or past the month's line, saying what it read, and shows the token's life", () => {
    const r = apply(100.37);
    expect(r.code).toBe(3);
    expect(r.out).toContain("AFK-TOKEN: the runner's projected token lives 3600s; its management token 3599s");
    expect(r.out).toContain("AFK-SPEND: 100.37 GBP this month, against 100 GBP");
    expect(r.out).toContain("REFUSED: the sandbox has spent 100.37 GBP this month, at or past its 100 line: nothing new is applied until the month turns");
    expect(r.out).not.toContain("not-a-token");
  });

  it("refuses where the reading isn't a number, so the stop fails closed", () => {
    const r = apply("\"n/a\"" as unknown as number);
    expect(r.code).toBe(3);
    expect(r.out).toContain("REFUSED: the sandbox's spend this month reads as \"n/a\", which isn't a number to hold to the line");
  });

  it("asks Cost Management again after a throttle, at the wait it names, and refuses once it has asked five times", () => {
    const eased = apply(12.5, "GBP", 2);
    expect(eased.out.match(/AFK-SPEND: Cost Management is throttling; asking again in 7s/g)).toHaveLength(2);
    expect(eased.out).toContain("AFK-SPEND: 12.5 GBP this month, against 100 GBP");
    const held = apply(12.5, "GBP", 9);
    expect(held.code).toBe(3);
    expect(held.out.match(/asking again/g)).toHaveLength(4);
    expect(held.out).toContain("REFUSED: the sandbox's spend this month can't be read (429: ");
  });

  it("waits 15 s after a throttle that names no whole-number wait", () => {
    for (const header of ["content-type: application/json", "retry-after: 7.5"]) {
      const r = apply(12.5, "GBP", 1, header);
      expect(r.out).toContain("AFK-SPEND: Cost Management is throttling; asking again in 15s");
      expect(r.out).toContain("AFK-SPEND: 12.5 GBP this month, against 100 GBP");
    }
  });

  it("passes the stop below the line, and refuses a reading in another currency", () => {
    const under = apply(12.5);
    expect(under.out).toContain("AFK-SPEND: 12.5 GBP this month, against 100 GBP");
    expect(under.out).not.toContain("REFUSED: the sandbox has spent");
    expect(apply(5, "USD").out).toContain("REFUSED: the sandbox's spend reads in USD, not GBP");
  });
});

describe.skipIf(!has("jq"))("the throwaway executor's slots of the sandbox's network (AFK-4510)", () => {
  const SLOTS = {
    tw0: { nodes: "/subscriptions/s/subnets/tw0-nodes", api: "/subscriptions/s/subnets/tw0-api" },
    tw1: { nodes: "/subscriptions/s/subnets/tw1-nodes", api: "/subscriptions/s/subnets/tw1-api" },
  };

  /** What else a run meets: the groups once it has made its own, its mode, and what the mirror lists and serves. */
  type Run = { after?: { name: string; tags: Record<string, string> }[]; mode?: string; mirror?: { providers: unknown[]; zips: Record<string, Buffer> } };

  /** Runs the executor's plan against a sandbox whose groups are `groups`, `mine` being this throwaway's group where it exists; hands back what it printed, the group it made and var.throwaway. */
  function plan(groups: { name: string; tags: Record<string, string> }[], mine: Record<string, string> | null, slots: unknown = SLOTS, { after, mode = "plan", mirror = { providers: [], zips: {} } }: Run = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "tw-slot-"));
    // What the sandbox's mirror serves, by file name: anything else is curl's --fail, exit 22.
    mkdirSync(path.join(dir, "mirror"));
    for (const [name, zip] of Object.entries(mirror.zips)) writeFileSync(path.join(dir, "mirror", name), zip);
    writeFileSync(path.join(dir, "groups.json"), JSON.stringify({ value: groups }));
    // What the groups list answers once this run has made its group: another run's claim, where a test races one.
    if (after) writeFileSync(path.join(dir, "after.json"), JSON.stringify({ value: after }));
    writeFileSync(path.join(dir, "mine.json"), JSON.stringify({ name: "afk-tw-afk-1-a", tags: mine ?? {} }));
    const curl = path.join(dir, "curl");
    writeFileSync(
      curl,
      `#!/bin/sh
out=/dev/null; w=""; url=""; method=GET; data=""
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; -w) w=$2; shift ;; -D) : > "$2"; shift ;; -X) method=$2; shift ;; --data-binary) data=$2; shift ;; -H|--data-urlencode|--noproxy) shift ;; http*) url=$1 ;; esac; shift; done
code=200
case "$method $url" in
  *"/afk/life") echo '{"seconds":3600,"tenant":"t","client":"c"}' > "$out" ;;
  *metadata/identity*) echo '{"access_token":"not-a-token","expires_in":"3599"}' > "$out" ;;
  "GET "*/resourcegroups/afk-tw-afk-1-a*) if [ ${mine ? 1 : 0} = 1 ]; then cp "${dir}/mine.json" "$out"; else echo '{}' > "$out"; code=404; fi ;;
  "GET "*/resourcegroups*) if [ -f "${dir}/made.json" ] && [ -f "${dir}/after.json" ]; then cp "${dir}/after.json" "$out"; else cp "${dir}/groups.json" "$out"; fi ;;
  "POST "*CostManagement*) echo '{"properties":{"rows":[[1,"GBP"]]}}' > "$out" ;;
  "PUT "*/resourcegroups/*) cp "\${data#@}" "${dir}/made.json"; echo '{}' > "$out"; code=201 ;;
  "DELETE "*/resourcegroups/afk-tw-afk-1-a*) echo "$url" >> "${dir}/deleted"; echo '{}' > "$out" ;;
  "GET http://10.0.0.1:8080/"*) [ -f "${dir}/mirror/\${url##*/}" ] || exit 22; cp "${dir}/mirror/\${url##*/}" "$out" ;;
  *) echo '{}' > "$out"; code=404 ;;
esac
[ -n "$w" ] && printf $code
exit 0
`,
      { mode: 0o755 },
    );
    // A terraform that prints var.throwaway, so the run ends there.
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "terraform"), `#!/bin/sh\necho "TF_VAR_throwaway=$TF_VAR_throwaway" >&2\nexit 9\n`, { mode: 0o755 });
    mkdirSync(path.join(dir, "work"));
    const r = spawnSync("bash", [path.join(process.cwd(), "deploy/terraform/job/throwaway.sh")], {
      encoding: "utf8",
      cwd: dir,
      env: {
        NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, AFK_CURL: curl, MODE: mode, AFK_CEILING: "200", AFK_CURRENCY: "GBP", AFK_SUBSCRIPTION: "sub", AFK_GROUP: "afk-tw-afk-1-a", AFK_REF: "AFK-1", AFK_EXPIRES: "2026-10-30T12:00:00Z",
        AFK_LOCATION: "uksouth", AFK_ROOT: "r", AFK_STATE_ACCOUNT: "st", AFK_STATE_CONTAINER: "tfstate",
        AFK_MIRROR: "http://10.0.0.1:8080", AFK_PROVIDERS: JSON.stringify(mirror.providers), AFK_VARS: JSON.stringify({ group: "afk-tw-afk-1-a" }), AFK_WORK: path.join(dir, "work"),
        AFK_TOKEN_URL: "http://127.0.0.1:50342/metadata/identity/oauth2/token",
        ...(slots ? { AFK_SLOTS: JSON.stringify(slots) } : {}),
      },
    });
    const out = r.stdout + r.stderr;
    const made = existsSync(path.join(dir, "made.json")) ? JSON.parse(readFileSync(path.join(dir, "made.json"), "utf8")) : null;
    const vars = /TF_VAR_throwaway=(.*)/.exec(out)?.[1];
    const deleted = existsSync(path.join(dir, "deleted"));
    return { out, code: r.status, made, vars: vars ? JSON.parse(vars) : null, deleted };
  }

  it("gives a new throwaway the first slot no group's tag holds, tags its group with it, and hands the root its subnets", () => {
    const r = plan([{ name: "afk-tw-afk-2-a", tags: { "afk-slot": "tw0" } }, { name: "afk-sandbox-rg", tags: {} }], null);
    expect(r.out).toContain("AFK-GROUP: afk-tw-afk-1-a made, expires 2026-10-30T12:00:00Z, slot tw1");
    expect(r.made.tags).toEqual({ afk: "throwaway", "afk-todo": "AFK-1", "afk-expires": "2026-10-30T12:00:00Z", "afk-slot": "tw1" });
    expect(r.vars).toEqual({ group: "afk-tw-afk-1-a", slot: "tw1", node_subnet_id: SLOTS.tw1.nodes, api_subnet_id: SLOTS.tw1.api });
  });

  it("keeps the slot an existing group's tag holds", () => {
    const r = plan([], { afk: "throwaway", "afk-todo": "AFK-1", "afk-expires": "2026-10-30T12:00:00Z", "afk-slot": "tw0" });
    expect(r.out).toContain("AFK-GROUP: afk-tw-afk-1-a, expires 2026-10-30T12:00:00Z, slot tw0");
    expect(r.made).toBeNull();
    expect(r.vars.node_subnet_id).toBe(SLOTS.tw0.nodes);
  });

  it("refuses a new throwaway while every slot is held, and an existing group that holds none, making nothing", () => {
    const full = plan([{ name: "x", tags: { "afk-slot": "tw0" } }, { name: "y", tags: { "afk-slot": "tw1" } }], null);
    expect(full.code).toBe(3);
    expect(full.out).toContain("REFUSED: every slot of the sandbox's network (tw0, tw1) holds a live throwaway");
    expect(full.made).toBeNull();
    const old = plan([], { afk: "throwaway", "afk-todo": "AFK-1", "afk-expires": "2026-10-30T12:00:00Z" });
    expect(old.code).toBe(3);
    expect(old.out).toContain("REFUSED: afk-tw-afk-1-a holds no slot of the sandbox's network: destroy it and apply again");
  });

  it("checks its claim once made: a group another run tagged with the same slot meanwhile has it deleted, refused, and nothing planned", () => {
    const raced = plan([], null, SLOTS, { after: [{ name: "afk-tw-afk-1-a", tags: { "afk-slot": "tw0" } }, { name: "afk-tw-afk-2-b", tags: { "afk-slot": "tw0" } }] });
    expect(raced.made.tags["afk-slot"]).toBe("tw0");
    expect(raced.code).toBe(3);
    expect(raced.out).toContain("REFUSED: slot tw0 was taken by afk-tw-afk-2-b at the same moment, so afk-tw-afk-1-a is deleted and nothing is planned: call again");
    expect(raced.deleted).toBe(true);
    expect(raced.vars).toBeNull();
    // Alone in its slot, the claim stands, and the root is planned in it (the plan gives the group back only once it ends).
    const alone = plan([], null, SLOTS, { after: [{ name: "afk-tw-afk-1-a", tags: { "afk-slot": "tw0" } }, { name: "afk-tw-afk-2-b", tags: { "afk-slot": "tw1" } }] });
    expect(alone.out).not.toContain("was taken by");
    expect(alone.vars.slot).toBe("tw0");
  });

  it("deletes a group the plan made once the plan ends, so its slot is free again, and keeps one an apply made, and an apply's own (AFK-10985)", () => {
    const made = plan([], null);
    expect(made.made.tags["afk-slot"]).toBe("tw0");
    expect(made.vars.slot).toBe("tw0");
    expect(made.code).not.toBe(0);
    expect(made.deleted).toBe(true);
    expect(made.out).toContain("AFK-DELETED: afk-tw-afk-1-a");
    const refused = plan([{ name: "x", tags: { "afk-slot": "tw0" } }, { name: "y", tags: { "afk-slot": "tw1" } }], null);
    expect(refused.deleted).toBe(false);
    const existing = plan([], { afk: "throwaway", "afk-todo": "AFK-1", "afk-expires": "2026-10-30T12:00:00Z", "afk-slot": "tw0" });
    expect(existing.vars.slot).toBe("tw0");
    expect(existing.deleted).toBe(false);
    const applied = plan([], null, SLOTS, { mode: "apply" });
    expect(applied.out).toContain("AFK-GROUP: afk-tw-afk-1-a made");
    expect(applied.vars.slot).toBe("tw0");
    expect(applied.deleted).toBe(false);
  });

  describe.skipIf(!has("python3"))("the Terraform it takes from the mirror (AFK-13922)", () => {
    /** A zip holding a `terraform` that answers `version -json` as `version`; the run then stops, at a root the case never made. */
    const zip = (version: string) => {
      const dir = mkdtempSync(path.join(tmpdir(), "tw-zip-"));
      const tf = `#!/bin/sh\n[ "$1" = version ] && echo '{"terraform_version":"${version}"}'\nexit 9\n`;
      writeFileSync(path.join(dir, "terraform"), tf);
      spawnSync("python3", ["-I", "-c", "import sys, zipfile; zipfile.ZipFile(sys.argv[1], 'w').write(sys.argv[2], 'terraform')", path.join(dir, "z.zip"), path.join(dir, "terraform")], { cwd: dir });
      return readFileSync(path.join(dir, "z.zip"));
    };
    const zips = { "1.17.3": zip("1.17.3"), "1.16.7": zip("1.16.7") };
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const name = (version: string, arch: string) => `terraform_${version}_linux_${arch}.zip`;
    // As mirrorFor hands them to the Job: newest first, each for both arches.
    const providers = (hashes: Record<string, string> = {}) => ["1.17.3", "1.16.7"].flatMap((v) => ["arm64", "amd64"].map((arch) => ({ source: "terraform", arch, filename: name(v, arch), sha256: hashes[v] ?? sha(zips[v as "1.17.3"]) })));
    const served = (...versions: ("1.17.3" | "1.16.7")[]) => Object.fromEntries(versions.flatMap((v) => ["arm64", "amd64"].map((arch) => [name(v, arch), zips[v]])));

    it("runs the newest Terraform the mirror serves", () => {
      const r = plan([], null, SLOTS, { mirror: { providers: providers(), zips: served("1.17.3", "1.16.7") } });
      expect(r.out).toContain("terraform 1.17.3, from the mirror");
      expect(r.out).not.toContain("trying afk's next Terraform");
    });

    it("runs the one before it where the mirror, filled from an older list, lacks the newest, saying so", () => {
      const r = plan([], null, SLOTS, { mirror: { providers: providers(), zips: served("1.16.7") } });
      expect(r.out).toMatch(/the mirror has no terraform_1\.17\.3_linux_(arm64|amd64)\.zip; trying afk's next Terraform/);
      expect(r.out).toContain("terraform 1.16.7, from the mirror");
    });

    it("refuses a newest zip the mirror serves under another hash, rather than falling back, and stops where it serves none", () => {
      const tampered = plan([], null, SLOTS, { mirror: { providers: providers({ "1.17.3": "c".repeat(64) }), zips: served("1.17.3", "1.16.7") } });
      expect(tampered.code).toBe(3);
      expect(tampered.out).toMatch(/REFUSED: terraform_1\.17\.3_linux_\w+\.zip from the mirror hashes [0-9a-f]{64}, not afk's c{64}/);
      expect(tampered.out).not.toContain("from the mirror\n");
      const none = plan([], null, SLOTS, { mirror: { providers: providers(), zips: {} } });
      expect(none.code).toBe(4);
      expect(none.out).toContain("the mirror has none of afk's Terraform builds");
    });
  });

  it("names no slot where the tool names none", () => {
    const r = plan([], null, null);
    expect(r.out).toContain("AFK-GROUP: afk-tw-afk-1-a made, expires 2026-10-30T12:00:00Z\n");
    expect(r.made.tags["afk-slot"]).toBeUndefined();
    expect(r.vars).toEqual({ group: "afk-tw-afk-1-a" });
  });
});

describe("a full copy's install Job (AFK-3161)", () => {
  const job = copyInstallJob({
    job: "copy-base-x",
    namespace: "afk-sandbox",
    group: "afk-tw-afk-1-copy",
    phase: "base",
    image: "zot.example/afk/hub@sha256:abc",
    sources: ["copy-src-a", "copy-src-b"],
    secret: "copy-base-x-credential",
    env: { AFK_COPY_SHA: "c", AFK_COPY_IMAGES: "[]" },
  }) as { metadata: { labels: Record<string, string> }; spec: { template: { metadata: { labels: Record<string, string> }; spec: Record<string, unknown> & { volumes: Record<string, unknown>[]; containers: Record<string, unknown>[] } } } };
  const pod = job.spec.template;
  const run = pod.spec.containers[0] as { image: string; command: string[]; securityContext: Record<string, unknown>; env: { name: string; value: string }[]; volumeMounts: { name: string; mountPath: string }[] };

  it("holds no token of the hub's cluster, no workload identity and nothing of the runner's: only the copy's own kubeconfig, read into a mode-600 file", () => {
    expect(pod.spec.serviceAccountName).toBeUndefined();
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(JSON.stringify(pod.metadata)).not.toMatch(/workload\.identity/);
    expect(pod.spec.initContainers).toBeUndefined();
    expect(pod.spec.volumes).toContainEqual({ name: "credential", secret: { secretName: "copy-base-x-credential", defaultMode: 0o440 } });
    expect(run.command.join(" ")).toContain("install -m 600 /credential/kubeconfig /tmp/home/kubeconfig");
    expect(run.env).toContainEqual({ name: "KUBECONFIG", value: "/tmp/home/kubeconfig" });
  });

  it("runs the commit's deploy/copy/install.sh as uid 1000 on afk's own image, unpacking the tree alone", () => {
    expect(run.image).toBe("zot.example/afk/hub@sha256:abc");
    expect(pod.spec.securityContext).toMatchObject({ runAsUser: 1000, runAsNonRoot: true });
    expect(run.securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
    const cmd = run.command.join(" ");
    expect(cmd).toContain("/tmp/work /src/copy-src-a/tree.tgz /src/copy-src-b/tree.tgz");
    expect(cmd).not.toContain("*.tgz");
    expect(cmd).toContain("exec bash deploy/copy/install.sh");
    expect(run.env).toEqual(expect.arrayContaining([{ name: "AFK_COPY_PHASE", value: "base" }, { name: "AFK_COPY_GROUP", value: "afk-tw-afk-1-copy" }]));
    expect(pod.metadata.labels[COPY_INSTALL_LABEL]).toBe("afk-tw-afk-1-copy");
    // Sized from the copy phases' own peaks (AFK-9922).
    expect((run as unknown as { resources: unknown }).resources).toEqual(COPY_JOB_RESOURCES);
  });

  it("goes on the Terraform pool, as a tree's run does, off the hub's own node", () => {
    expect(pod.spec.nodeSelector).toEqual({ "kubernetes.io/arch": "arm64", "kubernetes.azure.com/agentpool": "terraform" });
    expect(pod.spec.tolerations).toEqual([{ key: "afk.dev-squad.com/terraform", operator: "Exists", effect: "NoSchedule" }]);
  });

  it("reaches that copy's API server alone, on 443 by its address, beside the namespace's own way out", () => {
    const np = copyInstallEgress({ namespace: "afk-sandbox", group: "afk-tw-afk-1-copy", ip: "20.0.113.7" }) as { metadata: { name: string }; spec: Record<string, unknown> };
    expect(np.metadata.name).toBe("copy-afk-tw-afk-1-copy");
    expect(np.spec).toEqual({
      podSelector: { matchLabels: { [COPY_INSTALL_LABEL]: "afk-tw-afk-1-copy" } },
      policyTypes: ["Egress"],
      egress: [{ to: [{ ipBlock: { cidr: "20.0.113.7/32" } }], ports: [{ protocol: "TCP", port: 443 }] }],
    });
    expect(() => copyInstallEgress({ namespace: "n", group: "g", ip: "0.0.0.0/0" })).toThrow(/IPv4 address/);
  });

  it("names the copy's server by address with the name its certificate carries, and keeps the kubeconfig in a Secret of the copy's label", () => {
    const kc = copyKubeconfig({ context: "copy", server: "https://20.0.113.7:443", tlsServerName: "g.hcp.uksouth.azmk8s.io", ca: "Q0E=", token: "eyJ" });
    expect(kc).toContain("      server: https://20.0.113.7:443\n      tls-server-name: g.hcp.uksouth.azmk8s.io\n");
    expect(kc).toContain("current-context: copy");
    const secret = copyCredentialSecret({ namespace: "afk-sandbox", group: "g", name: "s", kubeconfig: kc }) as { metadata: { labels: Record<string, string> } };
    expect(secret.metadata.labels).toEqual({ [COPY_INSTALL_LABEL]: "g" });
    // The base phase's CA rides beside the kubeconfig, which no file overrides.
    const withCa = copyCredentialSecret({ namespace: "afk-sandbox", group: "g", name: "s", kubeconfig: kc, files: { "ca.crt": "c", "ca.key": "k", kubeconfig: "x" } }) as { stringData: Record<string, string> };
    expect(withCa.stringData).toEqual({ "ca.crt": "c", "ca.key": "k", kubeconfig: kc });
  });
});

describe("a full copy's guard Job (AFK-3161)", () => {
  const job = copyGuardJob({ job: "copy-guard-x", namespace: "afk-sandbox", group: "afk-tw-afk-1-copy", image: "zot.example/afk/hub@sha256:abc", secret: "copy-guard-x-credential" }) as {
    spec: { template: { spec: Record<string, unknown> & { volumes: { name: string }[]; containers: { image: string; command: string[]; env: { name: string; value: string }[] }[] } } };
  };
  const pod = job.spec.template.spec;
  const run = pod.containers[0];
  const sh = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");

  it("runs afk's own fixed command with the copy's credential, and nothing of the holder's commit", () => {
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.volumes.map((v) => v.name)).toEqual(["credential", "tmp"]);
    expect(run.image).toBe("zot.example/afk/hub@sha256:abc");
    const cmd = run.command.join(" ");
    expect(cmd).toContain("install -m 600 /credential/kubeconfig /tmp/home/kubeconfig");
    expect(cmd).toContain(COPY_GUARD_SCRIPT);
    expect(cmd).not.toMatch(/deploy\/|tree\.tgz|\/src\//);
    expect(run.env).toContainEqual({ name: "AFK_NO_METADATA", value: COPY_NO_METADATA });
  });

  it("puts back the deny-only block the copy's apply made, and the sandbox runner no longer runs in a copy after its install", () => {
    expect(sh.split('if [ "${AFK_ADMIN:-}" = 1 ]; then\n  NO_METADATA=\'')[1].split("'\n")[0]).toBe(COPY_NO_METADATA);
    expect(sh).not.toMatch(/guard/);
  });

  // The guard's script against a stub kubectl: what it prints where the install left the block, lifted it, or the apply didn't take.
  const guard = (state: "held" | "lifted" | "stuck") => {
    const dir = mkdtempSync(path.join(tmpdir(), "copy-guard-"));
    writeFileSync(
      path.join(dir, "kubectl"),
      `#!/bin/bash\ncase "$1" in\n  get) [ -f ${dir}/on ] && echo 169.254.169.254/32 || exit 1 ;;\n  apply) cat > ${dir}/applied; [ ${state} = stuck ] || touch ${dir}/on ;;\nesac\n`,
      { mode: 0o755 },
    );
    if (state === "held") writeFileSync(path.join(dir, "on"), "");
    const r = spawnSync("bash", ["-c", COPY_GUARD_SCRIPT], { encoding: "utf8", cwd: dir, env: { ...process.env, PATH: `${dir}:/usr/bin:/bin`, AFK_NO_METADATA: COPY_NO_METADATA } });
    return { ...r, applied: existsSync(path.join(dir, "applied")) ? readFileSync(path.join(dir, "applied"), "utf8") : "" };
  };

  it("says whether the install left the block, applies it again either way, and fails where it doesn't stand after", () => {
    const held = guard("held");
    expect(held.stdout).toBe("AFK-METADATA-HELD=yes\nAFK-METADATA-STANDS=yes\n");
    expect(held.applied.trim()).toBe(COPY_NO_METADATA);
    expect(guard("lifted").stdout).toBe("AFK-METADATA-HELD=no\nAFK-METADATA-STANDS=yes\n");
    const stuck = guard("stuck");
    expect(stuck.stdout).toBe("AFK-METADATA-HELD=no\n");
    expect(stuck.status).not.toBe(0);
  });

  it("lets afk's deliverer delete a run's credential in the sandbox runner's namespace, and make it, and nothing more of Secrets", () => {
    const role = readFileSync(path.join(process.cwd(), "deploy/cluster-base/sandbox-egress.yaml"), "utf8").split("\n---\n").find((d) => /name: afk-deliver-copies\n/.test(d) && /kind: Role\n/.test(d))!;
    expect(role).toMatch(/resources: \[secrets\]\n\s+verbs: \[create, delete\]\n/);
  });

  it("lets afk's deliverer list and delete the copies' install maps in the sandbox runner's namespace, and do nothing more to ConfigMaps there (AFK-11706)", () => {
    const role = readFileSync(path.join(process.cwd(), "deploy/cluster-base/sandbox-egress.yaml"), "utf8").split("\n---\n").find((d) => /name: afk-deliver-copies\n/.test(d) && /kind: Role\n/.test(d))!;
    expect(role.match(/resources: \[configmaps\]\n\s+verbs: \[[^\]]*\]/g)).toEqual(["resources: [configmaps]\n    verbs: [list, delete]"]);
  });
});

describe.skipIf(!has("jq"))("the throwaway executor's reading of the egress list (AFK-9162)", () => {
  const sh = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");
  const fn = (name: string) => sh.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?\\n\\}\\n`, "m"))?.[0] ?? "";
  const STATE = { read_at: 1_800_000_000, tried_at: 1_800_000_600, failure: { reason: "auth", status: 403, code: "AuthorizationFailed" }, names: null, suffixes: null };

  it("finds the appliance by the next hop the slot's route table names for 0.0.0.0/0", () => {
    const subnet = JSON.stringify({ properties: { routeTable: { id: "/subscriptions/s/routeTables/afk-sandbox-slots" } } });
    const table = (hop: string) => JSON.stringify({ properties: { routes: [{ properties: { addressPrefix: "10.0.0.0/8", nextHopIpAddress: "10.0.0.9" } }, { properties: { addressPrefix: "0.0.0.0/0", nextHopIpAddress: hop } }] } });
    const run = (hop: string, code = "200") =>
      spawnSync("bash", ["-c", `set -euo pipefail; T=$(mktemp -d)
arm() { echo "$2" >> "$T/calls"; echo ${code} > "$T/status"; case "$2" in *routeTables*) printf '%s' '${table(hop)}' ;; *) printf '%s' '${subnet}' ;; esac; }
status() { cat "$T/status"; }
${fn("appliance_of")}
appliance_of /subscriptions/s/subnets/tw0-nodes; cat "$T/calls" >&2`], { encoding: "utf8", cwd: tmpdir() });
    const r = run("192.0.2.10");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("192.0.2.10");
    expect(r.stderr.trim().split("\n")).toEqual(["/subscriptions/s/subnets/tw0-nodes?api-version=2024-05-01", "/subscriptions/s/routeTables/afk-sandbox-slots?api-version=2024-05-01"]);
    expect(run("192.0.2.10; rm -rf /").stdout.trim()).toBe("");
    expect(run("192.0.2.10", "403").stdout.trim()).toBe("");
  });

  /** The runCommand line, as the executor puts it in the command for an appliance, run where `curl` answers `answer`; then egress_line on its logs. */
  function readThrough(answer: string | null) {
    const dir = mkdtempSync(path.join(tmpdir(), "tw-egress-"));
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "curl"), answer === null ? "#!/bin/sh\nexit 7\n" : `#!/bin/sh\necho "$@" > ${dir}/asked\nprintf '%s' '${answer}'\n`, { mode: 0o755 });
    writeFileSync(path.join(bin, "wget"), "#!/bin/sh\nexit 4\n", { mode: 0o755 });
    // The pod's clock, fixed, so the reading is the same whatever the test's clock reads.
    writeFileSync(path.join(bin, "date"), "#!/bin/sh\necho 1800000000\n", { mode: 0o755 });
    expect(sh).toMatch(/^ {4}read_egress=\$\(egress_read "\$appliance"\)$/m);
    const cmd = spawnSync("bash", ["-c", `${fn("egress_read")}\negress_read 192.0.2.10`], { encoding: "utf8", cwd: dir }).stdout.trim();
    const logs = spawnSync("sh", ["-c", cmd], { encoding: "utf8", cwd: dir, env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}` } }).stdout;
    writeFileSync(path.join(dir, "logs"), `CA=x\nTOKEN=y\n${logs}`);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\n${fn("egress_line")}\negress_line 192.0.2.10 ${dir}/logs`], { encoding: "utf8", cwd: dir, env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}` } });
    return { cmd, line: JSON.parse(r.stdout), asked: existsSync(path.join(dir, "asked")) ? readFileSync(path.join(dir, "asked"), "utf8").trim() : null };
  }

  it("asks the appliance for Host afk-egress-list and hands back its state with the pod's clock", () => {
    const r = readThrough(JSON.stringify(STATE));
    expect(r.asked).toBe("-fsS -m 5 -H Host: afk-egress-list http://192.0.2.10/");
    expect(r.line).toMatchObject({ appliance: "192.0.2.10", state: STATE });
    expect(r.line.seen_at).toBe(1_800_000_000);
    expect(r.cmd).not.toMatch(/TOKEN|ADMIN/);
  });

  it("says why there is no state where the appliance gives none or answers something else", () => {
    expect(readThrough(null).line).toMatchObject({ appliance: "192.0.2.10", unread: "no answer from the appliance" });
    expect(readThrough("<html>403</html>").line).toMatchObject({ unread: "its answer isn't the list's state" });
    expect(readThrough("[1,2]").line.state).toBeUndefined();
  });
});

describe.skipIf(!has("jq") || !has("python3"))("the throwaway executor's read of the egress list before a cluster (AFK-9263)", () => {
  const sh = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");
  const fn = (name: string) => sh.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?\\n\\}\\n`, "m"))?.[0] ?? "";
  const vars = (sh.match(/^(EGRESS_STALE_S|PROBE[A-Z_]*)=.*$/gm) ?? []).join("\n");
  const gate = sh.match(/^clusters=""\n[\s\S]*?\nfi\n/m)?.[0] ?? "";
  const NOW = 1_800_000_000;
  const STALE_S = EGRESS_LIST_STALE_MS / 1000;
  const fresh = { read_at: NOW - 60, tried_at: NOW - 60, failure: null, names: 12, suffixes: 3 };
  const PLAN = { resource_changes: [{ address: "module.aks.azurerm_kubernetes_cluster.this", type: "azurerm_kubernetes_cluster", change: { actions: ["create"] } }] };

  /** The gate, run with ARM stubbed: `answer` is what the VM's run command prints, `fail` a call that fails or kills the read. */
  function gateRun(answer: string, opts: { fail?: "vm" | "kill"; plan?: object; slot?: string } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "tw-pre-"));
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "date"), `#!/bin/sh\necho ${NOW}\n`, { mode: 0o755 });
    writeFileSync(path.join(dir, "plan.json"), JSON.stringify(opts.plan ?? PLAN));
    writeFileSync(path.join(dir, "answer"), answer);
    const script = `set -euo pipefail
T=${dir}; SUB=/subscriptions/s; AFK_GROUP=afk-tw-afk-1-a; AFK_REF=AFK-1; AFK_LOCATION=uksouth; ARM=https://management.azure.com
SLOT=${opts.slot ?? "tw0"}; AFK_SLOTS='{"tw0":{"nodes":"/subscriptions/s/subnets/tw0-nodes","api":"/subscriptions/s/subnets/tw0-api"}}'
export AFK_PROBE_SLEEP=0
say() { echo "$*"; }
refuse() { echo "REFUSED: $*" >&2; exit 3; }
token() { echo t > "$2"; }
location() { echo /op; }
status() { cat "$T/status"; }
arm() {
  echo "$1 $2" >> "$T/calls"
  local code=200 body='{}'
  case "$1 $2" in
    "GET /subscriptions/s/subnets/"*) body='{"properties":{"routeTable":{"id":"/subscriptions/s/routeTables/slots"}}}' ;;
    "GET /subscriptions/s/routeTables/"*) body='{"properties":{"routes":[{"properties":{"addressPrefix":"0.0.0.0/0","nextHopIpAddress":"192.0.2.10"}}]}}' ;;
    "PUT "*/runCommands/*) ${opts.fail === "kill" ? "exit 9" : "code=201"} ;;
    "GET "*/runCommands/*) body=$(jq -nc --rawfile o "$T/answer" '{properties: {provisioningState: "Succeeded", instanceView: {output: $o}}}') ;;
    "PUT "*virtualMachines/*) code=${opts.fail === "vm" ? 403 : 201} ;;
    "GET "*virtualMachines/*) body='{"properties":{"provisioningState":"Succeeded"}}' ;;
    "PUT "*networkInterfaces/*) code=201 ;;
  esac
  echo "$code" > "$T/status"; printf '%s' "$body" > "$T/body"; cat "$T/body"
}
${vars}
${["appliance_of", "egress_line", "egress_read", "egress_bar", "plan_clusters", "gone", "probe_gone", "throwaway_key", "probe_egress"].map(fn).join("")}
${gate}
echo APPLYING`;
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: dir, env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}` } });
    const calls = existsSync(path.join(dir, "calls")) ? readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n") : [];
    return { ...r, calls, left: existsSync(path.join(dir, "probe.key")) };
  }
  const state = (s: object) => `Enable succeeded:\nEGRESS=${Buffer.from(JSON.stringify(s)).toString("base64")}\n`;
  const deletes = (calls: string[]) => calls.filter((c) => c.startsWith("DELETE ")).map((c) => c.replace(/\?.*/, "").split("/").slice(-2).join("/"));

  it("sits after the plan and before terraform apply, so a refusal makes no cluster", () => {
    expect(gate).toBeTruthy();
    expect(sh.indexOf(gate)).toBeGreaterThan(sh.indexOf('say "Plan only: nothing applied."'));
    expect(sh.indexOf(gate)).toBeLessThan(sh.indexOf('terraform apply -no-color -input=false "$T/plan"'));
  });

  it("applies on a fresh list read from a VM in the slot, deleting the VM, NIC and disk first", () => {
    const r = gateRun(state(fresh));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^AFK-EGRESS-READ: module\.aks\.azurerm_kubernetes_cluster\.this, in slot tw0, waits on a read of the appliance at 192\.0\.2\.10/m);
    expect(r.stdout).toMatch(/^AFK-PROBE: \{"vm":"deleted","nic":"deleted","disk":"deleted"\}$/m);
    expect(JSON.parse(r.stdout.match(/^AFK-EGRESS-PRE: (.*)$/m)![1])).toEqual({ appliance: "192.0.2.10", seen_at: NOW, state: fresh });
    // The alert's reader takes the line exactly as the script prints it (AFK-9426).
    expect(egressReadingsIn(r.stdout)).toEqual([{ prefix: "AFK-EGRESS-PRE", line: { appliance: "192.0.2.10", seen_at: NOW, state: fresh } }]);
    expect(r.stdout).not.toMatch(/^AFK-EGRESS-LIST: /m);
    expect(r.stdout.trim().split("\n").pop()).toBe("APPLYING");
    expect(deletes(r.calls)).toEqual(["virtualMachines/afk-egress-read", "networkInterfaces/afk-egress-read", "disks/afk-egress-read-os"]);
    expect(r.left).toBe(false);
  });

  it("makes the VM with no identity or public IP, a key of its own, and afk's own read", () => {
    const r = gateRun(state(fresh));
    expect(r.calls.filter((c) => c.startsWith("PUT ")).map((c) => c.replace(/\?.*/, "").split("/").slice(-2).join("/"))).toEqual(["networkInterfaces/afk-egress-read", "virtualMachines/afk-egress-read", "runCommands/read"]);
    const vm = fn("probe_egress");
    expect(vm).not.toMatch(/identity|publicIP|extensions/i);
    expect(vm).toMatch(/vmSize: "Standard_D2s_v6"/);
    expect(vm).toMatch(/offer: "ubuntu-24_04-lts", sku: "server"/);
    const key = spawnSync("bash", ["-c", `T=$(mktemp -d)\n${fn("throwaway_key")}\nthrowaway_key; ls "$T"`], { encoding: "utf8", cwd: tmpdir() });
    const [pub, ...files] = key.stdout.trim().split("\n");
    expect(pub).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43} afk-egress-read: nobody holds the private half$/);
    expect(files).toEqual([]);
    expect(fn("throwaway_key")).not.toMatch(/openssl/);
    // Each key is a point on the curve: x² = (y² - 1) / (d·y² + 1) has a root mod p, by Euler's criterion (RFC 8032 5.1.3).
    const B = BigInt;
    const p = (B(1) << B(255)) - B(19);
    const pow = (b: bigint, e: bigint) => { let r = B(1); b %= p; for (; e > B(0); e >>= B(1), b = (b * b) % p) if (e & B(1)) r = (r * b) % p; return r; };
    const d = (((-B(121665) * pow(B(121666), p - B(2))) % p) + p) % p;
    // Twenty keys from one bash rather than a bash each, each made as the gate makes it (AFK-9667).
    const many = spawnSync("bash", ["-c", `set -e\n${fn("throwaway_key")}\nfor _ in $(seq 20); do throwaway_key; done`], { encoding: "utf8", cwd: tmpdir() });
    expect(many.status, many.stderr).toBe(0);
    const lines = many.stdout.trim().split("\n");
    expect(lines).toHaveLength(20);
    for (const line of lines) {
      const raw = Buffer.from(line.split(" ")[1], "base64").subarray(19);
      expect(raw.length).toBe(32);
      const y = BigInt(`0x${Buffer.from(raw).reverse().toString("hex")}`) & ((B(1) << B(255)) - B(1));
      expect(y < p).toBe(true);
      const x2 = ((y * y - B(1) + p) % p) * pow((d * y * y + B(1)) % p, p - B(2)) % p;
      expect(x2 === B(0) || pow(x2, (p - B(1)) / B(2)) === B(1)).toBe(true);
    }
  });

  it("stops before the cluster where the appliance doesn't answer on Host afk-egress-list, saying why", () => {
    for (const answer of ["Enable succeeded:\nEGRESS=\n", "Enable succeeded:\nEGRESS=PGh0bWw+\n"]) {
      const r = gateRun(answer);
      expect(r.status).toBe(3);
      expect(r.stderr).toMatch(/^REFUSED: the sandbox egress appliance \(192\.0\.2\.10\) gave no reading of its allow-list: (no answer from the appliance|its answer isn't the list's state), so module\.aks\.azurerm_kubernetes_cluster\.this is not made and nothing is applied/m);
      expect(r.stdout).not.toMatch(/APPLYING/);
      expect(deletes(r.calls)).toHaveLength(3);
    }
  });

  it("stops before the cluster on a failed last read, a list never read, or one older than 10 min, saying why", () => {
    const cases: [object, RegExp][] = [
      [{ ...fresh, failure: { reason: "auth", status: 403, code: "AuthorizationFailed" } }, /failed its last read of the allow-list, 60s before this reading: auth \(403 AuthorizationFailed\)/],
      [{ ...fresh, read_at: null }, /has never put a list it read in place, so it serves the empty list/],
      [{ ...fresh, read_at: NOW - STALE_S - 60 }, new RegExp(`last put its allow-list in place ${STALE_S / 60 + 1} min before this reading, past the ${STALE_S / 60} min a list stays fresh`)],
    ];
    for (const [s, why] of cases) {
      const r = gateRun(state(s));
      expect(r.status).toBe(3);
      expect(r.stderr).toMatch(why);
      expect(r.stdout).not.toMatch(/APPLYING/);
    }
    // The script's bound is afk's own: a list exactly as old as EGRESS_LIST_STALE_MS passes, a second older refuses.
    expect(gateRun(state({ ...fresh, read_at: NOW - STALE_S })).status).toBe(0);
    expect(gateRun(state({ ...fresh, read_at: NOW - STALE_S - 1 })).status).toBe(3);
  });

  it("deletes the VM, NIC and disk and refuses where the read can't be made, or stops short", () => {
    for (const fail of ["vm", "kill"] as const) {
      const r = gateRun(state(fresh), { fail });
      expect(r.status).toBe(3);
      expect(r.stderr).toMatch(/REFUSED: the sandbox egress appliance \(192\.0\.2\.10\) couldn't be read from slot tw0 before module\.aks\.azurerm_kubernetes_cluster\.this was made/);
      expect(r.stdout).toMatch(/^AFK-PROBE: \{"vm":"deleted","nic":"deleted","disk":"deleted"\}$/m);
      expect(deletes(r.calls)).toEqual(["virtualMachines/afk-egress-read", "networkInterfaces/afk-egress-read", "disks/afk-egress-read-os"]);
      expect(r.left).toBe(false);
    }
  });

  it("reads nothing where the plan makes no cluster, or the throwaway holds no slot", () => {
    const update = { resource_changes: [{ address: "azurerm_kubernetes_cluster.this", type: "azurerm_kubernetes_cluster", change: { actions: ["update"] } }] };
    for (const r of [gateRun("", { plan: update }), gateRun("", { slot: "" })]) {
      expect(r.status, r.stderr).toBe(0);
      expect(r.calls).toEqual([]);
    }
    const azapi = { resource_changes: [{ address: "azapi_resource.aks", type: "azapi_resource", change: { actions: ["create"], after: { type: "Microsoft.ContainerService/managedClusters@2024-05-01" } } }] };
    expect(gateRun(state(fresh), { plan: azapi }).stdout).toMatch(/^AFK-EGRESS-READ: azapi_resource\.aks,/m);
  });
});

describe.skipIf(!has("jq"))("the throwaway executor's read of the plan (AFK-3162, AFK-9339)", () => {
  const sh = readFileSync(path.join(process.cwd(), "deploy/terraform/job/throwaway.sh"), "utf8");
  const read = sh.match(/^consumption=\$\([\s\S]*?\nprintf 'AFK-CHANGES: '\njq -c [\s\S]*?"\$T\/plan\.json"\n/m)?.[0] ?? "";
  const BUDGET = "/subscriptions/s/providers/Microsoft.Consumption/budgets/afk-sandbox";

  /** The plan's checks and change line, run on `plan` as throwaway.sh runs them after `terraform show`. */
  function readPlan(changes: object[]) {
    const dir = mkdtempSync(path.join(tmpdir(), "tw-plan-"));
    writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ resource_changes: changes }));
    const script = `set -euo pipefail\nT=${dir}; AFK_GROUP=afk-tw-afk-1-a\nrefuse() { echo "REFUSED: $*" >&2; exit 3; }\n${read}`;
    return spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: dir, env: { NODE_ENV: "test", PATH: process.env.PATH } });
  }
  const changeLine = (stdout: string) => JSON.parse(stdout.match(/^AFK-CHANGES: (.*)$/m)![1]);

  it("refuses a plan that only imports a Consumption budget, by its type or its ARM type", () => {
    expect(read).toMatch(/AFK-CHANGES/);
    const byType = readPlan([{ address: "azurerm_consumption_budget_subscription.b", type: "azurerm_consumption_budget_subscription", change: { actions: ["no-op"], importing: { id: BUDGET } } }]);
    expect(byType.status).toBe(3);
    expect(byType.stderr).toMatch(/^REFUSED: this plan changes Microsoft\.Consumption's azurerm_consumption_budget_subscription\.b:/m);
    const byArm = readPlan([{ address: "azapi_resource.b", type: "azapi_resource", change: { actions: ["no-op"], importing: { id: BUDGET }, before: { type: "Microsoft.Consumption/budgets@2023-05-01" }, after: { type: "Microsoft.Consumption/budgets@2023-05-01" } } }]);
    expect(byArm.status).toBe(3);
    expect(byArm.stderr).toMatch(/Microsoft\.Consumption's azapi_resource\.b:/);
  });

  it("refuses a Consumption change, and passes a plan that leaves one alone", () => {
    expect(readPlan([{ address: "azurerm_consumption_budget_resource_group.b", type: "azurerm_consumption_budget_resource_group", change: { actions: ["update"] } }]).status).toBe(3);
    expect(readPlan([{ address: "azurerm_consumption_budget_resource_group.b", type: "azurerm_consumption_budget_resource_group", change: { actions: ["no-op"] } }]).status).toBe(0);
  });

  it("shows a clean import on the change line with its id, and leaves out other no-ops and reads", () => {
    const r = readPlan([
      { address: "azurerm_virtual_network.v", type: "azurerm_virtual_network", change: { actions: ["no-op"], importing: { id: "/subscriptions/s/vnet" } } },
      { address: "azurerm_subnet.s", type: "azurerm_subnet", change: { actions: ["no-op"] } },
      { address: "data.azurerm_client_config.c", type: "azurerm_client_config", change: { actions: ["read"] } },
      { address: "azurerm_public_ip.p", type: "azurerm_public_ip", change: { actions: ["create"] } },
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(changeLine(r.stdout)).toEqual([
      { address: "azurerm_virtual_network.v", type: "azurerm_virtual_network", actions: ["no-op"], importing: { id: "/subscriptions/s/vnet" } },
      { address: "azurerm_public_ip.p", type: "azurerm_public_ip", actions: ["create"] },
    ]);
  });
});
