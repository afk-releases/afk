import { mintArgocdToken } from "./argocd-token";
import { takeBaseBackup } from "./base-backup";
import type { AfkToolName, AfkToolSpec, DeclaredToolArg, DeclaredToolStep } from "../domain/declared-tools";
import type { DeliveryTarget } from "../domain/releases";
import { dbQuery } from "./db-query";
import { dnsCheck } from "./dns";
import { pruneBuildkit, restoreDrill, rolloutRestart } from "./kube";
import { restartPgReplica } from "./pg-replica";
import { remakePgSlot } from "./pg-slot";
import { pruneRegistry } from "./registry";
import { terraformApply, terraformPlan } from "./terraform";
import { terraformThrowaway } from "./throwaway";
import { mintAscToken, mintGraphToken } from "./tokens";
import type { AfkPlace, AfkTool } from "./types";

/**
 * afk's own tools (AFK-1001, T9 of AFK-988's plan), by name: code of afk's
 * that a product declares on its steps exactly as it declares one of its
 * own (AFK-991), on the user's card, with per-step jobs, and every call
 * recorded. The tool fixes its arguments; the declaration's config is what
 * the card shows; each step names the credential it runs as.
 */
export const AFK_TOOL_IMPLS: Record<AfkToolName, AfkTool<never>> = {
  "terraform-plan": terraformPlan,
  "terraform-apply": terraformApply,
  "restore-drill": restoreDrill,
  "prune-registry": pruneRegistry,
  "prune-buildkit": pruneBuildkit,
  "mint-asc-token": mintAscToken,
  "mint-graph-token": mintGraphToken,
  "mint-argocd-token": mintArgocdToken,
  "db-query": dbQuery,
  "dns-check": dnsCheck,
  "rollout-restart": rolloutRestart,
  "terraform-throwaway": terraformThrowaway,
  "take-base-backup": takeBaseBackup,
  "restart-pg-replica": restartPgReplica,
  "remake-pg-slot": remakePgSlot,
} as unknown as Record<AfkToolName, AfkTool<never>>;

export function afkTool(name: AfkToolName): AfkTool<unknown> {
  return AFK_TOOL_IMPLS[name] as unknown as AfkTool<unknown>;
}

/** The declaration's config as its tool reads it (defaults filled), or why it doesn't fit. */
export function parseConfig(spec: AfkToolSpec): { config: unknown } | string {
  const parsed = afkTool(spec.afk).config.safeParse(spec.config ?? {});
  if (!parsed.success) return `${spec.afk}'s config doesn't fit: ${parsed.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`).join("; ")}`;
  return { config: parsed.data };
}

/** The arguments one of afk's tools takes, as its config shapes them. */
export function afkArgs(spec: AfkToolSpec): Record<string, DeclaredToolArg> {
  const parsed = parseConfig(spec);
  return typeof parsed === "string" ? {} : afkTool(spec.afk).args(parsed.config);
}

/** The step's target as a tool reads it. */
export type StepTarget = Pick<DeliveryTarget, "name" | "spec"> | null;

/** Where one of afk's tools runs at `step`, or why it can't run there. */
export function afkPlaceAt(spec: AfkToolSpec, s: DeclaredToolStep, target: StepTarget): AfkPlace | string {
  const t = afkTool(spec.afk);
  const step = s.step;
  const ownAccess = (credential: string | null | undefined) => credential === null;
  if (t.needs === "anywhere") {
    if (t.credential === "required" && !s.credential) return `${spec.afk} on ${step} names the credential it signs with: a delivery secret`;
    if (t.credential === "own" && s.credential !== null) return `${spec.afk} runs on afk's own access, so its step names no credential`;
    return { step, context: s.context, namespace: s.namespace, credential: s.credential };
  }
  if (!target) return `the step ${step} is no delivery target of this product, and ${spec.afk} runs on one`;
  if (t.needs === "kubernetes" && t.helm && target.spec.kind === "helm") {
    // A helm step's own credential installs everything there, so a tool names a narrower one.
    if (!s.namespace) return `the step ${step} is a helm target, so ${spec.afk} names the namespace of its workloads there`;
    if (!s.credential) return `the step ${step} is a helm target, so ${spec.afk} names a credential of its own there, scoped to what it does; only a kubernetes step afk reaches on its own access runs a tool unscoped`;
    if (s.credential === target.spec.credential) return `${spec.afk} on ${step} names the credential the step is delivered with; it names one scoped to what it does`;
    return { step, context: s.context ?? target.spec.context, namespace: s.namespace, credential: s.credential };
  }
  if (t.needs === "kubernetes") {
    if (target.spec.kind !== "kubernetes") return `the step ${step} is a ${target.spec.kind} target, and ${spec.afk} runs on a kubernetes one`;
    const own = target.spec.sync.by === "afk" ? target.spec.sync : null;
    const context = s.context ?? own?.context ?? null;
    const namespace = s.namespace ?? own?.namespace ?? null;
    if (!context || !namespace) return `the step ${step} is synced by ArgoCD, so the declaration names its context and namespace there`;
    const stepOwn = !!own && ownAccess(own.credential);
    if (t.credential === "own" && (s.credential !== null || !stepOwn)) {
      return `${spec.afk} runs only where afk reaches the step on its own access (afk's hub, a fixture), since what it acts on is shared: ${step} is not such a step, or names a credential`;
    }
    if (s.credential === null && !stepOwn) {
      return `the step ${step}'s own target names a credential of its own, so a tool there names a scoped one too; only a step afk reaches on its own access (a fixture's, afk's own hub) runs a tool unscoped`;
    }
    return { step, context, namespace, credential: s.credential };
  }
  // Terraform.
  if (target.spec.kind === "terraform") {
    if (!s.credential) return `the step ${step} is on Terraform Cloud, so ${spec.afk} names a token of its own there, scoped to that product's workspaces; the organisation's token is never a tool's`;
    return { step, context: null, namespace: null, credential: s.credential };
  }
  if (target.spec.kind === "terraform-job" && t.needs === "terraform") {
    if (s.credential === null && target.spec.credential !== null) return `the step ${step}'s own target names a credential of its own, so ${spec.afk} names a scoped one too`;
    return { step, context: target.spec.context, namespace: target.spec.namespace, credential: s.credential };
  }
  return `the step ${step} is a ${target.spec.kind} target, and ${spec.afk} runs on ${t.needs === "tfc" ? "a Terraform Cloud (terraform)" : "a terraform or terraform-job"} one`;
}

/** Why one of afk's tools can't be declared as written, or null. */
export function afkProblem(spec: AfkToolSpec, targets: Map<string, StepTarget>): string | null {
  const parsed = parseConfig(spec);
  if (typeof parsed === "string") return parsed;
  const t = afkTool(spec.afk);
  for (const s of spec.steps) {
    const place = afkPlaceAt(spec, s, targets.get(s.step) ?? null);
    if (typeof place === "string") return place;
    const why = t.check?.(parsed.config, place);
    if (why) return why;
  }
  return null;
}

/** The declaration as the card says it: what it does and its config. */
export function describeAfk(spec: AfkToolSpec): string[] {
  const parsed = parseConfig(spec);
  const t = afkTool(spec.afk);
  return [`afk's ${spec.afk}: ${t.summary}`, ...(typeof parsed === "string" ? [`can't run: ${parsed}`] : t.describe(parsed.config))];
}

export type { AfkPlace, AfkResult, AfkRun, AfkTool, ToolArgs } from "./types";
