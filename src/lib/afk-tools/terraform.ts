import { z } from "zod";
import { lastDelivered } from "../store/bound/deliveries";
import type { ChangeItem } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { contextFor, endContext, resolveVersion } from "../delivery/context";
import { kubeAs, run, tool } from "../delivery/exec";
import { discardRun, planOnly, terraformTarget } from "../delivery/terraform";
import { terraformJobTarget } from "../delivery/terraform-job";
import { bareRepoPath } from "../git-remote";
import { holds } from "../target-holds";
import { arg, type AfkResult, type AfkRun, type AfkTool } from "./types";
import { MAIN_WORD, mainRefOf } from "../main-ref";

/**
 * Terraform plan and apply (AFK-1001), on a `terraform` (Terraform Cloud)
 * or `terraform-job` step, as the step's own tool credential, never the
 * target's: plan and apply are separate declarations, and on one step they
 * name different credentials (AFK-1001's split roles).
 *
 * - **Plan** is a plan of a commit on main, by default the one the step last
 *   received by delivery: a plan-only run on Terraform Cloud, which can never
 *   be applied; on a job, the job's `plan` mode, which saves nothing.
 * - **Apply** re-applies exactly the commit the step's last delivery took
 *   there, repairing drift, never another commit: a version reaches the step
 *   only by delivery. A plan that deletes, replaces or rolls nodes (an
 *   update to a cluster or a node pool, AFK-953's guard after delivery
 *   4175a339) waits on the `destroy` argument, which asks the user.
 */

/** Resource types whose in-place update rolls every node of a pool. */
const ROLLS_NODES = /^(azurerm_kubernetes_cluster|azurerm_kubernetes_cluster_node_pool|google_container_cluster|google_container_node_pool|aws_eks_cluster|aws_eks_node_group|ovh_cloud_project_kube|ovh_cloud_project_kube_nodepool)$/;

const typeOf = (address: string) => address.replace(/\[[^\]]*\]/g, "").split(".").at(-2) ?? "";

/** The changes `destroy` must cover: a delete, a replace, or an update that rolls nodes. */
export function heavyChanges(items: ChangeItem[]): ChangeItem[] {
  return items.filter((i) => i.adapter === "terraform" && (i.destructive || i.to === "replace" || (ROLLS_NODES.test(typeOf(i.what)) && (i.to ?? "").includes("update"))));
}

/** The change set as the record says it: one line each, names and actions, never a value. */
export function changeLines(items: ChangeItem[]): string[] {
  if (!items.length) return ["no changes"];
  return items.map((i) => `${i.to === null ? "delete" : i.from === null ? "create" : (i.to ?? "change")} ${i.what}${i.destructive ? " (destructive)" : ""}${ROLLS_NODES.test(typeOf(i.what)) && (i.to ?? "").includes("update") ? " (rolls nodes)" : ""}${i.detail?.length ? `: ${i.detail.join("; ")}` : ""}`);
}

/** The step's target as the tool runs it: its own credential swapped for the tool's. */
function asTool(target: DeliveryTarget, credential: string | null): DeliveryTarget {
  if (target.spec.kind !== "terraform" && target.spec.kind !== "terraform-job") throw new Error(`${target.name} is not a Terraform step`);
  if (target.spec.kind === "terraform" && !credential) throw new Error(`${target.name} is on Terraform Cloud, so its tool names a token of its own`);
  return { ...target, spec: { ...target.spec, credential: credential as string } } as DeliveryTarget;
}

async function onMain(product: Product, target: DeliveryTarget, version: string): Promise<boolean> {
  const repo = target.spec.kind === "terraform" || target.spec.kind === "terraform-job" ? target.spec.repo : "";
  const git = bareRepoPath(product.slug, repo);
  const main = await mainRefOf(git);
  if (!main) return false;
  const r = await run(tool("git"), ["merge-base", "--is-ancestor", version, main], { cwd: git });
  return r.ok;
}

const where = (t: DeliveryTarget) =>
  t.spec.kind === "terraform" ? `${t.spec.organization}/${t.spec.workspace}` : t.spec.kind === "terraform-job" ? `${t.spec.directory} by its job in ${t.spec.context}/${t.spec.namespace}` : t.name;

export const terraformPlan: AfkTool<Record<string, never>> = {
  name: "terraform-plan",
  summary: "Plans the step's Terraform at a commit on main (by default the one its last delivery took there) and hands back the change set: a plan-only run, never applied.",
  config: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
  needs: "terraform",
  credential: "scoped",
  args: () => ({
    version: arg("string", "A commit on main to plan, or main; the step's delivered version unless named", { pattern: "[0-9a-f]{7,40}|main" }),
  }),
  describe: () => ["plans the step's root at a commit on main, as a plan only: Terraform Cloud's plan-only run, or the job's plan mode"],
  async run(r: AfkRun<Record<string, never>>): Promise<AfkResult> {
    const target = asTool(r.target!, r.place.credential);
    const delivered = await lastDelivered(r.product.id, target.name);
    const ref = typeof r.args.version === "string" ? r.args.version : (delivered?.version ?? MAIN_WORD);
    const version = await resolveVersion(r.product, target, ref);
    if (!(await onMain(r.product, target, version))) return { code: 1, out: `${version.slice(0, 12)} is not on main, and only a commit on main is planned (a plan runs its code with the step's credential)` };
    const log: string[] = [];
    const ctx = await contextFor(r.product, target, version, log);
    const items = (await (target.spec.kind === "terraform" ? planOnly(ctx) : terraformJobTarget.evaluate(ctx, {})).finally(() => endContext(ctx))).items;
    return {
      code: 0,
      out: [`a plan of ${version.slice(0, 12)}${delivered?.version === version ? " (the delivered version)" : ""} on ${target.name}, ${where(target)}, never applied:`, ...changeLines(items)].join("\n"),
    };
  },
};

export const terraformApply: AfkTool<Record<string, never>> = {
  name: "terraform-apply",
  summary: "Re-applies exactly the commit the step's last delivery took there, repairing drift: never another commit. A plan that deletes, replaces or rolls nodes waits on destroy, which asks the user.",
  config: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
  needs: "terraform",
  credential: "scoped",
  args: () => ({
    destroy: arg("boolean", "Apply even where the plan deletes, replaces or rolls a node pool", { ask: true }),
  }),
  describe: () => ["re-applies the step's delivered version only; a delete, a replace or a node pool's roll waits on destroy, which asks you"],
  async run(r: AfkRun<Record<string, never>>): Promise<AfkResult> {
    const target = asTool(r.target!, r.place.credential);
    // Nothing is applied beside a delivery or another call on the step, nor over a standing evaluation, whose saved plan
    // a terraform-job evaluate below would delete (`target-holds.ts`, AFK-2554).
    const held = (await holds(r.product, target.name, { exceptToolCall: r.callId })).find((h) => h.why === "delivery" || h.why === "tool" || h.why === "card" || h.why === "evaluation");
    if (held) return { code: 1, out: `${target.name} is held, so nothing is applied: ${held.says}. Call again once it ends` };
    const delivered = await lastDelivered(r.product.id, target.name);
    if (!delivered) return { code: 1, out: `${target.name} has received no delivery, so there is no version to re-apply: deliver it` };
    const log: string[] = [];
    const ctx = await contextFor(r.product, target, delivered.version, log);
    try {
      const adapter = target.spec.kind === "terraform" ? terraformTarget : terraformJobTarget;
      const judged = await adapter.evaluate(ctx);
      const head = `a re-apply of the delivered ${delivered.version.slice(0, 12)} on ${target.name}, ${where(target)}:`;
      const drop = async () => {
        if (target.spec.kind === "terraform" && judged.pins.run) await discardRun(ctx, judged.pins.run);
        if (target.spec.kind === "terraform-job" && judged.pins.plan) {
          const spec = target.spec;
          await kubeAs(spec, (k) => k(["-n", spec.namespace, "delete", "secret", judged.pins.plan, "--ignore-not-found"]));
        }
      };
      if (judged.items.length === 0) {
        await drop();
        return { code: 0, out: [head, "no changes: nothing applied"].join("\n") };
      }
      const heavy = heavyChanges(judged.items);
      if (heavy.length && r.args.destroy !== true) {
        await drop();
        return {
          code: 2,
          out: [head, ...changeLines(judged.items), `nothing applied: it deletes, replaces or rolls ${heavy.map((i) => i.what).join(", ")}. Call again with destroy: true, which asks the user.`].join("\n"),
        };
      }
      await adapter.execute(ctx, judged);
      await adapter.verify(ctx, judged);
      return { code: 0, out: [head, ...changeLines(judged.items), ...log.slice(-20)].join("\n") };
    } finally {
      await endContext(ctx);
    }
  },
};
