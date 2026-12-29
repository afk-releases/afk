/**
 * What the cell agent asks Kubernetes to run, and what a pod may reach
 * through it (AFK-1004, ADR 0081): each client's namespaces, quotas and
 * network policies; a check's pod; a toolchain build's pod; a session's pod,
 * Sandbox, warm pool and claim; an environment's namespace and its
 * deployer's reach; and which requests the agent forwards from a pod to the
 * hub. Moved out of `agent.mts`, which holds the agent's own running, so a
 * change to these fences is a change to this file, which afk's
 * `.afk/guardrails.yaml` holds for the Security lead's verdict. Pure: it builds
 * manifests and answers questions, and calls nothing.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import type { Config } from "./agent.mts";
// The hub's declarations of what it sends (AFK-1096): erased by node's type
// stripping, so the chart's files still run on their own.
import type {
  CellAction,
  CellClient,
  CellPodContainer,
  CellPodState,
  CellClusterNode,
  CellTasks,
  CheckArgs,
  CheckFetch,
  CheckHandBack,
  CheckKeep,
  CheckOutputs,
  CheckPodService,
  CheckPressure,
  CheckStep,
  CheckWarm,
  ClickOpRunArgs,
  DeliveryBuildArgs,
  EnvironmentTrouble,
  PressureDelta,
  PressureSet,
  RunGateway,
  SessionArgs,
  SidecarArgs,
  ToolchainBuildArgs,
  WarmOrder,
} from "../src/lib/cells/types.ts";
import type { CELL_HEADER as HUB_CELL_HEADER } from "../src/lib/sign-in.ts";
import type { POD } from "../src/lib/cells/pod-boot.ts";
import type { ENVIRONMENT_NAME as HUB_ENVIRONMENT_NAME, PRODUCT_SLUG as HUB_PRODUCT_SLUG } from "../src/lib/cells/names.ts";
import type { METER_DIR as HUB_METER_DIR, SERVICE_PREFIX as HUB_SERVICE_PREFIX } from "../src/lib/pod-peaks.ts";
import type { DISK_CLAIM_ENV as HUB_DISK_CLAIM_ENV } from "../src/lib/pod-disk.ts";
import type { SIDECAR_FLOOR as HUB_SIDECAR_FLOOR } from "../src/lib/cells/toolchains.ts";
import type { HANDS_BACK_DIR as HUB_HANDS_BACK_DIR, HANDS_BACK_ENV as HUB_HANDS_BACK_ENV } from "../src/lib/hand-back.ts";
import type { COMPOSED_DIR as HUB_COMPOSED_DIR, KIT_DIR as HUB_KIT_DIR, RECORD_DIR as HUB_RECORD_DIR, REPORT_DIR as HUB_REPORT_DIR } from "../src/lib/check-place/shared.ts";
import type { RECORDING_MAX_BYTES as HUB_RECORDING_MAX_BYTES } from "../src/lib/cells/recording.ts";
import type { PTY_DIR as HUB_PTY_DIR, WEBHOOKS_ALIAS as HUB_WEBHOOKS_ALIAS } from "../src/lib/journey-surfaces.ts";
import type {
  HELD_MARK as HUB_HELD_MARK,
  HAND_BACK_MAX_FILE_BYTES as HUB_HAND_BACK_MAX_FILE_BYTES,
  HAND_BACK_MAX_UNPACKED_BYTES as HUB_HAND_BACK_MAX_UNPACKED_BYTES,
  HAND_BACK_TOO_LARGE as HUB_HAND_BACK_TOO_LARGE,
  HAND_BACK_MAX_POSTED_BYTES as HUB_HAND_BACK_MAX_POSTED_BYTES,
  REPORT_PACKED_MAX_BYTES as HUB_REPORT_PACKED_MAX_BYTES,
} from "../src/lib/cells/checks.ts";
import type { REPORT_MAX_BYTES as HUB_REPORT_MAX_BYTES } from "../src/lib/test-report.ts";
export type { CellClient, CheckArgs, CheckHandBack, CheckPodService, CheckStep, DeliveryBuildArgs, RunGateway, SessionArgs, SidecarArgs, ToolchainBuildArgs, WarmOrder };

/** A session's args as its Sandbox is made from them: the hub's. */
export type SandboxArgs = SessionArgs;
import { GATEWAY, slugOf } from "./gateway.mts";
// ---------------------------------------------------------------------------
// What a client gets in a cell.

export const CELL_LABEL = "afk.dev-squad.com/cell";
export const CLIENT_LABEL = "afk.dev-squad.com/client";
export const PURPOSE_LABEL = "afk.dev-squad.com/purpose";
/** When the hub last gave a client this cell (AFK-3227), on each of its namespaces: a release no newer is ignored. */
export const SERVED_SINCE = "afk.dev-squad.com/served-since";
/**
 * On a pod in an environment's namespace that its environment fences itself
 * (AFK-1570): the cell's own policy there leaves it out, and it reaches only
 * what the environment's own policies name, nothing where they name nothing
 * (`networkPolicies`). A slim cell's session pods carry it.
 */
export const FENCE_LABEL = "afk.dev-squad.com/fence";

export type Purpose = "workloads" | "delivery" | "checks" | "sessions" | "builds";
export const PURPOSES: Purpose[] = ["workloads", "delivery", "checks", "sessions", "builds"];

// ---------------------------------------------------------------------------
// Where a client's pods run (AFK-814, AFK-1290). A cell's client side is two
// pools, each tainted and labelled as the cell's, so the always-on nodes hold
// only the cell's own parts: its pool (`pool`), which scales with Dos,
// checks and builds, and, where the chart names one, its steady pool
// (`steadyPool`), always on, for what pace never holds: environments, warm
// pods and the conversations it has room for. A cell that names no steady
// pool places everything on its pool, as before.

/** A pool, as the chart names it: the node labels it selects and its NoSchedule taint's toleration. */
export interface Placement {
  nodeSelector: Record<string, string>;
  toleration: { key: string; value: string; spot?: boolean } | null;
}

/**
 * A cell's check pods' own pool (AFK-4739): its taint and label, as a
 * Placement's, and the architecture of its nodes, which a check's pod there
 * is pinned to, so what setup made there is kept apart from what it made on
 * the cell's pool.
 */
export interface ChecksPool extends Placement {
  toleration: { key: string; value: string; spot?: boolean };
  arch: string;
}

/**
 * Whether the cell's sessions and checks share one pool (AFK-5532): where
 * it runs sessions and its `checks.pool` names the taint its `pool` does. A session then packs onto nodes that hold sessions, a check takes a
 * class that evicts nobody until it has waited, and a journey's replay runs
 * on the environments' pool. Anywhere else everything is as before.
 */
export function sharedPool(cfg: Pick<Config, "toleration" | "checksPool" | "sessions">): boolean {
  const t = cfg.toleration;
  const c = cfg.checksPool?.toleration;
  return !!cfg.sessions && !!t && !!c && t.key === c.key && t.value === c.value;
}

/**
 * Whether the cell's sessions have a fixed room (AFK-14623): it runs
 * sessions, keeps a reserve beside them, and sizes no pool, so its pool adds
 * no node, as the local sample's one node and a VM's. The fence makes the
 * check class there too, as the chart's `afk-cell.fixedRoom` reads the same
 * values, so a lander's check beside its Dos waits for one to free room
 * rather than evict it.
 */
export function fixedRoom(cfg: Pick<Config, "sessions" | "pools">): boolean {
  return !!cfg.sessions && !cfg.pools && cfg.sessions.reserveBytes > 0;
}

/**
 * Whether the fence makes the fixed-room check class (AFK-14862): where the
 * cell's sessions have a fixed room and share their pool with no checks
 * pool, as the chart's `afk-cell.fixedCheckClass` reads the same values.
 */
export function fixedCheckRoom(cfg: Pick<Config, "sessions" | "pools" | "toleration" | "checksPool">): boolean {
  return fixedRoom(cfg) && !sharedPool(cfg);
}

/** A pod spec's nodeSelector and tolerations for a pool, to spread into it. */
export function placementSpec(p: Placement): { nodeSelector?: Record<string, string>; tolerations?: Record<string, string>[] } {
  return {
    ...(Object.keys(p.nodeSelector).length ? { nodeSelector: p.nodeSelector } : {}),
    ...(p.toleration ? { tolerations: tolerationsOf(p) } : {}),
  };
}

function tolerationsOf(p: Placement): Record<string, string>[] {
  if (!p.toleration) return [];
  return [
    { key: p.toleration.key, operator: "Equal", value: p.toleration.value, effect: "NoSchedule" },
    // An AKS Spot pool's nodes carry AKS's own Spot taint as well (AFK-1210).
    ...(p.toleration.spot ? [{ key: "kubernetes.azure.com/scalesetpriority", operator: "Equal", value: "spot", effect: "NoSchedule" }] : []),
  ];
}

/** The cell's pool, where its Dos, checks and builds run. */
export function burstPool(cfg: Pick<Config, "nodeSelector" | "toleration">): Placement {
  return { nodeSelector: cfg.nodeSelector, toleration: cfg.toleration };
}

/** The cell's steady pool, where it names one; else its pool. */
export function steadyPool(cfg: Pick<Config, "nodeSelector" | "toleration" | "steady">): Placement {
  return cfg.steady ?? burstPool(cfg);
}

/**
 * Where a pod in one of the cell's client namespaces belongs: an
 * environment's on the environments' own pool where the chart names one
 * (AFK-1210), else on the steady pool; every other on the cell's pool. Null
 * outside the cell's client namespaces.
 */
export function placementFor(cfg: Pick<Config, "cell" | "nodeSelector" | "toleration" | "steady" | "environmentsPool">, nsLabels: Record<string, string>): Placement | null {
  if (nsLabels[CELL_LABEL] !== cfg.cell || !(CLIENT_LABEL in nsLabels)) return null;
  if (nsLabels[PURPOSE_LABEL] === "environment") return cfg.environmentsPool ?? steadyPool(cfg);
  return burstPool(cfg);
}

/**
 * The fence's placing webhook (AFK-1290), where the cluster serves no
 * MutatingAdmissionPolicy (`pool.placeByPolicy: false`, OVH's MKS): the
 * JSONPatch that puts a pod made in a client namespace on its pool, whoever
 * makes it (a chart, an environment's manifests, CNPG, a virtual cluster's
 * syncer, agent-sandbox), exactly as the policies do. A pod that already
 * tolerates one of the cell's pools was placed by whoever made it (the
 * agent's own pods are), and is left alone. A nodeSelector key the pod
 * already names is never overridden, so a RuntimeClass's scheduling (Kata's,
 * AFK-1135) stands.
 */
export function placementPatch(
  cfg: Pick<Config, "cell" | "nodeSelector" | "toleration" | "steady" | "environmentsPool" | "checksPool" | "evals">,
  pod: Record<string, any>,
  nsLabels: Record<string, string>,
): Record<string, unknown>[] {
  const p = placementFor(cfg, nsLabels);
  if (!p?.toleration) return [];
  const spec = pod?.spec ?? {};
  // A check's pod the agent put on the check pods' own pool (AFK-4739) is placed too, in a checks namespace alone.
  const checks = nsLabels[PURPOSE_LABEL] === "checks" ? cfg.checksPool?.toleration.key : undefined;
  // And an eval's pod the agent put on the eval pool (AFK-4320), in a sessions namespace alone.
  const evals = nsLabels[PURPOSE_LABEL] === "sessions" ? cfg.evals?.pool.toleration?.key : undefined;
  const keys = new Set([cfg.toleration?.key, cfg.steady?.toleration?.key, cfg.environmentsPool?.toleration?.key, checks, evals].filter(Boolean));
  const tolerations = (spec.tolerations ?? []) as { key?: string }[];
  if (tolerations.some((t) => t.key && keys.has(t.key))) return [];
  const ops: Record<string, unknown>[] = [];
  const add = tolerationsOf(p);
  if (Array.isArray(spec.tolerations)) for (const t of add) ops.push({ op: "add", path: "/spec/tolerations/-", value: t });
  else ops.push({ op: "add", path: "/spec/tolerations", value: add });
  // The labels the pool selects, where the chart names them; else its taint's key and value, as the policy builds it.
  const selector = Object.keys(p.nodeSelector).length > 0 ? p.nodeSelector : { [p.toleration.key]: p.toleration.value };
  const named = (spec.nodeSelector ?? {}) as Record<string, string>;
  const missing = Object.entries(selector).filter(([k]) => !(k in named));
  if (spec.nodeSelector && typeof spec.nodeSelector === "object") {
    for (const [k, v] of missing) ops.push({ op: "add", path: `/spec/nodeSelector/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`, value: v });
  } else if (missing.length > 0) ops.push({ op: "add", path: "/spec/nodeSelector", value: Object.fromEntries(missing) });
  return ops;
}

/**
 * Whether a client's pod must pull an image `Always` (AFK-6331): every image
 * but those open to all, so a node never starts another client's image from
 * its cache without Zot checking the pod's own pull secret. Open: under afk/,
 * mirror/ or release/ on the cell's Zot; on a registry it mirrors; or a bare
 * Docker Hub name that isn't an image ID. Compared in lower case with :443
 * taken off its host, exactly as the fence's products-pull policy
 * (`afk-cell.openImage` in the chart) compares it.
 */
export function pullsAlways(cfg: Pick<Config, "zotHost" | "mirrors">, image: string): boolean {
  const r = image.toLowerCase().replaceAll(":443/", "/");
  const zot = cfg.zotHost.toLowerCase();
  if ([`${zot}/afk/`, `${zot}/mirror/`, `${zot}/release/`].some((p) => r.startsWith(p))) return false;
  const mirrors = [...cfg.mirrors, "index.docker.io", "registry-1.docker.io"];
  if (r.split("@")[0].includes("/")) {
    const first = r.split("/")[0];
    return !((first.includes(".") || first.includes(":") || first === "localhost") ? mirrors.includes(first) : mirrors.includes("docker.io"));
  }
  const name = r.split("@")[0].split(":")[0];
  return !(mirrors.includes("docker.io") && name !== "sha256" && !/^[0-9a-f]{12,}$/.test(name));
}

/**
 * The JSONPatch that has a pod made in a client namespace pull `Always` each
 * image `pullsAlways` names, whatever the pod says: its containers, init
 * containers and image volumes as it is made, and an ephemeral container as
 * it is added (`old`, the pod before, names those it had).
 */
export function pullPolicyPatch(cfg: Pick<Config, "zotHost" | "mirrors">, pod: Record<string, any>, old: Record<string, any> | null = null): Record<string, unknown>[] {
  const spec = pod?.spec ?? {};
  const ops: Record<string, unknown>[] = [];
  const had = new Set(((old?.spec?.ephemeralContainers ?? []) as { name?: string }[]).map((c) => c.name));
  const lists: [string, boolean][] = old ? [["ephemeralContainers", true]] : [["containers", false], ["initContainers", false], ["ephemeralContainers", true]];
  for (const [key, added] of lists) {
    ((spec[key] ?? []) as { name?: string; image?: string }[]).forEach((c, i) => {
      if (added && had.has(c.name)) return;
      if (pullsAlways(cfg, String(c.image ?? ""))) ops.push({ op: "add", path: `/spec/${key}/${i}/imagePullPolicy`, value: "Always" });
    });
  }
  if (!old) {
    ((spec.volumes ?? []) as { image?: { reference?: string } }[]).forEach((v, i) => {
      if (v.image && pullsAlways(cfg, String(v.image.reference ?? ""))) ops.push({ op: "add", path: `/spec/volumes/${i}/image/pullPolicy`, value: "Always" });
    });
  }
  return ops;
}

/**
 * The webhook's answer to an AdmissionReview: allowed, with the placing
 * patch where the pod needs one, `pullPolicyPatch` (AFK-6331) as it is made
 * or an ephemeral container added, and, in a Do's own environment, the cell's
 * resolver (`environmentDnsPatch`, AFK-1622). A pod there is refused while
 * the agent has no address for that resolver, as the fence's policy refuses
 * it without the resolver's Service. An environment's pod goes in the
 * standing class (`standingPatch`, AFK-6952) where `standing` names it.
 */
export function placementReview(
  cfg: Pick<Config, "cell" | "nodeSelector" | "toleration" | "steady" | "environmentsPool" | "checksPool" | "evals" | "zotHost" | "mirrors">,
  review: Record<string, any>,
  nsLabels: Record<string, string>,
  o: { envResolver?: string | null; standing?: string | null } = {},
): Record<string, unknown> {
  const req = review?.request ?? {};
  const isPod = podRequest(req, "CREATE");
  const fencedEnv = isPod && environmentDnsHeld(cfg, nsLabels);
  if (fencedEnv && !o.envResolver) {
    return admissionAnswer(req, { allowed: false, status: { code: 403, message: "the cell's resolver for Dos' environments has no address yet" } });
  }
  const client = clientNamespaced(cfg, nsLabels);
  const patch = isPod ? createPatch(cfg, req, nsLabels, { client, envResolver: fencedEnv ? o.envResolver! : null, standing: o.standing }) : addingPatch(cfg, req, client);
  return admissionAnswer(req, { allowed: true, ...jsonPatch(patch) });
}

/** Whether a namespace is one of a client's in this cell, by its labels. */
function clientNamespaced(cfg: Pick<Config, "cell">, nsLabels: Record<string, string>): boolean {
  return nsLabels[CELL_LABEL] === cfg.cell && CLIENT_LABEL in nsLabels;
}

function jsonPatch(patch: Record<string, unknown>[]): Record<string, string> {
  return patch.length > 0 ? { patchType: "JSONPatch", patch: Buffer.from(JSON.stringify(patch)).toString("base64") } : {};
}

/** Whether an admission request is of a core Pod, by its operation. */
function podRequest(req: Record<string, any>, operation: string): boolean {
  return req.kind?.kind === "Pod" && (req.kind?.group ?? "") === "" && req.operation === operation;
}

function admissionAnswer(req: Record<string, any>, response: Record<string, unknown>): Record<string, unknown> {
  return { apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview", response: { uid: String(req.uid ?? ""), ...response } };
}

/** A pod made: placed, its pulls set where it is a client's, its resolver where it is in a Do's environment, and its class where it stands. */
function createPatch(
  cfg: Parameters<typeof placementReview>[0],
  req: Record<string, any>,
  nsLabels: Record<string, string>,
  o: { client: boolean; envResolver: string | null; standing?: string | null },
): Record<string, unknown>[] {
  return [
    ...placementPatch(cfg, req.object, nsLabels),
    ...(o.client ? pullPolicyPatch(cfg, req.object) : []),
    ...(o.envResolver ? environmentDnsPatch(req.object, String(req.namespace ?? ""), o.envResolver) : []),
    ...standingPatch(cfg, req.object, nsLabels, o.standing ?? null),
  ];
}

/** An ephemeral container added to a client's pod: its pulls set. */
function addingPatch(cfg: Parameters<typeof placementReview>[0], req: Record<string, any>, client: boolean): Record<string, unknown>[] {
  const adding = podRequest(req, "UPDATE") && req.subResource === "ephemeralcontainers";
  return adding && client ? pullPolicyPatch(cfg, req.object, req.oldObject ?? {}) : [];
}

// ---------------------------------------------------------------------------
// A sandboxed runtime (AFK-1135): where a cell's fence names a RuntimeClass,
// every pod that runs a product's own code, a session's and a check's, runs
// under it (on AKS, Kata: a VM per pod), so a container escape doesn't reach
// the node's other pods. The fence release renders the setting as ConfigMap
// `afk-cell-sandbox`, which the agent's Deployment takes as its environment,
// and its admission policy refuses a session or check pod without it, so an
// agent that lost the setting fails closed.

export interface Sandbox {
  /** The RuntimeClass a session's or a check's pod names: `kata-vm-isolation`. */
  runtimeClass: string;
}

export const SANDBOX_RUNTIME_CLASS = /^[a-z0-9]([a-z0-9.-]{0,61}[a-z0-9])?$/;

/** The cell's sandbox, from the fence's ConfigMap as environment: null where it names none. */
export function sandboxOf(env: Record<string, string | undefined>): Sandbox | null {
  const rc = env.CELL_SANDBOX_RUNTIME_CLASS?.trim();
  if (!rc) return null;
  if (!SANDBOX_RUNTIME_CLASS.test(rc)) throw new Error(`CELL_SANDBOX_RUNTIME_CLASS "${rc}" is not a RuntimeClass's name`);
  return { runtimeClass: rc };
}

// ---------------------------------------------------------------------------
// The cell's eval pool (AFK-4320): where a plugin eval's pod runs, under a
// RuntimeClass of its own (Kata on AKS: a VM per pod), so the bubblewrap
// sandbox `claude plugin eval` puts round each case's shell makes its
// namespaces in a guest's kernel, never a node's. The fence names it as
// ConfigMap `afk-cell-sandbox`'s CELL_EVALS_* keys, which the agent's
// Deployment takes as its environment; a cell that names none runs no eval.

export interface Evals {
  /** The RuntimeClass an eval's pod names: `kata-vm-isolation`. */
  runtimeClass: string;
  /** The eval pool's node labels and NoSchedule taint, which no other pod tolerates. */
  pool: Placement;
}

/** The pod label an eval's pod carries in its client's sessions namespace, which its own network policies select. */
export const EVAL_APP = "afk-eval";

/** The cell's eval pool, from the fence's ConfigMap as environment: null where it names none. */
export function evalsOf(env: Record<string, string | undefined>): Evals | null {
  const rc = env.CELL_EVALS_RUNTIME_CLASS?.trim();
  if (!rc) return null;
  if (!SANDBOX_RUNTIME_CLASS.test(rc)) throw new Error(`CELL_EVALS_RUNTIME_CLASS "${rc}" is not a RuntimeClass's name`);
  const nodeSelector = JSON.parse(env.CELL_EVALS_NODE_SELECTOR?.trim() || "{}") as Record<string, string>;
  const toleration = JSON.parse(env.CELL_EVALS_TOLERATION?.trim() || "null") as { key: string; value: string } | null;
  if (!toleration?.key || !toleration.value) throw new Error("CELL_EVALS_TOLERATION names no taint: an eval pool is tainted for evals alone");
  if (typeof nodeSelector !== "object" || Object.values(nodeSelector).some((v) => typeof v !== "string")) throw new Error("CELL_EVALS_NODE_SELECTOR is not a map of labels");
  return { runtimeClass: rc, pool: { nodeSelector, toleration: { key: toleration.key, value: toleration.value } } };
}

/** What a pod running a product's code names to run sandboxed: nothing where the cell isn't. */
export function sandboxSpec(cfg: Pick<Config, "sandbox">): { runtimeClassName?: string } {
  return cfg.sandbox ? { runtimeClassName: cfg.sandbox.runtimeClass } : {};
}

/**
 * The memory a sandboxed pod costs its node beyond its limits: its
 * RuntimeClass's fixed overhead (600Mi for AKS's `kata-vm-isolation`), which
 * the scheduler and a namespace's quota both add to the pod's own. 0 where
 * the RuntimeClass names none.
 */
export function runtimeOverheadBytes(rc: Record<string, any> | null, bytes: (q: string) => number): number {
  const m = rc?.overhead?.podFixed?.memory;
  return m ? bytes(String(m)) : 0;
}

/**
 * Each architecture a cell builds and runs for: its own pool's nodes'
 * (`nodeSelector`), where any are up. A pool scaled to zero has none, so
 * then a sandboxed cell's is amd64, since AKS's Kata runs on x86 alone, and
 * any other cell's is the cluster's own nodes', those outside every cell's
 * pool. Never every node's: two cells in one cluster may differ.
 */
export function poolArchitectures(
  nodes: Record<string, any>[],
  cfg: Pick<Config, "nodeSelector" | "toleration" | "sandbox"> & Partial<Pick<Config, "steady" | "checksPool" | "sessions">>,
): string[] {
  const arch = (ns: Record<string, any>[]) => [...new Set(ns.map((n) => String(n.status?.nodeInfo?.architecture ?? "")).filter(Boolean))].sort();
  const labels = (n: Record<string, any>) => (n.metadata?.labels ?? {}) as Record<string, string>;
  // Its steady pool's nodes too (AFK-1290): warm pods run its toolchains there.
  const selectors = [cfg.nodeSelector, cfg.steady?.nodeSelector ?? {}].map((s) => Object.entries(s)).filter((s) => s.length > 0);
  if (selectors.length > 0) {
    const pool = nodes.filter((n) => selectors.some((sel) => sel.every(([k, v]) => labels(n)[k] === v)));
    if (pool.length > 0) return arch(pool);
  }
  // A pool shared with checks (AFK-5532) names its nodes' architecture, so a pool scaled to zero needs no node to say it.
  if (cfg.checksPool && sharedPool({ toleration: cfg.toleration, checksPool: cfg.checksPool, sessions: cfg.sessions ?? null })) return [cfg.checksPool.arch];
  if (cfg.sandbox) return ["amd64"];
  const key = cfg.toleration?.key;
  const outside = key ? nodes.filter((n) => !(key in labels(n))) : nodes;
  return arch(outside.length > 0 ? outside : nodes);
}

/**
 * A client's namespaces here: its workloads', its deliveries' (which no
 * session's pod uses), and its checks' (AFK-812), which hold no secret at
 * all, since a check runs a branch's code unattended, and its sessions'
 * (AFK-639), which hold none either: a session's credentials reach its pod
 * in its boot, never as a Secret here. Its builds' (AFK-1070) hold the one
 * Secret a toolchain build is given, its push sign-in, for that build's life:
 * builds take only main's commits, so checks, which run unlanded code, stay
 * holding none.
 */
export function namespacesOf(cfg: Pick<Config, "cell">, client: Pick<CellClient, "slug">): Record<Purpose, string> {
  const slug = clientLabel(client);
  return {
    workloads: `${cfg.cell}-${slug}`,
    delivery: `${cfg.cell}-${slug}-delivery`,
    checks: `${cfg.cell}-${slug}-checks`,
    sessions: `${cfg.cell}-${slug}-sessions`,
    builds: `${cfg.cell}-${slug}-builds`,
  };
}

/** A client's slug as its namespaces and its Zot reader are named. */
function clientLabel(client: Pick<CellClient, "slug">): string {
  return client.slug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "client";
}

// ---------------------------------------------------------------------------
// Who reads a client's images from the cell's Zot (AFK-6259).

/**
 * The Secret each of a client's namespaces, and each of its environments',
 * pulls from the cell's Zot with: that client's own reader, which reads
 * `products/<slug>/` of its own products alone. Every pod the agent makes
 * there names it, and so does each namespace's `default` ServiceAccount, for
 * the pods it doesn't make.
 */
export const ZOT_PULL_SECRET = "zot-pull";
/** The agent's own record of its readers' passwords, in the cell's namespace: nothing mounts it. */
export const ZOT_READER_PASSWORDS = "zot-reader-passwords";
/** What Zot's pod mounts of its readers (`zot-access` in the chart): each one's hash and products, never a password. */
export const ZOT_READERS = "zot-readers";
/** Where a pod that reads the cell's Zot itself, rather than through its node, finds its client's reader. */
export const ZOT_PULL_DIR = "/afk-zot";
/** What a check sets to read the cell's Zot itself: a scan of an image there (AFK-1028). */
export const ZOT_READ_ENV = "AFK_CELL_ZOT_READ";

/** A pod's pull secret: its client's reader, wherever the pod is in that client's namespaces. */
export const PULL_SECRETS = [{ name: ZOT_PULL_SECRET }];

/** A pod's pull secrets, where the cell's agent makes readers: a pod naming a secret that isn't there pulls with none. */
export function pullSecrets(cfg: Pick<Config, "zotReaders">): { imagePullSecrets?: { name: string }[] } {
  return cfg.zotReaders ? { imagePullSecrets: PULL_SECRETS } : {};
}

/**
 * The pull secret as a registry config, `config.json` under {@link ZOT_PULL_DIR}, for
 * the one container that reads the cell's Zot itself: readable by its owner
 * alone, and in a pod with an fsGroup by that group, never in an env var.
 */
export function zotPullVolume(): Record<string, any> {
  return { name: "zot-pull", secret: { secretName: ZOT_PULL_SECRET, defaultMode: 0o400, items: [{ key: ".dockerconfigjson", path: "config.json" }] } };
}
export const ZOT_PULL_MOUNT = { name: "zot-pull", mountPath: ZOT_PULL_DIR, readOnly: true };

export interface ZotPull {
  user: string;
  password: string;
}

/** A client's reader on the cell's Zot: `client-<slug>`, as its namespaces are named. */
export function zotReader(client: Pick<CellClient, "slug">): string {
  return `client-${clientLabel(client).replace(/-+$/, "")}`;
}

/** The products a client's reader reads, by slug: what its hub says it has, each a slug. */
export function readerProducts(client: Pick<CellClient, "products">): string[] {
  return [...new Set((client.products ?? []).filter((p) => typeof p === "string" && SLUG.test(p)))].sort();
}

/** A namespace's pull secret and its `default` ServiceAccount naming it, as server-side applies. */
export function zotPullManifests(cfg: Pick<Config, "zotHost">, ns: string, labels: Record<string, string>, pull: ZotPull): { path: string; body: Record<string, any> }[] {
  const auth = Buffer.from(`${pull.user}:${pull.password}`).toString("base64");
  const config = JSON.stringify({ auths: { [cfg.zotHost]: { auth } } });
  return [
    {
      path: `/api/v1/namespaces/${ns}/secrets/${ZOT_PULL_SECRET}`,
      body: {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: ZOT_PULL_SECRET, namespace: ns, labels },
        type: "kubernetes.io/dockerconfigjson",
        data: { ".dockerconfigjson": Buffer.from(config).toString("base64") },
      },
    },
    {
      path: `/api/v1/namespaces/${ns}/serviceaccounts/default`,
      body: { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "default", namespace: ns }, imagePullSecrets: PULL_SECRETS },
    },
  ];
}

/**
 * The agent's two Secrets of its readers, in the cell's namespace: every
 * reader's password, which only the agent reads, and what Zot's pod mounts,
 * each reader's bcrypt hash and the products it reads.
 */
export function zotReadersManifests(
  cfg: Pick<Config, "cell" | "namespace">,
  readers: { user: string; password: string; hash: string; products: string[] }[],
): { path: string; body: Record<string, any> }[] {
  const labels = { [CELL_LABEL]: cfg.cell, "app.kubernetes.io/managed-by": "afk-cell-agent" };
  const sorted = [...readers].sort((a, b) => a.user.localeCompare(b.user));
  const secret = (name: string, data: Record<string, string>) => ({
    path: `/api/v1/namespaces/${cfg.namespace}/secrets/${name}`,
    body: { apiVersion: "v1", kind: "Secret", metadata: { name, namespace: cfg.namespace, labels }, type: "Opaque", data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Buffer.from(v).toString("base64")])) },
  });
  return [
    secret(ZOT_READER_PASSWORDS, { "passwords.json": JSON.stringify(Object.fromEntries(sorted.map((r) => [r.user, { password: r.password, hash: r.hash }]))) }),
    secret(ZOT_READERS, {
      "readers.json": JSON.stringify(sorted.map((r) => ({ user: r.user, products: r.products }))),
      htpasswd: sorted.map((r) => `${r.user}:${r.hash}\n`).join(""),
    }),
  ];
}

/**
 * The pods one node's kubelet runs where the chart's `pool.node` names no
 * `pods` (AFK-7852): Kubernetes' default `maxPods`, a bound afk doesn't set.
 * AKS under Azure CNI overlay, as afk's aks-hub module makes it, runs 250.
 * The sessions pod limit where the chart sizes no pool, until the agent has
 * read its nodes (AFK-8992).
 */
export const NODE_PODS = 110;

/**
 * The pods a client's sessions namespace holds as its `afk-cell` quota counts
 * them (AFK-7831): what the quota's status says it uses, or, where that is
 * unread, every pod listed there that hasn't ended. Null where neither was read.
 */
export function quotaPodsOf(quota: Record<string, any> | null, pods: Record<string, any>[] | null): number | null {
  const used = Number(quota?.status?.used?.pods);
  if (quota?.status?.used?.pods !== undefined && Number.isInteger(used) && used >= 0) return used;
  if (!pods) return null;
  return pods.filter((p) => p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed").length;
}

/** A LimitRange's defaults for a container that names no resources (chart `clientLimits`, AFK-8992). */
export type ClientLimits = { defaultRequest: Record<string, string>; default: Record<string, string> };

/**
 * What a container in a client namespace gets where it names none, beside
 * the quota, which refuses any pod naming no request (AFK-8992): the chart's
 * `clientLimits`, and these where a self-upgrade's old values name none. The
 * request is what integration-quota.test.ts counts for such a container in
 * afk's integration environment. The limit is what such a container may
 * reach before it is OOM-killed: read 23 Nov 2026 in that environment, in
 * Dev Squad's cell (`read_cell` pods), the five containers that took these
 * defaults (join-token, tools, kubectl, cells-key, agent-sandbox-controller)
 * had restarted none.
 */
export const CLIENT_LIMITS: ClientLimits = { defaultRequest: { cpu: "100m", memory: "128Mi" }, default: { memory: "512Mi" } };

/**
 * A namespace's quota (AFK-8992): the cell's `clientQuota`, with each key the
 * chart's `clientQuotas` names for its purpose in place of that key, so an
 * entry that names a CPU figure alone keeps the count of pods and the memory
 * the cell's quota holds every other namespace to.
 */
export function quotaOf(cfg: Pick<Config, "quota" | "quotas">, purpose: Purpose | "environments"): Record<string, string> {
  return { ...cfg.quota, ...cfg.quotas?.[purpose] };
}

/**
 * Everything one of a client's namespaces holds, as server-side applies. The
 * agent's own rights there come from the binding of the cell's client role,
 * the only role the cell's admission policy lets it bind.
 */
export function clientManifests(cfg: Config, client: CellClient, purpose: Purpose, opts: ClientManifestOpts = {}): Manifest[] {
  const ns = namespacesOf(cfg, client)[purpose];
  const labels = { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [PURPOSE_LABEL]: purpose, "app.kubernetes.io/managed-by": "afk-cell-agent" };
  return [
    {
      path: `/api/v1/namespaces/${ns}`,
      body: {
        apiVersion: "v1",
        kind: "Namespace",
        metadata: { name: ns, labels, annotations: { "afk.dev-squad.com/client-name": client.name, ...(client.since ? { [SERVED_SINCE]: client.since } : {}) } },
      },
    },
    {
      path: `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings/afk-cell-agent`,
      body: {
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "RoleBinding",
        metadata: { name: "afk-cell-agent", namespace: ns, labels },
        roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: cfg.clientRole },
        subjects: [{ kind: "ServiceAccount", name: "afk-cell-agent", namespace: cfg.namespace }],
      },
    },
    ...clientQuota(cfg, { ns, labels, purpose }, opts),
    ...clientWayOut(cfg, { ns, labels, purpose }, opts),
    // A Mac check's held pod takes its agent's pipe in (AFK-3650).
    ...(purpose === "checks" && heldReach(cfg) ? [heldNetworkPolicy(cfg, ns, labels)] : []),
    ...(opts.pull ? zotPullManifests(cfg, ns, labels, opts.pull) : []),
  ];
}

/** What clientManifests takes beside its cell, its client and the namespace's purpose. */
export interface ClientManifestOpts {
  dnsBefore?: boolean;
  pull?: ZotPull | null;
  nodePods?: number;
  environment?: boolean;
}

/** One manifest, as a server-side apply at its path. */
type Manifest = { path: string; body: Record<string, any> };

/** One of a client's namespaces: its name, its labels and its purpose. */
type ClientNamespace = { ns: string; labels: Record<string, string>; purpose: Purpose };

/** A namespace's quota, and the defaults a container takes that names no requests, where it has one. */
function clientQuota(cfg: Config, { ns, labels, purpose }: ClientNamespace, opts: ClientManifestOpts): Manifest[] {
  const quota = clientQuotaHard(cfg, purpose, opts);
  if (Object.keys(quota).length === 0) return [];
  return [
    {
      path: `/api/v1/namespaces/${ns}/resourcequotas/afk-cell`,
      body: { apiVersion: "v1", kind: "ResourceQuota", metadata: { name: "afk-cell", namespace: ns, labels }, spec: { hard: quota } },
    },
    // A quota on requests refuses any pod that names none: these are what a
    // container gets that doesn't say.
    {
      path: `/api/v1/namespaces/${ns}/limitranges/afk-cell`,
      body: {
        apiVersion: "v1",
        kind: "LimitRange",
        metadata: { name: "afk-cell", namespace: ns, labels },
        spec: { limits: [{ type: "Container", ...(cfg.limits ?? CLIENT_LIMITS) }] },
      },
    },
  ];
}

// The scheduler is the queue (AFK-2627), and a memory quota would refuse a
// pod rather than let it wait, so only the count of a client's session pods
// holds. That count, the cell's
// `sessions.pods` (AFK-7831), bounds how many session pods, each with a
// disk of its own and a link to the hub, one client holds in the cell at
// once, however many nodes its pool can make. Where the chart sizes no
// pool, it is `nodePods`, the pods its pools' nodes run as the agent last
// read them (AFK-8992). Memory binds first on any node, so what it bounds
// is a runaway's pods. The quota refuses a pod past it outright, so the
// agent reports it and the hub holds new Dos short of it.
function clientQuotaHard(cfg: Config, purpose: Purpose, opts: ClientManifestOpts): Record<string, string> {
  if (purpose === "sessions" && cfg.sessions) return { pods: String(cfg.sessions.pods ?? opts.nodePods ?? NODE_PODS) };
  return quotaOf(cfg, opts.environment ? "environments" : purpose);
}

// Where the cell runs a gateway, sessions, checks and builds, which all run
// unreviewed code, leave only through it (AFK-1000, AFK-1457). Inside an
// environment (AFK-1570), the cell around it holds every other namespace's
// way out, and its fence refuses any policy that would widen it.
function clientWayOut(cfg: Config, at: ClientNamespace, opts: ClientManifestOpts): Manifest[] {
  const fenced = cfg.gateway ? gatewayWayOut(cfg, at, opts) : null;
  if (fenced) return fenced;
  if (cfg.insideEnvironment) return [];
  return networkPolicies(cfg, at.ns, at.labels, { noIngress: at.purpose === "sessions", postgres: at.purpose === "workloads" });
}

function gatewayWayOut(cfg: Config, { ns, labels, purpose }: ClientNamespace, opts: ClientManifestOpts): Manifest[] | null {
  if (purpose === "sessions") return sessionsNetworkPolicy(cfg, ns, labels, opts);
  if (purpose === "checks" || purpose === "builds") return fencedNetworkPolicy(cfg, ns, labels, purpose);
  return null;
}

/** Whether a held pod's pipe reaches a checks namespace: wherever the cell runs a gateway, and outside an environment. */
function heldReach(cfg: Config): boolean {
  return Boolean(cfg.gateway) || !cfg.insideEnvironment;
}

/**
 * An environment's secret store: External Secrets signing in as role `eso`
 * with the namespace's `openbao-jwt`, which names that environment alone, so
 * it reads only `environment/<scope>/clients/<client>/products/<product>/
 * environments/<env>/*` (AFK-2529). Only an environment's namespace holds
 * one: the client's workloads namespace holds none since then.
 */
function environmentSecretStore(cfg: Config, ns: string, labels: Record<string, string>): { path: string; body: Record<string, any> } {
  return {
    path: `/apis/external-secrets.io/v1/namespaces/${ns}/secretstores/openbao`,
    body: {
      apiVersion: "external-secrets.io/v1",
      kind: "SecretStore",
      metadata: { name: "openbao", namespace: ns, labels },
      spec: {
        provider: {
          vault: {
            server: `http://${cfg.serviceHost}:8200`,
            path: "environment",
            version: "v2",
            auth: { jwt: { path: "jwt-cells", role: "eso", secretRef: { name: "openbao-jwt", key: "jwt" } } },
          },
        },
      },
    },
  };
}

/**
 * A cell's namespaces reach their hub only through its door (AFK-805): every
 * address but the hub's own pods and services, plus the cluster's DNS, the
 * cell's own namespaces, and, where the hub shares this cluster, the door's
 * pods. Ingress only from the cell's own namespaces.
 *
 * In an environment's namespace whose fence admits the environment's own
 * policies (`ownPolicies`, AFK-1570), this leaves out the pods labelled
 * `FENCE_LABEL`, and a second policy isolates them with nothing allowed. Policies
 * are a union, so a narrower one beside this never narrows anything; the
 * environment's own, which the fence holds to its own namespace's pods, are
 * then all such a pod reaches.
 */
export function networkPolicies(
  cfg: Config,
  ns: string,
  labels: Record<string, string>,
  opts: { environment?: boolean; noIngress?: boolean; ownPolicies?: boolean; postgres?: boolean } = {},
): { path: string; body: Record<string, any> }[] {
  const ownCell = { namespaceSelector: { matchLabels: { [CELL_LABEL]: cfg.cell } } };
  const egress: Record<string, any>[] = [
    { to: [{ ipBlock: { cidr: "0.0.0.0/0", except: cfg.denyCidrs } }] },
    {
      to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }],
      ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
    },
    { to: [ownCell] },
  ];
  if (cfg.doorPods) {
    egress.push({
      to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": cfg.doorPods.namespace } }, podSelector: { matchLabels: cfg.doorPods.labels } }],
    });
  }
  // The environments' ingress pods (AFK-814): the cluster sends traffic for
  // their public IP straight to them, so an app reaching its own URL needs
  // them, and they are how traffic reaches an environment.
  const ingressPods = cfg.environments?.ingressPods;
  const fromIngress = ingressPods
    ? [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": ingressPods.namespace } }, podSelector: { matchLabels: ingressPods.labels } }]
    : [];
  if (fromIngress.length > 0) egress.push({ to: fromIngress });
  // A session's pod (AFK-639) takes nothing in: not even another client's
  // namespace in the same cell reaches what it serves.
  const ingress: Record<string, any>[] = opts.noIngress ? [] : [{ from: [ownCell] }];
  if (opts.environment && fromIngress.length > 0) ingress.push({ from: fromIngress });
  if (opts.environment || opts.postgres) ingress.push(FROM_CNPG_OPERATOR);
  const own = Boolean(opts.environment && opts.ownPolicies);
  return [
    {
      path: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/afk-cell`,
      body: {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: "afk-cell", namespace: ns, labels },
        spec: {
          podSelector: own ? { matchExpressions: [{ key: FENCE_LABEL, operator: "DoesNotExist" }] } : {},
          policyTypes: ["Ingress", "Egress"],
          ingress,
          egress,
        },
      },
    },
    ...(own
      ? [
          {
            path: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${FENCED_POLICY}`,
            body: {
              apiVersion: "networking.k8s.io/v1",
              kind: "NetworkPolicy",
              metadata: { name: FENCED_POLICY, namespace: ns, labels },
              // Whatever the label's value: a pod the policy above leaves out
              // is never left with no policy at all, which would let it reach
              // anything.
              spec: { podSelector: { matchExpressions: [{ key: FENCE_LABEL, operator: "Exists" }] }, policyTypes: ["Ingress", "Egress"] },
            },
          },
        ]
      : []),
  ];
}

/**
 * The CloudNativePG operator polls each Postgres instance it runs at
 * `:8000/pg/status` (AFK-1735): without it a Cluster never reads healthy,
 * and nothing switches over or fails over. The cluster base installs it in
 * `cnpg-system`. Only workloads and environment namespaces run Postgres.
 */
export const FROM_CNPG_OPERATOR = {
  from: [
    {
      namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "cnpg-system" } },
      podSelector: { matchLabels: { "app.kubernetes.io/name": "cloudnative-pg" } },
    },
  ],
  ports: [{ port: 8000, protocol: "TCP" }],
};

/** The policy isolating an environment's own fenced pods (AFK-1570), beside `afk-cell`: the fence keeps both the agent's alone. */
export const FENCED_POLICY = "afk-cell-fenced";

/**
 * Whether the fence lets an environment write its own NetworkPolicies
 * (AFK-1570): its deployer role grants them, and the fence that grants them
 * holds them to the environment's own pods. A virtual cluster's syncer can
 * hold no more than the deployer that installs it, so before such a fence
 * no virtual cluster syncs them, and none of an environment's pods is left
 * out of the cell's policy.
 */
export function ownPoliciesOf(deployerRole: Record<string, any> | null): boolean {
  const rules = (deployerRole?.rules ?? []) as { apiGroups?: string[]; resources?: string[]; verbs?: string[] }[];
  return rules.some(
    (r) =>
      (r.apiGroups ?? []).some((g) => g === "networking.k8s.io" || g === "*") &&
      (r.resources ?? []).some((x) => x === "networkpolicies" || x === "*") &&
      (r.verbs ?? []).some((v) => v === "create" || v === "*"),
  );
}

/**
 * A sessions namespace's policy where the cell runs a gateway (AFK-1000):
 * its pods take nothing in, and reach exactly three things, the agent's
 * runner forwarder, the cell's own resolver and the gateway's two ports.
 * Anything in a pod that ignores the proxy fails closed.
 *
 * The resolver (AFK-1065, the chart's `dns.yaml`) answers cluster names
 * alone and forwards nothing out, so a lookup carries no data out of the
 * cell: a pod never needs an outside name, since the gateway resolves those.
 * The cluster's DNS forwards anything else upstream, so no pod made for the
 * resolver reaches it. A pod made before it (ClusterFirst, with no
 * `DNS_LABEL`) still resolves through the cluster's DNS by a policy of its
 * own, which selects only such pods, while `dnsBefore` says one is left:
 * the agent removes it once none is (`DNS_BEFORE_POLICY`).
 */
export function sessionsNetworkPolicy(
  cfg: Config,
  ns: string,
  labels: Record<string, string>,
  { dnsBefore = true }: { dnsBefore?: boolean } = {},
): { path: string; body: Record<string, any> }[] {
  const cellNs = { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": cfg.namespace } } };
  const dnsPorts = (port: number) => [{ port, protocol: "UDP" }, { port, protocol: "TCP" }];
  const before = {
    path: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${DNS_BEFORE_POLICY}`,
    body: {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: DNS_BEFORE_POLICY, namespace: ns, labels },
      spec: {
        podSelector: { matchExpressions: [{ key: DNS_LABEL, operator: "DoesNotExist" }] },
        policyTypes: ["Egress"],
        egress: [
          {
            to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }],
            ports: dnsPorts(53),
          },
        ],
      },
    },
  };
  return [
    {
      path: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/afk-cell`,
      body: {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: "afk-cell", namespace: ns, labels },
        spec: {
          podSelector: {},
          policyTypes: ["Ingress", "Egress"],
          ingress: [],
          egress: [
            { to: [{ ...cellNs, podSelector: { matchLabels: { app: "afk-cell-agent" } } }], ports: [{ port: RUNNER_PORT, protocol: "TCP" }] },
            { to: [{ ...cellNs, podSelector: { matchLabels: { app: RESOLVER.app } } }], ports: dnsPorts(RESOLVER.port) },
            {
              to: [{ ...cellNs, podSelector: { matchLabels: { app: "afk-gateway" } } }],
              ports: [
                { port: GATEWAY.proxyPort, protocol: "TCP" },
                { port: GATEWAY.modelPort, protocol: "TCP" },
                // A Kiro engine's telemetry (AFK-7065), which ignores the proxy.
                { port: GATEWAY.telemetryPort, protocol: "TCP" },
              ],
            },
          ],
        },
      },
    },
    ...(dnsBefore ? [before] : []),
    // An eval's pod (AFK-4320) fetches its tree from the agent and hands its
    // report back there, as a check's pod does: on the agent's tree port,
    // which serves only by one-time tokens. Its pod alone, never a session's.
    ...(cfg.evals
      ? [
          {
            path: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${EVAL_POLICY}`,
            body: {
              apiVersion: "networking.k8s.io/v1",
              kind: "NetworkPolicy",
              metadata: { name: EVAL_POLICY, namespace: ns, labels },
              spec: {
                podSelector: { matchLabels: { app: EVAL_APP, [TASK_LABEL]: "eval" } },
                policyTypes: ["Egress"],
                egress: [{ to: [{ ...cellNs, podSelector: { matchLabels: { app: "afk-cell-agent" } } }], ports: [{ port: TREE_PORT, protocol: "TCP" }] }],
              },
            },
          },
        ]
      : []),
  ];
}

/** The sessions namespace's policy that lets an eval's pod reach the agent's tree port (AFK-4320). */
export const EVAL_POLICY = "afk-cell-eval";

/** The policy that keeps pods made before the cell's resolver on the cluster's DNS (AFK-1065), until none is left. */
export const DNS_BEFORE_POLICY = "afk-cell-dns-before";

/** The cell's resolver for its sessions' pods (AFK-1065): the chart's Service `afk-dns`, and the port its pods listen on. */
export const RESOLVER = { service: "afk-dns", app: "afk-dns", port: 5353 } as const;

/**
 * The same resolver for Dos' own environments (AFK-1622): its Service
 * `afk-dns-environments` and the port behind it, which also answers the
 * cell's environments domain, so an environment reaches its own URL.
 */
export const ENV_RESOLVER = { service: "afk-dns-environments", app: "afk-dns", port: 5354 } as const;

/**
 * The fence's ConfigMap saying it sets a Do's environment's pods' DNS
 * (AFK-1622), by its admission policy or its agent's webhook. Until it is
 * there, the agent leaves the cluster's DNS in the environment's policy, so a
 * cell ahead of its fence never leaves an environment with no DNS at all.
 */
export const ENV_DNS_MARKER = "afk-cell-environment-dns";

/**
 * The pods of a Do's environment made before the fence pointed them at the
 * cell's resolver (AFK-1622), which lose all DNS once its policy drops the
 * cluster's: each one a controller owns, so removing it has that controller
 * remake it, through the fence. A pod nothing owns is left as it is.
 */
export function podsOffResolver(pods: Record<string, any>[], ns: string, resolver: string): string[] {
  return pods
    .filter((p) => !p.metadata?.deletionTimestamp && (p.metadata?.ownerReferences ?? []).length > 0)
    .filter((p) => environmentDnsPatch(p, ns, resolver).length > 0)
    .filter((p) => p.spec?.dnsPolicy !== "None" || JSON.stringify(p.spec?.dnsConfig?.nameservers ?? []) !== JSON.stringify([resolver]))
    .map((p) => String(p.metadata.name));
}

/** Whether a namespace is a Do's own environment whose pods the fence points at the cell's resolver: fenced behind the gateway (AFK-1562). */
export function environmentDnsHeld(cfg: Pick<Config, "cell">, nsLabels: Record<string, string>): boolean {
  return nsLabels[CELL_LABEL] === cfg.cell && nsLabels[EGRESS_LABEL] === "gateway";
}

/**
 * A Do's own environment's pod's DNS (AFK-1622), the patch the fence's
 * webhook makes and the policy `afk-cell-<cell>-environment-dns` its twin
 * (deploy/cell/chart/templates/admission.yaml): the cell's resolver alone,
 * searching its own namespace and the cluster's, whatever DNS the pod named.
 * A pod a virtual cluster's syncer made that already names its own (`None`,
 * the virtual cluster's CoreDNS) is left alone; that CoreDNS's own pod
 * (`Default`) is not, so its upstream is the resolver.
 */
export function environmentDnsPatch(pod: Record<string, any>, ns: string, resolver: string): Record<string, unknown>[] {
  const synced = !!pod?.metadata?.labels?.["vcluster.loft.sh/managed-by"];
  if (synced && pod?.spec?.dnsPolicy === "None") return [];
  const { dnsPolicy, dnsConfig } = resolverDns(resolver);
  return [
    { op: "add", path: "/spec/dnsPolicy", value: dnsPolicy },
    { op: "add", path: "/spec/dnsConfig", value: { ...dnsConfig, searches: [`${ns}.svc.cluster.local`, ...dnsConfig.searches] } },
  ];
}

/** On every session pod that resolves through the cell's resolver: what keeps it off the cluster's DNS. */
export const DNS_LABEL = "afk.dev-squad.com/dns";

/**
 * A session pod's DNS where its cell runs a gateway (AFK-1065): the cell's
 * resolver alone, at its Service's address, searching the cluster's domain,
 * so the agent's `afk-cell-agent.<namespace>.svc` resolves as before. Its own
 * namespace serves nothing, so it isn't searched.
 *
 * `single-request` has glibc send a lookup's A and AAAA queries one after
 * the other rather than together from one socket (AFK-1558). On kind,
 * kindnet hands a pod's packets to userspace for NetworkPolicy and exempts
 * only port 53, not the resolver's 5353, and there one of a pair sent
 * together was often lost (conntrack counted it invalid): 77 of 200
 * getaddrinfo lookups failed and 147 took over a second, so git said
 * "Could not resolve host" while `getent hosts`, which asks one at a time,
 * passed. With it, none of 200 failed or was slow. `timeout:2` makes any
 * other lost answer cost two seconds rather than five. musl, which the
 * node image's busybox and every alpine image resolve with, reads
 * `single-request` not at all: it sends both queries together, and
 * `timeout` is its whole wait for a lookup, sent again every
 * `timeout / attempts`. `attempts` is 3 here, and {@link CHECK_DNS_ATTEMPTS}
 * on a check's pod.
 */
export function resolverDns(resolver: string, attempts = 3): Record<string, any> {
  return {
    dnsPolicy: "None",
    dnsConfig: {
      nameservers: [resolver],
      searches: ["svc.cluster.local", "cluster.local"],
      options: [{ name: "ndots", value: "5" }, { name: "single-request" }, { name: "timeout", value: "2" }, { name: "attempts", value: String(attempts) }],
    },
  };
}

/**
 * How many times a check's pod sends a lookup within its two seconds
 * (AFK-15086), each pod `checkPod` makes, a landing's check, a held pod
 * and an eval's alike: session pods, the pods in a Do's own environment,
 * builds, click op runs and the fenced BuildKit keep 3. A new pod's packets
 * to a pod on another node go nowhere for a few hundred ms (the fence
 * probe's settle, AFK-4373), and its `tree` container's first lookup, the
 * agent's name by busybox's wget, falls in them, so at 3 musl sent it again
 * after 667 ms, and in an AKS cell every check pod's first fetch took
 * 0.68 s where a pod fetching 3 s after it was made took 13 to 31 ms. At
 * 10, musl's most, it sends again every 200 ms within the same two
 * seconds. glibc caps attempts at 5 and waits the full `timeout` on each,
 * doubling, so a lost answer still costs a glibc image two seconds, and
 * only a resolver that never answers keeps one waiting longer, about a
 * minute a name rather than 14 s, where its check fails either way.
 */
export const CHECK_DNS_ATTEMPTS = 10;

// ---------------------------------------------------------------------------
// Checks' and builds' way out, through the cell's egress gateway (AFK-1457).

/**
 * The jobs a check's or a build's token names. The code they run has passed
 * no review: a check runs a branch, and a build reads the product's own
 * files. So the gateway gives them no credential and no model, and refuses
 * them the hub, the cell and private addresses, as it refuses a research
 * pod (`cell-agent/gateway.mts`).
 */
export const UNREVIEWED_JOBS = ["check", "build", "environment"] as const;

/** The agent's part: the cell's resolver, and the address its Zot's name resolves to, for checks that read it. */
export interface FencedNet {
  resolver: string;
  zot: string | null;
}

/** The fenced BuildKit (AFK-1457): where toolchain builds and checks' `build:` images run, behind the gateway. */
export const FENCED_BUILDKIT = { app: "buildkit-fenced", port: 1234 } as const;

/**
 * The chart's PodTemplate a client's fenced BuildKit is copied from: in a
 * sandboxed cell, the rootful one (AFK-3011), since rootless BuildKit never
 * starts under Kata (AFK-2702), which the cell's admission holds to the
 * sandbox's RuntimeClass.
 */
export function fencedBuildkitTemplate(cfg: Pick<Config, "sandbox">): string {
  return cfg.sandbox ? `${FENCED_BUILDKIT.app}-sandboxed` : FENCED_BUILDKIT.app;
}

/** Where a check's container writes the CA bundle it trusts: the system's, then the gateway's. */
export const RUN_CA = { dir: "/afk-ca", gateway: "/afk-ca/gateway.crt", bundle: "/afk-ca/bundle.crt" } as const;

/** Zot's own port in its pod (the chart's `zot.yaml`), which a NetworkPolicy names: its Service's 443 lands there. */
export const ZOT_PORT = 5000;

/** The proxy URL a run's token rides in. */
export function runProxy(cfg: Pick<Config, "gateway">, gw: RunGateway): string {
  if (!cfg.gateway) throw new Error("this cell runs no gateway");
  // An eval's token names its session's account too (afkgw2, AFK-4320).
  if (!/^afkgw[12]\.[A-Za-z0-9._-]+$/.test(gw.token)) throw new Error("that is not a gateway token");
  if (!/^[A-Za-z0-9-]{1,64}$/.test(gw.id)) throw new Error("that is not a run's id");
  return `http://${gw.id}:${gw.token}@${cfg.gateway.host}:${GATEWAY.proxyPort}`;
}

/** The proxy variables a run's token rides in, which its pod takes from its run's Secret, never from its spec (AFK-1531). */
export const PROXY_VARS = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] as const;

/** The key a run's Secret holds its proxy URL under. */
export const PROXY_KEY = "proxy";

/**
 * Everything a run's processes are told so their traffic leaves through
 * the gateway, as a session pod's does: the proxy variables with the run's
 * token, Node told to honour them, and git never prompting. No process the
 * run's own commands start is given the token: a check's, an eval's and a
 * build's pod take the proxy variables from {@link forwardedEnv}, at their
 * forwarder (AFK-9774), and a fenced build's RUN steps from
 * {@link stepProxyVariables}, at the agent's step forwarder (AFK-10183).
 * What ignores them fails closed, since their namespace reaches nothing else
 * outside the cell. Kept off the proxy: loopback, the agent, Zot, the
 * gateway itself, and the names `direct` gives (a check's services, which
 * are on its loopback, and BuildKit).
 */
export function proxyVariables(cfg: Pick<Config, "gateway" | "serviceHost" | "zotHost">, gw: RunGateway, direct: string[] = []): Record<string, string> {
  const proxy = runProxy(cfg, gw);
  const none = [...new Set(["localhost", "127.0.0.1", "::1", cfg.serviceHost, cfg.zotHost, cfg.gateway!.host, ...direct])].join(",");
  return {
    ...Object.fromEntries(PROXY_VARS.map((k) => [k, proxy])),
    NO_PROXY: none,
    no_proxy: none,
    NODE_USE_ENV_PROXY: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/**
 * What of {@link proxyVariables} a pod's spec may hold: all but the proxy
 * variables, which carry the token, so only a pod's forwarder reads them,
 * from the run's Secret, and a reader of pods never sees it (AFK-1531).
 */
export function fencedEnv(cfg: Pick<Config, "gateway" | "serviceHost" | "zotHost">, gw: RunGateway, direct: string[] = []): Record<string, string> {
  const all = proxyVariables(cfg, gw, direct);
  for (const k of PROXY_VARS) delete all[k];
  return all;
}

/**
 * Where a pod's package managers install from, on a cell with registries of
 * its own (AFK-2149): its CodeArtifact domain's npm and PyPI repositories,
 * whose host the cell's base list holds and where the gateway puts the token
 * in, so nothing here carries one. npm's audit is off, since CodeArtifact
 * serves none. A pod's own setting of any of these still wins. Empty where the
 * cell names none, and its pods use the public registries.
 */
export function registryEnv(cfg: Pick<Config, "registries">): Record<string, string> {
  const ca = cfg.registries?.codeartifact;
  if (!ca) return {};
  const host = `https://${ca.domain}-${ca.owner}.d.codeartifact.${ca.region}.amazonaws.com`;
  const npm = `${host}/npm/${ca.npm}/`;
  const pypi = `${host}/pypi/${ca.pypi}/simple/`;
  return {
    npm_config_registry: npm,
    npm_config_audit: "false",
    YARN_NPM_REGISTRY_SERVER: npm,
    PIP_INDEX_URL: pypi,
    UV_DEFAULT_INDEX: pypi,
  };
}

/**
 * Where a build's devcontainers CLI reads images and Features, on a cell with
 * registries of its own (AFK-14923): the public registries its Zot mirrors,
 * which `images/builder/registry-mirror.mts` reads through the push
 * forwarder, since the cell's base list holds none of them. Empty where the
 * cell names none, and the CLI reads the public registries through the
 * gateway as before.
 */
export function imageMirrorEnv(cfg: Pick<Config, "registries" | "mirrors">): Record<string, string> {
  return cfg.registries && cfg.mirrors.length > 0 ? { AFK_IMAGE_MIRRORS: cfg.mirrors.join(",") } : {};
}

/** A check's Secret (AFK-1531): its run's proxy URL, which only its pod's forwarder reads (AFK-9774), made for it and removed with it. */
export function checkSecret(cfg: Config, client: CellClient, name: string, gw: RunGateway, evalRun = false): Record<string, any> {
  // An eval's beside its pod, in the sessions namespace, and gone with it (AFK-4320).
  const ns = evalRun ? namespacesOf(cfg, client).sessions : namespacesOf(cfg, client).checks;
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name, namespace: ns, labels: { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [TASK_LABEL]: evalRun ? "eval" : "check" } },
    type: "Opaque",
    stringData: { [PROXY_KEY]: runProxy(cfg, gw) },
  };
}

/**
 * The forwarder in a fenced check's or eval's pod (AFK-9774), as AFK-9773's
 * is in a session's runner: its own container, a native sidecar started ahead
 * of setup, the only one that reads the run's Secret. It listens on the pod's
 * loopback at fixed ports, since the check's containers are told them before
 * it starts, and puts the run's token on what it sends the gateway, so the
 * check's commands are given proxy variables with no credential. The check's
 * containers have process namespaces of their own, so none reads its environ.
 */
export const RUN_FORWARDER = { name: "forwarder", proxyPort: 23128, modelPort: 23180, env: "AFK_RUN_PROXY" } as const;

/** The proxy URL a fenced check's or eval's commands are given: the forwarder's, holding no credential. */
export const RUN_FORWARDER_PROXY = `http://127.0.0.1:${RUN_FORWARDER.proxyPort}`;

/**
 * The forwarder, run with `node -e` in the cell's Node image, which the pod's
 * `tree` already pulls. It keeps the Security lead's terms for AFK-9773's
 * (`src/lib/pod-forwarder.ts`): it listens on 127.0.0.1 alone; each listener
 * sends only to its one gateway listener, a CONNECT target only `host:port`;
 * a client's own `Proxy-Authorization` never goes on, nor on the model
 * listener its `Authorization` or `x-api-key`; and what it answers is the
 * gateway's reply, unchanged, or fixed words of its own, never the token.
 */
export const RUN_FORWARDER_SCRIPT = String.raw`
// Its arguments: the proxy listener's port, then the model listener's and the gateway's model port, for an eval.
const http = require("http"), net = require("net");
let given = null;
try {
  given = new URL(process.env.${RUN_FORWARDER.env} || "");
} catch {}
delete process.env.${RUN_FORWARDER.env};
if (!given || !given.hostname || !given.password) {
  console.error("afk forwarder: the run's Secret names no proxy to forward to");
  process.exit(1);
}
const gateway = given.hostname, toProxy = Number(given.port) || ${GATEWAY.proxyPort}, toModel = Number(process.argv[3]) || ${GATEWAY.modelPort};
const basic = "Basic " + Buffer.from(decodeURIComponent(given.username) + ":" + decodeURIComponent(given.password)).toString("base64");
given = null;
const HOP = ["proxy-authorization", "proxy-connection"], CREDENTIALS = HOP.concat(["authorization", "x-api-key"]);
const TARGET = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]):\d{1,5}$/;
const agent = new http.Agent({ keepAlive: true });
const refuse = (res, status, words) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "text/plain", connection: "close" });
  res.end("afk forwarder: " + words + "\n");
};
const refuseSocket = (socket, status, words) => {
  if (!socket.writableEnded && !socket.destroyed) socket.end("HTTP/1.1 " + status + "\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nafk forwarder: " + words + "\n");
};
const forward = (port, drop, req, res, target) => {
  const headers = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (!drop.includes(req.rawHeaders[i].toLowerCase())) headers.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
  headers.push("Proxy-Authorization", basic);
  const out = http.request({ host: gateway, port, method: req.method, path: target, headers, setHost: false, agent });
  out.on("response", (r) => {
    res.writeHead(r.statusCode || 502, r.statusMessage, r.rawHeaders);
    // An answer that breaks off upstream breaks the client's too (AFK-10598): pipe alone would leave it open.
    r.once("close", () => {
      if (!r.complete) res.destroy();
    });
    r.pipe(res);
  });
  out.on("error", () => refuse(res, 502, "the gateway could not be reached"));
  req.on("error", () => out.destroy());
  res.on("close", () => {
    if (!res.writableFinished) out.destroy();
  });
  req.pipe(out);
};
const proxy = http.createServer((req, res) => {
  const url = req.url || "";
  if (!/^http:\/\//i.test(url)) return refuse(res, 400, "a proxy request names an absolute http:// URI; https goes by CONNECT");
  forward(toProxy, HOP, req, res, url);
});
proxy.on("connect", (req, client, head) => {
  client.on("error", () => client.destroy());
  const target = req.url || "";
  if (!TARGET.test(target)) return refuseSocket(client, "400 Bad Request", "a CONNECT names host:port");
  let open = false;
  const up = net.connect({ host: gateway, port: toProxy }, () => {
    open = true;
    up.write("CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\nProxy-Authorization: " + basic + "\r\n\r\n");
    if (head.length) up.write(head);
    up.pipe(client);
    client.pipe(up);
  });
  up.on("error", () => (open ? client.destroy() : refuseSocket(client, "502 Bad Gateway", "the gateway could not be reached")));
  up.on("close", () => client.destroy());
  client.on("close", () => up.destroy());
});
const listen = (server, port) =>
  new Promise((resolve, reject) => {
    server.on("clientError", (_e, socket) => socket.destroy());
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
process.on("SIGTERM", () => process.exit(0));
(async () => {
  const at = [Number(process.argv[1])];
  await listen(proxy, at[0]);
  if (process.argv[2]) {
    at.push(Number(process.argv[2]));
    await listen(http.createServer((req, res) => forward(toModel, CREDENTIALS, req, res, req.url || "/")), at[1]);
  }
  console.log("afk forwarder: listening on 127.0.0.1:" + at.join(" and :") + ", to " + gateway);
})().catch((e) => {
  console.error("afk forwarder: " + (e && e.code ? e.code : "could not listen"));
  process.exit(1);
});
`;

/**
 * The forwarder's container in a fenced check's or eval's pod (AFK-9774): a
 * native sidecar, so setup and the check start once it answers and it ends
 * with the check. Its own uid, no capabilities, a read-only root and no
 * volume, and the run's proxy URL from the run's Secret, which no other
 * container reads. The model listener only for an eval, which reaches Claude
 * through the gateway's. Its room is AFK-9772's reading of the forwarder in
 * a Node of its own: 60 MiB resident idle, 126 MiB at its peak.
 */
export function runForwarderContainer(cfg: Pick<Config, "nodeImage" | "zotHost" | "mirrors">, secret: string, model: boolean): Record<string, any> {
  const ports = model ? [RUN_FORWARDER.proxyPort, RUN_FORWARDER.modelPort, GATEWAY.modelPort] : [RUN_FORWARDER.proxyPort];
  const probe = `require("net").connect(${RUN_FORWARDER.proxyPort}, "127.0.0.1").on("connect", () => process.exit(0)).on("error", () => process.exit(1))`;
  return {
    name: RUN_FORWARDER.name,
    image: mirrorImage(cfg, cfg.nodeImage),
    restartPolicy: "Always",
    command: ["node", "-e", RUN_FORWARDER_SCRIPT, ...ports.map(String)],
    env: [{ name: RUN_FORWARDER.env, valueFrom: { secretKeyRef: { name: secret, key: PROXY_KEY } } }],
    startupProbe: { exec: { command: ["node", "-e", probe] }, periodSeconds: 1, timeoutSeconds: 5, failureThreshold: 60 },
    securityContext: { runAsUser: 65534, runAsGroup: 65534, runAsNonRoot: true, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
    resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "256Mi" } },
  };
}

/**
 * {@link fencedEnv} with the proxy variables at the pod's forwarder
 * (AFK-9774): what a fenced check's or eval's containers are told, none of
 * it a credential.
 */
export function forwardedEnv(cfg: Pick<Config, "gateway" | "serviceHost" | "zotHost">, gw: RunGateway, direct: string[] = []): Record<string, string> {
  return { ...Object.fromEntries(PROXY_VARS.map((k) => [k, RUN_FORWARDER_PROXY])), ...fencedEnv(cfg, gw, direct) };
}

/**
 * The step forwarder (AFK-10183): how a RUN step on a client's fenced
 * BuildKit reaches the gateway without the run's token. The agent runs it on
 * a worker thread of its own, on `port`, which the chart's policies open to
 * the fenced BuildKit alone, and the fenced BuildKit reaches the gateway by
 * it alone. Each fenced build is given a step credential of its own, which
 * the agent maps to its run, its client and an expiry; its steps are told a
 * proxy URL holding only that, so what a step prints holds no gateway token.
 */
export const STEP_FORWARDER = { port: 8085, prefix: "afkst1." } as const;

/** A step credential: `afkst1.` and 32 random bytes, base64url. */
export const STEP_CREDENTIAL = /^afkst1\.[A-Za-z0-9_-]{43}$/;

/** The key a toolchain build's Secret holds its steps' proxy URL under, which its builder reads (AFK-10183). */
export const STEP_KEY = "steps";

/** The proxy URL a fenced build's RUN steps are told: the step forwarder's, with the build's step credential, never the run's token. */
export function stepProxy(cfg: Pick<Config, "serviceHost">, gw: RunGateway, credential: string): string {
  if (!STEP_CREDENTIAL.test(credential)) throw new Error("that is not a step credential");
  if (!/^[A-Za-z0-9-]{1,64}$/.test(gw.id)) throw new Error("that is not a run's id");
  return `http://${gw.id}:${credential}@${cfg.serviceHost}:${STEP_FORWARDER.port}`;
}

/** BuildKit's predefined proxy args for a fenced build's RUN steps: the step proxy, and the run's NO_PROXY. */
export function stepProxyVariables(cfg: Pick<Config, "gateway" | "serviceHost" | "zotHost">, gw: RunGateway, credential: string, direct: string[] = []): Record<string, string> {
  const proxy = stepProxy(cfg, gw, credential);
  const none = fencedEnv(cfg, gw, direct).NO_PROXY;
  return { ...Object.fromEntries(PROXY_VARS.map((k) => [k, proxy])), NO_PROXY: none, no_proxy: none };
}

/**
 * The step forwarder, run by the agent as a worker thread with `eval`. It
 * keeps the Security lead's terms for it (AFK-10383): a request names a live
 * step credential, compared in constant time, its run's id beside it, and
 * comes from a running pod of that credential's client's fenced BuildKit, or
 * it is answered 407, alike whichever it failed, and while the agent hasn't
 * read that BuildKit's pods none is admitted. It sends a CONNECT (`host:port`
 * alone) or an absolute http:// URI only to the gateway's proxy, with the
 * run's own `Proxy-Authorization` in place of the step's, so the gateway's
 * allow-list for that run decides. It answers with the gateway's reply,
 * unchanged, or fixed words of its own, and logs neither credential nor
 * token. It holds no credential itself, only each one's SHA-256.
 *
 * The agent posts `{ op: "add", digest, id, client, basic, until }` (the
 * credential's SHA-256 in hex, the run's id, the client's id, the run's
 * `Proxy-Authorization` and the expiry in ms), `{ op: "remove", digest }` and
 * `{ op: "sources", client, ips }` (null where the pods weren't read), and
 * `{ op: "sync", n }`, which it answers `{ synced: n }` once it has taken
 * what came before; it posts back `{ listening }` or `{ error }`.
 */
export const STEP_FORWARDER_SCRIPT = String.raw`
const http = require("http"), net = require("net"), crypto = require("crypto");
const { parentPort, workerData } = require("worker_threads");
const gateway = workerData.gateway, toProxy = workerData.gatewayPort;
const steps = new Map(), sources = new Map();
parentPort.on("message", (m) => {
  if (m.op === "add") steps.set(m.digest, { digest: Buffer.from(m.digest, "hex"), id: m.id, client: m.client, basic: m.basic, until: m.until });
  else if (m.op === "remove") steps.delete(m.digest);
  else if (m.op === "sources") {
    if (m.ips) sources.set(m.client, new Set(m.ips));
    else sources.delete(m.client);
  } else if (m.op === "sync") parentPort.postMessage({ synced: m.n });
});
const TARGET = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]):\d{1,5}$/;
const HOP = ["proxy-authorization", "proxy-connection"];
const agent = new http.Agent({ keepAlive: true });
const DENIED = "afk step forwarder: this build's step credential is needed here, from its own BuildKit\n";
const addressOf = (socket) => String(socket.remoteAddress || "").replace(/^::ffff:/, "");
// The step a request names, or null: every live credential is compared, each in constant time.
const stepOf = (req) => {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/.exec(String(req.headers["proxy-authorization"] || ""));
  if (!m) return null;
  const pair = Buffer.from(m[1], "base64").toString("utf8");
  const colon = pair.indexOf(":");
  if (colon < 0) return null;
  const id = pair.slice(0, colon);
  const digest = crypto.createHash("sha256").update(pair.slice(colon + 1)).digest();
  let found = null;
  for (const s of steps.values()) if (crypto.timingSafeEqual(digest, s.digest) && s.id === id) found = s;
  if (!found || Date.now() > found.until) return null;
  const from = sources.get(found.client);
  return from && from.has(addressOf(req.socket)) ? found : null;
};
const refuse = (res, status, words, more) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, Object.assign({ "content-type": "text/plain", connection: "close" }, more || {}));
  res.end(words);
};
const refuseSocket = (socket, status, words, more) => {
  if (!socket.writableEnded && !socket.destroyed) socket.end("HTTP/1.1 " + status + "\r\ncontent-type: text/plain\r\nconnection: close\r\n" + (more || "") + "\r\n" + words);
};
const CHALLENGE = 'Basic realm="afk build steps"';
const server = http.createServer((req, res) => {
  const step = stepOf(req);
  if (!step) return refuse(res, 407, DENIED, { "proxy-authenticate": CHALLENGE });
  const url = req.url || "";
  if (!/^http:\/\//i.test(url)) return refuse(res, 400, "afk step forwarder: a proxy request names an absolute http:// URI; https goes by CONNECT\n");
  const headers = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (!HOP.includes(req.rawHeaders[i].toLowerCase())) headers.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
  headers.push("Proxy-Authorization", step.basic);
  const out = http.request({ host: gateway, port: toProxy, method: req.method, path: url, headers, setHost: false, agent });
  out.on("response", (r) => {
    res.writeHead(r.statusCode || 502, r.statusMessage, r.rawHeaders);
    // An answer that breaks off upstream breaks the client's too (AFK-10598): pipe alone would leave it open.
    r.once("close", () => {
      if (!r.complete) res.destroy();
    });
    r.pipe(res);
  });
  out.on("error", () => refuse(res, 502, "afk step forwarder: the gateway could not be reached\n"));
  req.on("error", () => out.destroy());
  res.on("close", () => {
    if (!res.writableFinished) out.destroy();
  });
  req.pipe(out);
});
server.on("connect", (req, client, head) => {
  client.on("error", () => client.destroy());
  const step = stepOf(req);
  if (!step) return refuseSocket(client, "407 Proxy Authentication Required", DENIED, "proxy-authenticate: " + CHALLENGE + "\r\n");
  const target = req.url || "";
  if (!TARGET.test(target)) return refuseSocket(client, "400 Bad Request", "afk step forwarder: a CONNECT names host:port\n");
  let open = false;
  const up = net.connect({ host: gateway, port: toProxy }, () => {
    open = true;
    up.write("CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\nProxy-Authorization: " + step.basic + "\r\n\r\n");
    if (head.length) up.write(head);
    up.pipe(client);
    client.pipe(up);
  });
  up.on("error", () => (open ? client.destroy() : refuseSocket(client, "502 Bad Gateway", "afk step forwarder: the gateway could not be reached\n")));
  up.on("close", () => client.destroy());
  client.on("close", () => up.destroy());
});
server.on("clientError", (_e, socket) => socket.destroy());
server.once("error", (e) => parentPort.postMessage({ error: e && e.code ? e.code : "could not listen" }));
server.listen(workerData.port, workerData.host || "0.0.0.0", () => parentPort.postMessage({ listening: server.address().port }));
`;

/** The CA bundle variables, pointing at what {@link caScript} writes, and the gateway's CA, which is public. */
export function caEnv(gatewayCa: string | null, dir: string = RUN_CA.dir): Record<string, string> {
  const bundle = `${dir}/bundle.crt`;
  return {
    ...(gatewayCa ? { AFK_GATEWAY_CA: gatewayCa } : {}),
    NODE_EXTRA_CA_CERTS: `${dir}/gateway.crt`,
    SSL_CERT_FILE: bundle,
    CURL_CA_BUNDLE: bundle,
    GIT_SSL_CAINFO: bundle,
    REQUESTS_CA_BUNDLE: bundle,
  };
}

/** The system bundles a check's image may have, which GnuTLS (Debian's wget, apt) reads in place of the variables. */
export const SYSTEM_BUNDLES = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"];

/**
 * Run ahead of a check's own commands: the image's system bundle and the
 * gateway's CA (from `AFK_GATEWAY_CA`), so its inspected hosts verify. The
 * bundle is always written, so a pod whose CA hasn't arrived still trusts
 * the public roots its tunnelled hosts need. The CA is also appended to each
 * system bundle the check may write (AFK-2846), once, since the pod's
 * filesystem goes with it; a check that isn't root leaves them as they are.
 */
export function caScript(): string {
  return [
    `mkdir -p ${RUN_CA.dir}`,
    `printf '%s\\n' "\${AFK_GATEWAY_CA:-}" > ${RUN_CA.gateway}`,
    `for f in ${SYSTEM_BUNDLES.join(" ")}; do if [ -f "$f" ]; then cat "$f"; [ -z "$(tail -c 1 "$f")" ] || echo; break; fi; done > ${RUN_CA.bundle}`,
    `cat ${RUN_CA.gateway} >> ${RUN_CA.bundle}`,
    `if [ -n "\${AFK_GATEWAY_CA:-}" ]; then for f in ${SYSTEM_BUNDLES.join(" ")}; do if [ -f "$f" ] && [ -w "$f" ] && ! grep -qxF "$(sed -n 2p ${RUN_CA.gateway})" "$f"; then { [ -z "$(tail -c 1 "$f")" ] || echo; cat ${RUN_CA.gateway}; } >> "$f" 2>/dev/null; fi; done; fi`,
    "unset AFK_GATEWAY_CA",
  ].join("\n");
}

/**
 * A checks or builds namespace's policy where the cell runs a gateway
 * (AFK-1457): its pods take nothing in, and reach only the agent's
 * forwarders (a check's tree; a build's tree and pushes), the cell's
 * resolver, the gateway's proxy (never its model listener: a check has no
 * model), and, for checks, the cell's Zot, which a scan reads, or, for
 * builds, their own client's fenced BuildKit, which their buildx drives.
 */
export function fencedNetworkPolicy(cfg: Config, ns: string, labels: Record<string, string>, purpose: "checks" | "builds"): { path: string; body: Record<string, any> }[] {
  const cellNs = { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": cfg.namespace } } };
  const tcp = (...ports: number[]) => ports.map((port) => ({ port, protocol: "TCP" }));
  const egress: Record<string, any>[] = [
    { to: [{ ...cellNs, podSelector: { matchLabels: { app: "afk-cell-agent" } } }], ports: tcp(TREE_PORT, ...(purpose === "builds" ? [PUSH_PORT] : [])) },
    { to: [{ ...cellNs, podSelector: { matchLabels: { app: RESOLVER.app } } }], ports: [{ port: RESOLVER.port, protocol: "UDP" }, { port: RESOLVER.port, protocol: "TCP" }] },
    { to: [{ ...cellNs, podSelector: { matchLabels: { app: "afk-gateway" } } }], ports: tcp(GATEWAY.proxyPort) },
    purpose === "checks"
      ? { to: [{ ...cellNs, podSelector: { matchLabels: { app: "zot" } } }], ports: tcp(ZOT_PORT) }
      : // Its own client's fenced BuildKit, never another's (AFK-1532).
        { to: [{ ...cellNs, podSelector: { matchLabels: { app: FENCED_BUILDKIT.app, [CLIENT_LABEL]: labels[CLIENT_LABEL] } } }], ports: tcp(FENCED_BUILDKIT.port) },
  ];
  return [
    {
      path: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/afk-cell`,
      body: {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: "afk-cell", namespace: ns, labels },
        spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"], ingress: [], egress },
      },
    },
  ];
}

/**
 * What the agent sets on each fenced BuildKit's pod before it scales it up
 * (AFK-1457), since only the agent knows the addresses: the cell's resolver
 * as its one nameserver, so a RUN step resolves no outside name and leaves
 * only through the proxy its build hands it; Zot's name at its own address,
 * for its pulls through Zot's mirrors; and the cell's sandbox runtime, where
 * its fence names one, as a check's pod runs under, which the rootful
 * template it is copied from there needs (`fencedBuildkitTemplate`). Until it is set, its pod
 * resolves nothing at all: its policy reaches no other DNS.
 */
export function fencedBuildkitPatch(cfg: Pick<Config, "zotHost" | "sandbox">, net: FencedNet): Record<string, any> {
  const { dnsPolicy, dnsConfig, hostAliases } = fencedPodNet(net, cfg.zotHost);
  return { dnsPolicy, dnsConfig, hostAliases: hostAliases ?? null, runtimeClassName: sandboxSpec(cfg).runtimeClassName ?? null };
}

/** A client's own fenced BuildKit's name (AFK-1532), which its Deployment, Service and policy take, and its disk with `-state`. */
export function fencedBuildkitName(client: Pick<CellClient, "slug">): string {
  return `${FENCED_BUILDKIT.app}-${slugOf(client.slug, 30)}`;
}

/** Where a client's unreviewed builds reach its own fenced BuildKit. */
export function fencedBuildkitOf(cfg: Pick<Config, "namespace">, client: Pick<CellClient, "slug">): string {
  return `tcp://${fencedBuildkitName(client)}.${cfg.namespace}.svc:${FENCED_BUILDKIT.port}`;
}

/**
 * Whether a task's run is unreviewed (AFK-2043): code or a session nobody
 * has reviewed, which in a cell with a gateway leaves only through it, with
 * its run's own token, or is refused. `token` is the refusal where the hub
 * sent none, for a run that carries one; `builds` is what it builds, where
 * it builds on BuildKit, for the refusal where the cell runs no fenced one.
 * Keyed by every `CellAction`, so a task the hub adds fails the typecheck
 * until it says whether its run is reviewed.
 */
export const FENCES: { [A in CellAction]: { unreviewed: (args: CellTasks[A]["args"]) => boolean; token?: string; builds?: string } } = {
  check: { unreviewed: () => true, token: "this cell's checks leave only through its gateway, and the hub sent no gateway token for this one: its hub is older than its cell" },
  "toolchain-build": {
    unreviewed: () => true,
    token: "this cell's builds leave only through its gateway, and the hub sent no gateway token for this one: its hub is older than its cell",
    builds: "toolchain",
  },
  // A session's pod is fenced by its ticket and the cell's resolver, not a run token.
  session: { unreviewed: () => true },
  // A check's images build from Dockerfiles no review has passed (AFK-1457); a release's from main.
  "image-build": {
    unreviewed: (a) => a.purpose === "check",
    token: "this cell's checks leave only through its gateway, and the hub sent no gateway token for this one's images: its hub is older than its cell",
    builds: "check's images",
  },
  // A Do's own environment runs its unlanded branch (AFK-1562).
  "env-build": {
    unreviewed: (a) => doEnvironment(a.env),
    token: "this cell's Dos' environments build only behind its gateway, and the hub sent no gateway token for this one: its hub is older than its cell",
    builds: "Do's environment",
  },
  "env-install": {
    unreviewed: (a) => doEnvironment(a.env),
    token: "this cell's Dos' environments leave only through its gateway, and the hub sent no gateway token for this one: its hub is older than its cell",
  },
  // A click op's device-code run (AFK-10223) leaves only through its gateway, by its own token, to its hosts alone.
  "click-op-run": { unreviewed: () => true, token: "this cell's click op runs leave only through its gateway, and the hub sent no gateway token for this one: its hub is older than its cell" },
  // Removing a run's pod runs nothing of the run's.
  "click-op-run-stop": { unreviewed: () => false },
  // Writing the approver's code into a run's own Secret runs nothing (AFK-11666).
  "click-op-run-code": { unreviewed: () => false },
  // Removing a check's pod runs nothing of the check's (AFK-2483).
  "check-stop": { unreviewed: () => false },
  // Telling a check's pod its landing is the head changes only when it may fall back (AFK-4435).
  "check-head": { unreviewed: () => false },
  // Publishing or discarding a landing's staged keeps moves files on the agent's own disk (AFK-4099).
  "check-keep": { unreviewed: () => false },
  "env-restart": { unreviewed: () => false },
  "env-stop": { unreviewed: () => false },
  "env-status": { unreviewed: () => false },
  "env-logs": { unreviewed: () => false },
  "env-report": { unreviewed: () => false },
  "env-remove": { unreviewed: () => false },
  // The agent's own pipe to a door it names (AFK-1683): no run's code is in it.
  "env-door": { unreviewed: () => false },
  // A command in a running environment's own pod (AFK-4977), which leaves as that environment's pods already do: the agent runs only kubectl.
  "env-exec": { unreviewed: () => false },
  // Values into a Secret of a Do's own copy (AFK-7610): the agent runs only kubectl, as that copy's deployer.
  "env-secret": { unreviewed: () => false },
  // The agent's own pipe to a held pod's declared port (AFK-3650): it runs nothing of the check's.
  "check-service": { unreviewed: () => false },
  "delivery-build": { unreviewed: () => false },
  // Attaching a release's signatures, which the hub made, runs no code (AFK-1874).
  "release-sign": { unreviewed: () => false },
  // Tagging a release's manifests again in the cell's own Zot runs no code (AFK-4096).
  "release-keep": { unreviewed: () => false },
  // Deleting a superseded release's manifests and blobs in the cell's own Zot runs no code (AFK-7309).
  "release-drop": { unreviewed: () => false },
  // Taking a release's `_held-` tags off in the cell's own Zot runs no code (AFK-10747).
  "release-unhold": { unreviewed: () => false },
  // Tagging and untagging a product's environments' images in the cell's own Zot runs no code (AFK-10882).
  "env-hold": { unreviewed: () => false },
  copy: { unreviewed: () => false },
  digest: { unreviewed: () => false },
  images: { unreviewed: () => false },
  // Reading its environments pool's nodes, CSINodes and claims runs no code (AFK-4379).
  "pool-room": { unreviewed: () => false },
  probe: { unreviewed: () => false },
  // Reading its own log, its clients' events and pods, and the system pods (AFK-7221) runs no code.
  "cell-read": { unreviewed: () => false },
};

/**
 * How a run gets out (AFK-2043): whether it is fenced, the BuildKit it
 * scales and addresses (null for a fenced run that builds nothing), and the
 * gateway token and proxy its RUN steps take.
 */
export interface WayOut {
  fenced: boolean;
  buildkit: { addr: string; client: CellClient | null } | null;
  gateway: RunGateway | null;
  proxy: Record<string, string>;
}

/**
 * The one answer to how a task's run gets out of the cell: an unreviewed run
 * in a cell with a gateway leaves only through it, on its client's fenced
 * BuildKit where it builds, or is refused; anything else is open.
 */
export function wayOut<A extends CellAction>(cfg: Pick<Config, "gateway" | "fencedBuildkit" | "buildkit" | "namespace" | "serviceHost" | "zotHost">, action: A, args: CellTasks[A]["args"], client: CellClient): WayOut {
  const fence = FENCES[action] as { unreviewed: (args: CellTasks[A]["args"]) => boolean; token?: string; builds?: string };
  if (!cfg.gateway || !fence.unreviewed(args)) return { fenced: false, buildkit: { addr: cfg.buildkit, client: null }, gateway: null, proxy: {} };
  const gateway = ((args as { gateway?: RunGateway }).gateway ?? null) as RunGateway | null;
  if (fence.token && !gateway) throw new Error(fence.token);
  if (fence.builds && !cfg.fencedBuildkit) throw new Error(`this cell runs a gateway but no fenced BuildKit, so it builds no ${fence.builds}`);
  return {
    fenced: true,
    buildkit: fence.builds ? { addr: fencedBuildkitOf(cfg, client), client } : null,
    gateway,
    proxy: gateway ? proxyVariables(cfg, gateway) : {},
  };
}

/**
 * A client's own fenced BuildKit (AFK-1532), from the chart's PodTemplate:
 * a Deployment the agent scales, a disk that is that client's cache alone, a
 * Service, and a policy letting in that client's toolchain builds' pods and
 * no other client's (the chart's own policy, `buildkit-fenced`, lets in the
 * agent and holds what each reaches). So one client's RUN steps never share
 * a process namespace with another's, never read another's
 * `/proc/<pid>/environ` and the proxy token in it, and never take a layer or a
 * cache mount another client's build wrote. The Deployment names no replicas,
 * so applying it again leaves its scale to the agent. Its init container
 * `gateway-ca` is given the gateway's CA (AFK-1604), which the chart's runc
 * wrapper binds into every RUN step, so a changed CA rolls it at the next build.
 */
export function fencedBuildkitManifests(cfg: Pick<Config, "cell" | "namespace" | "zotHost" | "sandbox">, client: CellClient, template: Record<string, any>, net: FencedNet, gatewayCa: string | null = null): { path: string; body: Record<string, any> }[] {
  const name = fencedBuildkitName(client);
  const ns = cfg.namespace;
  const select = { app: FENCED_BUILDKIT.app, [CLIENT_LABEL]: client.id };
  const labels = { ...select, [CELL_LABEL]: cfg.cell, "app.kubernetes.io/managed-by": "afk-cell-agent" };
  const notes = (template.metadata?.annotations ?? {}) as Record<string, string>;
  const pod = template.template ?? {};
  if (!pod.spec?.containers?.length) throw new Error("the cell's chart has no fenced BuildKit pod to copy");
  const set = Object.fromEntries(Object.entries(fencedBuildkitPatch(cfg, net)).filter(([, v]) => v !== null));
  const state = `${name}-state`;
  // A template whose state is in its pod's memory (AFK-3011) keeps its own `state` volume and gets no disk.
  const inMemory = notes["afk.dev-squad.com/state"] === "memory";
  const builds = namespacesOf(cfg, client).builds;
  const initContainers = (pod.spec.initContainers as Record<string, any>[] | undefined)?.map((c) =>
    c.name === "gateway-ca" ? { ...c, env: [...(c.env ?? []).filter((e: any) => e.name !== "AFK_GATEWAY_CA"), ...(gatewayCa ? [{ name: "AFK_GATEWAY_CA", value: gatewayCa }] : [])] } : c,
  );
  const disk = {
    path: `/api/v1/namespaces/${ns}/persistentvolumeclaims/${state}`,
    body: {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { name: state, namespace: ns, labels },
      spec: {
        accessModes: ["ReadWriteOnce"],
        ...(notes["afk.dev-squad.com/storage-class"] ? { storageClassName: notes["afk.dev-squad.com/storage-class"] } : {}),
        resources: { requests: { storage: notes["afk.dev-squad.com/storage"] || "32Gi" } },
      },
    },
  };
  return [
    ...(inMemory ? [] : [disk]),
    {
      path: `/apis/apps/v1/namespaces/${ns}/deployments/${name}`,
      body: {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name, namespace: ns, labels },
        spec: {
          strategy: { type: "Recreate" },
          selector: { matchLabels: select },
          template: {
            metadata: { labels: { ...(pod.metadata?.labels ?? {}), ...select }, annotations: pod.metadata?.annotations ?? {} },
            spec: {
              ...pod.spec,
              ...set,
              ...(initContainers ? { initContainers } : {}),
              volumes: inMemory
                ? (pod.spec.volumes ?? [])
                : [...(pod.spec.volumes ?? []).filter((v: any) => v.name !== "state"), { name: "state", persistentVolumeClaim: { claimName: state } }],
            },
          },
        },
      },
    },
    {
      path: `/api/v1/namespaces/${ns}/services/${name}`,
      body: {
        apiVersion: "v1",
        kind: "Service",
        metadata: { name, namespace: ns, labels },
        spec: { selector: select, ports: [{ name: "buildkit", port: FENCED_BUILDKIT.port, targetPort: "buildkit" }] },
      },
    },
    {
      path: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${name}`,
      body: {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name, namespace: ns, labels },
        spec: {
          podSelector: { matchLabels: select },
          policyTypes: ["Ingress"],
          ingress: [
            {
              from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": builds } }, podSelector: { matchLabels: { [TASK_LABEL]: "build" } } }],
              ports: [{ port: FENCED_BUILDKIT.port, protocol: "TCP" }],
            },
          ],
        },
      },
    },
  ];
}

/** A fenced pod's DNS and hosts: the cell's resolver, sent each lookup `attempts` times (`resolverDns`), and Zot's name at its own address, which the resolver never gives out. */
export function fencedPodNet(net: FencedNet, zotHost: string, aliases: { ip: string; hostnames: string[] }[] = [], attempts?: number): Record<string, any> {
  const hostAliases = [...aliases, ...(net.zot ? [{ ip: net.zot, hostnames: [zotHost] }] : [])];
  return { ...resolverDns(net.resolver, attempts), ...(hostAliases.length > 0 ? { hostAliases } : {}) };
}

// ---------------------------------------------------------------------------
// Checks' images, through the cell's Zot (AFK-812).

/**
 * An image as the cell's nodes pull it: through the cell's own Zot, which
 * mirrors each public registry it names under `mirror/<registry>/`, so
 * `postgres:17-alpine` is `<zot>/mirror/docker.io/library/postgres:17-alpine`.
 * An image already in the cell's Zot is left as it is. Any other registry is
 * refused: nothing a check runs comes from anywhere but the cell's Zot.
 */
export function mirrorImage(cfg: Pick<Config, "zotHost" | "mirrors">, ref: string): string {
  const image = ref.trim();
  if (!image || /\s/.test(image)) throw new Error(`"${ref}" is not an image`);
  const slash = image.indexOf("/");
  const first = slash < 0 ? "" : image.slice(0, slash);
  const named = first !== "" && (first.includes(".") || first.includes(":") || first === "localhost");
  let registry = named ? first : "docker.io";
  let path = named ? image.slice(slash + 1) : image;
  if (registry === cfg.zotHost) return image;
  if (registry === "index.docker.io" || registry === "registry-1.docker.io") registry = "docker.io";
  if (!cfg.mirrors.includes(registry)) {
    throw new Error(`${image} is on ${registry}, which this cell's Zot doesn't mirror: name an image on ${cfg.mirrors.join(", ")}`);
  }
  if (registry === "docker.io" && !path.split("@")[0].includes("/")) path = `library/${path}`;
  return `${cfg.zotHost}/mirror/${registry}/${path}`;
}

// ---------------------------------------------------------------------------
// A lander's check, as a pod (AFK-812).

/** The forwarder a check's pod fetches its trees from. */
export const TREE_PORT = 8082;
export const TASK_LABEL = "afk.dev-squad.com/task";
/**
 * The candidate's tree hash a check pod was made for (AFK-5010), as the hub
 * named it: what a restarted agent joins the run by when a restarted hub
 * asks again with a tree offer of its own.
 */
export const CANDIDATE_ANNOTATION = "afk.dev-squad.com/candidate";
/** A git tree hash, SHA-1 or SHA-256: all a candidate annotation may hold. */
export const CANDIDATE_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// ---------------------------------------------------------------------------
// A Mac check's held pod (AFK-3650).

/** The label on a held pod, which only the agent's pipe reaches (`heldNetworkPolicy`). */
export const HELD_LABEL = "afk.dev-squad.com/held";
/** What the held container says once its services are up, which the hub waits for. */
export const HELD_MARK = "[afk] the check's services are up" satisfies typeof HUB_HELD_MARK;
/** What the held container holds, as the hub counts it (`HELD_MEMORY_BYTES` in checks.ts, pinned equal by `held.test.ts`). */
export const HELD_MEMORY_BYTES = 64 * 1024 ** 2;

/**
 * A Mac check's held pod's task as the agent runs it (AFK-3650): its
 * services beside a container of the agent's own node image that says so
 * once they are up and sleeps until the hub stops it, at most the check's
 * timeout and five minutes. Nothing the hub named runs in it but the
 * services, and nothing of the check's: no setup, env, repo, hand-back,
 * report, kit, recording, compose or changed paths.
 */
export function heldArgs(cfg: Pick<Config, "nodeImage">, args: CheckArgs): CheckArgs {
  const { handsBack: _h, report: _r, kit: _k, record: _rec, compose: _c, changed: _ch, ...rest } = args;
  return {
    ...rest,
    image: cfg.nodeImage,
    run: `echo "${HELD_MARK}"; exec sleep ${Math.ceil(args.timeoutMs / 1000) + 300}`,
    setup: null,
    env: {},
    repos: [],
    memoryBytes: HELD_MEMORY_BYTES,
    cpuMillis: 50,
    hold: true,
  };
}

/**
 * Only the agent reaches a held pod (AFK-3650), on any port: its pipe
 * connects only to a port one of the pod's services declares
 * (`heldPort`). Policies are a union, so beside the namespace's own, which
 * lets nothing in, this lets in the agent alone.
 */
export function heldNetworkPolicy(cfg: Pick<Config, "namespace">, ns: string, labels: Record<string, string>): { path: string; body: Record<string, any> } {
  return {
    path: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/afk-cell-held`,
    body: {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: "afk-cell-held", namespace: ns, labels },
      spec: {
        podSelector: { matchLabels: { [HELD_LABEL]: "true" } },
        policyTypes: ["Ingress"],
        ingress: [{ from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": cfg.namespace } }, podSelector: { matchLabels: { app: "afk-cell-agent" } } }] }],
      },
    },
  };
}

/**
 * The node fence's set (AFK-6291): on a cluster whose nodes have public
 * addresses that change as a pool scales, as OVH's do, no static denyCidrs
 * holds them, so the fence release's Calico policy (`network.nodeFence`,
 * network-policy.yaml) refuses every pod of the cell's namespaces whatever is
 * in this NetworkSet, which the release makes in the cell's own namespace
 * and the agent keeps.
 */
export const NODE_FENCE_SET = "afk-cell-nodes";

/**
 * What the node fence's set holds: each node's own addresses, and the
 * first address of each of its pod ranges, which flannel gives the node's
 * own tunnel end. Each a single address, sorted, so an unchanged cluster
 * reads the same.
 */
export function nodeFenceNets(nodes: Record<string, any>[]): string[] {
  const one = (ip: string) => `${ip}/${ip.includes(":") ? 128 : 32}`;
  const nets = new Set<string>();
  for (const n of nodes) {
    for (const a of n.status?.addresses ?? []) {
      if ((a.type === "InternalIP" || a.type === "ExternalIP") && typeof a.address === "string" && a.address) nets.add(one(a.address));
    }
    const ranges: unknown[] = n.spec?.podCIDRs ?? (n.spec?.podCIDR ? [n.spec.podCIDR] : []);
    for (const r of ranges) if (typeof r === "string" && r.includes("/")) nets.add(one(r.split("/")[0]));
  }
  return [...nets].sort();
}

/** Where a held pod serves `port`, or why the agent pipes nothing there: only a port one of its services declares. */
export function heldPort(pod: Record<string, any> | null, port: unknown): { ip: string; port: number } | string {
  if (!pod || pod.metadata?.labels?.[HELD_LABEL] !== "true") return "no such held pod";
  if (typeof port !== "number" || !Number.isInteger(port)) return "no port to pipe";
  const declared = (pod.spec?.initContainers ?? [])
    .filter((c: any) => String(c.name).startsWith(SERVICE_PREFIX))
    .flatMap((c: any) => (c.ports ?? []).map((p: any) => p.containerPort));
  if (!declared.includes(port)) return `the held pod's services declare no port ${port}`;
  const ip = pod.status?.podIP;
  if (typeof ip !== "string" || !ip) return "the held pod has no address yet";
  return { ip, port };
}

/**
 * What a landing's check pod container on the checks pool that names no
 * `cpu:` asks (AFK-4435): one CPU as request and limit, so the scheduler
 * counts all it can use and it never takes the CPU of an earlier landing's
 * checks on its node. On a cell's own pool it asks 250m with no limit
 * (AFK-5387), since the checks pool's quota was sized for it and a cell's
 * client quota wasn't.
 */
export const CHECK_CPU_MILLIS = 1000;

/**
 * A container's resources: its memory as request and limit, so a check that
 * outgrows it is the one killed, and its CPU as request and limit where the
 * file names one, else `cpuDefault` the same way where one is given, else a
 * small request and no limit.
 */
export function resourcesOf(memoryBytes: number, cpuMillis: number | null, cpuDefault: number | null = null): Record<string, any> {
  const memory = String(memoryBytes);
  const cpu = cpuMillis ?? cpuDefault;
  return cpu
    ? { requests: { cpu: `${cpu}m`, memory }, limits: { cpu: `${cpu}m`, memory } }
    : { requests: { cpu: "250m", memory }, limits: { memory } };
}

/**
 * A check that hands files back (AFK-2564, AFK-2585) writes them in an empty
 * directory of its own, outside /work, as on Colima: the hub's own names.
 */
export const HANDS_BACK_DIR = "/handback" satisfies typeof HUB_HANDS_BACK_DIR;
export const HANDS_BACK_ENV = "AFK_HANDS_BACK" satisfies typeof HUB_HANDS_BACK_ENV;
/** Where a hand-back check's exit code is written for the `hand-back` container, which the check doesn't mount. */
const HAND_BACK_STATE = "/afk-hand-back";
/**
 * The most a pod's hand-back may be, as the agent receives it: its files in
 * base64, with its paths and lists (`HAND_BACK_MAX_POSTED_BYTES` in the hub's
 * cells/checks.ts, worked out from the one report body a check's result
 * reaches the hub in, AFK-8992).
 */
export const HAND_BACK_MAX_BYTES = 9_437_184 satisfies typeof HUB_HAND_BACK_MAX_POSTED_BYTES;
/**
 * The most a hand-back's files may be, in the bytes they are carried in (the
 * hub's `HAND_BACK_MAX_FILE_BYTES`, AFK-8992): their own where the hub didn't
 * ask to pack, refused before a file is read; gzipped where it did
 * (`packHandBack`, AFK-12596), refused once the packing passes it.
 */
export const HAND_BACK_MAX_FILE_BYTES = 5_505_024 satisfies typeof HUB_HAND_BACK_MAX_FILE_BYTES;
/**
 * The most a packed hand-back's files may be in their own bytes, all
 * together (the hub's `HAND_BACK_MAX_UNPACKED_BYTES`, AFK-12596): what the
 * hub unpacks them to. The script refuses past it before it reads a file,
 * and reads one file whole at a time with its gzip, the job `HAND_BACK_MEMORY`
 * is sized for at `REPORT_MAX_BYTES`, the same figure.
 */
export const HAND_BACK_MAX_UNPACKED_BYTES = 67_108_864 satisfies typeof HUB_HAND_BACK_MAX_UNPACKED_BYTES;
/**
 * The `hand-back` container's exit code where it refused its files for their
 * size, or the agent did with a 413 (AFK-12596): the pod's status says so to
 * an agent that watches it again, which holds no record of the refusal.
 */
export const HAND_BACK_TOO_LARGE_EXIT = 3;
/** The reason a passed check's step reads where its hand-back was refused for its size: the hub's, which ends the run failed, as the change's (AFK-12596). */
export const HAND_BACK_TOO_LARGE = "HandBackTooLarge" satisfies typeof HUB_HAND_BACK_TOO_LARGE;

/** Where a check's container copies its test report (AFK-3178), outside /work, as Colima's does: the hub's own name. */
export const REPORT_DIR = "/afk-report" satisfies typeof HUB_REPORT_DIR;
/** The most of a report the lander reads (`REPORT_MAX_BYTES` in the hub's test-report.ts): a larger one is said, never sent. */
export const REPORT_MAX_BYTES = 67_108_864 satisfies typeof HUB_REPORT_MAX_BYTES;
/** The most a report may be gzipped, as the agent receives it and the hub reads it (AFK-3178): the hub's, worked out from the report body (AFK-8992). */
export const REPORT_PACKED_MAX_BYTES = 5_505_024 satisfies typeof HUB_REPORT_PACKED_MAX_BYTES;

/**
 * The `hand-back` container's memory limit (AFK-8992), worked out from what
 * its script holds at once, since it reads a report, and each file, only
 * once their sizes are within bounds: node's own (59 MB resident, node
 * 24.22.1 in a Do's pod, 23 Nov 2026) and, the larger of its two jobs, a
 * report at `REPORT_MAX_BYTES` read whole with its gzip, which at worst is as
 * large again, and the copies zlib makes on the way. Measured there with
 * incompressible bytes, that peaked at 257 MiB resident, so four of the
 * report beside node's own; a hand-back at its bound peaked at 84 MiB. A
 * packed one (AFK-12596) reads one file whole at a time with its gzip, up to
 * `HAND_BACK_MAX_UNPACKED_BYTES`, the report's figure: measured there on
 * 1 Dec 2026, one incompressible file at that bound peaked at 248 MiB before
 * its refusal, and 64 MiB of text, in one file or eight, at 126 MiB.
 */
export const HAND_BACK_MEMORY = `${64 + (4 * REPORT_MAX_BYTES) / 1024 ** 2}Mi`;

/**
 * Where a check's container finds the paths its landing changes (AFK-3257),
 * read-only, and the variable naming the file: `paths`, one a line.
 */
export const CHANGED_DIR = "/afk-changed";
export const CHANGED_PATHS_ENV = "AFK_CHANGED_PATHS";

/** Where a record run's check finds afk's kit, read-only, and leaves what it recorded (AFK-3519): the hub's own names. */
export const KIT_DIR = "/afk-kit" satisfies typeof HUB_KIT_DIR;
export const RECORD_DIR = "/afk-record" satisfies typeof HUB_RECORD_DIR;

/**
 * A record run's env as its setup takes it (AFK-5330): without the kit's
 * preload in NODE_OPTIONS, nor AFK_KIT_OUT, since setup doesn't mount the
 * kit and every node in it would exit on the missing file. Colima's setup
 * takes the file's env alone, so the two places run setup alike.
 */
export function setupEnvOf(env: Record<string, any>[]): Record<string, any>[] {
  const preload = `--require ${KIT_DIR}/preload.cjs`;
  return env.flatMap((e) => {
    if (e.name === "AFK_KIT_OUT") return [];
    if (e.name !== "NODE_OPTIONS" || typeof e.value !== "string") return [e];
    const value = e.value.split(preload).join(" ").replace(/\s+/g, " ").trim();
    return value ? [{ ...e, value }] : [];
  });
}
/** Where a record pod's `compose` container leaves the clip and what the run came to, all that goes back (AFK-3519). */
export const COMPOSED_DIR = "/afk-composed" satisfies typeof HUB_COMPOSED_DIR;
/** The file `compose` writes last, whole: the hand-back sends nothing until it is there. */
export const COMPOSED_READY = `${COMPOSED_DIR}/result.json`;
/** Where a terminal journey's check finds the runner image's static busybox, read-only, for its pty (AFK-3699): the hub's own name. */
export const PTY_DIR = "/afk-pty" satisfies typeof HUB_PTY_DIR;
/** The name an http journey's services reach afk's webhook receiver by, on the pod's loopback (AFK-3699): the hub's own. */
export const WEBHOOKS_HOST = "afk-webhooks" satisfies typeof HUB_WEBHOOKS_ALIAS;
/** The most a recording may be, bundled, as the agent passes it on and the hub keeps it (AFK-3519). */
export const RECORDING_MAX_BYTES = 67_108_864 satisfies typeof HUB_RECORDING_MAX_BYTES;

/**
 * The `hand-back` container's script (AFK-2585): it waits for the check's
 * exit code, and only on 0 reads the directory, `hand-back.ts`'s layout, and
 * posts it to the agent under the pod's own token. Plain files are sent by
 * their bytes; anything else (a link, a device) by its path alone, so the
 * hub refuses the lot. A check that failed sends nothing. Where the hub
 * asked to pack (`HAND_BACK_PACK`, AFK-12596), each file goes gzipped, as
 * `CheckHandBackPacked`. Files past what a cell returns are refused with
 * `HAND_BACK_TOO_LARGE_EXIT`, and so is a 413 from the agent.
 *
 * Where the check declares a report (AFK-3178), it first posts that, passed
 * or failed: the copy the check's container made as it ended, opened without
 * following a link or waiting on a FIFO, and sent gzipped only where it is a
 * plain file within both caps. Otherwise it sends why, as one of
 * `CheckReportMissing`'s codes and never with what it held. A report that
 * couldn't be sent doesn't stop the files.
 *
 * Where the run records (AFK-3519), it then waits for `compose` to finish
 * reading the run, and streams what it made, passed or failed, as a bundle
 * of its plain files (`recording.ts`'s
 * layout on the hub: a line of JSON naming each file's path and size, then
 * its bytes), each opened without following a link. Anything else there is
 * left out, and said by its path in the container's log.
 */
export const HAND_BACK_SCRIPT = `
const fs = require("fs"), path = require("path"), zlib = require("zlib");
const dir = process.env.HAND_BACK_DIR, code = process.env.HAND_BACK_CODE, report = process.env.REPORT_FILE, record = process.env.RECORD_DIR, pack = process.env.HAND_BACK_PACK === "1";
const tooLarge = (why) => { console.error(why); process.exit(${HAND_BACK_TOO_LARGE_EXIT}); };
const wait = () => new Promise((r) => setTimeout(r, 1000));
const sendReport = async () => {
  let kind = "file", body = Buffer.alloc(0), fd;
  try {
    fd = fs.openSync(report, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    kind = e.code === "ELOOP" || e.code === "EMLINK" ? "link" : "none";
  }
  if (fd !== undefined) {
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) kind = "other";
      else if (st.size > ${REPORT_MAX_BYTES}) kind = "large";
      else {
        const buf = Buffer.alloc(st.size);
        let at = 0;
        while (at < st.size) {
          const n = fs.readSync(fd, buf, at, st.size - at, at);
          if (n === 0) break;
          at += n;
        }
        body = zlib.gzipSync(buf.subarray(0, at));
        if (body.length > ${REPORT_PACKED_MAX_BYTES}) [kind, body] = ["packed", Buffer.alloc(0)];
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  const res = await fetch(process.env.REPORT_URL, { method: "POST", headers: { "content-type": "application/gzip", "x-afk-report": kind }, body });
  if (!res.ok) throw new Error("the agent refused the report: " + res.status + " " + (await res.text()));
  console.log(kind === "file" ? "handed back the report, " + body.length + " bytes gzipped" : "handed back no report: " + kind);
};
const sendRecording = async () => {
  const files = [], odd = [];
  const walk = (at, rel) => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const p = rel ? rel + "/" + e.name : e.name, full = path.join(at, e.name);
      if (e.isDirectory()) walk(full, p);
      else if (e.isFile()) files.push([p, full]);
      else odd.push(p);
    }
  };
  walk(record, "");
  if (odd.length) console.log("left out of the recording, not plain files: " + odd.join(", "));
  const { Readable } = require("stream");
  let sent = 0;
  const body = Readable.from((async function* () {
    for (const [p, full] of files) {
      let fd;
      try {
        fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      } catch {
        console.log("left out of the recording, unreadable: " + p);
        continue;
      }
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) continue;
        yield Buffer.from(JSON.stringify({ path: p, size: st.size }) + "\\n");
        const buf = Buffer.alloc(Math.min(st.size, 1 << 20));
        let at = 0;
        while (at < st.size) {
          const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - at), at);
          if (n === 0) throw new Error(p + " shrank while it was sent");
          at += n;
          sent += n;
          yield Buffer.from(buf.subarray(0, n));
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  })());
  const res = await fetch(process.env.RECORD_URL, { method: "POST", headers: { "content-type": "application/octet-stream" }, body, duplex: "half" });
  if (!res.ok) throw new Error("the recording was refused: " + res.status + " " + (await res.text()));
  console.log("handed back the recording, " + files.length + " file(s), " + sent + " bytes");
};
(async () => {
  while (!fs.existsSync(code)) await wait();
  const ended = fs.readFileSync(code, "utf8").trim();
  if (report) await sendReport().catch((e) => console.error(e.message));
  if (record) {
    while (!fs.existsSync(process.env.RECORD_READY)) await wait();
    await sendRecording().catch((e) => console.error(e.message));
  }
  if (!dir) return;
  if (ended !== "0") return console.log("the check failed, so nothing is handed back");
  const files = [], odd = [];
  const walk = (at, rel) => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const p = rel ? rel + "/" + e.name : e.name, full = path.join(at, e.name);
      if (e.isDirectory()) walk(full, p);
      else if (e.isFile()) found.push([p, full, fs.statSync(full).size]);
      else odd.push(p);
    }
  };
  const found = [];
  if (fs.existsSync(path.join(dir, "files"))) walk(path.join(dir, "files"), "");
  // Past the bound, refused before any file is read whole, so the container's memory holds what is sent (AFK-8992).
  const bytes = found.reduce((n, f) => n + f[2], 0);
  if (!pack && bytes > ${HAND_BACK_MAX_FILE_BYTES}) tooLarge("the check handed back " + bytes + " bytes of files, past the ${HAND_BACK_MAX_FILE_BYTES / 1024 ** 2} MiB a cell returns");
  if (pack && bytes > ${HAND_BACK_MAX_UNPACKED_BYTES}) tooLarge("the check handed back " + bytes + " bytes of files, past the ${HAND_BACK_MAX_UNPACKED_BYTES / 1024 ** 2} MiB a cell unpacks");
  // Packed where the hub asked (AFK-12596): one file read whole at a time, each gzipped, refused once the gzips pass the bound.
  let packed = 0;
  for (const [p, full] of found) {
    if (!pack) {
      files.push({ path: p, content: fs.readFileSync(full).toString("base64") });
      continue;
    }
    const gzip = zlib.gzipSync(fs.readFileSync(full));
    packed += gzip.length;
    if (packed > ${HAND_BACK_MAX_FILE_BYTES}) tooLarge("the check handed back " + bytes + " bytes of files, more than ${HAND_BACK_MAX_FILE_BYTES / 1024 ** 2} MiB gzipped, past what a cell returns");
    files.push({ path: p, gzip: gzip.toString("base64") });
  }
  const listed = path.join(dir, "removed");
  const removed = fs.existsSync(listed) ? fs.readFileSync(listed, "utf8").split("\\n").map((l) => l.trim()).filter(Boolean) : [];
  const res = await fetch(process.env.HAND_BACK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files, removed, odd }) });
  if (res.status === 413) tooLarge("the agent refused what was handed back: " + res.status + " " + (await res.text()));
  if (!res.ok) throw new Error("the agent refused what was handed back: " + res.status + " " + (await res.text()));
  console.log("handed back " + files.length + " file(s)" + (pack ? ", " + bytes + " bytes gzipped to " + packed + "," : "") + " and " + removed.length + " removal(s)");
})().catch((e) => { console.error(e.message); process.exit(1); });
`;

export const POD_NAME = /^afk-check-[a-z0-9]{1,16}(-retry)?$/;
/** An eval's pod's name (AFK-4320), in its client's sessions namespace. */
export const EVAL_POD_NAME = /^afk-eval-[a-z0-9]{1,16}$/;
export const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
export const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A report's path in the checkout, as the hub's checks.ts takes it: relative, with no `..` and nothing a shell line could trip on. */
export const REPORT_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0\n\r]{1,400}$/;

// ---------------------------------------------------------------------------
// What a cell keeps of a check's setup (AFK-4099).

/** A `keep:` path as the hub's checks.ts takes it: under the checkout, or under /cache, with no `.`, `..` or empty part. */
export function isKeepPath(p: string): boolean {
  const rel = p.startsWith("/cache/") ? p.slice("/cache/".length) : p;
  return /^[A-Za-z0-9._\/@+-]{1,200}$/.test(rel) && rel.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}
/**
 * The most one kept copy may be where the chart's `keeps.most` names none, as
 * a self-upgrade's old values don't (AFK-8992): past it, the agent refuses
 * the stage. The chart's values.yaml gives its source.
 */
export const KEEP_MAX_BYTES = 8 * 1024 ** 3;

/** A keep's paths as its archive holds them, from `/`: `work/<path>`, or `cache/<path>` for one under /cache. */
export function keepArchivePaths(paths: string[]): string[] {
  return paths.map((p) => {
    if (!isKeepPath(p)) throw new Error(`${p} is not a path a check keeps`);
    return p.startsWith("/cache/") ? `cache/${p.slice("/cache/".length)}` : `work/${p}`;
  });
}

/**
 * The name a kept copy is filed under: the client the agent verified, the
 * product, the repo, the hub's reading of its inputs and the digest setup's
 * image is pinned to, hashed. No pod names one; each is given a token. A
 * pod on the check pods' own pool (AFK-4739) names that pool's
 * architecture too, since setup there installs another architecture's
 * native packages; one on the cell's pool names none, so its copies keep
 * the names they had before that pool.
 */
export function keepKey(clientId: string, keep: Pick<CheckKeep, "product" | "repo" | "inputs" | "paths">, digest: string, arch: string | null = null): string {
  const named = [clientId, keep.product, keep.repo, keep.inputs, digest, keep.paths, ...(arch ? [arch] : [])];
  return createHash("sha256").update(JSON.stringify(named)).digest("hex");
}

/**
 * Where a check's pod runs on the check pods' own pool (AFK-4739): its
 * taint tolerated, its label and its nodes' architecture selected, so the
 * scheduler can't put it anywhere else, and the fence's placing policy,
 * which leaves a pod tolerating one of the cell's pools alone, adds nothing.
 */
export function checksPoolSpec(pool: ChecksPool): { nodeSelector: Record<string, string>; tolerations: Record<string, string>[] } {
  return {
    nodeSelector: { [pool.toleration.key]: pool.toleration.value, "kubernetes.io/arch": pool.arch },
    tolerations: tolerationsOf(pool),
  };
}

/** The prefix a landing's staged copies are filed under, for its client alone. */
export function keepStageOf(clientId: string, landing: string): string {
  return createHash("sha256").update(`${clientId}\0${landing}`).digest("hex").slice(0, 32);
}

/**
 * Restoring a kept copy, before setup: streamed from the agent and unpacked
 * where it was made. Where it doesn't arrive whole, what did arrive is
 * removed, so setup starts from nothing rather than from half.
 */
export function keepFetchScript(url: string, archived: string[], root = "/", words: { restored: string; short: string } = KEEP_FETCH_WORDS): string {
  const remove = archived.map((p) => `"${root}${p}"`).join(" ");
  return [
    `rm -f ${root}scratch/keep.failed`,
    `{ wget -qO- "${url}" || echo 1 > ${root}scratch/keep.failed; } | tar -C ${root} -xf - || echo 1 > ${root}scratch/keep.failed`,
    `if [ -e ${root}scratch/keep.failed ]; then rm -rf ${remove}; echo "${words.short}"; else echo "${words.restored}"; fi`,
    `rm -f ${root}scratch/keep.failed`,
  ].join("\n");
}

/** What `keep-fetch` says once the copy is unpacked whole. */
export const KEEP_RESTORED = "[afk] restored the kept copy";

/** What `keep-fetch` says of setup's copy, whole or not. */
const KEEP_FETCH_WORDS = { restored: KEEP_RESTORED, short: "[afk] the kept copy didn't arrive whole, so setup starts without it" };

/** What `warm-in` says once a check's warm copy is unpacked whole (AFK-13247). */
export const WARM_RESTORED = "[afk] the check starts warm, from what the last landed landing's run of it left";

/** What `warm-in` says of the warm copy, whole or not. */
const WARM_FETCH_WORDS = { restored: WARM_RESTORED, short: "[afk] the warm copy didn't arrive whole, so the check starts cold" };

/**
 * The name a check's warm copy is filed under (AFK-13247): the client the
 * agent verified, the product, the repo, the check, its paths and the hub's
 * reading of its inputs, hashed, so no other client, product, repo or check
 * ever matches it. No pod names one; each is given a token.
 */
export function warmKey(clientId: string, warm: Pick<CheckWarm, "product" | "repo" | "check" | "paths" | "inputs">): string {
  return createHash("sha256").update(JSON.stringify(["warm", clientId, warm.product, warm.repo, warm.check, warm.paths, warm.inputs])).digest("hex");
}

/** Whether a warm copy is one a pod can be made from: a landing, inputs, a check and paths as the hub's checks.ts makes them. */
export function warmRefusal(w: CheckWarm): string | null {
  return WARM_REFUSALS.find(([wrong]) => wrong(w))?.[1] ?? null;
}

/** What makes a warm copy one the hub couldn't have asked for, each with its words. */
const WARM_REFUSALS: [(w: CheckWarm) => boolean, string][] = [
  [(w) => !OUTPUT_LANDING.test(w.landing), "a warm copy's landing is not one the hub names"],
  [(w) => !/^[0-9a-f]{64}$/.test(w.inputs), "a warm copy's inputs are not ones the hub reads"],
  [(w) => !/^[^\n]{1,100}$/.test(String(w.check)), "a warm copy's check is not one a checks file names"],
  [(w) => !Array.isArray(w.paths) || w.paths.length === 0, "a warm copy names no paths"],
  [(w) => w.paths.some((p) => !isKeepPath(p)), "a warm path is not a path in the checkout or under /cache"],
];

/**
 * A kept copy as an image in the cell's Zot (AFK-5239): the cell's node
 * image with the kept archive, as it was staged, as one more layer, so a
 * node pulls it once per key and every check pod on that node copies it
 * from there. One repository per product, each key under a tag of its own,
 * which a pod never names: it names the image by digest.
 */
export function keepLayerRepo(product: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(product)) throw new Error(`${product} is not a product's slug`);
  return `products/${product}/keep`;
}

/** A kept copy's image as a check pod may name it: under a product's `keep` repository in the cell's Zot, by digest alone. */
export function isKeepLayer(cfg: Pick<Config, "zotHost">, image: string): boolean {
  return image.startsWith(`${cfg.zotHost}/`) && /^products\/[a-z0-9][a-z0-9-]{0,62}\/keep@sha256:[0-9a-f]{64}$/.test(image.slice(cfg.zotHost.length + 1));
}

/** Where `keep-copy` mounts the pod's own volumes, beside the layer's copy at `/work` and `/cache`. */
export const KEEP_COPY_DIR = "/afk-keep";

/**
 * How many readers `keep-copy` runs ahead of its copy (AFK-8719). `cp -a`
 * reads one file at a time, so where the layer's files have left the node's
 * page cache it waits on the disk for each. On a wkdevsquad node's P30, under
 * Alpine's busybox, afk's node_modules (50,544 files, 1.1 GB) copied in
 * 21.8 s cold and 8.1 s warm, writes flushed, and 11.9 s cold and 8.0 s warm
 * with three readers beside it. Three read it cold in about 5.2 s, a little
 * faster than the 7 s a warm copy takes on the pool, so what they have read
 * and cp hasn't yet comes to about 300 MB by the end, inside the container's
 * 512Mi, which counts it; sixteen read it in 3.4 s, a lead the limit would
 * reclaim from just ahead of cp.
 */
export const KEEP_READ_LANES = 3;

/**
 * Copying a kept copy from its image's layer (AFK-5239), before setup:
 * each kept path the layer holds, from the container's own root into the
 * pod's own volume, so what a check writes there goes with its pod and the
 * layer stays as it was. Readers beside it read the same files in cp's own
 * order (AFK-8719), quietly, so a reader that fails only leaves cp to read
 * from the disk as before, and the copy waits for them before it says how
 * it went. Where a copy fails, what it copied is removed, so setup starts
 * from nothing rather than from half, as a fetch's does.
 */
export function keepCopyScript(archived: string[], root = "/", to = `${KEEP_COPY_DIR}/`): string {
  const remove = archived.map((p) => `"${to}${p}"`).join(" ");
  const listed = archived.map((p) => `[ ! -e "${root}${p}" ] || find "${root}${p}" -type f -print0`).join("; ");
  return [
    "failed=''",
    `( ${listed}; ) 2>/dev/null | xargs -0 -r -P ${KEEP_READ_LANES} -n 64 cat >/dev/null 2>&1 &`,
    ...archived.map((p) => `if [ -e "${root}${p}" ]; then mkdir -p "$(dirname "${to}${p}")" && cp -a "${root}${p}" "$(dirname "${to}${p}")/" || failed=1; fi`),
    "wait",
    `if [ -n "$failed" ]; then rm -rf ${remove}; echo "[afk] the kept copy couldn't be copied from its image on this node, so setup starts without it"; else echo "${KEEP_COPIED}"; fi`,
  ].join("\n");
}

/** What `keep-copy` says once the copy is in the pod's own volumes. */
export const KEEP_COPIED = "[afk] copied the kept copy from its image on this node, pulled from the cell's Zot";

/**
 * Where a check pod mounts its kept copy's image read-only (AFK-13785), as
 * an image volume: the node unpacks the image once for every pod on it, so
 * the pods share its bytes rather than each writing its own 1.1 GB of afk's
 * node_modules onto the node's one disk, which copies at once on a node
 * share (AFK-9456). Inside the first kept path in the checkout, so every
 * file a link names is under the project's root, as Turbopack asks, and
 * under a `node_modules`, which every tool's walk passes over; under
 * `/afk-kept` where no kept path is in the checkout. Every container from
 * `keep-copy` on that reads the pod's work or cache mounts it there, since
 * the links name it.
 */
export function keepMountOf(archived: string[]): string {
  const inWork = archived.find((p) => p.startsWith("work/"));
  return inWork ? `/${inWork}/${KEEP_MOUNT_DIR}` : `/${KEEP_MOUNT_DIR.slice(1)}`;
}

/** The mount's own directory, which `keep-copy` neither copies nor removes. */
export const KEEP_MOUNT_DIR = ".afk-kept";

/**
 * Linking a kept copy from its image (AFK-13785), before setup: each kept
 * path's directories made in the pod's own volume, its links copied as
 * links, and each file a link to the same file under the mount, but a file
 * directly in a kept path, or directly in a dot directory there, copied. A
 * tool keeps its own records there (pnpm's `.modules.yaml` and
 * `.pnpm/lock.yaml`, npm's `.package-lock.json`) and rewrites them in place,
 * through a link too, which the read-only mount refuses. Each bin the
 * manifest at a package's root names is copied too, as pnpm reads it (`bin`, else
 * every file under `directories.bin`, inside the package; a manifest it
 * can't read names none): pnpm's install chmods each on every run, up to
 * date or not, and a chmod follows a link to the mount (AFK-13976). Every
 * other file of a package is a link, so each resolves to one path under
 * the mount however it is reached, and no module or type loads twice; a
 * bin, its own copy, is reached only through the pod's tree. Read on afk's
 * node_modules (52,277 files), each link a block of its own past ext4's 60
 * bytes: 0.2 GB written where a copy writes 1.3. A file a check rewrites in
 * place under a package is refused, as it would be in the image; one it
 * replaces, or adds, is its own. It reads the image at its own root, since
 * `keep-copy` runs the image itself, and links only where its own mount of
 * the image holds the image. Where a link fails, what it made is removed,
 * so setup starts from nothing, as a copy's failure does.
 */
export function keepLinkScript(archived: string[], at: { root?: string; to?: string; mount?: string; seen?: string } = {}): string {
  const { root = "/", to = `${KEEP_COPY_DIR}/`, mount = `${keepMountOf(archived)}/` } = at;
  const seen = at.seen ?? `${to}${mount.slice(1)}`;
  const link = `KEEP_ROOT="${root}" KEEP_TO="${to}" KEEP_MOUNT="${mount}" KEEP_PATHS="${archived.join(" ")}" node -e '${KEEP_LINK_SCRIPT}'`;
  return [`if [ -n "$(ls -A "${seen}" 2>/dev/null)" ]; then ${link}`, "else", `echo "${KEEP_UNMOUNTED}"`, keepCopyScript(archived, root, to), "fi"].join("\n");
}

/**
 * What `keep-copy` says where the image's volume holds nothing, as where a
 * cluster's ImageVolume gate is off and its API server or kubelet leaves the
 * mount empty (AFK-10743): it copies the whole tree instead, as before.
 */
export const KEEP_UNMOUNTED = "[afk] the kept copy's image isn't mounted on this node, so it is copied whole";

/** What `keep-copy` says once the kept copy is linked into the pod's own volumes. */
export const KEEP_LINKED = "[afk] linked the kept copy from its image on this node, pulled from the cell's Zot";

/**
 * The link, in the node image the keep's image is made from, with no fork a
 * file. A record is read and written whole where it is small: Node's
 * copyFile took 1.6 ms a file on ext4 in a Do's pod.
 */
export const KEEP_LINK_SCRIPT = `const fs = require("fs"); const path = require("path"); const { KEEP_ROOT: root, KEEP_TO: to, KEEP_MOUNT: mount, KEEP_PATHS: paths } = process.env; const own = "${KEEP_MOUNT_DIR}"; const bins = new Set(); const atPackage = (rel) => { const p = rel.split("/"); const i = p.lastIndexOf("node_modules"); return i >= 0 && (p.length - i === 2 ? !/^[.@]/.test(p[i + 1]) : p.length - i === 3 && p[i + 1].startsWith("@")); }; const binsOf = (rel) => { try { const m = JSON.parse(fs.readFileSync(root + rel + "/package.json", "utf8")); if (!m || typeof m !== "object") return; const add = (p) => { const n = path.posix.normalize(rel + "/" + p); if (n.startsWith(rel + "/")) bins.add(n); }; const all = (d) => { for (const e of fs.readdirSync(root + d, { withFileTypes: true })) if (e.isDirectory()) all(d + "/" + e.name); else bins.add(d + "/" + e.name); }; if (typeof m.bin === "string" && m.bin) add(m.bin); else if (m.bin && typeof m.bin === "object") { for (const p of Object.values(m.bin)) if (typeof p === "string") add(p); } else if (m.directories && typeof m.directories.bin === "string") { const d = path.posix.normalize(rel + "/" + m.directories.bin); if (d.startsWith(rel + "/") && fs.existsSync(root + d)) all(d); } } catch {} }; const one = (rel, depth, record) => { const a = root + rel; const b = to + rel; const st = fs.lstatSync(a); if (st.isDirectory()) { fs.mkdirSync(b, { recursive: depth === 0 }); const names = fs.readdirSync(a); if (names.includes("package.json") && atPackage(rel)) binsOf(rel); for (const n of names) if (depth > 0 || n !== own) one(rel + "/" + n, depth + 1, depth === 0 || (depth === 1 && rel.split("/").pop().startsWith("."))); fs.chmodSync(b, st.mode & 0o7777); } else if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(a), b); else if (record || depth === 0 || bins.has(rel)) { if (st.size > 65536) fs.copyFileSync(a, b); else fs.writeFileSync(b, fs.readFileSync(a)); fs.chmodSync(b, st.mode & 0o7777); fs.utimesSync(b, st.atime, st.mtime); } else fs.symlinkSync(mount + rel, b); }; const kept = paths.split(" ").filter((p) => fs.existsSync(root + p)); const undo = (p) => { const b = to + p; try { if (!fs.lstatSync(b).isDirectory()) return fs.rmSync(b); for (const n of fs.readdirSync(b)) if (n !== own) fs.rmSync(b + "/" + n, { recursive: true, force: true }); } catch {} }; try { for (const p of kept) one(p, 0, false); console.log(${JSON.stringify(KEEP_LINKED).replace(/'/g, "\\u0027")}); } catch (e) { for (const p of kept) undo(p); console.log("[afk] the kept copy couldn\\u0027t be linked from its image on this node, so setup starts without it: " + e.message); }`;

/**
 * Sending what setup made back to the agent, straight after setup and
 * before the check runs: archived whole first, so a copy cut short never
 * goes, then posted with its length. It never fails the check.
 */
export function keepStageScript(url: string, archived: string[], root = "/"): string {
  return [
    "list=''",
    ...archived.map((p) => `[ -e "${root}${p}" ] && list="$list ${p}"`),
    `if [ -z "$list" ]; then echo "[afk] setup made none of the paths keep: names, so nothing is kept"; exit 0; fi`,
    `if tar -C ${root} -cf ${root}scratch/keep.tar $list; then KEEP_FILE="${root}scratch/keep.tar" KEEP_URL="${url}" node -e '${KEEP_STAGE_SCRIPT}' || true; else echo "[afk] what setup made could not be archived, so nothing is kept"; fi`,
    `rm -f ${root}scratch/keep.tar`,
    "exit 0",
  ].join("\n");
}

/** The stage's upload, in the node image: the archive, with its length, so the agent keeps only a whole one; an answer cut short says nothing was kept (AFK-8646). */
export const KEEP_STAGE_SCRIPT = `const fs = require("fs"); const http = require("http"); const f = process.env.KEEP_FILE; const size = fs.statSync(f).size; let failed = false; const fail = (e) => { if (!failed) console.log("[afk] nothing kept: " + e.message); failed = true; }; const r = http.request(process.env.KEEP_URL, { method: "POST", headers: { "content-type": "application/x-tar", "content-length": size } }, (res) => { let t = ""; res.on("error", fail); res.on("data", (c) => (t += c)); res.on("end", () => console.log("[afk] " + (res.statusCode === 200 ? "sent what setup made, to be kept once this landing lands" : "nothing kept: " + t.trim()))); }); r.on("error", fail); fs.createReadStream(f).pipe(r);`;

// ---------------------------------------------------------------------------
// What a run's checks keep for each other (AFK-4127).

/** A check's name as a run's outputs name it: the checks file's own names, as the hub's checks.ts takes them. */
const OUTPUT_CHECK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** A run's group, as the hub mints it: hex. */
const OUTPUT_GROUP = /^[0-9a-f]{16,64}$/;
/** A landing's id, as the hub names it in a reuse (AFK-4128). */
const OUTPUT_LANDING = /^[A-Za-z0-9-]{1,64}$/;

/**
 * The name what one check of a run keeps is filed under: the client the
 * agent verified, the product, the repo, the run's group and the check,
 * hashed. Filed beside the group's prefix (`keepStageOf`), so settling the
 * group finds every check's. No pod names one; each is given a token.
 */
export function outputKey(clientId: string, outputs: Pick<CheckOutputs, "product" | "repo" | "group">, check: string): string {
  return createHash("sha256").update(JSON.stringify(["output", clientId, outputs.product, outputs.repo, outputs.group, check])).digest("hex");
}

/**
 * The key a keyed check's published output is kept under (AFK-4128): the
 * client this agent verified, the product, the repo, the check, its kept
 * paths, the hub's reading of its inputs and the digest its image has in the
 * cell's Zot, so no other client, product, repo or image ever matches it.
 */
export function reuseKey(clientId: string, outputs: Pick<CheckOutputs, "product" | "repo" | "check" | "keep">, inputs: string, digest: string, setupDigest: string | null = null): string {
  return createHash("sha256").update(JSON.stringify(["reuse", clientId, outputs.product, outputs.repo, outputs.check, outputs.keep, inputs, digest, setupDigest])).digest("hex");
}

/** Whether a run's outputs are ones a pod can be made from: names, a group and paths as the hub's checks.ts takes them. */
export function outputsRefusal(o: CheckOutputs): string | null {
  if (!OUTPUT_GROUP.test(o.group)) return "a run's group is not one the hub mints";
  if (!OUTPUT_CHECK.test(o.check) || o.needs.some((n) => !OUTPUT_CHECK.test(n.check))) return "a check's name is not one a checks file takes";
  if ([...o.keep, ...o.needs.flatMap((n) => n.paths)].some((p) => !isKeepPath(p))) return "a kept path is not a path in the checkout or under /cache";
  if (o.reuse && (o.keep.length === 0 || !/^[0-9a-f]{64}$/.test(o.reuse.inputs) || !/^[0-9a-f]{7,64}$/.test(o.reuse.from) || (o.reuse.landing !== undefined && !OUTPUT_LANDING.test(o.reuse.landing)))) return "a check's reuse is not one the hub makes";
  return null;
}

/** What `keep-out` says once what the check keeps reached the agent whole. */
export const OUTPUT_SENT = "[afk] sent what the check keeps, for the checks that need it";

/**
 * Unpacking what each need kept (AFK-4127), after setup and before the
 * check: streamed from the agent on each need's read token and unpacked
 * where it was made. Unlike setup's copy, nothing stands in for one that
 * doesn't arrive whole, so the pod ends there and the check never runs.
 */
export function outputsInScript(needs: { check: string; url: string; archived: string[] }[], root = "/"): string {
  return [
    "set -e",
    ...needs.flatMap((n) => [
      `rm -f ${root}scratch/in.failed`,
      `{ wget -qO- "${n.url}" || echo 1 > ${root}scratch/in.failed; } | tar -C ${root} -xf - || echo 1 > ${root}scratch/in.failed`,
      `if [ -e ${root}scratch/in.failed ]; then rm -f ${root}scratch/in.failed; echo "[afk] what ${n.check} keeps didn't arrive whole, so the check doesn't run"; exit 1; fi`,
      `echo "[afk] unpacked what ${n.check} keeps"`,
    ]),
  ].join("\n");
}

/**
 * The script of a container beside a check that sends paths it made once
 * it ends 0 ({@link KEEP_OUT_SCRIPT}), saying each end in the words given:
 * `keep-out`'s and, for what a check starts from warm, `warm-out`'s
 * (AFK-13247).
 */
export function keepOutScript(words: KeepOutWords): string {
  return `
const fs = require("fs"), http = require("http"), { execFileSync } = require("child_process");
const code = process.env.KEEP_CODE, paths = JSON.parse(process.env.KEEP_PATHS), tarFile = process.env.KEEP_FILE, root = process.env.KEEP_ROOT || "/";
const wait = () => new Promise((r) => setTimeout(r, 1000));
(async () => {
  while (!fs.existsSync(code)) await wait();
  if (fs.readFileSync(code, "utf8").trim() !== "0") return console.log(${JSON.stringify(words.failed)});
  const list = paths.filter((p) => fs.existsSync(root + p));
  if (list.length === 0) return console.log(${JSON.stringify(words.none)});
  try {
    execFileSync("tar", ["-C", root, "-cf", tarFile, ...list], { stdio: "inherit" });
  } catch {
    return console.log(${JSON.stringify(words.unarchived)});
  }
  const size = fs.statSync(tarFile).size;
  await new Promise((resolve) => {
    let failed = false;
    const fail = (e) => {
      if (!failed) console.log(${JSON.stringify(words.unsent)} + e.message);
      failed = true;
      resolve();
    };
    const r = http.request(process.env.KEEP_URL, { method: "POST", headers: { "content-type": "application/x-tar", "content-length": size } }, (res) => {
      let t = "";
      res.on("error", fail);
      res.on("data", (c) => (t += c));
      res.on("end", () => {
        console.log(res.statusCode === 200 ? ${JSON.stringify(words.sent)} : ${JSON.stringify(words.untaken)} + t.trim());
        resolve();
      });
    });
    r.on("error", fail);
    fs.createReadStream(tarFile).pipe(r);
  });
  fs.rmSync(tarFile, { force: true });
})();
`;
}

/** What `keep-out` says at each end: sent, or why not. */
export interface KeepOutWords {
  sent: string;
  failed: string;
  none: string;
  unarchived: string;
  unsent: string;
  untaken: string;
}

/**
 * Sending what the check keeps (AFK-4127), from a container beside it that
 * holds the token the check never sees: it waits for the check to say how
 * it ended, and only on 0 archives the paths whole and posts them with
 * their length. A path the check didn't make is left out, and none at all
 * sends nothing, which its needers then can't run without.
 */
export const KEEP_OUT_SCRIPT = keepOutScript({
  sent: OUTPUT_SENT,
  failed: "[afk] the check failed, so nothing it keeps is sent",
  none: "[afk] the check made none of the paths its keep: names, so nothing is sent",
  unarchived: "[afk] what the check keeps could not be archived, so nothing is sent",
  unsent: "[afk] nothing it keeps was sent: ",
  untaken: "[afk] nothing it keeps was taken: ",
});

/** What `warm-out` says once a check's warm paths reached the agent whole (AFK-13247). */
export const WARM_SENT = "[afk] sent what the check starts from warm, to be kept once this landing lands";

/** Sending a check's warm paths (AFK-13247): `keep-out`'s script, in its own words. */
export const WARM_OUT_SCRIPT = keepOutScript({
  sent: WARM_SENT,
  failed: "[afk] the check failed, so nothing is sent to start from warm",
  none: "[afk] the check made none of the paths its warm: names, so nothing is sent",
  unarchived: "[afk] what the check starts from warm could not be archived, so nothing is sent",
  unsent: "[afk] nothing was sent to start from warm: ",
  untaken: "[afk] nothing was taken to start from warm: ",
});

/**
 * One check's pod, in the client's checks namespace:
 * 1. `tree` fetches the candidate's tree, and each repo it mounts, from the
 *    agent's tree forwarder into the pod's own volumes;
 * 2. `setup`, where the file has one, runs it in the checkout, under the
 *    file's memory. Where the agent keeps a copy of what setup made for
 *    the pod's key (`keep`, AFK-4099), `keep-copy` copies it first from its
 *    image in the cell's Zot, named by digest (AFK-5239), or, where it has
 *    no image, `keep-fetch` restores it on a read-only token of the pod's
 *    own; where it keeps none and the hub named
 *    a landing, `keep-stage` sends what setup made back straight after it,
 *    on another, before the check runs;
 * 3. each service runs beside the check as a sidecar, on the pod's loopback,
 *    reached by its name and aliases (the pod's hosts file), and the check
 *    starts once each has passed its health check;
 * 4. `check` runs the check's command, under its own memory and CPU;
 * 5. where the hub asked for a hand-back and the agent minted it a token
 *    (`handBack`, AFK-2585), the check gets an empty directory at
 *    `AFK_HANDS_BACK` and writes its exit code where `hand-back`, beside
 *    it, waits for it: on 0, that container posts the directory to the
 *    agent's forwarder under the token. The check never sees the token;
 * 6. where the hub asked for a report too (`args.report`, AFK-3178), the
 *    check copies it as it ends, passed or failed, into an empty directory
 *    at `REPORT_DIR`, and `hand-back` posts that copy first, under the same
 *    token, at `/reports/<token>`. A report alone gets the same container,
 *    with no hand-back directory;
 * 7. where the check needs checks that keep paths (`outputs`, AFK-4127),
 *    `keep-in` unpacks what each kept after setup, on read tokens of the
 *    pod's own, and the pod ends there where one doesn't arrive whole;
 *    where it keeps paths itself, the check writes its exit code as a
 *    hand-back's does, and `keep-out`, beside it, sends those paths to the
 *    agent on 0, on a stage token the check never sees;
 * 8. where a record run's journey runs on a terminal (AFK-3699), `pty`
 *    copies the runner image's static busybox to an empty directory the
 *    check mounts read-only at `PTY_DIR`, for `script`'s pty; where it
 *    records http, `afk-webhooks` names the pod's loopback, where the
 *    check's recording proxy receives the services' webhooks.
 *
 * It runs on the cell's pool, or, where the agent puts it on the check pods'
 * own pool (`onPool`, AFK-4739), on that pool's nodes of its architecture,
 * or on the environments' pool where only that pool has nodes of the
 * architecture it names (`toEnvironments`, AFK-12688).
 *
 * Every image comes through the cell's Zot, which the check finds named in
 * `AFK_CELL_ZOT`, pulled with its client's reader (AFK-6259). No service
 * account token or host path is mounted, and no secret but that reader, to
 * a scan that reads the cell's Zot itself (`AFK_CELL_ZOT_READ`).
 *
 * Where the cell runs a gateway (AFK-1457), setup and the check leave only
 * through it, with the run's own token, and resolve only cluster names
 * (`net`); a check with no token isn't run, rather than run open.
 */
/**
 * Where an eval's pod runs (AFK-4320): the cell's eval pool and its
 * RuntimeClass. Refused where the cell names no eval pool, where the run
 * goes out without its session's eval token, and for any part of a check
 * an eval has no use for.
 */
function evalPlace(cfg: Config, args: CheckArgs, way: WayOut): Evals {
  if (!cfg.evals) throw new Error("this cell names no eval pool, so it runs no eval");
  if (!way.gateway || !cfg.gateway) throw new Error("an eval runs only through its cell's gateway, on its session's token");
  if (evalExtras(args)) throw new Error("an eval's run names its tree, setup, command and report alone");
  return cfg.evals;
}

/** Whether an eval's run names anything but its tree, setup, command and report. */
function evalExtras(args: CheckArgs): boolean {
  return [args.hold, args.handsBack, args.record !== undefined, args.compose, args.kit !== undefined, args.keep, args.outputs, args.services.length > 0, args.repos.length > 0].some(Boolean);
}

/**
 * The check pods' own pool a check runs on, where the cell names one
 * (AFK-4739): a check that neither records nor holds (those stay on the
 * cell's pool), nor runs an eval (the eval pool, AFK-4320), nor is asked
 * onto the cell's own pool (the lander's secrets scan, AFK-5380).
 */
export function checksPoolFor<P>(pool: P | null, args: Pick<CheckArgs, "record" | "hold" | "eval" | "cellPool">): P | null {
  return pool && args.record === undefined && args.hold !== true && args.eval !== true && args.cellPool !== true ? pool : null;
}

/**
 * Where a check's pod runs that isn't on the check pods' own pool: the
 * cell's pool, but a journey's record run (a recording or a replay) on a
 * cell whose sessions and checks share one pool goes to the environments'
 * pool where the cell names one (AFK-5532), as arm64 as before, never to
 * the shared pool's nodes.
 */
export function recordPool(cfg: Pick<Config, "nodeSelector" | "toleration" | "checksPool" | "sessions" | "environmentsPool">, args: Pick<CheckArgs, "record">): Placement {
  if (args.record !== undefined && cfg.environmentsPool && sharedPool(cfg)) return cfg.environmentsPool;
  return burstPool(cfg);
}

/** The CPU architectures a check may name (AFK-6471), as `kubernetes.io/arch` names them. */
export const CHECK_ARCHES = new Set(["arm64", "amd64"]);

/**
 * A pool's placement pinned to the architecture a check names (AFK-6471),
 * so its pod lands on no node of another; as it is where it names none.
 */
export function archPinned<T extends { nodeSelector?: Record<string, string> }>(spec: T, arch: string | undefined): T {
  if (arch === undefined) return spec;
  if (!CHECK_ARCHES.has(arch)) throw new Error(`${arch} is no architecture a check's pod may name`);
  return { ...spec, nodeSelector: { ...spec.nodeSelector, "kubernetes.io/arch": arch } };
}

/**
 * Whether a check's pod may run on the check pods' own pool (AFK-6471): its
 * nodes are of one architecture, so only a check naming none or that one.
 */
export function checksPoolTakes(pool: Pick<ChecksPool, "arch">, args: Pick<CheckArgs, "arch">): boolean {
  return args.arch === undefined || args.arch === pool.arch;
}

/** What setup made, restored and sent back on tokens of the pod's own (AFK-4099): `layer` an image of its own (AFK-5239). */
export interface KeepTokens {
  read: string | null;
  stage: string | null;
  layer?: string | null;
}

/** What a landing's check starts from warm and sends back, on tokens of the pod's own (AFK-13247). */
export interface WarmTokens {
  read: string | null;
  stage: string | null;
}

/** What a check's needs kept, and what it keeps, each on tokens of the pod's own (AFK-4127). */
export interface OutputTokens {
  stage: string | null;
  reads: { check: string; token: string; paths: string[] }[];
}

/** What a check's pod takes beside its cell, its client and its check, each null (or `landing`) where left out. */
export interface CheckPodOpts {
  /** The cell's resolver and fence (AFK-1457), wherever it runs a gateway. */
  net?: FencedNet | null;
  gatewayCa?: string | null;
  /** The token the agent minted for what the check hands back (AFK-2585). */
  handBack?: string | null;
  keep?: KeepTokens | null;
  outputs?: OutputTokens | null;
  warm?: WarmTokens | null;
  /** The check pods' own pool, where the agent puts it there (AFK-4739). */
  onPool?: ChecksPool | null;
  /** The environments' pool, where the agent puts a check there for its architecture (AFK-12688). */
  toEnvironments?: boolean;
  /**
   * On a pool shared with sessions (AFK-5532), `check` until its wait for a
   * node is over, then `landing`; beside Dos whose room is fixed
   * (AFK-14623), `fixed-check` throughout (AFK-14862), or `check` where the
   * fence doesn't make that yet; a Verify ask's own pod `do` where it
   * runs among Dos with no check class (AFK-14079), as {@link checkPodClass}
   * says.
   */
  cls?: CheckPodClass;
}

/** The classes a check's pod is made in. */
export type CheckPodClass = "landing" | "check" | "fixed-check" | "do";

/**
 * The class a check's pod is made in, at first and once it falls back:
 * `fixed-check` where the pod runs on the cell's own pool among Dos whose
 * room is fixed ({@link fixedRoom}) and the fence makes that class (AFK-14862),
 * which ranks above a conversation, so none preempts the check while it
 * runs, and evicts nobody; `check`, which evicts nobody either, where the
 * fence makes it and the pod runs among Dos, on a pool shared with sessions
 * (AFK-5532), which it leaves after its wait, or on a fixed room whose
 * fence doesn't make `fixed-check` yet (AFK-14623); a Verify ask's own pod
 * (`evictsNoDo`) in `do`, which preempts nobody either, wherever else it
 * runs among Dos, never in `landing` (AFK-14079); and `landing` otherwise,
 * on a checks pool of its own included.
 */
export function checkPodClass(args: Pick<CheckArgs, "evictsNoDo">, at: { onPool: boolean; shared: boolean; fixed: boolean; checkClass: boolean; fixedCheckClass: boolean }): CheckPodClass {
  return takesFixedCheck(at) ? "fixed-check" : classBesideDos(args, at);
}

/** Whether a check's pod takes `fixed-check` (AFK-14862): on the cell's own pool beside Dos whose room is fixed, once the fence makes it; a pool shared with them keeps its own wait. */
function takesFixedCheck(at: { onPool: boolean; fixed: boolean; fixedCheckClass: boolean }): boolean {
  if (at.onPool) return false;
  return at.fixed && at.fixedCheckClass;
}

/** {@link checkPodClass} where `fixed-check` isn't taken: `check`, `do` or `landing`, as it says. */
function classBesideDos(args: Pick<CheckArgs, "evictsNoDo">, at: { onPool: boolean; shared: boolean; fixed: boolean; checkClass: boolean }): CheckPodClass {
  // Among Dos: on the cell's pool, or on a pool its sessions share.
  const amongDos = !at.onPool || at.shared;
  // Beside Dos that can't make room by adding a node: a pool they share, or a fixed room.
  const waitsForRoom = at.shared || at.fixed;
  const madeHere = amongDos && at.checkClass;
  if (madeHere && waitsForRoom) return "check";
  return args.evictsNoDo && amongDos ? "do" : "landing";
}

/** Each part of a check's pod, read once from its check and what the agent gave it. */
interface CheckParts {
  cfg: Config;
  args: CheckArgs;
  net: FencedNet | null;
  gatewayCa: string | null;
  handBack: string | null;
  onPool: ChecksPool | null;
  toEnvironments: boolean;
  cpuDefault: number | null;
  outStage: { token: string; archived: string[] } | null;
  outReads: { check: string; url: string; archived: string[] }[];
  coded: boolean;
  kept: (KeepTokens & { archived: string[] }) | null;
  warmed: (WarmTokens & { archived: string[] }) | null;
  report: string | null;
  recording: boolean;
  composer: string | null;
  pty: boolean;
  webhooks: boolean;
  files: string | null;
  kit: boolean;
  changed: boolean;
  readsZot: boolean;
  way: WayOut;
  evals: Evals | null;
  names: string[];
  fenced: Record<string, string> | null;
  env: Record<string, any>[];
  hardened: Record<string, any>;
}

// Each a fresh object, as each pod's own.
const workMount = () => ({ name: "work", mountPath: "/work" });
const cacheMount = () => ({ name: "cache", mountPath: "/cache" });
const scratchMount = () => ({ name: "scratch", mountPath: "/scratch" });
const keepResources = () => ({ requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "512Mi" } });

export function checkPod(cfg: Config, client: CellClient, args: CheckArgs, opts: CheckPodOpts = {}): Record<string, any> {
  checkPodRefusals(cfg, args, opts);
  const p = checkParts(cfg, client, args, opts);
  const ns = p.evals ? namespacesOf(cfg, client).sessions : namespacesOf(cfg, client).checks;
  // Room for setup and the check, each up to the check's timeout, and their pulls.
  const deadline = Math.ceil(((args.setup ? 2 : 1) * args.timeoutMs) / 1000) + 600;
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: args.name, namespace: ns, labels: checkLabels(cfg, client, p), ...candidateAnnotation(args) },
    spec: {
      restartPolicy: "Never",
      ...priorityClass(cfg, p.evals ? "do" : (opts.cls ?? "landing")),
      automountServiceAccountToken: false,
      ...pullSecrets(cfg),
      enableServiceLinks: false,
      activeDeadlineSeconds: deadline,
      ...(p.evals ? { runtimeClassName: p.evals.runtimeClass } : sandboxSpec(cfg)),
      terminationGracePeriodSeconds: 10,
      // An eval's every container runs as uid 1000, its files its own (AFK-4320).
      securityContext: p.evals
        ? { seccompProfile: { type: "RuntimeDefault" }, runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, fsGroup: 1000 }
        : { seccompProfile: { type: "RuntimeDefault" } },
      ...checkPodNet(p),
      ...checkPlacement(p),
      volumes: checkVolumes(p),
      initContainers: withKeptMount(p, checkInitContainers(p)),
      containers: withKeptMount(p, [checkContainer(p), ...checkHelpers(p)], false),
    },
  };
}

/** A check's names and tokens, each refused where it isn't one the hub may name. */
function checkPodRefusals(cfg: Config, args: CheckArgs, opts: CheckPodOpts): void {
  podNameRefusal(args);
  if (!TOKEN.test(args.tree) || !args.repos.every(repoNamed)) throw new Error("a tree the hub named is not a token");
  if (!tokenOrNull(opts.handBack ?? null)) throw new Error("a hand-back's token is not a token");
  runRefusals(args);
  keepRefusals(cfg, opts);
  if (args.record !== undefined && !args.compose) throw new Error("a record run names no runner image to compose it with");
}

function podNameRefusal(args: CheckArgs): void {
  const evals = args.eval === true;
  if (!(evals ? EVAL_POD_NAME : POD_NAME).test(args.name)) throw new Error(`${args.name} is not a${evals ? "n eval" : " check"} pod's name`);
}

function repoNamed(r: { tree: string; name: string }): boolean {
  return TOKEN.test(r.tree) && REPO_NAME.test(r.name);
}

/** A report's path, a record run's kit and recording, and a landing's changed paths, each refused where it isn't one. */
function runRefusals(args: CheckArgs): void {
  if (args.report !== undefined && !REPORT_PATH.test(args.report)) throw new Error("a report's path is not a path in the checkout");
  if (!tokenOrAbsent(args.kit) || !tokenOrAbsent(args.record)) throw new Error("a record run's kit or recording is not a token");
  if (!tokenOrAbsent(args.changed)) throw new Error("a landing's changed paths are not a token");
}

/** Whether a token the hub may leave out is one, or is left out: a `null` from the hub is refused. */
function tokenOrAbsent(token: string | undefined): boolean {
  return token === undefined || TOKEN.test(token);
}

/** Whether a token the agent names, null for none, is one: an undefined one is refused. */
function tokenOrNull(token: string | null): boolean {
  return token === null || TOKEN.test(token);
}

/** What a check keeps and reads back, refused where a token isn't one or a kept copy's image isn't the agent's. */
function keepRefusals(cfg: Config, opts: CheckPodOpts): void {
  const { keep, outputs } = opts;
  if (!keepTokensNamed(keep)) throw new Error("a keep's token is not a token");
  if (!keepTokensNamed(opts.warm)) throw new Error("a warm copy's token is not a token");
  if (keep?.layer && !isKeepLayer(cfg, keep.layer)) throw new Error("a kept copy's image is not one the agent made, by digest");
  if (outputs && !outputTokensNamed(outputs)) throw new Error("a kept output's token is not a token");
}

/** Whether a keep's tokens, or a warm copy's (AFK-13247), are tokens, where it has any. */
function keepTokensNamed(keep?: KeepTokens | WarmTokens | null): boolean {
  return !keep || (tokenOrNull(keep.read) && tokenOrNull(keep.stage));
}

function outputTokensNamed(outputs: OutputTokens): boolean {
  return tokenOrNull(outputs.stage) && outputs.reads.every((r) => TOKEN.test(r.token) && OUTPUT_CHECK.test(r.check));
}

function checkParts(cfg: Config, client: CellClient, args: CheckArgs, opts: CheckPodOpts): CheckParts {
  const given = { net: opts.net ?? null, gatewayCa: opts.gatewayCa ?? null, handBack: opts.handBack ?? null, onPool: opts.onPool ?? null, toEnvironments: opts.toEnvironments === true };
  const kept = keptParts(cfg, args, opts);
  const recorded = recordParts(cfg, args, given.handBack, kept);
  const fence = fenceParts(cfg, client, args, given.net);
  const env = envParts(cfg, args, { gatewayCa: given.gatewayCa, gateway: fence.way.gateway, evals: fence.evals !== null, webhooks: recorded.webhooks });
  return { cfg, args, ...given, cpuDefault: cpuDefaultOf(args, given.onPool), ...kept, ...recorded, ...fence, ...env };
}

// A landing's or a scan's check pod on the checks pool: each container naming no cpu asks one CPU as request and limit (AFK-4435).
// Only there (AFK-5387): a pod on the cell's own pool, in a cell with no checks pool or a head that fell back, keeps the small
// request with no limit, as do a record run (a recording or a replay) and a held pod; an eval sizes its own.
function cpuDefaultOf(args: CheckArgs, onPool: ChecksPool | null): number | null {
  return onPool && args.record === undefined && args.hold !== true && args.eval !== true ? CHECK_CPU_MILLIS : null;
}

/** What its needs kept, and what it keeps, each on tokens of the pod's own (AFK-4127): only where the hub asked for them. */
function keptParts(cfg: Config, args: CheckArgs, opts: CheckPodOpts): Pick<CheckParts, "outStage" | "outReads" | "kept" | "warmed" | "kit" | "changed"> {
  const { keep, outputs } = opts;
  const keepsOut = Boolean(outputs?.stage) && (args.outputs?.keep.length ?? 0) > 0;
  const outStage = keepsOut ? { token: outputs!.stage!, archived: keepArchivePaths(args.outputs!.keep) } : null;
  const outReads = (outputs?.reads ?? []).map((r) => ({ check: r.check, url: `http://${cfg.serviceHost}:${TREE_PORT}/keeps/${r.token}`, archived: keepArchivePaths(r.paths) }));
  // What setup made, restored on a read-only token of the pod's own and sent back on another (AFK-4099).
  const kept = keep && args.keep && args.setup ? { ...keep, archived: keepArchivePaths(args.keep.paths) } : null;
  // A landing's changed paths (AFK-3257), for the check's container alone.
  return { outStage, outReads, kept, warmed: warmedOf(args, opts.warm), kit: args.kit !== undefined, changed: args.changed !== undefined };
}

/** What a landing's check starts from warm, and sends back once it passes (AFK-13247): only where the hub asked and the agent gave it a token. */
function warmedOf(args: CheckArgs, warm?: WarmTokens | null): CheckParts["warmed"] {
  const tokens = warm?.read || warm?.stage;
  if (!args.warm || !tokens) return null;
  return { ...warm!, archived: keepArchivePaths(args.warm.paths) };
}

/** What the check hands back: its files, its report and its recording, each where the hub asked for it. */
function recordParts(
  cfg: Config,
  args: CheckArgs,
  handBack: string | null,
  sends: Pick<CheckParts, "outStage" | "warmed">,
): Pick<CheckParts, "coded" | "report" | "recording" | "composer" | "pty" | "webhooks" | "files"> {
  // The token is the pod's own: its files go back under it where the hub asked for them, its report where it declares one, and its recording where it records (AFK-3519).
  const report = handBack !== null && args.report !== undefined ? args.report : null;
  const recording = handBack !== null && args.record !== undefined;
  return {
    // The check says how it ended where something beside it waits on that: a hand-back, what it keeps, or what it starts from warm.
    coded: handBack !== null || sends.outStage !== null || !!sends.warmed?.stage,
    report,
    recording,
    ...surfaceParts(cfg, recording ? args.compose! : null),
    files: handsBackFiles(args, handBack, report === null && !recording),
  };
}

/** A record run's composer, and its surfaces: a terminal journey's run gets a pty from busybox's `script`, and an http one's services reach its receiver by name (AFK-3699). */
function surfaceParts(cfg: Config, compose: CheckArgs["compose"] | null): Pick<CheckParts, "composer" | "pty" | "webhooks"> {
  if (!compose) return { composer: null, pty: false, webhooks: false };
  return { composer: inZot(cfg, compose.image), pty: compose.surfaces?.terminal === true, webhooks: compose.surfaces?.http === true };
}

/** The hand-back's token where the check hands its files back: where the hub asked, or where it hands back nothing else. */
function handsBackFiles(args: CheckArgs, handBack: string | null, nothingElse: boolean): string | null {
  if (handBack === null) return null;
  return args.handsBack === true || nothingElse ? handBack : null;
}

/** How the check gets out, and where it runs. */
function fenceParts(cfg: Config, client: CellClient, args: CheckArgs, net: FencedNet | null): Pick<CheckParts, "readsZot" | "way" | "evals"> {
  // A scan of an image in the cell's Zot reads it itself, with its client's reader (AFK-6259); an eval mounts no secret.
  const readsZot = args.env[ZOT_READ_ENV] === "1" && args.eval !== true;
  const way = wayOut(cfg, "check", args, client);
  if (way.fenced && !net) throw new Error("the cell's resolver has no address yet, so no check's pod is made");
  // A plugin eval's run (AFK-4320): its session's pod's neighbour, on the eval pool.
  const evals = args.eval === true ? evalPlace(cfg, args, way) : null;
  return { readsZot, way, evals };
}

/** The names its services answer on, and the env its setup and its check take. */
function envParts(
  cfg: Config,
  args: CheckArgs,
  o: { gatewayCa: string | null; gateway: RunGateway | null; evals: boolean; webhooks: boolean },
): Pick<CheckParts, "names" | "fenced" | "env" | "hardened"> {
  const names = [...args.services.flatMap((s) => [s.name, ...s.aliases]), ...(o.webhooks ? [WEBHOOKS_HOST] : [])];
  const fenced = o.gateway ? fencedCheckEnv(cfg, args, o.gateway, { names, gatewayCa: o.gatewayCa, evals: o.evals }) : null;
  // The token rides in the check's Secret, never in the pod's spec (AFK-1531), and only the forwarder reads it (AFK-9774).
  const env: Record<string, any>[] = Object.entries(fenced ?? args.env).map(([name, value]) => ({ name, value: String(value) }));
  const taken = fenced ? args.services.flatMap((s) => s.ports).filter((p) => p === RUN_FORWARDER.proxyPort || p === RUN_FORWARDER.modelPort) : [];
  if (taken.length > 0) throw new Error(`a service declares port ${taken[0]}, which the pod's forwarder to the gateway listens on`);
  // Without NET_RAW where the forwarder carries the token on the pod's network (AFK-9774), so no container captures it there.
  const hardened = fenced ? { allowPrivilegeEscalation: false, capabilities: { drop: ["NET_RAW"] } } : { allowPrivilegeEscalation: false };
  return { names, fenced, env, hardened };
}

/** A fenced check's env: its own, less any proxy of its own, with the gateway's forwarder, registries and CA. */
function fencedCheckEnv(cfg: Config, args: CheckArgs, gateway: RunGateway, o: { names: string[]; gatewayCa: string | null; evals: boolean }): Record<string, string> {
  return {
    ...registryEnv(cfg),
    ...Object.fromEntries(Object.entries(args.env).filter(([k]) => !/^(https?_proxy|no_proxy|all_proxy|anthropic_base_url)$/i.test(k))),
    ...forwardedEnv(cfg, gateway, o.names),
    ...caEnv(o.gatewayCa),
    // An eval reaches the model by the gateway's model listener, through the forwarder, its session's credential put in there (AFK-4320).
    ...(o.evals ? { ANTHROPIC_BASE_URL: `http://127.0.0.1:${RUN_FORWARDER.modelPort}` } : {}),
  };
}

function checkLabels(cfg: Config, client: CellClient, p: CheckParts): Record<string, string> {
  return {
    [CELL_LABEL]: cfg.cell,
    [CLIENT_LABEL]: client.id,
    [TASK_LABEL]: p.evals ? "eval" : "check",
    ...(p.evals ? { app: EVAL_APP } : {}),
    ...(p.way.fenced ? { [DNS_LABEL]: "cell" } : {}),
    ...(p.args.hold ? { [HELD_LABEL]: "true" } : {}),
  };
}

function candidateAnnotation(args: CheckArgs): { annotations?: Record<string, string> } {
  return args.candidate && CANDIDATE_HASH.test(args.candidate) ? { annotations: { [CANDIDATE_ANNOTATION]: args.candidate } } : {};
}

/** The pod's network: the fence's resolver where it is fenced, and the services' names on its loopback. */
function checkPodNet(p: CheckParts): Record<string, any> {
  const aliases = p.names.length > 0 ? [{ ip: "127.0.0.1", hostnames: p.names }] : [];
  if (p.fenced && p.net) return fencedPodNet(p.net, p.cfg.zotHost, aliases, CHECK_DNS_ATTEMPTS);
  return aliases.length > 0 ? { hostAliases: aliases } : {};
}

function checkPlacement(p: CheckParts): Record<string, any> {
  if (p.evals) return placementSpec(p.evals.pool);
  if (p.onPool) return { ...checksPoolSpec(p.onPool), topologySpreadConstraints: [checksSpread(p.cfg)] };
  // Moved to the environments' pool for its architecture (AFK-12688), or a journey's record run sent there (AFK-12776): its taint's label selected, as the fence places a pod there, so that pool's room counts it while it waits.
  const pool = p.toEnvironments && p.cfg.environmentsPool ? p.cfg.environmentsPool : recordPool(p.cfg, p.args);
  return archPinned(placementSpec(pool === p.cfg.environmentsPool ? labelled(pool) : pool), p.args.arch);
}

/**
 * A check pod on the checks pool leans away from the nodes already running
 * its client's check pods (AFK-13505): each pod copies the kept tree onto
 * its node's one disk, and copies at once on one node share its write
 * throughput. `ScheduleAnyway` only scores nodes the pod already fits, so it
 * never holds a pod, never scales the pool, and never changes what reads a
 * pod as fitting no node. A spread's selector counts only pods in the pod's
 * own namespace, so it covers the client's checks namespace alone; its
 * labels are ones `checkLabels` gives every check's pod.
 */
function checksSpread(cfg: Pick<Config, "cell">): Record<string, any> {
  return {
    maxSkew: 1,
    topologyKey: "kubernetes.io/hostname",
    whenUnsatisfiable: "ScheduleAnyway",
    labelSelector: { matchLabels: { [CELL_LABEL]: cfg.cell, [TASK_LABEL]: "check" } },
  };
}

/** A pool's placement selecting its nodes by its taint's key and value where it names no labels of its own. */
function labelled(p: Placement): Placement {
  return Object.keys(p.nodeSelector).length > 0 || !p.toleration ? p : { ...p, nodeSelector: { [p.toleration.key]: p.toleration.value } };
}

/** A repo's volume, by its name as a volume may be named. */
function repoVolume(name: string): string {
  return `repo-${name.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`.slice(0, 63);
}

/** Each of a check's containers first writes the CA bundle its env names, where it is fenced (AFK-1457). */
function withCa(p: CheckParts, cmd: string): string {
  return p.fenced ? `${caScript()}\n${cmd}` : cmd;
}

function caMount(p: CheckParts): Record<string, any>[] {
  return p.fenced ? [{ name: "afk-ca", mountPath: RUN_CA.dir }] : [];
}

function checkVolumes(p: CheckParts): Record<string, any>[] {
  return [
    { name: "work", emptyDir: {} },
    { name: "cache", emptyDir: {} },
    { name: "scratch", emptyDir: {} },
    ...(p.fenced ? [{ name: "afk-ca", emptyDir: {} }] : []),
    ...p.args.repos.map((r) => ({ name: repoVolume(r.name), emptyDir: {} })),
    ...handBackVolumes(p),
    ...(p.kit ? [{ name: "kit", emptyDir: {} }] : []),
    ...(p.changed ? [{ name: "changed", emptyDir: {} }] : []),
    ...(p.recording ? [{ name: "record", emptyDir: {} }, { name: "composed", emptyDir: {} }] : []),
    ...(p.pty ? [{ name: "pty", emptyDir: {} }] : []),
    ...(p.readsZot ? [zotPullVolume()] : []),
    ...(keptLinked(p) ? [{ name: KEPT_VOLUME, image: { reference: p.kept!.layer, pullPolicy: "IfNotPresent" } }] : []),
  ];
}

/** What the check hands back goes through: its files, how it ended, and its report. */
function handBackVolumes(p: CheckParts): Record<string, any>[] {
  return [
    ...(p.files ? [{ name: "hand-back", emptyDir: {} }] : []),
    ...(p.coded ? [{ name: "hand-back-state", emptyDir: {} }] : []),
    ...(p.report ? [{ name: "report", emptyDir: {} }] : []),
  ];
}

// The helpers' memory here (tree, pty, keep, hand-back aside, compose) is
// what afk has run them at (AFK-8992). Read 23 Nov 2026: of afk-pg's
// check_runs in the 45 days to then, 27,655 ran these helpers, and none lost
// its hand-back, report, recording or kept copy. That can't show a helper's
// OOM kill, since a check's answer names one only for its setup and the
// check itself (`killedAtLimit` in the hub's cells/checks.ts).
function checkInitContainers(p: CheckParts): Record<string, any>[] {
  return [
    treeContainer(p),
    // Ahead of everything that reaches out: setup, the services and the check start once it answers.
    ...(p.fenced ? [runForwarderContainer(p.cfg, p.args.name, p.evals !== null)] : []),
    ...ptyContainer(p),
    ...keptInContainer(p),
    ...setupContainer(p),
    // Straight after setup, before the check's own command can touch what is sent.
    ...keepInit(p, "keep-stage", p.kept?.stage ? keepStageScript(keepUrl(p, p.kept.stage), p.kept.archived) : null),
    // After keep-stage, so setup's own copy never carries it, and before the check, which writes over it in the pod's own volumes (AFK-13247).
    ...keepInit(p, "warm-in", p.warmed?.read ? keepFetchScript(keepUrl(p, p.warmed.read), p.warmed.archived, "/", WARM_FETCH_WORDS) : null),
    // After setup, so setup's work can't overwrite it, and before the services and the check.
    ...keepInit(p, "keep-in", p.outReads.length > 0 ? outputsInScript(p.outReads) : null),
    ...p.args.services.map((svc) => serviceContainer(p, svc)),
  ];
}

function keepUrl(p: CheckParts, token: string): string {
  return `http://${p.cfg.serviceHost}:${TREE_PORT}/keeps/${token}`;
}

/** Where a check pod's `tree` container gathers its stamps before they become its termination message (AFK-14220). */
const TREE_FETCHES = "/scratch/fetches";

/**
 * The time on the node's clock in microseconds since the epoch, for a
 * check pod's stamps (AFK-14220): busybox's `date` in the node image has no
 * `%N`, so it is read from `adjtimex`, and where that can't be read, from
 * `date` in whole seconds.
 */
const TREE_NOW_FN = `t() { adjtimex 2>/dev/null | awk '/time.tv_sec/ { s = $2 } /time.tv_usec/ { u = $2 } END { if (s) printf "%d%06d\\n", s, u }' | grep . || echo "$(date +%s)000000"; }`;

/**
 * A check pod's fetch of one archive (AFK-14220): its URL, where it is
 * unpacked and what it is. It writes a line of what it is, its start, its
 * download's end and its unpack's end, by `t`, and the bytes it
 * downloaded, which `fetchesOf` reads.
 */
const TREE_FETCH_FN = `f() { a=$(t); wget -qO /scratch/t.tar "$1"; b=$(t); n=$(wc -c </scratch/t.tar); tar -xf /scratch/t.tar -C "$2"; echo "$3 $a $b $(t) $n" >>${TREE_FETCHES}; }`;

/** The most fetches a tree container's message is read for: the tree, the kit, the changed paths and the repos a check mounts, with room. */
const FETCHES_MAX = 16;

/** One stamped fetch's line: what it was, three stamps in microseconds and its bytes. */
const FETCH_LINE = /^(tree|kit|changed|repos\/[A-Za-z0-9._-]{1,100}) (\d{16}) (\d{16}) (\d{16}) (\d{1,13})$/;

/**
 * The fetches a check pod's `tree` container stamped (AFK-14220), read from
 * its termination message, which anything in the container could write, so
 * only lines of a known name, whole stamps in order and a byte count are
 * kept. None where the container failed, wrote none, or none reads.
 */
export function fetchesOf(pod: Record<string, any>): { fetches?: CheckFetch[] } {
  const fetches = treeMessage(pod).split("\n").slice(0, FETCHES_MAX).map(fetchLine).filter((f) => f !== null);
  return fetches.length > 0 ? { fetches } : {};
}

/** What a check pod's `tree` container left as its termination message, where it ended well; empty otherwise. */
function treeMessage(pod: Record<string, any>): string {
  const t = (pod.status?.initContainerStatuses ?? []).find((c: any) => c?.name === "tree")?.state?.terminated;
  if (t?.exitCode !== 0) return "";
  return typeof t.message === "string" ? t.message : "";
}

/** One stamped fetch's line as a fetch, or null where it isn't one or its stamps run backwards. */
function fetchLine(line: string): CheckFetch | null {
  const m = FETCH_LINE.exec(line.trim());
  if (!m) return null;
  const [, of, started, fetched, ended, bytes] = m;
  // Sixteen digits each, so they order as text.
  if (started > fetched || fetched > ended) return null;
  const at = (us: string) => new Date(Number(us.slice(0, -3))).toISOString();
  return { of, startedAt: at(started), fetchedAt: at(fetched), endedAt: at(ended), bytes: Number(bytes) };
}

function treeContainer(p: CheckParts): Record<string, any> {
  const { cfg, args } = p;
  const forwarder = `http://${cfg.serviceHost}:${TREE_PORT}/trees`;
  // Each asked gzipped (AFK-13362): a hub older than that sends a plain tar,
  // and busybox's tar reads either from a file.
  const fetchOf = (token: string, dir: string, of: string) => `f "${forwarder}/${token}?packed=gzip" ${dir} ${of}`;
  const fetch = [
    "set -e",
    TREE_NOW_FN,
    TREE_FETCH_FN,
    fetchOf(args.tree, "/work", "tree"),
    ...args.repos.map((r) => fetchOf(r.tree, `/repos/${r.name}`, `repos/${r.name}`)),
    ...(p.kit ? [fetchOf(args.kit!, KIT_DIR, "kit")] : []),
    ...(p.changed ? [fetchOf(args.changed!, CHANGED_DIR, "changed")] : []),
    "rm -f /scratch/t.tar",
    // The stamps go out as the container's termination message, which the agent reads into the check's times.
    `cat ${TREE_FETCHES} >/dev/termination-log 2>/dev/null || true`,
    `rm -f ${TREE_FETCHES}`,
  ].join("\n");
  return {
    name: "tree",
    image: mirrorImage(cfg, cfg.nodeImage),
    command: ["sh", "-c", fetch],
    volumeMounts: [
      workMount(),
      scratchMount(),
      ...args.repos.map((r) => ({ name: repoVolume(r.name), mountPath: `/repos/${r.name}` })),
      ...(p.kit ? [{ name: "kit", mountPath: KIT_DIR }] : []),
      ...(p.changed ? [{ name: "changed", mountPath: CHANGED_DIR }] : []),
    ],
    securityContext: p.hardened,
    resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "256Mi" } },
  };
}

/** The runner image is busybox's, static, so its binary runs in any check's image. */
function ptyContainer(p: CheckParts): Record<string, any>[] {
  if (!p.pty || !p.composer) return [];
  return [
    {
      name: "pty",
      image: p.composer,
      command: ["cp", "/bin/busybox", `${PTY_DIR}/busybox`],
      volumeMounts: [{ name: "pty", mountPath: PTY_DIR }],
      securityContext: p.hardened,
      resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "64Mi" } },
    },
  ];
}

/** A kept copy with an image of its own (AFK-5239) is linked from the node's pull of it where it mounts (AFK-13785), else copied; one without, fetched from the agent. */
function keptInContainer(p: CheckParts): Record<string, any>[] {
  const { kept } = p;
  if (kept?.layer) {
    const linked = keptLinked(p);
    return [
      {
        name: "keep-copy",
        image: kept.layer,
        command: ["sh", "-c", linked ? keepLinkScript(kept.archived) : keepCopyScript(kept.archived)],
        volumeMounts: [
          { name: "work", mountPath: `${KEEP_COPY_DIR}/work` },
          { name: "cache", mountPath: `${KEEP_COPY_DIR}/cache` },
          // Where the pod's work and cache sit in it, so its kubelet's pull of the image is this container's, as its own image's is (AFK-11694).
          ...(linked ? [keptMount(p, KEEP_COPY_DIR)] : []),
        ],
        securityContext: p.hardened,
        resources: keepResources(),
      },
    ];
  }
  return keepInit(p, "keep-fetch", kept?.read ? keepFetchScript(keepUrl(p, kept.read), kept.archived) : null);
}

/**
 * Whether a check pod links its kept copy from the image's own volume
 * (AFK-13785): where it has an image and the pod mounts image volumes, as a
 * session's pod mounts the runner's (`runnerTree`). Not on a sandboxed cell,
 * where no Kata pool has yet proved it mounts them; an eval keeps nothing.
 */
function keptLinked(p: Pick<CheckParts, "kept" | "cfg">): boolean {
  return !!p.kept?.layer && !p.cfg.sandbox;
}

const KEPT_VOLUME = "afk-kept";
const keptMount = (p: CheckParts, at = "") => ({ name: KEPT_VOLUME, mountPath: at + keepMountOf(p.kept!.archived), readOnly: true });

/** Every container after `keep-copy` that reads the pod's work or cache, the pod's own containers all after it, mounts the kept copy's image where its links point. */
function withKeptMount(p: CheckParts, containers: Record<string, any>[], init = true): Record<string, any>[] {
  if (!keptLinked(p)) return containers;
  const from = init ? containers.findIndex((c) => c.name === "keep-copy") + 1 : 0;
  return containers.map((c, i) =>
    i < from || !(c.volumeMounts ?? []).some((m: Record<string, any>) => m.name === "work" || m.name === "cache") ? c : { ...c, volumeMounts: [...c.volumeMounts, keptMount(p)] },
  );
}

/** A keep's container on the node's image, with the pod's work, cache and scratch, where it has a script to run. */
function keepInit(p: CheckParts, name: string, script: string | null): Record<string, any>[] {
  if (script === null) return [];
  return [
    {
      name,
      image: mirrorImage(p.cfg, p.cfg.nodeImage),
      command: ["sh", "-c", script],
      volumeMounts: [workMount(), cacheMount(), scratchMount()],
      securityContext: p.hardened,
      resources: keepResources(),
    },
  ];
}

function setupContainer(p: CheckParts): Record<string, any>[] {
  const { args } = p;
  if (!args.setup) return [];
  return [
    {
      name: "setup",
      image: mirrorImage(p.cfg, args.setupImage),
      command: ["sh", "-c", withCa(p, args.setup)],
      workingDir: "/work",
      env: p.kit ? setupEnvOf(p.env) : p.env,
      volumeMounts: [workMount(), cacheMount(), ...caMount(p)],
      securityContext: p.hardened,
      resources: resourcesOf(args.setupMemoryBytes, args.setupCpuMillis, p.cpuDefault),
    },
  ];
}

function serviceContainer(p: CheckParts, svc: CheckPodService): Record<string, any> {
  return {
    name: `${SERVICE_PREFIX}${svc.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`.slice(0, 63),
    image: mirrorImage(p.cfg, svc.image),
    // A native sidecar: it runs for the check's life, and the check starts once it has started.
    restartPolicy: "Always",
    ...(svc.command ? { args: svc.command } : {}),
    // What a held pod's pipe may reach (AFK-3650), and what any pod's services serve.
    ...(svc.ports.length > 0 ? { ports: svc.ports.map((containerPort) => ({ containerPort, protocol: "TCP" })) } : {}),
    env: Object.entries(svc.env).map(([name, value]) => ({ name, value: String(value) })),
    volumeMounts: svc.files.map((f) => ({ name: "work", mountPath: f.target, subPath: f.source, readOnly: true })),
    ...(svc.health ? { startupProbe: { exec: { command: ["sh", "-c", svc.health] }, periodSeconds: 2, timeoutSeconds: 30, failureThreshold: 60 } } : {}),
    securityContext: p.hardened,
    resources: resourcesOf(svc.memoryBytes, svc.cpuMillis, p.cpuDefault),
  };
}

function checkContainer(p: CheckParts): Record<string, any> {
  const { cfg, args } = p;
  return {
    name: "check",
    image: mirrorImage(cfg, args.image),
    command: checkCommand(p),
    workingDir: "/work",
    env: checkEnv(p),
    volumeMounts: checkMounts(p),
    // Privileged inside its VM alone (the Security standard's *A privileged eval pod
    // under Kata*): a container under the runtime's /proc masks can't mount the fresh
    // procfs the eval's bubblewrap needs, and Kata takes no user-namespaced pod.
    securityContext: p.evals ? { privileged: true, allowPrivilegeEscalation: true } : p.hardened,
    resources: resourcesOf(args.memoryBytes, args.cpuMillis, p.cpuDefault),
  };
}

// Its command runs as a child, an argument and never in the line, between
// two reads of the pressure (AFK-4595), ending its output with them.
// A hand-back's check then copies its report out where it declares one
// (its path an argument too), and says how it ended, whole: written
// aside and moved, so hand-back never reads it half-written.
function checkCommand(p: CheckParts): string[] {
  const run = withCa(p, p.args.run);
  if (!p.coded) return ["sh", "-c", `${PRESSURE_READ} afk_a=$(afk_p); sh -c "$1"; code=$?; ${PRESSURE_SAY} exit "$code"`, "check", run];
  const copy = p.report ? `cp -f -- "/work/$2" ${REPORT_DIR}/report 2>/dev/null || true; ` : "";
  return [
    "sh",
    "-c",
    `${PRESSURE_READ} afk_a=$(afk_p); sh -c "$1"; code=$?; ${copy}${PRESSURE_SAY} echo "$code" > ${HAND_BACK_STATE}/code.tmp && mv ${HAND_BACK_STATE}/code.tmp ${HAND_BACK_STATE}/code; exit "$code"`,
    "check",
    run,
    ...(p.report ? [p.report] : []),
  ];
}

/** The check's env: the cell's Zot, which a scan of an image in it reads from (AFK-1028), as its client's reader (AFK-6259). */
function checkEnv(p: CheckParts): Record<string, any>[] {
  const ours = new Set(["AFK_CELL_ZOT", HANDS_BACK_ENV, "DOCKER_CONFIG", ...(p.changed ? [CHANGED_PATHS_ENV] : [])]);
  return [
    ...p.env.filter((e) => !ours.has(e.name)),
    { name: "AFK_CELL_ZOT", value: p.cfg.zotHost },
    ...(p.changed ? [{ name: CHANGED_PATHS_ENV, value: `${CHANGED_DIR}/paths` }] : []),
    ...(p.readsZot ? [{ name: "DOCKER_CONFIG", value: ZOT_PULL_DIR }] : []),
    ...(p.files ? [{ name: HANDS_BACK_ENV, value: HANDS_BACK_DIR }] : []),
  ];
}

function checkMounts(p: CheckParts): Record<string, any>[] {
  return [
    workMount(),
    cacheMount(),
    ...caMount(p),
    ...p.args.repos.map((r) => ({ name: repoVolume(r.name), mountPath: `/repos/${r.name}`, readOnly: true })),
    ...handBackMounts(p),
    ...(p.kit ? [{ name: "kit", mountPath: KIT_DIR, readOnly: true }] : []),
    ...(p.changed ? [{ name: "changed", mountPath: CHANGED_DIR, readOnly: true }] : []),
    ...(p.recording ? [{ name: "record", mountPath: RECORD_DIR }] : []),
    ...(p.pty ? [{ name: "pty", mountPath: PTY_DIR, readOnly: true }] : []),
    ...(p.readsZot ? [ZOT_PULL_MOUNT] : []),
  ];
}

/** Where the check writes what it hands back: its files, how it ended, and its report. */
function handBackMounts(p: CheckParts): Record<string, any>[] {
  return [
    ...(p.files ? [{ name: "hand-back", mountPath: HANDS_BACK_DIR }] : []),
    ...(p.coded ? [{ name: "hand-back-state", mountPath: HAND_BACK_STATE }] : []),
    ...(p.report ? [{ name: "report", mountPath: REPORT_DIR }] : []),
  ];
}

/** The containers beside the check: its hand-back, what it keeps, and its recording's composer. */
function checkHelpers(p: CheckParts): Record<string, any>[] {
  return [...handBackContainer(p), ...keepOutContainer(p), ...warmOutContainer(p), ...composeContainer(p)];
}

function handBackContainer(p: CheckParts): Record<string, any>[] {
  if (!p.handBack) return [];
  return [
    {
      name: "hand-back",
      image: mirrorImage(p.cfg, p.cfg.nodeImage),
      command: ["node", "-e", HAND_BACK_SCRIPT],
      env: handBackEnv(p, (kind) => `http://${p.cfg.serviceHost}:${TREE_PORT}/${kind}/${p.handBack}`),
      volumeMounts: [
        ...(p.files ? [{ name: "hand-back", mountPath: HANDS_BACK_DIR, readOnly: true }] : []),
        { name: "hand-back-state", mountPath: HAND_BACK_STATE, readOnly: true },
        ...(p.report ? [{ name: "report", mountPath: REPORT_DIR, readOnly: true }] : []),
        ...(p.recording ? [{ name: "composed", mountPath: COMPOSED_DIR, readOnly: true }] : []),
      ],
      securityContext: p.hardened,
      resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: HAND_BACK_MEMORY } },
    },
  ];
}

/** Where the hand-back finds what to send, and where it sends each, by its kind's path at the agent. */
function handBackEnv(p: CheckParts, at: (kind: string) => string): Record<string, any>[] {
  return [
    ...(p.files ? [{ name: "HAND_BACK_DIR", value: HANDS_BACK_DIR }] : []),
    { name: "HAND_BACK_CODE", value: `${HAND_BACK_STATE}/code` },
    ...(p.files ? [{ name: "HAND_BACK_URL", value: at("hand-backs") }] : []),
    ...(p.files && p.args.packHandBack === true ? [{ name: "HAND_BACK_PACK", value: "1" }] : []),
    ...(p.report
      ? [
          { name: "REPORT_FILE", value: `${REPORT_DIR}/report` },
          { name: "REPORT_URL", value: at("reports") },
        ]
      : []),
    ...(p.recording
      ? [
          { name: "RECORD_DIR", value: COMPOSED_DIR },
          { name: "RECORD_READY", value: COMPOSED_READY },
          { name: "RECORD_URL", value: at("recordings") },
        ]
      : []),
  ];
}

/** What the check keeps, sent on a token only this container holds (AFK-4127). */
function keepOutContainer(p: CheckParts): Record<string, any>[] {
  if (!p.outStage) return [];
  return [sendingContainer(p, { name: "keep-out", script: KEEP_OUT_SCRIPT, archived: p.outStage.archived, file: "/scratch/out.tar", token: p.outStage.token })];
}

/** What a landing's check starts from warm, sent once it passes on a token only this container holds (AFK-13247). */
function warmOutContainer(p: CheckParts): Record<string, any>[] {
  if (!p.warmed?.stage) return [];
  return [sendingContainer(p, { name: "warm-out", script: WARM_OUT_SCRIPT, archived: p.warmed.archived, file: "/scratch/warm.tar", token: p.warmed.stage })];
}

/** A container beside the check that sends its paths once it ends 0, on a token of its own. */
function sendingContainer(p: CheckParts, o: { name: string; script: string; archived: string[]; file: string; token: string }): Record<string, any> {
  return {
    name: o.name,
    image: mirrorImage(p.cfg, p.cfg.nodeImage),
    command: ["node", "-e", o.script],
    env: [
      { name: "KEEP_CODE", value: `${HAND_BACK_STATE}/code` },
      { name: "KEEP_PATHS", value: JSON.stringify(o.archived) },
      { name: "KEEP_FILE", value: o.file },
      { name: "KEEP_URL", value: keepUrl(p, o.token) },
    ],
    volumeMounts: [
      { ...workMount(), readOnly: true },
      { ...cacheMount(), readOnly: true },
      scratchMount(),
      { name: "hand-back-state", mountPath: HAND_BACK_STATE, readOnly: true },
    ],
    securityContext: p.hardened,
    resources: keepResources(),
  };
}

// A record run's files are read and its clip composed here, inside the
// client's fence, once the check has ended (AFK-3519): afk's runner
// image, with its own node, ffmpeg and Chromium.
function composeContainer(p: CheckParts): Record<string, any>[] {
  if (!p.recording || !p.composer) return [];
  const compose = p.args.compose!;
  return [
    {
      name: "compose",
      image: p.composer,
      command: ["/opt/afk/bin/node", "/opt/afk/app/runner/record-compose.mts"],
      env: [
        { name: "RECORD_CODE", value: `${HAND_BACK_STATE}/code` },
        { name: "RECORD_DIR", value: RECORD_DIR },
        { name: "COMPOSED_DIR", value: COMPOSED_DIR },
        { name: "RECORD_TEST", value: JSON.stringify(compose.test) },
        ...(compose.attachment ? [{ name: "RECORD_ATTACHMENT", value: compose.attachment }] : []),
        ...(compose.surfaces ? [{ name: "RECORD_SURFACES", value: JSON.stringify(compose.surfaces) }] : []),
      ],
      volumeMounts: [
        { name: "hand-back-state", mountPath: HAND_BACK_STATE, readOnly: true },
        { name: "record", mountPath: RECORD_DIR, readOnly: true },
        { name: "composed", mountPath: COMPOSED_DIR },
      ],
      securityContext: p.hardened,
      // A 1080p clip's two ffmpeg passes and a Chromium for its labels.
      resources: { requests: { cpu: "500m", memory: "1Gi" }, limits: { memory: "2Gi" } },
    },
  ];
}

/** A container's status, from either list. */
export function statusOf(pod: Record<string, any>, name: string): Record<string, any> | null {
  const all = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
  return all.find((c) => c.name === name) ?? null;
}

export const PULL_FAILURES = new Set(["ErrImagePull", "ImagePullBackOff", "InvalidImageName", "ErrImageNeverPull", "CreateContainerConfigError", "CreateContainerError"]);

/** A pull's reasons refused to every node, whatever its node (AFK-11694). */
const REFUSED_REASONS = new Set(["InvalidImageName", "ErrImageNeverPull", "CreateContainerConfigError"]);
/** The registry's own words for an image it refuses to every node, as containerd quotes them: one gone, unknown or refused its puller (AFK-11694). */
const REGISTRY_REFUSALS = [/failed to resolve reference "[^"]+": [^\s]+: not found/i, /\bmanifest unknown\b/i, /\b401 Unauthorized\b/i, /\b403 Forbidden\b/i];

/**
 * What a container's pull failure is (AFK-11694): `refused` where it holds
 * for every node, by its reason or the registry's own words; `transfer`
 * for any other failure of a pull, one node's connection or TLS error that
 * its kubelet's next try can get past; `local` for any other failure of
 * its node's, such as CreateContainerError. A refusal wins where both read.
 */
export function pullFailureOf(reason: string, message: string): "refused" | "transfer" | "local" {
  if (REFUSED_REASONS.has(reason) || REGISTRY_REFUSALS.some((r) => r.test(message))) return "refused";
  return reason === "ErrImagePull" || reason === "ImagePullBackOff" ? "transfer" : "local";
}

/**
 * A pod's failed pulls of one image, from its own events (AFK-11694): how
 * many the kubelet said failed, an event's count each, and when the first
 * did, or null where no event says.
 */
export function pullFailuresOf(events: Record<string, any>[], image: string): { failed: number; firstAt: number | null } {
  let failed = 0;
  let firstAt: number | null = null;
  for (const e of events.filter((e) => e?.reason === "Failed" && String(e.message ?? "").startsWith(`Failed to pull image "${image}"`))) {
    failed += eventCount(e);
    const at = Date.parse(String(e.firstTimestamp ?? e.eventTime ?? ""));
    if (Number.isFinite(at)) firstAt = Math.min(firstAt ?? at, at);
  }
  return { failed, firstAt };
}

/** How many times an event happened, as a core event's count or its series says, once where neither does. */
function eventCount(e: Record<string, any>): number {
  return Number(e.count ?? e.series?.count ?? 1) || 1;
}

/**
 * Why a check's pod can't get on, while it is still running, or null: an
 * image that won't pull, a tree that didn't arrive, a service that never
 * passed its health check, or a forwarder that never answered (AFK-9774).
 */
export function stuck(pod: Record<string, any>): string | null {
  const all = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
  for (const c of all) {
    const w = c.state?.waiting;
    if (w && PULL_FAILURES.has(w.reason)) return `${c.name}: ${w.reason}: ${String(w.message ?? "").slice(0, 600)}`;
  }
  const tree = statusOf(pod, "tree")?.state?.terminated;
  if (tree && tree.exitCode !== 0) return "the candidate's tree did not reach the pod";
  for (const c of all) {
    if (!String(c.name).startsWith(SERVICE_PREFIX)) continue;
    if ((c.restartCount ?? 0) > 0) return `service ${c.name.slice(SERVICE_PREFIX.length)} never passed its health check, or exited`;
  }
  if ((statusOf(pod, RUN_FORWARDER.name)?.restartCount ?? 0) > 0) return "the pod's forwarder to the gateway never answered, or exited";
  return null;
}

/** What a check's service's ended instance logged, or why that couldn't be read (AFK-11425). */
export type ServiceLog = { lines: string } | { unread: string };

/** The kubelet's words on a startup probe: each failure, and the kill once it gives up. */
const PROBE_FAILED = /^Startup probe failed:?\s*/;
const PROBE_GAVE_UP = /failed startup probe/;

/** When an event was last seen, in ms, or NaN. */
const eventAt = (e: Record<string, any>) => Date.parse(e.lastTimestamp ?? e.eventTime ?? e.series?.lastObservedTime ?? e.metadata?.creationTimestamp ?? "");

/** A pod's events for one of its containers since the pod was made, oldest first: a pod made again under the same name has its own. */
function containerEvents(pod: Record<string, any>, container: string, events: Record<string, any>[]): Record<string, any>[] {
  const paths = [`spec.initContainers{${container}}`, `spec.containers{${container}}`];
  const since = Date.parse(pod.metadata?.creationTimestamp ?? "");
  const mine = events.filter((e) => paths.includes(e.involvedObject?.fieldPath));
  const recent = Number.isFinite(since) ? mine.filter((e) => !(eventAt(e) < since - 1000)) : mine;
  return recent.sort((a, b) => (eventAt(a) || 0) - (eventAt(b) || 0));
}

/** How a container's instance ended: its code, its reason and, after a colon, the kubelet's message, where a StartError says its cause. */
function exitWords(ended: Record<string, any>): string {
  const message = String(ended.message ?? "").trim();
  return `code ${ended.exitCode ?? "?"}${ended.reason ? ` (${ended.reason})` : ""}${message ? `: ${message.slice(0, 600)}` : ""}`;
}

/** How often a startup probe failed, by its events' counts, as " 60 times", or nothing where no event kept a failure. */
function probeTimes(failed: Record<string, any>[]): string {
  const times = failed.reduce((n, e) => n + (Number(e.count ?? e.series?.count) || 1), 0);
  if (times === 0) return "";
  return ` ${times} time${times === 1 ? "" : "s"}`;
}

/** What a startup probe the kubelet gave up on did: how often it failed, what it last said, and how the instance it stopped ended. */
function probeWords(failed: Record<string, any>[], ended: Record<string, any> | null): string {
  const last = String(failed.at(-1)?.message ?? "").replace(PROBE_FAILED, "").trim().slice(0, 600);
  const said = last ? `, last saying: ${last}` : failed.length === 0 ? ", the pod's events keeping none of what it said" : "";
  const kill = ended ? ` with ${exitWords(ended)}` : "";
  return `its startup probe failed${probeTimes(failed)}${said}, so the kubelet stopped it${kill} and started it again`;
}

/** Whether the kubelet gave up on a container's startup probe: its Killing event says so, or the probe failed and the instance ended by a kill. */
function probeGaveUp(own: Record<string, any>[], failed: Record<string, any>[], ended: Record<string, any> | null): boolean {
  if (own.some((e) => e.reason === "Killing" && PROBE_GAVE_UP.test(String(e.message ?? "")))) return true;
  return failed.length > 0 && [137, 143].includes(ended?.exitCode);
}

/**
 * Why a check's service failed, once `stuck` has read it so (AFK-11425):
 * a startup probe the kubelet gave up on, from the pod's own events for
 * that container, or an exit, with its code, reason and message. Then the
 * last lines the instance that ended logged, or why its log couldn't be
 * read, as `log` gives them.
 */
export function serviceFailure(pod: Record<string, any>, container: string, events: Record<string, any>[], log: ServiceLog): string {
  const name = container.slice(SERVICE_PREFIX.length);
  const status = statusOf(pod, container);
  const ended = status?.lastState?.terminated ?? status?.state?.terminated ?? null;
  const own = containerEvents(pod, container, events);
  const failed = own.filter((e) => e.reason === "Unhealthy" && PROBE_FAILED.test(String(e.message ?? "")));
  let head = `service ${name} was started again, with nothing said of how its last instance ended`;
  if (probeGaveUp(own, failed, ended)) head = `service ${name} never passed its health check: ${probeWords(failed, ended)}`;
  else if (ended) head = `service ${name} exited with ${exitWords(ended)}`;
  return `${head}; ${logWords(log)}`;
}

/** What the instance that ended logged: its last lines, that it logged nothing, or why its log couldn't be read. */
function logWords(log: ServiceLog): string {
  if ("unread" in log) return `the log of the instance that ended couldn't be read: ${log.unread.slice(0, 600)}`;
  if (!log.lines.trim()) return "the instance that ended logged nothing";
  return `the last lines the instance that ended logged:\n${log.lines}`;
}

/** What keeps an environment's pod from ever coming up by itself (AFK-4808): an image that won't pull, or a container that keeps crashing. */
export const ENVIRONMENT_STUCK = new Set(["ErrImagePull", "ImagePullBackOff", "InvalidImageName", "CrashLoopBackOff"]);

/**
 * Why an environment's pod can't come up, or null (AFK-4808): its first
 * container, init containers first, waiting in one of `ENVIRONMENT_STUCK`,
 * with the message, or a crashing container's last exit, cut short.
 */
export function environmentTrouble(pod: Record<string, any>): EnvironmentTrouble | null {
  const all = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
  for (const c of all) {
    const w = c.state?.waiting;
    if (!w || !ENVIRONMENT_STUCK.has(w.reason)) continue;
    const last = c.lastState?.terminated;
    const message = String(w.message ?? "") || (last ? `last exit ${last.exitCode ?? "?"}${last.reason ? ` (${last.reason})` : ""}${last.message ? `: ${last.message}` : ""}` : "");
    const ready = ((pod.status?.conditions ?? []) as Record<string, any>[]).find((x) => x.type === "Ready" && x.status === "False");
    return { pod: String(pod.metadata?.name ?? ""), container: String(c.name ?? ""), reason: w.reason, message: message.slice(0, 600), since: ready?.lastTransitionTime ?? pod.metadata?.creationTimestamp ?? null };
  }
  return null;
}

/**
 * The images a cell's pods run (AFK-1453), for the hub's vulnerability
 * monitor: each namespace with the cell its label names, and each
 * namespace's distinct images, its init containers' included. Names and
 * refs alone leave the cell, never the rest of a pod's spec.
 */
export function runningImages(
  namespaces: Record<string, any>[],
  pods: Record<string, any>[],
): { namespaces: Record<string, string | null>; images: Record<string, string[]> } {
  const cells: Record<string, string | null> = {};
  for (const ns of namespaces) {
    const name = ns.metadata?.name;
    if (typeof name === "string") cells[name] = typeof ns.metadata?.labels?.[CELL_LABEL] === "string" ? ns.metadata.labels[CELL_LABEL] : null;
  }
  const byNs = new Map<string, Set<string>>();
  for (const pod of pods) {
    const ns = pod.metadata?.namespace;
    if (typeof ns !== "string") continue;
    const set = byNs.get(ns) ?? new Set<string>();
    for (const c of [...(pod.spec?.initContainers ?? []), ...(pod.spec?.containers ?? [])]) {
      if (typeof c?.image === "string" && c.image.trim()) set.add(c.image.trim());
    }
    byNs.set(ns, set);
  }
  const images: Record<string, string[]> = {};
  for (const [ns, set] of [...byNs].sort(([a], [b]) => a.localeCompare(b))) if (set.size > 0) images[ns] = [...set].sort();
  return { namespaces: cells, images };
}

/** The line a check's container ends its output with (AFK-4595): what it read of the pressure before its command, then after. */
export const PRESSURE_MARK = "[afk] check-pressure ";
/** That line, last in the output, with whatever newline the product left before it. */
const PRESSURE_LINE = new RegExp(`\\n?${PRESSURE_MARK.replace(/[[\]]/g, "\\$&")}([^\\n]*)\\n?$`);

/**
 * What a check's container reads of the pressure (AFK-4595), each a name
 * and a file: `k.` the kernel's, `c.` the container's own cgroup's, and
 * `t` its `cpu.stat`.
 */
const PRESSURE_FILES = [
  "k.cpu:/proc/pressure/cpu",
  "k.memory:/proc/pressure/memory",
  "k.io:/proc/pressure/io",
  "c.cpu:/sys/fs/cgroup/cpu.pressure",
  "c.memory:/sys/fs/cgroup/memory.pressure",
  "c.io:/sys/fs/cgroup/io.pressure",
  "t:/sys/fs/cgroup/cpu.stat",
];

/**
 * A shell function, `afk_p`, printing the `some` line of each pressure file
 * and `throttled_usec` as `name=line;`, with the shell's own `read` alone,
 * since the image is the product's and may hold nothing else. A file its
 * kernel lacks, or won't read, is left out, and nothing it does fails the check.
 */
const PRESSURE_READ = `afk_p() { for e in ${PRESSURE_FILES.join(" ")}; do n=\${e%%:*}; f=\${e#*:}; [ -r "$f" ] || continue; while IFS= read -r l; do case "$l" in "some "*|"throttled_usec "*) printf '%s=%s;' "$n" "$l";; esac; done < "$f"; done 2>/dev/null; };`;

/** The wrapper's last line: both reads, on a line of their own. */
const PRESSURE_SAY = `printf '\\n%s%s|%s\\n' '${PRESSURE_MARK}' "$afk_a" "$(afk_p)" 2>/dev/null;`;

/** The figures one read of `afk_p` printed: each `some` line's `total=` and `avg10=`, and `throttled_usec`. */
function pressureFigures(said: string): Map<string, { total: number; avg10: number | null }> {
  const out = new Map<string, { total: number; avg10: number | null }>();
  for (const part of said.split(";")) {
    const m = /^(k\.(?:cpu|memory|io)|c\.(?:cpu|memory|io)|t)=(.*)$/.exec(part.trim());
    if (!m) continue;
    const total = m[1] === "t" ? /^throttled_usec (\d+)$/.exec(m[2])?.[1] : /^some .*\btotal=(\d+)/.exec(m[2])?.[1];
    const avg10 = /\bavg10=(\d+(?:\.\d+)?)/.exec(m[2])?.[1];
    if (total !== undefined) out.set(m[1], { total: Number(total), avg10: avg10 !== undefined ? Number(avg10) : null });
  }
  return out;
}

/**
 * A check's output less the wrapper's last line, and the pressure over its
 * command that line says (AFK-4595): each `some` line's `total=` delta and
 * its `avg10` at the end, and the cgroup's throttling. Only the output's own
 * last line is read as the wrapper's: a run killed before it, or a check
 * from an agent before it, has none, so its pressure is unknown. Under a
 * runtime class, `/proc/pressure` is the sandbox kernel's, said as such.
 */
export function pressureOf(output: string, runtime: string | null): { output: string; pressure: CheckPressure | null } {
  const m = PRESSURE_LINE.exec(output);
  if (!m) return { output, pressure: null };
  const [startSaid, endSaid = ""] = m[1].split("|");
  const start = pressureFigures(startSaid);
  const end = pressureFigures(endSaid);
  const delta = (name: string): PressureDelta | undefined => {
    const a = start.get(name);
    const b = end.get(name);
    if (!a || !b || b.avg10 === null || b.total < a.total) return undefined;
    return { someUsec: b.total - a.total, avg10: b.avg10 };
  };
  const set = (prefix: "k" | "c"): PressureSet | undefined => {
    const s: PressureSet = {};
    for (const r of ["cpu", "memory", "io"] as const) {
      const d = delta(`${prefix}.${r}`);
      if (d) s[r] = d;
    }
    return Object.keys(s).length > 0 ? s : undefined;
  };
  const kernel = set("k");
  const cgroup = set("c");
  const ta = start.get("t");
  const tb = end.get("t");
  const throttledUsec = ta && tb && tb.total >= ta.total ? tb.total - ta.total : undefined;
  const pressure: CheckPressure = {
    kernelOf: runtime ? "sandbox" : "node",
    ...(kernel ? { kernel } : {}),
    ...(cgroup ? { cgroup } : {}),
    ...(throttledUsec !== undefined ? { throttledUsec } : {}),
  };
  return { output: output.slice(0, m.index), pressure: kernel || cgroup || throttledUsec !== undefined ? pressure : null };
}

/** How a finished container ended. */
export function stepOf(pod: Record<string, any>, name: string, output: string): CheckStep | null {
  const s = statusOf(pod, name);
  if (!s) return null;
  const t = s.state?.terminated ?? s.lastState?.terminated;
  const deadline = pod.status?.reason === "DeadlineExceeded";
  if (!t) return s.state?.running || deadline ? { code: null, reason: deadline ? "DeadlineExceeded" : null, output } : null;
  return { code: typeof t.exitCode === "number" ? t.exitCode : null, reason: deadline && t.exitCode !== 0 ? "DeadlineExceeded" : (t.reason ?? null), output };
}

// ---------------------------------------------------------------------------
// A product's toolchain, built in its cell (AFK-1070).

/** Where the agent's push forwarder is: a build's one way to the cell's Zot. */
export const PUSH_PORT = 8084;
/** The user a build's sign-in names on the push forwarder; its password is the build's token. */
export const PUSH_USER = "build";
/** The line the builder ends its log with (images/builder/build.mts). */
export const BUILD_RESULT_MARK = "AFK-TOOLCHAIN-RESULT ";

/** The host a BuildKit address names: `buildkit-fenced.<ns>.svc` of `tcp://buildkit-fenced.<ns>.svc:1234`. */
export function buildkitHost(addr: string): string {
  return addr.replace(/^tcp:\/\//, "").replace(/:\d+$/, "");
}

export const BUILD_POD_NAME = /^afk-build-[a-z0-9]{1,16}$/;

/** The Zot repository a product's toolchain is pushed to, and its services under it. */
export function toolchainRepository(slug: string): string {
  return `products/${productSlug(slug)}/toolchain`;
}

/** Each cell node's architecture, as a build's platform: the cell builds for its own pool. */
export function platformOf(arches: string[]): string {
  const a = arches.find((x) => x === "arm64" || x === "amd64") ?? "amd64";
  return `linux/${a}`;
}

/**
 * The platforms a toolchain is built for (AFK-5532): its pool's, then the
 * architecture of the pool its sessions move to next where the cell names
 * one, so one image runs on both, its pool's platform first.
 */
export function toolchainPlatforms(arches: string[], next: { arch: string } | null): string {
  const own = platformOf(arches);
  return next && `linux/${next.arch}` !== own ? `${own},linux/${next.arch}` : own;
}

/** A click op run's pod, Secret and ConfigMap name (AFK-10223): `afk-click-op-` and the run's id. */
export function clickOpRunName(runId: string): string {
  if (!/^[0-9a-f-]{8,64}$/.test(runId)) throw new Error(`${runId} is not a run's id`);
  return `afk-click-op-${runId.replace(/-/g, "").slice(0, 20)}`;
}

/** A code-back run's code Secret (AFK-11666): the run's own name and `-code`, apart from the Secret its forwarder reads. */
export function clickOpRunCodeName(runId: string): string {
  return `${clickOpRunName(runId)}-code`;
}

/** Where a code-back run's container reads its code, and the Secret's key: `RUN_CODE_DIR` and `RUN_CODE_KEY` in click-op-device.ts. */
export const RUN_CODE_MOUNT = { dir: "/afk-code", key: "code" } as const;

/** A code a person may paste for a code-back run, as the hub checks it: `RUN_CODE` in click-op-device.ts. */
export const RUN_CODE_SHAPE = /^4\/[0-9A-Za-z_-]{20,400}$/;

/** Whether a value is a code a code-back run takes, in its shape. */
export const isRunCode = (v: unknown): v is string => typeof v === "string" && RUN_CODE_SHAPE.test(v);

/**
 * A code-back run's code Secret (AFK-11666, AFK-11904): made empty with the
 * run, labelled as its pod is so the sweep takes it, and read by its run
 * container alone. `click-op-run-code` writes the code into it once.
 */
export function clickOpRunCodeSecret(cfg: Config, client: CellClient, runId: string): Record<string, any> {
  const ns = namespacesOf(cfg, client).checks;
  const labels = { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [TASK_LABEL]: "click-op-run", [DNS_LABEL]: "cell" };
  return { apiVersion: "v1", kind: "Secret", metadata: { name: clickOpRunCodeName(runId), namespace: ns, labels }, type: "Opaque", data: {} };
}

/** What a click op run's command line is told: what the hub sends, its home in memory, its command lines kept quiet, and the forwarder's proxy with no credential. */
function clickOpRunEnv(cfg: Config, a: ClickOpRunArgs, gw: RunGateway, gatewayCa: string | null): Record<string, string> {
  const forwarded = forwardedEnv(cfg, gw);
  const standIn = a.env.AFK_STAND_IN ? standInHost(a.env.AFK_STAND_IN) : null;
  if (standIn) forwarded.NO_PROXY = forwarded.no_proxy = proxiedFor(forwarded.NO_PROXY, standIn);
  return {
    ...a.env,
    HOME: "/run-home",
    AZURE_CONFIG_DIR: "/run-home/.azure",
    AZURE_CORE_COLLECT_TELEMETRY: "false",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_PROMPT_DISABLED: "1",
    // gcloud's config and token in the run's home, with no usage report, update check or survey (AFK-11666).
    CLOUDSDK_CONFIG: "/run-home/.config/gcloud",
    CLOUDSDK_CORE_DISABLE_USAGE_REPORTING: "true",
    CLOUDSDK_COMPONENT_MANAGER_DISABLE_UPDATE_CHECK: "true",
    CLOUDSDK_SURVEY_DISABLE_PROMPTS: "true",
    ...forwarded,
    ...caEnv(gatewayCa),
  };
}

/** The host of the copy's stand-in a run is told, or null where it names none. */
function standInHost(origin: string): string | null {
  try {
    return new URL(origin).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * A NO_PROXY list with every entry that covers `host` taken out (AFK-11432):
 * a full copy's stand-in is on a `*.localhost` name, which `localhost`
 * covers as Node reads it, so the run would ask the fenced resolver, which
 * knows no such name, rather than the gateway, which holds its variant.
 * Loopback's addresses stay, so the run still reaches its forwarder.
 */
function proxiedFor(noProxy: string, host: string): string {
  const h = host.toLowerCase();
  return noProxy
    .split(",")
    .filter((entry) => {
      const e = entry.trim().toLowerCase().replace(/^\*?\./, "");
      return e !== "" && e !== "*" && h !== e && !h.endsWith(`.${e}`);
    })
    .join(",");
}

/**
 * A click op's device-code run (AFK-10223, the Security standard's *Click
 * ops › A device-code run*): one pod in the client's checks namespace, under
 * the namespace's gateway-only policy, its forwarder (AFK-9774) the one
 * container reading the run's Secret, so the run's own commands are given a
 * proxy with no credential. The command line signs in as uid 1000 with no
 * capabilities, on a read-only root, keeping its token in a home on a
 * memory-backed volume that ends with the pod; no service-account token is
 * mounted, and the agent's role grants no exec or attach in the namespace.
 * afk's entrypoint and the script at its commit come read-only from the
 * run's ConfigMap. The pod lives `deadlineS` at most, an hour. A code-back
 * run (AFK-11666) also mounts its own code Secret read-only in its run
 * container alone, which `codeSecret` makes empty.
 */
export function clickOpRunManifests(cfg: Config, client: CellClient, a: ClickOpRunArgs, fence: { net: FencedNet | null; gatewayCa: string | null }): { secret: Record<string, any>; configMap: Record<string, any>; pod: Record<string, any>; codeSecret: Record<string, any> | null } {
  const { net, gatewayCa } = fence;
  const name = clickOpRunName(a.runId);
  const way = wayOut(cfg, "click-op-run", a, client);
  if (!way.gateway) throw new Error("this cell runs no gateway, so a click op's run has no way out held to its hosts");
  if (!net) throw new Error("the cell's resolver has no address yet, so no run's pod is made");
  clickOpRunRefusals(a);
  const code = codeBackParts(cfg, client, a);
  const ns = namespacesOf(cfg, client).checks;
  const labels = { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [TASK_LABEL]: "click-op-run", [DNS_LABEL]: "cell" };
  const image = a.image === null ? mirrorImage(cfg, cfg.nodeImage) : inZot(cfg, a.image);
  const env = clickOpRunEnv(cfg, a, way.gateway, gatewayCa);
  const files: Record<string, string> = { "entrypoint.sh": a.files.entrypoint, script: a.files.script, ...(a.files.standIn ? { "stand-in.mjs": a.files.standIn } : {}) };
  return {
    secret: {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name, namespace: ns, labels },
      type: "Opaque",
      stringData: { [PROXY_KEY]: runProxy(cfg, way.gateway) },
    },
    configMap: { apiVersion: "v1", kind: "ConfigMap", metadata: { name, namespace: ns, labels }, data: files },
    codeSecret: code.secret,
    pod: {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name, namespace: ns, labels },
      spec: {
        restartPolicy: "Never",
        // The class a checks namespace's admission takes, as a build's pod has it.
        ...priorityClass(cfg, "landing"),
        automountServiceAccountToken: false,
        ...pullSecrets(cfg),
        enableServiceLinks: false,
        activeDeadlineSeconds: a.deadlineS,
        terminationGracePeriodSeconds: 5,
        securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, fsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
        ...fencedPodNet(net, cfg.zotHost),
        ...placementSpec(burstPool(cfg)),
        initContainers: [runForwarderContainer(cfg, name, false)],
        volumes: [
          { name: "run", configMap: { name, defaultMode: 0o555 } },
          // The command line's token cache: in memory, gone with the pod.
          { name: "home", emptyDir: { medium: "Memory", sizeLimit: "64Mi" } },
          { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "64Mi" } },
          { name: "afk-ca", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
          ...code.volumes,
        ],
        containers: [
          {
            name: "run",
            image,
            // The gateway's CA first, as a check's commands get it, so its inspected hosts verify.
            command: ["sh", "-c", `${caScript()}\nexec sh /afk-run/entrypoint.sh`],
            env: Object.entries(env).map(([k, value]) => ({ name: k, value })),
            volumeMounts: [
              { name: "run", mountPath: "/afk-run", readOnly: true },
              { name: "home", mountPath: "/run-home" },
              { name: "tmp", mountPath: "/tmp" },
              { name: "afk-ca", mountPath: RUN_CA.dir },
              ...code.mounts,
            ],
            securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
            resources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { memory: "1Gi" } },
          },
        ],
      },
    },
  };
}

/** What a run is asked that no pod of it may take: a life past an hour, or a variable afk doesn't tell runs. */
function clickOpRunRefusals(a: ClickOpRunArgs): void {
  if (!(a.deadlineS > 0 && a.deadlineS <= 3600)) throw new Error("a click op's run lives an hour at most");
  for (const k of Object.keys(a.env)) if (!/^AFK_[A-Z_]+$/.test(k)) throw new Error(`${k} is not a variable a run is told`);
}

/** A code-back run's own code Secret (AFK-11666), its volume, and its read-only mount in the run container alone; none for any other run. */
function codeBackParts(cfg: Config, client: CellClient, a: ClickOpRunArgs): { secret: Record<string, any> | null; volumes: Record<string, any>[]; mounts: Record<string, any>[] } {
  if (!a.codeBack) return { secret: null, volumes: [], mounts: [] };
  return {
    secret: clickOpRunCodeSecret(cfg, client, a.runId),
    volumes: [{ name: "code", secret: { secretName: clickOpRunCodeName(a.runId), defaultMode: 0o440 } }],
    mounts: [{ name: "code", mountPath: RUN_CODE_MOUNT.dir, readOnly: true }],
  };
}

/**
 * A build's pod, in the client's builds namespace: the builder image, its
 * tree from the agent's tree forwarder, and one Secret, the build's own
 * sign-in on the push forwarder. No service account token; the namespace
 * holds nothing else to mount. BuildKit, not the pod, does the pushing,
 * taking the sign-in from buildx's session.
 *
 * Where the cell runs a gateway (AFK-1457), the pod leaves only through it
 * and builds on the fenced BuildKit. Its forwarder, AFK-9774's sidecar, is
 * the only container that reads the run's token (AFK-10183); the builder is
 * told the forwarder's loopback proxy, and the steps' proxy URL, which holds
 * only the build's step credential, to hand the RUN steps
 * (`images/builder/build.mts`). A build with no token isn't run, rather than
 * run open.
 */
export function buildPod(cfg: Config, client: CellClient, a: ToolchainBuildArgs, o: BuildPodOpts): Record<string, any> {
  const { name, secret, platform } = o;
  const net = o.net ?? null;
  buildPodRefusals(a, o);
  const way = wayOut(cfg, "toolchain-build", a, client);
  if (way.fenced && !net) throw new Error("the cell's resolver has no address yet, so no build's pod is made");
  const ns = namespacesOf(cfg, client).builds;
  const labels = { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [TASK_LABEL]: "build", [PRODUCT_LABEL]: productSlug(a.product), ...fencedLabel(way) };
  const env = buildEnv(cfg, a, way, { platform, gatewayCa: o.gatewayCa ?? null });
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name, namespace: ns, labels },
    spec: {
      restartPolicy: "Never",
      ...priorityClass(cfg, "landing"),
      automountServiceAccountToken: false,
      ...pullSecrets(cfg),
      enableServiceLinks: false,
      activeDeadlineSeconds: 3600,
      terminationGracePeriodSeconds: 10,
      securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, fsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
      ...buildPodNet(cfg, way, net, secret),
      volumes: [
        // Read 23 Nov 2026: none of the 354 toolchain builds in afk-pg's images since 11 Oct was evicted or ran out of room (AFK-8992).
        { name: "work", emptyDir: { sizeLimit: "8Gi" } },
        { name: "home", emptyDir: {} },
        { name: "tmp", emptyDir: {} },
        { name: "push", secret: { secretName: secret, items: [{ key: "config.json", path: "config.json" }] } },
      ],
      containers: [buildContainer(cfg, a, env, way.gateway ? secret : null)],
    },
  };
}

/** The fence's label, on a pod of a fenced run. */
function fencedLabel(way: WayOut): Record<string, string> {
  return way.fenced ? { [DNS_LABEL]: "cell" } : {};
}

/** A build pod's network and placement: where it is fenced, the fence's resolver, and its forwarder ahead of the build. */
function buildPodNet(cfg: Config, way: WayOut, net: FencedNet | null, secret: string): Record<string, any> {
  return {
    ...(way.fenced && net ? fencedPodNet(net, cfg.zotHost) : {}),
    ...placementSpec(burstPool(cfg)),
    ...(way.gateway ? { initContainers: [runForwarderContainer(cfg, secret, false)] } : {}),
  };
}

/** The builder, given its env, and where it is fenced, its steps' proxy from the build's Secret. */
function buildContainer(cfg: Config, a: ToolchainBuildArgs, env: Record<string, string>, fencedSecret: string | null): Record<string, any> {
  return {
    name: "build",
    image: inZot(cfg, a.builderImage),
    // The steps' proxy rides in the build's Secret, never in the pod's spec (AFK-1531); the token is the forwarder's alone (AFK-10183).
    env: [...Object.entries(env).map(([k, value]) => ({ name: k, value })), ...(fencedSecret ? [{ name: "AFK_STEP_PROXY", valueFrom: { secretKeyRef: { name: fencedSecret, key: STEP_KEY } } }] : [])],
    volumeMounts: [
      { name: "work", mountPath: "/work" },
      { name: "home", mountPath: "/home/node" },
      { name: "tmp", mountPath: "/tmp" },
      { name: "push", mountPath: "/push", readOnly: true },
    ],
    securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
    resources: { requests: { cpu: "250m", memory: "512Mi" }, limits: { memory: "2Gi" } },
  };
}

/** What a build's pod takes beside its cell, its client and its build. */
export interface BuildPodOpts {
  name: string;
  /** The build's Secret: its sign-in on the push forwarder, and its step proxy where it is fenced. */
  secret: string;
  platform: string;
  /** The cell's resolver and fence (AFK-1457), wherever it runs a gateway. */
  net?: FencedNet | null;
  gatewayCa?: string | null;
}

/** A build's name, tree, commit, config, platform and builder, each refused where it isn't one the hub may name. */
function buildPodRefusals(a: ToolchainBuildArgs, o: BuildPodOpts): void {
  if (!BUILD_POD_NAME.test(o.name)) throw new Error(`${o.name} is not a build pod's name`);
  if (!TOKEN.test(a.tree)) throw new Error("the tree the hub named is not a token");
  if (!/^[0-9a-f]{40}$/.test(String(a.sha))) throw new Error("that is not a commit");
  if (!devcontainerPath(a.config)) throw new Error(`${a.config} is not a devcontainer.json in the repo`);
  if (!/^linux\/(arm64|amd64)(,linux\/(arm64|amd64))?$/.test(o.platform)) throw new Error(`${o.platform} is not a platform`);
  if (!/^afk\/builder[:@]/.test(a.builderImage)) throw new Error(`${a.builderImage} is not afk's builder, so it is not an image in the cell's Zot to build with`);
}

function devcontainerPath(config: string): boolean {
  return /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.json$/.test(config) && !config.split("/").includes("..");
}

/** The builder's env: its tree, config, repository, BuildKit and platform, and where it is fenced, its way out. */
function buildEnv(cfg: Config, a: ToolchainBuildArgs, way: WayOut, o: { platform: string; gatewayCa: string | null }): Record<string, string> {
  const repository = toolchainRepository(a.product);
  const buildkit = way.buildkit!.addr;
  return {
    AFK_TREE: `http://${cfg.serviceHost}:${TREE_PORT}/trees/${a.tree}`,
    AFK_CONFIG: a.config,
    AFK_REPOSITORY: `${cfg.serviceHost}:${PUSH_PORT}/${repository}`,
    // Read back through the forwarder too, on the build's own token (AFK-6259): its BuildKit reads no product of the cell's Zot itself.
    AFK_PULL: `${cfg.serviceHost}:${PUSH_PORT}/${repository}`,
    AFK_TAG: a.sha,
    AFK_BUILDKIT: buildkit,
    AFK_PLATFORM: o.platform,
    AFK_PUSH_CONFIG: "/push/config.json",
    HOME: "/home/node",
    // The builder writes the CA bundle these name; its own reads go by its forwarder.
    ...(way.gateway ? { ...registryEnv(cfg), ...imageMirrorEnv(cfg), ...forwardedEnv(cfg, way.gateway, [buildkitHost(buildkit)]), ...caEnv(o.gatewayCa, "/tmp/afk-ca") } : {}),
  };
}

/**
 * The build's sign-in on the push forwarder, as the Secret its pod mounts,
 * and where its cell runs a gateway, its run's proxy URL (AFK-1531), which
 * only its forwarder reads, and its RUN steps' proxy URL at the agent's step
 * forwarder, holding its step credential (AFK-10183).
 */
export function buildSecret(cfg: Config, client: CellClient, name: string, token: string, gw: RunGateway | null = null, credential: string | null = null): Record<string, any> {
  const auth = Buffer.from(`${PUSH_USER}:${token}`).toString("base64");
  const fenced = cfg.gateway && gw;
  if (fenced && !credential) throw new Error("a fenced build's steps need a step credential");
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name, namespace: namespacesOf(cfg, client).builds, labels: { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [TASK_LABEL]: "build" } },
    type: "Opaque",
    stringData: { "config.json": JSON.stringify({ auths: { [`${cfg.serviceHost}:${PUSH_PORT}`]: { auth } } }), ...(fenced ? { [PROXY_KEY]: runProxy(cfg, gw), [STEP_KEY]: stepProxy(cfg, gw, credential!) } : {}) },
  };
}

/** The builder's result, from the end of its log; null where it printed none. */
export function buildResult(log: string): Record<string, any> | null {
  const at = log.lastIndexOf(BUILD_RESULT_MARK);
  if (at < 0) return null;
  const line = log.slice(at + BUILD_RESULT_MARK.length).split("\n")[0].trim();
  try {
    return JSON.parse(Buffer.from(line, "base64").toString("utf8")) as Record<string, any>;
  } catch {
    return null;
  }
}

/**
 * A read of a public registry's mirror in the cell's Zot (AFK-14923): an
 * image's or a Feature's manifest or blob under `mirror/<registry>/`, by tag
 * or digest, and never its tags, an upload or another route. It is what a
 * build's devcontainers CLI reads of a base image and its Features on a cell
 * with registries of its own, which the fenced BuildKit's own pulls already
 * read there, unsigned.
 */
const MIRROR_READ = /^\/v2\/(mirror\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+)\/(manifests\/[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|manifests\/sha256:[0-9a-f]{64}|blobs\/sha256:[0-9a-f]{64})$/;

/**
 * What the push forwarder passes to the cell's Zot, for a build that may push
 * only under `repository` (`products/<slug>/toolchain`) and the services' one
 * level below it: the registry's ping, that repository's manifests,
 * blobs, uploads and tags, and reads of Zot's mirrors ({@link MIRROR_READ}).
 * Nothing else answers across repositories here: no
 * catalog, no extension, no referrers, no other name. A cross-repository
 * mount is stripped (BuildKit uploads instead); an upload under way keeps
 * the state its Location gave it, and a new upload or a tag list only the
 * keys it needs. Null where it is refused, else the
 * path and query to send on, unchanged otherwise.
 */
export function pushForwardable(method: string, url: string, repository: string): { path: string; name: string | null } | null {
  const m = method.toUpperCase();
  const q = url.indexOf("?");
  const p = q < 0 ? url : url.slice(0, q);
  const query = new URLSearchParams(q < 0 ? "" : url.slice(q + 1));
  // Decoded once, by refusing anything encoded: a registry's names need none.
  if (p.includes("%") || p.includes("..") || p.includes("//") || p.includes("\\")) return null;
  const open = openRead(m, p);
  if (open !== undefined) return open;
  if (!p.startsWith(`/v2/${repository}/`)) return null;
  const rest = p.slice(`/v2/${repository}`.length);
  const own = /^(\/[a-z0-9]+(?:[._-][a-z0-9]+)*)?\/(manifests\/[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|manifests\/sha256:[0-9a-f]{64}|blobs\/sha256:[0-9a-f]{64}|blobs\/uploads\/|blobs\/uploads\/[A-Za-z0-9._=-]{1,200}|tags\/list)$/.exec(rest);
  if (!own) return null;
  const name = `${repository}${own[1] ?? ""}`;
  const route = own[2];
  const ok =
    route.startsWith("manifests/") ? ["GET", "HEAD", "PUT"].includes(m)
    : route === "blobs/uploads/" ? m === "POST"
    : route.startsWith("blobs/uploads/") ? ["GET", "PATCH", "PUT", "DELETE"].includes(m)
    : route.startsWith("blobs/") ? m === "GET" || m === "HEAD"
    : m === "GET";
  if (!ok) return null;
  const s = keptQuery(route, query);
  return { path: `/v2/${name}/${route}${s ? `?${s}` : ""}`, name };
}

/**
 * What {@link pushForwardable} passes whatever a build's scope: the
 * registry's ping, and a read of Zot's mirrors ({@link MIRROR_READ}), each
 * by GET or HEAD alone (null for any other method); undefined for any other
 * path, which the scope decides.
 */
function openRead(method: string, p: string): { path: string; name: string | null } | null | undefined {
  const read = method === "GET" || method === "HEAD";
  if (p === "/v2/" || p === "/v2") return read ? { path: "/v2/", name: null } : null;
  const mirror = MIRROR_READ.exec(p);
  if (!mirror) return undefined;
  return read ? { path: `/v2/${mirror[1]}/${mirror[2]}`, name: mirror[1] } : null;
}

/** The query keys a new upload and a tag list keep: its digest, and its paging. */
const KEPT_KEYS: Record<string, string[]> = { "blobs/uploads/": ["digest"], "tags/list": ["n", "last"] };

/**
 * The query {@link pushForwardable} sends on: an upload's session keeps the
 * query its Location gave it (a registry's own state) but a mount; a new
 * upload and a tag list, their {@link KEPT_KEYS}; anything else, none.
 */
function keptQuery(route: string, query: URLSearchParams): string {
  if (route.startsWith("blobs/uploads/") && route !== "blobs/uploads/") return new URLSearchParams([...query].filter(([k]) => k !== "mount" && k !== "from")).toString();
  const keep = new URLSearchParams();
  for (const k of KEPT_KEYS[route] ?? []) {
    const v = query.get(k);
    if (v !== null) keep.set(k, v);
  }
  return keep.toString();
}

/**
 * A Location from Zot, as the build sees it: an upload's under the same name,
 * or, once an upload or a manifest is done, the blob or manifest it made
 * (a registry answers a finished PUT 201 with that), by digest under the
 * same name. Null where it points anywhere else.
 */
export function pushLocation(location: string, name: string): string | null {
  let p: string;
  try {
    const u = new URL(location, "http://zot.invalid");
    p = `${u.pathname}${u.search}`;
  } catch {
    return null;
  }
  if (p.includes("..") || p.includes("//")) return null;
  // An upload under way, or what it made: the blob, or a manifest by digest.
  if (p.startsWith(`/v2/${name}/blobs/uploads/`)) return p;
  return new RegExp(`^/v2/${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(blobs|manifests)/sha256:[0-9a-f]{64}$`).test(p) ? p : null;
}

// ---------------------------------------------------------------------------
// A delivery's images, built in its client's cell (AFK-1195).

/** The line the build pod's last container prints for each image: its name, then BuildKit's metadata. */
export const DELIVERY_BUILD_MARK = "AFK-DELIVERY-BUILD ";

export const DELIVERY_BUILD_POD_NAME = /^afk-delivery-[a-z0-9]{1,16}$/;
const IMAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/** The Zot repository a target's delivery builds push under, each image one level below: `products/<slug>/delivery-<target>`. */
export function deliveryRepository(slug: string, target: string): string {
  if (!IMAGE_NAME.test(String(target))) throw new Error(`${target} is not a target's name`);
  return `products/${productSlug(slug)}/delivery-${target.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`;
}

const BUILD_SECRET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The build secrets a delivery names (AFK-1168), checked: each id a
 * BuildKit secret's, each key one of this client's own delivery secrets
 * (`<scope>/clients/<client>/<name>`), and each given its key in the
 * build's own Secret, `s<image>-<secret>`.
 */
export function deliveryBuildSecrets(a: DeliveryBuildArgs): { image: string; id: string; key: string; property: string; secretKey: string }[] {
  const out: { image: string; id: string; key: string; property: string; secretKey: string }[] = [];
  a.images.forEach((i, n) => {
    const seen = new Set<string>();
    (i.secrets ?? []).forEach((x, m) => {
      if (!BUILD_SECRET_ID.test(String(x.id)) || seen.has(x.id)) throw new Error(`${i.name}'s build secret ${x.id} is not a BuildKit secret id`);
      seen.add(x.id);
      const parts = String(x.key).split("/");
      if (parts.length < 4 || parts[1] !== "clients" || parts[2] !== a.clientId || parts.some((p) => !/^[A-Za-z0-9._-]+$/.test(p) || p === "." || p === "..")) {
        throw new Error(`${i.name}'s build secret ${x.id} is not one of this client's delivery secrets`);
      }
      if (!/^[A-Za-z0-9._-]{1,200}$/.test(String(x.property))) throw new Error(`${i.name}'s build secret ${x.id} names no field`);
      out.push({ image: i.name, id: x.id, key: x.key, property: x.property, secretKey: `s${n}-${m}` });
    });
  });
  return out;
}

/** The name of the Secret a build's secrets are synced into, made for that build and removed with it. */
export const deliveryBuildSecretsName = (name: string) => `${name}-secrets`;

/**
 * A build's own store and ExternalSecret (AFK-1168), in the client's
 * delivery namespace: External Secrets signs in with the namespace's
 * delivery identity and syncs exactly the keys the build names into a Secret
 * made for it. The build's pod never holds that identity.
 */
export function deliveryBuildSecretManifests(cfg: Config, client: CellClient, a: DeliveryBuildArgs, name: string): { path: string; body: Record<string, any> }[] {
  const secrets = deliveryBuildSecrets(a);
  if (secrets.length === 0) return [];
  const ns = namespacesOf(cfg, client).delivery;
  const labels = { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [TASK_LABEL]: "delivery-build" };
  return [
    {
      path: `/apis/external-secrets.io/v1/namespaces/${ns}/secretstores`,
      body: {
        apiVersion: "external-secrets.io/v1",
        kind: "SecretStore",
        metadata: { name, namespace: ns, labels },
        spec: {
          provider: {
            vault: {
              server: `http://${cfg.serviceHost}:8200`,
              path: "delivery",
              version: "v2",
              auth: { jwt: { path: "jwt-cells", role: "delivery", secretRef: { name: "openbao-jwt", key: "jwt" } } },
            },
          },
        },
      },
    },
    {
      path: `/apis/external-secrets.io/v1/namespaces/${ns}/externalsecrets`,
      body: {
        apiVersion: "external-secrets.io/v1",
        kind: "ExternalSecret",
        metadata: { name, namespace: ns, labels },
        spec: {
          refreshInterval: "1h",
          secretStoreRef: { name, kind: "SecretStore" },
          target: { name: deliveryBuildSecretsName(name), creationPolicy: "Owner", deletionPolicy: "Delete", template: { metadata: { labels } } },
          data: secrets.map((x) => ({ secretKey: x.secretKey, remoteRef: { key: x.key, property: x.property } })),
        },
      },
    },
  ];
}

/** A repo-relative path, refused where it leaves the tree. */
function inTree(p: string, what: string): string {
  const parts = String(p).split("/").filter((x) => x && x !== ".");
  if (!/^[A-Za-z0-9._/-]*$/.test(String(p)) || parts.includes("..") || String(p).startsWith("/")) throw new Error(`${what} ${p} is not a path in the tree`);
  return parts.length ? `/work/${parts.join("/")}` : "/work";
}

/**
 * The installation's proxy (AFK-3816) as BuildKit's predefined proxy args,
 * which stay out of the cache key and the history, for a build's steps on the
 * unfenced BuildKit: they reach the internet themselves, not through the
 * gateway. Only a proxy taking no token, so never AFK-1562's outer gateway.
 * Empty where the cell's cluster reaches the internet itself.
 */
export function upstreamBuildArgs(up: Config["gatewayUpstream"]): Record<string, string> {
  if (!up || up.token) return {};
  const url = `http://${up.address}`;
  // Loopback first, ::1 among it, as a fenced run's NO_PROXY names it: the
  // chart's afk-runc turns NODE_USE_ENV_PROXY on for a step only where all
  // three go past the proxy, and Node's fetch reaches it only then (AFK-3799).
  const no = [...new Set(["localhost", "127.0.0.1", "::1", ...up.noProxy])].join(",");
  return { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url, NO_PROXY: no, no_proxy: no };
}

/** Where a delivery build's bundle of the installation's CA goes, as the chart's own `upstream-ca` writes one for the gateway. */
export const DELIVERY_BUILD_CA = { dir: "/etc/afk/upstream", bundle: "/etc/afk/upstream/bundle.crt" } as const;

/** The image's system bundle, then the installation's CA from `AFK_UPSTREAM_CA`, as the delivery build's bundle. */
function deliveryBuildCaScript(): string {
  return `for f in ${SYSTEM_BUNDLES.join(" ")}; do if [ -f "$f" ]; then cat "$f"; [ -z "$(tail -c 1 "$f")" ] || echo; break; fi; done > ${DELIVERY_BUILD_CA.bundle}; printf '%s\\n' "$AFK_UPSTREAM_CA" >> ${DELIVERY_BUILD_CA.bundle}; `;
}

/**
 * A delivery's build pod, in the client's delivery namespace (AFK-1195):
 * 1. `tree` fetches the commit's tree from the agent's tree forwarder;
 * 2. one `build-<image>` per image runs buildctl against the cell's BuildKit,
 *    for the target's platform, pushing through the agent's push forwarder,
 *    the pod's one credential a sign-in good under the target's delivery
 *    repository for this build's life, and writing BuildKit's metadata;
 * 3. `report` prints each image's metadata for the agent to read.
 * Every argument is a container's argv, never a shell line. No service
 * account token, and no delivery JWT: the build reads no delivery secret
 * itself. A build secret the target names (AFK-1168) arrives synced into
 * the build's own Secret ({@link deliveryBuildSecretManifests}), mounted
 * only into that image's build as BuildKit's `--secret`. Behind the
 * installation's proxy, each build's buildctl takes it (AFK-10843), since
 * BuildKit asks its client for each registry's token, as the agent's own
 * buildctl does ({@link upstreamBuildArgs}); where the installation names a
 * CA, `tree` writes the image's system bundle and that CA into a bundle each
 * build trusts as its `SSL_CERT_FILE`.
 */
export function deliveryBuildPod(cfg: Config, client: CellClient, a: DeliveryBuildArgs, name: string, secret: string, buildctlImage: string): Record<string, any> {
  if (!DELIVERY_BUILD_POD_NAME.test(name)) throw new Error(`${name} is not a delivery build pod's name`);
  if (!TOKEN.test(a.tree)) throw new Error("the tree the hub named is not a token");
  if (!/^[0-9a-f]{40}$/.test(String(a.sha))) throw new Error("that is not a commit");
  if (!/^linux\/(arm64|amd64)$/.test(String(a.platform))) throw new Error(`${a.platform} is not a platform`);
  if (!Array.isArray(a.images) || a.images.length === 0 || a.images.length > 10) throw new Error("a delivery builds one to ten images");
  const ns = namespacesOf(cfg, client).delivery;
  const repository = deliveryRepository(a.product, a.target);
  const push = `${cfg.serviceHost}:${PUSH_PORT}/${repository}`;
  const labels = { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [TASK_LABEL]: "delivery-build", [PRODUCT_LABEL]: productSlug(a.product) };
  const hardened = { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } };
  // Its helpers' memory is what afk has run them at: none of the 1,460 release builds in afk-pg's release_builds from 30 Oct to 23 Nov 2026 named a kill for memory (AFK-8992).
  const small = { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "256Mi" } };
  const work = { name: "work", mountPath: "/work" };
  const proxy = upstreamBuildArgs(cfg.gatewayUpstream);
  const ca = cfg.upstreamCa ? { name: "upstream", mountPath: DELIVERY_BUILD_CA.dir } : null;
  const seen = new Set<string>();
  const secrets = deliveryBuildSecrets(a);
  // Each image's secrets in a volume of its own, mounted only into that image's build.
  const secretVolumes = a.images
    .map((i, n) => ({ image: i.name, n, items: secrets.filter((x) => x.image === i.name) }))
    .filter((v) => v.items.length > 0)
    .map((v) => ({
      image: v.image,
      volume: { name: `secrets-${v.n}`, secret: { secretName: deliveryBuildSecretsName(name), defaultMode: 0o440, items: v.items.map((x) => ({ key: x.secretKey, path: x.id })) } },
      args: v.items.flatMap((x) => ["--secret", `id=${x.id},src=/secrets/${x.id}`]),
    }));
  const builds = a.images.map((i) => {
    if (!IMAGE_NAME.test(String(i.name)) || seen.has(i.name)) throw new Error(`${i.name} is not an image name`);
    seen.add(i.name);
    const dockerfile = inTree(i.dockerfile, "the Dockerfile");
    if (dockerfile === "/work") throw new Error(`${i.name} names no Dockerfile`);
    const contexts = Object.entries(i.previous ?? {}).map(([ctx, digest]) => {
      if (!IMAGE_NAME.test(ctx) || !/^sha256:[0-9a-f]{64}$/.test(String(digest))) throw new Error(`${i.name}'s ${ctx} is not a previous image by digest`);
      return ["--opt", `context:${ctx}=docker-image://${push}/${i.name}@${digest}`];
    });
    return {
      name: `build-${i.name.replace(/[^a-z0-9-]+/g, "-")}`.slice(0, 63),
      image: buildctlImage,
      command: ["buildctl"],
      args: [
        "--addr", wayOut(cfg, "delivery-build", a, client).buildkit!.addr,
        "build", "--frontend", "dockerfile.v0",
        "--local", `context=${inTree(i.context, "the context")}`,
        "--local", `dockerfile=${path.posix.dirname(dockerfile)}`,
        "--opt", `filename=${path.posix.basename(dockerfile)}`,
        "--opt", `platform=${a.platform}`,
        ...(i.target ? ["--opt", `target=${String(i.target)}`] : []),
        ...Object.entries(i.args ?? {}).flatMap(([k, v]) => {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`${k} is not a build arg`);
          return ["--opt", `build-arg:${k}=${String(v)}`];
        }),
        ...contexts.flat(),
        ...(secretVolumes.find((v) => v.image === i.name)?.args ?? []),
        "--output", `type=image,name=${push}/${i.name}:${a.sha},push=true,oci-mediatypes=true`,
        "--metadata-file", `/work/.afk-meta/${i.name}.json`,
      ],
      env: [
        { name: "DOCKER_CONFIG", value: "/push" },
        { name: "HOME", value: "/tmp" },
        ...Object.entries(proxy).map(([name, value]) => ({ name, value })),
        ...(ca ? [{ name: "SSL_CERT_FILE", value: DELIVERY_BUILD_CA.bundle }] : []),
      ],
      volumeMounts: [
        work,
        { name: "push", mountPath: "/push", readOnly: true },
        { name: "tmp", mountPath: "/tmp" },
        ...(ca ? [{ ...ca, readOnly: true }] : []),
        ...secretVolumes.filter((v) => v.image === i.name).map((v) => ({ name: v.volume.name, mountPath: "/secrets", readOnly: true })),
      ],
      securityContext: hardened,
      resources: small,
    };
  });
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name, namespace: ns, labels },
    spec: {
      restartPolicy: "Never",
      ...priorityClass(cfg, "landing"),
      automountServiceAccountToken: false,
      ...pullSecrets(cfg),
      enableServiceLinks: false,
      activeDeadlineSeconds: 3600,
      terminationGracePeriodSeconds: 10,
      securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, fsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
      ...placementSpec(burstPool(cfg)),
      volumes: [
        // Read 23 Nov 2026: none of the 1,460 release builds in afk-pg's release_builds since 30 Oct was evicted or ran out of room (AFK-8992).
        { name: "work", emptyDir: { sizeLimit: "4Gi" } },
        { name: "tmp", emptyDir: {} },
        ...(ca ? [{ name: ca.name, emptyDir: { sizeLimit: "1Mi" } }] : []),
        { name: "push", secret: { secretName: secret, items: [{ key: "config.json", path: "config.json" }] } },
        ...secretVolumes.map((v) => v.volume),
      ],
      initContainers: [
        {
          name: "tree",
          image: buildctlImage,
          command: ["sh", "-c", `set -e; ${ca ? deliveryBuildCaScript() : ""}mkdir -p /work/.afk-meta; wget -qO /tmp/t.tar "http://${cfg.serviceHost}:${TREE_PORT}/trees/${a.tree}"; tar -xf /tmp/t.tar -C /work; rm -f /tmp/t.tar`],
          ...(ca ? { env: [{ name: "AFK_UPSTREAM_CA", value: cfg.upstreamCa }] } : {}),
          volumeMounts: [work, { name: "tmp", mountPath: "/tmp" }, ...(ca ? [ca] : [])],
          securityContext: hardened,
          resources: small,
        },
        ...builds,
      ],
      containers: [
        {
          name: "report",
          image: buildctlImage,
          command: ["sh", "-c", `for f in /work/.afk-meta/*.json; do printf '${DELIVERY_BUILD_MARK}%s %s\\n' "$(basename "$f" .json)" "$(tr -d '\\n' < "$f")"; done`],
          volumeMounts: [work],
          securityContext: hardened,
          resources: small,
        },
      ],
    },
  };
}

/** The build's sign-in on the push forwarder, as the Secret its pod mounts, in the client's delivery namespace. */
export function deliveryBuildSecret(cfg: Config, client: CellClient, name: string, token: string): Record<string, any> {
  const auth = Buffer.from(`${PUSH_USER}:${token}`).toString("base64");
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name, namespace: namespacesOf(cfg, client).delivery, labels: { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [TASK_LABEL]: "delivery-build" } },
    type: "Opaque",
    stringData: { "config.json": JSON.stringify({ auths: { [`${cfg.serviceHost}:${PUSH_PORT}`]: { auth } } }) },
  };
}

/** Each image's digest, from the report container's log: null for one it didn't name. */
export function deliveryBuildDigests(log: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of log.split("\n")) {
    const at = line.indexOf(DELIVERY_BUILD_MARK);
    if (at < 0) continue;
    const rest = line.slice(at + DELIVERY_BUILD_MARK.length);
    const space = rest.indexOf(" ");
    if (space < 0) continue;
    try {
      const digest = String((JSON.parse(rest.slice(space + 1)) as Record<string, unknown>)["containerimage.digest"] ?? "");
      if (/^sha256:[0-9a-f]{64}$/.test(digest)) out[rest.slice(0, space)] = digest;
    } catch {
      // A line cut short names nothing.
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// A Do's Compose services, as native sidecars in its pod (AFK-1070).

export const SIDECAR_NAME = /^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$/;
export const FILES_NAME = /^toolchain-files-[a-z0-9-]{1,40}$/;

/** A sidecar's image, as the cell's nodes pull it: the cell's own build of it, or a public one through the mirror. */
export function sidecarImage(cfg: Pick<Config, "zotHost" | "mirrors">, slug: string, image: string): string {
  if (image.startsWith("products/")) {
    if (!image.startsWith(`${toolchainRepository(slug)}/`)) throw new Error(`${image} is not ${slug}'s`);
    return inZot(cfg, image);
  }
  return mirrorImage(cfg, image);
}

/**
 * The pod's meter (AFK-1291): a small scratch volume each sidecar copies its
 * own cgroup `memory.peak` into, since each container's cgroup is its own and
 * the runner, reading only its own, reports what it finds there
 * (`src/lib/pod-peaks.ts`).
 */
export const METER_VOLUME = "afk-meter";
export const METER_DIR = "/afk-meter" satisfies typeof HUB_METER_DIR;
/** The least a sidecar is given: the hub's `SIDECAR_FLOOR`, the same by its type (AFK-8998). */
const SIDECAR_FLOOR = 67_108_864 satisfies typeof HUB_SIDECAR_FLOOR;
/** What a service's container name starts with: the hub's `SERVICE_PREFIX`, which tells a service's OOM kill by it, the same by its type (AFK-9965). */
export const SERVICE_PREFIX = "svc-" satisfies typeof HUB_SERVICE_PREFIX;

/**
 * A sidecar's readiness probe that copies its peak into the meter, every ten
 * seconds. Where its kernel keeps no `memory.peak` (before 5.19, AFK-6628) it
 * keeps the highest `memory.current` it has read there instead, sampled as
 * the runner samples its own. Each write goes to a file beside it and is moved
 * into place, so the runner never reads half a number, and a file a killed
 * write left empty or garbled reads as nothing kept yet. Nothing waits on a
 * Do's pod being ready, so a sidecar whose image has no `sh` only reads as
 * not ready, and its peak as unknown.
 */
export function meterProbe(name: string): Record<string, any> {
  if (!/^[a-z0-9-]{1,63}$/.test(name)) throw new Error(`${name} is not a sidecar's name`);
  const script =
    `g=/sys/fs/cgroup; m=${METER_DIR}/${name}; ` +
    `if [ -r $g/memory.peak ]; then cp -f $g/memory.peak $m.t && mv -f $m.t $m; exit; fi; ` +
    `c=$(cat $g/memory.current); case "$c" in ''|*[!0-9]*) exit 1;; esac; ` +
    `o=$(cat $m 2>/dev/null); case "$o" in ''|*[!0-9]*) o=0;; esac; ` +
    `if [ "$c" -gt "$o" ]; then echo "$c" > $m.t && mv -f $m.t $m; fi`;
  return { exec: { command: ["sh", "-c", script] }, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 1 };
}

/** The pod's sidecars, its scratch volumes, and the names its hosts file maps to the pod's loopback. */
export function sidecars(cfg: Config, slug: string, services: SidecarArgs[], files: string | null): { containers: Record<string, any>[]; volumes: Record<string, any>[]; hostnames: string[] } {
  const containers: Record<string, any>[] = [];
  const volumes: Record<string, any>[] = [];
  const hostnames: string[] = [];
  if (files !== null && !FILES_NAME.test(files)) throw new Error(`${files} is not a toolchain's files`);
  for (const s of services) {
    const name = `${SERVICE_PREFIX}${s.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`.slice(0, 63).replace(/-+$/, "");
    if (!SIDECAR_NAME.test(name.slice(SERVICE_PREFIX.length))) throw new Error(`${s.name} is not a service's name`);
    const mounts: Record<string, any>[] = [{ name: METER_VOLUME, mountPath: METER_DIR }];
    for (const f of s.files) {
      if (!files) throw new Error(`${s.name} mounts files, and no files came with it`);
      if (!/^f[0-9]{1,3}$/.test(f.key) || !f.target.startsWith("/")) throw new Error(`${s.name}'s file ${f.target} is not one of its toolchain's`);
      mounts.push({ name: "toolchain-files", mountPath: f.target, subPath: f.key, readOnly: true });
    }
    for (const t of s.scratch) {
      if (!t.startsWith("/")) continue;
      const v = `scratch-${volumes.length}`;
      volumes.push({ name: v, emptyDir: {} });
      mounts.push({ name: v, mountPath: t });
    }
    const user = s.user && /^\d+(:\d+)?$/.test(s.user) ? s.user.split(":").map(Number) : null;
    const memory = String(Math.max(SIDECAR_FLOOR, Math.floor(s.memoryBytes)));
    const c: Record<string, any> = {
      name,
      image: sidecarImage(cfg, slug, s.image),
      // A native sidecar: it runs for the session's life, and the session starts once it has started.
      restartPolicy: "Always",
      env: Object.entries(s.env).map(([k, value]) => ({ name: k, value: String(value) })),
      ports: s.ports.filter((p) => Number.isInteger(p) && p > 0 && p < 65536).map((containerPort) => ({ containerPort })),
      ...(s.entrypoint ? { command: s.entrypoint } : {}),
      ...(s.command ? { args: s.command } : {}),
      ...(s.workingDir ? { workingDir: s.workingDir } : {}),
      securityContext: {
        allowPrivilegeEscalation: false,
        ...(user ? { runAsUser: user[0], ...(user.length > 1 ? { runAsGroup: user[1] } : {}) } : {}),
      },
      resources: { requests: { cpu: "50m", memory }, limits: { memory } },
      readinessProbe: meterProbe(name),
      volumeMounts: mounts,
    };
    if (s.health) {
      // Compose counts retries after a start period; a pod gets one budget
      // for starting, and a cold Keycloak can take minutes, so at least five.
      c.startupProbe = {
        exec: { command: s.health.exec },
        initialDelaySeconds: Math.max(0, Math.floor(s.health.startPeriodSeconds)),
        periodSeconds: Math.max(1, Math.floor(s.health.intervalSeconds)),
        timeoutSeconds: Math.max(1, Math.floor(s.health.timeoutSeconds)),
        failureThreshold: Math.max(s.health.retries, Math.ceil(300 / Math.max(1, s.health.intervalSeconds))),
      };
    }
    containers.push(c);
    for (const h of [s.name, ...s.aliases]) if (/^[a-z0-9]([a-z0-9.-]{0,62})$/i.test(h) && !hostnames.includes(h)) hostnames.push(h);
  }
  if (files) volumes.push({ name: "toolchain-files", configMap: { name: files } });
  if (containers.length > 0) volumes.push({ name: METER_VOLUME, emptyDir: { sizeLimit: "1Mi" } });
  return { containers, volumes, hostnames };
}

/** The ConfigMap a toolchain's services' files are in: one per toolchain build, shared by its Dos. */
export function filesConfigMap(cfg: Config, client: CellClient, name: string, data: Record<string, string>): Record<string, any> {
  if (!FILES_NAME.test(name)) throw new Error(`${name} is not a toolchain's files`);
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name, namespace: namespacesOf(cfg, client).sessions, labels: { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [TASK_LABEL]: "toolchain-files" } },
    binaryData: data,
  };
}

/**
 * The claim a product's mise cache was once kept on (AFK-1070), a disk every
 * pod of the product mounted writable at the head of its PATH, so one session
 * could plant a tool that ran in another's pod and read its credentials
 * (AFK-1934). Each session's mise is now a folder of its own disk, and the
 * agent removes these as no Sandbox names them. A sandboxed cell's was named
 * apart (AFK-1135).
 */
export function miseClaimName(slug: string, cfg: Pick<Config, "sandbox"> = { sandbox: null }): string {
  const name = `mise-${productSlug(slug)}`;
  return cfg.sandbox ? `${name.slice(0, 53)}-sandboxed` : name.slice(0, 63);
}

/** Where a product's mise cache is in its pods. */
export const MISE_MOUNT = "/opt/mise" satisfies (typeof POD)["mise"];

// ---------------------------------------------------------------------------
// Environments (AFK-814): what a product's environment gets in a cell.

export const PRODUCT_LABEL = "afk.dev-squad.com/product";
export const ENVIRONMENT_LABEL = "afk.dev-squad.com/environment";
/** The environment's host label, one DNS label under the cell's domain: the fence holds its routes to it. */
export const HOST_LABEL = "afk.dev-squad.com/host";
/** The identity an environment's chart is installed as: the cell's deployer role, nothing more. */
export const DEPLOYER = "afk-deployer";

export function dnsLabel(label: string, max: number): string {
  return label.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
}

/** `<cell>-<slug>-<env>`: the hub computes the same (`cellNamespace` in src/lib/environments/place.ts). */
export function environmentNamespace(cfg: Pick<Config, "cell">, slug: string, env: string): string {
  const suffix = `-${dnsLabel(env, 30)}`;
  return `${cfg.cell}-${dnsLabel(slug, 63 - cfg.cell.length - 1 - suffix.length)}${suffix}`;
}

/**
 * A Do's own environment's machines door, as its virtual cluster's syncer
 * names the Service in the environment's namespace here (AFK-1683):
 * `afk-machines` in the namespace of the same name inside, from release
 * `vcluster`, as `check.sh` finds the cluster's DNS.
 */
export function environmentDoorHost(ns: string): string {
  return `afk-machines-x-${ns}-x-vcluster.${ns}.svc`;
}

/** `<env>-<slug>`, the environment's host under the cell's domain (`cellHostLabel` on the hub). */
export function environmentHostLabel(slug: string, env: string): string {
  const head = `${dnsLabel(env, 30)}-`;
  return `${head}${dnsLabel(slug, 63 - head.length)}`;
}

// The hub's grammar for both (`cells/names.ts`, AFK-2549), copied: a copy
// that drifts from the hub's fails the typecheck.
export const PRODUCT_SLUG = "^[a-z0-9][a-z0-9-]{0,62}$" satisfies typeof HUB_PRODUCT_SLUG;
export const ENVIRONMENT_NAME = "^(integration|demo|do-[a-z0-9-]{1,40})$" satisfies typeof HUB_ENVIRONMENT_NAME;
const SLUG = new RegExp(PRODUCT_SLUG);
const ENVIRONMENT = new RegExp(ENVIRONMENT_NAME);

/** An environment's name, as the hub sends it: integration, demo, or a Do's own `do-<ref>`. */
export function environmentName(env: unknown): string {
  const e = String(env ?? "");
  if (ENVIRONMENT.test(e)) return e;
  throw new Error(`${e || "(none)"} is not an environment`);
}

/** A product's slug, as the hub sends it. */
export function productSlug(slug: unknown): string {
  const p = String(slug ?? "");
  if (!SLUG.test(p)) throw new Error(`${p || "(none)"} is not a product's slug`);
  return p;
}

/**
 * Everything an environment's namespace holds before its chart: the
 * namespace, labelled for the cell, the client, the product and its host;
 * the agent's own binding of the client role; the deployer, bound to the
 * cell's deployer role; the client's quota and defaults; the network policy,
 * which lets the environments' ingress in; and its own secret store. Whether
 * it is fenced behind the gateway is its install's way out ({@link wayOut}),
 * decided once in FENCES, never here.
 */
export function environmentManifests(
  cfg: Config,
  client: CellClient,
  slug: string,
  env: string,
  {
    fenced,
    ownPolicies = false,
    virtual = false,
    resolver = false,
    apiEntity = false,
    pull = null,
  }: { fenced: boolean; ownPolicies?: boolean; virtual?: boolean; resolver?: boolean; apiEntity?: boolean; pull?: ZotPull | null },
): { path: string; body: Record<string, any> }[] {
  if (!cfg.environments) throw new Error("this cell's chart names no environments domain, so it serves no environments");
  const ns = environmentNamespace(cfg, slug, env);
  const labels = {
    [CELL_LABEL]: cfg.cell,
    [CLIENT_LABEL]: client.id,
    [PURPOSE_LABEL]: "environment",
    [PRODUCT_LABEL]: slug,
    [ENVIRONMENT_LABEL]: env,
    [HOST_LABEL]: environmentHostLabel(slug, env),
    // What the gateway's own policy lets in on its proxy (AFK-1562).
    ...(fenced ? { [EGRESS_LABEL]: "gateway" } : {}),
    "app.kubernetes.io/managed-by": "afk-cell-agent",
    // A chart installs what it likes in its namespace, but never a pod that
    // reaches past it to its node: no privilege, host path or host network.
    "pod-security.kubernetes.io/enforce": "baseline",
  };
  // Its pull secret and default ServiceAccount too (AFK-6259), as its client's workloads namespace holds them.
  const workloads = clientManifests(cfg, client, "workloads", { pull, environment: true })
    .filter((m) => m.body.kind !== "Namespace" && m.body.kind !== "NetworkPolicy")
    .map((m) => ({
      path: m.path.replace(`/namespaces/${namespacesOf(cfg, client).workloads}/`, `/namespaces/${ns}/`),
      body: { ...m.body, metadata: { ...m.body.metadata, namespace: ns, labels } },
    }));
  return [
    {
      path: `/api/v1/namespaces/${ns}`,
      body: { apiVersion: "v1", kind: "Namespace", metadata: { name: ns, labels, annotations: { "afk.dev-squad.com/client-name": client.name } } },
    },
    ...workloads,
    {
      path: `/api/v1/namespaces/${ns}/serviceaccounts/${DEPLOYER}`,
      body: { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: DEPLOYER, namespace: ns, labels }, automountServiceAccountToken: false },
    },
    {
      path: `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings/${DEPLOYER}`,
      body: {
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "RoleBinding",
        metadata: { name: DEPLOYER, namespace: ns, labels },
        roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: cfg.environments.deployerRole },
        subjects: [{ kind: "ServiceAccount", name: DEPLOYER, namespace: ns }],
      },
    },
    ...(fenced ? environmentNetworkPolicy(cfg, ns, labels, { virtual, ownPolicies, resolver, apiEntity }) : networkPolicies(cfg, ns, labels, { environment: true, ownPolicies })),
    // A slim cell (AFK-1210) has no External Secrets: its secrets are plain.
    ...(cfg.openbao !== false ? [environmentSecretStore(cfg, ns, labels)] : []),
  ];
}

// ---------------------------------------------------------------------------
// A Do's own environment's way out, through the cell's egress gateway (AFK-1562).

/** On a fenced environment's namespace: what the gateway's policy admits on its proxy. */
export const EGRESS_LABEL = "afk.dev-squad.com/egress";

/** The Secret a fenced environment's pods may take their way out from (`envFrom`), synced into a virtual cluster at the same name. */
export const EGRESS_SECRET = "afk-egress";

/** A Do's own environment, `do-<ref>`: its unlanded branch, which nobody has reviewed. */
function doEnvironment(env: unknown): boolean {
  return typeof env === "string" && env.startsWith("do-");
}

/**
 * A fenced environment's policy (AFK-1562): in, as any environment, from the
 * cell's own namespaces and its ingress pods; out, only to its own namespace,
 * the cell's ingress pods (its own URL), its DNS and the gateway's proxy,
 * never its model listener. A pod that ignores the proxy fails closed.
 * Its DNS is the cell's resolver, on the environments' port (AFK-1622),
 * where the fence points every pod there (`resolver`): never the cluster's
 * DNS, which forwards outside names, so a lookup carries nothing out. Until
 * the fence does (`ENV_DNS_MARKER`), the cluster's DNS stays, with ADR
 * 0072's AFK-1562 residual. A virtual cluster's control plane reaches the
 * cluster's API on 443, and only it, at a private address too where the
 * cell names one in `apiServerCidrs`, taking only its single addresses, never
 * a range such as a VPC the agent may reach (AFK-13741): the selector leaves
 * out every pod its syncer copied from inside, which carries `vcluster.loft.sh/managed-by`.
 * Where the API server runs on the node itself (`apiEntity`, AFK-15220), no
 * ipBlock selects it under Cilium, so the same pods reach it by Cilium's
 * `kube-apiserver` entity too, through {@link vclusterApiEntity}.
 */
export function environmentNetworkPolicy(
  cfg: Config,
  ns: string,
  labels: Record<string, string>,
  { virtual = false, ownPolicies = false, resolver = false, apiEntity = false }: { virtual?: boolean; ownPolicies?: boolean; resolver?: boolean; apiEntity?: boolean } = {},
): { path: string; body: Record<string, any> }[] {
  const ownCell = { namespaceSelector: { matchLabels: { [CELL_LABEL]: cfg.cell } } };
  const cellNs = { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": cfg.namespace } } };
  const ingressPods = cfg.environments?.ingressPods;
  const fromIngress = ingressPods
    ? [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": ingressPods.namespace } }, podSelector: { matchLabels: ingressPods.labels } }]
    : [];
  const egress: Record<string, any>[] = [
    { to: [{ podSelector: {} }] },
    resolver
      ? {
          // The resolver's pods at their own port: a policy reads a Service's address after it is translated.
          to: [{ ...cellNs, podSelector: { matchLabels: { app: ENV_RESOLVER.app } } }],
          ports: [{ port: ENV_RESOLVER.port, protocol: "UDP" }, { port: ENV_RESOLVER.port, protocol: "TCP" }],
        }
      : {
          to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }],
          ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
        },
    { to: [{ ...cellNs, podSelector: { matchLabels: { app: "afk-gateway" } } }], ports: [{ port: GATEWAY.proxyPort, protocol: "TCP" }] },
    ...(fromIngress.length > 0 ? [{ to: fromIngress }] : []),
  ];
  const out: { path: string; body: Record<string, any> }[] = [
    {
      path: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/afk-cell`,
      body: {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: "afk-cell", namespace: ns, labels },
        spec: {
          // Where the fence admits its own policies (AFK-1570), the pods it labels are held by those and `afk-cell-fenced` instead.
          podSelector: ownPolicies ? { matchExpressions: [{ key: FENCE_LABEL, operator: "DoesNotExist" }] } : {},
          policyTypes: ["Ingress", "Egress"],
          ingress: [{ from: [ownCell] }, ...(fromIngress.length > 0 ? [{ from: fromIngress }] : []), FROM_CNPG_OPERATOR],
          egress,
        },
      },
    },
    ...networkPolicies(cfg, ns, labels, { environment: true, ownPolicies }).filter((m) => m.body.metadata.name === FENCED_POLICY),
  ];
  if (virtual) {
    out.push({
      path: `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${VCLUSTER_API_POLICY}`,
      body: {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: VCLUSTER_API_POLICY, namespace: ns, labels },
        spec: {
          podSelector: { matchLabels: { app: "vcluster" }, matchExpressions: [{ key: "vcluster.loft.sh/managed-by", operator: "DoesNotExist" }] },
          policyTypes: ["Egress"],
          egress: [
            {
              // The cluster's API where denyCidrs holds it, at a private address (AFK-13741).
              to: [{ ipBlock: { cidr: "0.0.0.0/0", except: cfg.denyCidrs } }, ...apiServerAddresses(cfg).map((cidr) => ({ ipBlock: { cidr } }))],
              ports: [{ port: 443, protocol: "TCP" }, { port: 6443, protocol: "TCP" }],
            },
          ],
        },
      },
    });
    if (apiEntity) out.push(...vclusterApiEntity(cfg, ns, labels));
  }
  return out;
}

/**
 * A fenced virtual environment's way to an API server on the node itself
 * (AFK-15220), where the fence renders the environment API role, as it does
 * under `network.webhookFromNode`: the agent's binding of that role in this
 * namespace alone, which grants it this one CiliumNetworkPolicy by name, and
 * then the policy, letting the control plane's pods reach Cilium's
 * `kube-apiserver` entity on the API server's port. Cilium hands policy the
 * Service's 443 already translated to it. Never the `host` entity, which
 * would reach everything on the node.
 */
export function vclusterApiEntity(cfg: Config, ns: string, labels: Record<string, string>): { path: string; body: Record<string, any> }[] {
  return [
    {
      path: `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings/${VCLUSTER_API_BINDING}`,
      body: {
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "RoleBinding",
        metadata: { name: VCLUSTER_API_BINDING, namespace: ns, labels },
        roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: cfg.environments!.apiRole },
        subjects: [{ kind: "ServiceAccount", name: "afk-cell-agent", namespace: cfg.namespace }],
      },
    },
    {
      path: `/apis/cilium.io/v2/namespaces/${ns}/ciliumnetworkpolicies/${VCLUSTER_API_POLICY}`,
      body: {
        apiVersion: "cilium.io/v2",
        kind: "CiliumNetworkPolicy",
        metadata: { name: VCLUSTER_API_POLICY, namespace: ns, labels },
        spec: {
          endpointSelector: { matchLabels: { app: "vcluster" }, matchExpressions: [{ key: "vcluster.loft.sh/managed-by", operator: "DoesNotExist" }] },
          egress: [{ toEntities: ["kube-apiserver"], toPorts: [{ ports: [{ port: "6443", protocol: "TCP" }] }] }],
        },
      },
    },
  ];
}

/** The agent's binding of the environment API role in a fenced virtual environment's namespace (AFK-15220). */
export const VCLUSTER_API_BINDING = "afk-cell-agent-api";

/**
 * The API server's own addresses among the agent's `apiServerCidrs`: a /32
 * or a /128 alone, since a cell may name the whole network the provider puts
 * its endpoints in, which a virtual cluster's control plane must never reach
 * (AFK-13741).
 */
export function apiServerAddresses(cfg: Pick<Config, "apiServerCidrs">): string[] {
  return (cfg.apiServerCidrs ?? []).filter((c) => /^[0-9.]+\/32$/.test(c) || /^[0-9a-f:]+\/128$/i.test(c));
}

/** The policy letting a fenced virtual environment's control plane reach the cluster's API: a NetworkPolicy, and a CiliumNetworkPolicy by the same name where {@link vclusterApiEntity} writes one. */
export const VCLUSTER_API_POLICY = "afk-cell-vcluster-api";

/**
 * A fenced environment's Secret `afk-egress` (AFK-1562): what its pods take
 * with `envFrom` to leave through the gateway, as a check's are told, with
 * its own token (job `environment`) in the proxy variables, its own URL and
 * the cluster's names kept off the proxy, and the gateway's CA, which is
 * public. `AFK_EGRESS_PROXY` and `AFK_EGRESS_AUTH` are the same way out for
 * a proxy of its own that chains through this one (afk's nested gateway).
 */
export function egressSecret(
  cfg: Pick<Config, "gateway">,
  ns: string,
  labels: Record<string, string>,
  gw: RunGateway,
  ownHost: string,
  gatewayCa: string | null,
  /** The gateway's Service by its address where the agent read it: a virtual cluster resolves no host Service's name. */
  address: string | null = null,
): { path: string; body: Record<string, any> } {
  if (!cfg.gateway) throw new Error("this cell runs no gateway");
  const host = address ? (address.includes(":") ? `[${address}]` : address) : cfg.gateway.host;
  const proxy = runProxy({ gateway: { host } }, gw);
  const none = [...new Set(["localhost", "127.0.0.1", "::1", ".svc", ".cluster.local", ownHost, `.${ownHost}`])].join(",");
  return {
    path: `/api/v1/namespaces/${ns}/secrets/${EGRESS_SECRET}`,
    body: {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: EGRESS_SECRET, namespace: ns, labels },
      type: "Opaque",
      stringData: {
        ...Object.fromEntries(PROXY_VARS.map((k) => [k, proxy])),
        NO_PROXY: none,
        no_proxy: none,
        NODE_USE_ENV_PROXY: "1",
        ...(gatewayCa ? { AFK_GATEWAY_CA: gatewayCa } : {}),
        AFK_EGRESS_PROXY: `${host}:${GATEWAY.proxyPort}`,
        AFK_EGRESS_AUTH: Buffer.from(`${gw.id}:${gw.token}`).toString("base64"),
      },
    },
  };
}

/** The ClusterRoleBinding that lets a virtual cluster's syncer read what it reads of the host (the fence's vcluster role). */
export function vclusterBinding(cfg: Config, ns: string): { path: string; body: Record<string, any> } {
  const name = `afk-cell-${cfg.cell}-vc-${ns}`.slice(0, 253);
  return {
    path: `/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/${name}`,
    body: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "ClusterRoleBinding",
      metadata: { name, labels: { [CELL_LABEL]: cfg.cell } },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: cfg.environments!.vclusterRole },
      subjects: [{ kind: "ServiceAccount", name: "vc-vcluster", namespace: ns }],
    },
  };
}

/**
 * vcluster's values for an environment (`cluster: virtual`): its pods,
 * services and routes synced to the host namespace, where the fence places
 * and holds them; the cell's Gateway mapped in under its own name, so a
 * route's `${gateway.*}` read the same inside as out; and no ClusterRole of
 * its own, since the agent may make none (the fence's vcluster role, bound
 * by `vclusterBinding`, reads what it needs). Where the fence admits an
 * environment's own NetworkPolicies (`ownPolicies`, AFK-1570), they are
 * synced too, so a slim cell's sessions policy fences its pods on the host.
 */
/**
 * The one Secret of an environment's namespace a virtual cluster sees
 * (AFK-1210), at the same namespace and name inside: what a person puts
 * there for the environment (afk-integration's fixture Claude account, by
 * deploy/hub/put-claude-account.sh), since a virtual cluster's own Secrets
 * are written only through its own API.
 */
export const ENVIRONMENT_SECRETS = "environment-secrets";

/**
 * Newer images than a vcluster chart version's own defaults, for the version
 * they were picked against (AFK-1479): its Kubernetes distro at the newest
 * patch of its minor, and CoreDNS at the cell resolver's pin. Another version
 * takes its own defaults until it has an entry here. `rewriteHostsTag` is the
 * Alpine the init container a synced StatefulSet pod gets runs on, pulled
 * through the cell's Zot like everything else a node runs (AFK-2403): 0.37.8
 * defaults to an unpinned 3.20, end of life since 1 Apr 2026, which a scan
 * reads clean only because nothing new is published for it (AFK-1691).
 * The distro, CoreDNS and the syncer itself are pulled through it too
 * (AFK-2499), each from the registry the chart would name: the distro and the
 * syncer from ghcr.io/loft-sh, CoreDNS from registry.k8s.io.
 */
export const VCLUSTER_IMAGES: Record<string, { k8sTag: string; coredns: string; rewriteHostsTag: string }> = {
  "0.37.8": {
    k8sTag: "v1.36.8@sha256:d225f4838c54f1ae021599a76b332e9ca3f15d39faf5653b0f2d4829dfbe60ce",
    coredns: "registry.k8s.io/coredns/coredns:v1.15.0@sha256:0a9d8c8ddf34347eb59aad9a8784f0710de88d6d112726d11d271f9bc6daca26",
    rewriteHostsTag: "3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf",
  },
};

/**
 * Where a syncer without `useSecretsForSATokens` put a synced pod's token: an
 * annotation on its host pod, under this prefix and a suffix of its own
 * (AFK-4156). Such a token lasts ten years, bound to its virtual pod, so only
 * deleting that pod revokes it.
 */
export const VCLUSTER_TOKEN_ANNOTATION = "vcluster.loft.sh/token-";

/**
 * The syncer's store in a Do's throwaway environment (AFK-8179): its
 * emptyDir's size limit. Read 23 Nov 2026 in afk's integration environment,
 * in Dev Squad's cell, whose syncer runs on the same chart (`read_cell`
 * pods): it asks 1Gi of ephemeral storage, the figure here, and has
 * restarted none (AFK-8992).
 */
export const VCLUSTER_THROWAWAY_DATA = "1Gi";
/** The claim a syncer that keeps its store on a managed disk holds: its StatefulSet's `data` template, for pod `vcluster-0` (AFK-8268). */
export const VCLUSTER_CLAIM = "data-vcluster-0";
/** The autoscaler's annotation that keeps it from draining a pod: a throwaway environment's pods keep their disk on the node (AFK-8179). */
export const SAFE_TO_EVICT = "cluster-autoscaler.kubernetes.io/safe-to-evict";

/**
 * Whether a host pod is the virtual cluster's own syncer: `vcluster-0` under
 * a StatefulSet, or a Deployment's pod where its store is on the node
 * (AFK-8179). A pod synced from inside carries `vcluster.loft.sh/managed-by`.
 */
export function isSyncerPod(p: Record<string, any>): boolean {
  const labels = p.metadata?.labels ?? {};
  return p.metadata?.name === "vcluster-0" || (labels.app === "vcluster" && !labels["vcluster.loft.sh/managed-by"]);
}

/** A virtual pod whose host pod still holds its token in an annotation. */
export type TokenHeld = { namespace: string; name: string; host: string };

/**
 * The virtual pods to delete once, read from the host namespace's pods
 * (AFK-4156): each whose host pod carries a token annotation and was made
 * before the running syncer (`isSyncerPod`) started. One made since means the
 * syncer still writes annotations, which is a failed deploy, never a pod to
 * delete again. Only annotation keys are read, never their values.
 */
export function tokensHeld(hostPods: Record<string, any>[]): TokenHeld[] {
  const started = Date.parse(hostPods.find(isSyncerPod)?.status?.startTime ?? "");
  if (Number.isNaN(started)) throw new Error("the virtual cluster's syncer isn't running");
  const held = hostPods.filter((p) => Object.keys(p.metadata?.annotations ?? {}).some((k) => k.startsWith(VCLUSTER_TOKEN_ANNOTATION)));
  const fresh = held.filter((p) => !(Date.parse(p.metadata?.creationTimestamp ?? "") < started)).map((p) => p.metadata.name);
  if (fresh.length) throw new Error(`the virtual cluster's syncer still puts tokens in annotations: ${fresh.join(", ")}`);
  return held.map((p) => ({
    namespace: p.metadata.annotations["vcluster.loft.sh/object-namespace"],
    name: p.metadata.annotations["vcluster.loft.sh/object-name"],
    host: p.metadata.name,
  }));
}

/**
 * Why a failed install's pods failed (AFK-5995): each container that ended
 * with an error, and its termination message, which a chart's container with
 * `terminationMessagePolicy: FallbackToLogsOnError` fills from its last log
 * lines. Helm names only the hook ("Job Failed. failed: 4/1"), so these are
 * what tell a Do whether its change is the cause. A Job's retries usually
 * fail alike, so one message is said once, with how many pods it ended.
 */
export function failedPodLines(pods: Record<string, any>[]): string[] {
  const seen = new Map<string, { pod: string; container: string; message: string; more: number }>();
  for (const p of pods) {
    const statuses = [...(p.status?.initContainerStatuses ?? []), ...(p.status?.containerStatuses ?? [])];
    for (const c of statuses) {
      const t = c.state?.terminated ?? c.lastState?.terminated;
      if (!t || t.exitCode === 0) continue;
      const message = String(t.message ?? t.reason ?? `exit ${t.exitCode}`).trim().split("\n").slice(-8).join("\n").slice(-1500);
      const key = `${c.name}\0${message}`;
      const had = seen.get(key);
      if (had) had.more++;
      else seen.set(key, { pod: p.metadata?.name ?? "?", container: c.name, message, more: 0 });
    }
  }
  return [...seen.values()].map((f) => `pod ${f.pod}${f.more ? ` (and ${f.more} more alike)` : ""}, container ${f.container}: ${f.message}`);
}

/**
 * What to do with a virtual pod `tokensHeld` names: delete one a controller
 * remakes, and wait for its replacement; delete one that has finished; leave
 * one nothing would remake. One already being deleted, such as an old
 * ReplicaSet's pod the upgrade just scaled away, is gone already.
 */
export function tokenSweepAction(pod: Record<string, any> | null): "replace" | "delete" | "leave" | "gone" {
  if (!pod || pod.metadata?.deletionTimestamp) return "gone";
  if (pod.status?.phase === "Succeeded" || pod.status?.phase === "Failed") return "delete";
  return (pod.metadata?.ownerReferences ?? []).some((o: { controller?: boolean }) => o.controller) ? "replace" : "leave";
}

/** Each controller's pods, by its uid: those running, not being deleted, and of them how many are Ready. */
export function podsByController(pods: Record<string, any>[]): Map<string, { live: number; ready: number }> {
  const out = new Map<string, { live: number; ready: number }>();
  for (const p of pods) {
    if (p.metadata?.deletionTimestamp || p.status?.phase === "Succeeded" || p.status?.phase === "Failed") continue;
    const uid = (p.metadata?.ownerReferences ?? []).find((o: { controller?: boolean }) => o.controller)?.uid;
    if (!uid) continue;
    const c = out.get(uid) ?? { live: 0, ready: 0 };
    c.live++;
    if ((p.status?.conditions ?? []).some((x: { type: string; status: string }) => x.type === "Ready" && x.status === "True")) c.ready++;
    out.set(uid, c);
  }
  return out;
}

/** An image's repository under the cell's Zot, as the chart's registry-and-repository pair takes it. */
function zotRepository(cfg: Pick<Config, "zotHost" | "mirrors">, repository: string): string {
  return mirrorImage(cfg, repository).slice(`${cfg.zotHost}/`.length);
}

export function vclusterValues(
  cfg: Config,
  ns?: string,
  { ownPolicies = false, egress = false, throwaway = false }: { ownPolicies?: boolean; egress?: boolean; throwaway?: boolean } = {},
): Record<string, any> {
  const e = cfg.environments!;
  const gateway = e.ingress === "gateway" && e.gateway ? `${e.gateway.namespace}/${e.gateway.name}` : null;
  const images = VCLUSTER_IMAGES[e.vcluster.version];
  return {
    rbac: { clusterRole: { enabled: false }, enableVolumeSnapshotRules: { enabled: false } },
    sync: {
      toHost: {
        ...(gateway ? { gatewayApi: { enabled: false, httpRoutes: { enabled: true } } } : { ingresses: { enabled: true } }),
        ...(ownPolicies ? { networkPolicies: { enabled: true } } : {}),
        pods: {
          // Each synced pod's token in a host Secret, which no session may
          // read, never in an annotation on the host pod, which any reader
          // of pods reads (AFK-4156).
          useSecretsForSATokens: true,
          ...(images ? { rewriteHosts: { initContainer: { image: { registry: cfg.zotHost, repository: zotRepository(cfg, "docker.io/library/alpine"), tag: images.rewriteHostsTag } } } } : {}),
        },
      },
      fromHost: {
        storageClasses: { enabled: false },
        csiDrivers: { enabled: false },
        csiNodes: { enabled: false },
        csiStorageCapacities: { enabled: false },
        ...(ns
          ? {
              secrets: {
                enabled: true,
                mappings: {
                  byName: {
                    [`${ns}/${ENVIRONMENT_SECRETS}`]: `${ns}/${ENVIRONMENT_SECRETS}`,
                    // A Do's environment's way out (AFK-1562), at the same name inside.
                    ...(egress ? { [`${ns}/${EGRESS_SECRET}`]: `${ns}/${EGRESS_SECRET}` } : {}),
                  },
                },
              },
            }
          : {}),
        ...(gateway
          ? {
              // Every namespace inside is the environment's own, so a route
              // anywhere in it may attach; the host's policy holds its names.
              gateways: { enabled: true, mappings: { byName: { [gateway]: gateway } }, allowedRoutes: { defaultVirtualNamespacePolicy: { from: "All" } } },
              gatewayClasses: { enabled: true },
            }
          : {}),
      },
    },
    controlPlane: {
      // What its synced pods run as on the host: they pull with their client's reader (AFK-6259).
      ...(cfg.zotReaders ? { advanced: { workloadServiceAccount: { imagePullSecrets: PULL_SECRETS } } } : {}),
      statefulSet: {
        resources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { memory: "1Gi" } },
        // A Do's throwaway environment (AFK-8179) keeps its store on the node, not a managed disk:
        // the chart then runs the syncer as a Deployment, and a copy whose syncer pod is lost is lost.
        ...(throwaway
          ? {
              persistence: { volumeClaim: { enabled: false }, dataVolume: [{ name: "data", emptyDir: { sizeLimit: VCLUSTER_THROWAWAY_DATA } }] },
              annotations: { [SAFE_TO_EVICT]: "false" },
              pods: { annotations: { [SAFE_TO_EVICT]: "false" } },
            }
          : {}),
        // The syncer itself, at the chart's own tag (AFK-2499).
        ...(images ? { image: { registry: cfg.zotHost, repository: zotRepository(cfg, "ghcr.io/loft-sh/vcluster-pro") } } : {}),
      },
      ...(images
        ? {
            distro: { k8s: { image: { registry: cfg.zotHost, repository: zotRepository(cfg, "ghcr.io/loft-sh/kubernetes"), tag: images.k8sTag } } },
            coredns: { deployment: { image: mirrorImage(cfg, images.coredns) } },
          }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// The forwarders: what the cell may ask of its hub, and nothing else.

export type Forward = "zot" | "openbao" | "runner";

/** Whether a request may go to the hub through this forwarder. */
export function forwardable(kind: Forward, method: string, url: string): boolean {
  const m = method.toUpperCase();
  const p = url.split("?")[0];
  if (p.includes("..") || p.includes("//")) return false;
  if (kind === "runner") return runnerForwardable(m, url);
  if (kind === "zot") return (m === "GET" || m === "HEAD") && /^\/v2\/([a-z0-9._:/-]*)$/.test(p);
  // OpenBao takes PUT as POST, and Vault's own client (External Secrets) sends PUT.
  const write = m === "POST" || m === "PUT";
  if (write && p === "/v1/auth/jwt-cells/login") return true;
  if (m === "GET" && p === "/v1/auth/token/lookup-self") return true;
  if (write && p === "/v1/auth/token/revoke-self") return true;
  return m === "GET" && /^\/v1\/(environment|delivery|gateway)\/data\/[A-Za-z0-9._/-]+$/.test(p);
}

// ---------------------------------------------------------------------------
// Sessions (AFK-639).

/** Where a pod's runner reaches the agent's runner forwarder. */
export const RUNNER_PORT = 8083;
/** The header the runner forwarder adds: the agent's own cell token, which says which cell a pod is in. */
export const CELL_HEADER = "x-afk-cell" satisfies typeof HUB_CELL_HEADER;
export const SESSION_LABEL = "afk.dev-squad.com/session";
export const SANDBOX_API = "/apis/agents.x-k8s.io/v1beta1";

export const SESSION_PATH = /^\/api\/runner\/[0-9a-f-]{36}\/(hello|events|eval-spend|call|memory|usage|inbox|transcript|account-token|mcp\/[A-Za-z0-9_.-]+)$/;
export const GIT_PATH = /^\/git\/[a-z0-9-]+\/[A-Za-z0-9._-]+\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/;
/** The Mac service's jobs (AFK-965), each held by the hub to the bearer's own session: leases, builds, their files and Appium. */
export const MAC_JOBS_PATH = /^\/api\/macs\/jobs(\/[A-Za-z0-9._~%:@+-]+)*$/;
export const MAC_JOBS_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE"]);
/** A pod's pipe to one simulator socket of its session's, a websocket to the hub's side port (AFK-965). */
export const SIM_PIPE_PATH = /^\/ws\/runner\/[0-9a-f-]{36}\/sim\/[A-Za-z0-9._-]+\.sock$/;
/** A pod's pipe for one page of its session's browser, a websocket to the hub's side port (AFK-963). */
export const CDP_PIPE_PATH = /^\/ws\/runner\/[0-9a-f-]{36}\/cdp\/[A-Za-z0-9_-]{8,64}$/;
/** A pod's pipe for a Mac's connection to a port of its session's, a websocket to the hub's side port (AFK-1157). */
export const FORWARD_PIPE_PATH = /^\/ws\/runner\/[0-9a-f-]{36}\/fwd\/[A-Za-z0-9_-]{8,64}$/;

/** A pod's pipe for a person's shell in the session's pod, a websocket to the hub's side port (AFK-964). */
export const SHELL_PIPE_PATH = /^\/ws\/runner\/[0-9a-f-]{36}\/pty\/[A-Za-z0-9_-]{8,64}$/;

/** Whether the runner forwarder carries this upgrade to the hub: a pod's simulator pipe (AFK-965), screen pipe (AFK-963), port pipe (AFK-1157) or shell pipe (AFK-964), and nothing else. */
export function runnerUpgradable(method: string, url: string): boolean {
  const p = url.split("?")[0];
  return method.toUpperCase() === "GET" && !p.includes("..") && (SIM_PIPE_PATH.test(p) || CDP_PIPE_PATH.test(p) || FORWARD_PIPE_PATH.test(p) || SHELL_PIPE_PATH.test(p));
}

/**
 * What the runner forwarder passes: a pod's runner's own routes, its boot's
 * trade, its git on afk's remote, and its scripts' Mac service jobs and the
 * helper that calls them (AFK-965). The hub still holds each to the
 * session's own token (and its git to the session's own namespace).
 */
export function runnerForwardable(m: string, url: string): boolean {
  const [p, query = ""] = url.split("?");
  if (p.includes("..") || p.includes("//")) return false;
  if (p === "/api/runner/boot") return m === "POST";
  if (p === "/api/macs/mac.mjs") return m === "GET";
  if (MAC_JOBS_PATH.test(p)) return MAC_JOBS_METHODS.has(m);
  const session = SESSION_PATH.exec(p);
  if (session) return session[1] === "transcript" ? m === "GET" || m === "PUT" : m === "POST";
  if (GIT_PATH.test(p)) {
    if (p.endsWith("/info/refs")) return m === "GET" && /^service=git-(upload|receive)-pack$/.test(query);
    return m === "POST";
  }
  return false;
}

export const SANDBOX_NAME = /^s-[a-z0-9-]{1,40}$/;

/**
 * An environment image's named contexts (AFK-1080), each as BuildKit takes
 * it: `previous` is the same image at the nearest commit of `before` whose
 * tag `digestAt` finds in the cell's Zot, by digest. None found, it is left
 * out, and the Dockerfile's own stage of that name stands in.
 */
export async function previousContexts(
  repository: string,
  image: { contexts?: Record<string, string>; before?: string[] },
  digestAt: (tag: string) => Promise<string | null>,
): Promise<Record<string, string>> {
  const named: Record<string, string> = {};
  for (const [ctx, kind] of Object.entries(image.contexts ?? {})) {
    if (kind !== "previous" || !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(ctx)) continue;
    for (const before of (image.before ?? []).slice(0, 25)) {
      if (!/^[0-9a-f]{40}$/.test(before)) continue;
      const digest = await digestAt(before);
      if (digest && /^sha256:[0-9a-f]{64}$/.test(digest)) {
        named[ctx] = `docker-image://${repository}@${digest}`;
        break;
      }
    }
  }
  return named;
}

/** An image named in the cell's Zot, as the hub names platform images: `afk/runner:<tag>`. */
export function inZot(cfg: Pick<Config, "zotHost">, ref: string): string {
  if (!/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/.test(ref)) throw new Error(`"${ref}" is not an image in the cell's Zot`);
  return `${cfg.zotHost}/${ref}`;
}

/** Where a warm pod's runner reads its boot ticket (AFK-966): its own annotations, through the downward API. */
export const TICKET_ANNOTATION = "afk.dev-squad.com/boot-ticket";
export const POD_INFO = "/afk-pod";
export const EXTENSIONS_API = "/apis/extensions.agents.x-k8s.io/v1beta1";
/** agent-sandbox's own labels: how a Sandbox started, and which pool made it. */
export const LAUNCH_LABEL = "agents.x-k8s.io/launch-type";
export const WARM_POOL_NAME = /^warm-[a-z0-9-]{1,40}$/;
export const BOOT_TICKET = /^afkboot\.[A-Za-z0-9_-]{20,72}$/;

/**
 * Where the runner's CLI looks for its loader (AFK-1052): the SDK's musl
 * build, run as published, names `/lib/ld-musl-<arch>.so.1`. A toolchain
 * image with musl of its own has it there; on any other, the pod mounts the
 * runner's at both arches' paths, since a pod is not told its node's, and
 * the other arch's names a loader nothing on that node asks for.
 */
export const MUSL_LOADERS = ["/lib/ld-musl-aarch64.so.1", "/lib/ld-musl-x86_64.so.1"];

export function muslLoaderMounts(toolchain: { musl?: boolean }, copied = false): Record<string, unknown>[] {
  if (toolchain.musl) return [];
  return MUSL_LOADERS.map((mountPath) => (copied ? { name: "afk-runner", mountPath, subPath: "lib/ld-musl.so", readOnly: true } : { name: "afk-musl", mountPath, subPath: "ld-musl.so", readOnly: true }));
}

/**
 * How a session's pod has afk's runner tree at /opt/afk (AFK-1609): the
 * runner image itself, mounted as an image volume, so nothing is copied.
 * Copying the whole tree into an emptyDir took 9–24s of every pod's start
 * (AFK-1412's split); the mount takes none. An image volume takes only a
 * directory as its subPath, and the CLI's musl loader is mounted as one file
 * (`muslLoaderMounts`), so on a glibc toolchain an init container copies that
 * one file, under a megabyte, into an emptyDir of its own.
 *
 * A sandboxed cell (AFK-1135) still copies the whole tree, as every cell did
 * before: no Kata pool has yet proved it mounts image volumes.
 */
export function runnerTree(cfg: Pick<Config, "sandbox">, image: string, toolchain: { musl?: boolean }, user: Record<string, unknown>): { init: Record<string, unknown>[]; mounts: Record<string, unknown>[]; volumes: Record<string, unknown>[] } {
  // It copies files and exits; the session it starts is what a lost copy would show (AFK-8992).
  const resources = { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "256Mi" } };
  if (cfg.sandbox) {
    return {
      init: [{ name: "afk-runner", image, command: ["sh", "-c", "cp -RP /opt/afk/. /mnt/afk/"], securityContext: user, resources, volumeMounts: [{ name: "afk-runner", mountPath: "/mnt/afk" }] }],
      mounts: [{ name: "afk-runner", mountPath: "/opt/afk", readOnly: true }, ...muslLoaderMounts(toolchain, true)],
      volumes: [{ name: "afk-runner", emptyDir: {} }],
    };
  }
  const musl = !toolchain.musl;
  return {
    init: musl ? [{ name: "afk-musl", image, command: ["cp", "/opt/afk/lib/ld-musl.so", "/mnt/musl/ld-musl.so"], securityContext: user, resources, volumeMounts: [{ name: "afk-musl", mountPath: "/mnt/musl" }] }] : [],
    mounts: [{ name: "afk-runner", mountPath: "/opt/afk", subPath: "opt/afk", readOnly: true }, ...muslLoaderMounts(toolchain)],
    volumes: [{ name: "afk-runner", image: { reference: image, pullPolicy: "IfNotPresent" } }, ...(musl ? [{ name: "afk-musl", emptyDir: { sizeLimit: "8Mi" } }] : [])],
  };
}

export function checkImages(cfg: Config, a: { runnerImage: string; toolchain: { image: string } }): void {
  inZot(cfg, a.runnerImage);
  inZot(cfg, a.toolchain.image);
}

/** How long a session's pod is given to stop (AFK-2624): its runner ends its CLI within 50 s of the signal. */
export const SESSION_GRACE_S = 60;

/**
 * The classes a pod of the cell's clients runs in, highest first (AFK-2626,
 * AFK-4497). `incident` ranks above `verdict` and evicts nobody (AFK-3999):
 * a Do on an open incident, so it takes freed room ahead of every other
 * session but a conversation. `verdict` ranks above `landing` but evicts nobody (AFK-6072): a
 * Do back for its change Verify's verdict, so it takes the room its round's
 * pod frees ahead of other todos' Verifies. `check` ranks with `landing` but
 * evicts nobody (AFK-5532): a check's pod on a pool it shares with sessions,
 * until it has waited. `fixed-check` ranks between `person` and
 * `conversation` and evicts nobody (AFK-14862): a check's pod among Dos
 * whose room is fixed, which no conversation preempts. `do-back-1` to `-3` rank a Do above a fresh one, by
 * how often its session has been preempted (AFK-7449), but under a landing
 * and evicting nobody.
 */
export type ClientClass = "person" | "conversation" | "incident" | "verdict" | "landing" | "check" | "fixed-check" | "do" | DoBackClass;

/**
 * A Do's class after its session has been preempted (AFK-7449): one tier per
 * preemption, up to {@link DO_BACK_TIERS}, so the scheduler, which takes its
 * victims from the lowest class first, takes them from the Dos preempted
 * fewest times. Among equals it takes the newest, which a Do just back is.
 */
export type DoBackClass = `do-back-${1 | 2 | 3}`;

/** How many tiers a preempted Do climbs, as the fence makes them (AFK-7449): a Do preempted more often stays at the top one. */
export const DO_BACK_TIERS = 3;

/** The tier a Do preempted this often runs in (AFK-7449): 0, its fresh class, where it never was. */
export function doBackTier(preempted: number | undefined): 0 | 1 | 2 | 3 {
  const n = Math.floor(preempted ?? 0);
  return n <= 0 ? 0 : (Math.min(n, DO_BACK_TIERS) as 1 | 2 | 3);
}

/**
 * The PriorityClass a pod of the cell's clients runs in (AFK-2626), which the
 * fence makes where the cell runs sessions: a session a person waits on, and
 * a warm pod, which becomes one (AFK-4497), ahead of any other conversation,
 * a role's or a pass's, ahead of a landing (a check, a Verify, a build),
 * ahead of a Do. Elsewhere none.
 */
export function priorityClass(cfg: Pick<Config, "cell" | "sessions">, kind: ClientClass): { priorityClassName?: string } {
  return cfg.sessions ? { priorityClassName: `afk-cell-${cfg.cell}-${kind}` } : {};
}

/** The person class's name in this cell, which the agent reads before it names it (AFK-4497). */
export function personClassName(cfg: Pick<Config, "cell">): string {
  return `afk-cell-${cfg.cell}-person`;
}

/** The verdict class's name in this cell, which the agent reads before it names it (AFK-6072). */
export function verdictClassName(cfg: Pick<Config, "cell">): string {
  return `afk-cell-${cfg.cell}-verdict`;
}

/** The incident class's name in this cell, which the agent reads before it names it (AFK-3999). */
export function incidentClassName(cfg: Pick<Config, "cell">): string {
  return `afk-cell-${cfg.cell}-incident`;
}

/** The standing class's name in this cell, which the agent reads before it names it (AFK-6952). */
export function standingClassName(cfg: Pick<Config, "cell">): string {
  return `afk-cell-${cfg.cell}-standing`;
}

/** The standing class's value (AFK-6952), as the fence makes it: above a person's session, below the cell's own parts. */
export const STANDING_PRIORITY = 30000;

/**
 * The JSONPatch that puts a pod made in one of the cell's environments in
 * the standing class (AFK-6952), where the agent has read it (`standing`,
 * its name, else null): above every session, so none evicts it, and
 * preempting nothing, so it waits for room as before. The API's Priority
 * plugin has resolved the pod's priority before any webhook runs, so the
 * patch sets the value and the policy beside the name, as the class gives
 * them. A pod that names a class of its own keeps it.
 */
export function standingPatch(cfg: Pick<Config, "cell">, pod: Record<string, any>, nsLabels: Record<string, string>, standing: string | null): Record<string, unknown>[] {
  if (!standing || nsLabels[CELL_LABEL] !== cfg.cell || !(CLIENT_LABEL in nsLabels) || nsLabels[PURPOSE_LABEL] !== "environment") return [];
  if (pod?.spec?.priorityClassName) return [];
  return [
    { op: "add", path: "/spec/priorityClassName", value: standing },
    { op: "add", path: "/spec/priority", value: STANDING_PRIORITY },
    { op: "add", path: "/spec/preemptionPolicy", value: "Never" },
  ];
}

/** The check class's name in this cell, which the agent reads before it names it (AFK-5532). */
export function checkClassName(cfg: Pick<Config, "cell">): string {
  return `afk-cell-${cfg.cell}-check`;
}

/** The fixed-room check class's name in this cell, which the agent reads before it names it (AFK-14862). */
export function fixedCheckClassName(cfg: Pick<Config, "cell">): string {
  return `afk-cell-${cfg.cell}-fixed-check`;
}

/** A do-back tier's class name in this cell, which the agent reads before it names it (AFK-7449). */
export function doBackClassName(cfg: Pick<Config, "cell">, tier: 1 | 2 | 3): string {
  return `afk-cell-${cfg.cell}-do-back-${tier}`;
}

/**
 * A session's class by its job's label (`jobLabel`) and whether its hub says
 * a person waits on it (AFK-4497): a Do and a Verify keep theirs whoever
 * woke them, and only the hub's word makes a conversation a person's. A Do
 * on an open incident takes the incident class (AFK-3999), one the hub says
 * its verdict woke the verdict class (AFK-6072), and one
 * preempted before the tier its count of preemptions gives (AFK-7449), which
 * the agent passes only once it reads that tier's class in the cluster.
 */
export function sessionClass(job: string | undefined, o: { person?: boolean; verdict?: boolean; preempted?: number; incident?: boolean } = {}): ClientClass {
  if (job === "do") {
    if (o.incident) return "incident";
    if (o.verdict) return "verdict";
    const tier = doBackTier(o.preempted ?? 0);
    return tier === 0 ? "do" : `do-back-${tier}`;
  }
  return job === "verify" ? "landing" : o.person ? "person" : "conversation";
}

/**
 * A session container's first process: the runner, then a wait, so a
 * Sandbox whose session has ended is still a pod until afk suspends it.
 * A stop signal is passed to the runner (AFK-2624), which ends its CLI
 * cleanly, and once it has gone the shell goes too: `sh` alone ignores
 * SIGTERM as PID 1, so the pod was only ever killed at the grace period's end.
 */
export const SESSION_PID1 = [
  // No core files (AFK-4453): soft and hard, so nothing in the pod raises it
  // again. A crashed node left 2.4 GiB of core in its clone, which a Do's
  // `git add -A` then pushed to afk's remote.
  "ulimit -c 0",
  "/opt/afk/bin/node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON /opt/afk/app/runner/runner.mts & r=$!",
  "trap 'kill -TERM $r 2>/dev/null; wait $r 2>/dev/null; exit 143' TERM INT",
  "wait $r",
  "while :; do sleep 3600 & wait $!; done",
].join("\n");

/**
 * Sessions pack (AFK-5532): on a pool they share with checks, a session's
 * pod prefers a node already running the cell's sessions, whichever client's,
 * so a node added for a landing empties and goes once its checks end, rather
 * than being held up by a session that happened to start there.
 */
export function sessionsPack(cfg: Pick<Config, "cell">): Record<string, any> {
  return {
    podAffinity: {
      preferredDuringSchedulingIgnoredDuringExecution: [
        {
          weight: 100,
          podAffinityTerm: {
            labelSelector: { matchLabels: { app: "afk-session", [CELL_LABEL]: cfg.cell } },
            namespaceSelector: { matchLabels: { [CELL_LABEL]: cfg.cell, [PURPOSE_LABEL]: "sessions" } },
            topologyKey: "kubernetes.io/hostname",
          },
        },
      ],
    },
  };
}

/**
 * A session's pod: its product's toolchain image, afk's runner mounted from
 * the runner image (`runnerTree`), and its own disk. The pod is given where the agent's
 * forwarder is, and nothing else of the hub's but its one-time ticket: in its
 * env where the pod is made for its session, or, in a warm pod (AFK-966),
 * as an annotation its claim adds, read through the downward API, since a
 * claim can change only a running pod's labels and annotations. Its first
 * process runs the runner once and then waits, so a Sandbox whose session
 * has ended is still a pod until afk suspends it (a pod that ends is never
 * recreated, AFK-640's record).
 */
export function sessionPod(cfg: Config, labels: Record<string, string>, a: SessionPodArgs, o: SessionPodOpts): Record<string, any> {
  if (cfg.gateway && !o.resolver) throw new Error("this cell's resolver has no address yet: no session pod is made without it");
  const p = sessionParts(cfg, a, o);
  return {
    metadata: sessionMetadata(cfg, labels, p.localDisk),
    spec: {
      automountServiceAccountToken: false,
      ...pullSecrets(cfg),
      enableServiceLinks: false,
      // A container restarted can't recover its session, whose ticket is
      // spent (AFK-2624): it stays ended, and the hub revives the session in
      // a pod of its own.
      restartPolicy: "Never",
      // A person's class, an incident's, a verdict's and a do-back tier's, only where the agent found it in the cluster (AFK-4497, AFK-3999, AFK-6072, AFK-7449).
      ...priorityClass(cfg, sessionClass(labels["afk.dev-squad.com/job"], { person: a.person === true, verdict: a.verdict === true, preempted: a.preempted ?? 0, incident: a.incident === true })),
      // Time for its runner to end its CLI cleanly (`runner.mts`, within 50 s).
      terminationGracePeriodSeconds: SESSION_GRACE_S,
      ...(cfg.gateway && o.resolver ? resolverDns(o.resolver) : {}),
      ...sandboxSpec(cfg),
      securityContext: { fsGroup: p.gid, seccompProfile: { type: "RuntimeDefault" } },
      ...sessionPlacement(cfg, o.pool ?? "burst"),
      ...(p.svc.hostnames.length > 0 ? { hostAliases: [{ ip: "127.0.0.1", hostnames: p.svc.hostnames }] } : {}),
      initContainers: [sessionTmp(p.runnerImage, p.user), ...p.runner.init, ...p.svc.containers],
      containers: [sessionContainer(p)],
      volumes: sessionVolumes(p),
    },
  };
}

/** What a session's pod takes beside its cell, its labels and its session. */
export interface SessionPodOpts {
  /** Its one-time ticket: in its env where the pod is made for its session, or a warm pod's file (AFK-966). */
  ticket: { env: string } | { file: true };
  gatewayCa: string | null;
  // Which of the cell's pools it runs on (AFK-1290): a warm pod on the steady
  // pool, a session on the one its hub admitted it to (AFK-1292).
  pool?: "burst" | "steady";
  // The cell's resolver's address (AFK-1065), wherever it runs a gateway.
  resolver?: string | null;
}

type SessionPodArgs = Pick<SessionArgs, "runnerImage" | "toolchain" | "resources"> & Partial<Pick<SandboxArgs, "product" | "services" | "files" | "mise" | "person" | "verdict" | "preempted" | "incident">>;

/** Each part of a session's pod, read once from its session and the cell. */
interface SessionParts {
  cfg: Config;
  a: SessionPodArgs;
  o: SessionPodOpts;
  gid: number;
  user: Record<string, any>;
  warm: boolean;
  svc: { containers: Record<string, any>[]; volumes: Record<string, any>[]; hostnames: string[] };
  mise: boolean;
  runnerImage: string;
  runner: { init: Record<string, unknown>[]; mounts: Record<string, unknown>[]; volumes: Record<string, unknown>[] };
  localDisk: string | null;
}

function sessionParts(cfg: Config, a: SessionPodArgs, o: SessionPodOpts): SessionParts {
  const uid = Math.max(1, Math.floor(a.toolchain.uid));
  const gid = Math.max(1, Math.floor(a.toolchain.gid));
  const user = { runAsUser: uid, runAsGroup: gid, runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } };
  // Its product's Compose services and mise cache (AFK-1070).
  const slug = a.product ? productSlug(a.product) : null;
  const runnerImage = inZot(cfg, a.runnerImage);
  return {
    cfg,
    a,
    o,
    gid,
    user,
    warm: "file" in o.ticket,
    svc: sessionSidecars(cfg, slug, a),
    mise: Boolean(slug && a.mise),
    runnerImage,
    runner: runnerTree(cfg, runnerImage, a.toolchain, user),
    // A Do's throwaway environment's sessions (AFK-8179): their disk on the node, at its size.
    localDisk: cfg.sessions?.local ? cfg.sessions.disk : null,
  };
}

function sessionSidecars(cfg: Config, slug: string | null, a: SessionPodArgs): SessionParts["svc"] {
  return slug && a.services?.length ? sidecars(cfg, slug, a.services, a.files?.name ?? null) : { containers: [], volumes: [], hostnames: [] };
}

function sessionMetadata(cfg: Config, labels: Record<string, string>, localDisk: string | null): Record<string, any> {
  return {
    labels: {
      ...labels,
      app: "afk-session",
      ...(cfg.gateway ? { [DNS_LABEL]: "cell" } : {}),
      // Inside an environment (AFK-1570), its sessions policy is what
      // fences it, once synced out: the cell around it leaves it out.
      ...(cfg.gateway && cfg.insideEnvironment ? { [FENCE_LABEL]: "environment" } : {}),
    },
    // Its disk on the node goes with the pod (AFK-8293): a scale-down's
    // drain would end an idle session, as it did on a copy's Spot pool.
    ...(localDisk ? { annotations: { [SAFE_TO_EVICT]: "false" } } : {}),
  };
}

function sessionPlacement(cfg: Config, pool: "burst" | "steady"): Record<string, any> {
  return {
    ...placementSpec(pool === "steady" ? steadyPool(cfg) : burstPool(cfg)),
    ...(sharedPool(cfg) ? { affinity: sessionsPack(cfg) } : {}),
  };
}

function sessionContainer(p: SessionParts): Record<string, any> {
  return {
    name: "session",
    image: inZot(p.cfg, p.a.toolchain.image),
    command: ["/bin/sh", "-c", SESSION_PID1],
    workingDir: "/afk-disk",
    env: sessionEnv(p),
    securityContext: p.user,
    resources: p.localDisk ? withDiskRequest(p.a.resources, p.localDisk) : p.a.resources,
    volumeMounts: [
      ...p.runner.mounts,
      { name: "disk", mountPath: "/afk-disk" },
      { name: "secrets", mountPath: "/afk-secrets" },
      { name: "disk", mountPath: "/tmp", subPath: SESSION_TMP },
      ...(p.warm ? [{ name: "pod-info", mountPath: POD_INFO, readOnly: true }] : []),
      // Its mise on its own disk, never a disk another session writes (AFK-1934).
      ...(p.mise ? [{ name: "disk", mountPath: MISE_MOUNT, subPath: "mise" }] : []),
      ...(p.svc.containers.length > 0 ? [{ name: METER_VOLUME, mountPath: METER_DIR, readOnly: true }] : []),
    ],
  };
}

function sessionEnv(p: SessionParts): Record<string, any>[] {
  const { cfg, o } = p;
  return [
    "env" in o.ticket ? { name: "AFK_BOOT_TICKET", value: o.ticket.env } : { name: "AFK_BOOT_TICKET_FILE", value: `${POD_INFO}/annotations` },
    { name: "AFK_SERVER", value: `http://${cfg.serviceHost}:${RUNNER_PORT}` },
    { name: "AFK_RUNNER_PULL", value: "1" },
    { name: "HOME", value: "/afk-disk/home" },
    { name: "PATH", value: `${p.a.toolchain.path}:/opt/afk/bin` },
    ...sessionGatewayEnv(cfg, o.gatewayCa),
    // Its sidecars, whose peaks it reports from the meter (AFK-1291).
    ...(p.svc.containers.length > 0 ? [{ name: "AFK_SIDECARS", value: p.svc.containers.map((c) => c.name).join(",") }] : []),
    // Its disk a claim of its own, with /tmp on it, which its runner
    // reports so the hub acts as it fills (AFK-9717): never a node's
    // emptyDir (`sessions.local`), whose sizeLimit the kubelet evicts at.
    ...(p.localDisk ? [] : [{ name: DISK_CLAIM_ENV, value: "1" }]),
  ];
}

// The cell's gateway (AFK-1000): where its runner's forwarder
// sends (AFK-9773), and the CA its inspected hosts' certificates
// are issued by, which is public. The token is in the boot.
function sessionGatewayEnv(cfg: Config, gatewayCa: string | null): Record<string, any>[] {
  if (!cfg.gateway) return [];
  return [
    { name: "AFK_GATEWAY", value: cfg.gateway.host },
    ...(gatewayCa ? [{ name: "AFK_GATEWAY_CA", value: gatewayCa }] : []),
    // Its package managers' registries, on a cell with its own (AFK-2149).
    ...Object.entries(registryEnv(cfg)).map(([name, value]) => ({ name, value })),
  ];
}

function sessionVolumes(p: SessionParts): Record<string, any>[] {
  return [
    ...p.runner.volumes,
    ...(p.localDisk ? [{ name: "disk", emptyDir: { sizeLimit: p.localDisk } }] : []),
    { name: "secrets", emptyDir: { medium: "Memory", sizeLimit: SESSION_SECRETS_SIZE } },
    ...(p.warm ? [{ name: "pod-info", downwardAPI: { items: [{ path: "annotations", fieldRef: { fieldPath: "metadata.annotations" } }] } }] : []),
    ...p.svc.volumes,
  ];
}

/**
 * Where on a session's own disk its /tmp is (AFK-8992, AFK-9717). On its own
 * disk, a /tmp that fills it fails a write in the session rather than
 * evicting the pod, as a 4Gi emptyDir did, and keeps a runaway off the node
 * and off every other session's disk, as its workspace and home already are.
 * Its runner reports the disk, and the hub tells the session as it fills and
 * revives it in a new pod, whose `afk-tmp` empties /tmp, where that frees
 * enough (`cells/disk-full.ts`).
 */
export const SESSION_TMP = "tmp";

/** The variable that tells a session's runner its disk is a claim of its own (AFK-9717), the hub's `DISK_CLAIM_ENV` pinned by type. */
export const DISK_CLAIM_ENV = "AFK_DISK_CLAIM" satisfies typeof HUB_DISK_CLAIM_ENV;

/**
 * The init container that empties a session's /tmp at every pod start
 * (AFK-8992), as the session is told a new pod's /tmp starts (`POD_TMP_GONE`
 * in the hub's wakes.ts). It runs as the session's user, so the directory is
 * the session's own, and never from the session's PID 1, which a container
 * restart under `restartPolicy: Always` runs again in the same pod.
 */
export function sessionTmp(image: string, user: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "afk-tmp",
    image,
    command: ["sh", "-c", `rm -rf /mnt/disk/${SESSION_TMP} && mkdir -m 1777 /mnt/disk/${SESSION_TMP}`],
    securityContext: user,
    resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "64Mi" } },
    volumeMounts: [{ name: "disk", mountPath: "/mnt/disk" }],
  };
}

/**
 * A session's in-memory directory for the files its runner writes from its
 * boot (`/afk-secrets`: its git config's header, its credential files), which
 * counts against the pod's memory. A Do's pod read 260K of 64M there on 23
 * Nov 2026 (`du -sh /afk-secrets`, AFK-8992's Do in Dev Squad's cell): each
 * file is a Secret's at most, and Kubernetes holds a Secret to 1 MiB.
 */
export const SESSION_SECRETS_SIZE = "64Mi";

/**
 * A session's own disk, a claim its Sandbox makes; none where the cell's
 * sessions keep it on the node (`sessions.local`, AFK-8179), as a Do's
 * throwaway environment's slim cell does, so its copy holds no managed disk.
 */
export function sessionDisk(cfg: Config, labels: Record<string, string>): Record<string, any>[] {
  const s = cfg.sessions!;
  if (s.local) return [];
  return [
    {
      metadata: { name: "disk", labels },
      spec: { accessModes: ["ReadWriteOnce"], storageClassName: s.storageClass, resources: { requests: { storage: s.disk } } },
    },
  ];
}

/** A container's resources with node-local disk asked for (AFK-8179), so the scheduler counts its emptyDir. */
export function withDiskRequest(resources: Record<string, any> | undefined, disk: string): Record<string, any> {
  return { ...resources, requests: { ...resources?.requests, "ephemeral-storage": disk } };
}

export function jobLabel(job: string): string {
  return job.replace(/[^a-z_]/g, "").slice(0, 40) || "session";
}

/**
 * A session's Sandbox (AFK-639) in its client's sessions namespace, made for
 * it: its pod (`sessionPod`) with its ticket in its env.
 */
/**
 * A research pod's args (AFK-1007): whatever the hub sent, nothing of a
 * product's reaches it. No product, so no mise cache and no toolchain
 * files; no services; no warm claim, since warm pods are conversations'.
 * Its boot carries no repos and no credentials, and its token reaches only
 * its own inbox and events: this is the template's half of "no data".
 */
export function researchPodArgs<A extends SandboxArgs>(a: A): A {
  return { ...a, product: null, services: [], files: null, mise: false, warm: null };
}

export function sessionSandbox(cfg: Config, client: CellClient, given: SandboxArgs, gatewayCa: string | null = null, resolver: string | null = null): Record<string, any> {
  const a = given.job === "research" ? researchPodArgs(given) : given;
  if (!cfg.sessions) throw new Error("this cell runs no sessions: its chart names no sessions budget");
  if (!SANDBOX_NAME.test(a.name)) throw new Error(`"${a.name}" is not a session's Sandbox name`);
  if (!/^[0-9a-f-]{36}$/.test(a.session)) throw new Error("that is not a session's id");
  if (!BOOT_TICKET.test(a.ticket)) throw new Error("that is not a boot ticket");
  const ns = namespacesOf(cfg, client).sessions;
  // The pool its hub admitted it to (AFK-1292): the steady pool only where the chart names one.
  const pool = a.pool === "steady" && cfg.steady ? "steady" : "burst";
  const labels = {
    [CELL_LABEL]: cfg.cell,
    [CLIENT_LABEL]: client.id,
    [SESSION_LABEL]: a.session,
    "afk.dev-squad.com/job": jobLabel(a.job),
    ...(a.pool ? { [POOL_LABEL]: pool } : {}),
  };
  return {
    apiVersion: "agents.x-k8s.io/v1beta1",
    kind: "Sandbox",
    metadata: { name: a.name, namespace: ns, labels, annotations: { "afk.dev-squad.com/memory": String(a.memoryBytes) } },
    spec: {
      operatingMode: "Running",
      volumeClaimTemplates: sessionDisk(cfg, labels),
      podTemplate: sessionPod(cfg, labels, a, { ticket: { env: a.ticket }, gatewayCa, pool, resolver }),
    },
  };
}

/**
 * A warm pool's template and the pool itself. The template's network policy
 * is left to the cell (`Unmanaged`): agent-sandbox's managed one would put
 * public resolvers in the pod's DNS and a policy of its own beside the cell's.
 * Its pods are made in the person class, since only a start a person waits
 * on claims one (AFK-4344) and a pod's class never changes; `person` false,
 * where the cell has no such class yet, makes them conversations.
 */
export function warmPool(
  cfg: Config,
  client: CellClient,
  o: WarmOrder,
  gatewayCa: string | null = null,
  resolver: string | null = null,
  person = true,
): { template: Record<string, any>; pool: Record<string, any> } {
  if (!cfg.sessions) throw new Error("this cell runs no sessions: its chart names no sessions budget");
  if (!WARM_POOL_NAME.test(o.pool)) throw new Error(`"${o.pool}" is not a warm pool's name`);
  checkImages(cfg, o);
  const ns = namespacesOf(cfg, client).sessions;
  const labels = { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, "afk.dev-squad.com/job": "conversation" };
  const meta = { name: o.pool, namespace: ns, labels, annotations: { "afk.dev-squad.com/memory": String(o.memoryBytes) } };
  return {
    template: {
      apiVersion: "extensions.agents.x-k8s.io/v1beta1",
      kind: "SandboxTemplate",
      metadata: meta,
      spec: {
        networkPolicyManagement: "Unmanaged",
        envVarsInjectionPolicy: "Disallowed",
        volumeClaimTemplatesPolicy: "Disallowed",
        volumeClaimTemplates: sessionDisk(cfg, labels),
        podTemplate: sessionPod(cfg, labels, { ...o, person }, { ticket: { file: true }, gatewayCa, pool: "steady", resolver }),
      },
    },
    pool: {
      apiVersion: "extensions.agents.x-k8s.io/v1beta1",
      kind: "SandboxWarmPool",
      metadata: meta,
      spec: { replicas: Math.max(0, Math.floor(o.replicas)), sandboxTemplateRef: { name: o.pool }, updateStrategy: { type: "Recreate" } },
    },
  };
}

/** A claim on a warm pool for a session: its labels and its ticket, as the warm pod's annotations. */
export function sessionClaim(cfg: Config, client: CellClient, a: SessionArgs & { warm: string }): Record<string, any> {
  if (!SANDBOX_NAME.test(a.name)) throw new Error(`"${a.name}" is not a session's Sandbox name`);
  if (!/^[0-9a-f-]{36}$/.test(a.session)) throw new Error("that is not a session's id");
  if (!BOOT_TICKET.test(a.ticket)) throw new Error("that is not a boot ticket");
  if (!WARM_POOL_NAME.test(a.warm)) throw new Error(`"${a.warm}" is not a warm pool's name`);
  const labels = { [CELL_LABEL]: cfg.cell, [CLIENT_LABEL]: client.id, [SESSION_LABEL]: a.session };
  return {
    apiVersion: "extensions.agents.x-k8s.io/v1beta1",
    kind: "SandboxClaim",
    metadata: { name: a.name, namespace: namespacesOf(cfg, client).sessions, labels },
    spec: {
      warmPoolRef: { name: a.warm },
      additionalPodMetadata: { labels: { [SESSION_LABEL]: a.session }, annotations: { [TICKET_ANNOTATION]: a.ticket } },
    },
  };
}

/**
 * A JSON merge patch (RFC 7386) that turns `held` into exactly `next`: each
 * key `next` drops is nulled, in nested maps too. A Sandbox is a custom
 * resource, so the API server merges a patch's maps into what it holds, and a
 * pool switch otherwise leaves the old pool's nodeSelector key beside the new
 * one, which no node matches (AFK-7367). Lists and scalars are replaced whole.
 */
export function replacingPatch(held: unknown, next: unknown): unknown {
  const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isMap(next) || !isMap(held)) return next;
  const patch: Record<string, unknown> = {};
  // A key whose value is undefined never reaches the wire, so it counts as dropped.
  for (const k of Object.keys(held)) if (next[k] === undefined) patch[k] = null;
  for (const [k, v] of Object.entries(next)) if (v !== undefined) patch[k] = replacingPatch(held[k], v);
  return patch;
}

/** The claim a Sandbox was adopted by, where one was. */
export function claimOf(sb: Record<string, any>): string | null {
  const owner = (sb.metadata?.ownerReferences ?? []).find((o: any) => o.controller && o.kind === "SandboxClaim");
  return owner?.name ?? null;
}

/** The warm pool a Sandbox is still waiting in, where it is unclaimed. */
export function warmPoolOf(sb: Record<string, any>): string | null {
  const owner = (sb.metadata?.ownerReferences ?? []).find((o: any) => o.controller && o.kind === "SandboxWarmPool");
  return owner?.name ?? null;
}

/** The client pool a session's Sandbox was admitted to (AFK-1292), as its label says: the cell's pool where it says none. */
export const POOL_LABEL = "afk.dev-squad.com/pool";

export function sandboxPoolOf(sb: Record<string, any>): "burst" | "steady" {
  return sb.metadata?.labels?.[POOL_LABEL] === "steady" ? "steady" : "burst";
}

/**
 * Each session pod's node, by pod name, and whether it waits for one: Pending,
 * and unschedulable for now, which is a pod waiting for its pool to make a
 * node (or for room on one) rather than failing (AFK-1292). `nowhere` marks
 * one the scheduler says no node there could take however much room freed
 * (AFK-7391): see {@link noNodeFits}.
 */
export function podPlaces(pods: Record<string, any>[]): Map<string, { node: string | null; waiting: boolean; nowhere?: true }> {
  const out = new Map<string, { node: string | null; waiting: boolean; nowhere?: true }>();
  for (const pod of pods) {
    const name = pod.metadata?.name;
    if (!name) continue;
    const node = pod.spec?.nodeName ? String(pod.spec.nodeName) : null;
    const unschedulable = (pod.status?.conditions ?? []).find((c: any) => c.type === "PodScheduled" && c.status === "False" && c.reason === "Unschedulable");
    const waiting = !node && pod.status?.phase === "Pending" && !!unschedulable;
    out.set(String(name), { node, waiting, ...(waiting && noNodeFits(String(unschedulable.message ?? "")) ? { nowhere: true as const } : {}) });
  }
  return out;
}

/**
 * The taints a node carries for a while and then loses (AFK-7391): one not
 * ready or under pressure, one being drained, one the autoscaler is taking
 * away. A pod they turn away waits for room, since the node may take it later.
 */
const PASSING_TAINT = /^(node\.kubernetes\.io\/|node\.cloudprovider\.kubernetes\.io\/|ToBeDeletedByClusterAutoscaler$|DeletionCandidateOfClusterAutoscaler$)/;

/**
 * Whether a scheduler's word on a Pending pod (its PodScheduled condition's
 * message, "0/6 nodes are available: 1 node(s) didn't match Pod's node
 * affinity/selector, 5 node(s) had untolerated taint {k: v}. preemption: …")
 * says no node there could take it however much room freed (AFK-7391):
 * every node turned it away for its node selector or affinity, or for a
 * taint it doesn't tolerate that no node sheds by itself. A node short of
 * memory or CPU, cordoned, or tainted for a while, is room that may come.
 */
export function noNodeFits(message: string): boolean {
  const m = /nodes are available: (.*?)(?:\.\s|\.$|$)/.exec(message);
  if (!m) return false;
  const clauses = m[1].split(/,\s*(?=\d+ )/).map((c) => c.trim()).filter(Boolean);
  if (clauses.length === 0) return false;
  return clauses.every((c) => {
    if (/^\d+ node\(s\) didn't match Pod's node affinity\/selector$/.test(c)) return true;
    const taint = /^\d+ node\(s\) had (?:untolerated taint|taint) \{([^:}]+)/.exec(c);
    return !!taint && !PASSING_TAINT.test(taint[1].trim());
  });
}

/** Whether agent-sandbox says a Sandbox is ready: its pod running and ready. */
export function sandboxReady(sb: Record<string, any>): boolean {
  return (sb.status?.conditions ?? []).some((c: any) => c.type === "Ready" && c.status === "True");
}

/** A Sandbox's mode, as a cell reports it: suspended, or anything else, running. */
export function sandboxMode(sb: Record<string, any>): "Running" | "Suspended" {
  return sb.spec?.operatingMode === "Suspended" ? "Suspended" : "Running";
}


// ---------------------------------------------------------------------------
// What its cluster can do (AFK-2628).

/** The probe pod's name, in the cell's own namespace: one at a time. */
export const PROBE_POD = "afk-cluster-probe";
/** What the probe asks at first, and what its resize in place asks after. */
export const PROBE_SIZE = { requests: "32Mi", limits: "64Mi" };
export const PROBE_RESIZED = { requests: "48Mi", limits: "96Mi" };
/** Where the probe mounts its own image as an image volume (AFK-10743). */
export const PROBE_IMAGE_MOUNT = "/mnt/probe-image";

/**
 * Its line every two seconds: its own cgroup's `memory.high` (a number where
 * Memory QoS throttles a pod past its request, `max` where nothing does),
 * `memory.swap.max` (above 0 where LimitedSwap lets it swap),
 * `memory.max` (its limit, which moves when a resize in place lands) and
 * `memory.peak` (there from Linux 5.19, AFK-6628), and whether its image
 * volume holds anything (AFK-10743): `no` where the mount is empty, as where
 * the API server dropped the volume for an emptyDir, `?` where no mount is
 * there at all. `?` where a file isn't there, as on cgroup v1.
 */
export const PROBE_SCRIPT =
  'r() { cat "/sys/fs/cgroup/$1" 2>/dev/null || echo "?"; }; i() { [ -d "$1" ] || { echo "?"; return; }; [ -n "$(ls -A "$1" 2>/dev/null)" ] && echo yes || echo no; }; while :; do echo "probe high=$(r memory.high) swap=$(r memory.swap.max) max=$(r memory.max) peak=$(r memory.peak) image=$(i ' + PROBE_IMAGE_MOUNT + ')"; sleep 2; done';

/**
 * The probe (AFK-2628): a Burstable pod on the cell's pool, under its
 * sessions' runtime where it names one, so what it reads is what a session
 * there would meet. It reaches nothing, and mounts only its own image as an
 * image volume (AFK-10743), as a session's pod mounts the runner's
 * (`runnerTree`): a cluster whose ImageVolume gate is off drops the volume,
 * and no session's runner starts there. Not on a sandboxed cell, whose
 * sessions copy the runner instead.
 */
export function probePod(cfg: Pick<Config, "cell" | "namespace" | "nodeSelector" | "toleration" | "sandbox" | "nodeImage">): Record<string, any> {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: PROBE_POD, namespace: cfg.namespace, labels: { [CELL_LABEL]: cfg.cell, app: PROBE_POD } },
    spec: {
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      activeDeadlineSeconds: 600,
      terminationGracePeriodSeconds: 0,
      ...sandboxSpec(cfg),
      securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: "RuntimeDefault" } },
      ...placementSpec(burstPool(cfg)),
      containers: [
        {
          name: "probe",
          image: cfg.nodeImage,
          command: ["sh", "-c", PROBE_SCRIPT],
          resources: { requests: { cpu: "10m", memory: PROBE_SIZE.requests }, limits: { memory: PROBE_SIZE.limits } },
          resizePolicy: [{ resourceName: "memory", restartPolicy: "NotRequired" }],
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
          ...(cfg.sandbox ? {} : { volumeMounts: [{ name: "probe-image", mountPath: PROBE_IMAGE_MOUNT, readOnly: true }] }),
        },
      ],
      ...(cfg.sandbox ? {} : { volumes: [{ name: "probe-image", image: { reference: cfg.nodeImage, pullPolicy: "IfNotPresent" } }] }),
    },
  };
}

/** The probe's last line in a log: each file as it read it, or null where no line is there yet. `peak` and `image` are absent from a line that names none. */
export function probeReading(log: string): { high: string; swap: string; max: string; peak?: string; image?: string } | null {
  const lines = log.split("\n").filter((l) => l.startsWith("probe "));
  const m = /^probe high=(\S+) swap=(\S+) max=(\S+)(?: peak=(\S+))?(?: image=(\S+))?/.exec(lines.at(-1) ?? "");
  return m ? { high: m[1], swap: m[2], max: m[3], ...(m[4] ? { peak: m[4] } : {}), ...(m[5] ? { image: m[5] } : {}) } : null;
}

/**
 * Whether a pod's image volume mounts (AFK-10743), as the probe found it:
 * false where the pod the API server made has no image volume left, or the
 * mount is empty or missing; true where it holds its image's files; unknown
 * where nothing was read or the probe asked for no image volume, as on a
 * sandboxed cell.
 */
export function probeImageVolumes(image: string | undefined, kept: boolean | null): boolean | null {
  if (kept === null) return null;
  if (!kept) return false;
  if (image === "yes") return true;
  return image === "no" || image === "?" ? false : null;
}

/** The image volume finding a cell reports (AFK-10743): none on a sandboxed cell, whose sessions copy the runner. */
export function imageVolumeFinding(sandbox: unknown, imageVolumes: boolean | null): { imageVolumes?: boolean | null } {
  return sandbox ? {} : { imageVolumes };
}

/** A cluster reading's image volume finding, carried as it stands: nothing where it has none. */
export function carriedImageVolumes(c: { imageVolumes?: boolean | null } | null): { imageVolumes?: boolean | null } {
  return c?.imageVolumes === undefined ? {} : { imageVolumes: c.imageVolumes };
}

/** The probe's log line's words for its image volume finding, after the readings before it: nothing where it has none. */
export function imageVolumeWords(finding: { imageVolumes?: boolean | null }): string {
  return finding.imageVolumes === undefined ? "" : `, image volumes ${finding.imageVolumes ?? "unknown"}`;
}

/** Whether the pod the API server made still has an image volume: null where it was asked none, or the made pod wasn't read. */
export function keptImageVolume(asked: Record<string, any>, made: Record<string, any> | null | undefined): boolean | null {
  const images = (p: Record<string, any> | null | undefined) => ((p?.spec?.volumes ?? []) as any[]).filter((v) => v?.image).length;
  if (images(asked) === 0) return null;
  return made?.spec ? images(made) > 0 : null;
}

/**
 * Whether a session's cgroup keeps its own memory peak (AFK-6628), as the
 * probe read it: `memory.peak` a number. False where it is missing beside
 * cgroup v2's `memory.max`, a kernel before 5.19, where a session's peaks
 * are sampled instead; unknown where neither was read, as on cgroup v1.
 */
export function probePeaks(peak: string | undefined, max: string): boolean | null {
  if (peak !== undefined && /^\d+$/.test(peak)) return true;
  return peak === "?" && (max === "max" || /^\d+$/.test(max)) ? false : null;
}

/** Whether a node's kernel (`5.15.0-125-generic`) keeps `memory.peak`, there from 5.19; null where it can't be read. */
export function kernelKeepsPeak(kernel: string | null | undefined): boolean | null {
  const m = /^(\d+)\.(\d+)/.exec(kernel ?? "");
  if (!m) return null;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 5 || (major === 5 && minor >= 19);
}

/**
 * Whether its nodes' kernels keep a session's memory peak (AFK-6628): false
 * where any doesn't, true where every one read does, null where none was
 * read. Only where sessions run on the node's own kernel, never under a
 * sandbox runtime whose guest has a kernel of its own.
 */
export function nodesKeepPeaks(nodes: Pick<CellClusterNode, "kernel">[]): boolean | null {
  const known = nodes.map((n) => kernelKeepsPeak(n.kernel)).filter((k): k is boolean => k !== null);
  if (known.length === 0) return null;
  return known.every(Boolean);
}

/**
 * Swap as the probe's cgroup says it: `0` is none, a number past it is
 * LimitedSwap's share. `max` says nothing either way (a kubelet before swap
 * support leaves it so), so it is read by the nodes' swap: none on any,
 * none. Unknown where neither says.
 */
export function probeSwap(swapMax: string, nodesSwapBytes: number[]): "limited" | "none" | null {
  if (nodesSwapBytes.length > 0 && nodesSwapBytes.every((b) => b === 0)) return "none";
  if (swapMax === "0") return "none";
  if (/^\d+$/.test(swapMax)) return "limited";
  return null;
}

/** Whether Memory QoS throttles: `memory.high` set to a number; unknown where it wasn't read. */
export function probeThrottling(high: string): boolean | null {
  if (high === "max") return false;
  return /^\d+$/.test(high) ? true : null;
}

const KERNEL = /^\d+\.\d+[\w.+~-]{0,60}$/;

type PoolSelectors = Pick<Config, "nodeSelector"> & Partial<Pick<Config, "steady">>;

/** Which of the cell's pools a node is in, by its labels: null for one in neither. */
function nodePool(n: Record<string, any>, cfg: PoolSelectors): CellClusterNode["pool"] | null {
  const matches = (sel: Record<string, string>) => Object.entries(sel).every(([k, v]) => n.metadata?.labels?.[k] === v);
  const steady = cfg.steady && Object.keys(cfg.steady.nodeSelector).length > 0 ? cfg.steady.nodeSelector : null;
  return steady && matches(steady) ? "steady" : matches(cfg.nodeSelector) ? "burst" : null;
}

/**
 * The pods the pools' nodes run, as their kubelets report them
 * (`allocatable.pods`), summed over every node of either pool (AFK-8992):
 * a sessions namespace's pod limit where the chart sizes no pool. 0 where no
 * node of theirs reports any.
 */
export function clusterPods(nodes: Record<string, any>[], cfg: PoolSelectors): number {
  let sum = 0;
  for (const n of nodes) {
    if (n.metadata?.deletionTimestamp || !n.metadata?.name || !nodePool(n, cfg)) continue;
    const pods = Number(n.status?.allocatable?.pods);
    if (Number.isInteger(pods) && pods > 0) sum += pods;
  }
  return sum;
}

/**
 * The nodes a cell's sessions may run on (AFK-2628), from the cluster's: its
 * steady pool's by that selector, and its pool's by its own, or every other
 * node where it names none. A node being deleted is left out.
 */
export function clusterNodes(nodes: Record<string, any>[], cfg: PoolSelectors, bytes: (q: string) => number): CellClusterNode[] {
  const read = (q: unknown) => {
    try {
      return typeof q === "string" || typeof q === "number" ? bytes(String(q)) : 0;
    } catch {
      return 0;
    }
  };
  const out: CellClusterNode[] = [];
  for (const n of nodes) {
    if (n.metadata?.deletionTimestamp || !n.metadata?.name) continue;
    const pool = nodePool(n, cfg);
    if (!pool) continue;
    out.push({
      name: String(n.metadata.name),
      pool,
      kubelet: typeof n.status?.nodeInfo?.kubeletVersion === "string" ? n.status.nodeInfo.kubeletVersion : null,
      capacityBytes: read(n.status?.capacity?.memory),
      allocatableBytes: read(n.status?.allocatable?.memory),
      swapBytes: read(n.status?.nodeInfo?.swap?.capacity),
      // Its kernel (AFK-6628), which says whether a session's memory peak is kept or sampled.
      ...(typeof n.status?.nodeInfo?.kernelVersion === "string" && KERNEL.test(n.status.nodeInfo.kernelVersion) ? { kernel: n.status.nodeInfo.kernelVersion } : {}),
    });
  }
  // Every node, uncut (AFK-8992): the hub's read of the hello bounds the list.
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The API server's version as `/version` gives it, `v1.36.4` read as `1.36.4`; null for anything else. */
export function serverVersion(v: Record<string, any> | null): string | null {
  const m = /^v?(\d+\.\d+\.\d+)/.exec(String(v?.gitVersion ?? ""));
  return m ? m[1] : null;
}

/**
 * Whether the client role lets the agent resize a session's pod in place
 * (AFK-2628): `pods/resize` with `patch`, which only a fence delivered since
 * grants. Read from the role itself, so a cell whose fence is behind says so
 * rather than failing each resize.
 */
export function roleResizes(role: Record<string, any> | null): boolean {
  return (role?.rules ?? []).some(
    (r: any) =>
      (r.apiGroups ?? []).some((g: string) => g === "" || g === "*") &&
      (r.resources ?? []).some((x: string) => x === "pods/resize" || x === "*") &&
      (r.verbs ?? []).some((v: string) => v === "patch" || v === "*"),
  );
}

// ---------------------------------------------------------------------------
// What `read_cell` reads of the cell (AFK-7221, the Security lead's AFK-7189).

/** The cluster's system namespaces `read_cell` reads, through the fence's two Roles: `CELL_READ_SYSTEM` on the hub. */
export const CELL_READS_SYSTEM: readonly string[] = ["kube-system", "external-secrets"];
/**
 * The one namespace whose pods `read_cell` also gives their labels and
 * whether each runs on the host network (AFK-10921, the Security lead's
 * ruling): what a NetworkPolicy peer for the API server's tunnel would
 * select. Platform pods alone, never a client's.
 */
export const CELL_READS_POD_NETWORK = "kube-system";
/** Most lines a `read_cell` answer carries, newest kept, and most bytes of any one line. */
export const CELL_READ_LINES = 5_000;
export const CELL_READ_LINE_BYTES = 8_192;
/** Most events or pods a `read_cell` answer carries. */
export const CELL_READ_ITEMS = 2_000;
/** What a system namespace's 403 means (AFK-7221): the cell runs the new agent before its fence delivery brings the Roles. */
export const CELL_FENCE_UNREAD = "this cell's fence doesn't carry read_cell's Roles";
/** The mark an object name of another client's takes. */
export const MASKED_NAME = "[name]";

/** One namespace `read_cell` may read, with the client its label names: null for a system one. */
export interface CellReadNamespace {
  name: string;
  clientId: string | null;
  purpose: string | null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The masks for one answer (AFK-7221): every client but the reader is
 * `[another client N]`, numbered in the order of its namespaces' names, so
 * two can be told apart within one answer and never across them. Its
 * namespaces read `[another client N]-<purpose>`, and its objects' names
 * `[name]`. `mask` takes out of a text every namespace, client slug, name and
 * id, product slug, and object name known to be another client's, and the name after an
 * `<its namespace>/`, longest first.
 */
export function cellReadMasker(
  namespaces: CellReadNamespace[],
  readerClientId: string,
  clients: { id: string; slug: string; name: string; products?: string[] }[],
): {
  foreign(namespace: string): boolean;
  namespace(name: string): string;
  learn(objectName: string): void;
  mask(text: string): { text: string; count: number };
} {
  const numbers = new Map<string, number>();
  const nsMask = new Map<string, string>();
  for (const ns of [...namespaces].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ns.clientId || ns.clientId === readerClientId) continue;
    if (!numbers.has(ns.clientId)) numbers.set(ns.clientId, numbers.size + 1);
    nsMask.set(ns.name, `[another client ${numbers.get(ns.clientId)}]-${ns.purpose ?? "namespace"}`);
  }
  const words = new Map<string, string>();
  for (const [name, m] of nsMask) words.set(name, m);
  for (const c of clients) {
    if (c.id === readerClientId) continue;
    if (!numbers.has(c.id)) numbers.set(c.id, numbers.size + 1);
    const m = `[another client ${numbers.get(c.id)}]`;
    for (const w of [c.id, c.slug, c.name, ...(Array.isArray(c.products) ? c.products : [])]) if (typeof w === "string" && w.trim().length >= 3 && !words.has(w.trim())) words.set(w.trim(), m);
  }
  let re: RegExp | null = null;
  const lower = new Map<string, string>();
  const build = () => {
    const keys = [...words.keys()].sort((a, b) => b.length - a.length);
    re = keys.length > 0 ? new RegExp(keys.map(escapeRe).join("|"), "gi") : null;
    lower.clear();
    for (const k of keys) if (!lower.has(k.toLowerCase())) lower.set(k.toLowerCase(), words.get(k)!);
  };
  build();
  const lookup = (w: string) => lower.get(w.toLowerCase()) ?? MASKED_NAME;
  const after = /(\[another client \d+\]-[a-z]+\/)([^\s"',;)\]}]+)/g;
  return {
    foreign: (name) => nsMask.has(name),
    namespace: (name) => nsMask.get(name) ?? name,
    learn(objectName) {
      if (objectName.length >= 3 && !words.has(objectName)) {
        words.set(objectName, MASKED_NAME);
        build();
      }
    },
    mask(text) {
      let count = 0;
      let out = re ? text.replace(re, (m) => (count++, lookup(m))) : text;
      out = out.replace(after, (m, ns: string, name: string) => (name.startsWith("[") ? m : (count++, `${ns}${MASKED_NAME}`)));
      return { text: out, count };
    },
  };
}

const quantities = (o: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(o && typeof o === "object" ? (o as Record<string, unknown>) : {}).filter(([, v]) => typeof v === "string" || typeof v === "number").map(([k, v]) => [k, String(v)]));
export const textOr = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/**
 * A pod reduced to the Security lead's fixed list of fields (AFK-7189):
 * phase, conditions, reasons, node, priority class, each container's
 * requests and limits, restarts and the digest its node runs. Each field is
 * picked by name, so nothing else of its spec or status, no env, args,
 * command, volume or annotation, ever leaves the cell. A pod in
 * `CELL_READS_POD_NETWORK` alone also gives its labels and `hostNetwork`
 * (AFK-10921); every other pod's labels stay in the cell.
 */
export function podStateOf(pod: Record<string, any>, name: string, namespace: string): CellPodState {
  const statuses = new Map<string, Record<string, any>>();
  for (const s of [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]) if (typeof s?.name === "string") statuses.set(s.name, s);
  const container = (c: Record<string, any>, init: boolean): CellPodContainer => {
    const s = statuses.get(c?.name) ?? {};
    const state = s.state ?? {};
    const now = state.running ? "running" : state.waiting ? "waiting" : state.terminated ? "terminated" : null;
    const last = s.lastState?.terminated;
    const digest = /sha256:[0-9a-f]{64}/.exec(String(s.imageID ?? ""));
    return {
      name: String(c?.name ?? ""),
      init,
      requests: quantities(c?.resources?.requests),
      limits: quantities(c?.resources?.limits),
      restarts: Number(s.restartCount) || 0,
      state: now,
      reason: textOr(state.waiting?.reason ?? state.terminated?.reason),
      lastReason: textOr(last?.reason),
      lastExitCode: typeof last?.exitCode === "number" ? last.exitCode : null,
      imageDigest: digest ? digest[0] : null,
    };
  };
  return {
    namespace,
    name,
    phase: textOr(pod.status?.phase),
    reason: textOr(pod.status?.reason),
    conditions: (Array.isArray(pod.status?.conditions) ? pod.status.conditions : []).map((c: Record<string, any>) => ({ type: String(c?.type ?? ""), status: String(c?.status ?? ""), reason: textOr(c?.reason) })),
    node: textOr(pod.spec?.nodeName),
    priorityClass: textOr(pod.spec?.priorityClassName),
    containers: [...(pod.spec?.initContainers ?? []).map((c: Record<string, any>) => container(c, true)), ...(pod.spec?.containers ?? []).map((c: Record<string, any>) => container(c, false))],
    ...podNetworkOf(pod, namespace),
  };
}

/** A kube-system pod's labels and `hostNetwork` (AFK-10921); nothing for a pod read in any other namespace. */
function podNetworkOf(pod: Record<string, any>, namespace: string): Pick<CellPodState, "hostNetwork" | "labels"> {
  if (namespace !== CELL_READS_POD_NETWORK) return {};
  const labels = pod.metadata?.labels && typeof pod.metadata.labels === "object" ? (pod.metadata.labels as Record<string, unknown>) : {};
  return { hostNetwork: pod.spec?.hostNetwork === true, labels: Object.fromEntries(Object.entries(labels).filter(([, v]) => typeof v === "string")) as Record<string, string> };
}

/**
 * A pod's state with every string field taken through `mask` (AFK-7517),
 * save its namespace, masked already, and each container's image digest,
 * whose hex a short slug could match by chance: a node or priority class
 * named for another client names it as much as its namespace does.
 */
export function maskPodState(state: CellPodState, mask: (text: string) => string): CellPodState {
  const or = (v: string | null) => (v === null ? null : mask(v));
  const each = (q: Record<string, string>) => Object.fromEntries(Object.entries(q).map(([k, v]) => [mask(k), mask(v)]));
  return {
    ...state,
    name: mask(state.name),
    phase: or(state.phase),
    reason: or(state.reason),
    conditions: state.conditions.map((c) => ({ type: mask(c.type), status: mask(c.status), reason: or(c.reason) })),
    node: or(state.node),
    priorityClass: or(state.priorityClass),
    containers: state.containers.map((c) => ({ ...c, name: mask(c.name), requests: each(c.requests), limits: each(c.limits), state: or(c.state), reason: or(c.reason), lastReason: or(c.lastReason) })),
    ...(state.labels ? { labels: each(state.labels) } : {}),
  };
}

/** When an event was last seen, as Kubernetes's two event shapes say it. */
export function eventLast(e: Record<string, any>): string | null {
  return textOr(e.series?.lastObservedTime) ?? textOr(e.lastTimestamp) ?? textOr(e.eventTime) ?? textOr(e.firstTimestamp) ?? textOr(e.metadata?.creationTimestamp);
}

/** A log's lines, each led by its timestamp, then `<pod>/<container>`, cut to `CELL_READ_LINE_BYTES`. */
export function logLinesOf(text: string, where: string): { stamp: string; line: string }[] {
  return text
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => {
      const sp = l.indexOf(" ");
      const stamp = sp > 0 ? l.slice(0, sp) : "";
      const rest = (sp > 0 ? l.slice(sp + 1) : l).slice(0, CELL_READ_LINE_BYTES);
      return { stamp, line: `${stamp} ${where} ${rest}` };
    });
}

/**
 * Which namespaces one `read_cell` read reaches (AFK-7221, the Security
 * lead's AFK-7189): a pod's log in `CELL_READS_SYSTEM` alone, never a
 * client's namespace; events and pods there and in the client namespaces
 * where the agent bound the client role, one of them where `wanted` names
 * it, by its name or its mask; and the agent's own log in its own namespace.
 * Throws, naming what it may read, for anything else.
 */
export function cellReadScope(
  read: string,
  wanted: string | null,
  clientNs: CellReadNamespace[],
  maskOf: (name: string) => string,
): CellReadNamespace[] {
  if (read === "agent-log") return [];
  if (read === "pod-log") {
    if (!wanted || !CELL_READS_SYSTEM.includes(wanted)) throw new Error(`a pod's log is read only in ${CELL_READS_SYSTEM.join(" and ")}, never in a client's namespace`);
    return [{ name: wanted, clientId: null, purpose: null }];
  }
  if (read !== "events" && read !== "pods") throw new Error("that is not a read this cell answers: agent-log, events, pods or pod-log");
  const all: CellReadNamespace[] = [...CELL_READS_SYSTEM.map((name) => ({ name, clientId: null, purpose: null })), ...clientNs];
  if (wanted === null) return all;
  const one = all.find((n) => n.name === wanted || maskOf(n.name) === wanted);
  if (!one) throw new Error(`that is not a namespace this cell reads for read_cell: ${CELL_READS_SYSTEM.join(", ")}, or one of its clients' namespaces`);
  return [one];
}
