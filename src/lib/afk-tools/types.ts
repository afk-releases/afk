import type { z } from "zod";
import type { AfkToolName, DeclaredToolArg } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";

/** A call's arguments, as a declared tool takes them. */
export type ToolArgs = Record<string, string | number | boolean>;

/** Where one of afk's tools runs at a step: the step's target where it needs one, and the cluster and credential it reaches with. */
export interface AfkPlace {
  step: string;
  /** The kubectl context and namespace, for a tool on a `kubernetes` step. */
  context: string | null;
  namespace: string | null;
  /** The credential it runs as, a reference: a kubeconfig, a Terraform Cloud token, a signing key. Null: afk's own access. */
  credential: string | null;
}

/** One call of one of afk's tools, as it runs. */
export interface AfkRun<C> {
  product: Product;
  config: C;
  place: AfkPlace;
  /** The step's delivery target, where it is one. */
  target: DeliveryTarget | null;
  args: ToolArgs;
  /** Whether the step is one only the ops manager may deliver to (prd). */
  opsOnly: boolean;
  /** This call's own record, which reads as running while it runs. */
  callId?: string;
}

/** How a call of one of afk's tools came out. */
export interface AfkResult {
  /** 0 where it did what it says; the record reads anything else as failed. */
  code: number;
  /** What the record keeps, and what the caller is shown. */
  out: string;
  /** What only the caller gets, never recorded: a minted token. */
  reply?: Record<string, unknown>;
}

/**
 * What a tool's steps must be:
 * - `kubernetes`: a `kubernetes` delivery target, reached as AFK-991's tools are;
 * - `terraform`: a `terraform` (Terraform Cloud) or `terraform-job` target;
 * - `tfc`: a `terraform` target only;
 * - `anywhere`: any step name, a target or not (a token minted, a registry pruned).
 */
export type Needs = "kubernetes" | "terraform" | "tfc" | "anywhere";

/**
 * What a step's credential may be:
 * - `scoped`: AFK-991's rule, a scoped credential unless the step's own target runs on afk's own access;
 * - `required`: always named (a signing key);
 * - `own`: never named, and only where the step runs on afk's own access (afk's Zot, the shared BuildKit).
 */
export type CredentialRule = "scoped" | "required" | "own";

export interface AfkTool<C = Record<string, unknown>> {
  name: AfkToolName;
  /** What it does, as the card and set_tool's description say it. */
  summary: string;
  config: z.ZodType<C>;
  needs: Needs;
  credential: CredentialRule;
  /**
   * A `kubernetes` tool that may also sit on a `helm` step (AFK-5517): one
   * whose declaration names the workload's namespace and a credential of its
   * own, never null and never the step's deliverer, as rollout-restart on
   * stg-hub for the soak's restarts.
   */
  helm?: true;
  /** The arguments it takes, which its config may shape (rollout-restart's workloads). */
  args(config: C): Record<string, DeclaredToolArg>;
  /** Why this config can't stand at this place, or null. */
  check?(config: C, place: AfkPlace): string | null;
  /** The config as the card says it. */
  describe(config: C): string[];
  run(r: AfkRun<C>): Promise<AfkResult>;
}

/** An argument of one of afk's tools. */
export function arg(type: DeclaredToolArg["type"], description: string, more: Partial<DeclaredToolArg> = {}): DeclaredToolArg {
  return { type, description, required: false, ask: false, pattern: null, values: null, flag: null, ...more };
}

/** Whether a stand-in (`stub://…`) may be reached: on the integration tier and in the suite only. */
export function standInsAllowed(): boolean {
  return process.env.AFK_TIER === "1" || !!process.env.VITEST;
}
