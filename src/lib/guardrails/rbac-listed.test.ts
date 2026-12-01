import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT } from "./imports";
import { GUARDRAILS_PATH, guardedAmong, parseGuardrails } from "./manifest";

/**
 * Every file that grants RBAC on a cluster is listed (AFK-10812).
 *
 * A Role, ClusterRole, RoleBinding or ClusterRoleBinding decides who reaches
 * what, wherever afk keeps it: a chart's template, a manifest the cluster-base
 * bundle applies, a heredoc a script applies, an example's setup. Two
 * bindings to cluster-admin and a Role that gets Secrets once landed through
 * Verify alone, since nothing put their files on the list. Code grants RBAC
 * too: the cell agent applies the bindings `cell-agent/templates.mts` builds
 * through the API, and the hub's delivery code acts as deliverers bound to
 * cluster-admin, so a grant written in TypeScript under `cell-agent/` or
 * `src/` reaches a cluster as surely as a chart's (AFK-11017). So the walk
 * takes the whole repo, past `docs/store/` (the store's copy), `node_modules/`,
 * dot-directories and the output directories `LEFT_OUT` names, since a check's
 * own output, such as `test-results/`, quotes these cases and is never landed.
 * They are named here rather than read from `.gitignore`, which isn't listed,
 * so no unheld line can take a tracked directory out of the walk. It reads the
 * disk, not `git ls-files`, since the suite runs where the tree has no `.git`. Every file it reaches that declares one of the four
 * kinds (as `kind: Role`, quoted or not, in a flow mapping, or as a
 * TypeScript literal's `kind: "RoleBinding"`, `as const` or not, a roleRef's
 * `kind: "ClusterRole"` among them), creates one imperatively
 * (`kubectl create role|rolebinding|clusterrole|clusterrolebinding`), or
 * declares one in Terraform (`kubernetes_role` and the rest) is held by
 * `.afk/guardrails.yaml`, or named in `rbac-listed.baseline.json` with why it
 * decides nothing. So is every Terraform file that grants cluster access in
 * the cloud's own terms, past Kubernetes RBAC (AFK-11115): an EKS access
 * entry or access policy association, an EKS access policy named by itself,
 * the cluster creator's implicit admin, the aws-auth ConfigMap switched on,
 * an Azure Kubernetes Service role named whole (an assignment's, or one a
 * condition lets an identity assign), an AKS cluster's admin groups or its
 * local admin account turned on, or a
 * GKE `roles/container.*` role. A cluster's block is read too, since a
 * provider's default can grant (AFK-11583): an AKS cluster that doesn't turn
 * its local admin account off or turns Kubernetes RBAC off, and an EKS
 * cluster that doesn't itself limit access to access entries and give its
 * creator nothing. `.tfvars.json` is read as Terraform, as Terraform loads it. A file that holds RBAC beside a workload moves its RBAC
 * into a file of its own first, as the hub chart's `*-rbac.yaml` did, so the
 * hold shows the Security lead RBAC and nothing more. A test file's fixtures
 * grant nothing and are passed over. An entry the walk no longer needs fails
 * too, so the baseline only shrinks.
 *
 * What it can't see: a grant spelled some other way, such as a kind built
 * from a variable or a string escaped into one line, or an attribute written
 * in JSON (`.tf.json`), where only a policy, role or ARN named as a whole
 * string is found, or a cluster's block that a heredoc's unmatched brace
 * cuts short; a cloud's grant of
 * cluster access made outside Terraform, or naming its role by a GUID or a
 * variable rather than by name, such as an AKS role assignment whose
 * `role_definition_id` is passed in; and IAM's leave to make such grants
 * (`eks:CreateAccessEntry`, `eks:AssociateAccessPolicy` on
 * `cluster-access-policy/*`), which is IAM like any other and left to review
 * and the delivery review. A can-i probe list
 * (`create roles.rbac…`) grants nothing and is left to review.
 */

const BASELINE = path.join(__dirname, "rbac-listed.baseline.json");
/** Repo-relative directories the walk leaves out: the store's copy, and output .gitignore keeps out of git that a check or script writes. */
const LEFT_OUT = new Set(["docs/store", "test-results", "coverage", "out", "build", "plugin/afk/evals/results", "deploy/cell/dist"]);
/** Directory names the walk leaves out wherever they are: installed packages and generated caches. */
const LEFT_OUT_NAMED = new Set(["node_modules", "__pycache__", "probe-record"]);

const HOW =
  "A file grants RBAC, or cluster access in a cloud's terms, and .afk/guardrails.yaml doesn't list it. If it holds the grant beside anything else, move the grant into a file of its own, which it renders, applies or (in Terraform) sits beside in the same module, and list that file. If it grants nothing, add it to src/lib/guardrails/rbac-listed.baseline.json with one line on why it decides nothing, which the Security lead judges (AFK-10812).";

/** `kind: Role` and its kin, bare, quoted or in a flow mapping, YAML, JSON or a TypeScript literal, `as const` or not. */
const KIND = /["']?\bkind["']?\s*:\s*["']?(?:Cluster)?Role(?:Binding)?["']?(?:\s+as\s+const)?(?=\s*(?:[,}#]|$))/m;
/** `kubectl … create role|rolebinding|clusterrole|clusterrolebinding`, never can-i's `create roles.rbac…`. */
const CREATE = /\bcreate\s+(?:cluster)?role(?:binding)?\b(?![.s-])/;
/** Terraform's kubernetes provider. */
const TERRAFORM = /\bresource\s+"kubernetes_(?:cluster_)?role(?:_binding)?(?:_v1)?"/;

/** A Terraform file, whose cloud grants of cluster access are read too. */
const TERRAFORM_FILE = /\.(?:tf|tf\.json|tfvars|tfvars\.json)$/;

/** Cloud grants of cluster access in Terraform (AFK-11115), each with how it reads. */
const CLOUD: [RegExp, string][] = [
  [/\bresource\s+"aws_eks_access_(?:entry|policy_association)"/, "grants EKS cluster access"],
  [/"(?:arn:[^"]*:eks::aws:cluster-access-policy\/)?AmazonEKS(?:ClusterAdmin|Admin|AdminView|Edit|View)Policy"|cluster-access-policy\/(?!\*)/, "names an EKS access policy"],
  [/\bbootstrap_cluster_creator_admin_permissions\s*=\s*true\b/, "gives the EKS cluster's creator admin"],
  [/\bauthentication_mode\s*=\s*"[A-Z_]*CONFIG_MAP"/, "lets the aws-auth ConfigMap grant EKS cluster access"],
  [/"Azure Kubernetes Service [^"]*"/, "names an Azure Kubernetes Service role"],
  [/\badmin_group_object_ids\s*=/, "names an AKS cluster's admin groups"],
  [/\blocal_account_disabled\s*=\s*false\b/, "turns on an AKS cluster's local admin account"],
  [/"roles\/container\.\w+"/, "names a GKE role"],
];

/**
 * Cloud grants a cluster resource makes by leaving a setting to its provider's
 * default (AFK-11583), each read inside the resource's own block: azurerm
 * leaves an AKS cluster's local admin account on unless the block turns it
 * off, and the AWS provider gives an EKS cluster's creator admin unless the
 * block says otherwise, so a block passes only by setting the safe value
 * itself.
 */
const CLUSTER_BLOCK: [string, (block: string) => boolean, string][] = [
  ["azurerm_kubernetes_cluster", (b) => !/\blocal_account_disabled\s*=\s*true\b/.test(b), "leaves an AKS cluster's local admin account on"],
  ["azurerm_kubernetes_cluster", (b) => /\brole_based_access_control_enabled\s*=\s*false\b/.test(b), "turns off an AKS cluster's Kubernetes RBAC"],
  ["aws_eks_cluster", (b) => !/\bauthentication_mode\s*=\s*"API"/.test(b), "leaves the aws-auth ConfigMap able to grant EKS cluster access"],
  ["aws_eks_cluster", (b) => !/\bbootstrap_cluster_creator_admin_permissions\s*=\s*false\b/.test(b), "leaves the EKS cluster's creator admin"],
];

/** Where a string or a comment starting at i ends, and the string's text, or null where neither starts there. */
function skipped(text: string, i: number): { to: number; kept: string } | null {
  if (text[i] === '"') {
    const end = text.slice(i + 1).search(/(?<!\\)"/);
    const to = end < 0 ? text.length : i + 2 + end;
    return { to, kept: text.slice(i, to) };
  }
  if (text[i] === "#" || text.startsWith("//", i)) {
    const nl = text.indexOf("\n", i);
    return { to: nl < 0 ? text.length : nl, kept: "" };
  }
  if (text.startsWith("/*", i)) {
    const end = text.indexOf("*/", i + 2);
    return { to: end < 0 ? text.length : end + 2, kept: "" };
  }
  return null;
}

/** The body of the block whose opening brace is just before `from`, up to the brace that closes it, comments taken out. */
function blockBody(text: string, from: number): string {
  let depth = 1;
  let body = "";
  let i = from;
  while (i < text.length) {
    const skip = skipped(text, i);
    if (skip) {
      body += skip.kept;
      i = skip.to;
      continue;
    }
    depth += text[i] === "{" ? 1 : text[i] === "}" ? -1 : 0;
    if (depth === 0) break;
    body += text[i++];
  }
  return body;
}

/**
 * The body of each `resource "<type>" "<name>" { … }` block in HCL text, up
 * to the brace that closes it, with comments taken out and strings kept, so a
 * brace in a string or a comment doesn't end the block early.
 */
export function resourceBlocks(text: string, type: string): string[] {
  const open = new RegExp(`\\bresource\\s+"${type}"\\s+"[^"]*"\\s*\\{`, "g");
  return [...text.matchAll(open)].map((m) => blockBody(text, m.index + m[0].length));
}

/** How a cluster resource's block grants access by a default left in place, where one does. */
function clusterBlockGrant(text: string): string | null {
  return CLUSTER_BLOCK.find(([type, grants]) => resourceBlocks(text, type).some(grants))?.[2] ?? null;
}

/** Whether a Terraform file's text grants cluster access in the cloud's own terms, and how. */
export function grantsClusterAccess(text: string): string | null {
  for (const [re, how] of CLOUD) if (re.test(text)) return how;
  return clusterBlockGrant(text);
}

/** Whether a file's text grants RBAC, and how. */
export function grantsRbac(text: string): string | null {
  if (KIND.test(text)) return "declares a Role, ClusterRole or binding";
  if (CREATE.test(text)) return "creates a role or binding with kubectl";
  if (TERRAFORM.test(text)) return "declares a role or binding in Terraform";
  return null;
}

/** Each file under root, repo-relative with no leading `./`, past dot-directories, LEFT_OUT and LEFT_OUT_NAMED. */
export function walk(root: string): string[] {
  const out: string[] = [];
  const into = (dir: string) => {
    for (const name of readdirSync(path.join(root, dir))) {
      if (name.startsWith(".")) continue;
      if (LEFT_OUT_NAMED.has(name)) continue;
      const rel = dir ? `${dir}/${name}` : name;
      if (LEFT_OUT.has(rel)) continue;
      if (statSync(path.join(root, rel)).isDirectory()) into(rel);
      else out.push(rel);
    }
  };
  into("");
  return out;
}

/** Each walked file under root that grants RBAC, with its text read only once test files are passed over. */
function walkedRbac(root: string): Map<string, string> {
  const files = walk(root).filter((f) => !TEST_FILE.test(f));
  return rbacFiles(new Map(files.map((f) => [f, readFileSync(path.join(root, f), "utf8")] as const)));
}

/** A test file, whose fixtures grant nothing. */
const TEST_FILE = /\.test\.(?:[cm]?[jt]s|tsx)$/;

/** Each file that grants RBAC, or in Terraform cluster access, with how, test files passed over. */
export function rbacFiles(files: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [file, text] of files) {
    if (TEST_FILE.test(file)) continue;
    const how = grantsRbac(text) ?? (TERRAFORM_FILE.test(file) ? grantsClusterAccess(text) : null);
    if (how) out.set(file, how);
  }
  return out;
}

/** Each RBAC file neither listed nor baselined, and each baseline entry no longer needed. */
export function rbacFaults(found: Map<string, string>, patterns: string[], baseline: Record<string, string>): string[] {
  const faults: string[] = [];
  const unlisted = new Set([...found.keys()].filter((f) => guardedAmong([f], patterns).length === 0));
  for (const file of [...unlisted].sort()) {
    if (!baseline[file]?.trim()) faults.push(`${file} ${found.get(file)}, and .afk/guardrails.yaml doesn't list it`);
  }
  for (const file of Object.keys(baseline).sort()) {
    if (!unlisted.has(file)) faults.push(`${file} is in the baseline, but it is listed or grants no RBAC: take it out`);
  }
  return faults;
}

/** An unlisted file holding the line fails, and passes once its directory is listed. */
function failsUnlisted(line: string, name: string) {
  const found = rbacFiles(new Map([[`deploy/x/${name}`, `# a file\n${line}\n`]]));
  expect(rbacFaults(found, ["deploy/x/other.yaml"], {})).toEqual([`deploy/x/${name} ${found.get(`deploy/x/${name}`)}, and .afk/guardrails.yaml doesn't list it`]);
  expect(rbacFaults(found, ["deploy/x/**"], {})).toEqual([]);
}

describe("every file that grants RBAC is listed (AFK-10812)", () => {
  const patterns = parseGuardrails(readFileSync(path.join(ROOT, GUARDRAILS_PATH), "utf8"));
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, string>;
  const walked = walk(ROOT);
  const found = walkedRbac(ROOT);

  it("finds the RBAC afk keeps, each way it is written", () => {
    expect(found.get("deploy/cell/chart/templates/rbac.yaml")).toBe("declares a Role, ClusterRole or binding");
    expect(found.get("deploy/hub/import-rbac.sh")).toBe("declares a Role, ClusterRole or binding");
    expect(found.get("deploy/cell/check.sh")).toBe("creates a role or binding with kubectl");
    expect(found.get("cell-agent/templates.mts")).toBe("declares a Role, ClusterRole or binding");
    expect(found.has("deploy/cell/state-read.test.ts")).toBe(false);
  });

  it("finds the cloud grants of cluster access afk's Terraform keeps (AFK-11115)", () => {
    expect(found.get("deploy/terraform/modules/eks-cluster/access.tf")).toBe("grants EKS cluster access");
    expect(found.get("examples/aws/terraform/hub/access.tf")).toBe("names an EKS access policy");
    expect(found.get("examples/aws/terraform/cell/access.tf")).toBe("names an EKS access policy");
    expect(found.get("deploy/terraform/modules/hub-bootstrap-tenant/main.tf")).toBe("names an Azure Kubernetes Service role");
    expect(found.get("deploy/terraform/modules/hub-bootstrap-tenant/variables.tf")).toBe("names an Azure Kubernetes Service role");
    for (const f of ["deploy/terraform/modules/aks-hub/main.tf", "deploy/terraform/modules/eks-cluster/main.tf", "deploy/terraform/modules/eks-cluster/variables.tf", "examples/aws/terraform/hub/main.tf", "examples/aws/terraform/cell/main.tf"]) {
      expect(found.has(f)).toBe(false);
    }
  });

  it("walks the whole repo, code included, by repo-relative paths (AFK-11017)", () => {
    for (const f of ["cell-agent/templates.mts", "cell-agent/agent.mts", "src/lib/delivery/deliver.ts", "runner/runner.mts", "deploy/cell/chart/templates/rbac.yaml"]) {
      expect(walked).toContain(f);
    }
    expect(walked.filter((f) => /^(?:\.|docs\/store\/|test-results\/|node_modules\/)|\/node_modules\//.test(f))).toEqual([]);
  });

  it("lists every file that grants RBAC, or names why it decides nothing", () => {
    expect(rbacFaults(found, patterns, baseline), HOW).toEqual([]);
  });

  it("keeps the baseline sorted, so a new entry is a one-line diff", () => {
    const keys = Object.keys(baseline);
    expect(keys).toEqual([...keys].sort());
  });

  it.each([
    ["kind: Role", "a.yaml"],
    ['kind: "ClusterRole"', "a.yaml"],
    ["kind: 'RoleBinding'  # quoted", "a.yaml"],
    ["- { apiVersion: rbac.authorization.k8s.io/v1, kind: ClusterRoleBinding, metadata: { name: x } }", "a.yaml"],
    ['{"kind": "Role", "metadata": {}}', "a.json"],
    ['    "kind": "ClusterRole",', "a.py"],
    ['kubectl --context "$CTX" -n "$NS" create rolebinding x --clusterrole=view --serviceaccount=a:b', "a.sh"],
    ["k create clusterrolebinding x --clusterrole=cluster-admin --user=me", "a.sh"],
    ["kubectl create role x --verb=get --resource=secrets", "a.sh"],
    ["kubectl create clusterrole x --verb=get --resource=nodes", "a.sh"],
    ['resource "kubernetes_cluster_role_binding_v1" "x" {', "a.tf"],
    ['resource "kubernetes_role" "x" {', "a.tf"],
    ['  const binding = { apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata };', "a.ts"],
    ['    kind: "ClusterRoleBinding",', "a.mts"],
    ['    kind: "Role" as const,', "a.ts"],
    ['  roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: cfg.role },', "a.mts"],
    ['resource "aws_eks_access_entry" "this" {', "a.tf"],
    ['resource "aws_eks_access_policy_association" "x" {', "a.tf"],
    ['  access_entries = { ops = { principal_arn = var.ops, policy = "AmazonEKSClusterAdminPolicy" } }', "a.tf"],
    ['  policy_arn = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSAdminPolicy"', "a.tf"],
    ["    bootstrap_cluster_creator_admin_permissions = true", "a.tf"],
    ['    authentication_mode = "API_AND_CONFIG_MAP"', "a.tf"],
    ['  role_definition_name = "Azure Kubernetes Service RBAC Cluster Admin"', "a.tf"],
    ['  for_each = toset(["Contributor", "Azure Kubernetes Service RBAC Writer"])', "a.tf"],
    ['assigned_roles = ["Reader", "Azure Kubernetes Service Cluster User Role"]', "a.tfvars"],
    ["    admin_group_object_ids = [var.admins]", "a.tf"],
    ["  local_account_disabled            = false", "a.tf"],
    ['  role   = "roles/container.admin"', "a.tf"],
    ['{"resource": {"aws_eks_access_policy_association": {"x": {"policy_arn": "arn:aws:eks::aws:cluster-access-policy/AmazonEKSViewPolicy"}}}}', "a.tf.json"],
    ['{"assigned_roles": ["Azure Kubernetes Service Cluster User Role"]}', "a.auto.tfvars.json"],
  ])("fails an unlisted file holding %s", failsUnlisted);

  it("walks to an unlisted cell-agent/ module that builds a binding and fails it, past output and tests, whatever .gitignore says (AFK-11017)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "rbac-walk-"));
    try {
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      const binding = 'export function binding(ns: string) {\n  return {\n    apiVersion: "rbac.authorization.k8s.io/v1",\n    kind: "RoleBinding",\n    metadata: { name: "x", namespace: ns },\n  };\n}\n';
      put(".gitignore", "cell-agent\n/deploy\n");
      put("deploy/x/rbac.yaml", "kind: Role\n");
      put("cell-agent/bindings.mts", binding);
      put("cell-agent/bindings.test.mts", binding);
      put("test-results/guardrails.json", '{"title": "fails an unlisted file holding kind: Role",}\n');
      put("scripts/__pycache__/x.py", '    "kind": "ClusterRole",\n');
      put("docs/store/a.md", "kind: Role\n");
      put(".claude/a.yaml", "kind: Role\n");
      const found = walkedRbac(root);
      expect([...found.keys()].sort()).toEqual(["cell-agent/bindings.mts", "deploy/x/rbac.yaml"]);
      const faults = rbacFaults(found, patterns, {});
      expect(faults).toContain("cell-agent/bindings.mts declares a Role, ClusterRole or binding, and .afk/guardrails.yaml doesn't list it");
      expect(rbacFaults(found, [...patterns, "cell-agent/bindings.mts", "deploy/x/rbac.yaml"], {})).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["kind: RoleBindingList", "a list type, not a grant"],
    ["kind: ServiceAccount", "an account, granted nothing by itself"],
    ['"create roles.rbac.authorization.k8s.io" "create rolebindings.rbac.authorization.k8s.io"', "a can-i probe list"],
    ["kubectl auth can-i create clusterroles.rbac.authorization.k8s.io", "a can-i probe"],
    ["# Roles and RoleBindings are kept in rbac.yaml", "prose"],
    ["role: kind", "another key"],
    ['const k = { kind: "RoleScope", label };', "another TypeScript kind"],
    ["const role = kind;", "code naming a role"],
  ])("passes %s (%s)", (line) => {
    expect(rbacFiles(new Map([["deploy/x/a.yaml", `${line}\n`]])).size).toBe(0);
  });

  it.each([
    ["    bootstrap_cluster_creator_admin_permissions = false", "a.tf", "the creator's admin off"],
    ['    authentication_mode = "API"', "a.tf", "access entries alone"],
    ["  local_account_disabled = true", "a.tf", "AKS's local admin account off"],
    ['  description = "Each principal with the EKS access policy it holds (AmazonEKSClusterAdminPolicy, AmazonEKSViewPolicy, ...)."', "a.tf", "a description naming a policy inside prose"],
    ['  description = "Grants Azure Kubernetes Service RBAC Cluster Admin to each."', "a.tf", "a description naming a role inside prose"],
    ['  role_definition_name = "Key Vault Crypto User"', "a.tf", "another Azure role"],
    ['  role = "roles/aiplatform.user"', "a.tf", "another GCP role"],
    ['      cluster = { managed = ["AmazonEKSClusterPolicy"] }', "a.tf", "an IAM managed policy, not an access policy"],
    ['        Resource = "arn:${local.partition}:eks::aws:cluster-access-policy/*"', "a.tf", "IAM's leave to associate one"],
    ['const role = "Azure Kubernetes Service RBAC Cluster Admin";', "a.ts", "code that isn't Terraform"],
    ['  access_entries = local.access_entries', "a.tf", "a grant passed on from a listed file"],
  ])("passes %s (%s, %s)", (line, name) => {
    expect(rbacFiles(new Map([[`deploy/x/${name}`, `${line}\n`]])).size).toBe(0);
  });

  it("passes over a test's fixtures", () => {
    expect(rbacFiles(new Map([["deploy/x/a.test.ts", 'const r = { kind: "ClusterRole" };\n']])).size).toBe(0);
    expect(rbacFiles(new Map([["src/components/A.test.tsx", 'const r = { kind: "RoleBinding" };\n']])).size).toBe(0);
  });

  it("takes a baselined file's reason, and fails an entry the walk no longer needs", () => {
    const found = new Map([["deploy/x/a.yaml", "declares a Role, ClusterRole or binding"]]);
    expect(rbacFaults(found, [], { "deploy/x/a.yaml": "a fixture no install applies" })).toEqual([]);
    expect(rbacFaults(found, [], { "deploy/x/a.yaml": " " })).toEqual(["deploy/x/a.yaml declares a Role, ClusterRole or binding, and .afk/guardrails.yaml doesn't list it"]);
    expect(rbacFaults(found, ["deploy/x/a.yaml"], { "deploy/x/a.yaml": "a fixture" })).toEqual([
      "deploy/x/a.yaml is in the baseline, but it is listed or grants no RBAC: take it out",
    ]);
    expect(rbacFaults(new Map(), [], { "deploy/x/gone.yaml": "a fixture" })).toEqual([
      "deploy/x/gone.yaml is in the baseline, but it is listed or grants no RBAC: take it out",
    ]);
  });
});

describe("a cluster's block that grants access by a default left in place (AFK-11583)", () => {
  it.each([
    ['resource "azurerm_kubernetes_cluster" "x" {\n  name = "x"\n}', "a.tf"],
    ['resource "azurerm_kubernetes_cluster" "x" {\n  name = "x"\n}\nresource "azurerm_kubernetes_cluster" "y" {\n  local_account_disabled = true\n}', "a.tf"],
    ['resource "azurerm_kubernetes_cluster" "x" {\n  tags = { a = "}" }\n}\nresource "azurerm_policy_definition" "y" {\n  local_account_disabled = true\n}', "a.tf"],
    ['resource "azurerm_kubernetes_cluster" "x" {\n  # local_account_disabled = true\n  name = "x"\n}', "a.tf"],
    ['resource "azurerm_kubernetes_cluster" "x" {\n  local_account_disabled = var.local_off\n}', "a.tf"],
    ['resource "azurerm_kubernetes_cluster" "x" {\n  local_account_disabled            = true\n  role_based_access_control_enabled = false\n}', "a.tf"],
    ['resource "aws_eks_cluster" "x" {\n  name = "x"\n}', "a.tf"],
    ['resource "aws_eks_cluster" "x" {\n  access_config {\n    authentication_mode = "API"\n  }\n}', "a.tf"],
    ['resource "aws_eks_cluster" "x" {\n  access_config {\n    bootstrap_cluster_creator_admin_permissions = false\n  }\n}', "a.tf"],
  ])("fails an unlisted file holding %s", failsUnlisted);

  it.each([
    ['resource "azurerm_kubernetes_cluster" "x" {\n  tags = { a = "}" } # a } in a comment\n  local_account_disabled            = true\n  role_based_access_control_enabled = true\n  default_node_pool {\n    name = "system"\n  }\n}', "a.tf", "an AKS cluster with its local admin account off"],
    ['resource "aws_eks_cluster" "x" {\n  access_config {\n    authentication_mode                         = "API"\n    bootstrap_cluster_creator_admin_permissions = false\n  }\n}', "a.tf", "an EKS cluster granting by access entries alone, its creator given nothing"],
    ['resource "azurerm_kubernetes_cluster_node_pool" "x" {\n  name = "x"\n}\nresource "aws_eks_cluster_auth" "y" {}', "a.tf", "a node pool and another resource whose type starts the same"],
  ])("passes %s (%s, %s)", (line, name) => {
    expect(rbacFiles(new Map([[`deploy/x/${name}`, `${line}\n`]])).size).toBe(0);
  });
});
