import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseChecks } from "../checks";
import { EXECUTOR_UID, executorEntrypoint, executorJob, JOB_DEADLINE_S, parseRootSpec, POOL_LABEL, SAVE_JOB_TTL_S, TERRAFORM_IMAGE } from "./terraform-executor";
import { makeRules } from "../redaction";
import { appliedRecord, jobPlanItems, OUTPUT_VALUE_MAX, placeFor, poolsRolled } from "./terraform-job";

const ROLE = "arn:aws:iam::111122223333:role/afk-terraform";
const RUN = { job: "tf-save-abc-1", namespace: "ns", target: "root-infra", mode: "save" as const, root: "cells/one/terraform", commit: "c".repeat(40), tree: "t".repeat(40), src: "tf-src-abc-12345678", plan: "tf-plan-abc", source: "none" };

type Pod = { metadata?: { labels?: Record<string, string>; annotations?: Record<string, string> }; spec: { nodeSelector?: Record<string, string>; tolerations?: unknown[]; containers: { image: string; env: { name: string; value: string }[]; envFrom?: unknown[]; volumeMounts: { name: string; mountPath?: string }[] }[]; volumes: { name: string; projected?: unknown; emptyDir?: unknown }[] } };
const podOf = (job: Record<string, unknown>) => (job as { spec: { template: Pod } }).spec.template;

describe("a root's job spec (AFK-2016)", () => {
  it("reads each credential kind, defaulting protect and burst to none", () => {
    expect(parseRootSpec('{ "credential": { "kind": "azure-workload-identity" } }', "x")).toEqual({ credential: { kind: "azure-workload-identity" }, protect: [], burst: [], place: [], disposable: false });
    expect(parseRootSpec('{ "credential": { "kind": "env-secret", "secret": "key" }, "protect": ["a_b"], "burst": ["a_b.c"] }', "x").burst).toEqual(["a_b.c"]);
  });

  it("refuses a spec that isn't JSON, names an unknown kind, misses a kind's field or carries a stray key", () => {
    expect(() => parseRootSpec("{", "r/job/spec.json")).toThrow(/r\/job\/spec.json isn't JSON/);
    expect(() => parseRootSpec('{ "credential": { "kind": "aws" } }', "x")).toThrow(/credential/);
    expect(() => parseRootSpec('{ "credential": { "kind": "gcp-external-account", "audience": "a" } }', "x")).toThrow(/serviceAccount/);
    expect(() => parseRootSpec('{ "credential": { "kind": "azure-workload-identity" }, "image": "x" }', "x")).toThrow(/image/);
    expect(() => parseRootSpec('{ "credential": { "kind": "aws-web-identity" } }', "x")).toThrow(/roleArn/);
    expect(() => parseRootSpec('{ "credential": { "kind": "aws-web-identity", "roleArn": "arn:aws:iam::1:user/x" } }', "x")).toThrow(/IAM role's ARN/);
  });
});

describe("the executor's Job (AFK-2016)", () => {
  it("runs the one pinned image, by digest, and the packed entrypoint, whatever the kind", () => {
    for (const credential of [{ kind: "azure-workload-identity" }, { kind: "env-secret", secret: "k" }, { kind: "gcp-external-account", audience: "aud", serviceAccount: "sa@p" }, { kind: "aws-web-identity", roleArn: ROLE }] as const) {
      const c = podOf(executorJob(RUN, { credential, protect: [], burst: [], place: [], disposable: false })).spec.containers[0];
      expect(c.image).toBe(TERRAFORM_IMAGE);
      expect(c.env).toContainEqual({ name: "AFK_ROOT", value: "cells/one/terraform" });
      expect(c.env).toContainEqual({ name: "MODE", value: "save" });
    }
    expect(TERRAFORM_IMAGE).toMatch(/^hashicorp\/terraform:[\d.]+@sha256:[0-9a-f]{64}$/);
  });

  it("unpacks the root and runs Terraform on emptyDirs, never the container's writable layer, whatever the kind (AFK-6669)", () => {
    for (const credential of [{ kind: "azure-workload-identity" }, { kind: "env-secret", secret: "k" }, { kind: "gcp-external-account", audience: "aud", serviceAccount: "sa@p" }, { kind: "aws-web-identity", roleArn: ROLE }] as const) {
      for (const mode of ["plan", "save", "apply-saved"] as const) {
        const pod = podOf(executorJob({ ...RUN, mode }, { credential, protect: [], burst: [], place: [], disposable: false }));
        for (const [name, mountPath] of [["work", "/work"], ["tmp", "/tmp"]]) {
          expect(pod.spec.volumes).toContainEqual({ name, emptyDir: {} });
          expect(pod.spec.containers[0].volumeMounts).toContainEqual({ name, mountPath });
        }
      }
    }
  });

  it("runs as a uid of its own under Pod Security's restricted profile, its home and plugin cache on /work, whatever the kind (AFK-2703)", () => {
    for (const credential of [{ kind: "azure-workload-identity" }, { kind: "env-secret", secret: "k" }, { kind: "gcp-external-account", audience: "aud", serviceAccount: "sa@p" }, { kind: "aws-web-identity", roleArn: ROLE }] as const) {
      for (const mode of ["plan", "save", "apply-saved"] as const) {
        const pod = podOf(executorJob({ ...RUN, mode }, { credential, protect: [], burst: [], place: [], disposable: false })) as unknown as { spec: { securityContext: unknown; containers: { securityContext: unknown; env: { name: string; value: string }[] }[] } };
        expect(EXECUTOR_UID).toBeGreaterThan(0);
        expect(pod.spec.securityContext).toEqual({ runAsUser: EXECUTOR_UID, runAsGroup: EXECUTOR_UID, fsGroup: EXECUTOR_UID, runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
        expect(pod.spec.containers[0].securityContext).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
        expect(pod.spec.containers[0].env).toEqual(expect.arrayContaining([{ name: "HOME", value: "/work/.home" }, { name: "TF_PLUGIN_CACHE_DIR", value: "/work/.plugin-cache" }]));
      }
    }
  });

  it("keeps a finished save Job a week, the index of its plan's Secret, and every other a day (AFK-6669)", () => {
    const ttl = (mode: "plan" | "save" | "apply-saved") =>
      (executorJob({ ...RUN, mode }, { credential: { kind: "azure-workload-identity" }, protect: [], burst: [], place: [], disposable: false }) as { spec: { ttlSecondsAfterFinished: number } }).spec.ttlSecondsAfterFinished;
    expect(ttl("save")).toBe(SAVE_JOB_TTL_S);
    expect(SAVE_JOB_TTL_S).toBe(604800);
    expect(ttl("plan")).toBe(86400);
    expect(ttl("apply-saved")).toBe(86400);
  });

  it("is the image the terraform check in .afk/checks.yaml tests the modules in (AFK-2726)", () => {
    const checks = parseChecks(readFileSync(new URL("../../../.afk/checks.yaml", import.meta.url), "utf8")).checks;
    expect(checks.find((c) => c.name === "terraform")?.image).toBe(TERRAFORM_IMAGE);
  });

  it("labels only an Azure root's pod for workload identity, mounts a projected token only for Google's, and an env Secret only where named", () => {
    const azure = podOf(executorJob(RUN, { credential: { kind: "azure-workload-identity" }, protect: [], burst: [], place: [], disposable: false }));
    expect(azure.metadata?.labels).toEqual({ "azure.workload.identity/use": "true" });
    expect(azure.spec.volumes.map((v) => v.name)).toEqual(["src", "plan", "work", "tmp"]);
    expect(azure.spec.containers[0].envFrom).toBeUndefined();

    const gcp = podOf(executorJob(RUN, { credential: { kind: "gcp-external-account", audience: "//iam/aud", serviceAccount: "sa@p" }, protect: [], burst: [], place: [], disposable: false }));
    expect(gcp.metadata).toBeUndefined();
    expect(gcp.spec.volumes.find((v) => v.name === "gcp-token")?.projected).toEqual({ sources: [{ serviceAccountToken: { path: "token", audience: "//iam/aud", expirationSeconds: 3600 } }] });

    // AWS's: the token STS takes for AssumeRoleWithWebIdentity, under the audience the role's trust pins (AFK-2145).
    const aws = podOf(executorJob(RUN, { credential: { kind: "aws-web-identity", roleArn: ROLE }, protect: [], burst: [], place: [], disposable: false }));
    expect(aws.metadata).toBeUndefined();
    expect(aws.spec.volumes.find((v) => v.name === "aws-token")?.projected).toEqual({ sources: [{ serviceAccountToken: { path: "token", audience: "sts.amazonaws.com", expirationSeconds: 3600 } }] });
    expect(aws.spec.containers[0].volumeMounts).toContainEqual({ name: "aws-token", mountPath: "/var/run/secrets/aws", readOnly: true });
    expect(aws.spec.containers[0].envFrom).toBeUndefined();
    expect(gcp.spec.volumes.map((v) => v.name)).not.toContain("aws-token");

    const ovh = podOf(executorJob(RUN, { credential: { kind: "env-secret", secret: "ovh-key" }, protect: [], burst: [], place: [], disposable: false }));
    expect(ovh.metadata).toBeUndefined();
    expect(ovh.spec.containers[0].envFrom).toEqual([{ secretRef: { name: "ovh-key" } }]);
  });
});

describe("where an apply runs (AFK-1810)", () => {
  const AZ = { kind: "azure-workload-identity" } as const;
  const changes = (c: unknown[]) => `afk-terraform job: ...\nAFK-CHANGES: ${JSON.stringify(c)}\n`;
  const spec = parseRootSpec(JSON.stringify({ credential: AZ, place: [{ pool: "terraform", taint: "example.com/terraform" }, { pool: "system" }] }), "x");

  it("puts an apply on the pool it was placed on, tolerating that pool's taint, and leaves an unplaced run to the scheduler", () => {
    const placed = podOf(executorJob({ ...RUN, mode: "apply-saved", place: spec.place[0] }, spec));
    expect(placed.spec.nodeSelector).toEqual({ [POOL_LABEL]: "terraform" });
    expect(placed.spec.tolerations).toEqual([{ key: "example.com/terraform", operator: "Exists", effect: "NoSchedule" }]);
    const untainted = podOf(executorJob({ ...RUN, mode: "apply-saved", place: spec.place[1] }, spec));
    expect(untainted.spec.nodeSelector).toEqual({ [POOL_LABEL]: "system" });
    expect(untainted.spec.tolerations).toBeUndefined();
    const plan = podOf(executorJob(RUN, spec));
    expect(plan.spec.nodeSelector).toBeUndefined();
    // The autoscaler may not scale an apply's node down under it; a plan it may.
    expect(placed.metadata?.annotations).toEqual({ "cluster-autoscaler.kubernetes.io/safe-to-evict": "false" });
    expect(placed.metadata?.labels).toEqual({ "azure.workload.identity/use": "true" });
    expect(plan.metadata?.annotations).toBeUndefined();
    expect(podOf(executorJob({ ...RUN, mode: "apply-saved" }, { credential: { kind: "env-secret", secret: "k" }, protect: [], burst: [], place: [], disposable: false })).metadata).toEqual({ annotations: { "cluster-autoscaler.kubernetes.io/safe-to-evict": "false" } });
  });

  it("selects an EKS node group's pool by the label its entry names (AFK-2998)", () => {
    const eks = parseRootSpec(JSON.stringify({ credential: { kind: "aws-web-identity", roleArn: "arn:aws:iam::111122223333:role/terraform" }, place: [{ pool: "terraform", taint: "example.com/terraform", label: "eks.amazonaws.com/nodegroup" }] }), "x");
    const placed = podOf(executorJob({ ...RUN, mode: "apply-saved", place: eks.place[0] }, eks));
    expect(placed.spec.nodeSelector).toEqual({ "eks.amazonaws.com/nodegroup": "terraform" });
    expect(placed.spec.tolerations).toEqual([{ key: "example.com/terraform", operator: "Exists", effect: "NoSchedule" }]);
    expect(() => parseRootSpec(JSON.stringify({ credential: AZ, place: [{ pool: "system", label: "" }] }), "x")).toThrow();
  });

  it("gives an apply three hours and a plan one", () => {
    const deadline = (mode: "plan" | "save" | "apply-saved") => (executorJob({ ...RUN, mode }, spec) as { spec: { activeDeadlineSeconds: number } }).spec.activeDeadlineSeconds;
    expect([deadline("plan"), deadline("save"), deadline("apply-saved")]).toEqual([3600, 3600, 10800]);
    expect(JOB_DEADLINE_S["apply-saved"]).toBe(10800);
  });

  it("counts a pool rolled where its change does more than resize it, and a cluster's update as rolling its default pools", () => {
    const log = changes([
      { address: "module.hub.azurerm_kubernetes_cluster.this", type: "azurerm_kubernetes_cluster", actions: ["update"], changed: ["default_node_pool"], pools: ["system", "systemtmp"] },
      { address: 'azurerm_kubernetes_cluster_node_pool.cell["a"]', type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["max_count"], rises: ["max_count"], burst: true, pools: ["cella", "tmpa"] },
      { address: 'azurerm_kubernetes_cluster_node_pool.cell["b"]', type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["host_encryption_enabled", "max_count"], burst: true, pools: ["cellb", "tmpb"] },
      { address: "azurerm_kubernetes_cluster_node_pool.terraform", type: "azurerm_kubernetes_cluster_node_pool", actions: ["create"], changed: ["name"], burst: false, pools: ["terraform"] },
      { address: "azurerm_dns_zone.hub", type: "azurerm_dns_zone", actions: ["update"], changed: ["tags"] },
    ]);
    expect([...poolsRolled(log)].sort()).toEqual(["cellb", "system", "systemtmp", "terraform", "tmpb"]);
  });

  it("places the apply on the first listed pool the plan doesn't roll or make, and refuses a plan that rolls them all", () => {
    const roll = (...pools: string[]) => changes([{ address: "x.p", type: "azurerm_kubernetes_cluster_node_pool", actions: ["delete", "create"], changed: [], pools }]);
    expect(placeFor(spec, roll("system"))?.pool).toBe("terraform");
    expect(placeFor(spec, roll("terraform"))?.pool).toBe("system");
    expect(placeFor(spec, roll("cellb"))?.pool).toBe("terraform");
    expect(() => placeFor(spec, roll("terraform", "system"))).toThrow(/rolls or makes every pool its apply may run on \(terraform, system\)/);
    expect(placeFor(parseRootSpec(JSON.stringify({ credential: AZ }), "x"), roll("system"))).toBeUndefined();
  });

  it("places an apply on a cluster's default pool where the update only raises its count, and still reads it destructive (AFK-8052)", () => {
    const own = parseRootSpec(JSON.stringify({ credential: AZ, place: [{ pool: "system" }] }), "x");
    const cluster = (changed: string[], rises?: string[]) =>
      changes([{ address: "azurerm_kubernetes_cluster.this", type: "azurerm_kubernetes_cluster", actions: ["update"], changed, recomputed: [], ...(rises ? { rises } : {}), pools: ["system", "systemtmp"] }]);
    const rise = cluster(["default_node_pool.node_count"], ["default_node_pool.node_count"]);
    expect([...poolsRolled(rise)]).toEqual([]);
    expect(placeFor(own, rise)?.pool).toBe("system");
    expect(jobPlanItems(rise, "r").map((i) => i.destructive)).toEqual([true]);
    // A fall, a rise beside anything else, and the old bare line all fail closed.
    for (const log of [
      cluster(["default_node_pool.node_count"]),
      cluster(["default_node_pool.node_count", "default_node_pool.vm_size"], ["default_node_pool.node_count"]),
      cluster(["default_node_pool.node_count", "tags"], ["default_node_pool.node_count"]),
      cluster(["default_node_pool"]),
      cluster(["kubernetes_version"], ["default_node_pool.node_count"]),
    ]) {
      expect([...poolsRolled(log)].sort()).toEqual(["system", "systemtmp"]);
      expect(() => placeFor(own, log)).toThrow(/rolls or makes every pool its apply may run on \(system\)/);
    }
  });

  it("places an apply on a separate pool only where its update raises counts or changes tags, on every provider (AFK-8107)", () => {
    const own = parseRootSpec(JSON.stringify({ credential: AZ, place: [{ pool: "terraform" }, { pool: "system" }] }), "x");
    const pool = (type: string, changed: string[], rises?: string[]) =>
      changes([{ address: `x.${type}.p`, type, actions: ["update"], changed, recomputed: [], ...(rises ? { rises } : {}), burst: true, pools: ["terraform"] }]);
    for (const log of [
      pool("azurerm_kubernetes_cluster_node_pool", ["max_count"], ["max_count"]),
      pool("azurerm_kubernetes_cluster_node_pool", ["max_count", "min_count", "tags"], ["max_count", "min_count"]),
      pool("azurerm_kubernetes_cluster_node_pool", ["tags"]),
      pool("ovh_cloud_project_kube_nodepool", ["desired_nodes", "max_nodes"], ["desired_nodes", "max_nodes"]),
      pool("aws_eks_node_group", ["scaling_config.desired_size", "tags_all"], ["scaling_config.desired_size"]),
      pool("aws_eks_node_group", ["tags", "tags_all"]),
    ]) {
      expect([...poolsRolled(log)]).toEqual([]);
      expect(placeFor(own, log)?.pool).toBe("terraform");
    }
    // A fall, a count with no rise named (an older line's included), and a switch of autoscaling all count it rolled.
    for (const log of [
      pool("azurerm_kubernetes_cluster_node_pool", ["max_count"]),
      pool("azurerm_kubernetes_cluster_node_pool", ["max_count", "node_count"], ["max_count"]),
      pool("azurerm_kubernetes_cluster_node_pool", ["auto_scaling_enabled", "node_count"], ["node_count"]),
      pool("azurerm_kubernetes_cluster_node_pool", ["enable_auto_scaling"]),
      pool("ovh_cloud_project_kube_nodepool", ["min_nodes"]),
      pool("ovh_cloud_project_kube_nodepool", ["autoscale", "desired_nodes"], ["desired_nodes"]),
      pool("aws_eks_node_group", ["scaling_config.max_size"], ["scaling_config.min_size"]),
      pool("aws_eks_node_group", ["scaling_config"]),
      pool("azurerm_kubernetes_cluster_node_pool", ["max_count", "vm_size"], ["max_count"]),
    ]) {
      expect([...poolsRolled(log)]).toEqual(["terraform"]);
      expect(placeFor(own, log)?.pool).toBe("system");
    }
  });
});

/** jq is the entrypoint's one real dependency here; the lander's container may lack it. */
const hasJq = spawnSync("jq", ["--version"], { cwd: tmpdir() }).status === 0;

describe("an apply's record (AFK-3632)", () => {
  const record = (outputs: unknown, rules = makeRules([])) => appliedRecord(`afk-terraform job: x\nApply complete!\nOutputs:\n\nnoise = "dropped"\nAFK-OUTPUTS: ${JSON.stringify(outputs)}\n`, rules);

  it("keeps the apply lines and the outputs line alone, and says where a root has none", () => {
    expect(record([{ name: "id", value: 7 }])).toBe("afk-terraform job: x\nApply complete!\nOutputs:\n  id = 7");
    expect(record([])).toBe("afk-terraform job: x\nApply complete!\nThe root has no outputs.");
    expect(appliedRecord("Apply complete!\n", makeRules([]))).toBe("Apply complete!");
  });

  it("cuts a long value, and redacts a secret a root left unmarked", () => {
    const long = record([{ name: "blob", value: "x".repeat(OUTPUT_VALUE_MAX + 50) }]);
    expect(long).toContain(`… (cut at ${OUTPUT_VALUE_MAX} characters)`);
    expect(long.length).toBeLessThan(OUTPUT_VALUE_MAX + 200);
    const leaked = record([{ name: "token", value: "tok-0123456789abcdef" }], makeRules([["tok-0123456789abcdef", "test token"]]));
    expect(leaked).not.toContain("tok-0123456789abcdef");
    expect(leaked).toContain("token = ");
  });
});

describe.skipIf(!hasJq)("the executor's entrypoint (AFK-2016)", () => {
  /** Runs the entrypoint on a root with this spec, with a terraform that plans `changes`, and hands back its output and exit. */
  function plan(spec: unknown, changes: unknown[], mode = "plan") {
    const dir = mkdtempSync(path.join(tmpdir(), "tf-exec-"));
    const root = path.join(dir, "work", "r", "job");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "spec.json"), JSON.stringify(spec));
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ resource_changes: changes, prior_state: { values: { root_module: { resources: [{ mode: "managed" }, { mode: "managed" }] } } } }));
    writeFileSync(path.join(bin, "apk"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(
      path.join(bin, "terraform"),
      `#!/bin/sh\ncase "$1" in\n  init) [ -z "\${GOOGLE_APPLICATION_CREDENTIALS:-}" ] || cp "$GOOGLE_APPLICATION_CREDENTIALS" "${dir}/cred.json"; env | grep '^AWS_' | sort > "${dir}/aws.env"; exit 0 ;;\n  plan) exit ${changes.length ? 2 : 0} ;;\n  show) cat "${dir}/plan.json" ;;\nesac\n`,
      { mode: 0o755 },
    );
    const r = spawnSync("sh", [path.join(process.cwd(), "deploy/terraform/job/entrypoint.sh")], {
      encoding: "utf8",
      cwd: dir,
      env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, MODE: mode, AFK_WORK: path.join(dir, "work"), AFK_ROOT: "r", AFK_TARGET: "root-infra", AFK_COMMIT: "abc", AFK_TREE: "def", AFK_SOURCE: "none", AFK_PLAN_SECRET: "tf-plan-none", AZURE_FEDERATED_TOKEN_FILE: "/t", AZURE_CLIENT_ID: "c", AZURE_TENANT_ID: "t" },
    });
    return { out: r.stdout, err: r.stderr, code: r.status, dir };
  }
  const pool = (address: string, before: object, after: object) => ({ address, type: "azurerm_kubernetes_cluster_node_pool", change: { actions: ["update"], before, after, after_unknown: {} } });

  it("installs jq and curl as its own user under the work directory, checked against the image's keys, and runs them through their wrappers (AFK-2703)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tf-exec-"));
    const work = path.join(dir, "work");
    mkdirSync(path.join(work, "r", "job"), { recursive: true });
    writeFileSync(path.join(work, "r", "job", "spec.json"), JSON.stringify({ credential: { kind: "azure-workload-identity" } }));
    writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ resource_changes: [] }));
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    const jq = spawnSync("sh", ["-c", "command -v jq"], { encoding: "utf8", cwd: dir }).stdout.trim();
    // A stand-in apk: records its arguments, and installs under its --root a jq that marks each call and runs the real one.
    writeFileSync(
      path.join(bin, "apk"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/apk.args"\nwhile [ $# -gt 0 ]; do [ "$1" = --root ] && root=$2; shift; done\nmkdir -p "$root/usr/bin"\nprintf '#!/bin/sh\\necho "jq $LD_LIBRARY_PATH" >> "${dir}/tools.calls"\\nexec ${jq} "$@"\\n' > "$root/usr/bin/jq"\nprintf '#!/bin/sh\\necho curl >> "${dir}/tools.calls"\\n' > "$root/usr/bin/curl"\nchmod +x "$root/usr/bin/jq" "$root/usr/bin/curl"\n`,
      { mode: 0o755 },
    );
    writeFileSync(path.join(bin, "terraform"), `#!/bin/sh\ncase "$1" in\n  init) exit 0 ;;\n  plan) exit 0 ;;\n  show) cat "${dir}/plan.json" ;;\nesac\n`, { mode: 0o755 });
    const r = spawnSync("sh", [path.join(process.cwd(), "deploy/terraform/job/entrypoint.sh")], {
      encoding: "utf8",
      cwd: dir,
      env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, MODE: "plan", AFK_WORK: work, AFK_ROOT: "r", AFK_TARGET: "root-infra", AFK_COMMIT: "abc", AFK_TREE: "def", AFK_SOURCE: "none", AFK_PLAN_SECRET: "tf-plan-none", AZURE_FEDERATED_TOKEN_FILE: "/t", AZURE_CLIENT_ID: "c", AZURE_TENANT_ID: "t" },
    });
    expect(r.status).toBe(0);
    const tools = path.join(work, ".tools");
    const args = readFileSync(path.join(dir, "apk.args"), "utf8").trim().split("\n");
    expect(args[0]).toBe("add");
    expect(args).toEqual(expect.arrayContaining(["--usermode", "--initdb", "--no-scripts", "jq", "curl"]));
    expect(args[args.indexOf("--root") + 1]).toBe(tools);
    expect(args[args.indexOf("--keys-dir") + 1]).toBe("/etc/apk/keys");
    expect(args[args.indexOf("--repositories-file") + 1]).toBe("/etc/apk/repositories");
    expect(args).not.toContain("--allow-untrusted");
    // jq ran through its wrapper in .tools/bin, which names that root's libraries, and only the two tools are wrapped.
    expect(readFileSync(path.join(dir, "tools.calls"), "utf8")).toContain(`jq ${tools}/usr/lib:${tools}/lib`);
    expect(readdirSync(path.join(tools, "bin")).sort()).toEqual(["curl", "jq"]);
  });

  it("prints the change set the adapter parses, with burst from the spec and no value", () => {
    const r = plan({ credential: { kind: "azure-workload-identity" }, burst: ["azurerm_kubernetes_cluster_node_pool.cell"] }, [
      pool('azurerm_kubernetes_cluster_node_pool.cell["a"]', { max_count: 3, tags: { secret: "s3cr3t" } }, { max_count: 5, tags: { secret: "s3cr3t" } }),
      pool("azurerm_kubernetes_cluster_node_pool.system", { node_count: 1 }, { node_count: 2 }),
    ]);
    expect(r.code).toBe(0);
    const line = r.out.split("\n").find((l) => l.startsWith("AFK-CHANGES: "))!;
    expect(line).not.toContain("s3cr3t");
    expect(JSON.parse(line.slice(13))).toEqual([
      { address: 'azurerm_kubernetes_cluster_node_pool.cell["a"]', type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["max_count"], recomputed: [], burst: true, rises: ["max_count"] },
      { address: "azurerm_kubernetes_cluster_node_pool.system", type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["node_count"], recomputed: [], burst: false, rises: ["node_count"] },
    ]);
    // The parser reads it: a burst pool's maximum moves free, an always-on pool's count is the user's.
    const items = jobPlanItems(r.out, "r");
    expect(items.map((i) => !!i.destructive)).toEqual([false, true]);
    expect(r.out).toContain("Plan only: deliver root-infra at abc to apply it.");
  });

  it("keeps a clean import, a no-op with `importing`, in the change set, with its id on every import (AFK-9308)", () => {
    const bucket = (address: string, actions: string[], importing: object | null, after = { name: "kept" }) => ({ address, type: "azurerm_storage_container", change: { actions, before: { name: "kept" }, after, after_unknown: {}, importing } });
    const r = plan({ credential: { kind: "azure-workload-identity" } }, [
      bucket("azurerm_storage_container.adopted", ["no-op"], { id: "/subscriptions/s/c/adopted" }),
      bucket("azurerm_storage_container.renamed", ["update"], { id: "/subscriptions/s/c/renamed" }, { name: "fresh" }),
      bucket("azurerm_storage_container.left", ["no-op"], null),
    ]);
    expect(r.code).toBe(0);
    const line = JSON.parse(r.out.split("\n").find((l) => l.startsWith("AFK-CHANGES: "))!.slice(13));
    expect(line.map((c: { address: string; actions: string[]; importing?: object }) => [c.address, c.actions, c.importing])).toEqual([
      ["azurerm_storage_container.adopted", ["no-op"], { id: "/subscriptions/s/c/adopted" }],
      ["azurerm_storage_container.renamed", ["update"], { id: "/subscriptions/s/c/renamed" }],
    ]);
    // A plan of imports alone is a change set of its own lines, so its delivery applies it rather than reading "nothing".
    expect(jobPlanItems(r.out, "r").map((i) => [i.what, i.from, i.to, i.detail])).toEqual([
      ["azurerm_storage_container.adopted", "exists", "import", ["imports /subscriptions/s/c/adopted; a later destroy of it deletes the real resource"]],
      ["azurerm_storage_container.renamed", "exists", "import,update", ["imports /subscriptions/s/c/renamed; a later destroy of it deletes the real resource", "changes name"]],
    ]);
  });

  it("names the pools a pool's or a cluster's change touches, its rotation pool's included, and no pool elsewhere", () => {
    const cluster = { address: "module.hub.azurerm_kubernetes_cluster.this", type: "azurerm_kubernetes_cluster", change: { actions: ["update"], before: { default_node_pool: [{ name: "systemtmp", temporary_name_for_rotation: "systemtmp" }] }, after: { default_node_pool: [{ name: "system", temporary_name_for_rotation: "systemtmp" }] }, after_unknown: {} } };
    const made = { address: "azurerm_kubernetes_cluster_node_pool.terraform", type: "azurerm_kubernetes_cluster_node_pool", change: { actions: ["create"], before: null, after: { name: "terraform", temporary_name_for_rotation: null }, after_unknown: {} } };
    const zone = { address: "azurerm_dns_zone.hub", type: "azurerm_dns_zone", change: { actions: ["update"], before: { name: "a", tags: {} }, after: { name: "a", tags: { b: "c" } }, after_unknown: {} } };
    const r = plan({ credential: { kind: "azure-workload-identity" } }, [cluster, made, zone]);
    expect(r.code).toBe(0);
    const line = JSON.parse(r.out.split("\n").find((l) => l.startsWith("AFK-CHANGES: "))!.slice(13));
    expect(line.map((c: { pools?: string[] }) => c.pools)).toEqual([["system", "systemtmp"], ["terraform"], undefined]);
    expect([...poolsRolled(r.out)].sort()).toEqual(["system", "systemtmp", "terraform"]);
  });

  it("names an AKS cluster's default pool changes one level down, and says only that its count rises (AFK-8052)", () => {
    const pool = (o: object) => [{ name: "system", temporary_name_for_rotation: "systemtmp", vm_size: "Standard_D4s_v5", node_count: 1, ...o }];
    const cluster = (before: object, after: object, after_unknown: object = { default_node_pool: [{}] }, b: object = {}, a: object = {}) => ({
      address: "module.hub.azurerm_kubernetes_cluster.this",
      type: "azurerm_kubernetes_cluster",
      change: { actions: ["update"], before: { default_node_pool: pool(before), tags: { owner: "s3cr3t" }, ...b }, after: { default_node_pool: pool(after), tags: { owner: "s3cr3t" }, ...a }, after_unknown },
    });
    const run = (c: object) => {
      const r = plan({ credential: { kind: "azure-workload-identity" }, place: [{ pool: "system" }] }, [c]);
      expect(r.code).toBe(0);
      const line = r.out.split("\n").find((l) => l.startsWith("AFK-CHANGES: "))!;
      expect(line).not.toMatch(/s3cr3t|Standard_D|"node_count":/);
      const [entry] = JSON.parse(line.slice(13));
      return { entry, rolled: [...poolsRolled(r.out)].sort(), out: r.out };
    };
    const rise = run(cluster({}, { node_count: 2 }));
    expect(rise.entry).toEqual({ address: "module.hub.azurerm_kubernetes_cluster.this", type: "azurerm_kubernetes_cluster", actions: ["update"], changed: ["default_node_pool.node_count"], recomputed: [], burst: false, rises: ["default_node_pool.node_count"], pools: ["system", "systemtmp"] });
    expect(rise.rolled).toEqual([]);
    expect(jobPlanItems(rise.out, "r").map((i) => i.destructive)).toEqual([true]);
    // A fall: named, never said to rise.
    const fall = run(cluster({ node_count: 2 }, {}));
    expect([fall.entry.changed, fall.entry.rises, fall.rolled]).toEqual([["default_node_pool.node_count"], undefined, ["system", "systemtmp"]]);
    // A count only the apply knows.
    const later = run(cluster({}, { node_count: null }, { default_node_pool: [{ node_count: true }] }));
    expect([later.entry.changed, later.entry.recomputed, later.entry.rises, later.rolled]).toEqual([["default_node_pool.node_count"], ["default_node_pool.node_count"], undefined, ["system", "systemtmp"]]);
    // A rise beside another default-pool attribute, or beside a top-level one.
    const sized = run(cluster({}, { node_count: 2, vm_size: "Standard_D8s_v5" }));
    expect([sized.entry.changed, sized.entry.rises, sized.rolled]).toEqual([["default_node_pool.node_count", "default_node_pool.vm_size"], ["default_node_pool.node_count"], ["system", "systemtmp"]]);
    const tagged = run(cluster({}, { node_count: 2 }, { default_node_pool: [{}] }, {}, { tags: { owner: "s3cr3t", team: "s3cr3t" } }));
    expect([tagged.entry.changed, tagged.rolled]).toEqual([["default_node_pool.node_count", "tags"], ["system", "systemtmp"]]);
    // A rise beside something nested only the apply knows names that, and stays rolled.
    const nested = run(cluster({}, { node_count: 2 }, { default_node_pool: [{ upgrade_settings: [{ max_surge: true }] }] }));
    expect([nested.entry.changed, nested.rolled]).toEqual([["default_node_pool.node_count", "default_node_pool.upgrade_settings"], ["system", "systemtmp"]]);
  });

  it("refuses a plan that deletes a type the spec protects, and nothing else", () => {
    const zone = { address: "azurerm_dns_zone.hub", type: "azurerm_dns_zone", change: { actions: ["delete", "create"], before: {}, after: {}, after_unknown: {} } };
    const refused = plan({ credential: { kind: "env-secret", secret: "k" }, protect: ["azurerm_dns_zone"] }, [zone]);
    expect(refused.code).toBe(3);
    expect(refused.err).toContain("REFUSED: this plan destroys or replaces azurerm_dns_zone.hub");
    expect(plan({ credential: { kind: "env-secret", secret: "k" } }, [zone]).code).toBe(0);
  });

  it("refuses a plan that deletes everything the root manages, unless the spec marks it disposable (AFK-2146)", () => {
    const gone = (address: string) => ({ address, type: "aws_vpc", change: { actions: ["delete"], before: {}, after: null, after_unknown: {} } });
    const both = [gone("module.network[0].aws_vpc.a"), gone("module.network[0].aws_vpc.b")];
    const refused = plan({ credential: { kind: "aws-web-identity", roleArn: ROLE } }, both);
    expect(refused.code).toBe(3);
    expect(refused.err).toContain("REFUSED: this plan deletes all 2 resources this root manages.");
    expect(plan({ credential: { kind: "aws-web-identity", roleArn: ROLE }, disposable: true }, both).code).toBe(0);
    // A protected type is still never deleted in a disposable root.
    const zone = { address: "aws_route53_zone.z", type: "aws_route53_zone", change: { actions: ["delete"], before: {}, after: null, after_unknown: {} } };
    expect(plan({ credential: { kind: "aws-web-identity", roleArn: ROLE }, disposable: true, protect: ["aws_route53_zone"] }, [zone]).code).toBe(3);
  });

  it("writes Google's external account credential from the spec, and refuses an unknown kind or the old direct apply", () => {
    // The fake terraform copies the credential it was handed into the run's directory.
    const r = plan({ credential: { kind: "gcp-external-account", audience: "//iam/aud", serviceAccount: "sa@p.iam" } }, []);
    expect(r.code).toBe(0);
    expect(r.out).toContain("No changes: the cloud matches commit abc.");
    expect(JSON.parse(readFileSync(path.join(r.dir, "cred.json"), "utf8"))).toMatchObject({
      type: "external_account",
      audience: "//iam/aud",
      service_account_impersonation_url: "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/sa@p.iam:generateAccessToken",
      credential_source: { file: "/var/run/secrets/gcp/token" },
    });
    expect(plan({ credential: { kind: "aws" } }, []).code).toBe(2);
    expect(plan({ credential: { kind: "env-secret", secret: "k" } }, [], "apply").code).toBe(2);
  });

  it("hands Terraform AWS's web identity variables from the spec, naming the target as the session (AFK-2145)", () => {
    const r = plan({ credential: { kind: "aws-web-identity", roleArn: ROLE } }, []);
    expect(r.code).toBe(0);
    expect(readFileSync(path.join(r.dir, "aws.env"), "utf8").trim().split("\n")).toEqual([
      `AWS_ROLE_ARN=${ROLE}`,
      "AWS_ROLE_SESSION_NAME=afk-root-infra",
      "AWS_WEB_IDENTITY_TOKEN_FILE=/var/run/secrets/aws/token",
    ]);
    // An Azure root's job hands AWS nothing.
    expect(readFileSync(path.join(plan({ credential: { kind: "azure-workload-identity" } }, []).dir, "aws.env"), "utf8")).toBe("");
  });

  it("names what in an EKS node group's scaling_config changes, so a burst group's maximum moves alone (AFK-2145)", () => {
    const group = (key: string, actions: string[], before: object | null, after: object, after_unknown: object = {}) => ({ address: `module.hub.module.cluster.aws_eks_node_group.${key}`, type: "aws_eks_node_group", change: { actions, before, after, after_unknown } });
    const sizes = (min: number, max: number) => [{ desired_size: 1, min_size: min, max_size: max }];
    const r = plan({ credential: { kind: "aws-web-identity", roleArn: ROLE }, burst: ["module.hub.module.cluster.aws_eks_node_group.burst"] }, [
      group('burst["cell"]', ["update"], { node_group_name: "hub-cell", scaling_config: sizes(0, 3), tags: { a: "s3cr3t" } }, { node_group_name: "hub-cell", scaling_config: sizes(0, 6), tags: { a: "s3cr3t" } }),
      group('burst["build"]', ["update"], { node_group_name: "hub-build", scaling_config: sizes(0, 3) }, { node_group_name: "hub-build", scaling_config: sizes(1, 3) }),
      group('burst["new"]', ["create"], null, { node_group_name: "hub-new", scaling_config: sizes(0, 3) }),
      group('always_on["system"]', ["update"], { node_group_name: "hub-system", scaling_config: sizes(2, 3) }, { node_group_name: "hub-system", scaling_config: sizes(2, 4) }),
      group('always_on["work"]', ["update"], { node_group_name: "hub-work", scaling_config: sizes(1, 3) }, { node_group_name: "hub-work", scaling_config: sizes(1, 3) }, { scaling_config: [{ max_size: true }] }),
      { address: "module.hub.module.cluster.aws_eks_cluster.this", type: "aws_eks_cluster", change: { actions: ["update"], before: { version: "1.33" }, after: { version: "1.34" }, after_unknown: {} } },
    ]);
    expect(r.code).toBe(0);
    const line = r.out.split("\n").find((l) => l.startsWith("AFK-CHANGES: "))!;
    expect(line).not.toContain("s3cr3t");
    expect(JSON.parse(line.slice(13)).map((c: { changed: string[]; pools?: string[] }) => [c.changed, c.pools])).toEqual([
      [["scaling_config.max_size"], ["hub-cell"]],
      [["scaling_config.min_size"], ["hub-build"]],
      [["node_group_name", "scaling_config.desired_size", "scaling_config.max_size", "scaling_config.min_size"], ["hub-new"]],
      [["scaling_config.max_size"], ["hub-system"]],
      // Only the apply knows it: the whole of scaling_config, which fails closed.
      [["scaling_config"], ["hub-work"]],
      [["version"], undefined],
    ]);
    expect(jobPlanItems(r.out, "r").map((i) => i.destructive ?? false)).toEqual([false, true, true, true, true, true]);
    // Only the burst group's resize leaves its pool for an apply to run on.
    expect([...poolsRolled(r.out)].sort()).toEqual(["hub-new", "hub-work"]);
  });

  it("says which of a separate pool's counts rise, on each provider's plan shape, and the adapter keeps an apply off a pool any count of which falls (AFK-8107)", () => {
    const run = (spec: object, changes: unknown[]) => {
      const r = plan({ credential: { kind: "azure-workload-identity" }, ...spec }, changes);
      expect(r.code).toBe(0);
      const line = r.out.split("\n").find((l) => l.startsWith("AFK-CHANGES: "))!;
      // Names only: no count's value, nor a tag's.
      expect(line).not.toMatch(/s3cr3t|":\s*\d/);
      return { entries: JSON.parse(line.slice(13)).map((c: { changed: string[]; rises?: string[] }) => [c.changed, c.rises]), rolled: [...poolsRolled(r.out)].sort() };
    };
    const update = (address: string, type: string, before: object, after: object, after_unknown: object = {}) => ({ address, type, change: { actions: ["update"], before, after, after_unknown } });

    // aks-hub/pool's shape: autoscaled from zero, node_count ignored, so a plan shows it the same both sides.
    const aks = (name: string, b: object, a: object, u?: object) =>
      update(`module.hub.module.burst["${name}"].azurerm_kubernetes_cluster_node_pool.this`, "azurerm_kubernetes_cluster_node_pool",
        { name, temporary_name_for_rotation: `${name}tmp`, auto_scaling_enabled: true, min_count: 0, max_count: 3, node_count: 2, tags: { owner: "s3cr3t" }, ...b },
        { name, temporary_name_for_rotation: `${name}tmp`, auto_scaling_enabled: true, min_count: 0, max_count: 3, node_count: 2, tags: { owner: "s3cr3t" }, ...a }, u);
    const az = run({ burst: ["module.hub.module.burst.azurerm_kubernetes_cluster_node_pool.this"], place: [{ pool: "terraform" }, { pool: "system" }] }, [
      aks("terraform", {}, { max_count: 5, tags: { owner: "s3cr3t", team: "s3cr3t" } }),
      aks("cella", { max_count: 5 }, { max_count: 3 }),
      aks("cellb", {}, { auto_scaling_enabled: false, node_count: 1 }),
      aks("cellc", {}, { max_count: null }, { max_count: true }),
    ]);
    expect(az.entries).toEqual([
      [["max_count", "tags"], ["max_count"]],
      [["max_count"], undefined],
      [["auto_scaling_enabled", "node_count"], undefined],
      [["max_count"], undefined],
    ]);
    expect(az.rolled).toEqual(["cella", "cellatmp", "cellb", "cellbtmp", "cellc", "cellctmp"]);

    const ovh = (name: string, b: object, a: object) =>
      update(`ovh_cloud_project_kube_nodepool.${name}`, "ovh_cloud_project_kube_nodepool", { name, autoscale: true, desired_nodes: 1, min_nodes: 1, max_nodes: 3, ...b }, { name, autoscale: true, desired_nodes: 1, min_nodes: 1, max_nodes: 3, ...a });
    const o = run({}, [ovh("work", {}, { desired_nodes: 2, max_nodes: 4 }), ovh("system", {}, { desired_nodes: 2, min_nodes: 0 }), ovh("build", {}, { autoscale: false })]);
    expect(o.entries).toEqual([
      [["desired_nodes", "max_nodes"], ["desired_nodes", "max_nodes"]],
      [["desired_nodes", "min_nodes"], ["desired_nodes"]],
      [["autoscale"], undefined],
    ]);
    expect(o.rolled).toEqual(["build", "system"]);

    const sizes = (d: number, min: number, max: number) => [{ desired_size: d, min_size: min, max_size: max }];
    const eks = (name: string, b: object, a: object) =>
      update(`aws_eks_node_group.${name}`, "aws_eks_node_group", { node_group_name: name, scaling_config: sizes(1, 1, 3), tags_all: { a: "s3cr3t" }, ...b }, { node_group_name: name, scaling_config: sizes(1, 1, 3), tags_all: { a: "s3cr3t" }, ...a });
    const e = run({}, [eks("work", {}, { scaling_config: sizes(2, 1, 4), tags_all: { a: "s3cr3t", b: "s3cr3t" } }), eks("system", {}, { scaling_config: sizes(2, 1, 2) })]);
    expect(e.entries).toEqual([
      [["scaling_config.desired_size", "scaling_config.max_size", "tags_all"], ["scaling_config.desired_size", "scaling_config.max_size"]],
      [["scaling_config.desired_size", "scaling_config.max_size"], ["scaling_config.desired_size"]],
    ]);
    expect(e.rolled).toEqual(["system"]);
  });

  it("prints the root's outputs after an apply, a sensitive one by name alone (AFK-3632)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tf-exec-"));
    mkdirSync(path.join(dir, "work", "r", "job"), { recursive: true });
    writeFileSync(path.join(dir, "work", "r", "job", "spec.json"), JSON.stringify({ credential: { kind: "azure-workload-identity" } }));
    mkdirSync(path.join(dir, "plan"));
    writeFileSync(path.join(dir, "plan", "tfplan"), "saved");
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "apk"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const outputs = {
      client_id: { sensitive: false, type: "string", value: "63aa2c7c-0000-0000-0000-000000000000" },
      name_servers: { sensitive: false, type: ["list", "string"], value: ["ns1.example.com", "ns2.example.com"] },
      admin_password: { sensitive: true, type: "string", value: "s3cr3t" },
    };
    writeFileSync(path.join(dir, "outputs.json"), JSON.stringify(outputs));
    const terraform = (output: string) =>
      writeFileSync(path.join(bin, "terraform"), `#!/bin/sh\ncase "$1" in\n  init) exit 0 ;;\n  apply) echo "Apply complete! Resources: 1 added, 0 changed, 0 destroyed." ;;\n  output) ${output} ;;\nesac\n`, { mode: 0o755 });
    const apply = () =>
      spawnSync("sh", [path.join(process.cwd(), "deploy/terraform/job/entrypoint.sh")], {
        encoding: "utf8",
        cwd: dir,
        env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, MODE: "apply-saved", AFK_WORK: path.join(dir, "work"), AFK_ROOT: "r", AFK_TARGET: "root-infra", AFK_COMMIT: "abc", AFK_TREE: "def", AFK_SOURCE: "none", AFK_PLAN_SECRET: "tf-plan-x", AFK_PLAN_DIR: path.join(dir, "plan"), AZURE_FEDERATED_TOKEN_FILE: "/t", AZURE_CLIENT_ID: "c", AZURE_TENANT_ID: "t" },
      });

    terraform(`cat "${path.join(dir, "outputs.json")}"`);
    const r = apply();
    expect(r.status).toBe(0);
    // The sensitive value never reaches the Job's log.
    expect(r.stdout).not.toContain("s3cr3t");
    const line = r.stdout.split("\n").find((l) => l.startsWith("AFK-OUTPUTS: "))!;
    expect(JSON.parse(line.slice(13))).toEqual([
      { name: "client_id", value: "63aa2c7c-0000-0000-0000-000000000000" },
      { name: "name_servers", value: ["ns1.example.com", "ns2.example.com"] },
      { name: "admin_password", sensitive: true },
    ]);
    expect(appliedRecord(r.stdout, makeRules([]))).toBe(
      [
        "afk-terraform job: target=root-infra mode=apply-saved commit=abc r tree=def afk=none",
        "Apply complete! Resources: 1 added, 0 changed, 0 destroyed.",
        "Applied the saved plan tf-plan-x of commit abc (r tree def).",
        "Outputs:",
        '  client_id = "63aa2c7c-0000-0000-0000-000000000000"',
        '  name_servers = ["ns1.example.com","ns2.example.com"]',
        "  admin_password: sensitive, not recorded",
      ].join("\n"),
    );

    // Outputs that can't be read leave the apply standing, and say so.
    terraform("exit 1");
    const failed = apply();
    expect(failed.status).toBe(0);
    expect(failed.stdout).toContain("afk-terraform job: the root's outputs could not be read after the apply.");
    expect(appliedRecord(failed.stdout, makeRules([]))).not.toContain("Outputs:");

    // Nor does output jq can't read: the apply stands, with no half-written line.
    terraform("echo not-json");
    const unread = apply();
    expect(unread.status).toBe(0);
    expect(unread.stdout).toContain("afk-terraform job: the root's outputs could not be read after the apply.");
    expect(unread.stdout).not.toContain("AFK-OUTPUTS:");
  });

  it("is the file this build packs", () => {
    const { script, check, hash } = executorEntrypoint();
    expect(script).toBe(readFileSync(path.join(process.cwd(), "deploy/terraform/job/entrypoint.sh"), "utf8"));
    // The hash covers the pinned list's check packed beside it (AFK-7276), so a change to either packs anew.
    expect(check).toBe(readFileSync(path.join(process.cwd(), "deploy/terraform/job/expected-changes.sh"), "utf8"));
    expect(hash).toBe(createHash("sha256").update(script).update("\0").update(check).digest("hex").slice(0, 8));
  });
});
