import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TerraformJobTargetSpec } from "../domain/releases";
import { initRepo } from "../git-objects-testing";

/** Deliveries (AFK-636) to a terraform-job target (AFK-906), the hub's Terraform job read as a change set, and the saved plans an evaluation supersedes. */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-delivery-"));
  process.env.AFK_HOME = home;
  // The stand-in kubectl answers at once, so a running Job is read every 20 ms rather than production's 5 s (AFK-3620).
  process.env.AFK_DELIVERY_JOB_POLL_MS = "20";
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

// A finished delivery meets its waits by nudging the sweeps' clocks (AFK-1724), never by ticking a copy of them.
const nudged = vi.hoisted(() => [] as string[]);
vi.mock("../clock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../clock")>()),
  nudgeClock: (name: string) => nudged.push(name),
}));

const { bareRepoPath } = await import("../git-remote");
const { confirmDelivery, confirmingNow, contextFor, evaluateDelivery, resumeInterruptedDeliveries } = await import("./deliver");
const { applyJobName, jobPlanItems, terraformJobTarget } = await import("./terraform-job");
const { resetTfcStub } = await import("./tfc-stub");
const { db, commit, mirror, policy, GIT_HEAVY_BOUND, DO, OPS, until, parkingCard } = await import("./delivery-testing");

beforeEach(() => {
  resetTfcStub();
  nudged.length = 0;
});

describe("the hub's Terraform job as a change set (AFK-906)", () => {
  it("reads the job's AFK-CHANGES line, names only, and puts any update to the cluster on the card", () => {
    const log = [
      "afk-terraform job: mode=save commit=abc deploy/terraform tree=def",
      "Plan: 1 to add, 1 to change, 0 to destroy.",
      `AFK-CHANGES: ${JSON.stringify([
        { address: "module.aks.azurerm_kubernetes_cluster.this", type: "azurerm_kubernetes_cluster", actions: ["update"], changed: ["tags"] },
        { address: "azurerm_dns_a_record.join", type: "azurerm_dns_a_record", actions: ["create"], changed: ["name", "records"] },
        { address: "module.door.time_static.secret_minted", type: "time_static", actions: ["delete", "create"], changed: ["triggers"] },
        { address: "data.azurerm_client_config.me", type: "azurerm_client_config", actions: ["read"], changed: [] },
      ])}`,
    ].join("\n");
    expect(jobPlanItems(log, "deploy/terraform (afk-devsquad)")).toEqual([
      {
        adapter: "terraform",
        what: "module.aks.azurerm_kubernetes_cluster.this",
        where: "deploy/terraform (afk-devsquad)",
        from: "exists",
        to: "update",
        destructive: true,
        detail: ["changes tags", "an update to the cluster can roll every node: the user's"],
      },
      { adapter: "terraform", what: "azurerm_dns_a_record.join", where: "deploy/terraform (afk-devsquad)", from: null, to: "create" },
      { adapter: "terraform", what: "module.door.time_static.secret_minted", where: "deploy/terraform (afk-devsquad)", from: "exists", to: "replace", destructive: true, detail: ["changes triggers"] },
    ]);
    expect(() => jobPlanItems("REFUSED: this plan destroys …", "x")).toThrow(/no AFK-CHANGES line/);
  });

  it("marks a node pool's update that rotates it destructive, as 43c51a8's VM size change did, and leaves a count-only change alone (AFK-1055)", () => {
    const changes = [
      { address: 'azurerm_kubernetes_cluster_node_pool.cell["devsquad"]', type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["temporary_name_for_rotation", "vm_size"] },
      { address: "azurerm_kubernetes_cluster_node_pool.spot_soak", type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["max_count", "min_count", "node_count"] },
      { address: 'azurerm_kubernetes_cluster_node_pool.cell["acme"]', type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["orchestrator_version", "tags"] },
      { address: "azurerm_kubernetes_cluster_node_pool.quiet", type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: [] },
      { address: "ovh_cloud_project_kube_nodepool.cell", type: "ovh_cloud_project_kube_nodepool", actions: ["update"], changed: ["template"] },
    ];
    const items = jobPlanItems(`AFK-CHANGES: ${JSON.stringify(changes)}\n`, "deploy/terraform (afk-devsquad)");
    expect(items.map((i) => [i.what, i.destructive ?? false])).toEqual([
      ['azurerm_kubernetes_cluster_node_pool.cell["devsquad"]', true],
      ["azurerm_kubernetes_cluster_node_pool.spot_soak", false],
      ['azurerm_kubernetes_cluster_node_pool.cell["acme"]', true],
      ["azurerm_kubernetes_cluster_node_pool.quiet", true],
      ["ovh_cloud_project_kube_nodepool.cell", true],
    ]);
    expect(items[0].detail).toEqual([
      "changes temporary_name_for_rotation, vm_size",
      "an update to the pool's temporary_name_for_rotation, vm_size can roll its nodes: the user's",
    ]);
  });

  it("shows a recomputed attribute as recomputed rather than changed, and judges it as possibly changing (AFK-1075)", () => {
    const changes = [
      { address: "module.hub.azurerm_kubernetes_cluster.this", type: "azurerm_kubernetes_cluster", actions: ["update"], changed: ["kube_config", "network_profile"], recomputed: ["kube_config"] },
      { address: "module.door.azuread_application.sign_in", type: "azuread_application", actions: ["update"], changed: ["owners"], recomputed: ["owners"] },
      { address: "azurerm_kubernetes_cluster_node_pool.spot_soak", type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["node_count", "vm_size"], recomputed: ["vm_size"] },
      { address: "module.door.azurerm_dns_a_record.zot[0]", type: "azurerm_dns_a_record", actions: ["create"], changed: ["records"], recomputed: ["fqdn", "id"] },
    ];
    const items = jobPlanItems(`AFK-CHANGES: ${JSON.stringify(changes)}\n`, "terraform (afk-devsquad)");
    expect(items.map((i) => [i.what, i.destructive ?? false, i.detail])).toEqual([
      [
        "module.hub.azurerm_kubernetes_cluster.this",
        true,
        ["changes network_profile", "recomputes kube_config, known only after apply", "an update to the cluster can roll every node: the user's"],
      ],
      ["module.door.azuread_application.sign_in", false, ["recomputes owners, known only after apply"]],
      [
        "azurerm_kubernetes_cluster_node_pool.spot_soak",
        true,
        ["changes node_count", "recomputes vm_size, known only after apply", "an update to the pool's vm_size can roll its nodes: the user's"],
      ],
      ["module.door.azurerm_dns_a_record.zot[0]", false, undefined],
    ]);
  });

  it("lists only the cluster for a plan that changes only the cluster, as AFK-1000's SNAT change now plans (AFK-1075)", () => {
    // Before AFK-1075 the door's depends_on on module.hub deferred its client
    // config, so this plan also listed the sign-in app and its service
    // principal, each as changing owners, api, app_role, password and more.
    const changes = [
      { address: "module.hub.azurerm_kubernetes_cluster.this", type: "azurerm_kubernetes_cluster", actions: ["update"], changed: ["network_profile"], recomputed: [] },
    ];
    expect(jobPlanItems(`AFK-CHANGES: ${JSON.stringify(changes)}\n`, "terraform (afk-devsquad)").map((i) => [i.what, i.detail])).toEqual([
      ["module.hub.azurerm_kubernetes_cluster.this", ["changes network_profile", "an update to the cluster can roll every node: the user's"]],
    ]);
  });

  it("puts a change to how many nodes an always-on pool runs on the card, and lets a burst pool's maximum move alone (AFK-1961), though never a new burst pool (AFK-2007)", () => {
    const changes = [
      { address: "ovh_cloud_project_kube_nodepool.system", type: "ovh_cloud_project_kube_nodepool", actions: ["update"], changed: ["desired_nodes", "max_nodes", "min_nodes"], burst: false },
      { address: "azurerm_kubernetes_cluster_node_pool.environments[0]", type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["max_count"], burst: false },
      { address: "azurerm_kubernetes_cluster_node_pool.steady", type: "azurerm_kubernetes_cluster_node_pool", actions: ["create"], changed: ["max_count", "vm_size"], burst: false },
      { address: "azurerm_kubernetes_cluster_node_pool.environments[0]", type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["tags"], burst: false },
      { address: 'azurerm_kubernetes_cluster_node_pool.cell["devsquad"]', type: "azurerm_kubernetes_cluster_node_pool", actions: ["update"], changed: ["max_count"], burst: true },
      { address: "ovh_cloud_project_kube_nodepool.cell", type: "ovh_cloud_project_kube_nodepool", actions: ["update"], changed: ["max_nodes"], burst: true },
      { address: 'azurerm_kubernetes_cluster_node_pool.cell["acme"]', type: "azurerm_kubernetes_cluster_node_pool", actions: ["create"], changed: ["max_count", "vm_size"], burst: true },
      { address: "ovh_cloud_project_kube_nodepool.cell", type: "ovh_cloud_project_kube_nodepool", actions: ["update"], changed: ["max_nodes", "min_nodes"], burst: true },
      { address: "azurerm_dns_a_record.join", type: "azurerm_dns_a_record", actions: ["update"], changed: ["records"], burst: false },
    ];
    const items = jobPlanItems(`AFK-CHANGES: ${JSON.stringify(changes)}\n`, "terraform (afk-devsquad)");
    expect(items.map((i) => [i.what, i.destructive ?? false, i.detail?.at(-1)])).toEqual([
      ["ovh_cloud_project_kube_nodepool.system", true, "an always-on pool's desired_nodes, max_nodes, min_nodes is spend: the user's"],
      ["azurerm_kubernetes_cluster_node_pool.environments[0]", true, "an always-on pool's max_count is spend: the user's"],
      ["azurerm_kubernetes_cluster_node_pool.steady", true, "a new always-on pool is spend: the user's"],
      ["azurerm_kubernetes_cluster_node_pool.environments[0]", false, "changes tags"],
      ['azurerm_kubernetes_cluster_node_pool.cell["devsquad"]', false, "changes max_count"],
      ["ovh_cloud_project_kube_nodepool.cell", false, "changes max_nodes"],
      ['azurerm_kubernetes_cluster_node_pool.cell["acme"]', true, "a new burst pool is the user's: the change set doesn't show what it rests at"],
      ["ovh_cloud_project_kube_nodepool.cell", true, "a burst pool moves only its max_nodes without the user; its min_nodes is the user's"],
      ["azurerm_dns_a_record.join", false, "changes records"],
    ]);
  });

  it("reads an EKS plan as an AKS one: a burst node group's maximum moves alone, a new group and a cluster's version are the user's (AFK-2145)", () => {
    const burst = 'module.hub.module.cluster.aws_eks_node_group.burst["cell"]';
    const changes = [
      { address: burst, type: "aws_eks_node_group", actions: ["update"], changed: ["scaling_config.max_size"], burst: true, pools: ["hub-cell"] },
      { address: burst, type: "aws_eks_node_group", actions: ["update"], changed: ["scaling_config.max_size", "scaling_config.min_size"], burst: true, pools: ["hub-cell"] },
      { address: 'module.hub.module.cluster.aws_eks_node_group.burst["build"]', type: "aws_eks_node_group", actions: ["create"], changed: ["node_group_name", "scaling_config"], burst: true, pools: ["hub-build"] },
      { address: 'module.hub.module.cluster.aws_eks_node_group.always_on["system"]', type: "aws_eks_node_group", actions: ["update"], changed: ["scaling_config.max_size"], burst: false, pools: ["hub-system"] },
      { address: 'module.hub.module.cluster.aws_eks_node_group.always_on["system"]', type: "aws_eks_node_group", actions: ["update"], changed: ["tags", "tags_all"], burst: false, pools: ["hub-system"] },
      { address: burst, type: "aws_eks_node_group", actions: ["update"], changed: ["instance_types"], burst: true, pools: ["hub-cell"] },
      // A scaling_config the entrypoint couldn't split, as an unknown one, fails closed.
      { address: burst, type: "aws_eks_node_group", actions: ["update"], changed: ["scaling_config"], recomputed: ["scaling_config"], burst: true, pools: ["hub-cell"] },
      { address: "module.hub.module.cluster.aws_eks_cluster.this", type: "aws_eks_cluster", actions: ["update"], changed: ["version"] },
    ];
    const log = `AFK-CHANGES: ${JSON.stringify(changes)}\n`;
    expect(jobPlanItems(log, "terraform (afk-devsquad)").map((i) => [i.what, i.destructive ?? false, i.detail?.at(-1)])).toEqual([
      [burst, false, "changes scaling_config.max_size"],
      [burst, true, "a burst pool moves only its scaling_config.max_size without the user; its scaling_config.min_size is the user's"],
      ['module.hub.module.cluster.aws_eks_node_group.burst["build"]', true, "a new burst pool is the user's: the change set doesn't show what it rests at"],
      ['module.hub.module.cluster.aws_eks_node_group.always_on["system"]', true, "an always-on pool's scaling_config.max_size is spend: the user's"],
      ['module.hub.module.cluster.aws_eks_node_group.always_on["system"]', false, "changes tags, tags_all"],
      [burst, true, "an update to the pool's instance_types can roll its nodes: the user's"],
      [burst, true, "a burst pool moves only its scaling_config.max_size without the user; its scaling_config is the user's"],
      ["module.hub.module.cluster.aws_eks_cluster.this", true, "an update to the cluster can roll every node: the user's"],
    ]);
  });

  it("reads a line from an entrypoint before AFK-1961, with no burst, as it did", () => {
    const changes = [
      { address: "ovh_cloud_project_kube_nodepool.system", type: "ovh_cloud_project_kube_nodepool", actions: ["update"], changed: ["desired_nodes", "max_nodes", "min_nodes"] },
      { address: "azurerm_kubernetes_cluster_node_pool.steady", type: "azurerm_kubernetes_cluster_node_pool", actions: ["create"], changed: ["max_count"] },
    ];
    const items = jobPlanItems(`AFK-CHANGES: ${JSON.stringify(changes)}\n`, "terraform (afk-devsquad)");
    expect(items.map((i) => [i.what, i.destructive ?? false])).toEqual([
      ["ovh_cloud_project_kube_nodepool.system", false],
      ["azurerm_kubernetes_cluster_node_pool.steady", false],
    ]);
  });

  it("marks an in-place update to a client's OVH cluster destructive too, and leaves its pools' resizing alone (AFK-813)", () => {
    const changes = [
      { address: "ovh_cloud_project_kube.cell", type: "ovh_cloud_project_kube", actions: ["update"], changed: ["version"] },
      { address: "ovh_cloud_project_kube_nodepool.cell", type: "ovh_cloud_project_kube_nodepool", actions: ["update"], changed: ["max_nodes"] },
    ];
    const items = jobPlanItems(`AFK-CHANGES: ${JSON.stringify(changes)}\n`, "deploy/cells/acme/terraform (afk-devsquad)");
    expect(items.map((i) => [i.what, i.destructive ?? false])).toEqual([
      ["ovh_cloud_project_kube.cell", true],
      ["ovh_cloud_project_kube_nodepool.cell", false],
    ]);
  });
  it("puts every azapi change on the card, whatever its action or what it patches, and says what transit encryption does (AFK-2168)", () => {
    const why = "an azapi patch reaches Azure past what the change set shows: the user's";
    const transit = "it changes the AKS cluster's network profile: Cilium restarts on every node, and Advanced Container Networking bills each node per hour";
    const changes = [
      { address: "module.hub.azapi_update_resource.transit_encryption[0]", type: "azapi_update_resource", actions: ["create"], changed: ["body", "resource_id", "type"] },
      { address: "module.hub.azapi_update_resource.transit_encryption[0]", type: "azapi_update_resource", actions: ["update"], changed: ["body"] },
      { address: "azapi_resource.later", type: "azapi_resource", actions: ["update"], changed: ["body", "output"], recomputed: ["output"] },
      { address: "module.hub.azapi_update_resource.transit_encryption[0]", type: "azapi_update_resource", actions: ["delete"], changed: [] },
      { address: "azurerm_dns_zone.this", type: "azurerm_dns_zone", actions: ["update"], changed: ["tags"] },
    ];
    const items = jobPlanItems(`AFK-CHANGES: ${JSON.stringify(changes)}\n`, "terraform (afk-devsquad)");
    expect(items.map((i) => [i.what, i.to, i.destructive ?? false, i.detail])).toEqual([
      ["module.hub.azapi_update_resource.transit_encryption[0]", "create", true, [why, transit]],
      ["module.hub.azapi_update_resource.transit_encryption[0]", "update", true, ["changes body", why, transit]],
      ["azapi_resource.later", "update", true, ["changes body", "recomputes output, known only after apply", why]],
      ["module.hub.azapi_update_resource.transit_encryption[0]", null, true, [why, transit]],
      ["azurerm_dns_zone.this", "update", false, ["changes tags"]],
    ]);
  });
});

describe("a delivery to a terraform-job target (AFK-906)", () => {
  /**
   * A kubectl that plays the cluster, as files under `state`: each Job's mode
   * (`job-<name>`), state (`status-<name>`: `running:<reads left>`,
   * succeeded or failed), target and delivery label, its log, and the saved
   * plan's Secret. `perContext` keeps each context's cluster under a
   * directory of its own, and writes each Job made, by context and mode, to
   * `order` across them; a context holding `slow` applies only once the test removes it,
   * and one holding `moved` plans another change.
   * A Job's start time reads the test's clock, which `pnpm test:moved-clock`
   * moves ahead of the script's `date` (AFK-9371).
   */
  function fakeKubectl(state: string, perContext = false): string {
    mkdirSync(state, { recursive: true });
    const shiftS = Math.round((Date.now() - (performance.timeOrigin + performance.now())) / 1000);
    const bin = path.join(state, "kubectl");
    writeFileSync(
      bin,
      `#!/bin/sh
S="${state}"
echo "$*" >> "$S/calls"
while [ "$1" = --context ] || [ "$1" = --kubeconfig ]; do ${perContext ? '[ "$1" = --context ] && S="$S/$2" && mkdir -p "$S"; ' : ""}shift 2; done
case "$1 $2 $3" in
  "create -f -"*) in=$(cat); printf '%s\n' "$in" >> "$S/manifests"; name=$(printf '%s' "$in" | sed -n 's/^{"apiVersion":"batch\\/v1","kind":"Job","metadata":{"name":"\\(tf-[^"]*\\)".*/\\1/p')
    if [ -n "$name" ]; then
      printf '%s' "$in" | sed -n 's/.*{"name":"MODE","value":"\\([a-z-]*\\)"}.*/\\1/p' > "$S/job-$name"
      printf '%s' "$in" | sed -n 's/.*{"name":"AFK_TARGET","value":"\\([^"]*\\)"}.*/\\1/p' > "$S/target-$name"
      printf '%s' "$in" | sed -n 's/.*"afk.dev\\/delivery":"\\([^"]*\\)".*/\\1/p' > "$S/delivery-$name"
      # A save the pinned list refuses fails, as the executor exits 7 (AFK-7276).
      if [ -f "$S/mismatch" ] && [ "$(cat "$S/job-$name")" = save ]; then echo failed > "$S/status-$name"; else echo succeeded > "$S/status-$name"; fi
      ${perContext ? `echo "\${S##*/} $(cat "$S/job-$name")" >> "${state}/order"` : ""}
    fi; exit 0 ;;
esac
if [ "$1" = -n ]; then shift 2; fi
case "$1 $2" in
  "get job") [ -f "$S/job-$3" ] || { echo "Error from server (NotFound): jobs.batch \\"$3\\" not found" >&2; exit 1; }
    # A Job started a moment ago: a fixed time puts it past its deadline once that has gone by (AFK-1999).
    d=$(cat "$S/delivery-$3" 2>/dev/null); st=$(cat "$S/status-$3"); t=$(( $(date -u +%s) + ${shiftS} )); at=$(date -u -d "@$t" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$t" +%Y-%m-%dT%H:%M:%SZ)
    case "$st" in
      succeeded) echo "1//$at/$d" ;;
      failed) echo "/1/$at/$d" ;;
      running:0) echo "//$at/$d"; echo succeeded > "$S/status-$3" ;;
      running:*) echo "//$at/$d"; echo "running:$(( \${st#running:} - 1 ))" > "$S/status-$3" ;;
    esac; exit 0 ;;
  "get jobs") if [ "$4" = afk.dev/mode=save ]; then printf '{"items":['; grep '{"name":"MODE","value":"save"}' "$S/manifests" | paste -sd, -; printf ']}'
    else printf '{"items":['; sep=""
      for f in "$S"/job-*; do [ -f "$f" ] && [ "$(cat "$f")" = apply-saved ] || continue; n=\${f##*/job-}
        case "$(cat "$S/status-$n")" in running:*) st='{"active":1}' ;; failed) st='{"failed":1}' ;; *) st='{"succeeded":1}' ;; esac
        printf '%s{"metadata":{"name":"%s"},"spec":{"template":{"spec":{"containers":[{"env":[{"name":"AFK_TARGET","value":"%s"}]}]}}},"status":%s}' "$sep" "$n" "$(cat "$S/target-$n")" "$st"; sep=,
      done; printf ']}'; fi; exit 0 ;;
  "get secret") [ -f "$S/saved" ] ;;
  "get configmap") exit 1 ;;
  "delete secret") rm -f "$S/saved"; echo "$*" >> "$S/deleted" ;;
  "logs job/"*) n=\${2#job/}; mode=$(cat "$S/job-$n")
    case "$mode" in
      apply-saved) if [ "$(cat "$S/status-$n")" = failed ]; then echo "Error: local-exec provisioner error"; exit 0; fi
        while [ -f "$S/slow" ]; do sleep 0.05; done
        [ -f "$S/saved" ] || exit 1; touch "$S/applied"; echo "Apply complete! Resources: 0 added, 1 changed, 0 destroyed."
        echo 'AFK-OUTPUTS: [{"name":"zone_name","value":"hub.example.com"},{"name":"admin_key","sensitive":true}]' ;;
      *) if [ -f "$S/applied" ]; then echo 'AFK-CHANGES: []'; elif [ -f "$S/moved" ]; then
           echo 'AFK-CHANGES: [{"address":"module.aks.azurerm_kubernetes_cluster.this","type":"azurerm_kubernetes_cluster","actions":["update"],"changed":["node_count"]}]'; else
           echo 'AFK-CHANGES: [{"address":"module.aks.azurerm_kubernetes_cluster.this","type":"azurerm_kubernetes_cluster","actions":["update"],"changed":["sku_tier"]}]'; fi
         if [ "$mode" = save ] && [ -f "$S/expected" ]; then cat "$S/expected"; fi
         if [ "$mode" = save ] && [ ! -f "$S/mismatch" ]; then touch "$S/saved"; fi ;;
    esac ;;
  *) exit 0 ;;
esac
`,
      { mode: 0o755 },
    );
    return bin;
  }

  it("saves the plan on evaluate, puts a cluster update on the card, applies exactly the saved plan and finds no drift", async () => {
    const p = await db.createProduct(`hub ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "afk");
    mkdirSync(repo.localPath, { recursive: true });
    initRepo(repo.localPath);
    commit(repo.localPath, "deploy/terraform/main.tf", "# the hub\n", "hub root");
    const sha = commit(repo.localPath, "deploy/terraform/job/spec.json", '{ "credential": { "kind": "azure-workload-identity" }, "protect": ["azurerm_kubernetes_cluster"] }\n', "job");
    const product = (await db.getProduct(p.id))!;
    await mirror(bareRepoPath(product.slug, "afk"), repo.localPath);
    const spec: TerraformJobTargetSpec = { kind: "terraform-job", repo: "afk", directory: "deploy/terraform", context: "afk-devsquad", namespace: "afk-terraform", credential: null, health: null };
    await db.putDeliveryTarget(product.id, "hub-infra", spec);
    const state = path.join(sandbox.home, `kube-${product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state));
    try {
      const world2 = policy("deliver: hub-infra by do, ops_manager, ask-destructive");
      const d = await evaluateDelivery(product, "hub-infra", "main", DO, world2);
      expect(d.version).toBe(sha);
      expect(d.changes).toMatchObject([{ what: "module.aks.azurerm_kubernetes_cluster.this", to: "update", destructive: true }]);
      expect(d.pins.plan).toMatch(/^tf-plan-/);
      // The executor has no direct apply to refuse, so no marker is left (AFK-2093).
      expect(readFileSync(path.join(state, "manifests"), "utf8")).not.toMatch(/afk-delivered/);

      const cards: unknown[] = [];
      const out = await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "the cluster's tier" }, DO, async (card) => (cards.push(card), { approved: true }), { world: world2 });
      expect(out.state).toBe("delivered");
      expect(cards).toHaveLength(1);
      expect(out.delivery.output).toContain("a fresh plan changes nothing");
      const calls = execFileSync("cat", [path.join(state, "calls")], { cwd: state }).toString();
      // The confirming call's look planned without saving; execute applied the saved plan, then deleted it.
      expect(calls).toMatch(/create -f -[\s\S]*create -f -[\s\S]*create -f -/);
      // Nothing it calls lists Secrets, or patches what it made (AFK-1938's deliverer holds neither).
      expect(calls).not.toMatch(/get secrets?( |$)(?!tf-plan-)|-l afk\.dev\/saved-plan|apply -f/m);
      expect(execFileSync("cat", [path.join(state, "deleted")], { cwd: state }).toString()).toContain(d.pins.plan);
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);

  it("holds the saved plan to the target's pinned list: a mismatch fails before any card, naming the lines; a match's card says so (AFK-7276)", async () => {
    const p = await db.createProduct(`hub ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "afk");
    mkdirSync(repo.localPath, { recursive: true });
    initRepo(repo.localPath);
    commit(repo.localPath, "deploy/terraform/main.tf", "# the hub\n", "hub root");
    commit(repo.localPath, "deploy/terraform/expected-changes", "update module.aks.azurerm_kubernetes_cluster.this\n", "pin");
    commit(repo.localPath, "deploy/terraform/job/spec.json", '{ "credential": { "kind": "azure-workload-identity" } }\n', "job");
    const product = (await db.getProduct(p.id))!;
    await mirror(bareRepoPath(product.slug, "afk"), repo.localPath);
    const spec: TerraformJobTargetSpec = { kind: "terraform-job", repo: "afk", directory: "deploy/terraform", context: "afk-devsquad", namespace: "afk-terraform", credential: null, health: null, expectedChanges: "expected-changes" };
    await db.putDeliveryTarget(product.id, "hub-infra", spec);
    const state = path.join(sandbox.home, `kube-${product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state));
    try {
      const world2 = policy("deliver: hub-infra by do, ops_manager, ask");
      // The plan has a line the file lacks: the save keeps no plan, and the evaluation fails naming it, with no card.
      writeFileSync(path.join(state, "mismatch"), "");
      writeFileSync(path.join(state, "expected"), 'AFK-EXPECTED: {"file":"expected-changes","lines":1,"changes":2,"match":false,"extra":["create azurerm_role_assignment.new"],"missing":[]}\n');
      await expect(evaluateDelivery(product, "hub-infra", "main", DO, world2)).rejects.toThrow(
        /failed \(delivery [^)]+\): the plan at [0-9a-f]{7} doesn't match the 1 change pinned in expected-changes, so nothing was saved or applied:\n {2}\+ create azurerm_role_assignment\.new \(in the plan, not in expected-changes\)$/,
      );
      const [failed] = await db.listDeliveries(product.id, { target: "hub-infra", limit: 1 });
      expect(failed).toMatchObject({ state: "failed", output: expect.stringContaining("✗ the plan at") });
      expect(failed.output).toContain("+ create azurerm_role_assignment.new (in the plan, not in expected-changes)");
      expect(existsSync(path.join(state, "saved"))).toBe(false);
      // The save Job was told the file; the executor's check is what refused.
      expect(readFileSync(path.join(state, "manifests"), "utf8")).toContain('{"name":"AFK_EXPECTED","value":"expected-changes"}');

      // A plan that matches is saved, pinned with the file, and its card says it matches.
      rmSync(path.join(state, "mismatch"));
      writeFileSync(path.join(state, "expected"), 'AFK-EXPECTED: {"file":"expected-changes","lines":1,"changes":1,"match":true}\n');
      const d = await evaluateDelivery(product, "hub-infra", "main", DO, world2);
      expect(d.pins).toMatchObject({ expected: "deploy/terraform/expected-changes", expectedLines: "1" });
      const cards: Record<string, unknown>[] = [];
      const out = await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "the cluster's tier" }, DO, async (card) => (cards.push(card as unknown as Record<string, unknown>), { approved: true }), { world: world2 });
      expect(out.state).toBe("delivered");
      expect(cards[0].pinned).toEqual({ file: "deploy/terraform/expected-changes", lines: 1 });
      // The apply was told the file too, so it holds the saved plan to it again first.
      expect(readFileSync(path.join(state, "manifests"), "utf8").split("\n").filter((l) => l.includes('"value":"apply-saved"') && l.includes('{"name":"AFK_EXPECTED","value":"expected-changes"}'))).toHaveLength(1);

      // A file the target names that isn't at the version plans nothing.
      await db.putDeliveryTarget(product.id, "hub-infra", { ...spec, expectedChanges: "pins/missing" });
      rmSync(path.join(state, "applied"));
      await expect(evaluateDelivery(product, "hub-infra", "main", DO, world2)).rejects.toThrow(/hub-infra holds its plans to deploy\/terraform\/pins\/missing, which isn't at [0-9a-f]{12}: pin it with the commit/);
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);

  /** A hub product whose afk repo holds a root at deploy/terraform, as `hub-infra`, with kubectl playing its cluster. */
  async function hubInfra() {
    const p = await db.createProduct(`hub ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "afk");
    mkdirSync(repo.localPath, { recursive: true });
    initRepo(repo.localPath);
    commit(repo.localPath, "deploy/terraform/main.tf", "# the hub\n", "hub root");
    commit(repo.localPath, "deploy/terraform/job/spec.json", '{ "credential": { "kind": "azure-workload-identity" } }\n', "job");
    const product = (await db.getProduct(p.id))!;
    await mirror(bareRepoPath(product.slug, "afk"), repo.localPath);
    const spec: TerraformJobTargetSpec = { kind: "terraform-job", repo: "afk", directory: "deploy/terraform", context: "afk-devsquad", namespace: "afk-terraform", credential: null, health: null };
    await db.putDeliveryTarget(product.id, "hub-infra", spec);
    const state = path.join(sandbox.home, `kube-${product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state));
    return { product, state };
  }

  /** A Job of the cluster's, as a lifetime before the restart started it. */
  const seedJob = (state: string, name: string, o: { status: string; delivery?: string }) => {
    writeFileSync(path.join(state, `job-${name}`), "apply-saved");
    writeFileSync(path.join(state, `target-${name}`), "hub-infra");
    writeFileSync(path.join(state, `status-${name}`), o.status);
    writeFileSync(path.join(state, `delivery-${name}`), o.delivery ?? "");
  };

  it("resumes a delivery afk restarted during its apply on the resume phase, finding its Job and never starting it again (AFK-2553)", async () => {
    try {
      const { product, state } = await hubInfra();
      const world2 = policy("deliver: hub-infra by do, ops_manager");
      const d = await evaluateDelivery(product, "hub-infra", "main", DO, world2);
      expect(d.pins.plan).toMatch(/^tf-plan-/);
      // The confirmed delivery's apply, started by the lifetime a restart ended: still running.
      await db.updateDelivery(d.id, { state: "running", what: "the cluster's tier", judgement: "accepted", confirmedAt: new Date().toISOString() });
      const applying = applyJobName(d.id);
      expect(applying).toBe(`tf-apply-${d.id.slice(0, 8)}`);
      seedJob(state, applying, { status: "running:1", delivery: d.id });

      // The running delivery holds the target in the store (AFK-2554), so the evaluate phase refuses first.
      await expect(evaluateDelivery(product, "hub-infra", "main", DO, world2)).rejects.toThrow(`hub-infra is held, so nothing is evaluated: a delivery to hub-infra at ${d.version.slice(0, 7)} is running, asked by a do session (delivery ${d.id}). Evaluate again once it ends`);
      // With no row saying so, as where a restart lost it, the adapter still reads the Job in the cluster.
      await db.updateDelivery(d.id, { state: "interrupted" });
      await expect(evaluateDelivery(product, "hub-infra", "main", DO, world2)).rejects.toThrow(`an apply of hub-infra is still running, as Job afk-terraform/${applying}: evaluate again once it ends`);
      await db.updateDelivery(d.id, { state: "running" });
      // Refused before the saved-plan delete, so the running apply's plan stays.
      expect(existsSync(path.join(state, "saved"))).toBe(true);

      // The kill switch is engaged: the resume phase reads it before anything else, and the delivery is interrupted
      // with its Job left alone.
      await db.recordKillSwitchAct({ act: "engage", person: null, personName: "Ada Okafor", why: "a leaked key" });
      try {
        await (await resumeInterruptedDeliveries(world2)).settled;
      } finally {
        await db.recordKillSwitchAct({ act: "release", person: null, personName: "Ada Okafor", why: "test over" });
      }
      expect(await db.getDelivery(d.id)).toMatchObject({ state: "interrupted", output: expect.stringMatching(/wasn't resumed: Resuming a session's delivery is refused while the kill switch is engaged/) });
      expect(readFileSync(path.join(state, `status-${applying}`), "utf8").trim()).toBe("running:1");
      expect(readFileSync(path.join(state, "calls"), "utf8")).not.toMatch(new RegExp(`(get job|logs job/)${applying}`));

      // Released, the next afk resumes it on the resume phase: settles the apply, reads the target, finds the Job.
      await db.updateDelivery(d.id, { state: "running", output: "" });
      await (await resumeInterruptedDeliveries(world2)).settled;
      const done = (await db.getDelivery(d.id))!;
      expect(done.state).toBe("delivered");
      expect(done.judgement).toBe("accepted; resumed after afk restarted during it");
      expect(done.output).toContain(`${applying}, an apply of hub-infra, is still running: waiting for it before reading hub-infra again`);
      expect(done.output).toContain(`${applying}, the apply it started before afk restarted, is over: reading how it ended, never starting it again`);
      expect(done.output).toContain("Apply complete!");
      // The root's outputs (AFK-3632): a sensitive one by name alone.
      expect(done.output).toContain('Outputs:\n  zone_name = "hub.example.com"\n  admin_key: sensitive, not recorded');
      expect(done.output).toContain("a fresh plan changes nothing");
      expect(readFileSync(path.join(state, "manifests"), "utf8")).not.toContain('"value":"apply-saved"');
      expect(readFileSync(path.join(state, "deleted"), "utf8")).toContain(d.pins.plan);
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);

  it("reads an apply that ended before the restart, waits for one the release before named its own way, and fails on one that failed (AFK-2553)", async () => {
    try {
      const { product, state } = await hubInfra();
      const world2 = policy("deliver: hub-infra by do, ops_manager");

      // Its apply ended, and applied, while afk was down; its saved plan is already gone. Nothing is left to change, and
      // the Job's log is still read.
      const ended = await evaluateDelivery(product, "hub-infra", "main", DO, world2);
      await db.updateDelivery(ended.id, { state: "running", what: "the cluster's tier", judgement: "accepted", confirmedAt: new Date().toISOString() });
      seedJob(state, applyJobName(ended.id), { status: "succeeded", delivery: ended.id });
      writeFileSync(path.join(state, "applied"), "");
      rmSync(path.join(state, "saved"));
      await (await resumeInterruptedDeliveries(world2)).settled;
      expect(await db.getDelivery(ended.id)).toMatchObject({ state: "delivered", output: expect.stringContaining("is over: reading how it ended, never starting it again") });

      // An apply the release before started, under its own name, is still running: settle waits for it too.
      rmSync(path.join(state, "applied"));
      const d = await evaluateDelivery(product, "hub-infra", "main", DO, world2);
      await db.updateDelivery(d.id, { state: "running", what: "the cluster's tier", judgement: "accepted", confirmedAt: new Date().toISOString() });
      const old = "tf-apply-saved-abc-20261024115603";
      seedJob(state, old, { status: "running:1" });
      // Its own apply failed before changing anything: the delivery fails with the Job's log, never applying again.
      seedJob(state, applyJobName(d.id), { status: "failed", delivery: d.id });
      await (await resumeInterruptedDeliveries(world2)).settled;
      const failed = (await db.getDelivery(d.id))!;
      expect(failed.output).toContain(`${old}, an apply of hub-infra, is still running: waiting for it`);
      expect(failed).toMatchObject({ state: "failed", output: expect.stringMatching(new RegExp(`✗ job afk-terraform/${applyJobName(d.id)} failed\\nError: local-exec provisioner error$`)) });
      expect(readFileSync(path.join(state, "manifests"), "utf8")).not.toContain('"value":"apply-saved"');
      expect(readFileSync(path.join(state, "deleted"), "utf8")).toContain(d.pins.plan);
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);

  it("applies a terraform-apply call's plan, which has no delivery, as a Job of its own name (AFK-2553)", async () => {
    try {
      const { product, state } = await hubInfra();
      const d = await evaluateDelivery(product, "hub-infra", "main", DO, policy("deliver: hub-infra by do"));
      const log: string[] = [];
      const target = (await db.getDeliveryTarget(product.id, "hub-infra"))!;
      await terraformJobTarget.execute(await contextFor(product, target, d.version, log), { items: d.changes, pins: d.pins });
      expect(log.join("\n")).toMatch(new RegExp(`tf-apply-saved-${d.version.slice(0, 12)}-\\d{14}: apply-saved of deploy/terraform`));
      expect(log.join("\n")).toContain("Apply complete!");
      expect(readFileSync(path.join(state, "deleted"), "utf8")).toContain(d.pins.plan);
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);

  it("never takes another delivery's Job for its own, though their ids share eight characters (AFK-2553)", async () => {
    try {
      const { product, state } = await hubInfra();
      const world2 = policy("deliver: hub-infra by do, ops_manager");
      const d = await evaluateDelivery(product, "hub-infra", "main", DO, world2);
      const other = `${d.id.slice(0, 8)}-0000-0000-0000-000000000000`;
      seedJob(state, applyJobName(d.id), { status: "succeeded", delivery: other });
      const out = await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "the cluster's tier" }, DO, undefined, { world: world2 });
      expect(out.state).toBe("failed");
      expect(out.delivery.output).toContain(`job afk-terraform/${applyJobName(d.id)} is delivery ${other}'s, not this one's (${d.id})`);
      expect(readFileSync(path.join(state, "manifests"), "utf8")).not.toContain('"value":"apply-saved"');
      // Its saved plan goes all the same.
      expect(readFileSync(path.join(state, "deleted"), "utf8")).toContain(d.pins.plan);
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);

  it("supersedes an earlier evaluation's saved plan by its name, found through the save Job that made it (AFK-1938)", async () => {
    const p = await db.createProduct(`hub ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "afk");
    mkdirSync(repo.localPath, { recursive: true });
    initRepo(repo.localPath);
    commit(repo.localPath, "deploy/terraform/main.tf", "# the hub\n", "hub root");
    commit(repo.localPath, "deploy/terraform/job/spec.json", '{ "credential": { "kind": "azure-workload-identity" }, "protect": [] }\n', "job");
    const product = (await db.getProduct(p.id))!;
    await mirror(bareRepoPath(product.slug, "afk"), repo.localPath);
    const spec: TerraformJobTargetSpec = { kind: "terraform-job", repo: "afk", directory: "deploy/terraform", context: "afk-devsquad", namespace: "afk-terraform", credential: null, health: null };
    await db.putDeliveryTarget(product.id, "hub-infra", spec);
    const state = path.join(sandbox.home, `kube-${product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state));
    try {
      const world2 = policy("deliver: hub-infra by do, ops_manager, ask-destructive");
      const first = await evaluateDelivery(product, "hub-infra", "main", DO, world2);
      // A plan's name carries the second, so the second evaluation reads a clock moved on past it, from whatever Date stands.
      vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
      vi.setSystemTime(Date.now() + 1100);
      const second = await evaluateDelivery(product, "hub-infra", "main", DO, world2).finally(() => vi.useRealTimers());
      expect(second.pins.plan).not.toBe(first.pins.plan);
      const deleted = readFileSync(path.join(state, "deleted"), "utf8");
      expect(deleted).toContain(first.pins.plan);
      expect(deleted).not.toContain(second.pins.plan);
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);

  /**
   * Two roots whose jobs run in contexts of their own, ctx-a and ctx-b, and
   * whose `cluster` names one cluster they both change (AFK-2419).
   */
  async function oneCluster() {
    const p = await db.createProduct(`cluster ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "afk");
    mkdirSync(repo.localPath, { recursive: true });
    initRepo(repo.localPath);
    commit(repo.localPath, "deploy/terraform/main.tf", "# the hub\n", "hub root");
    commit(repo.localPath, "deploy/terraform/job/spec.json", '{ "credential": { "kind": "azure-workload-identity" }, "protect": [] }\n', "job");
    const product = (await db.getProduct(p.id))!;
    await mirror(bareRepoPath(product.slug, "afk"), repo.localPath);
    const spec = (context: string): TerraformJobTargetSpec => ({ kind: "terraform-job", repo: "afk", directory: "deploy/terraform", context, namespace: "afk-terraform", credential: null, health: null, cluster: "afk-devsquad" });
    await db.putDeliveryTarget(product.id, "infra-a", spec("ctx-a"));
    await db.putDeliveryTarget(product.id, "infra-b", spec("ctx-b"));
    const state = path.join(sandbox.home, `kube-${product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, true));
    const order = () => readFileSync(path.join(state, "order"), "utf8").trim().split("\n");
    return { product, state, order, world2: policy("deliver: infra-a by do, ops_manager\ndeliver: infra-b by do, ops_manager") };
  }

  it("runs two targets in one cluster one after the other, the second reading as in line behind the first meanwhile (AFK-2419)", async () => {
    const w = await oneCluster();
    try {
      const a = await evaluateDelivery(w.product, "infra-a", "main", DO, w.world2);
      const b = await evaluateDelivery(w.product, "infra-b", "main", OPS, w.world2);
      writeFileSync(path.join(w.state, "ctx-a", "slow"), "");
      const first = confirmDelivery(w.product, a.id, { changeSet: a.changeText, what: "a" }, DO, undefined, { world: w.world2 });
      while ((await db.getDelivery(a.id))!.state !== "running") await new Promise((r) => setTimeout(r, 20));
      const second = confirmDelivery(w.product, b.id, { changeSet: b.changeText, what: "b" }, OPS, undefined, { world: w.world2 });
      // Confirmed together, the second waits evaluated, saying what it waits behind, while the first's apply is held open.
      for (let i = 0; i < 1500 && !confirmingNow(b.id)?.step.startsWith("in line behind"); i++) await new Promise((r) => setTimeout(r, 20));
      expect(confirmingNow(b.id)?.step).toBe(`in line behind the delivery to infra-a at ${a.version.slice(0, 7)} in cluster afk-devsquad`);
      expect((await db.getDelivery(b.id))!.state).toBe("evaluated");
      expect((await db.getDelivery(a.id))!.state).toBe("running");
      rmSync(path.join(w.state, "ctx-a", "slow"));
      const [x, y] = await Promise.all([first, second]);
      expect([x.state, y.state]).toEqual(["delivered", "delivered"]);
      // Past the two evaluations' saves, every Job of the second, its confirming look included, is made only once the first's are done.
      const jobs = w.order();
      expect(jobs.slice(0, 2)).toEqual(["ctx-a save", "ctx-b save"]);
      expect(jobs.slice(2)).toEqual(["ctx-a plan", "ctx-a apply-saved", "ctx-a plan", "ctx-b plan", "ctx-b apply-saved", "ctx-b plan"]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);

  it("leaves a confirming call evaluated while a card on a mate in its cluster stands, at the call and at its turn, and goes once it is spent (AFK-2419)", async () => {
    const w = await oneCluster();
    try {
      const a = await evaluateDelivery(w.product, "infra-a", "main", OPS, w.world2);
      const b = await evaluateDelivery(w.product, "infra-b", "main", DO, w.world2);
      const q = await db.deferQuestion({
        productId: w.product.id,
        todoId: null,
        sessionId: OPS.sessionId,
        question: `Deliver ${a.version.slice(0, 7)} to infra-a`,
        options: [{ label: "Accept" }, { label: "Decline" }],
        card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: w.product.name, target: "infra-a", version: a.version, changeSet: a.changeText, what: "a" } },
      });
      const held = await confirmDelivery(w.product, b.id, { changeSet: b.changeText, what: "b" }, DO, undefined, { world: w.world2 });
      expect(held).toMatchObject({ state: "held", note: expect.stringContaining(`waits on the user's card, and anything applied to infra-b now would move the cluster under it (delivery ${a.id}). Confirm it again`) });
      expect((await db.getDelivery(b.id))!.state).toBe("evaluated");
      expect(existsSync(path.join(w.state, "order")) ? w.order().filter((j) => j.startsWith("ctx-b ") && j !== "ctx-b save") : []).toEqual([]);
      // A person's own press goes over it.
      const person = await confirmDelivery(w.product, b.id, { changeSet: b.changeText, what: "b" }, { sessionId: null, job: null, person: "Ada Okafor" }, async () => ({ approved: true }), { world: policy("deliver: infra-b by do, ops_manager, ask") });
      expect(person.state).toBe("delivered");
      // Spent, the card holds nothing, and the mate's identical call goes.
      await db.answerDeferredQuestion(q.id, ["Accept"], null);
      expect(await db.claimDeferredCard(q.id, "holder")).toBe(true);
      await db.spendDeferredClaim(q.id, "holder", async () => null);
      const b2 = await evaluateDelivery(w.product, "infra-b", "main", DO, w.world2);
      expect((await confirmDelivery(w.product, b2.id, { changeSet: b2.changeText, what: "b" }, DO, undefined, { world: w.world2 })).state).toBe("delivered");
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);

  it("ends an accepted item's confirming call drifted, evaluated afresh and applying nothing, where a mate moved what its plan reads (AFK-15276)", async () => {
    const w = await oneCluster();
    try {
      const a = await evaluateDelivery(w.product, "infra-a", "main", OPS, w.world2);
      expect(a.changeText).toContain("sku_tier");
      const q = await db.deferQuestion({
        productId: w.product.id,
        todoId: null,
        sessionId: OPS.sessionId,
        question: `Deliver ${a.version.slice(0, 7)} to infra-a`,
        options: [{ label: "Accept" }, { label: "Decline" }],
        card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: w.product.name, target: "infra-a", version: a.version, changeSet: a.changeText, what: "a" } },
      });
      // As a helm mate's delivery made while the item waited can leave it: the root's plan now reads the cluster otherwise.
      writeFileSync(path.join(w.state, "ctx-a", "moved"), "");
      await db.answerDeferredQuestion(q.id, ["Accept"], null);
      const out = await confirmDelivery(w.product, a.id, { changeSet: a.changeText, what: "a" }, OPS, async () => ({ approved: true }), { world: w.world2 });
      expect(out.state).toBe("drifted");
      expect(out.delivery).toMatchObject({ id: a.id, state: "superseded", judgement: expect.stringContaining("the target moved after it was evaluated") });
      const fresh = (out as { fresh: { id: string; state: string; changeText: string } }).fresh;
      expect(fresh).toMatchObject({ state: "evaluated", changeText: expect.stringContaining("node_count") });
      expect(fresh.id).not.toBe(a.id);
      // Its evaluation's save, the turn's plan and the fresh evaluation's save: no apply was ever made.
      expect(w.order()).toEqual(["ctx-a save", "ctx-a plan", "ctx-a save"]);
      expect(existsSync(path.join(w.state, "ctx-a", "applied"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);

  it("holds a session's call on a mate in its cluster while a live card waits off the queue, and lets it go once the card is answered (AFK-7403)", async () => {
    const w = await oneCluster();
    try {
      const world2 = policy("deliver: infra-a by do, ops_manager, ask\ndeliver: infra-b by do, ops_manager");
      const a = await evaluateDelivery(w.product, "infra-a", "main", OPS, world2);
      const b = await evaluateDelivery(w.product, "infra-b", "main", DO, world2);
      const live = parkingCard();
      const waiting = confirmDelivery(w.product, a.id, { changeSet: a.changeText, what: "a" }, OPS, live.approve, { world: world2 });
      await until(live.parked);
      const held = await confirmDelivery(w.product, b.id, { changeSet: b.changeText, what: "b" }, DO, undefined, { world: world2 });
      expect(held).toMatchObject({ state: "held", note: expect.stringContaining(`waits on the user's card, live in its asker's conversation, and anything applied to infra-b now would move the cluster under it (delivery ${a.id})`) });
      expect((await db.getDelivery(b.id))!.state).toBe("evaluated");
      live.answer({ approved: true });
      expect((await waiting).state).toBe("delivered");
      expect((await confirmDelivery(w.product, b.id, { changeSet: b.changeText, what: "b" }, DO, undefined, { world: world2 })).state).toBe("delivered");
    } finally {
      vi.unstubAllEnvs();
    }
  }, GIT_HEAVY_BOUND);
});

describe("the saved plans an evaluation supersedes (AFK-1938)", () => {
  it("are the plans the namespace's save Jobs named, each once, and nothing that isn't a plan's name", async () => {
    const { savedPlanNames } = await import("./terraform-job");
    const job = (env: { name: string; value?: string }[]) => ({ spec: { template: { spec: { containers: [{ env }] } } } });
    const jobs = {
      items: [
        job([{ name: "MODE", value: "save" }, { name: "AFK_PLAN_SECRET", value: "tf-plan-0123456789ab-20261024150000" }]),
        job([{ name: "AFK_PLAN_SECRET", value: "tf-plan-0123456789ab-20261024150000" }]),
        job([{ name: "AFK_PLAN_SECRET", value: "tf-plan-none" }]),
        job([{ name: "AFK_PLAN_SECRET", value: "ovh-key" }]),
        job([{ name: "AFK_PLAN_SECRET", value: "tf-plan-fedcba987654-20261024160000" }]),
        {},
      ],
    };
    expect(savedPlanNames(JSON.stringify(jobs))).toEqual(["tf-plan-0123456789ab-20261024150000", "tf-plan-fedcba987654-20261024160000"]);
    expect(savedPlanNames("{}")).toEqual([]);
    expect(savedPlanNames("")).toEqual([]);
  });
});
