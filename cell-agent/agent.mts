/**
 * afk's cell agent (AFK-811): the one connection between a cell and its hub.
 *
 * It runs in the cell's own namespace, on stock Node with no dependencies,
 * from the source the afk-cell chart carries in a ConfigMap; a chart upgrade
 * rolls it. It dials out to its hub through the hub's front door and holds
 * everything the cell needs from it:
 *
 * - **Joining.** The first time, it trades the chart's one-time join token on
 *   the door's join hostname for a client certificate the hub's CA signs, and
 *   for its cell token. Both go into its own Secret, which nothing else in the
 *   cell reads. It renews the certificate, which lasts 48 h, with the one it
 *   holds.
 * - **Orders.** It says hello, then long-polls the machines hostname. Every
 *   poll carries the clients the cell serves and the chart its hub names, and
 *   the agent reconciles to them: a namespace pair per client, with its
 *   secrets' store, and an upgrade to exactly the named chart. It upgrades
 *   only its own release, `afk-cell`, which holds nothing cluster-scoped:
 *   the fence that holds it is a release of its own, a person's.
 * - **Forwarders.** The cell's Zot syncs platform images from the hub's Zot,
 *   and External Secrets reads each client's secrets from the hub's OpenBao,
 *   both through the agent, which alone holds the certificate. Each forwarder
 *   passes a fixed list of methods and paths and nothing else.
 * - **Tasks.** A delivery's copy runs as a Job in the client's delivery
 *   namespace, under that client's delivery identity. A lander's check
 *   (AFK-812) runs as a pod in the client's checks namespace, which holds no
 *   secret, from images pulled through the cell's Zot, with the candidate's
 *   tree fetched from the hub through the agent.
 * - **Environments** (AFK-814). A product's integration, demo and Dos' own
 *   environments: the agent builds each image with the cell's BuildKit into
 *   its Zot, from a tree the hub offers it, then installs the product's
 *   chart or manifests into a namespace of the environment's own, as a
 *   deployer identity that holds no more than the cell's deployer role, or
 *   into a virtual cluster there when the declaration says `cluster:
 *   virtual`. The cell's fence places every pod on the cell's pool and holds
 *   each environment's routes to its own names.
 *
 * The hub never reaches into a cell, and holds no credential for its cluster.
 * Everything it says is checked against what the agent is allowed here: a
 * namespace it makes is named and labelled for this cell, which the cell's
 * admission policy also enforces.
 */

import { createHash, createPublicKey, createSign, generateKeyPairSync, randomBytes, X509Certificate, type KeyObject } from "node:crypto";
import { constants as bufferConstants } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import { cpSync, createReadStream, createWriteStream, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as http2Connect } from "node:http2";
import { Agent as HttpsAgent, createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { Readable, type Duplex } from "node:stream";
import { getHeapStatistics } from "node:v8";
import { gunzipSync, gzipSync } from "node:zlib";
import { fencedBuildkitPods, pushScopeOf, runningAddresses, StepForwarder } from "./forwarder-admission.mts";
import { TreeShares, typeOf, type ForwardedTree } from "./tree-shares.mts";
import { readWebhookPath, verdictOf, verifyRefusalLine, WEBHOOK_PATH_MS, webhookPathChange } from "./webhook-path.mts";
import { chartUnsignedBecause, payloadNames, pinned, releaseKey, SIGNATURE_ANNOTATION, signatureTag, SIMPLE_SIGNING, unsignedBecause, verifyReview } from "./release-verify.mts";
import {
  certKey,
  mintedGood,
  mintGatewayCa,
  mintHostCertificate,
  CONFIGMAP_LIMIT,
  configSize,
  REVOKED_CONFIGMAP,
  REVOKED_FILE,
  GATEWAY,
  GATEWAY_MEMORY_DEFAULT,
  GENERATION_PORT,
  parseLogLine,
  readGeneration,
  readRejected,
  rejectedReason,
  renderGateway,
  BOOTSTRAP_ANNOTATION,
  bootstrapHash,
  CONFIG_ANNOTATION,
  configHash,
  codeartifactFile,
  codeartifactKey,
  codeartifactTrades,
  podIdentityCredentials,
  rolesAnywhereTrades,
  sessionDue,
  sessionFile,
  sessionKey,
  slugOf,
  tokenDue,
  tradeCodeArtifact,
  tradeRolesAnywhere,
  VERSION_SUFFIX,
  type AwsCredentials,
  type CodeArtifactToken,
  type GatewayCredential,
  type GatewayPending,
  type GatewayRequest,
  type Outer,
  type RolesAnywhereSession,
  type TradeDial,
} from "./gateway.mts";
// The hub's declarations of what it sends and what it reads (AFK-1096):
// erased by node's type stripping, so the chart's files still run on their own.
import type { OUTPUT_TAIL as HUB_OUTPUT_TAIL } from "../src/lib/output-tail.ts";
import type {
  BUILDKIT_WAIT_MS as HUB_BUILDKIT_WAIT_MS,
  SECRET_STEP_MS as HUB_SECRET_STEP_MS,
  INSTALL_WAIT_MAX as HUB_INSTALL_WAIT_MAX,
  INSTALL_WAIT_MINUTES as HUB_INSTALL_WAIT_MINUTES,
  SESSION_PODS_MAX as HUB_SESSION_PODS_MAX,
  LEARNED_PERCENTILE as HUB_LEARNED_PERCENTILE,
  GATEWAY_LOG_BATCH as HUB_GATEWAY_LOG_BATCH,
  CellAction,
  CellRegistries,
  CellCertificateRequest,
  CellJoin,
  CellOpenBaoJwtAsk,
  CellChart,
  CellCluster,
  CellEvent,
  CellPodState,
  CellReadArgs,
  CellReadResult,
  CellClusterNode,
  CellCommand,
  CellDisk,
  BuildkitDisk,
  CellGatewayConfig,
  CellHello,
  CellAgentPod,
  CellWebhookPath,
  CellPoll,
  CellOomKill,
  CellPodEnd,
  CellPreemptor,
  CheckPodEnd,
  CheckClamp,
  CellResized,
  PodEndReason,
  ScaleWordReason,
  CellTaskProgress,
  ClickOpRunArgs,
  ClickOpRunResult,
  ClickOpRunStopArgs,
  ClickOpRunCodeArgs,
  CheckHeadArgs,
  CheckPodPrep,
  CheckPodRoom,
  CellOrders,
  CellPoolsReport,
  CellSessionReport,
  CellTasks,
  CellUnclaimed,
  CheckAdopted,
  CheckHandBack,
  CheckHandBackPacked,
  CheckRecordingBack,
  CheckReportBack,
  CheckReportMissing,
  CheckScaleWord,
  CheckStep,
  CheckStopArgs,
  CheckKeepArgs,
  CheckKeepBack,
  CheckBeside,
  CheckTimes,
  CheckOutputsBack,
  CheckServiceArgs,
  CopyArgs,
  DigestArgs,
  EnvActArgs,
  EnvRoomResult,
  EnvRoomRequests,
  RoomResources,
  EnvDoorArgs,
  EnvExecArgs,
  EnvLogsResult,
  EnvExecResult,
  EnvSecretArgs,
  EnvSecretResult,
  EnvBuildArgs,
  EnvHoldArgs,
  EnvInstallArgs,
  GatewayLogBatch,
  GatewayOrders,
  GatewayRejected,
  GatewayTrade,
  GatewayReplicaMemory,
  ImageBuildArgs,
  CheckImagePod,
  ReleaseDropArgs,
  ReleaseKeepArgs,
  ReleaseSignArgs,
  ReleaseUnholdArgs,
  ProbeArgs,
  ProbeOutcome,
  ProbeSpec,
  ProbeTask,
  RunGateway,
  SandboxVerdict,
  SessionResize,
} from "../src/lib/cells/types.ts";

/** A body read past this many bytes is cut off: a probe times a page, it doesn't download one. */
const PROBE_MAX_BYTES = 16 * 1024 * 1024;

/** One GET of `url` (or a HEAD), timed to the end of its body; a timeout counts at its whole length. */
export async function probeOnce(
  url: string,
  timeoutMs: number,
  get: typeof fetch = fetch,
  method: "GET" | "HEAD" = "GET",
  key: string = url,
): Promise<ProbeOutcome> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await get(url, { method, redirect: "manual", signal, headers: { "user-agent": "afk-probe" } });
    let bytes = 0;
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > PROBE_MAX_BYTES) {
          await reader.cancel();
          break;
        }
      }
    }
    return { url: key, status: String(res.status), ms: ms(), bytes };
  } catch {
    return signal.aborted ? { url: key, status: "timeout", ms: timeoutMs, bytes: 0 } : { url: key, status: "failed", ms: ms(), bytes: 0 };
  }
}

/** grpc.health.v1's serving statuses, by the number its HealthCheckResponse carries. */
const SERVING_STATUS = ["UNKNOWN", "SERVING", "NOT_SERVING", "SERVICE_UNKNOWN"];

/** A framed `grpc.health.v1.Health/Check` request for `service` (field 1), as the hub's `healthRequest` makes it. */
function healthRequest(service: string): Buffer {
  const name = Buffer.from(service.slice(0, 127), "utf8").subarray(0, 127);
  const message = name.length ? Buffer.concat([Buffer.from([0x0a, name.length]), name]) : Buffer.alloc(0);
  const prefix = Buffer.alloc(5);
  prefix.writeUInt32BE(message.length, 1);
  return Buffer.concat([prefix, message]);
}

/** The serving status a framed HealthCheckResponse carries (field 1), `UNKNOWN` where it carries none. */
function healthStatus(framed: Buffer): string {
  const message = framed.subarray(5, 5 + (framed.length >= 5 ? framed.readUInt32BE(1) : 0));
  for (let i = 0; i < message.length; ) {
    const tag = message[i++];
    if (tag === 0x08) {
      let v = 0;
      for (let shift = 0; i < message.length && shift < 28; shift += 7) {
        const b = message[i++];
        v |= (b & 0x7f) << shift;
        if (!(b & 0x80)) break;
      }
      return SERVING_STATUS[v] ?? `status-${v}`;
    }
    break;
  }
  return "UNKNOWN";
}

/**
 * One gRPC health check (AFK-4639) over HTTP/2, in the clear or over TLS,
 * timed to its trailers: the serving status, `grpc-<code>` where the call
 * failed, the HTTP status where the server answered something other than
 * gRPC, or `timeout` or `failed`. The hub's `probeGrpc` runs the same steps.
 */
export function probeGrpc(key: string, spec: Extract<ProbeSpec, { kind: "grpc" }>, timeoutMs: number): Promise<ProbeOutcome> {
  const started = performance.now();
  return new Promise((resolve) => {
    let over = false;
    const host = spec.host.includes(":") ? `[${spec.host}]` : spec.host;
    const client = http2Connect(`${spec.tls ? "https" : "http"}://${host}:${spec.port}`);
    const end = (status: string, bytes = 0, ms = Math.round(performance.now() - started)) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      client.destroy();
      resolve({ url: key, status, ms, bytes });
    };
    const timer = setTimeout(() => end("timeout", 0, timeoutMs), timeoutMs);
    client.on("error", () => end("failed"));
    const req = client.request({
      ":method": "POST",
      ":path": "/grpc.health.v1.Health/Check",
      "content-type": "application/grpc",
      te: "trailers",
      "user-agent": "afk-probe",
    });
    let http = 0;
    let grpc: string | undefined;
    const chunks: Buffer[] = [];
    req.on("response", (h) => {
      http = Number(h[":status"]);
      if (h["grpc-status"] !== undefined) grpc = String(h["grpc-status"]);
    });
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("trailers", (t) => {
      if (t["grpc-status"] !== undefined) grpc = String(t["grpc-status"]);
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (http !== 200) end(String(http || "failed"), body.length);
      else if (grpc !== "0") end(grpc === undefined ? "failed" : `grpc-${grpc}`, body.length);
      else end(healthStatus(body), body.length);
    });
    req.on("error", () => end("failed"));
    req.end(healthRequest(spec.service));
  });
}

/** One TCP connect (AFK-4639), timed to the connection: `open`, `refused`, `timeout` or `failed`. Nothing is sent. */
export function probeTcp(key: string, spec: Extract<ProbeSpec, { kind: "tcp" }>, timeoutMs: number): Promise<ProbeOutcome> {
  const started = performance.now();
  return new Promise((resolve) => {
    let over = false;
    const socket = netConnect({ host: spec.host, port: spec.port });
    const end = (status: string, ms = Math.round(performance.now() - started)) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ url: key, status, ms, bytes: 0 });
    };
    const timer = setTimeout(() => end("timeout", timeoutMs), timeoutMs);
    socket.on("connect", () => end("open"));
    socket.on("error", (e: NodeJS.ErrnoException) => end(e.code === "ECONNREFUSED" ? "refused" : "failed"));
  });
}

/**
 * A probe in a form beyond a bare GET as its hub sent it, held again to what
 * a policy's line may say (AFK-4639): a GET or HEAD of an http URL with no
 * credential in it, a gRPC health check or a TCP connect of a host and port.
 * Null for anything else, which is dropped unprobed.
 */
export function probeTaskOf(t: unknown): ProbeTask | null {
  const task = t as { key?: unknown; spec?: Record<string, unknown> } | null;
  const spec = task?.spec;
  if (typeof task?.key !== "string" || task.key.length > 2048 || !spec || typeof spec !== "object") return null;
  const port = Number(spec.port);
  const hostPort = typeof spec.host === "string" && /^[A-Za-z0-9.:_-]{1,253}$/.test(spec.host) && Number.isInteger(port) && port >= 1 && port <= 65_535;
  if (spec.kind === "http") {
    if ((spec.method !== "GET" && spec.method !== "HEAD") || typeof spec.url !== "string" || typeof spec.expect !== "string") return null;
    let u: URL;
    try {
      u = new URL(spec.url);
    } catch {
      return null;
    }
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return null;
    return { key: task.key, spec: { kind: "http", method: spec.method, url: spec.url, expect: spec.expect } };
  }
  if (spec.kind === "grpc" && hostPort && typeof spec.service === "string" && /^[A-Za-z0-9_.]{0,127}$/.test(spec.service)) {
    return { key: task.key, spec: { kind: "grpc", host: spec.host as string, port, tls: spec.tls === true, service: spec.service } };
  }
  if (spec.kind === "tcp" && hostPort) return { key: task.key, spec: { kind: "tcp", host: spec.host as string, port } };
  return null;
}

/** One probe in any form (AFK-4639). */
export async function probeTask(task: ProbeTask, timeoutMs: number): Promise<ProbeOutcome> {
  const { key, spec } = task;
  if (spec.kind === "http") return await probeOnce(spec.url, timeoutMs, fetch, spec.method, key);
  if (spec.kind === "grpc") return await probeGrpc(key, spec, timeoutMs);
  return await probeTcp(key, spec, timeoutMs);
}

/** One Sandbox as a cell reports it. */
type CellSandboxReport = CellSessionReport["sandboxes"][number];

/** The sessions' report as the agent sends it: each OOM kill with the key a later poll takes it by. */
type SentSessionReport = Omit<CellSessionReport, "oomKills"> & { oomKills?: (CellOomKill & { key: string })[] };
import {
  CELL_FENCE_UNREAD,
  CELL_READ_ITEMS,
  CELL_READ_LINE_BYTES,
  CELL_READ_LINES,
  CELL_READS_SYSTEM,
  cellReadMasker,
  cellReadScope,
  eventLast,
  logLinesOf,
  MASKED_NAME,
  NODE_FENCE_SET,
  nodeFenceNets,
  podStateOf,
  maskPodState,
  textOr,
  type CellReadNamespace,
  CELL_LABEL,
  CLIENT_LABEL,
  SERVED_SINCE,
  PURPOSE_LABEL,
  PRODUCT_LABEL,
  ENVIRONMENT_LABEL,
  PURPOSES,
  namespacesOf,
  clientManifests,
  TREE_PORT,
  TASK_LABEL,
  CANDIDATE_ANNOTATION,
  CANDIDATE_HASH,
  TOKEN,
  checkPod,
  keepKey,
  reuseKey,
  warmKey,
  warmRefusal,
  keepStageOf,
  outputKey,
  outputsRefusal,
  KEEP_MAX_BYTES,
  KEEP_RESTORED,
  KEEP_COPIED,
  KEEP_LINKED,
  keepLayerRepo,
  isKeepLayer,
  mirrorImage,
  POD_NAME,
  environmentTrouble,
  heldArgs,
  heldPort,
  stuck,
  serviceFailure,
  PULL_FAILURES,
  pullFailureOf,
  pullFailuresOf,
  stepOf,
  pressureOf,
  statusOf,
  HAND_BACK_MAX_BYTES,
  HAND_BACK_TOO_LARGE,
  HAND_BACK_TOO_LARGE_EXIT,
  RECORDING_MAX_BYTES,
  REPORT_PACKED_MAX_BYTES,
  PUSH_PORT,
  BUILD_RESULT_MARK,
  toolchainRepository,
  platformOf,
  poolArchitectures,
  sandboxOf,
  evalsOf,
  type Evals,
  runtimeOverheadBytes,
  type Sandbox,
  buildPod,
  clickOpRunManifests,
  clickOpRunName,
  clickOpRunCodeName,
  RUN_CODE_MOUNT,
  isRunCode,
  buildSecret,
  deliveryBuildPod,
  deliveryBuildSecret,
  deliveryBuildDigests,
  deliveryBuildSecretManifests,
  deliveryBuildSecretsName,
  deliveryRepository,
  buildResult,
  pushForwardable,
  pushLocation,
  fetchesOf,
  filesConfigMap,
  miseClaimName,
  DEPLOYER,
  environmentDoorHost,
  environmentNamespace,
  environmentHostLabel,
  environmentName,
  productSlug,
  environmentManifests,
  egressSecret,
  EGRESS_LABEL,
  VCLUSTER_API_BINDING,
  VCLUSTER_API_POLICY,
  vclusterBinding,
  vclusterValues,
  VCLUSTER_CLAIM,
  tokensHeld,
  tokenSweepAction,
  failedPodLines,
  podsByController,
  ownPoliciesOf,
  forwardable,
  RUNNER_PORT,
  CELL_HEADER,
  SESSION_LABEL,
  SANDBOX_API,
  runnerUpgradable,
  previousContexts,
  EXTENSIONS_API,
  LAUNCH_LABEL,
  researchPodArgs,
  personClassName,
  verdictClassName,
  incidentClassName,
  doBackClassName,
  doBackTier,
  DO_BACK_TIERS,
  standingClassName,
  checkClassName,
  fixedCheckClassName,
  checkPodClass,
  fixedCheckRoom,
  fixedRoom,
  type CheckPodClass,
  type WarmTokens,
  sharedPool,
  recordPool,
  toolchainPlatforms,
  sessionSandbox,
  warmPool,
  RESOLVER,
  ENV_RESOLVER,
  ENV_DNS_MARKER,
  DNS_LABEL,
  DNS_BEFORE_POLICY,
  sessionClaim,
  claimOf,
  replacingPatch,
  warmPoolOf,
  sandboxReady,
  clusterPods,
  NODE_PODS,
  CLIENT_LIMITS,
  type ClientLimits,
  type Purpose,
  quotaPodsOf,
  sandboxMode,
  sandboxPoolOf,
  podPlaces,
  type CellClient,
  type CheckArgs,
  type ToolchainBuildArgs,
  type DeliveryBuildArgs,
  type Forward,
  type SessionArgs,
  type WarmOrder,
  burstPool,
  checksPoolFor,
  CHECK_ARCHES,
  checksPoolTakes,
  placementReview,
  environmentDnsHeld,
  podsOffResolver,
  placementSpec,
  type Placement,
  type ChecksPool,
  fencedBuildkitManifests,
  fencedBuildkitTemplate,
  fencedBuildkitName,
  checkSecret,
  wayOut,
  type WayOut,
  FENCED_BUILDKIT,
  type FencedNet,
  runningImages,
  PROBE_POD,
  PROBE_RESIZED,
  probePod,
  probeReading,
  probeImageVolumes,
  imageVolumeFinding,
  carriedImageVolumes,
  imageVolumeWords,
  keptImageVolume,
  nodesKeepPeaks,
  probePeaks,
  probeSwap,
  probeThrottling,
  clusterNodes,
  serverVersion,
  roleResizes,
  PULL_SECRETS,
  pullSecrets,
  readerProducts,
  ZOT_PULL_DIR,
  ZOT_PULL_MOUNT,
  ZOT_READER_PASSWORDS,
  zotPullManifests,
  zotPullVolume,
  zotReader,
  zotReadersManifests,
  type ZotPull,
  ZOT_PULL_SECRET,
  SERVICE_PREFIX,
  STEP_FORWARDER,
  stepProxyVariables,
  SYSTEM_BUNDLES,
  upstreamBuildArgs,
} from "./templates.mts";

// The fences it applies live in templates.mts (AFK-1004), and are still read from here.
export * from "./templates.mts";
export * from "./forwarder-admission.mts";

/** What the start-up pass over environments writes beside every NetworkPolicy (AFK-15220): the binding first, then the policy it grants. */
const POLICY_PASS_KINDS = new Set([`RoleBinding/${VCLUSTER_API_BINDING}`, `CiliumNetworkPolicy/${VCLUSTER_API_POLICY}`]);

/** Whether the start-up pass writes this manifest: every NetworkPolicy, and those {@link POLICY_PASS_KINDS} names. */
function passWrites(m: { body: Record<string, any> }): boolean {
  return m.body.kind === "NetworkPolicy" || POLICY_PASS_KINDS.has(`${m.body.kind}/${m.body.metadata.name}`);
}

/** The agent's own bindings in an environment's namespace, past which a 403 is retried until RBAC counts them (AFK-4543, AFK-15220). */
function bindsAgent(path: string, ns: string): boolean {
  return ["afk-cell-agent", VCLUSTER_API_BINDING].some((b) => path.endsWith(`/namespaces/${ns}/rolebindings/${b}`));
}

/**
 * How much output one child this process runs may hand back (AFK-8990): a
 * twelfth of its own heap, which Node sizes from the memory the process may
 * use, and never past the longest string V8 makes. The hub's server works
 * its own out with the same formula (src/lib/child-output.ts says why a
 * twelfth, and what it leaves uncovered), and src/lib/child-output.test.ts runs this copy
 * against it.
 */
export function childOutputBytes(heapLimit: number): number {
  return Math.min(bufferConstants.MAX_STRING_LENGTH, Math.floor(heapLimit / 12));
}

const CHILD_OUTPUT_BYTES = childOutputBytes(getHeapStatistics().heap_size_limit);

/** Words ahead of a child's error where its output passed {@link CHILD_OUTPUT_BYTES}; none for any other error. */
export function overrunOf(err: unknown): string {
  return (err as { code?: unknown } | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `its output passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here: ` : "";
}

// ---------------------------------------------------------------------------
// Configuration: the chart's values, as environment.

export interface Config {
  /** The cell's own name, as the chart's `name`: `devsquad`. Namespaces are named after it. */
  cell: string;
  displayName: string;
  namespace: string;
  release: string;
  machines: string;
  join: string;
  provider: string;
  cluster: string;
  poolType: string;
  sessionBudget: number;
  chartVersion: string;
  /** The cell's Zot, as nodes and BuildKit reach it: `zot.cell.afk.example.com`. */
  zotHost: string;
  /**
   * Whether that Zot is the cell's own, whose `zot-access` reads this agent's
   * readers (AFK-6259): only then does it make them and name pull secrets.
   * A cell with no Zot of its own, as integration's slim cell, pulls as the
   * namespace it is synced into does.
   */
  zotReaders?: boolean;
  /** Where the agent's own forwarders are reached in the cluster. */
  serviceHost: string;
  /** The ClusterRole every client namespace's binding names: the only one the agent may bind. */
  clientRole: string;
  /** What each client namespace holds at once (chart `clientQuota`): every purpose's, and every environment's, where `quotas` names none for it. */
  quota: Record<string, string>;
  /** A purpose's own quota keys (chart `clientQuotas`, AFK-8992), or an environment's, each in place of that key of `quota`; empty in the chart, so `quota` holds whole. */
  quotas?: Partial<Record<Purpose | "environments", Record<string, string>>>;
  /** What a container in a quota'd client namespace gets where it names none (chart `clientLimits`, AFK-8992). */
  limits?: ClientLimits;
  nodeSelector: Record<string, string>;
  toleration: { key: string; value: string } | null;
  /**
   * The cell's steady client pool (AFK-1290), where its chart names one:
   * always on, for environments, warm pods and the conversations it holds.
   * Null places them all on the pool above, as before.
   */
  steady: Placement | null;
  /** Its environments' own pool (AFK-1210), where its chart names one: environments go there before the steady pool. */
  environmentsPool: Placement | null;
  /** That pool's most nodes (AFK-4379), the chart's `environments.most`: null where it names none, and the hub then checks no room there. */
  environmentsMost: number | null;
  /**
   * That pool's nodes' architecture (AFK-12688), the `arch` its chart's
   * `environments.pool` names: a check whose built image no other pool a
   * check may use runs goes there. Null where it names none, when its nodes
   * up say it, and with none up nothing does.
   */
  environmentsArch: string | null;
  /**
   * Its check pods' own pool (AFK-4739), the chart's `checks.pool`, where it
   * names one: each check's pod runs there, and on the cell's pool only
   * where none of its nodes takes the pod in time. Null keeps them on the
   * cell's pool, as before.
   */
  checksPool: ChecksPool | null;
  /**
   * The pool its sessions move to next (AFK-5532), the chart's `pool.next`:
   * its nodes' architecture, which the cell builds each product's toolchain
   * for beside its own pool's before the move, so no session there waits on
   * a build. Null where no move is named.
   */
  poolNext: { arch: string } | null;
  /** Hub-internal address ranges (pods, services) a cell's namespaces never reach directly. */
  denyCidrs: string[];
  /**
   * The cluster's own API server where denyCidrs holds it (the chart's
   * `network.apiServerCidrs`): a virtual environment's control plane is let
   * out to its single addresses alone, beside the agent (AFK-13741).
   */
  apiServerCidrs?: string[];
  /** Whether it keeps the fence release's Calico node fence set (AFK-6291, the chart's `network.nodeFence.calico`). */
  nodeFence: boolean;
  /** The door's own pods, where the hub's cluster is this one: the only hub pods a cell reaches. */
  doorPods: { namespace: string; labels: Record<string, string> } | null;
  oras: string;
  /** BuildKit's image, whose buildctl, wget and tar a delivery's build pod runs (AFK-1195). */
  buildctlImage: string;
  /** The stock image the agent's own pods' helper steps run in: Node, with busybox's wget and tar. */
  nodeImage: string;
  /** Where it keeps its checks' setups (AFK-4099): its own disk's mount, or empty where the chart gives it none. */
  keepDir: string;
  /** The most it keeps there; null for 70% of the disk. */
  keepBytes: number | null;
  /** The most one kept copy may be (chart `keeps.most`, AFK-8992). */
  keepMost?: number;
  /** The public registries the cell's Zot mirrors under `mirror/<registry>/`, for checks' images (AFK-812). */
  mirrors: string[];
  /**
   * The installation's own registries (AFK-2149, the chart's `registries`):
   * the hub, told them at each hello, sends the cell afk's base list without
   * the public registries they replace; the agent trades their token for the
   * gateway, and points its pods' package managers at them. Null: none.
   */
  registries: CellRegistries | null;
  /**
   * Where a cell outside its hub's cluster keeps the wildcard its hub issues
   * for it (AFK-813): a TLS Secret in the agent's namespace, which its Zot and
   * its ingress serve. Empty where the cell's own cluster issues certificates.
   */
  wildcardSecret: string;
  /** Deployments in the agent's namespace restarted when that wildcard changes: Zot reads its certificate only at start. */
  wildcardRestart: string[];
  /**
   * Its clients' sessions (AFK-639): the memory their pods may hold together,
   * the reserve only a conversation may use (so one always starts however
   * many Dos run), and each session's disk. Null where the chart runs none.
   */
  sessions: {
    memoryBytes: number;
    reserveBytes: number;
    storageClass: string;
    disk: string;
    /** Each session's disk an emptyDir of `disk` on its node, not a claim (AFK-8179): a Do's throwaway environment's slim cell. */
    local?: true;
    /** How many Dos it keeps waiting for a node (AFK-2627); absent, the hub's default. */
    queueDepth?: number;
    /** The percentile of its products' recent use a session asks (AFK-13695); absent, the hub's p95. */
    learnedPercentile?: number;
    /** The most pods a client's sessions namespace holds (AFK-7831), its `afk-cell` quota; unset, the most pods its pools can run (AFK-7852), else the pods its pools' nodes run (`nodePods`, AFK-8992). */
    pods?: number;
  } | null;
  /**
   * Its client pools' nodes (AFK-1292), where the chart sizes them: what one
   * node holds for sessions and the most nodes the pool may have, for the
   * hub to admit by node. `burst` is `pool`, `steady` the steady client pool.
   * Null where the chart sizes no `pool.node`: the hub admits by
   * `sessions.memory` then, as before.
   */
  pools: { burst: PoolNodes; steady: PoolNodes | null } | null;
  /** How the cell serves environments (AFK-814): null where its chart names no domain. */
  environments: {
    domain: string;
    ingress: "gateway" | "nginx";
    gateway: { name: string; namespace: string } | null;
    /** The pods that carry environments' traffic in: the Gateway's Envoy, or ingress-nginx's controller. */
    ingressPods: { namespace: string; labels: Record<string, string> } | null;
    /** The ClusterRole an environment's deployer is bound to, and the one a virtual cluster's syncer is. */
    deployerRole: string;
    vclusterRole: string;
    /** The ClusterRole the fence renders under `network.webhookFromNode` (AFK-15220), which the agent binds in a fenced virtual environment's namespace for its CiliumNetworkPolicy there. */
    apiRole: string;
    vcluster: { repo: string; version: string };
  } | null;
  /** The cell's BuildKit, as a client reaches it: `tcp://buildkit.<namespace>.svc:1234`. */
  buildkit: string;
  /**
   * Whether the cell runs fenced BuildKits (AFK-1457), where it runs a
   * gateway: toolchain builds and checks' `build:` images, whose RUN steps
   * leave only through the gateway, with their own run's token, each on its
   * own client's (AFK-1532, `fencedBuildkitOf`). Delivery, environment and
   * release builds stay on `buildkit`.
   */
  fencedBuildkit: boolean;
  /**
   * The cell's egress gateway (AFK-1000), where its chart runs one: the
   * service its sessions' pods reach it at. Null where it runs none, and
   * then its sessions reach the internet as its other namespaces do.
   */
  gateway: { host: string } | null;
  /**
   * Whether its clients' secrets come from the hub's OpenBao (External
   * Secrets, and the JWTs it signs in with). False in a slim cell
   * (AFK-1210: afk-integration's, inside a virtual cluster), which has no
   * External Secrets and whose hub has no OpenBao: its fixture secrets are
   * plain Kubernetes Secrets. There, where it runs a gateway (AFK-1507),
   * its hub writes `afk-gateway-credentials` itself, and no ExternalSecret
   * gathers it.
   */
  openbao: boolean;
  /**
   * Whether the cell's cluster runs cert-manager, which issues its gateway's
   * inspected hosts' certificates. False in a slim cell (AFK-1507), whose
   * virtual cluster has none: the agent mints its CA and those certificates
   * itself (`mintGatewayCerts`, AFK-10161).
   */
  certManager: boolean;
  /**
   * Whether the agent runs inside an environment's virtual cluster (AFK-1570):
   * a slim cell's. The cell around it holds its namespaces' way out, so it
   * writes only the policies that fence (sessions, checks, builds), which
   * that cell's fence admits once synced out, and its session pods carry
   * `FENCE_LABEL`, so that the cell's own policy leaves them to theirs.
   */
  insideEnvironment: boolean;
  /**
   * The outer gateway this cell's chains through (AFK-1562), `host:port`, and
   * its CA: where this cell runs inside a Do's own environment, whose pods
   * leave only through its cell's gateway. Or the installation's own proxy
   * (AFK-2633), which takes no token, and the hosts that go past it. Null
   * elsewhere.
   */
  gatewayUpstream: Outer | null;
  /** The gateway pod's memory limit (AFK-8988), the chart's `gateway.memoryLimit`: what its bounds are worked out from (`gatewaySizes`). */
  gatewayMemory: number;
  /**
   * The CA what lies beyond the gateway re-signs TLS with: the outer
   * gateway's, the installation's proxy's, or a network's that intercepts
   * transparently with no proxy to name (AFK-3817). The gateway's upstream
   * bundle holds it, and its sessions' pods trust it. Null where nothing does.
   */
  upstreamCa: string | null;
  /**
   * A chained gateway's token for the outer one (`AFK_EGRESS_AUTH`), which
   * the agent's own Roles Anywhere trade carries through it (AFK-3892).
   */
  egressAuth?: string | null;
  /**
   * The runtime its sessions' and checks' pods run sandboxed under (AFK-1135),
   * where its fence names one: null runs them on the node's own runtime.
   */
  sandbox: Sandbox | null;
  /**
   * Its eval pool (AFK-4320), where its fence names one: the RuntimeClass and
   * pool an eval's pod runs on. Absent or null: the cell runs no eval.
   */
  evals?: Evals | null;
  /**
   * The release key (PEM) where the cell verifies afk's release signatures
   * (AFK-3764, the chart's `releaseVerify`): the fence's webhook then refuses
   * an afk image not signed by it, the agent names afk images by digest, and
   * it upgrades only to a chart signed by it. Null where it doesn't verify.
   */
  releaseKey: string | null;
}

/** What one node of a client pool holds for sessions, and the most nodes it may have (AFK-1292). */
export interface PoolNodes {
  nodeBytes: number;
  mostNodes: number;
}

/** Where the fence's placing webhook's certificate is mounted, and the port it is served on (AFK-1290). */
export const PLACE_TLS = "/placement-tls";
export const PLACE_PORT = 8443;
/**
 * The most a webhook's body may be on `PLACE_PORT` (AFK-9955). It keeps one
 * body from the agent's memory (the chart's `agent.memory.limit`, 1Gi): the
 * chart opens the port to any source, since the API server is no pod, so a
 * client's pod can reach it as well as the API server. The API server sends
 * a review of one object, and an UPDATE's old object beside it, each at most
 * its 3 MiB request limit (`DefaultMaxRequestBodyBytes` in k8s.io/apiserver),
 * so its review comes to 2 x 3 MiB and the review's own fields, under this.
 * It bounds one body; many at once are kept out by `reviewHeldBytes`, and a
 * body sent slowly by `REVIEW_TIMEOUT_MS` (AFK-10612).
 */
export const REVIEW_MAX_BYTES = 8 << 20;
/**
 * The most memory a review holds per byte of its body while it is read,
 * parsed and answered (AFK-10612): its chunks and their copy whole, outside
 * the heap, and the string and the parse inside it. JSON.parse of a crafted
 * body holds far more than the body: in Node 24, 8 MiB of `[{},{},…]` held
 * 23 times its size all told (`[[],…]` 15, a pod's own objects under 3), as
 * placement.test.ts measures. So each review reserves its length times this,
 * with room for another Node's parse.
 */
export const REVIEW_HOLD_FACTOR = 32;
/**
 * The most the webhooks' reviews may hold at once (AFK-10612): a quarter of
 * the agent's memory limit (`CELL_AGENT_MEMORY`, the chart's
 * `agent.memory.limit`), so no number of bodies, from whatever reaches the
 * port, takes the agent past it, while the rest keeps its watches, forwards
 * and kept answers (a tenth, `answerKeepBytes`). Each review reserves its
 * declared length (`REVIEW_MAX_BYTES` with none) times `REVIEW_HOLD_FACTOR`
 * before a byte is read, until its answer is sent or its socket closes; one
 * past the budget is refused with a 503, and the API server retries or fails
 * the pod as its failurePolicy says. Never under one review at the per-body
 * bound, so a review the API server could send always fits by itself: at the
 * chart's 1Gi that is 256 MiB, one such review or hundreds of a pod's size.
 */
export const reviewHeldBytes = (agentMemory: number | null): number =>
  Math.max(Math.floor((agentMemory && agentMemory > 0 ? agentMemory : AGENT_MEMORY_DEFAULT) / 4), REVIEW_MAX_BYTES * REVIEW_HOLD_FACTOR);
/**
 * How long a review may take to arrive whole, its TLS handshake and its
 * headers included (AFK-10612): the longer of the webhooks' own
 * `timeoutSeconds` (15 for `/verify`, 10 for `/place`, admission.yaml), past
 * which the API server has given up on it, so one sent slowly holds its
 * reservation no longer than that.
 */
export const REVIEW_TIMEOUT_MS = 15_000;
/**
 * How long the webhooks keep an idle connection (AFK-12583). The API server
 * pools its connections to a webhook in client-go's transport, which closes
 * one left idle at 90 s (`utilnet.SetTransportDefaults`, Go's
 * `http.DefaultTransport`), while Node closes one at 5 s unless told
 * otherwise. Where the agent closes first, the API server can send a review
 * down a connection the agent is closing, reads EOF, and refuses the pod,
 * since nothing retries a POST. So the agent keeps one well past the API
 * server, which always closes first; the margin also covers a hold of the
 * agent's thread, through which its keep-alive timers fire late, as
 * `src/lib/door-idle.ts` says of afk's servers behind the door.
 */
export const REVIEW_KEEP_ALIVE_MS = 120_000;
/** How long a refused body's socket stays once the 413 is sent (AFK-9955): a caller on the same cluster reads it within this. */
const REFUSED_GRACE_MS = 2_000;

/** AKS's `kata-vm-isolation` RuntimeClass's fixed overhead per pod, as AFK-997 read it. */
export const KATA_OVERHEAD = "600Mi";

/** BuildKit's SBOM scanner for a release's images (AFK-1874), pinned as every image a release relies on is. */
export const SBOM_SCANNER = "docker.io/docker/buildkit-syft-scanner:1.12.1@sha256:873a7458c3c8ac8e32c7b796c10e1600b07b963d2aa000a72a2d97aaaa2d6315";

/** The registries a cell's Zot mirrors when its chart names none. */
export const DEFAULT_MIRRORS = ["docker.io", "ghcr.io", "mcr.microsoft.com", "public.ecr.aws", "quay.io", "registry.k8s.io"];

const json = <T,>(v: string | undefined, fallback: T): T => {
  try {
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};

/** The events by which a cluster's autoscaler says it is adding a node for a Pending pod (AFK-2627). */
const SCALE_UP_REASONS = new Set(["TriggeredScaleUp", "Nominated"]);
/** What the agent posts to its hub's progress route as a check pod's place changes (AFK-4435), and a placed one's step (AFK-5810). */
export function podRoomProgress(taskId: string, pod: CheckPodRoom, prep?: CheckPodPrep | null): CellTaskProgress {
  return { taskId, pod, ...(prep ? prep : {}) };
}

/** The init containers whose step a placed check pod names (AFK-5810); any other, such as `pty`, `keep-in` or a service, names none. */
const PREP_STEPS: Record<string, CheckPodPrep["step"]> = { tree: "tree", "keep-copy": "keep", "keep-fetch": "keep", setup: "setup" };

/**
 * What a placed check pod prepares now (AFK-5810): the first of its init
 * containers, in its spec's order, that hasn't ended, or the check's own
 * container once they all have, and whether it still waits for its image.
 * A service, a sidecar that runs on, is past once it has started. Null once
 * the check runs, and where the container on is one that names no step.
 */
export function podPrepOf(pod: Record<string, any>): CheckPodPrep | null {
  for (const c of (pod.spec?.initContainers ?? []) as Record<string, any>[]) {
    const state = statusOf(pod, String(c.name))?.state;
    if (state?.terminated) continue;
    if (c.restartPolicy === "Always" && state?.running) continue;
    const step = PREP_STEPS[String(c.name)];
    return step ? { step, pulling: !state?.running } : null;
  }
  const check = statusOf(pod, "check")?.state;
  return check && !check.running && !check.terminated ? { step: "check", pulling: true } : null;
}

/**
 * The events by which the cluster autoscaler says it adds no node for a
 * Pending pod: `NotTriggerScaleUp` where its pools are at their maximum,
 * none fits it or a pool is backing off; `FailedScaleUp` where it asked the
 * cloud for one and was refused (AFK-5383).
 */
const NO_SCALE_UP_REASONS = new Set(["NotTriggerScaleUp", "FailedScaleUp"]);

/** The most of an autoscaler's or a scheduler's message a check's times carry (AFK-5383). */
export const SCALE_WORD_MESSAGE_MAX = 500;

/**
 * The cluster autoscaler's newest word on a pod since `madeAt` (AFK-5383):
 * its reason, its message cut short, and when it last said it; null where
 * it has said nothing yet. A word from before `madeAt` is an earlier pod's
 * of the same name.
 */
export function scaleWordOf(events: Record<string, any>[], madeAt: string | null): CheckScaleWord | null {
  const since = madeAt ? Date.parse(madeAt) : NaN;
  let newest: { at: number; word: CheckScaleWord } | null = null;
  for (const e of events) {
    const reason = String(e.reason ?? "");
    if (!SCALE_UP_REASONS.has(reason) && !NO_SCALE_UP_REASONS.has(reason)) continue;
    const when = e.lastTimestamp ?? e.eventTime ?? e.series?.lastObservedTime ?? e.metadata?.creationTimestamp ?? "";
    const at = Date.parse(when);
    if (!Number.isFinite(at) || (Number.isFinite(since) && at < since - 1000)) continue;
    if (!newest || at >= newest.at) newest = { at, word: { reason: reason as ScaleWordReason, message: String(e.message ?? "").slice(0, SCALE_WORD_MESSAGE_MAX), at: new Date(at).toISOString() } };
  }
  return newest?.word ?? null;
}

/** The words by which the autoscaler says a pool is held back after the cloud refused its last node: one count per node group, joined (AFK-5380). */
const BACKOFF_WORDS = "in backoff after failed scale-up";

/**
 * Whether the autoscaler's word on a pod says its pool can't grow now
 * (AFK-5380): the cloud refused the node it asked for (`FailedScaleUp`), or
 * it holds the pool back after such a refusal (a `NotTriggerScaleUp` whose
 * message counts a group in backoff). A pool at its maximum can grow once
 * a landing's pods leave it, so that word is the train's back-pressure,
 * not this.
 */
export function poolCantGrow(word: CheckScaleWord | null): boolean {
  if (!word) return false;
  return word.reason === "FailedScaleUp" || (word.reason === "NotTriggerScaleUp" && word.message.includes(BACKOFF_WORDS));
}

/** The words by which the autoscaler says a node group that could take a pod is at its maximum size (AFK-7974). */
const MAX_SIZE_WORDS = "max node group size reached";

/**
 * Whether the autoscaler's word on a pod says no node is coming for it
 * because each node group that could take it is at its maximum size
 * (AFK-7974): a `NotTriggerScaleUp` whose message counts groups at their
 * maximum. Only a head landing's check on a shared pool reads it, where it
 * waits for a Do to leave a node and the landing class preempts one; on a
 * pool of its own it is the train's back-pressure (`poolCantGrow`), and a
 * session's wait on it stays a wait for room (`podsScalingUp`).
 */
export function poolFull(word: CheckScaleWord | null): boolean {
  return !!word && word.reason === "NotTriggerScaleUp" && word.message.includes(MAX_SIZE_WORDS);
}

/**
 * Where a check pod no node has taken waits, by the autoscaler's newest
 * word on it (AFK-4435): for a node, where it says it is adding one; for
 * room, where it says it adds none or the cloud refused the one it asked
 * for (AFK-5383); null where it has said nothing yet.
 */
export function checkPodWaitOf(events: Record<string, any>[], madeAt: string | null): "node" | "room" | null {
  return waitOfWord(scaleWordOf(events, madeAt));
}

/** Where a pod waits by the autoscaler's word on it: see `checkPodWaitOf`. */
const waitOfWord = (word: CheckScaleWord | null): "node" | "room" | null => (!word ? null : SCALE_UP_REASONS.has(word.reason) ? "node" : "room");

/**
 * The pods these events say a node is being added for, by name: those the
 * autoscaler's newest word on says so, read as a check pod's is (AFK-4037),
 * so a pod it has since said it adds no node for waits for room. A pod whose
 * pool can't grow now (`poolCantGrow`) is among them too (AFK-5797): its
 * hub counts that wait against its runner's hello, and its cell-start watch
 * as overdue, as a node that never comes, where room it waits out for hours.
 */
export function podsScalingUp(events: Record<string, any>[]): Set<string> {
  const byPod = new Map<string, Record<string, any>[]>();
  for (const e of events) {
    if (e.involvedObject?.kind !== "Pod" || !e.involvedObject?.name) continue;
    const name = String(e.involvedObject.name);
    byPod.set(name, [...(byPod.get(name) ?? []), e]);
  }
  const out = new Set<string>();
  for (const [name, own] of byPod) if (checkPodWaitOf(own, null) === "node" || poolCantGrow(scaleWordOf(own, null))) out.add(name);
  return out;
}

/** The event a CSI provisioner records on a claim it could not make a volume for: a cloud quota's refusal, or a passing throttle (AFK-5153). */
const DISK_REFUSED_REASON = "ProvisioningFailed";
/** How long a refusal of a disk that isn't a quota's goes on before the start fails: a throttle passes, and the claim then binds. */
export const DISK_REFUSED_FOR_MS = 5 * 60_000;
/** A cloud's quota refusal of a volume, which no retry outlasts: Cinder's 413, Azure's QuotaExceeded, a limit on disks. */
const QUOTA_REFUSAL = /\b413\b|quota|limit ?exceeded/i;

/** The Secret, and cert-manager's Certificate, holding a host's certificate for the gateway. */
function gatewayCertName(host: string): string {
  return `gw-${certKey(host)}`.slice(0, 63).replace(/-+$/, "");
}

/** Distinct credential names the gateway's routes need and it doesn't hold, hosts left out: counted only beside a refusal (AFK-8614). */
function credentialsShort(short: GatewayPending[], refused: string | null): number | null {
  return refused ? new Set(short.flatMap((s) => (s.credential ? [s.credential] : []))).size : null;
}

/** Revocations dropped to fit their ConfigMap (AFK-8986), and the time at or before which their tokens are refused. */
type GatewayCut = { dropped: number; before: number };

/** The gateway's two ConfigMaps as rendered, with their sizes, for `writeGatewayFiles`. */
interface GatewayFiles {
  files: Record<string, string>;
  revokedFiles: Record<string, string>;
  size: ReturnType<typeof configSize>;
  revokedSize: ReturnType<typeof configSize>;
  cut: GatewayCut | null;
  labels: Record<string, string>;
}

/**
 * The credentials' ExternalSecret entries, from each client's own store (`stores`, by client id): one `data` entry
 * per credential, but a credential with a version (AFK-11195), which is its slot read once, its value and its
 * version together, so no write between two reads pairs a new version with the token before: the spec's `data`, and
 * its `dataFrom` where there is one. And the keys synced.
 */
export function credentialsSync(credentials: GatewayCredential[], stores: Map<string, string>) {
  const wanted = credentials.filter((c) => stores.has(c.client) && /^[A-Za-z0-9._-]{1,200}$/.test(c.key));
  const storeRef = (c: GatewayCredential) => ({ storeRef: { name: stores.get(c.client)!, kind: "SecretStore" } });
  const data = wanted.filter((c) => !c.version).map((c) => ({ secretKey: c.key, sourceRef: storeRef(c), remoteRef: { key: c.remoteKey, property: c.property } }));
  const dataFrom = wanted
    .filter((c) => c.version)
    .map((c) => ({
      sourceRef: storeRef(c),
      extract: { key: c.remoteKey },
      rewrite: [{ regexp: { source: `^${c.property}$`, target: c.key } }, { regexp: { source: "^version$", target: `${c.key}${VERSION_SUFFIX}` } }],
    }));
  return { entries: { data, ...(dataFrom.length > 0 ? { dataFrom } : {}) }, keys: wanted.map((c) => c.key) };
}

/** The credentials the Secret's `data` holds at another version than the orders', or none beside them (AFK-11195). */
export function staleCredentials(credentials: GatewayCredential[], data: Record<string, string>): Set<string> {
  const versionOf = (key: string) => Buffer.from(String(data[`${key}${VERSION_SUFFIX}`] ?? ""), "base64").toString("utf8");
  return new Set(credentials.filter((c) => c.version && c.key in data && versionOf(c.key) !== c.version).map((c) => c.key));
}

/**
 * Why each session's disk wasn't made, by its Sandbox's name (AFK-5153):
 * its claim (`disk-<Sandbox>`) still Pending, and the newest
 * `ProvisioningFailed` Warning on it since the claim was made. A quota's
 * refusal counts at once; any other only once refusals have gone on for
 * {@link DISK_REFUSED_FOR_MS}, since the provisioner retries a throttle and
 * the claim then binds.
 */
export function diskRefusals(events: Record<string, any>[], pending: Map<string, string>, now = Date.now()): Map<string, { message: string; at: number }> {
  const first = new Map<string, number>();
  const newest = new Map<string, { at: number; message: string; quota: boolean }>();
  for (const e of events) {
    if (e.type !== "Warning" || e.reason !== DISK_REFUSED_REASON || e.involvedObject?.kind !== "PersistentVolumeClaim") continue;
    const claim = String(e.involvedObject?.name ?? "");
    const made = pending.get(claim);
    if (!made) continue;
    const at = Date.parse(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ?? "");
    const from = Date.parse(e.firstTimestamp ?? e.eventTime ?? e.lastTimestamp ?? "");
    if (!Number.isFinite(at) || at < Date.parse(made)) continue;
    const message = String(e.message ?? "").replace(/\s+/g, " ").trim().slice(0, 300) || DISK_REFUSED_REASON;
    first.set(claim, Math.min(first.get(claim) ?? Infinity, Number.isFinite(from) && from >= Date.parse(made) ? from : at));
    if ((newest.get(claim)?.at ?? -Infinity) <= at) newest.set(claim, { at, message, quota: QUOTA_REFUSAL.test(message) });
  }
  const out = new Map<string, { message: string; at: number }>();
  for (const [claim, n] of newest) {
    if (!n.quota && now - first.get(claim)! < DISK_REFUSED_FOR_MS) continue;
    out.set(claim.replace(/^disk-/, ""), { message: n.message, at: n.at });
  }
  return out;
}

/** What a cell's session report gathers across its clients. */
interface SessionsHeld {
  sandboxes: CellSandboxReport[];
  warm: Map<string, { clientId: string; pool: string; ready: number; total: number }>;
  quotaPods: NonNullable<CellSessionReport["pods"]>;
}

/** What a client's session pods showed, read once a report for each of its Sandboxes. */
interface SandboxSeen {
  pods: ReturnType<typeof podPlaces>;
  scaling: Set<string> | null;
  refused: Map<string, { message: string; at: number }> | null;
  diskRefused: Map<string, { message: string; at: number }> | null;
  stuckPods: Map<string, ReturnType<typeof environmentTrouble>>;
}

/** Each live session Sandbox's session, by the Sandbox's name: none suspended or going. */
function sessionsOfSandboxes(held: Record<string, any>[]): Map<string, string> {
  const sessionOf = new Map<string, string>();
  for (const sb of held) {
    const session = liveSessionOf(sb);
    if (session) sessionOf.set(sb.metadata.name, session);
  }
  return sessionOf;
}

/** A named session Sandbox's session, where it is neither suspended nor going. */
function liveSessionOf(sb: Record<string, any>): string | null {
  const session = sb.metadata?.labels?.[SESSION_LABEL];
  if (!session || !sb.metadata?.name) return null;
  return sb.spec?.operatingMode !== "Suspended" && !sb.metadata?.deletionTimestamp ? session : null;
}

/** A session Sandbox with no pod, and not ready (AFK-4374), by its name, with when it was made. */
function podlessSandboxes(held: Record<string, any>[], sessionOf: Map<string, string>, pods: ReturnType<typeof podPlaces>): Map<string, string> {
  const podless = new Map<string, string>();
  for (const sb of held) {
    const name = String(sb.metadata?.name ?? "");
    if (!sb.metadata?.labels?.[SESSION_LABEL] || !sessionOf.has(name)) continue;
    if (sandboxReady(sb) || pods.has(name)) continue;
    podless.set(name, String(sb.metadata?.creationTimestamp ?? ""));
  }
  return podless;
}

/** A warm pod counted into its client's pool, ready or not. */
function countWarm(warm: SessionsHeld["warm"], clientId: string, pool: string, sb: Record<string, any>): void {
  const w = warm.get(`${clientId}/${pool}`) ?? { clientId, pool, ready: 0, total: 0 };
  w.total++;
  if (sandboxReady(sb)) w.ready++;
  warm.set(`${clientId}/${pool}`, w);
}

/** A session pod's wait, for a node or for room (AFK-2627), and a pod no node there could take (AFK-7391), its wait still `room` for a hub from before. */
function sandboxWait(name: string, place: { waiting?: boolean; nowhere?: boolean } | undefined, scaling: Set<string> | null) {
  const wait = podWait(name, scaling);
  return { ...(place?.waiting ? { waiting: wait } : {}), ...(place?.nowhere && wait === "room" ? { nowhere: true as const } : {}) };
}

/** What holds a session's pod up: its pod refused, its disk refused (which says more), or a pod stuck. */
function sandboxTrouble(name: string, seen: SandboxSeen) {
  const diskOf = seen.diskRefused?.get(name);
  const refusalOf = diskOf ? null : seen.refused?.get(name);
  const stuckOf = seen.stuckPods.get(name);
  return {
    ...(refusalOf ? { refused: refusalOf.message, refusedAt: refusalOf.at } : {}),
    ...(diskOf ? { refused: diskOf.message, refusedAt: diskOf.at, refusedDisk: true as const } : {}),
    ...(stuckOf ? { stuck: { container: stuckOf.container, reason: stuckOf.reason, message: stuckOf.message, since: stuckOf.since } } : {}),
  };
}

/** A Kubernetes-placed session pod's wait (AFK-2627): for a node, where the autoscaler is adding one for it or its pool can't grow (AFK-5797), else for room. Its pod is named as its Sandbox. */
export function podWait(pod: string, scaling: Set<string> | null): "node" | "room" {
  return scaling?.has(pod) ? "node" : "room";
}

/** The event agent-sandbox's controller records on a Sandbox whose pod it could not create: a quota's refusal, most often (AFK-4374). */
const POD_REFUSED_REASON = "SandboxPodCreateFailed";

/**
 * Why each Sandbox's pod was refused, by the Sandbox's name (AFK-4374): the
 * newest `SandboxPodCreateFailed` Warning on it since it was made, cut to a
 * line, with when (ms). An event from before the Sandbox was made is a past
 * one's of the same name; the hub reads one from before its start as past too.
 */
export function podRefusals(events: Record<string, any>[], madeAt: Map<string, string>): Map<string, { message: string; at: number }> {
  const newest = new Map<string, { at: number; message: string }>();
  for (const e of events) {
    if (e.type !== "Warning" || e.reason !== POD_REFUSED_REASON || e.involvedObject?.kind !== "Sandbox") continue;
    const name = String(e.involvedObject?.name ?? "");
    const made = madeAt.get(name);
    if (!made) continue;
    const at = Date.parse(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ?? "");
    if (!Number.isFinite(at) || at < Date.parse(made)) continue;
    const message = String(e.message ?? "").replace(/\s+/g, " ").trim().slice(0, 300) || POD_REFUSED_REASON;
    if ((newest.get(name)?.at ?? -Infinity) <= at) newest.set(name, { at, message });
  }
  return newest;
}

/** A Kubernetes quantity in bytes: `11Gi`, `1536Mi`, `512M`. */
export function bytesOf(q: string | number): number {
  if (typeof q === "number") return q;
  const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(q.trim());
  if (!m) throw new Error(`"${q}" is not a quantity`);
  const unit = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, K: 1e3, M: 1e6, G: 1e9, T: 1e12 }[m[2] ?? ""] ?? 1;
  return Math.round(Number(m[1]) * unit);
}

function sessionsConfig(
  v: { memory?: string; reserve?: string; storageClass?: string; disk?: string; local?: boolean; queueDepth?: number | string; learnedPercentile?: number | string; pods?: number | string } | null,
  pools: Config["pools"] = null,
  poolPods = 0,
): Config["sessions"] {
  if (!v || (!v.memory && !pools)) return null;
  // Sized by node (AFK-1292), its whole budget, and its clients' quota, is
  // every node its pools may have: `memory` gives way to it.
  const whole = (p: PoolNodes | null) => (p ? p.nodeBytes * p.mostNodes : 0);
  return {
    memoryBytes: pools ? whole(pools.burst) + whole(pools.steady) : bytesOf(v.memory!),
    reserveBytes: v.reserve ? bytesOf(v.reserve) : 0,
    storageClass: v.storageClass || "managed-csi",
    disk: v.disk || "16Gi",
    ...(v.local === true ? { local: true as const } : {}),
    ...countsOf(v),
    // Unset, the pod limit is the most pods the pools can run (AFK-7852), so
    // only a runaway in afk meets it; where the chart sizes no pool, the pods
    // its pools' nodes run, read with the cluster (`nodePods`, AFK-8992).
    ...(podsOf(v.pods) ? { pods: podsOf(v.pods)! } : poolPods > 0 ? { pods: Math.min(poolPods, SESSION_PODS_MAX) } : {}),
  };
}

/** The counts a cell's sessions values name, each only where it reads as one: its queue depth (AFK-2627) and its learned percentile (AFK-13695). */
function countsOf(v: { queueDepth?: number | string; learnedPercentile?: number | string }): { queueDepth?: number; learnedPercentile?: number } {
  const queueDepth = queueDepthOf(v.queueDepth);
  const learnedPercentile = learnedPercentileOf(v.learnedPercentile);
  return { ...(queueDepth ? { queueDepth } : {}), ...(learnedPercentile ? { learnedPercentile } : {}) };
}

/** How many gateway requests one log call ships, as the hub sizes what it takes from it (AFK-8997). */
const GATEWAY_LOG_BATCH = 500 satisfies typeof HUB_GATEWAY_LOG_BATCH;

/** The most a sessions pod limit may read, as the hub reads it (AFK-7852). */
const SESSION_PODS_MAX = 150_000 satisfies typeof HUB_SESSION_PODS_MAX;

/** A cell's sessions pod limit as its values give it (AFK-7831): a whole number from 1 to `SESSION_PODS_MAX`, else none. */
export function podsOf(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= SESSION_PODS_MAX ? n : null;
}

/** A cell's queue depth as its values give it (AFK-2627): a whole number from 1 to 100, else none. */
export function queueDepthOf(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}

/** The percentiles a cell may size its sessions at, as the hub reads them (AFK-13695). */
const LEARNED_PERCENTILE = { least: 50, most: 99 } as const satisfies typeof HUB_LEARNED_PERCENTILE;

/** A cell's learned percentile as its values give it (AFK-13695): a whole number in {@link LEARNED_PERCENTILE}'s bounds, else none. */
export function learnedPercentileOf(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= LEARNED_PERCENTILE.least && n <= LEARNED_PERCENTILE.most ? n : null;
}

/** A pool's nodes as the chart sizes them, `{ memory, most }`, or null where it doesn't. */
export function poolNodesOf(v: { memory?: string; most?: number | string } | null | undefined): PoolNodes | null {
  if (!v?.memory) return null;
  const mostNodes = Math.max(0, Math.floor(Number(v.most ?? 0)) || 0);
  return { nodeBytes: bytesOf(v.memory), mostNodes };
}

/**
 * The most pods a pool's nodes can run (AFK-7852): its most nodes times
 * `pods`, what each node's kubelet runs (`NODE_PODS` unset), 0 where the
 * chart doesn't size the pool. A pod past it can never run, so a sessions
 * quota at it is met only by a runaway making pods without end.
 */
export function poolPodsOf(v: { memory?: string; most?: number | string; pods?: number | string } | null | undefined): number {
  const nodes = poolNodesOf(v);
  if (!nodes) return 0;
  const each = Number(v?.pods);
  return nodes.mostNodes * (Number.isInteger(each) && each > 0 ? each : NODE_PODS);
}

/** The client pools' nodes, where the chart sizes `pool.node`; the steady pool's only beside it. */
function poolsConfig(env: Record<string, string | undefined>): Config["pools"] {
  const burst = poolNodesOf(json(env.CELL_POOL_NODE, null));
  if (!burst) return null;
  return { burst, steady: poolNodesOf(json(env.CELL_STEADY_NODE, null)) };
}

/** A pool the chart names, or null where it names neither a selector nor a toleration. */
/**
 * The environments' pool's room (AFK-4379), from its nodes, their CSINodes
 * and the claims in each environment namespace. A node's limit is the least
 * allocatable count among its CSI drivers that state one (on AKS, the Azure
 * disk driver; Azure Files states none). A disk attached to a node that no
 * listed claim's volume names is another cell's.
 */
export function envRoomOf(
  nodes: Record<string, any>[],
  csinodes: (Record<string, any> | null)[],
  claims: { namespace: Record<string, any>; claims: Record<string, any>[]; pods?: Record<string, any>[] }[],
  most: number | null,
): EnvRoomResult {
  const limits = csinodes
    .flatMap((c) => ((c?.spec?.drivers ?? []) as Record<string, any>[]).map((d) => d?.allocatable?.count))
    .filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0);
  const volumes = new Set(claims.flatMap((c) => c.claims.map((p) => p?.spec?.volumeName)).filter((v): v is string => typeof v === "string" && v.length > 0));
  const attached = nodes.flatMap((n) => ((n?.status?.volumesAttached ?? []) as { name?: string }[]).map((v) => String(v?.name ?? "")));
  const foreign = attached.filter((a) => a && ![...volumes].some((v) => a === v || a.endsWith(`/${v}`))).length;
  return {
    perNode: limits.length ? Math.min(...limits) : null,
    most,
    nodes: nodes.length,
    foreign,
    namespaces: claims
      .map((c) => ({
        product: String(c.namespace?.metadata?.labels?.[PRODUCT_LABEL] ?? ""),
        env: String(c.namespace?.metadata?.labels?.[ENVIRONMENT_LABEL] ?? ""),
        claims: c.claims.length,
        ...(c.pods ? { requests: c.pods.map(podRequests).reduce(addResources, NO_RESOURCES) } : {}),
        // When it was made (AFK-10922), so the hub can tell a copy left with no row from one just deploying.
        ...(typeof c.namespace?.metadata?.creationTimestamp === "string" ? { createdAt: c.namespace.metadata.creationTimestamp } : {}),
      }))
      .filter((n) => n.product && n.env),
  };
}

/** A Kubernetes CPU quantity in millicores: `250m`, `2`, `1.5`; 0 where it can't be read. */
export function cpuMillisOf(q: unknown): number {
  const m = /^(\d+(?:\.\d+)?)(m)?$/.exec(String(q ?? "").trim());
  return m ? Math.round(Number(m[1]) * (m[2] ? 1 : 1000)) : 0;
}

/** A quantity in bytes, 0 where there is none or it can't be read. */
function bytesOr0(q: unknown): number {
  try {
    return q === undefined || q === null ? 0 : bytesOf(String(q));
  } catch {
    return 0;
  }
}

const NO_RESOURCES: RoomResources = { cpuMillis: 0, memoryBytes: 0, diskBytes: 0 };

/** Two pods' or nodes' resources added together. */
export function addResources(a: RoomResources, b: RoomResources): RoomResources {
  return { cpuMillis: a.cpuMillis + b.cpuMillis, memoryBytes: a.memoryBytes + b.memoryBytes, diskBytes: a.diskBytes + b.diskBytes };
}

/**
 * What a pod asks of its node, as the scheduler counts it (AFK-8179): for
 * each resource, its containers' requests together, or its largest init
 * container's where that is more. A pod that has finished asks nothing.
 */
export function podRequests(pod: Record<string, any>): RoomResources {
  if (pod?.status?.phase === "Succeeded" || pod?.status?.phase === "Failed") return NO_RESOURCES;
  const of = (c: Record<string, any>): RoomResources => {
    const r = c?.resources?.requests ?? {};
    return { cpuMillis: cpuMillisOf(r.cpu), memoryBytes: bytesOr0(r.memory), diskBytes: bytesOr0(r["ephemeral-storage"]) };
  };
  const sum = ((pod?.spec?.containers ?? []) as Record<string, any>[]).map(of).reduce(addResources, NO_RESOURCES);
  const inits = ((pod?.spec?.initContainers ?? []) as Record<string, any>[]).map(of);
  return {
    cpuMillis: Math.max(sum.cpuMillis, ...inits.map((i) => i.cpuMillis)),
    memoryBytes: Math.max(sum.memoryBytes, ...inits.map((i) => i.memoryBytes)),
    diskBytes: Math.max(sum.diskBytes, ...inits.map((i) => i.diskBytes)),
  };
}

/**
 * The environments pool's room by request (AFK-8179): the least each of its
 * nodes gives, and the requests of `others` and `checks`, the pods outside the
 * environment namespaces that run on one of its nodes or wait for one. Those
 * of `checks`, the cell's checks namespaces' pods (a journey's replay, a
 * staging round's check), are also `replaying` (AFK-9160), which the hub
 * takes from the replay it holds back.
 */
export function envRequestsOf(nodes: Record<string, any>[], others: Record<string, any>[], pool: Placement, replays: boolean, checks: Record<string, any>[] = []): EnvRoomRequests {
  const given = nodes.map((n) => n?.status?.allocatable ?? {});
  const node = given.length
    ? {
        cpuMillis: Math.min(...given.map((a) => cpuMillisOf(a.cpu))),
        memoryBytes: Math.min(...given.map((a) => bytesOr0(a.memory))),
        diskBytes: Math.min(...given.map((a) => bytesOr0(a["ephemeral-storage"]))),
      }
    : null;
  const names = new Set(nodes.map((n) => String(n?.metadata?.name ?? "")));
  // One waiting for a node counts where it asks for the pool's own, as a replay placed there does.
  const selector = Object.entries({ ...pool.nodeSelector, ...(pool.toleration ? { [pool.toleration.key]: pool.toleration.value } : {}) });
  const waits = (p: Record<string, any>) => selector.length > 0 && selector.every(([k, v]) => p?.spec?.nodeSelector?.[k] === v);
  const onPool = (p: Record<string, any>) => (p?.spec?.nodeName ? names.has(String(p.spec.nodeName)) : waits(p));
  const sum = (pods: Record<string, any>[]) => pods.filter(onPool).map(podRequests).reduce(addResources, NO_RESOURCES);
  const replaying = sum(checks);
  return { node, others: addResources(sum(others), replaying), replays, replaying };
}

function placementOf(nodeSelector: Record<string, string> | null, toleration: Placement["toleration"]): Placement | null {
  const selector = nodeSelector && typeof nodeSelector === "object" ? nodeSelector : {};
  const t = toleration?.key ? { key: String(toleration.key), value: String(toleration.value ?? ""), ...(toleration.spot ? { spot: true } : {}) } : null;
  if (!t && Object.keys(selector).length === 0) return null;
  return { nodeSelector: selector, toleration: t };
}

/** The chart's `checks.pool`, `{ key, value, arch }`: null where it names none, or names no architecture to pin its pods to. */
function checksPoolOf(given: { key?: unknown; value?: unknown; arch?: unknown; spot?: unknown } | null): ChecksPool | null {
  const p = placementOf({}, given as Placement["toleration"]);
  const arch = typeof given?.arch === "string" ? given.arch.trim() : "";
  return p?.toleration && /^[a-z0-9]+$/.test(arch) ? { nodeSelector: p.nodeSelector, toleration: p.toleration, arch } : null;
}

/** The chart's `registries` (AFK-2149): its CodeArtifact domain where it names one whole, else null. The hub holds each part to its shape. */
function registriesOf(given: { codeartifact?: Record<string, unknown> } | null): CellRegistries | null {
  const ca = given?.codeartifact;
  const parts = ["domain", "owner", "region", "npm", "pypi", "assets"] as const;
  if (!ca || !parts.every((k) => typeof ca[k] === "string" && (ca[k] as string).trim())) return null;
  const [domain, owner, region, npm, pypi, assets] = parts.map((k) => (ca[k] as string).trim());
  return { codeartifact: { domain, owner, region, npm, pypi, assets } };
}

/** The chart's `pool.next`, `{ arch }`: null where it names none, or no architecture a toolchain is built for. */
function poolNextOf(given: { arch?: unknown } | null): { arch: string } | null {
  const arch = archNamed(given);
  return arch ? { arch } : null;
}

/** The architecture a chart value names (`pool.next`, `environments.pool`): amd64 or arm64, else null. */
function archNamed(given: { arch?: unknown } | null): string | null {
  const arch = typeof given?.arch === "string" ? given.arch.trim() : "";
  return arch === "amd64" || arch === "arm64" ? arch : null;
}

type Env = Record<string, string | undefined>;

/** A chart variable the chart always sets, trimmed: an error where it is missing or blank. */
function needOf(env: Env): (k: string) => string {
  return (k) => {
    const v = env[k]?.trim();
    if (!v) throw new Error(`${k} is not set: the chart sets it`);
    return v;
  };
}

/** A chart variable trimmed, or `fallback` where it is missing or blank. */
function trimmedOr<T>(env: Env, k: string, fallback: T): string | T {
  return env[k]?.trim() || fallback;
}

/** A size the chart may set (`CELL_KEEP_MOST`, `CELL_GATEWAY_MEMORY`), in bytes, or `fallback` where it sets none. */
function bytesOr(env: Env, k: string, fallback: number): number {
  const v = env[k];
  return v?.trim() ? bytesOf(v) : fallback;
}

/** `CELL_ENV_MOST`: the most environments the cell runs, a whole number, or null where it names none. */
function environmentsMostOf(env: Env): number | null {
  const most = Number(env.CELL_ENV_MOST ?? "");
  return most > 0 ? Math.floor(most) : null;
}

/** The environments a cell runs (`CELL_ENV_*`): null where the chart names no domain for them. */
function environmentsOf(env: Env, need: (k: string) => string): Config["environments"] {
  const domain = env.CELL_ENV_DOMAIN?.trim();
  if (!domain) return null;
  return {
    domain,
    ingress: env.CELL_ENV_INGRESS === "nginx" ? "nginx" : "gateway",
    gateway: json(env.CELL_ENV_GATEWAY, null),
    ingressPods: json(env.CELL_ENV_INGRESS_PODS, null),
    deployerRole: trimmedOr(env, "CELL_DEPLOYER_ROLE", `afk-cell-${need("CELL_NAME")}-deployer`),
    vclusterRole: trimmedOr(env, "CELL_VCLUSTER_ROLE", `afk-cell-${need("CELL_NAME")}-vcluster`),
    apiRole: trimmedOr(env, "CELL_ENVIRONMENT_API_ROLE", `afk-cell-${need("CELL_NAME")}-environment-api`),
    vcluster: { repo: trimmedOr(env, "CELL_VCLUSTER_REPO", "https://charts.loft.sh"), version: trimmedOr(env, "CELL_VCLUSTER_VERSION", "0.37.8") },
  };
}

/** `CELL_GATEWAY_UPSTREAM*`: the proxy the gateway sends through, null where it names no host and port. */
function gatewayUpstreamOf(env: Env): Config["gatewayUpstream"] {
  const address = env.CELL_GATEWAY_UPSTREAM?.trim() ?? "";
  if (!/^[A-Za-z0-9.:[\]-]+:\d+$/.test(address)) return null;
  return {
    address,
    token: env.CELL_GATEWAY_UPSTREAM_TOKEN !== "0",
    noProxy: (env.CELL_GATEWAY_UPSTREAM_NO_PROXY ?? "").split(",").map((h) => h.trim()).filter(Boolean),
  };
}

/** The cell's sessions, from `CELL_SESSIONS`, with the pods its pools' nodes hold where it has pools. */
function sessionsOf(env: Env): Config["sessions"] {
  const pools = poolsConfig(env);
  return sessionsConfig(json(env.CELL_SESSIONS, null), pools, pools ? poolPodsOf(json(env.CELL_POOL_NODE, null)) + poolPodsOf(json(env.CELL_STEADY_NODE, null)) : 0);
}

/** Who the cell is and the hub it joins, from the chart's variables. */
function identityConfig(env: Env, need: (k: string) => string) {
  return {
    cell: need("CELL_NAME"),
    displayName: trimmedOr(env, "CELL_DISPLAY_NAME", "") || need("CELL_NAME"),
    namespace: need("CELL_NAMESPACE"),
    release: trimmedOr(env, "CELL_RELEASE", "afk-cell"),
    machines: need("HUB_MACHINES"),
    join: need("HUB_JOIN"),
    zotHost: need("CELL_ZOT_HOST"),
    zotReaders: env.CELL_ZOT_READERS === "1",
    serviceHost: trimmedOr(env, "CELL_SERVICE_HOST", "") || `afk-cell-agent.${need("CELL_NAMESPACE")}.svc`,
    clientRole: need("CELL_CLIENT_ROLE"),
  };
}

/** The cluster the cell runs in, and what its clients may use of it. */
function clusterConfig(env: Env) {
  return {
    provider: env.CELL_PROVIDER ?? "",
    cluster: env.CELL_CLUSTER ?? "",
    poolType: env.CELL_POOL_TYPE ?? "",
    sessionBudget: Number(env.CELL_SESSION_BUDGET ?? "0") || 0,
    chartVersion: env.CELL_CHART_VERSION ?? "",
    quota: json(env.CELL_CLIENT_QUOTA, {}),
    quotas: json(env.CELL_CLIENT_QUOTAS, {}),
    ...(env.CELL_CLIENT_LIMITS ? { limits: json(env.CELL_CLIENT_LIMITS, CLIENT_LIMITS) } : {}),
  };
}

/** Where the cell places its pods, and the images and keeps it runs them with. */
function placementConfig(env: Env) {
  return {
    nodeSelector: json(env.CELL_NODE_SELECTOR, {}),
    toleration: json(env.CELL_TOLERATION, null),
    steady: placementOf(json(env.CELL_STEADY_NODE_SELECTOR, {}), json(env.CELL_STEADY_TOLERATION, null)),
    environmentsPool: placementOf({}, json(env.CELL_ENV_POOL, null)),
    environmentsMost: environmentsMostOf(env),
    environmentsArch: archNamed(json(env.CELL_ENV_POOL, null)),
    checksPool: checksPoolOf(json(env.CELL_CHECKS_POOL, null)),
    poolNext: poolNextOf(json(env.CELL_POOL_NEXT, null)),
    denyCidrs: json(env.CELL_DENY_CIDRS, []),
    apiServerCidrs: json(env.CELL_API_SERVER_CIDRS, []),
    nodeFence: env.CELL_NODE_FENCE === "calico",
    doorPods: json(env.CELL_DOOR_PODS, null),
    oras: env.CELL_ORAS_IMAGE ?? "ghcr.io/oras-project/oras:v1.3.0",
    buildctlImage: trimmedOr(env, "CELL_BUILDCTL_IMAGE", "docker.io/moby/buildkit:v0.35.2-rootless@sha256:0d706fe3ed5604c894881c3c2b15a15f786f90520c3e40d3954b93c03db52585"),
    nodeImage: trimmedOr(env, "CELL_NODE_IMAGE", "node:24-alpine"),
    keepDir: trimmedOr(env, "CELL_KEEP_DIR", ""),
    keepBytes: Number(env.CELL_KEEP_BYTES ?? "") || null,
    keepMost: bytesOr(env, "CELL_KEEP_MOST", KEEP_MAX_BYTES),
    mirrors: json(env.CELL_MIRRORS, DEFAULT_MIRRORS),
    registries: registriesOf(json(env.CELL_REGISTRIES, null)),
  };
}

/** The services beside the agent: sessions, environments, BuildKit, the gateway and the vaults. */
function servicesConfig(env: Env, need: (k: string) => string) {
  return {
    wildcardSecret: trimmedOr(env, "CELL_WILDCARD_SECRET", ""),
    wildcardRestart: json(env.CELL_WILDCARD_RESTART, []),
    sessions: sessionsOf(env),
    pools: poolsConfig(env),
    environments: environmentsOf(env, need),
    buildkit: trimmedOr(env, "CELL_BUILDKIT", "") || `tcp://buildkit.${need("CELL_NAMESPACE")}.svc:1234`,
    fencedBuildkit: !!env.CELL_BUILDKIT_FENCED?.trim(),
    gateway: env.CELL_GATEWAY === "1" ? { host: `afk-gateway.${need("CELL_NAMESPACE")}.svc.cluster.local` } : null,
    sandbox: sandboxOf(env),
    evals: evalsOf(env),
    releaseKey: trimmedOr(env, "CELL_RELEASE_KEY", null),
    openbao: env.CELL_OPENBAO !== "0",
    certManager: env.CELL_CERT_MANAGER !== "0",
    insideEnvironment: env.CELL_INSIDE_ENVIRONMENT === "1",
    gatewayUpstream: gatewayUpstreamOf(env),
    egressAuth: trimmedOr(env, "AFK_EGRESS_AUTH", null),
    gatewayMemory: bytesOr(env, "CELL_GATEWAY_MEMORY", GATEWAY_MEMORY_DEFAULT),
    upstreamCa: trimmedOr(env, "CELL_GATEWAY_UPSTREAM_CA", null),
  };
}

export function readConfig(env: Env = process.env): Config {
  const need = needOf(env);
  return { ...identityConfig(env, need), ...clusterConfig(env), ...placementConfig(env), ...servicesConfig(env, need) };
}

/**
 * buildctl's own environment as the agent runs it: the Zot's credentials,
 * and the installation's proxy (AFK-3799). BuildKit asks its client for each
 * registry's token, so buildctl fetches them itself from the realm a
 * registry names, and behind a proxy that is the only way out. The
 * agent's own process never takes the proxy: its kubectl reaches the kube
 * API by address, which no proxy list names. `ca`, the bundle
 * {@link writeBuildctlCa} wrote where the cell trusts an upstream CA, is its
 * `SSL_CERT_FILE` (AFK-11032); Go still reads `SSL_CERT_DIR` beside it, so
 * the hub's CA stays trusted.
 */
export function buildctlEnv(up: Config["gatewayUpstream"], ca: string | null = null): Record<string, string> {
  return { DOCKER_CONFIG: "/etc/zot-builder", ...upstreamFetchEnv(up, ca) };
}

/**
 * What a fetch the agent's own process sends past the cell takes: the
 * installation's proxy, and `ca`, the bundle {@link writeBuildctlCa} wrote,
 * as `SSL_CERT_FILE`, as {@link buildctlEnv} gives buildctl. The vcluster
 * chart's pull takes it too (AFK-11106). Empty where the cell sets neither.
 */
export function upstreamFetchEnv(up: Config["gatewayUpstream"], ca: string | null = null): Record<string, string> {
  return { ...upstreamBuildArgs(up), ...(ca ? { SSL_CERT_FILE: ca } : {}) };
}

/**
 * The agent's buildctl bundle (AFK-11032): the image's system bundle, the
 * first of `bundles` found, then the CA what lies beyond the gateway
 * re-signs TLS with, written to `file`, as a delivery build's `tree` writes
 * its own. Null, and nothing written, where the cell trusts no upstream CA.
 */
export function writeBuildctlCa(ca: string | null, file: string, bundles: readonly string[] = SYSTEM_BUNDLES): string | null {
  if (!ca) return null;
  const system = bundles.find((f) => existsSync(f));
  const roots = system ? readFileSync(system, "utf8") : "";
  writeFileSync(file, `${roots}${roots && !roots.endsWith("\n") ? "\n" : ""}${ca}\n`, { mode: 0o644 });
  return file;
}

/** A delivery's images with the installation's proxy among their build args, where the target's own args name none. */
export function withUpstreamArgs(args: DeliveryBuildArgs, up: Config["gatewayUpstream"]): DeliveryBuildArgs {
  const proxy = upstreamBuildArgs(up);
  if (Object.keys(proxy).length === 0) return args;
  return { ...args, images: args.images.map((i) => ({ ...i, args: { ...proxy, ...(i.args ?? {}) } })) };
}

/**
 * buildctl's argv for one image built from an unpacked tree in `dir`
 * ({@link Agent.buildctl}), writing BuildKit's metadata to `meta`. A fenced
 * run's steps take `opts.steps`, the step forwarder's proxy with the build's
 * step credential (AFK-10183), never the run's token, which is refused here;
 * an unfenced one's the installation's.
 */
export function buildctlArgv(
  dir: string,
  image: { name: string; dockerfile: string; context: string; target: string | null; args: Record<string, string> },
  ref: string,
  way: WayOut,
  meta: string,
  upstream: Config["gatewayUpstream"],
  opts: { contexts?: Record<string, string>; platforms?: string[]; attest?: boolean; steps?: Record<string, string> } = {},
): string[] {
  if (!way.buildkit) throw new Error("that run builds nothing, so it addresses no BuildKit");
  if (way.fenced && way.gateway && !opts.steps) throw new Error("a fenced build's steps go through the step forwarder, so they need its proxy");
  const steps = way.fenced ? (opts.steps ?? {}) : upstreamBuildArgs(upstream);
  if (Object.values(steps).some((v) => /afkgw[12]\./.test(v))) throw new Error("a build's steps are never handed a gateway token");
  const inside = (p: string) => {
    const full = path.resolve(dir, p);
    if (full !== dir && !full.startsWith(dir + path.sep)) throw new Error(`${p} is outside the tree`);
    return full;
  };
  const platforms = (opts.platforms ?? []).filter((p) => /^linux\/(amd64|arm64)$/.test(p));
  return [
    "--addr", way.buildkit.addr,
    "build", "--frontend", "dockerfile.v0",
    "--local", `context=${inside(image.context)}`,
    "--local", `dockerfile=${inside(path.dirname(image.dockerfile))}`,
    "--opt", `filename=${path.basename(image.dockerfile)}`,
    ...(image.target ? ["--opt", `target=${image.target}`] : []),
    ...(platforms.length > 0 ? ["--opt", `platform=${platforms.join(",")}`] : []),
    ...Object.entries(image.args ?? {}).flatMap(([k, v]) => ["--opt", `build-arg:${k}=${v}`]),
    // The run's proxy, as BuildKit's predefined args, kept out of the cache key and the history (AFK-1457):
    // the step forwarder's where it is fenced (AFK-10183), else the installation's own (AFK-3816).
    ...Object.entries(steps)
      .filter(([k]) => /^(https?_proxy|no_proxy)$/i.test(k))
      .flatMap(([k, v]) => ["--opt", `build-arg:${k}=${v}`]),
    ...Object.entries(opts.contexts ?? {}).flatMap(([k, v]) => ["--opt", `context:${k}=${v}`]),
    // A release's SBOM and SLSA provenance, in its own index, under the signature over it (AFK-1874).
    ...(opts.attest ? ["--opt", `attest:sbom=generator=${SBOM_SCANNER}`, "--opt", "attest:provenance=mode=max,version=v1"] : []),
    "--output", `type=image,name=${ref},push=true,oci-mediatypes=true`,
    "--metadata-file", meta,
  ];
}

// ---------------------------------------------------------------------------
// A certificate request, written by hand: Node signs, but has no CSR writer.

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len =
    n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
}

const OID_CN = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
const OID_ECDSA_SHA256 = Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]);

/** A PKCS#10 request for `CN=<cn>`, signed with this P-256 key. */
export function certificateRequest(key: KeyObject, cn: string): string {
  const spki = createPublicKey(key).export({ type: "spki", format: "der" });
  const name = der(0x30, der(0x31, der(0x30, OID_CN, der(0x0c, Buffer.from(cn, "utf8")))));
  const info = der(0x30, Buffer.from([0x02, 0x01, 0x00]), name, spki, Buffer.from([0xa0, 0x00]));
  const signature = createSign("SHA256").update(info).sign(key);
  const csr = der(0x30, info, der(0x30, OID_ECDSA_SHA256), der(0x03, Buffer.from([0x00]), signature));
  const b64 = csr.toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN CERTIFICATE REQUEST-----\n${b64}${b64.endsWith("\n") ? "" : "\n"}-----END CERTIFICATE REQUEST-----\n`;
}

/**
 * When a certificate is renewed: once a third of its life is left. The Mac
 * agent keeps the same rule as a copy (AFK-1931), since it may only take
 * afk's types, and each agent's test holds its copy to `cells/door.fixture.ts`.
 */
export function renewDue(validFrom: string, validTo: string, now = Date.now()): "ok" | "renew" | "lapsed" {
  const from = Date.parse(validFrom);
  const to = Date.parse(validTo);
  if (now >= to) return "lapsed";
  return now >= to - (to - from) / 3 ? "renew" : "ok";
}

export function newKey(): KeyObject {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
}

// ---------------------------------------------------------------------------
// The cell's own Kubernetes API, as the agent's service account.

export interface Kube {
  get(path: string): Promise<Record<string, any> | null>;
  apply(path: string, body: Record<string, any>): Promise<Record<string, any>>;
  create(path: string, body: Record<string, any>): Promise<Record<string, any>>;
  /** A merge patch; `strategic` merges a pod's containers by name, as a resize in place needs (AFK-2628). */
  patch(path: string, body: Record<string, any>, type?: "strategic"): Promise<Record<string, any>>;
  remove(path: string): Promise<void>;
  list(path: string): Promise<Record<string, any>[]>;
  /** A plain-text read: a pod's log. Empty where there is none. */
  text(path: string): Promise<string>;
  /**
   * A watch (AFK-2624): each event's type and object as the API streams it,
   * until the API ends the stream or it fails. Absent from a fake that has none.
   */
  watch?(path: string, onEvent: (type: string, object: Record<string, any>) => void): Promise<void>;
}

const SA = "/var/run/secrets/kubernetes.io/serviceaccount";

export function inClusterKube(): Kube {
  return kubeAt({
    host: process.env.KUBERNETES_SERVICE_HOST!,
    port: process.env.KUBERNETES_SERVICE_PORT ?? "443",
    ca: readFileSync(`${SA}/ca.crt`),
    // Read at each call, since the kubelet rotates it.
    token: () => readFileSync(`${SA}/token`, "utf8").trim(),
  });
}

/**
 * How kubeAt tries a call again (AFK-8158). At most `most` tries, so four
 * waits of at most `longestMs` keep a call that meets 429s under the 60 s
 * after which the hub counts a cell offline (ONLINE_MS in
 * src/lib/cells/coordinator.ts). A 429 waits its Retry-After, held between
 * `fewestMs`, the 1 s a watch cache that is initializing asks for, and
 * `longestMs`; a read waits `fewestMs` after a request error. `timeoutMs` is
 * one try's. Past the bound the call throws the last answer, so a read that
 * times out on every try ends after about 154 s. The tests set them short.
 */
export interface KubeTries {
  most?: number;
  fewestMs?: number;
  longestMs?: number;
  timeoutMs?: number;
}

const KUBE_TRIES = { most: 5, fewestMs: 1_000, longestMs: 10_000, timeoutMs: 30_000 };

/**
 * The client at an API server named by address, CA and token: the cluster's
 * own in a pod, or the real kube-apiserver its tests start (AFK-7448).
 */
export function kubeAt(server: { host: string; port: string; ca: Buffer | string; token: () => string }, tries: KubeTries = {}): Kube {
  const { host, port, ca } = server;
  const { most = KUBE_TRIES.most, fewestMs = KUBE_TRIES.fewestMs, longestMs = KUBE_TRIES.longestMs, timeoutMs = KUBE_TRIES.timeoutMs } = tries;
  const once = (method: string, p: string, body?: unknown, contentType = "application/json") =>
    new Promise<{ status: number; json: any; text: string; retryAfter?: string }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = httpsRequest(
        {
          host,
          port,
          path: p,
          method,
          ca,
          timeout: timeoutMs,
          headers: {
            authorization: `Bearer ${server.token()}`,
            accept: "application/json",
            ...(data ? { "content-type": contentType, "content-length": Buffer.byteLength(data) } : {}),
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          // An answer cut off after its headers: without this, nothing settles it.
          res.on("error", reject);
          res.on("data", (c: string) => (text += c));
          res.on("end", () => {
            let parsed: any = null;
            try {
              parsed = text ? JSON.parse(text) : null;
            } catch {
              // Not JSON: a pod's log, or an error page.
              parsed = { message: text.slice(-4000) };
            }
            const retryAfter = res.headers["retry-after"];
            resolve({ status: res.statusCode ?? 0, json: parsed, text, retryAfter: Array.isArray(retryAfter) ? retryAfter[0] : retryAfter });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error(`the cluster's API did not answer ${method} ${p}`)));
      req.on("error", reject);
      if (data) req.write(data);
      req.end();
    });
  // A 429 applies nothing, so any call tries again after one, as client-go
  // does; a read also after a request error or its timeout, which a write
  // can't, since it may have been applied (AFK-8158), but for a connection
  // refused (AFK-8597).
  const call = async (method: string, p: string, body?: unknown, contentType?: string) => {
    for (let tried = 1; ; tried++) {
      const r = await once(method, p, body, contentType).catch((e: Error & { code?: string }) => {
        // A refused connection sent nothing, so a write is tried again after one too (AFK-8597).
        if ((method !== "GET" && e.code !== "ECONNREFUSED") || tried >= most) throw tried > 1 ? new Error(`${e.message} (tried ${tried} times)`) : e;
        return null;
      });
      if (r && (r.status !== 429 || tried >= most)) return { ...r, tried };
      const after = r ? Number(r.retryAfter) * 1000 : fewestMs;
      await sleep(Math.min(longestMs, Math.max(fewestMs, Number.isFinite(after) ? after : fewestMs)));
    }
  };
  const ok = (what: string, r: { status: number; json: any; tried: number }) => {
    if (r.status >= 300) throw new Error(`${what}: ${r.status} ${r.json?.message ?? ""}`.trim() + (r.tried > 1 ? ` (tried ${r.tried} times)` : ""));
    return r.json ?? {};
  };
  return {
    async get(p) {
      const r = await call("GET", p);
      return r.status === 404 ? null : ok(`GET ${p}`, r);
    },
    async apply(p, body) {
      return ok(`apply ${p}`, await call("PATCH", `${p}?fieldManager=afk-cell-agent&force=true`, body, "application/apply-patch+yaml"));
    },
    async create(p, body) {
      return ok(`POST ${p}`, await call("POST", p, body));
    },
    async patch(p, body, type) {
      return ok(`PATCH ${p}`, await call("PATCH", p, body, type === "strategic" ? "application/strategic-merge-patch+json" : "application/merge-patch+json"));
    },
    async remove(p) {
      const r = await call("DELETE", p);
      if (r.status !== 404) ok(`DELETE ${p}`, r);
    },
    async list(p) {
      return (ok(`GET ${p}`, await call("GET", p)).items ?? []) as Record<string, any>[];
    },
    async text(p) {
      const r = await call("GET", p);
      if (r.status === 404) return "";
      ok(`GET ${p}`, r);
      return r.text;
    },
    watch(p, onEvent) {
      return new Promise<void>((resolve, reject) => {
        const req = httpsRequest(
          { host, port, path: p, method: "GET", ca, timeout: WATCH_IDLE_MS, headers: { authorization: `Bearer ${server.token()}`, accept: "application/json" } },
          (res) => {
            if ((res.statusCode ?? 0) >= 300) {
              res.resume();
              return reject(new Error(`watch ${p}: ${res.statusCode}`));
            }
            let held = "";
            res.setEncoding("utf8");
            res.on("data", (c: string) => {
              held += c;
              for (let nl = held.indexOf("\n"); nl >= 0; nl = held.indexOf("\n")) {
                const line = held.slice(0, nl).trim();
                held = held.slice(nl + 1);
                if (!line) continue;
                try {
                  const e = JSON.parse(line) as { type?: string; object?: Record<string, any> };
                  if (e.type && e.object) onEvent(e.type, e.object);
                } catch {
                  // A line this can't read is skipped; the next list catches up.
                }
              }
            });
            res.on("end", () => resolve());
            res.on("error", reject);
          },
        );
        req.on("timeout", () => req.destroy(new Error(`the cluster's API went quiet on watch ${p}`)));
        req.on("error", reject);
        req.end();
      });
    },
  };
}

/** How long a watch may go without a byte before it is made again: past the API's own `timeoutSeconds`. */
const WATCH_IDLE_MS = 330_000;

// ---------------------------------------------------------------------------
// The agent.

interface Identity {
  cellId: string;
  token: string;
  key: string;
  certificate: string;
}

const IDENTITY = "afk-cell-identity";
const JOIN = "afk-cell-join";
const POLL_TIMEOUT_MS = 40_000;
/** How often a running check's output goes to the hub, at most (AFK-2288). */
const CHECK_PROGRESS_MS = Number(process.env.CELL_CHECK_PROGRESS_MS ?? 5_000);

/** How a click op run's pod ended, by its phase, or null while it runs (AFK-10223). */
function podEnding(pod: Record<string, any>): ClickOpRunResult["ended"] | null {
  const phase = pod.status?.phase;
  if (phase !== "Succeeded" && phase !== "Failed") return null;
  if (pod.status?.reason === "DeadlineExceeded") return "deadline";
  return phase === "Succeeded" ? "succeeded" : "failed";
}
/** How often a check's pod is read while it runs. */
const CHECK_POLL_MS = Number(process.env.CELL_CHECK_POLL_MS ?? 3_000);
/**
 * How long a check's pod waits for a node of the check pods' own pool
 * before it runs on the cell's pool instead (AFK-4739): a node from zero
 * took about 1 min 45 s with its pulls when it was set (5 Nov 2026), and
 * check pods took 25 s at the median from being made to running their
 * command, pulls and any node's coming up included, and 3.6 minutes at the
 * 95th percentile (19,184 pods, check_runs.before_ms, 2 to 23 Nov 2026). So
 * a pod still unscheduled at 5 minutes is the autoscaler failing, on quota
 * or Azure's capacity, not a slow start. Settable, as
 * `CELL_CHECKS_POOL_WAIT_MS`, and longer than {@link CHECK_ROOM_GRACE_MS}.
 */
export const CHECKS_POOL_WAIT_MS = Number(process.env.CELL_CHECKS_POOL_WAIT_MS ?? 5 * 60_000);
/**
 * How long a check pod no node has taken waits with no word from the
 * cluster's autoscaler before the hub hears it waits for room (AFK-4435):
 * the autoscaler reads a Pending pod once a scan, every ten seconds by its
 * `--scan-interval` default, a bound afk doesn't set, so 30 s is three
 * scans. A pod on the cell's own pool where its sessions' room is fixed
 * waits none of it, since no autoscaler sizes that pool (AFK-14853).
 * Settable, as `CELL_CHECK_ROOM_GRACE_MS`.
 */
export const CHECK_ROOM_GRACE_MS = Number(process.env.CELL_CHECK_ROOM_GRACE_MS ?? 30_000);
/** How long a passed hand-back check's files have to reach the agent (AFK-2585). */
const HAND_BACK_WAIT_MS = Number(process.env.CELL_HAND_BACK_WAIT_MS ?? 60_000);
/** How long a recording already on its way to the hub may take to arrive (AFK-3519): tens of MiB, streamed. */
const RECORDING_WAIT_MS = Number(process.env.CELL_RECORDING_WAIT_MS ?? 10 * 60_000);
/** How long a check's pod may run on past its check while `keep-out` sends what it keeps (AFK-4127): an archive of up to 8 GiB. */
const KEEP_OUT_WAIT_MS = Number(process.env.CELL_KEEP_OUT_WAIT_MS ?? 10 * 60_000);
/**
 * How long a check pod's logs are read again where a read fails on the way
 * to its kubelet (AFK-8597), from the first such failure, for all the pod's
 * reads at once: the API server's call to a kubelet answers EOF throughout
 * one of OVH's Konnectivity episodes, which in a cell on OVH have run 9
 * to 11 minutes (AFK-8516's, 08:04 to 08:15 UTC on 19 Nov 2026, the longest
 * read). The hub's wait on a check's answer outlasts it (`CHECK_LOG_READ_MS`
 * in src/lib/check-place/cell.ts, which check-log-bound.test.ts holds to it).
 */
export const CHECK_LOG_READ_DEFAULT_MS = 15 * 60_000;
const CHECK_LOG_READ_MS = Number(process.env.CELL_CHECK_LOG_READ_MS ?? CHECK_LOG_READ_DEFAULT_MS);
/** The first gap before a check pod's log is read again, doubling to four times it (AFK-8597). */
const CHECK_LOG_GAP_MS = Number(process.env.CELL_CHECK_LOG_GAP_MS ?? 15_000);
/** How often the node fence's set is read against the nodes (AFK-6291). */
const NODE_FENCE_MS = Number(process.env.CELL_NODE_FENCE_MS ?? 10_000);

/** How long an ended check's answer is kept for a hub that restarted and asks again (AFK-4042). */
const ANSWER_KEEP_MS = 30 * 60_000;
/** The agent's memory limit where its pod doesn't say: the chart's (`deploy/cell/chart/templates/agent.yaml`). */
const AGENT_MEMORY_DEFAULT = 1024 ** 3;
/**
 * At most this many bytes of ended checks' answers are kept (AFK-4042): one
 * can be as large as the 16 MiB report body the hub reads it in, its
 * hand-back and packed report inside it (AFK-8992), and a kill at the
 * agent's memory limit loses every check it watches. So they hold a tenth of
 * that limit, as its pod reads it (`CELL_AGENT_MEMORY`, AFK-8998): about six
 * of the largest at the chart's 1Gi. An answer the bound drops is recorded
 * lost with why (`lose`), so a hub that asks again after a restart is told.
 */
export const answerKeepBytes = (agentMemory: number | null): number => Math.floor((agentMemory && agentMemory > 0 ? agentMemory : AGENT_MEMORY_DEFAULT) / 10);
/** What this agent keeps, from its own limit. */
const ANSWER_KEEP_BYTES = answerKeepBytes(Number(process.env.CELL_AGENT_MEMORY) || null);
/** How long the agent remembers that it made a check's pod, answer or none, so an adopt tells an ended run from one never started (AFK-4042). */
const RAN_KEEP_MS = 12 * 3600_000;

/** How long a built release is answered from memory to a hub that asks again (AFK-5290). */
export const RELEASE_KEEP_MS = 60 * 60_000;

/** A release build this agent runs or ran: what it answers, the tasks its progress goes to, and when it built. */
interface ReleaseBuildRun {
  done: Promise<CellTasks["image-build"]["result"]>;
  listeners: Set<string>;
  endedAt: number | null;
}
/** How long a check pod re-watched after the agent's restart waits for a hub to ask for it, before it is removed (AFK-4200). */
const REWATCH_CLAIM_MS = Number(process.env.CELL_REWATCH_CLAIM_MS ?? 10 * 60_000);

/** What a check's ask asks of its pod: its args, what it hands back and on which token, and who hears of it. */
interface CheckAsk {
  client: CellClient;
  args: CheckArgs;
  wants: { files: boolean; report: boolean; recording: boolean };
  handBack: string | null;
  listeners: Set<string>;
  takenAt: string;
}

/** What `outputsFor` makes of a check's needs and what it keeps (AFK-4127). */
type CheckOutputs = Awaited<ReturnType<Agent["outputsFor"]>>;

/** Which pool a check's pod waits on, and the architectures the cell's pool has where it names one (AFK-6471). */
interface CheckPlace {
  onPool: ChecksPool | null;
  archOff: boolean;
  poolArches: string[] | null;
  /** Off its own pool onto the environments' pool, the only one a check may use with nodes of its architecture (AFK-12688). */
  toEnvironments: boolean;
}

/** Why no node has taken a check's pod yet, as `checkPodWait` reads it. */
type CheckPodWaiting = Awaited<ReturnType<Agent["checkPodWait"]>>;

/** A check's pod's place at one poll: why it is unscheduled, and what it waits for. */
interface CheckPlacing {
  unscheduled: string | null;
  waiting: CheckPodWaiting | null;
}

/** A check's run while `runCheck` watches its pod: what it asked, the pod it made, and what its polls have seen. */
interface CheckRun extends CheckAsk, CheckPlace {
  out: CheckOutputs;
  outStage: string | null;
  shared: boolean;
  cls: CheckPodClass;
  keep: Awaited<ReturnType<Agent["keepFor"]>>;
  /** What it starts from warm and sends back (AFK-13247), and why neither where it does neither. */
  warm: { tokens: WarmTokens | null; note: string | null };
  pod: Record<string, any>;
  ns: string;
  path: string;
  key: string;
  secret: Record<string, any> | null;
  until: number;
  placedAt: number;
  firstAt: string | null;
  besideStart: CheckBeside | null;
  fellBackAt: string | null;
  /** Why no node of the checks pool took it, as read at its last poll there and kept once it falls back (AFK-5383). */
  word: CheckScaleWord | null;
  fellBackWhy: { fellBackOn?: "word" | "wait"; autoscaler?: CheckScaleWord; unschedulable?: string; remadeIn?: "landing" };
  error: string | null;
  last: Record<string, any> | null;
  /** The last of it seen, which says why it went where it is removed (AFK-4200). */
  seen: Record<string, any> | null;
  told: number;
  checkEnded: number | null;
  /** When its kept copy's image was first seen failing to pull, and what the cell's Zot then said of it (AFK-11694). */
  pulled: KeepPulled;
  /** Where it stands, as last told to the hub (AFK-4435), and since when no node has taken it. */
  roomSaid: CheckPodRoom | null;
  unplacedSince: number | null;
  /** And a placed one's step, as last told (AFK-5810). */
  prepSaid: string;
}

/** What a check's pod said, read once its watch is over. */
interface CheckSaid {
  fetched: string;
  setup: CheckStep | null;
  unpacked: string;
  sentOut: string;
  times: CheckTimes | null;
  check: CheckStep | null;
}

/** What a check's answer carries beside its steps. */
type CheckKept = { setupMs?: number | null; keep?: CheckKeepBack; times?: CheckTimes; outputs?: CheckOutputsBack; podEnd?: CheckPodEnd };

/** A re-watched check pod's watch (AFK-4200): what its polls have seen. */
interface RewatchRun {
  ns: string;
  rw: Rewatch;
  run: Pick<CheckInFlight, "listeners" | "lost">;
  listeners: Set<string>;
  path: string;
  shape: CheckArgs;
  last: Record<string, any> | null;
  seen: Record<string, any> | null;
  error: string | null;
  told: number;
  checkEnded: number | null;
  pulled: KeepPulled;
}

type PlaceCfg = Pick<Config, "nodeSelector" | "toleration" | "sandbox" | "checksPool" | "sessions" | "environmentsPool" | "environmentsArch">;

/**
 * Which pool a check's pod runs on (AFK-6471, AFK-12688). The check pods'
 * own pool, where the cell names one and the check may use it, unless it
 * names another architecture than that pool's. Off it, a check naming an
 * architecture runs on the pool `recordPool` gives it where that pool's nodes
 * are of it, else on the environments' pool where that pool's are, else
 * nowhere: `refused` says why, naming the architecture and every pool's.
 * `nodes` the cell's, where they could be read; unread, it is placed on its
 * own pool, pinned, as it names.
 */
export function checkPoolOf(cfg: PlaceCfg, args: Pick<CheckArgs, "record" | "hold" | "eval" | "cellPool" | "arch">, nodes: Record<string, any>[] | null, said?: string): CheckPlace | { refused: string } {
  const may = checksPoolFor(cfg.checksPool, args);
  const archOff = may !== null && !checksPoolTakes(may, args);
  const place: CheckPlace = { onPool: archOff ? null : may, archOff, poolArches: null, toEnvironments: false };
  if (args.arch === undefined || nodes === null) return place;
  const read: PoolsRead = { cfg, nodes, poolArches: poolArchitectures(nodes, { ...cfg, steady: null }) };
  if (place.onPool) return { ...place, poolArches: read.poolArches };
  const to = archPoolOf(read, args.arch, recordPool(cfg, args) === cfg.environmentsPool);
  if (to === null) return { refused: archRefusalOf(read, args, said) };
  return { ...place, poolArches: read.poolArches, toEnvironments: to === "environments" };
}

/** A cell's pools as {@link checkPoolOf} read them: its nodes, and its own pool's architectures. */
interface PoolsRead {
  cfg: PlaceCfg;
  nodes: Record<string, any>[];
  poolArches: string[];
}

/** The pool of `arch` a check off the checks pool runs on: its own (`onEnvironments` where that is the environments' pool), else the environments' pool, else none. */
function archPoolOf(read: PoolsRead, arch: string, onEnvironments: boolean): "own" | "environments" | null {
  const envArches = environmentsArches(read);
  if ((onEnvironments ? envArches : read.poolArches).includes(arch)) return "own";
  return envArches.includes(arch) ? "environments" : null;
}

/** The environments' pool's architectures: the one its chart names, else its nodes' up; none where the cell has no such pool. */
function environmentsArches(read: Pick<PoolsRead, "cfg" | "nodes">): string[] {
  const env = read.cfg.environmentsPool;
  if (!env) return [];
  return read.cfg.environmentsArch ? [read.cfg.environmentsArch] : placementArches(read.nodes, env);
}

/** Why no pool runs a check's architecture (AFK-6471), naming it and each pool's, the environments' pool where it can't say. */
function archRefusalOf(read: PoolsRead, args: Pick<CheckArgs, "record" | "hold" | "eval" | "cellPool" | "arch">, said?: string): string {
  const checks = checksPoolFor(read.cfg.checksPool, args)?.arch;
  const envArches = environmentsArches(read);
  const has = [...new Set([...(checks ? [checks] : []), ...read.poolArches, ...envArches])].sort();
  const unsaid = read.cfg.environmentsPool && envArches.length === 0 ? "its environments' pool names no architecture and has no node up" : null;
  const pools = [has.length > 0 ? `its pools are ${has.join(" and ")}` : null, unsaid].filter(Boolean).join(", and ");
  return `${said ?? `the check names arch: ${args.arch}`}, and this cell has no ${args.arch} node${pools ? ` (${pools})` : ""}, so it wasn't run elsewhere`;
}

/**
 * Why a check's images aren't built (AFK-12688), or null where they are:
 * they are built for the architecture of the node running their BuildKit
 * (`arch`, null where it couldn't be read), never emulated, and their pod
 * pinned to it, so a check naming another, or one no pool a check may use
 * runs that architecture, is refused before its build.
 */
export function checkImageRefusal(cfg: PlaceCfg, pod: CheckImagePod, arch: string | null, nodes: Record<string, any>[] | null): string | null {
  if (!arch || !CHECK_ARCHES.has(arch)) return `its BuildKit's node${arch ? ` is ${arch}, no architecture a check's pod may run on` : "'s architecture couldn't be read"}, so its images weren't built`;
  if (pod.arch && pod.arch !== arch) return `the check names arch: ${pod.arch}, and this cell's BuildKit runs on ${arch}, so its images weren't built: they would build under emulation`;
  const placed = checkPoolOf(cfg, { record: pod.record ? ({} as CheckArgs["record"]) : undefined, hold: pod.hold, cellPool: pod.cellPool, arch: arch as CheckArgs["arch"] }, nodes, `its images build for ${arch}, its BuildKit's architecture`);
  return "refused" in placed ? placed.refused.replace(/, so it wasn't run elsewhere$/, ", so they weren't built under emulation") : null;
}

/** The architectures of a pool's nodes: those its nodeSelector selects, else those labelled with its taint, as the fence places them. */
function placementArches(nodes: Record<string, any>[], p: Placement): string[] {
  const selector = Object.entries(Object.keys(p.nodeSelector).length > 0 ? p.nodeSelector : p.toleration ? { [p.toleration.key]: p.toleration.value } : {});
  if (selector.length === 0) return [];
  const on = nodes.filter((n) => selector.every(([k, v]) => (n.metadata?.labels ?? {})[k] === v));
  return [...new Set(on.map((n) => String(n.status?.nodeInfo?.architecture ?? "")).filter(Boolean))].sort();
}

/** The pool a check's pod ran on, as its times name it (AFK-4739, AFK-12688). */
function checkRanOn(w: Pick<CheckRun, "onPool" | "toEnvironments">): NonNullable<CheckTimes["pool"]> {
  if (w.onPool) return "checks";
  return w.toEnvironments ? "environments" : "cell";
}

/** What a check's kept copy is read for: its pool's architecture, else the one it names (AFK-6471). */
function keepArch(w: { onPool: ChecksPool | null; args: CheckArgs }): string | null {
  return w.onPool?.arch ?? w.args.arch ?? null;
}

/** The warning a check pod's kept copy's image that its node couldn't pull gives, with what it does instead (AFK-5239, AFK-11694). */
function unpulledLine(w: CheckRun, pod: Record<string, any>, unpulled: Record<string, any>, hold: KeepPullHold): string {
  return `${w.key} couldn't pull the kept copy's image ${w.keep.tokens?.layer} on ${nodeOf(pod) ?? "its node"} (${unpulled.reason}: ${String(unpulled.message ?? "").slice(0, 300)}): it fetches the copy instead, and ${KEEP_PULL_HOLDS[hold]}`;
}

/** Whether a re-watched pod is stuck, or past when to stop watching it, with why. */
function rewatchStuck(t: RewatchRun, last: Record<string, any>): boolean {
  t.error = stuck(last);
  if (t.error) return true;
  if (Date.now() <= t.rw.until) return false;
  t.error = "the check's pod never finished";
  return true;
}

/** What a re-watched pod said in setup and its check, read once its watch is over, with its times. */
async function rewatchSaid(t: RewatchRun, logs: (container: string) => Promise<string>): Promise<{ setup: CheckStep | null; check: CheckStep | null; times: CheckTimes | null }> {
  const last = t.last;
  if (!last) return { setup: null, check: null, times: withPressure(null, "").times };
  const setup = t.rw.setup ? stepOf(last, "setup", await logs("setup")) : null;
  // What its container said of the pressure (AFK-4595), as `runCheck` reads it.
  const said = withPressure(timesOf(last), await logs("check"));
  return { setup, check: stepOf(last, "check", said.output), times: said.times };
}

/** What a re-watched check's answer carries beside its steps: setup's time and its times. */
function rewatchKept(t: RewatchRun, times: CheckTimes | null): { setupMs?: number | null; times?: CheckTimes } {
  return { ...(t.rw.setup && t.last ? { setupMs: ranFor(t.last, "setup") } : {}), ...(times ? { times } : {}) };
}

/** Whether a re-watched check hands its files back: one that passed with no error. */
function rewatchHandsBack(t: RewatchRun, ran: CheckStep | null): boolean {
  return !!t.rw.handBack && ran?.code === 0 && !t.error;
}

/** The error a check pod's failed tree fetch gives, before its log is added to it (AFK-5846). */
const TREE_LOST = "the candidate's tree did not reach the pod";

/** When a check's pod passes its own deadline counted from `from`, plus room for the pool to scale up from nothing. */
function checkPodUntil(pod: Record<string, any>, from = Date.now()): number {
  return from + pod.spec.activeDeadlineSeconds * 1000 + 20 * 60_000;
}

/** Whether a pod has finished, passed or failed. */
function podFinished(pod: Record<string, any>): boolean {
  const phase = pod.status?.phase;
  return phase === "Succeeded" || phase === "Failed";
}

/**
 * A check that runs no pod: none kept for a need ends it here (AFK-4127),
 * and a keyed check whose key a landed run published is not run (AFK-4128):
 * that copy is filed as what it keeps. Null for a check that runs.
 */
function checkNotRun(args: CheckArgs, out: CheckOutputs): CellTasks["check"]["result"] | null {
  if (out.error !== null) return { setup: null, check: null, error: out.error };
  if (!out.reused) return null;
  log(`reused what ${args.name} keeps from ${out.reused.from.slice(0, 12)}: no pod made`);
  return { setup: null, check: null, error: null, reused: out.reused, outputs: { sent: true, note: null } };
}

/** Whether a check may fall back onto the cell's pool: one naming an architecture the cell's pool lacks keeps waiting for the checks pool (AFK-6471). */
function fallsToCellPool(args: CheckArgs, poolArches: string[] | null): boolean {
  return args.arch === undefined || (poolArches ?? []).includes(args.arch);
}

/** Whether the autoscaler's newest word says the pool can't grow now (AFK-5380), or, with `orFull`, that it is at its maximum (AFK-7974). */
function poolWontTake(waiting: CheckPodWaiting | null, orFull: boolean): boolean {
  if (!waiting) return false;
  if (poolCantGrow(waiting.word)) return true;
  return orFull && poolFull(waiting.word);
}

/** A check's fall back recorded: when, on what, the autoscaler's word and why it was unschedulable (AFK-5383), its place to be told again. */
function checkFellBack(w: CheckRun, onWord: boolean, unscheduled: string, remade: { remadeIn?: "landing" }): void {
  w.fellBackAt = new Date().toISOString();
  w.fellBackWhy = { fellBackOn: onWord ? "word" : "wait", ...(w.word ? { autoscaler: w.word } : {}), unschedulable: unscheduled.slice(0, SCALE_WORD_MESSAGE_MAX), ...remade };
  w.roomSaid = null;
  w.unplacedSince = null;
}

/**
 * What a hand-back check's pod has posted on its token (AFK-2585): its body,
 * or why the agent refused it, and `tooLarge` where that was for its size
 * (AFK-12596).
 */
type HeldBack = { body: CheckHandBack | CheckHandBackPacked | null; refused: string | null; tooLarge?: boolean };

/**
 * Whether a check's files are in, or not owed: none asked for, or its check
 * didn't pass, or its `hand-back` container ended refusing them for their
 * size (AFK-12596), so none will come.
 */
function filesSent(wanted: boolean, exitCode: number, held: HeldBack | undefined, backExit?: number): boolean {
  if (!wanted || exitCode !== 0) return true;
  return !!held?.body || !!held?.refused || backExit === HAND_BACK_TOO_LARGE_EXIT;
}

/** How a pod's `hand-back` container ended, where it has. */
function handBackExit(pod: Record<string, any> | null | undefined): number | undefined {
  return pod ? statusOf(pod, "hand-back")?.state?.terminated?.exitCode : undefined;
}

/**
 * A passed check's answer where its hand-back was refused for its size
 * (AFK-12596), by the agent's 413 or the pod's own exit code, which a re-watch
 * reads too: the change's failure, with the refusal's own words. Null where
 * it wasn't.
 */
async function tooLargeAnswer(held: HeldBack | undefined, pod: Record<string, any> | null | undefined, ran: CheckStep, logs: (container: string) => Promise<string>): Promise<{ check: CheckStep; error: string } | null> {
  if (!held?.tooLarge && handBackExit(pod) !== HAND_BACK_TOO_LARGE_EXIT) return null;
  const why = held?.tooLarge && held.refused ? held.refused : (await logs("hand-back")).trim().split("\n").at(-1)?.slice(0, 2_000) || "it handed back more than a cell returns";
  return { check: { ...ran, code: null, reason: HAND_BACK_TOO_LARGE }, error: `the check passed, but ${why}: commit what the check regenerates on the branch, so its landing hands nothing back` };
}

/** Whether a check's recording has gone on to the hub, or failed to, where it records. */
function recordingSent(wanted: boolean, state: null | "receiving" | CheckRecordingBack | undefined): boolean {
  if (!wanted) return true;
  return !!state && state !== "receiving";
}

/** Whether `keep-out` has sent what a check keeps or said why not: owed only by a check that keeps and ended 0. */
function keptOutSent(outStage: string | null, exitCode: number, pod: Record<string, any>, container = "keep-out"): boolean {
  if (!outStage || exitCode !== 0) return true;
  return !!statusOf(pod, container)?.state?.terminated;
}

/** Whether a check started warm (AFK-13247), as `warm-in` said it, or why it started cold; and what `warm-out` said of sending it back. */
async function warmSaid(warm: { tokens: WarmTokens | null; note: string | null }, logs: (container: string) => Promise<string>): Promise<{ warmed: string; warmOut: string }> {
  const warmed = warm.tokens?.read ? await logs("warm-in") : (warm.note ?? "");
  return { warmed, warmOut: warm.tokens?.stage ? await logs("warm-out") : "" };
}

/** Whether something beside a check's container sends after it ends: its hand-back, what it keeps, or what it starts from warm (AFK-13247). */
function sendsAfterCheck(w: Pick<CheckRun, "handBack" | "outStage" | "warm">): boolean {
  return !!(w.handBack || w.outStage || w.warm.tokens?.stage);
}

/** A check pod's containers' logs, each its last 2,000 lines, read again through a kubelet the API server can't reach (AFK-8597). */
function checkLogsTail(kube: Pick<Kube, "text">, path: string): (container: string) => Promise<string> {
  const readLog = checkLogs(kube, path);
  return async (container) => logTail(await readLog(`container=${container}&tailLines=2000`));
}

/** keep-copy's or keep-fetch's words, where it had an image to copy or a copy to fetch, and keep-stage's (AFK-5239). */
async function keepLogs(tokens: { read: string | null; stage: string | null; layer?: string | null } | null, logs: (container: string) => Promise<string>): Promise<{ fetched: string; sent: string }> {
  const fetched = tokens?.layer ? await logs("keep-copy") : tokens?.read ? await logs("keep-fetch") : "";
  const sent = tokens?.stage ? await logs("keep-stage") : "";
  return { fetched, sent };
}

/** A step's words, each part that said anything in the order it ran. */
function saidLines(parts: string[]): string {
  return parts.filter((l) => l.trim()).join("\n");
}

/** A check's times with what else of its client's its node held as its command started and ended (AFK-4595). */
function withBeside(times: CheckTimes | null, start: CheckBeside | null, end: CheckBeside | null): CheckTimes | null {
  if (!times) return times;
  if (!start && !end) return times;
  return { ...times, beside: { ...(start ? { start } : {}), ...(end ? { end } : {}) } };
}

/** A check step that ran: one with a code, or a reason it ended. */
function ranOf(check: CheckStep | null): CheckStep | null {
  return check && (check.code !== null || check.reason) ? check : null;
}

/** Why a check pod ended short, from its own statuses: what its needs keep never arrived (AFK-4127), or its deadline or its tree. */
function podEndError(pod: Record<string, any> | null, unpacked: string): string | null {
  const keepIn = statusOf(pod ?? {}, "keep-in")?.state?.terminated;
  if (keepIn && keepIn.exitCode !== 0) return `what its needs keep didn't reach the pod, so the check never ran: ${unpacked.slice(-2_000) || "keep-in said nothing"}`;
  return podTreeError(pod);
}

/**
 * A pod past its deadline, or a tree fetch that failed, which ends the pod
 * Failed before `stuck` reads it (AFK-5846). A pod past its deadline killed
 * its fetch, so it says that.
 */
function podTreeError(pod: Record<string, any> | null): string | null {
  if (pod?.status?.reason === "DeadlineExceeded") return "the check's pod passed its deadline";
  const tree = statusOf(pod ?? {}, "tree")?.state?.terminated;
  return tree && tree.exitCode !== 0 ? TREE_LOST : null;
}

/** An environment's install as `envInstall` runs it: the hub's ask, its namespace, where its tree unpacks, its log, and how kubectl and helm reach it. */
interface EnvInstallAt {
  args: EnvInstallArgs;
  ns: string;
  env: string;
  dir: string;
  log: string[];
  as: { env: { KUBECONFIG: string }; timeoutMs: number };
  wait: number;
}

/** An environment's filled manifests applied. A CRD and an object of it in one apply: the object waits for the CRD to be served. */
async function envApplyManifests(ns: string, manifests: string, as: EnvInstallAt["as"], log: string[]): Promise<void> {
  log.push("▶ applying its manifests");
  for (let attempt = 1; ; attempt++) {
    try {
      log.push(await sh("/tools/kubectl", ["-n", ns, "apply", "-f", "-"], { ...as, input: manifests }));
      return;
    } catch (e) {
      if (attempt >= 4 || !/ensure CRDs are installed first|no matches for kind/.test((e as Error).message)) throw e;
      await sleep(5_000);
    }
  }
}

/** Every workload of an environment's namespace rolled out. */
async function envRollOut(ns: string, as: EnvInstallAt["as"], log: string[]): Promise<void> {
  log.push("▶ rolling out");
  const workloads = (await sh("/tools/kubectl", ["-n", ns, "get", "deployments,statefulsets", "-o", "name"], as)).split("\n").filter(Boolean);
  for (const w of workloads) log.push(await sh("/tools/kubectl", ["-n", ns, "rollout", "status", w, "--timeout=10m"], as));
}

/** A chart a release's build packaged and pushed: its name, version, the package's digest and its manifest's, and the agent's image it stamped. */
type BuiltChart = { name: string; version: string; digest: string; manifest: string; repository: string; agentImage?: string };

/** The platforms one of a build's images is built for: a release image's own, a check's the one its pod's nodes run (AFK-12328), else BuildKit's own node's. */
function imagePlatforms(b: Pick<ImagesBuild, "release" | "platform">, image: ImageBuildArgs["images"][number]): string[] | undefined {
  if (b.release) return image.platforms;
  return b.platform ? [b.platform] : undefined;
}

/** A build of a product's images as `buildImages` runs it: what it built so far, and its output. */
interface ImagesBuild {
  args: ImageBuildArgs;
  release: boolean;
  slug: string;
  tag: string;
  way: WayOut;
  dir: string;
  out: string[];
  images: Record<string, { ref: string; repository: string; digest: string; tag: string; config?: { user: string; path: string | null }; platform?: string }>;
  /** A check's images' one platform (AFK-12328), `linux/amd64`: that of the nodes their pod lands on. Null for a release, whose images name their own. */
  platform: string | null;
}

/**
 * A release's chart copied out of its tree to be packaged: the files a hub
 * from before AFK-7337 names copied into its files/ (a current hub names
 * none), and the version it reports its own.
 */
function chartSource(dir: string, chart: NonNullable<ImageBuildArgs["chart"]>, pkg: string): string {
  const inside = (p: string) => {
    const full = path.resolve(dir, p);
    if (!full.startsWith(dir + path.sep)) throw new Error(`${p} is outside the tree`);
    return full;
  };
  const src = path.join(pkg, "chart");
  cpSync(inside(chart.path), src, { recursive: true });
  if (chart.files?.length) {
    mkdirSync(path.join(src, "files"), { recursive: true });
    for (const f of chart.files) cpSync(inside(f), path.join(src, "files", path.basename(f)));
  }
  const version = /^version:\s*(\S+)/m.exec(readFileSync(path.join(src, "Chart.yaml"), "utf8"))?.[1];
  if (!version) throw new Error(`${chart.path}/Chart.yaml names no version`);
  const valuesFile = path.join(src, "values.yaml");
  writeFileSync(valuesFile, readFileSync(valuesFile, "utf8").replace(/^  version: .*$/m, `  version: ${version}`));
  return src;
}

/** A check pod an earlier life of the agent left, as the agent can watch it again (AFK-4200). */
export interface Rewatch {
  /** The token of the tree offer its pod fetched, which the hub's ask again names. */
  tree: string;
  /** Its report's token, where it declares one. */
  report: string | null;
  /** Its hand-back's token, where it hands files back (AFK-5010). */
  handBack: string | null;
  /** The candidate's tree hash the hub named, from the pod's annotation (AFK-5010): null on a pod an older agent made. */
  candidate: string | null;
  /** Whether setup runs in it. */
  setup: boolean;
  /** When to stop watching: its own deadline, plus room for the pool to scale up, from its creation. */
  until: number;
}

/** What only an agent's own memory held for a check pod: a token it minted, which its new life can't honour. */
const AGENT_HELD = new Set(["keep-stage", "keep-out", "compose"]);

/**
 * Whether a check pod an earlier life of the agent left can be watched
 * again (AFK-4200), read from the pod `checkPod` made, since the agent kept
 * nothing of it: its tree offer's token from its `tree` container's fetch,
 * its report's and its hand-back's tokens from its `hand-back` container,
 * and the candidate the hub named from its annotation (AFK-5010), which a
 * hub that restarted too joins it by. Not where its pod needs what lived
 * in that life alone: a token for what it keeps, or its recording, or
 * what its needs or its setup's keep send it before its check, still on
 * their way. Nor one whose check passed and whose hand-back has already
 * ended, having sent its files to that life or failed to. Nor a pod with
 * services, whose sidecars never end: its check runs again. One that ended
 * while no agent watched it is read as it ended (AFK-7730), its report lost.
 */
export function rewatchOf(pod: Record<string, any>): Rewatch | { why: string } {
  const phase = pod.status?.phase;
  // An ended pod is read for its answer too (AFK-7730): it ended while no agent watched it, as one restarted.
  if (phase !== "Running" && phase !== "Pending" && phase !== "Succeeded" && phase !== "Failed") return { why: `it is ${phase ?? "in no phase"}` };
  if (pod.metadata?.deletionTimestamp) return { why: "it is going" };
  const inits: Record<string, any>[] = pod.spec?.initContainers ?? [];
  const containers: Record<string, any>[] = pod.spec?.containers ?? [];
  if (!containers.some((c) => c.name === "check")) return { why: "it runs no check" };
  if ([...inits, ...containers].some((c) => String(c.name).startsWith(SERVICE_PREFIX))) return { why: "it runs services" };
  const held = containers.find((c) => AGENT_HELD.has(c.name));
  if (held) return { why: `its ${held.name} holds a token of the agent's last life` };
  const back = containers.find((c) => c.name === "hand-back");
  const env = (name: string) => back?.env?.find((e: Record<string, any>) => e.name === name)?.value as string | undefined;
  if (env("RECORD_URL")) return { why: "it hands a recording back on a token of the agent's last life" };
  const backUrl = env("HAND_BACK_URL");
  const handBack = backUrl ? (/\/hand-backs\/([A-Za-z0-9_-]+)$/.exec(backUrl)?.[1] ?? null) : null;
  if (backUrl && !handBack) return { why: "its hand-back's token can't be read from it" };
  if (handBack && statusOf(pod, "check")?.state?.terminated?.exitCode === 0 && statusOf(pod, "hand-back")?.state?.terminated) return { why: "its hand-back ended while the agent's last life was going" };
  for (const name of ["keep-fetch", "keep-in"]) {
    if (inits.some((c) => c.name === name) && statusOf(pod, name)?.state?.terminated?.exitCode !== 0) return { why: `its ${name} hadn't fetched on a token of the agent's last life` };
  }
  const fetch = String(inits.find((c) => c.name === "tree")?.command?.[2] ?? "");
  // A pod rendered since AFK-13362 asks for its tree gzipped; one an agent before it rendered doesn't.
  const tree = /\/trees\/([A-Za-z0-9_-]+)(?:\?packed=gzip)?"/.exec(fetch)?.[1];
  if (!tree) return { why: "its tree's offer can't be read from it" };
  const reportUrl = env("REPORT_URL");
  const report = reportUrl ? (/\/reports\/([A-Za-z0-9_-]+)$/.exec(reportUrl)?.[1] ?? null) : null;
  if (reportUrl && !report) return { why: "its report's token can't be read from it" };
  const made = Date.parse(pod.metadata?.creationTimestamp ?? "");
  const deadline = Number(pod.spec?.activeDeadlineSeconds ?? 0);
  if (!Number.isFinite(made) || !(deadline > 0)) return { why: "its deadline can't be read from it" };
  const annotated = pod.metadata?.annotations?.[CANDIDATE_ANNOTATION];
  const candidate = typeof annotated === "string" && CANDIDATE_HASH.test(annotated) ? annotated : null;
  return { tree, report, handBack, candidate, setup: inits.some((c) => c.name === "setup"), until: made + deadline * 1000 + 20 * 60_000 };
}

/**
 * What the agent keeps of its checks for a hub that restarted (AFK-4042):
 * each ended one's answer, by its pod's namespace/name, with the tree it
 * checked, for half an hour and within a bound of bytes, the oldest going
 * first; and, far longer and without the answer, that a pod of it was made.
 */
/**
 * A check task the agent watches (AFK-4042), by its pod's namespace/name:
 * the tree it checks, by hash where its hub named one and by the token of
 * the offer its pod fetches, the tasks its progress goes to, and its answer
 * to come. `claimed` is false for a pod re-watched after a restart
 * (AFK-4200) until a hub asks for it. `lost` says why a re-watched run's
 * answer can't stand for its run, where its files went with the agent's
 * restart (AFK-5010).
 */
export interface CheckInFlight {
  candidate: string | null;
  tree: string | null;
  listeners: Set<string>;
  done: Promise<CellTasks["check"]["result"]>;
  claimed: boolean;
  lost?: string;
}

/**
 * Whether an ask is for the run the agent watched or kept: the same tree,
 * by its hash where both name one (a hub that restarted offers it again
 * under a new token, AFK-4042; a pod re-watched after the agent's restart
 * carries it in its annotation, AFK-5010), else by the offer's token, which
 * is all a pod an older agent made carries (AFK-4200).
 */
export function sameRun(given: Pick<CheckArgs, "candidate" | "tree">, run: { candidate: string | null; tree?: string | null }): boolean {
  if (given.candidate && run.candidate) return given.candidate === run.candidate;
  return !!given.tree && !!run.tree && given.tree === run.tree;
}

/** Join a watched run: its progress goes to `taskId` too, and its answer is this task's. */
async function joinRun(run: CheckInFlight, taskId?: string): Promise<CellTasks["check"]["result"]> {
  run.claimed = true;
  if (taskId) run.listeners.add(taskId);
  try {
    return await run.done;
  } finally {
    if (taskId) run.listeners.delete(taskId);
  }
}

export class CheckAnswers {
  answers = new Map<string, { candidate: string | null; tree: string | null; result: CellTasks["check"]["result"]; bytes: number; at: number }>();
  made = new Map<string, number>();
  /** Why a run's answer is gone, by its pod's namespace/name (AFK-7730): a pod a restart didn't watch again, or an answer too large to outlive the agent. */
  lost = new Map<string, { why: string; at: number }>();
  bytes = 0;
  /** Told of each change, so what it holds is written as it changes (AFK-7730): an answer's key, or null for the pods it made and lost. */
  changed: ((key: string | null) => void) | null = null;

  readonly maxBytes: number;
  readonly now: () => number;

  constructor(maxBytes = ANSWER_KEEP_BYTES, now = () => Date.now()) {
    this.maxBytes = maxBytes;
    this.now = now;
  }

  /** A pod of `key` was made. */
  ran(key: string, at = this.now()): void {
    this.made.delete(key);
    this.made.set(key, at);
    this.trim(this.made, (v) => v);
    this.changed?.(null);
  }

  /** Whether a pod of `key` was made within the time it is remembered. */
  hasRun(key: string): boolean {
    const at = this.made.get(key);
    return at !== undefined && this.now() - at <= RAN_KEEP_MS;
  }

  /** The run of `key` is lost, and why, for as long as a pod made is remembered. */
  lose(key: string, why: string, at = this.now()): void {
    this.lost.delete(key);
    this.lost.set(key, { why, at });
    this.trim(this.lost, (v) => v.at);
    this.changed?.(null);
  }

  /** Why the run of `key` is lost, where that is still remembered. */
  lostWhy(key: string): string | null {
    const had = this.lost.get(key);
    return had && this.now() - had.at <= RAN_KEEP_MS ? had.why : null;
  }

  /** Keep an ended check's answer; one past the bound by itself isn't kept, and is recorded lost with why (AFK-8998). */
  keep(key: string, candidate: string | null, result: CellTasks["check"]["result"], tree: string | null = null, at = this.now()): void {
    this.drop(key);
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (bytes > this.maxBytes) return this.lose(key, pastKeepWords(bytes, this.maxBytes), at);
    this.answers.set(key, { candidate, tree, result, bytes, at });
    this.bytes += bytes;
    this.changed?.(key);
    this.prune();
  }

  /** The answer kept for `key`, where it still is. */
  get(key: string): { candidate: string | null; tree: string | null; result: CellTasks["check"]["result"] } | null {
    this.prune();
    return this.answers.get(key) ?? null;
  }

  drop(key: string): void {
    const had = this.answers.get(key);
    if (!had) return;
    this.answers.delete(key);
    this.bytes -= had.bytes;
    this.changed?.(key);
  }

  /** The oldest go first: those past their time, then any past the bound, recorded lost with why (AFK-8998). */
  prune(): void {
    for (const [k, a] of this.answers) {
      const old = this.now() - a.at > ANSWER_KEEP_MS;
      if (!old && this.bytes <= this.maxBytes) break;
      this.drop(k);
      if (!old) this.lose(k, `its answer was dropped for newer ones, past the ${sizeWords(this.maxBytes)} the agent keeps of ended checks' answers`);
    }
  }

  /** The oldest of a record in order of change go first: those past their time, then any past 4096. */
  trim<V>(record: Map<string, V>, at: (v: V) => number): void {
    for (const [k, v] of record) {
      if (this.now() - at(v) <= RAN_KEEP_MS && record.size <= 4096) break;
      record.delete(k);
    }
  }
}

const sizeWords = (bytes: number) => (bytes >= 1024 ** 2 ? `${Math.round(bytes / 1024 ** 2)} MiB` : `${Math.ceil(bytes / 1024)} KiB`);

/** Why an answer past the agent's whole keep wasn't kept (AFK-8998). */
export const pastKeepWords = (bytes: number, max: number) => `its answer, ${sizeWords(bytes)}, was past the ${sizeWords(max)} the agent keeps of ended checks' answers`;

/** Which shape the record of a cell agent's checks holds (AFK-7730), in each Secret's name: moved with any change to it or to what it keeps. */
export const CHECK_RECORD_VERSION = 1;
/** The Secret that records the check pods the agent made and lost, and the prefix of each that keeps an ended check's answer. */
export const CHECK_PODS_RECORD = `afk-cell-check-pods-v${CHECK_RECORD_VERSION}`;
export const CHECK_ANSWER_RECORD = `afk-cell-check-answer-v${CHECK_RECORD_VERSION}-`;
/** The label the agent finds its kept answers by. */
export const CHECK_RECORD_LABEL = "afk.dev-squad.com/check-record";
/** The most a record's gzipped JSON may be, under the 1 MiB the API server takes of a Secret's data, with room for its base64 and the rest. */
export const CHECK_RECORD_BYTES = Number(process.env.CELL_CHECK_RECORD_BYTES ?? 700 * 1024);
/** Why an answer kept in memory reads as lost to the agent after it. */
export const TOO_LARGE_TO_KEEP = "its answer was too large to keep across the agent's restart";

/** The Secret's name that keeps the answer of the pod at `key` (its namespace/name). */
export const answerRecordName = (key: string) => `${CHECK_ANSWER_RECORD}${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;

/**
 * What the cell agent keeps of its checks, written to Secrets in its own
 * namespace as it changes (AFK-7730), so the agent after it reads the same
 * `CheckAnswers`: each ended check's answer in a Secret of its own, and the
 * pods it made and lost in one more. At a chart-moving `hub` delivery the
 * server and the agent restart in one roll, and a check that ends while no
 * hub listens has its answer only here. Written in turn, one Secret at a
 * time, the newest state of each; `flush` waits for what is still to write,
 * as the agent stops. An answer past a Secret's room is recorded lost, with
 * why, rather than kept.
 */
export class CheckRecord {
  readonly kube: Kube;
  readonly namespace: string;
  readonly cell: string;
  readonly answers: CheckAnswers;
  /** What is still to write: answers' keys, and "" for the pods. */
  dirty = new Set<string>();
  running: Promise<void> | null = null;

  constructor(kube: Kube, namespace: string, cell: string, answers: CheckAnswers) {
    this.kube = kube;
    this.namespace = namespace;
    this.cell = cell;
    this.answers = answers;
  }

  /** Watch `answers`, writing each change. */
  start(): void {
    this.answers.changed = (key) => {
      this.dirty.add(key ?? "");
      this.kick();
    };
  }

  kick(): void {
    if (this.running) return;
    this.running = (async () => {
      while (this.dirty.size > 0) {
        const [key] = this.dirty;
        this.dirty.delete(key);
        await (key === "" ? this.writePods() : this.writeAnswer(key)).catch((e) => log(`the record of its checks wasn't written: ${(e as Error).message}`, "warn"));
      }
    })().finally(() => {
      this.running = null;
      if (this.dirty.size > 0) this.kick();
    });
  }

  /** Wait for every change made so far to be written. */
  async flush(): Promise<void> {
    while (this.running) await this.running;
  }

  path(name: string): string {
    return `/api/v1/namespaces/${this.namespace}/secrets/${name}`;
  }

  async put(name: string, record: unknown): Promise<boolean> {
    const packed = gzipSync(JSON.stringify(record));
    if (packed.length > CHECK_RECORD_BYTES) return false;
    await this.kube.apply(this.path(name), {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name, namespace: this.namespace, labels: { [CELL_LABEL]: this.cell, [CHECK_RECORD_LABEL]: String(CHECK_RECORD_VERSION) } },
      type: "Opaque",
      data: { record: packed.toString("base64") },
    });
    return true;
  }

  async writePods(): Promise<void> {
    let made = [...this.answers.made];
    const lost = [...this.answers.lost].map(([key, l]) => [key, l.why, l.at]);
    // Past its room, the oldest pods made go first: a lost one's why outlasts them.
    while (!(await this.put(CHECK_PODS_RECORD, { v: CHECK_RECORD_VERSION, made, lost }))) {
      if (made.length === 0) throw new Error("its lost runs alone are past a Secret's room");
      made = made.slice(Math.floor(made.length / 2) + (made.length === 1 ? 1 : 0));
    }
  }

  async writeAnswer(key: string): Promise<void> {
    const a = this.answers.answers.get(key);
    if (a && (await this.put(answerRecordName(key), { v: CHECK_RECORD_VERSION, key, candidate: a.candidate, tree: a.tree, at: a.at, result: a.result }))) return;
    await this.kube.remove(this.path(answerRecordName(key)));
    if (a) this.answers.lose(key, TOO_LARGE_TO_KEEP, a.at);
  }

  /** A record's body, where it is one of this version's. */
  read(s: Record<string, any> | null): Record<string, any> | null {
    const data = s?.data?.record;
    if (typeof data !== "string") return null;
    try {
      const r = JSON.parse(gunzipSync(Buffer.from(data, "base64")).toString("utf8"));
      return r && r.v === CHECK_RECORD_VERSION ? r : null;
    } catch {
      return null;
    }
  }

  /** What the pods record holds, into `answers`: of `only` alone, where named, and never over what `answers` already knows. */
  async readPods(only?: Set<string>): Promise<void> {
    const pods = this.read(await this.kube.get(this.path(CHECK_PODS_RECORD)));
    const take = (key: unknown): key is string => typeof key === "string" && (!only || only.has(key));
    for (const [key, at] of Array.isArray(pods?.made) ? pods!.made : []) if (take(key) && typeof at === "number" && !this.answers.made.has(key)) this.answers.ran(key, at);
    for (const [key, why, at] of Array.isArray(pods?.lost) ? pods!.lost : []) if (take(key) && typeof why === "string" && typeof at === "number" && !this.answers.lost.has(key)) this.answers.lose(key, why, at);
  }

  /** An answer's record, where it is this version's, for the key its name says, and still in its time. */
  fresh(name: string, r: Record<string, any> | null): r is Record<string, any> {
    return !!r && typeof r.key === "string" && typeof r.at === "number" && name === answerRecordName(r.key) && this.answers.now() - r.at <= ANSWER_KEEP_MS;
  }

  /**
   * Read again what the record holds of `keys` that `answers` doesn't
   * (AFK-7730), as an adopt finds nothing of them: an agent whose pod was
   * deleted starts beside the one going, which writes what ends in its grace
   * after the new one has read the record at its start.
   */
  async readAgain(keys: string[]): Promise<void> {
    const unknown = keys.filter((k) => !this.answers.answers.has(k) && !this.answers.lost.has(k));
    if (unknown.length === 0) return;
    await this.readPods(new Set(unknown));
    for (const key of unknown) {
      const name = answerRecordName(key);
      const r = this.read(await this.kube.get(this.path(name)));
      if (this.fresh(name, r) && r.key === key) this.answers.keep(key, r.candidate ?? null, r.result, r.tree ?? null, r.at);
    }
  }

  /** Read what an earlier life recorded into `answers`, before it is watched; an answer past its time, or of another version, goes. */
  async load(): Promise<void> {
    await this.readPods();
    const kept = await this.kube.list(`/api/v1/namespaces/${this.namespace}/secrets?labelSelector=${encodeURIComponent(CHECK_RECORD_LABEL)}`);
    const answers: Record<string, any>[] = [];
    for (const s of kept) {
      const name = String(s.metadata?.name ?? "");
      if (!name.startsWith(CHECK_ANSWER_RECORD.replace(/v\d+-$/, ""))) continue;
      const r = name.startsWith(CHECK_ANSWER_RECORD) ? this.read(s) : null;
      if (this.fresh(name, r)) answers.push(r);
      else await this.kube.remove(this.path(name)).catch(() => {});
    }
    // Oldest first, as they were kept.
    for (const r of answers.sort((a, b) => a.at - b.at)) this.answers.keep(r.key, r.candidate ?? null, r.result, r.tree ?? null, r.at);
    log(`read its record of checks: ${this.answers.made.size} pods made, ${this.answers.lost.size} lost, ${this.answers.answers.size} answers kept`);
  }
}

/** A pod's hand-back as `CheckHandBack` declares it, or packed as `CheckHandBackPacked` (AFK-12596), or null for anything else (AFK-2585). */
export function handBackOf(text: string): CheckHandBack | CheckHandBackPacked | null {
  let v: any;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  const strings = (a: unknown): a is string[] => Array.isArray(a) && a.every((x) => typeof x === "string");
  if (!v || typeof v !== "object" || !strings(v.removed) || !strings(v.odd)) return null;
  const files = filesCarried(v.files);
  return files && ({ files, removed: v.removed, odd: v.odd } as CheckHandBack | CheckHandBackPacked);
}
/** A hand-back's files, every one carried plain or every one packed (AFK-12596), or null where they aren't. */
function filesCarried(files: unknown): CheckHandBack["files"] | CheckHandBackPacked["files"] | null {
  if (!Array.isArray(files)) return null;
  const all = (key: "content" | "gzip") => files.every((f: any) => f && typeof f.path === "string" && typeof f[key] === "string");
  if (all("content")) return files.map((f: any) => ({ path: f.path, content: f.content }));
  return all("gzip") ? files.map((f: any) => ({ path: f.path, gzip: f.gzip })) : null;
}
/** The codes a pod's `hand-back` container may send for a report it didn't send (AFK-3178). */
const REPORT_MISSING = new Set<string>(["none", "link", "other", "large", "packed"] satisfies CheckReportMissing[]);
const REHELLO_MS = 10 * 60_000;
/** How long a found person class is kept before it is read again (AFK-4497), and how soon a missing one is looked for again. */
const PERSON_CLASS_KEEP_MS = 10 * 60_000;
const PERSON_CLASS_RETRY_MS = 60_000;
/**
 * How long an agent that has upgraded itself, or been told to stop, takes no
 * more of its hub's tasks while its pod is replaced (AFK-4382): a task it took
 * then would die with it. Past it, one whose pod wasn't replaced polls again.
 */
export const REPLACED_WAIT_MS = 2 * 60_000;
/** Whether an agent being replaced still takes none of its hub's tasks (AFK-4382). */
export function holdsOff(replacing: number | null, now: number): boolean {
  return replacing !== null && now - replacing < REPLACED_WAIT_MS;
}
/**
 * The mark of the last round in which the agent took its hub's orders
 * (AFK-6062): a ConfigMap in its own namespace, written at most once a
 * minute, which a fence delivery reads to tell an agent that runs but takes
 * no orders from one that is upgrading itself (deploy/cell/install.sh's
 * agent_cant_start). It names the agent's chart, when, and a chart it
 * refused as unsigned, which a delivery then never puts back.
 */
export const ORDERS_MARK = "afk-cell-agent-orders";
const ORDERS_MARK_MS = 60_000;
export function ordersMark(cfg: Config, at: Date, unsigned: { version: string; why: string } | null): Record<string, any> {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: ORDERS_MARK, namespace: cfg.namespace, labels: { [CELL_LABEL]: cfg.cell } },
    data: { chart: cfg.chartVersion, at: at.toISOString(), ...(unsigned ? { refusedUnsigned: unsigned.version, refusedWhy: unsigned.why } : {}) },
  };
}
/** How long a stopping agent lets what it is doing finish, its forwarders' answers among them, before it exits (AFK-4382). */
const STOP_GRACE_MS = Number(process.env.CELL_STOP_GRACE_MS ?? 15_000);
/** How long past its grace a stopping agent waits for its record of checks to be written (AFK-7730), inside the pod's 30 s to go. */
const RECORD_FLUSH_MS = 10_000;
const JWT_REFRESH_MS = 6 * 3600_000;
/** The annotation whose change has External Secrets validate a store again (AFK-2841). */
const FORCE_SYNC = "force-sync";
const BUILDKIT_IDLE_MS = 20 * 60_000;
/**
 * How long a BuildKit's claim may read short of its request, with a resize
 * under way, before its disk counts as one that grows only detached
 * (AFK-10765): pg_grow.py and openbao_grow.py wait as long for a disk to
 * grow attached, and a pool that grows one online did so in under 4 minutes.
 */
export const BUILDKIT_GROW_ATTACHED_MS = 5 * 60_000;
/**
 * How long a build waits, with its BuildKit at zero, for the disk to detach
 * and read its size before bringing it up as it is (AFK-10765). It protects
 * the builds queued behind the turn, each of which fails once it has waited
 * {@link BUILDKIT_WAIT_MS}: a detach at this bound, then the BuildKit's rise
 * at {@link BUILDKIT_RISE_MS}'s, is the wait's 30 minutes, so a build that
 * queued as the detach began still gets the turn, if only just. Both waits
 * are at most that; the detach also ends as soon as the oldest build waiting
 * would run out of its wait before the rise ({@link Agent.detachGrown}), so
 * a stop never fails a queued build by itself. A detach the hub's Zot grow
 * reads on AKS took a minute or two once the pod was gone (AFK-9571), and
 * the full copy's took under a second once the claim had aged five minutes.
 */
export const BUILDKIT_DETACH_MS = 15 * 60_000;
/**
 * How long a BuildKit's turns leave its disk attached after a detach that
 * didn't grow it, or while its claim says the controller can't grow it
 * (AFK-11051), for as long as the claim's request stays the same. It
 * protects the cell's builds from a grow that can't happen: such a grow
 * stops the BuildKit for at most one {@link BUILDKIT_DETACH_MS} in each of
 * these 6 hours, a twenty-fourth of them, and the agent's log warns once in
 * each. A new request, as a fence delivery's, tries at once, and so does an
 * agent that restarts, which keeps this in memory: it restarts only at a
 * fence delivery or a hub install, as the ops manager's terms allow.
 */
export const BUILDKIT_DETACH_SKIP_MS = 24 * BUILDKIT_DETACH_MS;
/** How long a BuildKit may take to come up for a build (a pool at zero takes a few minutes to bring a node up) before the build fails. */
const BUILDKIT_RISE_MS = 15 * 60_000;
/** How long a build waits for its turn on a BuildKit before it fails (AFK-4217): the hub's asks allow for it. */
const BUILDKIT_WAIT_MS = 1_800_000 satisfies typeof HUB_BUILDKIT_WAIT_MS;
/** How long a chart's install waits for its pods where the hub names no wait, and the most it may name (AFK-7861). */
const INSTALL_WAIT_MINUTES = 10 satisfies typeof HUB_INSTALL_WAIT_MINUTES;
const INSTALL_WAIT_MAX = 60 satisfies typeof HUB_INSTALL_WAIT_MAX;

/**
 * How long an environment's build may wait for its BuildKit's turn while the
 * line ahead moves (AFK-7862): the hub's `turnWait`, where it is whole
 * milliseconds longer than {@link BUILDKIT_WAIT_MS} and within a day; else
 * none, and it waits as every build does.
 */
export function turnWaitOf(args: Pick<EnvBuildArgs, "turnWait">): number | undefined {
  const w = args.turnWait;
  return typeof w === "number" && Number.isInteger(w) && w > BUILDKIT_WAIT_MS && w <= 24 * 3_600_000 ? w : undefined;
}

/**
 * The minutes an install's chart waits for its pods (AFK-7861): the hub's
 * `wait`, or `INSTALL_WAIT_MINUTES` where a hub from before it names none.
 * One that isn't whole minutes in range refuses the install, saying so
 * (AFK-8996), rather than waiting another wait than the one asked for.
 */
export function installWaitOf(args: Pick<EnvInstallArgs, "wait">): number {
  const w = args.wait;
  if (w === undefined || w === null) return INSTALL_WAIT_MINUTES;
  if (typeof w === "number" && Number.isInteger(w) && w >= 1 && w <= INSTALL_WAIT_MAX) return w;
  throw new Error(`an install's wait is whole minutes from 1 to ${INSTALL_WAIT_MAX}, and the hub asked for ${JSON.stringify(w)}`);
}
const VERSION = createHash("sha256")
  .update(readFileSync(new URL(import.meta.url)))
  .update(readFileSync(new URL("./templates.mts", import.meta.url)))
  .update(readFileSync(new URL("./gateway.mts", import.meta.url)))
  .update(readFileSync(new URL("./release-verify.mts", import.meta.url)))
  .update(readFileSync(new URL("./forwarder-admission.mts", import.meta.url)))
  .update(readFileSync(new URL("./webhook-path.mts", import.meta.url)))
  .update(readFileSync(new URL("./tree-shares.mts", import.meta.url)))
  .digest("hex")
  .slice(0, 12);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Where the agent asks a gateway replica on its generation listener (AFK-2972). */
const replicaUrl = (pod: { status: { podIP: string } }, path: "/generation" | "/rejected") => {
  const ip = String(pod.status.podIP);
  return `http://${ip.includes(":") ? `[${ip}]` : ip}:${GENERATION_PORT}${path}`;
};

/** The gap before a held report's next try, growing by as much at each failure up to 30 s (AFK-6104). */
const REPORT_BACKOFF_MS = Number(process.env.CELL_REPORT_BACKOFF_MS ?? 2_000);
/**
 * How long a report goes on being tried before it is given up (AFK-6104):
 * past the outages it is for, such as the node-image window that left no
 * hub server up for about 11 minutes on 8 Nov 2026 (AFK-5764).
 */
const REPORT_GIVE_UP_MS = Number(process.env.CELL_REPORT_GIVE_UP_MS ?? 30 * 60_000);

/** How long a join the hub couldn't take waits before it goes again (AFK-6588). */
const JOIN_RETRY_MS = Number(process.env.CELL_JOIN_RETRY_MS ?? 5_000);

/** The hub answered, with a status other than a success: kept, so a refusal can be told from a failure on the way (AFK-6104). */
export class HubAnswered extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Whether a failed call is the hub refusing it (AFK-6104): a 4xx but a 408
 * or 429, which sending it again won't change. A 5xx (the door's 503
 * among them), a reset, a timeout or a TLS or DNS error is a failure on
 * the way, and may go again.
 */
export function hubRefused(e: unknown): boolean {
  return e instanceof HubAnswered && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
}

/** A report given up on after the hub went unanswered for longer than its bound (AFK-6104). */
export class ReportGaveUp extends Error {}

/**
 * The one hold on an agent's reports to the hub (AFK-6104, Verification
 * standard 2.35). A report that fails on the way holds them all: from then
 * on one at a time tries, after a gap of `backoffMs` times the failures so
 * far, at most 30 s, and the first that gets through lifts the hold for
 * the rest. A refusal is the hub's answer, not its failure, so it holds
 * nothing and goes back to the sender. A report still failing `giveUpMs`
 * after it was first sent is given up, and so is one whose `stop` says it
 * no longer matters.
 */
export class ReportHold {
  failures = 0;
  private turn: Promise<void> = Promise.resolve();
  private readonly refused: (e: unknown) => boolean;
  private readonly backoffMs: number;
  private readonly giveUpMs: number;
  private readonly say: (line: string) => void;

  constructor(refused: (e: unknown) => boolean, backoffMs: number, giveUpMs: number, say: (line: string) => void) {
    this.refused = refused;
    this.backoffMs = backoffMs;
    this.giveUpMs = giveUpMs;
    this.say = say;
  }

  gap(): number {
    return Math.min(30_000, this.backoffMs * this.failures);
  }

  async send(what: string, post: () => Promise<unknown>, stop: () => boolean = () => false): Promise<void> {
    const began = Date.now();
    const failed = (e: unknown): void => {
      if (this.refused(e) || stop()) throw e;
      this.failures++;
      const waited = Date.now() - began;
      if (waited >= this.giveUpMs) throw new ReportGaveUp(`the hub has not taken ${what} in ${Math.round(waited / 60_000)} min, so it was given up: ${(e as Error).message}`);
      this.say(`${what} did not reach the hub (${(e as Error).message}); held, it goes again in ${this.gap() / 1000} s (failure ${this.failures})`);
    };
    for (;;) {
      if (this.failures === 0) {
        try {
          await post();
          return;
        } catch (e) {
          failed(e);
          continue;
        }
      }
      // Held: wait for the try under way, then take the next one.
      const before = this.turn;
      let done!: () => void;
      this.turn = new Promise((r) => (done = r));
      try {
        await before;
        if (this.failures === 0) continue;
        await sleep(this.gap());
        if (stop()) throw new ReportGaveUp(`${what} is no longer wanted`);
        try {
          await post();
          if (this.failures > 0) this.say(`${what} reached the hub: the hold on reports is lifted after ${this.failures} failure(s)`);
          this.failures = 0;
          return;
        } catch (e) {
          failed(e);
        }
      } finally {
        done();
      }
    }
  }
}

/** A finished task's report to the hub: its result, or why it failed. */
export type CellTaskReport = { taskId: string; ok: true; result: Record<string, unknown> | object } | { taskId: string; ok: false; error: string };
/**
 * One line of the agent's log (AFK-2224): with `AFK_LOG_FORMAT=json`, which
 * the cell chart sets, a JSON object with the server's fields
 * (`src/lib/log.ts`'s `LINE_FIELDS`, which a test holds this to) but
 * `request`, since the agent serves no board requests; plain
 * `[cell-agent] …` otherwise. It applies no redaction rules: its lines carry
 * cell state and what Kubernetes and OpenBao answer, never a session's record,
 * and its chart ships none of the server's modules.
 */
export function logLine(line: string, level: "info" | "warn" | "error" = "info", opts: { json?: boolean; now?: Date } = {}): string {
  if (!(opts.json ?? process.env.AFK_LOG_FORMAT === "json")) return `[cell-agent] ${line}`;
  return JSON.stringify({ time: (opts.now ?? new Date()).toISOString(), level, module: "cell-agent", message: line, replica: process.env.POD_NAME || hostname() });
}
/**
 * A read of a check pod's log that failed on the way to its kubelet
 * (AFK-8597): the API server's 5xx, as its call to the kubelet answered EOF,
 * or no answer from the API server at all. A 4xx, such as a container that
 * never started, is the pod's, and reads no better again.
 */
export function logReadLost(why: string): boolean {
  return !/^GET \S+: 4\d\d\b/.test(why);
}

/**
 * A check pod's log reader (AFK-8597): each read of `<pod>/log?<query>`,
 * where one fails on the way to its kubelet, is made again after 15 s,
 * doubling to a minute, until `waitMs` has passed since the pod's first such
 * failure, shared by every container's read, since a check reads up to
 * seven containers' logs one after another. Past it, or on any other
 * failure, a read gives the failure's words, as the check's output did
 * before. The pod stays meanwhile: its watch removes it last.
 */
export function checkLogs(kube: Pick<Kube, "text">, pod: string, o: { waitMs?: number; gapMs?: number } = {}): (query: string) => Promise<string> {
  const waitMs = o.waitMs ?? CHECK_LOG_READ_MS;
  const gapMs = o.gapMs ?? CHECK_LOG_GAP_MS;
  let by: number | null = null;
  let gaps = 0;
  return async (query) => {
    for (;;) {
      try {
        return await kube.text(`${pod}/log?${query}`);
      } catch (e) {
        const why = (e as Error).message;
        if (!logReadLost(why)) return why;
        by ??= Date.now() + waitMs;
        if (Date.now() >= by) {
          if (gaps > 0) log(`${pod}'s logs still couldn't be read after ${Math.round(waitMs / 1000)}s, so its check has the failure as its output: ${why}`, "warn");
          return why;
        }
        if (gaps === 0) log(`${pod}'s logs couldn't be read, so they are read again until ${new Date(by).toISOString()}: ${why}`, "warn");
        await sleep(Math.min(by - Date.now(), gapMs * 2 ** Math.min(gaps, 2)));
        gaps++;
      }
    }
  };
}

const log = (line: string, level: "info" | "warn" | "error" = "info"): void => {
  (level === "info" ? process.stdout : process.stderr).write(logLine(line, level) + "\n");
};

/** How long a runner request may wait in the agent before going on to the hub, unsaid (AFK-7287). */
export const RUNNER_WAIT_SAID_MS = 5_000;
/** And how often such a wait is said at most. */
export const RUNNER_WAIT_SAY_EVERY_MS = 60_000;

/** The line a runner request's wait says, or null where it was short or one was said within the minute. */
export function runnerWaitLine(ms: number, held: number, saidAt: number, now: number): string | null {
  if (ms <= RUNNER_WAIT_SAID_MS || now - saidAt < RUNNER_WAIT_SAY_EVERY_MS) return null;
  return `runner forwarder: a request waited ${(ms / 1000).toFixed(1)} s here before going on to the hub, with ${held} runner request${held === 1 ? "" : "s"} held`;
}

/** A kept copy's image in the cell's Zot (AFK-5239): as a pod names it, by digest, and that digest, an index's. */
export interface KeepLayer {
  image: string;
  digest: string;
}

/** How long a staged keep waits for its landing to settle before it goes (AFK-4099). */
export const KEEP_STAGE_TTL_MS = 6 * 3_600_000;

/**
 * What the cell keeps of its checks' setups (AFK-4099), on a disk only this
 * agent mounts: one archive per key (`keepKey`: the client it verified, the
 * product, the repo, the hub's reading of the lockfiles and setup, and the
 * digest setup's image is pinned to), under `kept/`. A pod reads one only
 * on a token minted for it alone, which reads and never writes. A landing's
 * pod sends one back on a token of its own into `staged/`, filed under its
 * landing for its client; it becomes the kept copy only once the hub says
 * the landing landed, and goes otherwise, or once nobody settles it.
 * Written aside and renamed, so a reader never sees half of one. Past the
 * disk's share it keeps, the copies read least lately go first. What a
 * check keeps for the checks of its run that need it (AFK-4127) goes under
 * `outputs/`, by the same tokens, filed under its run's prefix and gone
 * when the hub settles the run, whatever its end, or once nobody does. A
 * keyed check's (AFK-4128) is linked into `staged/` under its landing too,
 * with the commit it was made at beside it as `<key>.json`, and published
 * into `kept/` as setup's copies are; a later run whose key matches is filed
 * a link to it in place of a pod. A kept copy's image in the cell's Zot
 * (AFK-5239), made from it once it is kept, is named beside it as
 * `<key>.layer.json`, and goes with it.
 */
/** The share of its disk the agent's kept copies hold, the least read lately going first past it (AFK-4099). */
export const KEEP_SHARE = 0.7;

/** One kept copy's most (AFK-8992): `keeps.most`, never past the share of the disk the copies hold, or no copy at it could be kept. */
export function keepMostOf(most: number, share: number): number {
  return Math.max(0, Math.min(most, share));
}

export class Keeps {
  /** Each pod's read token, to the kept copy it may read. */
  reads = new Map<string, string>();
  /** Each pod's stage token: where what it sends goes, and whether it arrived whole. */
  stages = new Map<string, { file: string; key: string; done: boolean; also?: { file: string; from: string }; staged?: boolean }>();
  /** The keys a pod is staging now: one at a time each. */
  staging = new Set<string>();
  /** Told of each kept copy `trim` removes, with the image made of it where there was one (AFK-5239). */
  trimmed: ((key: string, layer: KeepLayer | null) => void) | null = null;

  dir: string;
  capBytes: number | null;
  /** The most one kept copy may be (chart `keeps.most`, AFK-8992), within the share of the disk `trim` keeps. */
  mostBytes: number;

  constructor(dir: string, capBytes: number | null = null, mostBytes: number = KEEP_MAX_BYTES) {
    this.dir = dir;
    this.capBytes = capBytes;
    mkdirSync(path.join(dir, "kept"), { recursive: true });
    mkdirSync(path.join(dir, "staged"), { recursive: true });
    mkdirSync(path.join(dir, "outputs"), { recursive: true });
    this.mostBytes = keepMostOf(mostBytes, this.shareBytes());
    if (this.mostBytes < mostBytes) log(`keeps.most is past the ${KEEP_SHARE * 100}% of its disk the kept copies may hold, so one is kept at most ${this.mostBytes} bytes`, "warn");
  }

  /** The share of its disk the kept copies may hold (`KEEP_SHARE`), or what `CELL_KEEP_BYTES` names. */
  shareBytes(): number {
    const fs = statfsSync(this.dir);
    return this.capBytes ?? Math.floor(fs.blocks * fs.bsize * KEEP_SHARE);
  }

  /**
   * What one check of a run keeps for the checks that need it (AFK-4127):
   * under `outputs/`, beside its run's prefix, so settling the run finds it.
   */
  output(clientId: string, group: string, key: string): string {
    return path.join(this.dir, "outputs", `${keepStageOf(clientId, group)}-${key}.tar`);
  }

  /**
   * A stage token for what a check keeps, or null where it is sent already or
   * being sent. With `also`, what arrives whole is staged under a landing for
   * its key as well (AFK-4128), to be published once that landing lands.
   */
  mintOutputStage(file: string, also?: { clientId: string; landing: string; key: string; from: string }): string | null {
    if (existsSync(file) || this.staging.has(file)) return null;
    const token = randomBytes(24).toString("base64url");
    this.staging.add(file);
    const staged = also ? { file: path.join(this.dir, "staged", `${keepStageOf(also.clientId, also.landing)}-${also.key}.tar`), from: also.from } : undefined;
    this.stages.set(token, { file, key: file, done: false, ...(staged ? { also: staged } : {}) });
    return token;
  }

  /**
   * A published copy for a keyed check's key (AFK-4128), filed as this run's
   * output at `file` so its needers read it: the commit whose run published
   * it, or null where none is kept.
   */
  reuse(key: string, file: string): string | null {
    const kept = this.kept(key);
    let from: string | null = null;
    try {
      from = (JSON.parse(readFileSync(`${kept.slice(0, -".tar".length)}.json`, "utf8")) as { from?: unknown }).from as string;
      if (typeof from !== "string") return null;
      if (!existsSync(file)) linkSync(kept, file);
      const now = new Date();
      utimesSync(kept, now, now);
    } catch {
      return null;
    }
    return from;
  }

  /** A read token for what a need kept, for one pod, or null where nothing was kept. */
  mintOutputRead(file: string): string | null {
    if (!existsSync(file)) return null;
    const token = randomBytes(24).toString("base64url");
    this.reads.set(token, file);
    return token;
  }

  kept(key: string): string {
    return path.join(this.dir, "kept", `${key}.tar`);
  }

  /** The image made of a key's kept copy (AFK-5239), or null where none is, or the copy itself is gone. */
  layer(key: string): KeepLayer | null {
    try {
      if (!existsSync(this.kept(key))) return null;
      const l = JSON.parse(readFileSync(path.join(this.dir, "kept", `${key}.layer.json`), "utf8")) as Partial<KeepLayer>;
      return typeof l.image === "string" && typeof l.digest === "string" && l.image.endsWith(`@${l.digest}`) ? { image: l.image, digest: l.digest } : null;
    } catch {
      return null;
    }
  }

  /** Name the image made of a key's kept copy, written aside and renamed; nothing where the copy has gone meanwhile. */
  setLayer(key: string, layer: KeepLayer): void {
    if (!existsSync(this.kept(key))) return;
    const file = path.join(this.dir, "kept", `${key}.layer.json`);
    const tmp = `${file}.${randomBytes(6).toString("hex")}.part`;
    writeFileSync(tmp, JSON.stringify(layer));
    renameSync(tmp, file);
  }

  dropLayer(key: string): void {
    rmSync(path.join(this.dir, "kept", `${key}.layer.json`), { force: true });
  }

  /**
   * The last try at making a key's image that didn't make it (AFK-5344):
   * written before a make starts, so one cut off by the agent's restart is
   * read as failed after it, and rewritten with why where a make fails.
   */
  layerTry(key: string): { at: number; why: string } | null {
    try {
      const t = JSON.parse(readFileSync(path.join(this.dir, "kept", `${key}.layer-try.json`), "utf8")) as { at?: unknown; why?: unknown };
      return typeof t.at === "number" && typeof t.why === "string" ? { at: t.at, why: t.why } : null;
    } catch {
      return null;
    }
  }

  setLayerTry(key: string, why: string, at = Date.now()): void {
    if (!existsSync(this.kept(key))) return;
    const file = path.join(this.dir, "kept", `${key}.layer-try.json`);
    const tmp = `${file}.${randomBytes(6).toString("hex")}.part`;
    writeFileSync(tmp, JSON.stringify({ at, why }));
    renameSync(tmp, file);
  }

  dropLayerTry(key: string): void {
    rmSync(path.join(this.dir, "kept", `${key}.layer-try.json`), { force: true });
  }

  /** Whether a copy for the key is kept, and whether one is staged and not yet settled. */
  has(key: string): { kept: boolean; staged: boolean } {
    return { kept: existsSync(this.kept(key)), staged: this.staging.has(key) || readdirSync(path.join(this.dir, "staged")).some((f) => f.endsWith(`-${key}.tar`)) };
  }

  /** A read token for the key's kept copy, for one pod. */
  mintRead(key: string): string {
    const token = randomBytes(24).toString("base64url");
    this.reads.set(token, this.kept(key));
    return token;
  }

  /**
   * A stage token for the key, for one landing's pod, or null where it is
   * kept or a pod is staging it now. A copy already staged under another
   * landing doesn't hold the key (AFK-4586): that landing may never settle
   * it, where its stager was stopped or lost, or the hub restarted, and a
   * second landing's copy is published or discarded as its own.
   */
  mintStage(clientId: string, landing: string, key: string): string | null {
    if (existsSync(this.kept(key)) || this.staging.has(key)) return null;
    const token = randomBytes(24).toString("base64url");
    this.staging.add(key);
    this.stages.set(token, { file: path.join(this.dir, "staged", `${keepStageOf(clientId, landing)}-${key}.tar`), key, done: false });
    return token;
  }

  /**
   * A landing's check's warm copy (AFK-13247), for one pod: a read token
   * where a landed landing's run left one for the key, and a stage token
   * under this landing, or null where a pod is staging it now. Unlike
   * setup's, a kept copy doesn't hold the key: what this landing sends
   * takes the last one's place once it lands.
   */
  mintWarm(clientId: string, landing: string, key: string): WarmTokens {
    const read = existsSync(this.kept(key)) ? this.mintRead(key) : null;
    const file = path.join(this.dir, "staged", `${keepStageOf(clientId, landing)}-${key}.tar`);
    if (this.staging.has(file)) return { read, stage: null };
    const stage = randomBytes(24).toString("base64url");
    this.staging.add(file);
    this.stages.set(stage, { file, key: file, done: false });
    return { read, stage };
  }

  /** The pod's tokens are spent: neither reads nor writes again. */
  forget(...tokens: (string | null)[]): void {
    for (const t of tokens) {
      if (!t) continue;
      this.reads.delete(t);
      const stage = this.stages.get(t);
      if (stage) this.staging.delete(stage.key);
      this.stages.delete(t);
    }
  }

  serve(token: string, res: ServerResponse): void {
    const file = this.reads.get(token);
    let size: number | null = null;
    try {
      if (file) size = statSync(file).size;
      const now = new Date();
      if (file) utimesSync(file, now, now);
    } catch {
      size = null;
    }
    if (!file || size === null) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("no kept copy for that token\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/x-tar", "content-length": size });
    // A copy trimmed between the check and the open ends the response short, which the pod reads as not whole.
    createReadStream(file)
      .on("error", () => res.destroy())
      .pipe(res);
  }

  /** What a landing's pod sends back: kept aside only whole, at the length it said, and within `mostBytes`. */
  receive(token: string, req: IncomingMessage, res: ServerResponse): void {
    const answer = (code: number, text: string) => {
      if (res.headersSent) return;
      res.writeHead(code, { "content-type": "text/plain" });
      res.end(`${text}\n`);
    };
    const stage = this.stages.get(token);
    const length = Number(req.headers["content-length"]);
    if (!stage || stage.done) {
      req.resume();
      answer(404, "no check is staging a keep on that token");
      return;
    }
    if (!Number.isSafeInteger(length) || length <= 0 || length > this.mostBytes) {
      req.resume();
      answer(413, `a kept copy says its length, at most ${+(this.mostBytes / 1024 ** 3).toFixed(2)} GiB`);
      return;
    }
    const tmp = `${stage.file}.${randomBytes(6).toString("hex")}.part`;
    const out = createWriteStream(tmp);
    let size = 0;
    let failed = false;
    // Acts once, and removes the `.part` only once its stream has closed: one destroyed before its open completes still creates the file (AFK-6884).
    const fail = (why: string) => {
      if (failed) return;
      failed = true;
      req.unpipe(out);
      req.resume();
      const drop = () => {
        rmSync(tmp, { force: true });
        answer(400, why);
      };
      if (out.closed) drop();
      else {
        out.once("close", drop);
        out.destroy();
      }
    };
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > length) fail(`it ran past the ${length} bytes it said`);
    });
    req.on("aborted", () => fail("it was cut short"));
    out.on("error", (e) => fail(`the agent could not write it: ${e.message}`));
    out.on("finish", () => {
      if (failed) return;
      if (size !== length) return fail(`it was ${size} bytes of the ${length} it said`);
      renameSync(tmp, stage.file);
      stage.done = true;
      // A keyed check's output is staged under its landing too (AFK-4128): a link, beside the commit it was made at.
      if (stage.also) {
        try {
          writeFileSync(`${stage.also.file.slice(0, -".tar".length)}.json`, JSON.stringify({ from: stage.also.from }));
          if (!existsSync(stage.also.file)) linkSync(stage.file, stage.also.file);
          stage.staged = true;
        } catch {
          rmSync(`${stage.also.file.slice(0, -".tar".length)}.json`, { force: true });
        }
      }
      answer(200, "staged");
    });
    req.pipe(out);
  }

  /** Publish a landing's staged copies, or discard them. */
  settle(clientId: string, landing: string, publish: boolean): { published: number; discarded: number } {
    const prefix = `${keepStageOf(clientId, landing)}-`;
    let published = 0;
    let discarded = 0;
    for (const f of readdirSync(path.join(this.dir, "staged"))) {
      if (!f.startsWith(prefix) || !f.endsWith(".tar")) continue;
      const from = path.join(this.dir, "staged", f);
      // A keyed check's commit goes with its archive (AFK-4128), written before it so a published copy always has one.
      const meta = `${from.slice(0, -".tar".length)}.json`;
      const key = f.slice(prefix.length, -".tar".length);
      if (publish) {
        if (existsSync(meta)) renameSync(meta, `${this.kept(key).slice(0, -".tar".length)}.json`);
        renameSync(from, this.kept(key));
        published++;
      } else {
        rmSync(meta, { force: true });
        rmSync(from, { force: true });
        discarded++;
      }
    }
    // What a run's checks kept for each other goes with its run, whatever its end (AFK-4127).
    for (const f of readdirSync(path.join(this.dir, "outputs"))) {
      if (!f.startsWith(prefix)) continue;
      rmSync(path.join(this.dir, "outputs", f), { force: true });
      discarded++;
    }
    if (published > 0) this.trim();
    return { published, discarded };
  }

  /** Staged copies nobody settled, and parts a life cut short left, go after `KEEP_STAGE_TTL_MS`; then the kept are trimmed. */
  sweep(now = Date.now()): void {
    for (const dir of [path.join(this.dir, "staged"), path.join(this.dir, "outputs")]) {
      for (const f of readdirSync(dir)) {
        const file = path.join(dir, f);
        if (now - statSync(file).mtimeMs > KEEP_STAGE_TTL_MS) rmSync(file, { force: true });
      }
    }
    this.trim();
  }

  /** Past the disk's share, the kept copies read least lately go first. */
  trim(): void {
    const cap = this.shareBytes();
    const dir = path.join(this.dir, "kept");
    const all = readdirSync(dir)
      .filter((f) => f.endsWith(".tar"))
      .map((f) => ({ file: path.join(dir, f), stat: statSync(path.join(dir, f)) }))
      .sort((a, b) => b.stat.atimeMs - a.stat.atimeMs);
    let total = 0;
    for (const k of all) {
      total += k.stat.size;
      if (total <= cap) continue;
      const key = path.basename(k.file, ".tar");
      const layer = this.layer(key);
      rmSync(k.file, { force: true });
      // A keyed check's commit goes with it (AFK-4128), and the image made of it (AFK-5239).
      rmSync(`${k.file.slice(0, -".tar".length)}.json`, { force: true });
      this.dropLayer(key);
      this.dropLayerTry(key);
      this.trimmed?.(key, layer);
    }
  }
}

/** How long a pod's container ran, start to end, where it ended (AFK-4099). */
export function ranFor(pod: Record<string, any>, name: string): number | null {
  const all = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
  const t = all.find((c: any) => c.name === name)?.state?.terminated;
  const ms = t ? Date.parse(t.finishedAt) - Date.parse(t.startedAt) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** Why no node has taken a pod yet, as its PodScheduled condition says; null once one has, or where it says nothing yet. */
export function unscheduledOf(pod: Record<string, any>): string | null {
  if (pod.spec?.nodeName) return null;
  const c = (pod.status?.conditions ?? []).find((x: any) => x.type === "PodScheduled");
  return c && c.status !== "True" ? String(c.message ?? c.reason ?? "unscheduled") : null;
}

/**
 * When a check's pod ran (AFK-4131): its creation, then each container that
 * started, init containers first, as the pod's statuses record them. Null
 * where the pod has no creation time to count from.
 */
export function timesOf(pod: Record<string, any>): CheckTimes | null {
  const podAt = pod.metadata?.creationTimestamp;
  if (typeof podAt !== "string") return null;
  const steps: CheckTimes["steps"] = [];
  for (const c of [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]) {
    const t = c?.state?.terminated ?? c?.lastState?.terminated;
    const startedAt = t?.startedAt ?? c?.state?.running?.startedAt;
    if (typeof c?.name !== "string" || typeof startedAt !== "string") continue;
    steps.push({ name: c.name, startedAt, endedAt: typeof t?.finishedAt === "string" ? t.finishedAt : null });
  }
  // The node it ran on and the runtime it ran under (AFK-4595): null under the cluster's default.
  const node = typeof pod.spec?.nodeName === "string" && pod.spec.nodeName ? { node: pod.spec.nodeName as string } : {};
  // With what its tree container stamped of each fetch (AFK-14220).
  return { podAt, steps, ...node, runtime: typeof pod.spec?.runtimeClassName === "string" && pod.spec.runtimeClassName ? pod.spec.runtimeClassName : null, ...fetchesOf(pod) };
}

/**
 * A check's times with what its container said of the pressure (AFK-4595),
 * and its output less the line that said it.
 */
export function withPressure(times: CheckTimes | null, output: string): { times: CheckTimes | null; output: string } {
  const said = pressureOf(output, times?.runtime ?? null);
  return { times: times && said.pressure ? { ...times, pressure: said.pressure } : times, output: said.output };
}

/** How what a check keeps went (AFK-4127): whether it is on the disk for its run, and keep-out's last word where it isn't. */
export function outputsBack(file: string, said: string, staged = false): CheckOutputsBack {
  // Staged under its landing for its key too (AFK-4128), to be published once the landing lands.
  if (existsSync(file)) return { sent: true, note: null, ...(staged ? { staged: true } : {}) };
  const last = said.trim().split("\n").pop() ?? "";
  return { sent: false, note: last.replace(/^\[afk\] /, "") || "keep-out said nothing" };
}

/** How a check's keep went, from its tokens, its pod and what `keep-fetch`, or `keep-copy` from the copy's image (AFK-5239), said. */
export function keepBack(
  keep: { tokens: { read: string | null; stage: string | null; layer?: string | null } | null; note: string | null },
  pod: Record<string, any> | null,
  fetched: string,
  keeps: Keeps | null,
): CheckKeepBack {
  const copied = !!keep.tokens?.layer && [KEEP_COPIED, KEEP_LINKED].some((w) => fetched.includes(w)) && statusOf(pod ?? {}, "keep-copy")?.state?.terminated?.exitCode === 0;
  const restored = copied || (!!keep.tokens?.read && fetched.includes(KEEP_RESTORED) && statusOf(pod ?? {}, "keep-fetch")?.state?.terminated?.exitCode === 0);
  const staged = !!keep.tokens?.stage && !!keeps?.stages.get(keep.tokens.stage)?.done;
  const note = restored || staged ? null : keep.tokens?.layer ? "the kept copy couldn't be copied from its image" : keep.tokens?.read ? "the kept copy didn't arrive whole" : keep.tokens?.stage ? "what setup made never reached the agent whole" : keep.note;
  return { restored, staged, note };
}

/** How long a failed Roles Anywhere trade waits before it is tried again, unless its certificate changes (AFK-3892). */
export const RA_RETRY_MS = 2 * 60_000;
/** A Roles Anywhere slot's certificate and key as the gateway's credentials hold them, or why a trade can't be tried for want of a half (AFK-15210). */
function slotHalves(held: Record<string, string>, t: { certificate: string; privateKey: string }): { certificate: string; key: string } | { missing: string } {
  const text = (k: string) => (held[k] ? Buffer.from(held[k], "base64").toString("utf8") : null);
  const certificate = text(t.certificate);
  const key = text(t.privateKey);
  if (certificate && key) return { certificate, key };
  const half = certificate ? "private key" : key ? "certificate" : "certificate or private key";
  return { missing: `the gateway's credentials hold no ${half} for it` };
}

/** How often a trade that keeps failing for the same reason is logged again (AFK-15210). */
export const RA_LOG_MS = 60 * 60_000;

/**
 * A build asking for a BuildKit's turn (AFK-4217): whose it is and what,
 * which the line tells the builds behind it only where they are of the same
 * product, since one BuildKit serves several products, and the open one
 * several clients.
 */
export interface BuildTurn {
  clientId: string;
  product: string;
  sha: string;
  /** What it builds, as a sentence names it: `a toolchain`, `a release's images`. */
  kind: string;
}

/**
 * Each BuildKit's line of builds (AFK-4217): one build at a time, the rest
 * waiting in the order they asked, since two afk builds in one BuildKit run
 * it out of memory, and an OOM fails every build in it. The head of a line
 * holds the turn; a build waiting past `maxWaitMs` leaves the line and
 * fails, saying what it waited behind, rather than run after its hub has
 * stopped waiting for it. A build its hub gives a longer wait (`capMs`, an
 * environment's, AFK-7862) keeps its place while the line ahead moves: it
 * leaves only once nothing ahead has moved for `maxWaitMs`, or once it has
 * waited `capMs`.
 */
export class BuildKitTurns {
  lines = new Map<string, { turn: BuildTurn; since: number; go: () => void; told: (line: string) => void; shown: string; keeps: boolean; moved?: () => void }[]>();
  /** The turns each BuildKit gave, newest last, at most {@link HELD_KEPT} (AFK-5146). */
  held = new Map<string, { turn: BuildTurn; at: number }[]>();

  readonly maxWaitMs: number;
  readonly now: () => number;

  constructor(maxWaitMs = BUILDKIT_WAIT_MS, now = () => Date.now()) {
    this.maxWaitMs = maxWaitMs;
    this.now = now;
  }

  /**
   * What a waiting build is told of the line ahead of it: the build that
   * holds the turn, named only where it is the same product's, how many are
   * ahead, and where it `keeps` its place while the line moves (AFK-7862),
   * that it does.
   */
  static waiting(buildkit: string, me: BuildTurn, ahead: { turn: BuildTurn }[], since: number, keeps = false): string {
    const head = ahead[0].turn;
    const behind = head.clientId === me.clientId && head.product === me.product ? `${head.kind} of ${head.product} at ${head.sha.slice(0, 7)}` : "another build";
    return `waiting for ${buildkit} behind ${behind} since ${new Date(since).toISOString().slice(11, 16)} UTC, ${ahead.length} ahead${keeps ? ", keeping its place while the line moves" : ""}`;
  }

  /**
   * Wait for `buildkit`'s turn, telling `told` what the wait is behind each
   * time the line ahead moves, the BuildKit called `shown`, and answer with
   * the turn's release, which a build calls once it is done with the
   * BuildKit, however it ended. Given `capMs`, longer than `maxWaitMs`, it
   * waits while the line ahead moves, up to `capMs` (AFK-7862).
   */
  async take(buildkit: string, turn: BuildTurn, told: (line: string) => void = () => {}, shown = buildkit, capMs?: number): Promise<{ release: () => void; waitedMs: number }> {
    const keeps = capMs !== undefined && capMs > this.maxWaitMs;
    const line = this.lines.get(buildkit) ?? [];
    this.lines.set(buildkit, line);
    const since = this.now();
    let go!: () => void;
    const reached = new Promise<"turn">((resolve) => (go = () => resolve("turn")));
    const me: { turn: BuildTurn; since: number; go: () => void; told: (line: string) => void; shown: string; keeps: boolean; moved?: () => void } = { turn, since, go, told, shown, keeps };
    line.push(me);
    const release = () => {
      const at = line.indexOf(me);
      if (at < 0) return;
      line.splice(at, 1);
      if (line.length === 0) this.lines.delete(buildkit);
      else if (at === 0) line[0].go();
      // Each build still waiting behind it hears where it now stands, and the line ahead of it has moved.
      for (const [i, w] of line.entries()) {
        if (i < at) continue;
        w.moved?.();
        // Each in the words of its own ask, whoever's turn ended.
        if (i > 0) w.told(BuildKitTurns.waiting(w.shown, w.turn, line.slice(0, i), w.since, w.keeps));
      }
    };
    if (line.length === 1) {
      this.given(buildkit, turn);
      return { release, waitedMs: 0 };
    }
    told(BuildKitTurns.waiting(shown, turn, line.slice(0, -1), since, keeps));
    let timer: NodeJS.Timeout | undefined;
    let capTimer: NodeJS.Timeout | undefined;
    const out = new Promise<"out" | "cap">((resolve) => {
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => resolve("out"), this.maxWaitMs);
      };
      arm();
      // One that keeps its place waits `maxWaitMs` from the line's last move, and `capMs` in all.
      if (keeps) {
        me.moved = arm;
        capTimer = setTimeout(() => resolve("cap"), capMs);
      }
    });
    try {
      const ended = await Promise.race([reached, out]);
      if (ended !== "turn") {
        const at = line.indexOf(me);
        const why = at > 0 ? BuildKitTurns.waiting(shown, turn, line.slice(0, at), since) : `waiting for ${shown}`;
        release();
        if (ended === "cap") throw new Error(`gave up ${why}: no turn in ${Math.round(capMs! / 60_000)} minutes, the most its hub waits for it, so it built nothing`);
        throw new Error(`gave up ${why}: no turn in ${Math.round(this.maxWaitMs / 60_000)} minutes, so it built nothing`);
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(capTimer);
      me.moved = undefined;
    }
    this.given(buildkit, turn);
    return { release, waitedMs: this.now() - since };
  }

  given(buildkit: string, turn: BuildTurn): void {
    const held = this.held.get(buildkit) ?? [];
    held.push({ turn, at: this.now() });
    this.held.set(buildkit, held.slice(-HELD_KEPT));
  }

  /**
   * What else held `buildkit`, called `shown`, since the last turn of `me`'s
   * kind before the one it holds now (AFK-5146): each build of `me`'s client
   * by its kind and product, another client's only as that.
   */
  heldSince(buildkit: string, me: BuildTurn, shown = buildkit): string {
    const held = (this.held.get(buildkit) ?? []).slice(0, -1);
    const last = held.map((h) => h.turn.kind).lastIndexOf(me.kind);
    const others = held.slice(last + 1);
    const at = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    const from = last >= 0 ? `since the last ${me.kind.replace(/^an? /, "")} at ${at(held[last].at)} UTC` : "since this agent started";
    if (others.length === 0) return `${from}, ${shown} built nothing else`;
    const words = others.map((h) => (h.turn.clientId === me.clientId ? `${h.turn.kind} of ${h.turn.product}${h.turn.sha ? ` at ${h.turn.sha.slice(0, 7)}` : ""}` : "another client's build") + ` (${at(h.at)})`);
    return `${from}, ${shown} also built ${words.join(", ")}`;
  }
}

/** How many turns {@link BuildKitTurns} keeps of each BuildKit. */
export const HELD_KEPT = 50;

/** The architecture of the node this agent runs on, as an image index names it. */
export function nodeArch(arch: string = process.arch): string {
  return arch === "x64" ? "amd64" : arch;
}

/**
 * What an image's own config says it runs as (AFK-4392): its `User`, and the
 * `PATH` in its `Env`, for `arch` where the digest names an index of several
 * platforms. `manifest` reads a manifest by digest with an accept header,
 * `blob` a blob. Throws where the image or its config can't be read.
 */
export async function imageRunsAs(
  manifest: (reference: string, accept: string) => Promise<{ body: Buffer; type: string }>,
  blob: (digest: string) => Promise<Buffer>,
  digest: string,
  arch: string,
): Promise<{ user: string; path: string | null }> {
  let read = await manifest(digest, MANIFEST_TYPES);
  let doc = JSON.parse(read.body.toString("utf8")) as { mediaType?: string; manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[]; config?: { digest?: string } };
  if (Array.isArray(doc.manifests)) {
    const one = (doc.manifests ?? []).find((m) => m.platform?.os === "linux" && m.platform?.architecture === arch);
    if (!one) throw new Error(`${digest.slice(0, 19)} has no linux/${arch} image`);
    read = await manifest(one.digest, MANIFEST_TYPES);
    doc = JSON.parse(read.body.toString("utf8"));
  }
  const configDigest = doc.config?.digest;
  if (!configDigest || !/^sha256:[0-9a-f]{64}$/.test(configDigest)) throw new Error(`${digest.slice(0, 19)}'s manifest names no config`);
  const config = (JSON.parse((await blob(configDigest)).toString("utf8")) as { config?: { User?: string; Env?: string[] } }).config ?? {};
  const env = (config.Env ?? []).find((e) => e.startsWith("PATH="));
  return { user: String(config.User ?? ""), path: env ? env.slice("PATH=".length) : null };
}

/**
 * PUT a stream to the cell's Zot, piped into node's own request so it is
 * read only as fast as the Zot takes it (AFK-5344): `fetch` reads a request
 * body as fast as the disk gives it and holds what the Zot hasn't taken, so
 * a kept copy over the agent's memory killed it. Answers the status.
 */
export function zotPutStream(url: URL, headers: Record<string, string>, body: Readable): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "http:" ? httpRequest : httpsRequest)(url, { method: "PUT", headers }, (res) => {
      res.resume();
      res.on("end", () => {
        // A Zot that answered before taking the whole body has refused it.
        body.destroy();
        resolve(res.statusCode ?? 0);
      });
      res.on("error", reject);
    });
    req.on("error", (e) => {
      body.destroy();
      reject(e);
    });
    body.on("error", (e) => req.destroy(e));
    body.pipe(req);
  });
}

/** What {@link clearAttestationHost} reads and writes: one repository of the cell's Zot, each statement streamed. */
export interface AttestationStore {
  manifest(digest: string): Promise<{ body: Buffer; type: string }>;
  blob(digest: string): Promise<AsyncIterable<Buffer>>;
  putBlob(digest: string, size: number, body: Readable): Promise<void>;
  putManifest(reference: string, body: Buffer, type: string): Promise<void>;
}

type Descriptor = { mediaType?: string; digest: string; size: number; annotations?: Record<string, string> };

const blobDigest = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/**
 * A stream with each of `from` put as `to` as it passes, holding back no
 * more than the longest `from` less a byte between chunks, so a statement
 * is never gathered whole. `count` is told each one put.
 */
export async function* replacedAsRead(src: AsyncIterable<Buffer>, from: string[], to: string, count: () => void = () => {}): AsyncIterable<Buffer> {
  const longest = Math.max(...from.map((f) => Buffer.byteLength(f)));
  const put = Buffer.from(to);
  let carry = Buffer.alloc(0);
  for await (const chunk of src) {
    const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const out: Buffer[] = [];
    let at = 0;
    for (;;) {
      const hits = from.map((f) => ({ i: buf.indexOf(f, at), n: Buffer.byteLength(f) })).filter((h) => h.i >= 0);
      if (!hits.length) break;
      const first = hits.reduce((x, y) => (y.i < x.i ? y : x));
      out.push(buf.subarray(at, first.i), put);
      at = first.i + first.n;
      count();
    }
    const keep = Math.max(at, buf.length - (longest - 1));
    out.push(buf.subarray(at, keep));
    carry = Buffer.from(buf.subarray(keep));
    const piece = Buffer.concat(out);
    if (piece.length) yield piece;
  }
  if (carry.length) yield carry;
}

/** A statement's head, where in-toto puts the subject, read alone so an SBOM is never parsed whole. */
const HEAD_BYTES = 64 << 10;

/** What one pass over a statement found: its digest, size and subjects as rewritten, how many it put, and whether the host is still in it. */
async function statementRead(src: AsyncIterable<Buffer>, from: string[], name: string): Promise<{ digest: string; size: number; put: number; named: boolean; subjects: string[]; before: string[] }> {
  const raw: Buffer[] = [];
  let rawBytes = 0;
  async function* noted(): AsyncIterable<Buffer> {
    for await (const c of src) {
      if (rawBytes < HEAD_BYTES) raw.push(Buffer.from(c.subarray(0, HEAD_BYTES - rawBytes)));
      rawBytes += c.length;
      yield c;
    }
  }
  const hash = createHash("sha256");
  let size = 0;
  let put = 0;
  let named = false;
  let tail = Buffer.alloc(0);
  const head: Buffer[] = [];
  let headBytes = 0;
  for await (const piece of replacedAsRead(noted(), from, "pkg:docker/", () => put++)) {
    hash.update(piece);
    size += piece.length;
    const seen = Buffer.concat([tail, piece]);
    if (seen.includes(name)) named = true;
    tail = Buffer.from(seen.subarray(Math.max(0, seen.length - (name.length - 1))));
    if (headBytes < HEAD_BYTES) head.push(Buffer.from(piece.subarray(0, HEAD_BYTES - headBytes)));
    headBytes += piece.length;
  }
  return { digest: `sha256:${hash.digest("hex")}`, size, put, named, subjects: subjectsOf(head), before: subjectsOf(raw) };
}

/** The subjects a statement's head names. */
function subjectsOf(head: Buffer[]): string[] {
  const list = /"subject"\s*:\s*(\[[^\]]*\])/.exec(Buffer.concat(head).toString("utf8").slice(0, HEAD_BYTES))?.[1];
  return list ? (JSON.parse(list) as { name?: string }[]).map((s) => String(s.name ?? "")) : [];
}

/**
 * Clear the cell's Zot host from a release image BuildKit pushed (AFK-12631):
 * BuildKit names each attestation's subject from the push name, as
 * `pkg:docker/<host>/release/<name>@<tag>`, so each in-toto statement of the
 * index's attestation manifests is put back as
 * `pkg:docker/release/<name>@<tag>`, under new attestation manifests and a
 * new index at `tag`. Only attestations pass through the agent, each
 * streamed twice, once to read its digest and once to push it, never held
 * whole: each image manifest and layer keeps its digest, and BuildKit
 * pushed every layer. Refused where any statement, manifest or the index
 * still names the host. Answers the index to release, BuildKit's own where
 * nothing named the host, and the subjects before and after.
 */
export async function clearAttestationHost(store: AttestationStore, digest: string, tag: string, host: string): Promise<{ digest: string; before: string[]; after: string[] }> {
  const name = host.split(":")[0];
  const forms = [...new Set([host, host.replace(":", "%3A"), host.replace(":", "%3a")])].map((h) => `pkg:docker/${h}/`);
  const c: HostClearing = { store, forms, name, refused: (what) => new Error(`${what} of ${digest.slice(0, 19)} names the cell's Zot host, so it isn't released`), before: [], after: [] };
  const index = await store.manifest(digest);
  if (index.body.includes(name)) throw c.refused("the index");
  const top = JSON.parse(index.body.toString("utf8")) as { manifests?: Descriptor[] };
  let changed = false;
  for (const d of top.manifests ?? []) if (d.annotations?.["vnd.docker.reference.type"] === "attestation-manifest") changed = (await attestationCleared(c, d)) || changed;
  if (!changed) return { digest, before: c.before, after: c.after };
  const body = Buffer.from(JSON.stringify(top));
  await store.putManifest(tag, body, index.type || "application/vnd.oci.image.index.v1+json");
  return { digest: blobDigest(body), before: c.before, after: c.after };
}

/** What a release image's build output says of its attestations: `✓ <name>'s attestations name ` and each distinct subject, one per platform, in order, and the index where the clearing made a new one. */
export function attestationsLine(name: string, digest: string, cleared: { digest: string; after: string[] }): string {
  const subjects = [...new Set(cleared.after)];
  const named = subjects.length ? (subjects.length === 1 ? subjects[0] : `${subjects.slice(0, -1).join(", ")} and ${subjects.at(-1)}`) : "no subject";
  return `✓ ${name}${ATTESTATIONS_MARK}${named}${cleared.digest === digest ? "" : `, under the index ${cleared.digest.slice(0, 19)}`}`;
}

/** One clearing of {@link clearAttestationHost}: where it reads and writes, what it puts back, and the subjects it read. */
interface HostClearing {
  store: AttestationStore;
  forms: string[];
  name: string;
  refused: (what: string) => Error;
  before: string[];
  after: string[];
}

/** One attestation manifest of the index with each statement cleared, put under its new digest, which `d` then names; whether it changed. */
async function attestationCleared(c: HostClearing, d: Descriptor): Promise<boolean> {
  const att = await c.store.manifest(d.digest);
  if (att.body.includes(c.name)) throw c.refused("an attestation manifest");
  const m = JSON.parse(att.body.toString("utf8")) as { layers?: Descriptor[] };
  let rewrote = false;
  for (const l of m.layers ?? []) rewrote = (await statementCleared(c, l)) || rewrote;
  if (!rewrote) return false;
  const body = Buffer.from(JSON.stringify(m));
  d.digest = blobDigest(body);
  d.size = body.length;
  await c.store.putManifest(d.digest, body, att.type || d.mediaType || "application/vnd.oci.image.manifest.v1+json");
  return true;
}

/** One statement streamed once to read it, refused where the host stays in it, and streamed again to push it as rewritten, which `l` then names; whether it changed. */
async function statementCleared(c: HostClearing, l: Descriptor): Promise<boolean> {
  const read = await statementRead(await c.store.blob(l.digest), c.forms, c.name);
  c.before.push(...read.before);
  if (read.named) throw c.refused("an attestation's statement, past its subject,");
  c.after.push(...read.subjects);
  if (read.put === 0) return false;
  await c.store.putBlob(read.digest, read.size, Readable.from(replacedAsRead(await c.store.blob(l.digest), c.forms, "pkg:docker/")));
  l.digest = read.digest;
  l.size = read.size;
  return true;
}

/** The manifests the cell's Zot is asked for: an index or an image's, OCI or Docker. */
/** A manifest as {@link Agent.zotManifest} reads it. */
type ZotManifest = { digest: string; manifests: string[]; blobs: { digest: string; size: number }[] };
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** The tag a release something holds is kept by in the cell's Zot (AFK-10747), as the hub's `heldTag` names it. */
const HELD_TAG = /^_held-[0-9a-f]{12}$/;

const MANIFEST_TYPES = "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json";

/** How long a kept copy's image, once read in the cell's Zot, is named without reading it again (AFK-5239). */
const KEEP_LAYER_SEEN_MS = 10 * 60_000;
/** How long a kept copy whose image couldn't be made, or was refused to every node, is fetched before the image is tried again. */
const KEEP_LAYER_RETRY_MS = 30 * 60_000;
/**
 * How long after its first failure to pull a kept copy's image in transfer a check pod waits on its kubelet's next try before it fetches the copy instead (AFK-11694).
 * One try under load: on 29 Nov 2026 the retry after the 05:39:46 failure ended at 05:40:50, about 64 s on, and a pull of the 1.3 GB image under load took 112 s,
 * so 2.5 minutes covers one retry with room (tech lead AFK-11743's answer on AFK-11694). Each installation can set it in CELL_KEEP_PULL_WAIT_MS.
 */
const KEEP_PULL_WAIT_MS = Number(process.env.CELL_KEEP_PULL_WAIT_MS ?? 150_000);
/**
 * How long a node whose kubelet failed a kept copy's image, its next try included, fetches at a pod's first failed pull rather than waiting on that try (AFK-11694).
 * It spares a node whose transfers keep failing a 2.5-minute wait for each pod, while a node past it tries the image again within minutes, against the 30 minutes
 * of fetching (147 to 189 s a pod with two or three at once, 29 Nov 2026) the cell-wide hold cost; 5 minutes was the Do's proposal, which tech lead AFK-11743
 * accepted on AFK-11694. Each installation can set it in CELL_KEEP_NODE_HOLD_MS.
 */
const KEEP_NODE_HOLD_MS = Number(process.env.CELL_KEEP_NODE_HOLD_MS ?? 5 * 60_000);
/** When a check pod's kept copy's image was first seen failing to pull, and what the cell's Zot said of it then (AFK-11694). */
type KeepPulled = { seenAt: number | null; zot: { holds: boolean | null } | null };
/** What a check pod's fetch past a kept copy's image holds after it (AFK-11694), as the agent's log says it. */
type KeepPullHold = "image" | "gone" | "unread" | "node";
const KEEP_PULL_HOLDS: Record<KeepPullHold, string> = {
  image: "no check names the image for a while",
  gone: "the cell's Zot no longer holds it, so it is made again",
  unread: "the cell's Zot couldn't be read for it",
  node: "checks on its node fetch for a while",
};
/** Where a check pod's kept copy's image is pulled: the pod, its namespace and the image (AFK-11694). */
type KeepPullAt = { ns: string; pod: Record<string, any>; image: string };
/** What the cell's Zot said of a kept copy's image that a node failed to pull, where that sends the pod to fetch: gone, or unread (AFK-11694). */
const ZOT_SAYS = new Map<boolean | null, KeepPullHold>([
  [false, "gone"],
  [null, "unread"],
]);
/** A container's waiting message, as far as the agent keeps it. */
function pullWords(waiting: Record<string, any>): string {
  return String(waiting.message ?? "").slice(0, 300);
}
/** The node a pod is placed on, or null while none has taken it. */
function nodeOf(pod: Record<string, any>): string | null {
  return typeof pod.spec?.nodeName === "string" && pod.spec.nodeName ? pod.spec.nodeName : null;
}

/**
 * The most pages of 1000 repositories `zotCatalog` reads (AFK-10882): a
 * million repositories, past any cell's Zot by far, since a cell holds a
 * handful of repositories for each product it serves and its mirrors, and
 * short of a `Link` header that loops for ever.
 */
const CATALOG_PAGES = 1000;

/** An image `env-hold` tags in this cell's Zot: its pull reference, repository, digest and the tag it is held by. */
type EnvHeld = { ref: string; repo: string; digest: string; tag: string };

/**
 * What `env-hold` was asked to hold (AFK-10882): each ref on `host`, and
 * each on another host as elsewhere. Throws for a ref that isn't one of
 * `slug`'s environments' images by digest, or a tag that isn't `_held-` and
 * that digest's first twelve, as the hub's `heldDigestTag` names it.
 */
export function envHoldAsked(images: EnvHoldArgs["images"], slug: string, host: string): { asked: EnvHeld[]; elsewhere: string[] } {
  const asked: EnvHeld[] = [];
  const elsewhere: string[] = [];
  for (const i of images) {
    const ref = String(i.ref);
    const m = /^([^/]+)\/(products\/([^/]+)\/env-[a-z0-9][a-z0-9._-]{0,62})@sha256:([0-9a-f]{64})$/.exec(ref);
    if (!m || m[3] !== slug) throw new Error(`${ref} is not an image of ${slug}'s environments by digest`);
    if (i.tag !== `_held-${m[4].slice(0, 12)}`) throw new Error(`${i.tag} is not the tag ${ref} is held by`);
    if (m[1] === host) asked.push({ ref, repo: m[2], digest: `sha256:${m[4]}`, tag: i.tag });
    else elsewhere.push(ref);
  }
  return { asked, elsewhere };
}

/**
 * Most bytes read of one container's log for `read_copy_log` (AFK-13434):
 * 5,000 lines (`CELL_READ_LINES`, read_cell's own most) at about 200 bytes,
 * a hub server's usual line, so a whole tail comes back while a container
 * writing long lines can't grow the answer past this.
 */
export const ENV_LOG_BYTES = 1024 * 1024;
/**
 * Most bytes of an `env-logs` answer, newest kept: two containers' worth,
 * since a copy's hub and its Postgres write most of its lines, and the hub
 * keeps 256 KB of it at most once it has filtered them.
 */
export const ENV_LOGS_ANSWER_BYTES = 2 * ENV_LOG_BYTES;

/** What `envLogs` gathers from each pod before it keeps the newest. */
interface EnvPodLogs {
  lines: { stamp: string; line: string }[];
  scanFull: string[];
  errors: EnvLogsResult["errors"];
}

/** A pod's name as its environment knows it: inside a virtual cluster, the name its syncer recorded, else its own. */
export function envPodName(p: Record<string, any>): string {
  const inside = p.metadata?.annotations?.["vcluster.loft.sh/object-name"];
  return typeof inside === "string" && inside.length > 0 ? inside : String(p.metadata?.name ?? "");
}

/** The newest lines in time order, at most `CELL_READ_LINES` and `ENV_LOGS_ANSWER_BYTES`, and how many were left out. */
export function newestLogLines(lines: { stamp: string; line: string }[]): { kept: string[]; cut: number } {
  const sorted = [...lines].sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
  const kept: string[] = [];
  let bytes = 0;
  for (let i = sorted.length - 1; i >= 0 && kept.length < CELL_READ_LINES; i--) {
    const size = Buffer.byteLength(sorted[i].line) + 1;
    if (bytes + size > ENV_LOGS_ANSWER_BYTES) break;
    bytes += size;
    kept.push(sorted[i].line);
  }
  return { kept: kept.reverse(), cut: sorted.length - kept.length };
}

export class Agent {
  cfg: Config;
  kube: Kube;
  /** What it keeps of its checks' setups (AFK-4099); null where the chart gives it no disk. */
  keeps: Keeps | null;
  /** Kept copies' images (AFK-5239): when each was last read in the cell's Zot, a pull of one refused to every node, and those being made, one at a time; a failure to make one is on the keep disk (AFK-5344). */
  keepLayerSeen = new Map<string, number>();
  keepLayerUnpulled = new Map<string, { at: number; why: string }>();
  /** Each node whose pull of a kept copy's image failed on it alone, its kubelet's next try included (AFK-11694). */
  keepNodeUnpulled = new Map<string, { at: number; why: string }>();
  keepLayerMaking = new Map<string, Promise<void>>();
  keepLayerQueue: Promise<void> = Promise.resolve();
  identity: Identity | null = null;
  /** Its own calls to the hub: polls, progress, pod ends, trees and recordings. */
  https: HttpsAgent | null = null;
  /** How long a tree's download waits on the hub for its next bytes. */
  treeIdleMs = 120_000;
  /**
   * What its forwarders carry to the hub (AFK-7287), on sockets of their own:
   * runners' long polls and long harness calls once filled the 32 sockets
   * the pool above had, and every hello, event and boot behind them waited.
   */
  forwards: HttpsAgent | null = null;
  /** Runner requests the forwarder holds, and when it last said one waited. */
  runnersHeld = 0;
  runnerWaitSaidAt = 0;
  jwtAt = new Map<string, number>();
  served = new Map<string, CellClient>();
  /**
   * The clients it holds namespaces for that its hub neither assigns it nor
   * has released from it (AFK-3154), with those namespaces: kept, and said
   * at each hello. Null until its first reconcile, when it says nothing.
   */
  unclaimed: CellUnclaimed[] | null = null;
  /** What its last hello said of them, so a change is said at once rather than at the next hello. */
  unclaimedSaid = "";
  /** The clients whose stale release it last logged as ignored (AFK-3227), so each is said once. */
  staleSaid = new Set<string>();
  /** The clients whose AFK-2626 Do quota this life has removed, under Kubernetes placement (AFK-2627). */
  doQuotaGone = new Set<string>();
  /** Each reader's password and hash on the cell's Zot (AFK-6259), by user, once read from its Secret; and what the agent last wrote of them. */
  zotPasswords: Map<string, { password: string; hash: string }> | null = null;
  readersWritten = "";
  /** Each served client's reader, by client, for the pull secrets of its namespaces and environments. */
  pulls = new Map<string, ZotPull>();
  /** The clients whose environments' namespaces hold their pull secret since this agent started. */
  pullsInEnvironments = new Set<string>();
  /** The clients whose environments' NetworkPolicies are this agent's own since it started (AFK-2489). */
  policiesInEnvironments = new Set<string>();
  /** The namespaces each start-up pass left to an install, by client: what its next reconcile writes (AFK-8165). */
  pullsLeft = new Map<string, Set<string>>();
  policiesLeft = new Map<string, Set<string>>();
  /** Each environment's namespace with an install under way, by how many (AFK-8165). */
  envInstalls = new Map<string, number>();
  /** Each environment's namespace a start-up pass is writing now, settled once it has (AFK-8165). */
  envPasses = new Map<string, Promise<void>>();
  /** The tasks this agent runs now, by id: each hello says them, so the hub fails one a restart lost (AFK-1273). */
  held = new Set<string>();
  upgrading = false;
  /** When it upgraded itself or was told to stop, so it takes no more tasks while its pod is replaced (AFK-4382). */
  replacing: number | null = null;
  /** What the node fence's set last held as this agent read or wrote it, or why it couldn't be kept, so each change is said once (AFK-6291). */
  nodeFenceSaid = "";
  nodeFenceBusy = false;
  /** Why Zot's disk last couldn't be read, so the same reason is logged once. */
  registryDiskError: string | null = null;
  /** Each BuildKit's disk as last read when a build took its turn (AFK-6222), by client id, `open` for the cell's own: said at each hello. */
  buildkitDisks = new Map<string, BuildkitDisk>();
  /** A version whose upgrade failed, and when: tried again only after half an hour. */
  failedUpgrade: { version: string; at: number } | null = null;
  /** The last chart it refused as unsigned (AFK-3764), which its mark names (AFK-6062). */
  unsignedRefused: { version: string; why: string } | null = null;
  /** The helm its self-upgrade runs: the chart's /tools/helm, a stand-in under test (AFK-6062). */
  helm = "/tools/helm";
  /** The kubectl an environment's helm lock is read and cleared with (AFK-6145): the chart's /tools/kubectl, a stand-in under test. */
  kubectl = "/tools/kubectl";
  /** The buildctl an image is built with ({@link Agent.buildctl}): the image's /tools/buildctl, a stand-in under test (AFK-10584). */
  buildctlBin = "/tools/buildctl";
  /** The bundle {@link writeBuildctlCa} writes for buildctl on its first build, null where the cell trusts no upstream CA; undefined until then. */
  buildctlCa: string | null | undefined = undefined;
  /**
   * The environment releases a helm run of this agent's has under way, by
   * where/namespace/release (AFK-6145): how many calls hold it, and the first
   * one's clearing of an ended run's lock, which every later call waits on.
   */
  helmRuns = new Map<string, { count: number; cleared: Promise<void> }>();
  /** When it last said hello, and last wrote its mark (AFK-6062). */
  helloAt = 0;
  markedAt = 0;
  /** afk images found signed by the release key, and afk tags' digests, while the cell verifies (AFK-3764). */
  signedDigests = new Map<string, number>();
  pinnedTags = new Map<string, { digest: string; at: number }>();
  /** The bytes the webhooks' reviews have reserved of `reviewHeldBytes`, now (AFK-10612). */
  reviewsHeld = 0;
  /** The check pods this agent is watching, by namespace/name: any other is a lost one's. */
  checking = new Set<string>();
  /**
   * The checks the hub stopped (AFK-14879), by namespace/name, oldest first,
   * until the run of each ends: a stop that arrives before this agent makes
   * the check's pod ends its run unmade. Kept by count, not time, since how
   * long the hub's ask lives grows with the check's own uncapped timeout,
   * and a name is its run's own, so one kept too long stops nothing else.
   */
  stopsKept = new Set<string>();
  /**
   * When each check pod's landing became its train's head (AFK-4435), by
   * namespace/name, or null while a landing is ahead of it: as its `check`
   * task named it, and as `check-head` tells it since.
   */
  heads = new Map<string, number | null>();
  /**
   * Each check task running, by its pod's namespace/name (AFK-4042): the
   * tree it checks, the tasks its progress goes to, and its answer to come,
   * which a hub that restarted joins.
   */
  inflight = new Map<string, CheckInFlight>();
  /** Whether this agent has looked for the check pods an earlier life left running (AFK-4200): once, at its first hello. */
  rewatched = false;
  /** Ended checks' answers, and which checks it made pods for (AFK-4042). */
  checkAnswers = new CheckAnswers();
  /** Each running check's tree, fetched from the hub once for every pod that checks it (AFK-14918). */
  treeShares = new TreeShares(tmpdir(), (line) => log(line));
  /** Where those are written as they change, for the agent after it (AFK-7730); made with the agent. */
  checkRecord: CheckRecord;
  /** When this agent started: an adopt of a run older than that can't be told from one it never made (AFK-4042). */
  readonly startedAt = Date.now();
  /** Whether its last read of its own pod failed (AFK-5351), so a failure is logged once. */
  ownPodUnread = false;
  /** Its own memory, sampled from its cgroup, as per-minute peaks its hello says (AFK-12618). */
  readonly ownMemory = new OwnMemory();
  /** Its webhook path as its last dry run read it (AFK-10973), when, and the verdict its last hello said. */
  webhookPath: CellWebhookPath | null = null;
  webhookPathAt = 0;
  webhookPathSaid: string | null = null;
  webhookPathReading: Promise<void> | null = null;
  /**
   * What each running hand-back check's pod has posted (AFK-2585), by the
   * token minted for that pod alone: its directory, or why it was refused.
   */
  handBacks = new Map<string, HeldBack>();
  /**
   * What each running check's pod has posted of its declared report
   * (AFK-3178), by the same token: null until it arrives, once.
   */
  reports = new Map<string, CheckReportBack | null>();
  /**
   * Each running record run's recording (AFK-3519), by the pod's token: the
   * hub's token it goes on under, and null until it is on its way, then
   * `receiving`, then how it went.
   */
  recordings = new Map<string, { hub: string; state: null | "receiving" | CheckRecordingBack }>();
  /** The build pods this agent is watching (AFK-1070), by namespace/name: any other is a lost one's. */
  building = new Set<string>();
  /** Click op runs this agent watches (AFK-10223), by `<namespace>/<pod>`, each marked once a Stop removes its pod, and once its code is written (AFK-11666). */
  clickOpRuns = new Map<string, { stopped: boolean; coded?: boolean }>();
  /** Each BuildKit's line of builds, one at a time (AFK-4217). */
  turns = new BuildKitTurns();
  /** Each BuildKit whose disk didn't grow (AFK-11051), by name: the request it didn't grow to, until when turns leave it attached, and why. */
  detachSkips = new Map<string, { request: string; until: number; outcome: string }>();
  /** afk's release builds under way, and those that built within {@link RELEASE_KEEP_MS}, by client and commit (AFK-5290). */
  releaseBuilds = new Map<string, ReleaseBuildRun>();
  /** Each running build's push token, and the one repository it may push under (AFK-1070). */
  pushTokens = new Map<string, string>();
  /** The step forwarder (AFK-10183): each fenced build's step credential, and the worker that admits its RUN steps by it. */
  steps = new StepForwarder((client) => this.fencedBuildkitAddresses(client), Date.now, log);
  /**
   * What the installed fence doesn't yet let this agent do, by when it was
   * refused: a fence moves only by a delivery of the cell's fence target
   * (AFK-1174), which a self-upgrade never reaches. Reported to the hub,
   * which shows it on the Cells card, asked again after ten minutes, and
   * forgotten once allowed.
   */
  fenceShort = new Map<string, number>();
  /** The gateway's last orders and when they were last applied (AFK-1000). */
  gatewayAt = { digest: "", at: 0 };
  /** Its last apply's error, until one succeeds: reported to the hub with the digest (AFK-1710). */
  gatewayError: string | null = null;
  /**
   * Beside a credentials' apply refused (AFK-8614), how many credentials the
   * render found short, from the same run: the hub quiets a refusal with none
   * short. Null beside any other error, or none.
   */
  gatewayCredentialsShort: number | null = null;
  /**
   * The hour's credentials each Roles Anywhere certificate was traded for
   * (AFK-3892), by its key, with a hash of the certificate and key traded,
   * and the last trade's failure: when it was, so it is tried again only
   * after `RA_RETRY_MS`; since AFK-15210 when the failures began, the
   * account whose route signs with it, and when it was last logged, again
   * once its reason changes or `RA_LOG_MS` on. Each is told to the hub with
   * the gateway's report until a trade works.
   */
  raSessions = new Map<string, { session: RolesAnywhereSession; traded: string }>();
  raFailures = new Map<string, { why: string; at: number; traded: string; since: number; logged: number; account?: string }>();
  // Each CodeArtifact domain's token (AFK-2149), and its last failed trade.
  caTokens = new Map<string, CodeArtifactToken>();
  caFailures = new Map<string, { why: string; at: number }>();
  // Where its own role's credentials come from: EKS Pod Identity (a test stands in for it).
  roleCredentials: () => Promise<AwsCredentials> = () => podIdentityCredentials();
  /**
   * The configs it last rendered, oldest first (AFK-2972): each one's
   * generation, the orders it was rendered from, and what it waits on. A
   * render the same as one before moves that one to the end, with the newer
   * orders. What every replica serves is read against these.
   */
  gatewayWrites: { generation: string; digest: string; pending: GatewayPending[] }[] = [];
  /** The bootstrap hash it last saw on the gateway's pod template, so a render reads the Deployment only once a bootstrap differs. */
  gatewayBootstrap: string | null = null;
  /** Each rejection it last logged (AFK-10349), so a standing one is logged once. */
  rejectedLogged = new Set<string>();
  /** How it asks a replica which config it serves: the body of its `/generation`, or which listeners Envoy rejected, its `/rejected`. */
  askReplica = async (url: string): Promise<string> => (await fetch(url, { signal: AbortSignal.timeout(2_000) })).text();
  /** Its gateway replicas' memory as last read (AFK-6687), and when: read at most once a {@link GATEWAY_MEMORY_LOOK_MS}. */
  gatewayMemoryAt: { at: number; replicas: GatewayReplicaMemory[] } | null = null;
  /** How big its ConfigMap last rendered, applied or not: said at each hello (AFK-1815). */
  gatewayConfig: CellGatewayConfig | null = null;
  /** The cut its revocations were last rendered with (AFK-8986), so the log says each new one once. */
  revokedCutAt: number | null = null;
  /** The gateway CA's certificate, for sessions' pods: public, read from its Secret. */
  gatewayCa: string | null = null;
  /** The cell's resolver's address for sessions' pods (AFK-1065): its Service's cluster IP. */
  resolver: string | null = null;
  /** The same resolver's address for Dos' environments' pods (AFK-1622), on their own port. */
  envResolver: string | null = null;
  /** Its Zot's Service's cluster IP, read once, for checks' and builds' pods (AFK-1457). */
  zotAddress: string | null | undefined = undefined;
  /** Each warm pool last applied (AFK-966), so an unchanged one isn't written at every poll. */
  warmApplied = new Map<string, { body: string; at: number }>();
  /** When the cell's person class was last found, and last looked for and missed (AFK-4497). */
  personClassAt = { found: 0, missed: 0, said: null as boolean | null };
  /** The same, for the check class (AFK-5532). */
  checkClassAt = { found: 0, missed: 0, said: null as boolean | null };
  /** The same, for the fixed-room check class (AFK-14862). */
  fixedCheckClassAt = { found: 0, missed: 0, said: null as boolean | null };
  /** When the cell's verdict class was last found, and last looked for and missed (AFK-6072). */
  verdictClassAt = { found: 0, missed: 0, said: null as boolean | null };
  /** The same, for the incident class (AFK-3999). */
  incidentClassAt = { found: 0, missed: 0, said: null as boolean | null };
  /** When each of the cell's do-back classes was last found, and last looked for and missed (AFK-7449). */
  doBackClassAt = new Map<1 | 2 | 3, { found: number; missed: number; said: boolean | null }>();
  /** The same, for the standing class of its environments and BuildKit (AFK-6952). */
  standingClassAt = { found: 0, missed: 0, said: null as boolean | null };
  /** Its sessions' OOM kills not yet taken by the hub (AFK-1291), and those it has, by key, until a day has passed. */
  oomPending = new Map<string, CellOomKill>();
  oomTaken = new Map<string, number>();
  oomLookedAt = 0;
  /** Its session pods' ends (AFK-2624), by key, until the hub takes them; and those it took, kept a day. */
  podEndsPending = new Map<string, CellPodEnd>();
  podEndsTaken = new Map<string, number>();
  /** Its preempted pods' ends while their preemptors are looked for (AFK-14624), by key; and the waits before each look. */
  podEndsLooking = new Map<string, CellPodEnd>();
  preemptorWaitsMs = [0, 2_000, 5_000];
  podEndsSending = false;
  /** Each sessions namespace's Sandboxes' sessions, by pod name, as the last report read them. */
  sessionsByPod = new Map<string, Map<string, string>>();
  /** The sessions namespaces whose pods it watches. */
  podWatches = new Set<string>();
  /**
   * The warm-pod claims a start is waiting on now, by namespace and name
   * (AFK-1740): not yet orphans. Each to the pool it names, which stays while
   * the claim is in flight (AFK-3956).
   */
  claiming = new Map<string, string>();
  /** How long a start waits for its claim's Sandbox. */
  claimWaitMs = 60_000;
  /**
   * How long an environment's writes wait on the agent's own RoleBinding in a
   * namespace it has just made (AFK-4543): each API server reads bindings from
   * a watch cache, so the next write can arrive before the binding counts.
   */
  bindingWaitMs = 30_000;
  bindingPollMs = 500;
  claimsSweptAt = 0;
  /** Per gateway pod, the timestamp of the last log line shipped to the hub. */
  logSince = new Map<string, string>();
  shipping = false;

  constructor(cfg: Config, kube: Kube) {
    this.cfg = cfg;
    this.kube = kube;
    this.checkRecord = new CheckRecord(kube, cfg.namespace, cfg.cell, this.checkAnswers);
    this.keeps = null;
    // A disk it can't write keeps nothing, and stops nothing else (AFK-4099).
    try {
      if (cfg.keepDir) this.keeps = new Keeps(cfg.keepDir, cfg.keepBytes, cfg.keepMost ?? KEEP_MAX_BYTES);
      if (this.keeps) {
        this.keeps.trimmed = (key, layer) => {
          this.keepLayerSeen.delete(key);
          if (layer) this.dropKeepLayer(layer).catch((e) => log(`the kept copy ${key.slice(0, 12)}'s image stays in the cell's Zot: ${(e as Error).message}`, "warn"));
        };
      }
    } catch (e) {
      log(`keeps: ${cfg.keepDir} can't be written, so checks keep nothing: ${(e as Error).message}`, "warn");
    }
  }

  secretPath(name: string): string {
    return `/api/v1/namespaces/${this.cfg.namespace}/secrets/${name}`;
  }

  async loadIdentity(): Promise<Identity | null> {
    const s = await this.kube.get(this.secretPath(IDENTITY));
    const d = (s?.data ?? {}) as Record<string, string>;
    const read = (k: string) => (d[k] ? Buffer.from(d[k], "base64").toString("utf8") : "");
    if (!read("token") || !read("tls.key") || !read("tls.crt")) return null;
    return { cellId: read("cellId"), token: read("token"), key: read("tls.key"), certificate: read("tls.crt") };
  }

  async saveIdentity(id: Identity): Promise<void> {
    const b64 = (v: string) => Buffer.from(v).toString("base64");
    await this.kube.apply(this.secretPath(IDENTITY), {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: IDENTITY, namespace: this.cfg.namespace, labels: { [CELL_LABEL]: this.cfg.cell } },
      type: "Opaque",
      data: { cellId: b64(id.cellId), token: b64(id.token), "tls.key": b64(id.key), "tls.crt": b64(id.certificate) },
    });
    this.identity = id;
    this.usePools(id);
  }

  /**
   * Both its pools to the hub, from the identity it holds: at a start, a join
   * and each renewal. Neither caps its sockets (AFK-8991): nothing on the hub
   * counts a cell's connections, the store's connections a call holds there
   * are bounded by the store's own budget, the `git archive` a check's tree
   * runs is the hub's to bound (AFK-9651), and a cap here only made the
   * agent's next call wait behind its long ones (AFK-7287). Idle sockets kept
   * for reuse are Node's default.
   */
  usePools(id: Pick<Identity, "certificate" | "key">): void {
    this.https = new HttpsAgent({ cert: id.certificate, key: id.key, keepAlive: true });
    this.forwards = new HttpsAgent({ cert: id.certificate, key: id.key, keepAlive: true });
  }

  /** Join with the chart's token the first time; afterwards, the identity the agent keeps. */
  async ensureIdentity(): Promise<void> {
    const kept = await this.loadIdentity();
    if (kept) {
      this.identity = kept;
      this.usePools(kept);
      return;
    }
    const j = await this.kube.get(this.secretPath(JOIN));
    // Or, in a slim cell (AFK-1210), the one its pod's init container minted
    // with its own hub's key, fresh at every start until it has joined.
    const file = process.env.CELL_JOIN_TOKEN_FILE?.trim();
    const token = j?.data?.token ? Buffer.from(j.data.token, "base64").toString("utf8").trim() : file && existsSync(file) ? readFileSync(file, "utf8").trim() : "";
    if (!token) throw new Error(`no identity and no join token: install the chart with one from the hub's Add a cell…`);
    const cellId = token.split(".")[1] ?? "";
    const key = newKey();
    const join = { token, csr: certificateRequest(key, `afk-cell:${cellId}`), name: this.cfg.displayName } satisfies CellJoin;
    // A slim cell starts beside a hub still seeding (AFK-6588): an agent that
    // exited here was left to the kubelet's growing back-off, past helm's
    // wait. So a failure on the way goes again, and only a refusal throws.
    let res: any;
    for (let tries = 1; ; tries++) {
      try {
        res = await this.call(this.cfg.join, "/api/cells/join", join, false);
        break;
      } catch (e) {
        if (hubRefused(e)) throw e;
        if (tries === 1 || tries % 12 === 0) log(`join: the hub can't take it yet, trying again every ${JOIN_RETRY_MS / 1000} s: ${(e as Error).message}`, "warn");
        await sleep(JOIN_RETRY_MS);
      }
    }
    await this.saveIdentity({
      cellId: res.cellId,
      token: res.token,
      key: key.export({ type: "pkcs8", format: "pem" }).toString(),
      certificate: res.certificate,
    });
    // The join token is spent: nothing should keep it.
    await this.kube.remove(this.secretPath(JOIN)).catch(() => {});
    log(`joined as cell ${res.cellId}`);
  }

  /** Renew the certificate once a third of its life is left, with the one it holds. */
  async renewIfDue(now = Date.now()): Promise<void> {
    if (!this.identity) return;
    const cert = new X509Certificate(this.identity.certificate);
    if (renewDue(cert.validFrom, cert.validTo, now) === "ok") return;
    const key = newKey();
    const res = await this.call(this.cfg.machines, "/api/cells/agent/certificate", { csr: certificateRequest(key, `afk-cell:${this.identity.cellId}`) } satisfies CellCertificateRequest);
    await this.saveIdentity({ ...this.identity, key: key.export({ type: "pkcs8", format: "pem" }).toString(), certificate: res.certificate });
    log(`renewed its certificate, until ${res.notAfter}`);
  }

  /** A JSON POST to the hub: on the machines hostname with its certificate and token, or on the join hostname with neither. */
  call(origin: string, route: string, body: unknown, authed = true, timeoutMs = 30_000): Promise<any> {
    const url = new URL(route, origin);
    const data = JSON.stringify(body ?? {});
    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        url,
        {
          method: "POST",
          agent: authed ? this.https ?? undefined : undefined,
          timeout: timeoutMs,
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(data),
            ...(authed && this.identity ? { authorization: `Bearer ${this.identity.token}` } : {}),
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          // An answer cut off after its headers: without this, nothing settles it.
          res.on("error", reject);
          res.on("data", (c: string) => (text += c));
          res.on("end", () => {
            let parsed: any = null;
            try {
              parsed = text ? JSON.parse(text) : {};
            } catch {
              parsed = { error: text.slice(0, 300) };
            }
            if ((res.statusCode ?? 0) >= 300) reject(new HubAnswered(`${route}: ${res.statusCode} ${parsed?.error ?? ""}`.trim(), res.statusCode ?? 0));
            else resolve(parsed);
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error(`${route}: the hub did not answer`)));
      req.on("error", reject);
      req.write(data);
      req.end();
    });
  }

  /**
   * How full Zot's disk is (AFK-1813), read with `df` in its pod's `disk`
   * sidecar, which mounts the volume read-only: Zot's own image has no
   * shell. Said at each hello, so the hub can wake its ops manager before a
   * push meets a full disk; logged here from {@link REGISTRY_DISK_WARN_PCT}.
   * Null where it can't be read, as under a chart older than the sidecar,
   * which is logged once.
   */
  async registryDisk(): Promise<CellDisk | null> {
    try {
      const out = await sh("/tools/kubectl", ["-n", this.cfg.namespace, "exec", "deploy/zot", "-c", "disk", "--", "df", "-Pk", "/var/lib/registry"], { timeoutMs: 30_000 });
      const disk = parseDf(out, new Date().toISOString());
      if (!disk) throw new Error(`df said: ${out.slice(-200)}`);
      this.registryDiskError = null;
      const line = registryDiskLine(disk);
      if (line) log(`zot: ${line}`);
      return disk;
    } catch (e) {
      const message = (e as Error).message;
      if (message !== this.registryDiskError) log(`zot: its disk can't be read: ${message}`);
      this.registryDiskError = message;
      return null;
    }
  }

  /**
   * The architectures the cell's own pool runs (`poolArchitectures`), and,
   * with `next`, the architecture of the pool its sessions move to next
   * (AFK-5532), which the cell reports and builds toolchains for too.
   */
  async nodeArchitectures(next = false): Promise<string[]> {
    try {
      const own = poolArchitectures(await this.kube.list("/api/v1/nodes"), this.cfg);
      return next && this.cfg.poolNext ? [...new Set([...own, this.cfg.poolNext.arch])].sort() : own;
    } catch {
      return [];
    }
  }

  // -------------------------------------------------------------------------
  // What its cluster can do (AFK-2628).

  cluster: CellCluster | null = null;
  clusterSaid = "";
  /**
   * The pods the pools' nodes run (AFK-8992), as the cluster was last read:
   * the sessions pod limit where the chart sizes no pool. Never below one
   * node's `NODE_PODS`, since the quota refuses a pod before the scheduler
   * sees it, and a pool at no nodes would then never grow; a read that
   * finds none keeps the last figure.
   */
  nodePods = NODE_PODS;
  probing: Promise<void> | null = null;
  probedKey = "";
  /** Whether its probe found a session's cgroup keeping its memory peak (AFK-6628); null until a probe read it. */
  probedPeaks: boolean | null = null;

  /**
   * Its cluster as it is now: the API server's version and its pools' nodes,
   * read at each hello, with what its probe last found. A probe starts when
   * the version or the nodes' kubelets change, or a pool gains its first
   * node, and its finding goes with the next hello. A read the agent's role
   * doesn't grant says nothing, never stops the hello.
   */
  async readCluster(): Promise<CellCluster> {
    const [version, raw, daemonSets] = await Promise.all([
      Promise.resolve().then(() => this.kube.get("/version")).then(serverVersion).catch(() => null),
      Promise.resolve().then(() => this.kube.list("/api/v1/nodes")).catch((): Record<string, any>[] => []),
      // What each node's DaemonSets request (AFK-6479), where its fence lets it read them: unread otherwise.
      this.cfg.sessions ? Promise.resolve().then(() => this.kube.list("/apis/apps/v1/daemonsets")).catch((): null => null) : Promise.resolve(null),
    ]);
    // What the cluster's own workloads request on each node (AFK-10742), read as the DaemonSets are.
    const workloads = this.cfg.sessions ? await this.readWorkloads() : null;
    let nodes = clusterNodes(raw, this.cfg, bytesOf);
    const pods = clusterPods(raw, this.cfg);
    if (pods > 0) this.nodePods = Math.max(NODE_PODS, pods);
    if (daemonSets) {
      const daemons = daemonBytesByNode(daemonSets, raw, nodes.map((n) => n.name), bytesOf);
      nodes = nodes.map((n) => ({ ...n, daemonBytes: daemons.get(n.name) ?? 0 }));
    }
    if (workloads) {
      const held = workloadBytesByNode(workloads, raw, nodes.map((n) => n.name), bytesOf, new Map(nodes.map((n) => [n.name, n.daemonBytes ?? 0])));
      nodes = nodes.map((n) => ({ ...n, workloadBytes: held.get(n.name) ?? 0 }));
    }
    nodes = withNodeCpu(nodes, raw, daemonSets, workloads);
    const was = this.cluster;
    this.cluster = {
      version,
      nodes,
      swap: was?.swap ?? null,
      throttling: was?.throttling ?? null,
      resize: was?.resize ?? null,
      ...carriedImageVolumes(was),
      // What the probe read of memory.peak, else its nodes' kernels where sessions run on them (AFK-6628).
      peaks: this.probedPeaks ?? (this.cfg.sandbox ? null : nodesKeepPeaks(nodes)),
      unread: was ? (was.unread ?? null) : "not probed yet",
      at: new Date().toISOString(),
    };
    const key = probeKey(version, nodes);
    if (key !== this.probedKey && !this.probing) {
      this.probing = this.probeCluster(key)
        .catch((e) => log(`cluster probe: ${(e as Error).message}`, "warn"))
        .finally(() => (this.probing = null));
    }
    return this.cluster;
  }

  /**
   * The cluster's own workloads (AFK-10742): its Deployments, StatefulSets
   * and CloudNativePG clusters outside every client's namespaces, such as a
   * hub's server and afk-pg, this cell's own parts and kube-system's, which
   * no session's pod moves. Only a fence that grants the read lets it read
   * them, and a cluster without CloudNativePG has none of its clusters: null
   * where the fence refuses the read, so nothing is counted.
   */
  async readWorkloads(): Promise<Workload[] | null> {
    try {
      const [clients, deployments, statefulSets, cnpg] = await Promise.all([
        this.kube.list(`/api/v1/namespaces?labelSelector=${encodeURIComponent(CLIENT_LABEL)}`),
        this.kube.list("/apis/apps/v1/deployments"),
        this.kube.list("/apis/apps/v1/statefulsets"),
        Promise.resolve()
          .then(() => this.kube.list("/apis/postgresql.cnpg.io/v1/clusters"))
          .catch((): Record<string, any>[] => []),
      ]);
      const theirs = new Set(clients.map((n) => n.metadata?.name));
      return clusterWorkloads([...deployments, ...statefulSets], cnpg).filter((w) => !theirs.has(w.namespace));
    } catch {
      return null;
    }
  }

  /** Whether what it would say of its cluster has changed since its last hello said it. */
  clusterChanged(): boolean {
    return this.cluster !== null && clusterKey(this.cluster) !== this.clusterSaid;
  }

  /**
   * Its probe (AFK-2628): a small Burstable pod on its pool, which prints
   * its own cgroup's throttling and swap, and whether its image volume
   * mounted (AFK-10743), then is resized in place. What it
   * found goes into its report; where it couldn't say, why. The pod goes
   * whatever happens. Nothing where its pool has no node yet, so a pool
   * that scales from zero isn't woken for it.
   */
  async probeCluster(key: string): Promise<void> {
    const pods = `/api/v1/namespaces/${this.cfg.namespace}/pods`;
    const pod = `${pods}/${PROBE_POD}`;
    const found = (r: Pick<CellCluster, "swap" | "throttling" | "resize" | "unread" | "imageVolumes">) => {
      if (this.cluster) this.cluster = { ...this.cluster, ...r };
    };
    const nodes = this.cluster?.nodes ?? [];
    if (!nodes.some((n) => n.pool === "burst")) {
      // Probed again once a node comes, which changes the key.
      this.probedKey = key;
      return found({ swap: null, throttling: null, resize: null, unread: "no node in its pool yet" });
    }
    try {
      await this.kube.remove(pod);
      for (let i = 0; i < 30 && (await this.kube.get(pod)); i++) await sleep(1_000);
      const asked = probePod(this.cfg);
      const kept = keptImageVolume(asked, await this.kube.create(pods, asked));
      let reading: ReturnType<typeof probeReading> = null;
      for (const until = Date.now() + PROBE_START_MS; !reading && Date.now() < until; ) {
        await sleep(PROBE_READ_MS);
        reading = probeReading(await this.kube.text(`${pod}/log?container=probe&tailLines=5`).catch(() => ""));
      }
      if (!reading) throw new Error(`its probe pod printed nothing within ${PROBE_START_MS / 1000} s`);
      const swap = probeSwap(reading.swap, nodes.map((n) => n.swapBytes));
      const throttling = probeThrottling(reading.high);
      const peaks = probePeaks(reading.peak, reading.max);
      // Whether a session's runner, an image volume, would mount here (AFK-10743).
      const imageVolumes = imageVolumeFinding(this.cfg.sandbox, probeImageVolumes(reading.image, kept));
      if (peaks !== null) {
        this.probedPeaks = peaks;
        if (this.cluster) this.cluster = { ...this.cluster, peaks };
      }
      let resize: boolean | null = false;
      try {
        await this.kube.patch(
          `${pod}/resize`,
          { spec: { containers: [{ name: "probe", resources: { requests: { cpu: "10m", memory: PROBE_RESIZED.requests }, limits: { memory: PROBE_RESIZED.limits } } }] } },
          "strategic",
        );
        resize = await this.resizeLanded(pod, "probe", bytesOf(PROBE_RESIZED.limits), PROBE_RESIZE_MS);
      } catch (e) {
        // Refused outright: before 1.33 there is no resize to ask, and the gate may be off.
        log(`cluster probe: its resize in place was refused: ${(e as Error).message}`, "warn");
      }
      // A session's resize needs the client role's pods/resize, which only a fence delivered since grants.
      const fenceResizes = resize ? roleResizes(await this.kube.get(`/apis/rbac.authorization.k8s.io/v1/clusterroles/${this.cfg.clientRole}`).catch(() => null)) : true;
      found({
        swap,
        throttling,
        resize: resize && !fenceResizes ? null : resize,
        ...imageVolumes,
        unread: resize && !fenceResizes ? "its fence doesn't yet let it resize a session's pod" : null,
      });
      this.probedKey = key;
      log(`cluster: Kubernetes ${this.cluster?.version ?? "?"}, swap ${swap ?? "unknown"}, throttling ${throttling ?? "unknown"}, memory peaks ${peaks === null ? "unknown" : peaks ? "kept" : "sampled"}, resize in place ${resize}${fenceResizes ? "" : " (not yet for sessions: its fence is behind)"}${imageVolumeWords(imageVolumes)}`);
    } catch (e) {
      const message = (e as Error).message;
      found({ swap: null, throttling: null, resize: null, ...imageVolumeFinding(this.cfg.sandbox, null), unread: /\b403\b/.test(message) ? "its role doesn't let it make its probe pod" : message.slice(0, 200) });
    } finally {
      await this.kube.remove(pod).catch(() => {});
    }
  }

  /**
   * Whether a pod's resize in place landed within `withinMs`: its container's
   * status says the memory limit it was resized to. False where the kubelet
   * says it never can (`Infeasible`) or it didn't land in time.
   */
  async resizeLanded(pod: string, container: string, limitBytes: number, withinMs: number): Promise<boolean> {
    for (const until = Date.now() + withinMs; Date.now() < until; ) {
      await sleep(PROBE_READ_MS);
      const p = await this.kube.get(pod);
      if (!p) return false;
      if (resizePending(p) === "infeasible") return false;
      const limit = p.status?.containerStatuses?.find((c: any) => c.name === container)?.resources?.limits?.memory;
      if (limit && bytesOf(limit) === limitBytes) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Growing a session where it is (AFK-2628).

  /** Resizes asked and not yet settled, by session. */
  resizing = new Map<string, { ns: string; pod: string; memoryBytes: number; since: number; deferred: boolean }>();
  /** Their outcomes, sent until a poll takes them. */
  resizedPending = new Map<string, CellResized>();

  /** A resize's outcome, to send. */
  resized(session: string, memoryBytes: number, outcome: CellResized["outcome"], detail: string | null = null): void {
    const key = `${session}:${memoryBytes}:${outcome}`;
    this.resizedPending.set(key, { key, session, memoryBytes, outcome, ...(detail ? { detail } : {}) });
  }

  /**
   * Each session its hub asks to grow (AFK-2628): its pod's memory request
   * raised in place. Whether its node has room is the kubelet's to say: that
   * comes back at the polls after, and once it is applied its Sandbox is
   * raised too (`resizesReport`).
   */
  async applyResizes(resizes: SessionResize[]): Promise<void> {
    for (const r of resizes) {
      const where = [...this.sessionsByPod].flatMap(([ns, pods]) => [...pods].filter(([, s]) => s === r.session).map(([pod]) => ({ ns, pod })))[0];
      if (!where) {
        this.resized(r.session, r.memoryBytes, "failed", "it has no running pod here");
        continue;
      }
      try {
        const podPath = `/api/v1/namespaces/${where.ns}/pods/${where.pod}`;
        const pod = await this.kube.get(podPath);
        const now = pod?.spec?.containers?.find((c: any) => c.name === "session")?.resources;
        if (!now) throw new Error("its pod has no session container");
        await this.kube.patch(`${podPath}/resize`, { spec: { containers: [{ name: "session", resources: withMemoryRequest(now, r.memoryBytes) }] } }, "strategic");
        this.resizing.set(r.session, { ...where, memoryBytes: r.memoryBytes, since: Date.now(), deferred: false });
        log(`sessions: resizing ${where.ns}/${where.pod} in place to ask ${Math.round(r.memoryBytes / 2 ** 20)} MiB`);
      } catch (e) {
        const message = (e as Error).message;
        this.resized(r.session, r.memoryBytes, "failed", /\b403\b/.test(message) ? "its fence doesn't yet let it resize a session's pod" : message.slice(0, 200));
      }
    }
  }

  /** A Sandbox's session container asking `bytes` of memory, and its annotation saying so, as its pod now does. */
  async raiseSandbox(ns: string, name: string, bytes: number): Promise<void> {
    const sb = await this.kube.get(this.sandboxPath(ns, name));
    if (!sb) throw new Error("it has no Sandbox");
    const containers = (sb.spec?.podTemplate?.spec?.containers ?? []).map((c: any) => (c.name === "session" ? { ...c, resources: withMemoryRequest(c.resources ?? {}, bytes) } : c));
    await this.kube.patch(this.sandboxPath(ns, name), {
      metadata: { annotations: { "afk.dev-squad.com/memory": String(bytes) } },
      spec: { podTemplate: { spec: { containers } } },
    });
  }

  /** The resizes it is watching, read again, and every outcome not yet taken. */
  async resizesReport(): Promise<{ resized?: CellResized[] }> {
    for (const [session, r] of this.resizing) {
      const pod = await this.kube.get(`/api/v1/namespaces/${r.ns}/pods/${r.pod}`).catch(() => undefined);
      if (pod === undefined) continue;
      const request = pod?.status?.containerStatuses?.find((c: any) => c.name === "session")?.resources?.requests?.memory;
      const pending = pod ? resizePending(pod) : null;
      if (!pod) this.resized(session, r.memoryBytes, "failed", "its pod went");
      else if (request && bytesOf(request) >= r.memoryBytes) {
        // Its Sandbox too (AFK-2623's record): a resume makes its pod from it, which would otherwise shrink it.
        await this.raiseSandbox(r.ns, r.pod, r.memoryBytes).catch((e) => log(`sessions: ${r.ns}/${r.pod}'s Sandbox kept its size: ${(e as Error).message}`, "warn"));
        this.resized(session, r.memoryBytes, "applied");
      }
      else if (pending === "infeasible") this.resized(session, r.memoryBytes, "infeasible");
      else if (Date.now() - r.since > RESIZE_WATCH_MS) this.resized(session, r.memoryBytes, "failed", "not applied in 15 minutes");
      else {
        // Deferred until its node has room: said once, and still watched, since the kubelet may yet apply it.
        if (pending === "deferred" && !r.deferred) {
          r.deferred = true;
          this.resized(session, r.memoryBytes, "deferred");
        }
        continue;
      }
      this.resizing.delete(session);
    }
    return this.resizedPending.size > 0 ? { resized: [...this.resizedPending.values()] } : {};
  }

  private overhead: number | null = null;
  private overheadMillis: number | null = null;

  /**
   * The CPU each sandboxed pod costs its node beyond its requests, from its
   * RuntimeClass's fixed overhead, which the scheduler adds to the pod's own
   * (AFK-13231). 0 until the RuntimeClass is read, as AKS's Kata names none.
   */
  async sandboxOverheadMillis(): Promise<number> {
    if (!this.cfg.sandbox) return 0;
    if (this.overheadMillis !== null) return this.overheadMillis;
    const rc = await this.kube.get(`/apis/node.k8s.io/v1/runtimeclasses/${this.cfg.sandbox.runtimeClass}`).catch(() => null);
    if (!rc) return 0;
    this.overheadMillis = cpuMillisOf(rc.overhead?.podFixed?.cpu);
    return this.overheadMillis;
  }

  /**
   * What each sandboxed pod costs its node beyond its limits, from its
   * RuntimeClass, which the hub adds to every session it admits here. Until
   * the RuntimeClass is read, AKS's Kata figure stands in, so the hub never
   * admits more than the quota will take.
   */
  async sandboxOverheadBytes(): Promise<number> {
    if (!this.cfg.sandbox) return 0;
    if (this.overhead !== null) return this.overhead;
    try {
      const rc = await this.kube.get(`/apis/node.k8s.io/v1/runtimeclasses/${this.cfg.sandbox.runtimeClass}`);
      if (!rc) throw new Error(`RuntimeClass ${this.cfg.sandbox.runtimeClass} doesn't exist`);
      this.overhead = runtimeOverheadBytes(rc, bytesOf);
      log(`sandboxed under ${this.cfg.sandbox.runtimeClass}: ${this.overhead} bytes of overhead per pod`);
      return this.overhead;
    } catch (e: any) {
      log(`sandbox: ${e?.message ?? e}; counting ${KATA_OVERHEAD} per pod until it reads`);
      return bytesOf(KATA_OVERHEAD);
    }
  }

  /**
   * Whether this cell's person class is there to name (AFK-4497). The agent
   * comes with a hub release and the class with a fence delivery, in either
   * order, and a pod naming a class the cluster lacks is refused, so a
   * person's session runs as a conversation until it is: missing, or
   * unreadable to an agent whose fence predates the grant to read it. A
   * found class is kept ten minutes; a miss is looked for again after a
   * minute, so a fence delivered is taken up within one.
   */
  async personClass(now = Date.now()): Promise<boolean> {
    if (!this.cfg.sessions) return false;
    return this.classThere(personClassName(this.cfg), this.personClassAt, now, "people's sessions", "as conversations");
  }

  /**
   * Whether this cell's check class is there to name (AFK-5532), read as the
   * person class is: only on a pool its sessions and checks share, or where
   * its sessions have a fixed room (AFK-14623), and until it is, a check's
   * pod takes the landing class, as before.
   */
  async checkClass(now = Date.now()): Promise<boolean> {
    if (!sharedPool(this.cfg) && !fixedRoom(this.cfg)) return false;
    return this.classThere(checkClassName(this.cfg), this.checkClassAt, now, "checks on the shared pool", "in the landing class");
  }

  /**
   * Whether this cell's fixed-room check class is there to name (AFK-14862),
   * read as the person class is: only where its sessions have a fixed room
   * and share no pool with checks ({@link fixedCheckRoom}), and until it is,
   * a check's pod there takes the check class, as before.
   */
  async fixedCheckClass(now = Date.now()): Promise<boolean> {
    if (!fixedCheckRoom(this.cfg)) return false;
    return this.classThere(fixedCheckClassName(this.cfg), this.fixedCheckClassAt, now, "checks beside Dos whose room is fixed", "in the check class");
  }

  /**
   * Whether this cell's verdict class is there to name (AFK-6072), read as
   * the person class is: until a fence delivery makes it, a Do back for its
   * verdict runs in the Do class, as before.
   */
  async verdictClass(now = Date.now()): Promise<boolean> {
    if (!this.cfg.sessions) return false;
    return this.classThere(verdictClassName(this.cfg), this.verdictClassAt, now, "Dos back for their verdicts", "in the Do class");
  }

  /**
   * Whether this cell's incident class is there to name (AFK-3999), read as
   * the person class is: until a fence delivery makes it, an incident's Do
   * runs in the verdict class its hub also asks for, as before.
   */
  async incidentClass(now = Date.now()): Promise<boolean> {
    if (!this.cfg.sessions) return false;
    return this.classThere(incidentClassName(this.cfg), this.incidentClassAt, now, "incidents' Dos", "in the verdict class");
  }

  /**
   * The do-back tier a Do preempted this often may name (AFK-7449), read as
   * the person class is, each tier's class on its own: until a fence delivery
   * makes it, or where the agent's role may not read it, 0, the Do class, as
   * before, rather than have its pod refused.
   */
  async doBackClass(preempted: number | undefined, now = Date.now()): Promise<0 | 1 | 2 | 3> {
    const tier = doBackTier(preempted);
    if (tier === 0 || !this.cfg.sessions) return 0;
    let at = this.doBackClassAt.get(tier);
    if (!at) this.doBackClassAt.set(tier, (at = { found: 0, missed: 0, said: null }));
    return (await this.classThere(doBackClassName(this.cfg, tier), at, now, `Dos preempted ${tier === DO_BACK_TIERS ? `${tier} times or more` : tier === 1 ? "once" : `${tier} times`}`, "in the Do class")) ? tier : 0;
  }

  /**
   * Whether this cell's standing class is there to name (AFK-6952), read as
   * the person class is: until a fence delivery makes it, its environments'
   * pods and its BuildKit run with no class, as before.
   */
  async standingClass(now = Date.now()): Promise<boolean> {
    if (!this.cfg.sessions) return false;
    return this.classThere(standingClassName(this.cfg), this.standingClassAt, now, "environments and BuildKit", "with no class");
  }

  private async classThere(name: string, at: { found: number; missed: number; said: boolean | null }, now: number, who: string, otherwise: string): Promise<boolean> {
    if (now - at.found < PERSON_CLASS_KEEP_MS) return true;
    if (now - at.missed < PERSON_CLASS_RETRY_MS) return false;
    let found = false;
    let why = "it doesn't exist yet";
    try {
      found = (await this.kube.get(`/apis/scheduling.k8s.io/v1/priorityclasses/${name}`)) !== null;
    } catch (e) {
      why = (e as Error).message;
    }
    if (found) at.found = now;
    else at.missed = now;
    if (at.said !== found) log(found ? `${who} run in PriorityClass ${name}` : `${who} run ${otherwise}: PriorityClass ${name} can't be named (${why})`, found ? "info" : "warn");
    at.said = found;
    return found;
  }

  async hello(): Promise<CellOrders> {
    const hello: CellHello = {
      name: this.cfg.displayName,
      provider: this.cfg.provider,
      cluster: this.cfg.cluster,
      poolType: this.cfg.poolType,
      sessionBudget: this.cfg.sessionBudget,
      chartVersion: this.cfg.chartVersion,
      agentVersion: VERSION,
      architectures: await this.nodeArchitectures(true),
      capabilities: await this.readCluster(),
      registryDisk: await this.registryDisk(),
      // What the last builds read, held here: the hello reads nothing for it, so a disk that can't be read never holds it back.
      ...(this.buildkitDisks.size > 0 ? { buildkitDisks: [...this.buildkitDisks.values()] } : {}),
      // Not yet rendered since a restart, it says nothing, and the hub keeps what it last said.
      gatewayConfig: this.cfg.gateway ? (this.gatewayConfig ?? undefined) : null,
      tasks: [...this.held],
      // Its own pod (AFK-5351): its restarts and last end, for the hub's alert on an agent restarting in a loop.
      agentPod: await this.ownPod(),
      // The API server's way to its webhooks (AFK-10973), for the hub's alert on a broken one.
      webhookPath: this.webhookPath,
      // It joins a check it still runs when a hub that restarted asks again (AFK-4042).
      adoptsChecks: true,
      // It runs the probe forms beyond a bare GET (AFK-4639).
      probeForms: true,
      // Whether it places check pods on a checks pool, so the hub takes landings by room (AFK-5387).
      checksPool: this.cfg.checksPool !== null,
      // It stamps a release's chart with its own image where asked (AFK-4677).
      stampsAgentImage: true,
      // It honours a closed gateway variant, laying no base-list host under it (AFK-10220, AFK-10222).
      closesVariants: true,
      // It runs a click op's code-back run: the run's own code Secret, and the approver's code written into it (AFK-11666).
      readsCodeBack: true,
      ...(this.unclaimed ? { unclaimed: this.unclaimed } : {}),
      environments: this.cfg.environments
        ? { cell: this.cfg.cell, domain: this.cfg.environments.domain, ingress: this.cfg.environments.ingress, gateway: this.cfg.environments.gateway }
        : null,
    };
    this.unclaimedSaid = unclaimedKey(this.unclaimed);
    this.webhookPathSaid = verdictOf(this.webhookPath);
    this.clusterSaid = clusterKey(this.cluster);
    return this.call(this.cfg.machines, "/api/cells/agent/hello", hello);
  }

  /**
   * The wildcard the hub issued for this cell (AFK-813), into its TLS Secret
   * whenever it differs from what's there, then a restart of whatever reads
   * it only at start. Nothing where the chart names no Secret, or the hub has
   * none for this cell yet.
   */
  async syncWildcard(): Promise<void> {
    const name = this.cfg.wildcardSecret;
    if (!name) return;
    let got: { certificate: string; key: string };
    try {
      got = await this.call(this.cfg.machines, "/api/cells/agent/wildcard", {});
    } catch (e) {
      if (/: 404\b/.test((e as Error).message)) return;
      throw e;
    }
    const b64 = (v: string) => Buffer.from(v).toString("base64");
    const held = await this.kube.get(this.secretPath(name));
    if (held?.data?.["tls.crt"] === b64(got.certificate)) return;
    await this.kube.apply(this.secretPath(name), {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name, namespace: this.cfg.namespace, labels: { [CELL_LABEL]: this.cfg.cell } },
      type: "kubernetes.io/tls",
      data: { "tls.crt": b64(got.certificate), "tls.key": b64(got.key) },
    });
    const until = new X509Certificate(got.certificate).validTo;
    log(`wildcard ${name} written, until ${until}`);
    for (const d of this.cfg.wildcardRestart) {
      await this.kube.patch(`/apis/apps/v1/namespaces/${this.cfg.namespace}/deployments/${d}`, {
        spec: { template: { metadata: { annotations: { "afk.dev-squad.com/wildcard": new Date().toISOString() } } } },
      });
    }
  }

  /**
   * Whether a sessions namespace still holds a pod made before the cell's
   * resolver (AFK-1065): one without `DNS_LABEL`, which resolves through the
   * cluster's DNS. Once none is left, the policy that let it is removed, and
   * no pod is ever let reach the cluster's DNS there again.
   */
  async dnsBefore(ns: string): Promise<boolean> {
    // Kept while it can't tell: a namespace made this moment has no binding yet.
    const old = await this.kube.list(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(`!${DNS_LABEL}`)}`).catch(() => null);
    if (!old || old.length > 0) return true;
    await this.kube.remove(`/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${DNS_BEFORE_POLICY}`).catch(() => {});
    return false;
  }

  /**
   * Make each served client's namespaces, and remove those of the clients its
   * hub has released from this cell (AFK-3154). A client it holds that the
   * hub neither assigns nor released is unclaimed, not removed: a board that
   * doesn't know a cell's clients, as a restored one doesn't, hasn't decided
   * anything, so its namespaces and their volumes are kept, and said at
   * hello for the Cells card. A hub that says nothing of releases (one from
   * before) releases nothing. A release no newer than when the hub last gave
   * this cell the client, as its namespaces say, is from before the client
   * came back, as a restored store's can be, and is ignored (AFK-3227).
   */
  async reconcile(clients: CellClient[], released: string[] = [], releasedAt: Record<string, string> = {}): Promise<void> {
    const want = new Map(clients.map((c) => [c.id, c]));
    const gone = new Set(released.filter((id) => !want.has(id)));
    // Readers first, so each namespace's pull secret names one Zot knows.
    if (this.cfg.zotReaders) await this.zotReaders(clients).catch((e) => log(`Zot's readers: ${(e as Error).message}`, "warn"));
    for (const c of clients) {
      const pull = this.pulls.get(c.id) ?? null;
      for (const purpose of PURPOSES) {
        // Toolchains are built only where sessions run them (AFK-1070).
        if ((purpose === "sessions" || purpose === "builds") && !this.cfg.sessions) continue;
        const dnsBefore = purpose === "sessions" && this.cfg.gateway ? await this.dnsBefore(namespacesOf(this.cfg, c).sessions) : false;
        for (const m of clientManifests(this.cfg, c, purpose, { dnsBefore, pull, nodePods: this.nodePods })) await this.kube.apply(m.path, m.body);
        // AFK-2626's quota on Dos' memory, which refused a Do's pod rather
        // than letting it wait, goes under Kubernetes placement (AFK-2627).
        if (purpose === "sessions" && this.cfg.sessions && !this.doQuotaGone.has(c.id)) {
          await this.kube.remove(`/api/v1/namespaces/${namespacesOf(this.cfg, c).sessions}/resourcequotas/afk-cell-do`).catch(() => {});
          this.doQuotaGone.add(c.id);
        }
      }
      if (pull && !this.pullsInEnvironments.has(c.id)) await this.pullInEnvironments(c, pull).catch((e) => log(`pull secrets of ${c.name}'s environments: ${(e as Error).message}`, "warn"));
      if (!this.policiesInEnvironments.has(c.id)) await this.policiesInEnvironmentsOf(c).catch((e) => log(`network policies of ${c.name}'s environments: ${(e as Error).message}`, "warn"));
      const last = this.jwtAt.get(c.id) ?? 0;
      if (!this.served.has(c.id) || Date.now() - last > JWT_REFRESH_MS) await this.refreshJwts(c);
      if (!this.served.has(c.id)) log(`serves ${c.name} (${c.id})`);
      this.served.set(c.id, c);
    }
    const ns = await this.kube.list(`/api/v1/namespaces?labelSelector=${encodeURIComponent(`${CELL_LABEL}=${this.cfg.cell},${CLIENT_LABEL}`)}`);
    const stale = staleReleases(ns, gone, releasedAt);
    for (const clientId of stale) {
      if (!this.staleSaid.has(clientId)) log(`a release of client ${clientId} is from before this cell was last given it: kept`);
      gone.delete(clientId);
    }
    this.staleSaid = new Set(stale);
    const unclaimed = new Map<string, string[]>();
    for (const n of ns) {
      const clientId = n.metadata?.labels?.[CLIENT_LABEL];
      if (!clientId || want.has(clientId) || n.status?.phase === "Terminating") continue;
      if (!gone.has(clientId)) {
        unclaimed.set(clientId, [...(unclaimed.get(clientId) ?? []), n.metadata.name]);
        // Its sessions and environments are left as they are, unserved, until a release or an assignment.
        this.served.delete(clientId);
        continue;
      }
      log(`released from client ${clientId}: removing ${n.metadata.name}`);
      await this.kube.remove(`/api/v1/namespaces/${n.metadata.name}`);
      const was = this.served.get(clientId);
      if (was && this.cfg.gateway && this.cfg.openbao) await this.removeGatewayStore(was).catch((e) => log(`gateway: ${(e as Error).message}`, "warn"));
      this.served.delete(clientId);
      this.jwtAt.delete(clientId);
    }
    if (this.cfg.fencedBuildkit) await this.removeFencedBuildkits(gone).catch((e) => log(`fenced BuildKit: ${(e as Error).message}`, "warn"));
    const before = unclaimedKey(this.unclaimed);
    this.unclaimed = [...unclaimed].map(([clientId, names]) => ({ clientId, namespaces: names.sort() })).sort((a, b) => a.clientId.localeCompare(b.clientId));
    if (unclaimedKey(this.unclaimed) !== before) {
      for (const u of this.unclaimed) log(`holds client ${u.clientId}'s ${u.namespaces.length} namespaces unclaimed: kept until its hub assigns or releases it`);
    }
  }

  /**
   * One reader per served client on the cell's Zot (AFK-6259), reading that
   * client's products alone, as its hub names them. Each password is made
   * once and kept in the agent's own Secret, with its bcrypt hash, so a pull
   * secret never goes stale; Zot's pod mounts only the hashes and products,
   * which `zot-access` writes into Zot's live config. A client no longer
   * served loses its reader.
   */
  async zotReaders(clients: CellClient[]): Promise<void> {
    if (!this.zotPasswords) {
      const held = await this.kube.get(`/api/v1/namespaces/${this.cfg.namespace}/secrets/${ZOT_READER_PASSWORDS}`);
      const raw = held?.data?.["passwords.json"] ? JSON.parse(Buffer.from(held.data["passwords.json"], "base64").toString("utf8")) : {};
      this.zotPasswords = new Map(Object.entries(raw as Record<string, { password: string; hash: string }>).filter(([, v]) => typeof v?.password === "string" && typeof v?.hash === "string"));
    }
    const readers: { user: string; password: string; hash: string; products: string[] }[] = [];
    const pulls = new Map<string, ZotPull>();
    for (const c of clients) {
      const user = zotReader(c);
      let held = this.zotPasswords.get(user);
      if (!held) {
        const password = randomBytes(24).toString("base64url");
        held = { password, hash: await this.bcrypt(password) };
        this.zotPasswords.set(user, held);
        log(`a reader of the cell's Zot for ${c.name}: ${user}`);
      }
      readers.push({ user, ...held, products: readerProducts(c) });
      pulls.set(c.id, { user, password: held.password });
    }
    for (const user of [...this.zotPasswords.keys()]) if (!readers.some((r) => r.user === user)) this.zotPasswords.delete(user);
    const manifests = zotReadersManifests(this.cfg, readers);
    const key = JSON.stringify(manifests);
    if (key !== this.readersWritten) {
      for (const m of manifests) await this.kube.apply(m.path, m.body);
      this.readersWritten = key;
    }
    for (const [id, pull] of pulls) {
      if (this.pulls.get(id)?.password === pull.password) continue;
      this.pullsInEnvironments.delete(id);
      this.pullsLeft.delete(id);
    }
    this.pulls = pulls;
  }

  /**
   * A password's bcrypt hash, as Zot's htpasswd takes it, from helm's own
   * `htpasswd`: the agent's image carries helm, and no bcrypt of its own.
   */
  async bcrypt(password: string): Promise<string> {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-zot-reader-"));
    try {
      mkdirSync(path.join(dir, "c", "templates"), { recursive: true });
      writeFileSync(path.join(dir, "c", "Chart.yaml"), "apiVersion: v2\nname: htpasswd\nversion: 0.0.1\n");
      writeFileSync(path.join(dir, "c", "templates", "hash.yaml"), 'hash: {{ htpasswd "u" .Values.p | trimPrefix "u:" | quote }}\n');
      // The password in a file of its own, never on the command line.
      writeFileSync(path.join(dir, "values.json"), JSON.stringify({ p: password }), { mode: 0o600 });
      const out = await run(this.helm, ["template", "h", path.join(dir, "c"), "-f", path.join(dir, "values.json")]);
      const hash = /^hash: "(\$2[aby]\$\d\d\$[./A-Za-z0-9]{53})"$/m.exec(out)?.[1];
      if (!hash) throw new Error("helm made no bcrypt hash");
      return hash;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * A client's pull secret in each of its environments' namespaces, with
   * their `default` ServiceAccount, and the ServiceAccount a virtual
   * cluster's synced pods run as (`vc-workload-vcluster`) where there is one:
   * once each time this agent starts, so environments installed before
   * their client had a reader pull with it too, before anonymous reads go.
   */
  async pullInEnvironments(c: CellClient, pull: ZotPull): Promise<void> {
    if (!this.cfg.environments) return void this.pullsInEnvironments.add(c.id);
    await this.overEnvironments(c, this.pullsInEnvironments, this.pullsLeft, "pull secret", async (n) => {
      const ns = n.metadata.name;
      for (const m of zotPullManifests(this.cfg, ns, n.metadata?.labels ?? {}, pull)) await this.kube.apply(m.path, m.body);
      const workload = `/api/v1/namespaces/${ns}/serviceaccounts/vc-workload-vcluster`;
      if (await this.kube.get(workload)) await this.kube.patch(workload, { imagePullSecrets: PULL_SECRETS });
    });
  }

  /**
   * Each of a client's environments' NetworkPolicies as this agent renders
   * them (AFK-2489): once each time it starts, so a rule an upgrade adds or
   * tightens reaches environments installed before it without a deploy.
   * Fenced is the namespace's own label; a virtual cluster and the cell's
   * resolver stay as its policies show them, since only an install remakes
   * its pods off the cluster's DNS. Only policies are written, and, for a
   * virtual cluster where the fence renders the environment API role
   * (AFK-15220), the agent's binding of that role before its
   * CiliumNetworkPolicy.
   */
  async policiesInEnvironmentsOf(c: CellClient): Promise<void> {
    if (!this.cfg.environments) return void this.policiesInEnvironments.add(c.id);
    const ownPolicies = await this.ownPolicies();
    const apiEntity = await this.apiEntity();
    await this.overEnvironments(c, this.policiesInEnvironments, this.policiesLeft, "NetworkPolicies", async (n) => {
      const labels = n.metadata?.labels ?? {};
      const slug = labels[PRODUCT_LABEL];
      const env = labels[ENVIRONMENT_LABEL];
      if (!slug || !env || environmentNamespace(this.cfg, slug, env) !== n.metadata?.name) return;
      const ns = n.metadata.name;
      const policies = `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies`;
      const fenced = labels[EGRESS_LABEL] === "gateway";
      const virtual = fenced && !!(await this.kube.get(`${policies}/${VCLUSTER_API_POLICY}`));
      const resolver = fenced && JSON.stringify((await this.kube.get(`${policies}/afk-cell`))?.spec?.egress ?? []).includes(`"app":"${ENV_RESOLVER.app}"`);
      const manifests = environmentManifests(this.cfg, c, slug, env, { fenced, virtual, ownPolicies, resolver, apiEntity, pull: this.pulls.get(c.id) ?? null });
      for (const m of manifests.filter(passWrites)) await this.kube.apply(m.path, m.body);
    });
  }

  /**
   * One start-up pass over a client's environments' namespaces, kept apart
   * from their installs (AFK-8165), since each writes what the other does:
   * a namespace with an install under way is left to it and written at a
   * later reconcile, and the client is marked `done` only once none is left.
   * `write` is given the namespace as read once it is the pass's, never as
   * listed, since an install may have run and ended in between.
   */
  async overEnvironments(c: CellClient, done: Set<string>, left: Map<string, Set<string>>, what: string, write: (n: Record<string, any>) => Promise<void>): Promise<void> {
    const selector = `${CELL_LABEL}=${this.cfg.cell},${CLIENT_LABEL}=${c.id},${PURPOSE_LABEL}=environment`;
    const only = left.get(c.id);
    const skipped = new Set<string>();
    for (const listed of await this.kube.list(`/api/v1/namespaces?labelSelector=${encodeURIComponent(selector)}`)) {
      const ns = listed.metadata?.name;
      if (!ns || (only && !only.has(ns))) continue;
      if (this.envInstalls.has(ns)) {
        log(`${ns}: left to the install under way, its ${what} written at a later reconcile`);
        skipped.add(ns);
        continue;
      }
      const pass = (async () => {
        const n = await this.kube.get(`/api/v1/namespaces/${ns}`);
        if (n && n.status?.phase !== "Terminating") await write(n);
      })();
      const held = pass.then(() => {}, () => {});
      this.envPasses.set(ns, held);
      try {
        await pass;
      } finally {
        if (this.envPasses.get(ns) === held) this.envPasses.delete(ns);
      }
    }
    if (skipped.size) return void left.set(c.id, skipped);
    left.delete(c.id);
    done.add(c.id);
  }

  /**
   * Its webhook path read again where {@link WEBHOOK_PATH_MS} has passed
   * (AFK-10973), by a dry run in one of the clients it serves, and not while
   * the last read still runs. The round doesn't wait for it: while the path
   * is broken the API server holds the dry run for the webhooks' timeouts (15
   * s for verify, 10 for place). A dry run that can't be sent at all says
   * `unread`, and anything else it throws is logged, never the round's. The
   * promise is the read's, for tests.
   */
  readWebhookPathIfDue(now = Date.now()): Promise<void> {
    if (this.webhookPathReading || now - this.webhookPathAt < WEBHOOK_PATH_MS) return this.webhookPathReading ?? Promise.resolve();
    const before = this.webhookPathAt === 0 ? undefined : this.webhookPath;
    this.webhookPathAt = now;
    const reading = (async () => {
      this.webhookPath = await readWebhookPath(this.cfg, this.served.values(), (p, body) => this.kube.create(p, body), now);
      const changed = webhookPathChange(before, this.webhookPath);
      if (changed) log(changed.line, changed.level);
    })()
      .catch((e) => log(`webhook path: ${(e as Error).message}`, "warn"))
      .finally(() => (this.webhookPathReading = null));
    this.webhookPathReading = reading;
    return reading;
  }

  /** Whether a hello is due: {@link REHELLO_MS} since the last, or something it says has changed since then. */
  helloDue(now = Date.now()): boolean {
    return now - this.helloAt > REHELLO_MS || this.unclaimedChanged() || this.clusterChanged() || this.webhookPathChanged();
  }

  /** Whether its webhook path's verdict has changed since its last hello said it (AFK-10973). */
  webhookPathChanged(): boolean {
    return verdictOf(this.webhookPath) !== this.webhookPathSaid;
  }

  /** Whether what it holds unclaimed has changed since its last hello said it. */
  unclaimedChanged(): boolean {
    return this.unclaimed !== null && unclaimedKey(this.unclaimed) !== this.unclaimedSaid;
  }

  /**
   * The client's JWTs, each into the one namespace that uses it: its
   * delivery identity, and an eso identity per environment, which names that
   * environment alone (AFK-2529). An environment's is re-minted here as well
   * as at its install, since it lasts a day and an environment not
   * reinstalled lost every secret it read after one. The workloads
   * namespace's store and JWT, from before environments had their own, go.
   */
  async refreshJwts(c: CellClient): Promise<void> {
    if (!this.cfg.openbao) return void this.jwtAt.set(c.id, Date.now());
    const names = namespacesOf(this.cfg, c);
    await this.writeJwt(c, names.delivery, { clientId: c.id, purpose: "delivery" });
    await this.kube.remove(`/apis/external-secrets.io/v1/namespaces/${names.workloads}/secretstores/openbao`).catch(() => {});
    await this.kube.remove(`/api/v1/namespaces/${names.workloads}/secrets/openbao-jwt`).catch(() => {});
    const selector = `${CELL_LABEL}=${this.cfg.cell},${CLIENT_LABEL}=${c.id},${PURPOSE_LABEL}=environment`;
    for (const n of await this.kube.list(`/api/v1/namespaces?labelSelector=${encodeURIComponent(selector)}`)) {
      const labels = n.metadata?.labels ?? {};
      if (n.status?.phase === "Terminating" || labels[PURPOSE_LABEL] !== "environment" || !labels[PRODUCT_LABEL] || !labels[ENVIRONMENT_LABEL]) continue;
      const ns = n.metadata.name;
      await this.writeJwt(c, ns, { clientId: c.id, purpose: "eso", product: labels[PRODUCT_LABEL], environment: labels[ENVIRONMENT_LABEL] })
        .then(() => this.revalidateStore(`/apis/external-secrets.io/v1/namespaces/${ns}/secretstores/openbao`))
        .catch((e) => log(`${ns}: its secret-store identity wasn't refreshed: ${(e as Error).message}`));
    }
    if (this.cfg.gateway) {
      await this.gatewayStore(c);
      await this.revalidateStore(this.nsPath("secretstore", `openbao-gateway-${slugOf(c.slug, 30)}`)).catch((e) => log(`gateway: ${(e as Error).message}`, "warn"));
    }
    this.jwtAt.set(c.id, Date.now());
  }

  // -------------------------------------------------------------------------
  // The egress gateway (AFK-1000): its config, credentials and certificates,
  // in the cell's own namespace, from the orders the hub sends at each poll.

  nsPath(kind: string, name = ""): string {
    const [api, plural] =
      kind === "secret"
        ? ["/api/v1", "secrets"]
        : kind === "configmap"
          ? ["/api/v1", "configmaps"]
          : kind === "service"
            ? ["/api/v1", "services"]
            : kind === "certificate"
              ? ["/apis/cert-manager.io/v1", "certificates"]
              : kind === "secretstore"
                ? ["/apis/external-secrets.io/v1", "secretstores"]
                : ["/apis/external-secrets.io/v1", "externalsecrets"];
    return `${api}/namespaces/${this.cfg.namespace}/${plural}${name ? `/${name}` : ""}`;
  }

  /**
   * The cell's resolver's address (AFK-1065), read once from its Service:
   * a session pod is made only with it, never falling back to the cluster's
   * DNS. Null where the cell runs no gateway, or its Service isn't there yet.
   */
  async cellResolver(): Promise<string | null> {
    if (!this.cfg.gateway) return null;
    if (this.resolver) return this.resolver;
    const svc = await this.kube.get(this.nsPath("service", RESOLVER.service));
    const ip = svc?.spec?.clusterIP;
    this.resolver = typeof ip === "string" && /^[0-9a-f.:]+$/i.test(ip) ? ip : null;
    return this.resolver;
  }

  /**
   * The cell's resolver's address for Dos' environments (AFK-1622), read
   * once from its Service `afk-dns-environments`, for the fence's webhook.
   * Null where the cell runs no gateway or serves no environments, or its
   * Service isn't there yet.
   */
  async environmentResolver(): Promise<string | null> {
    if (!this.cfg.gateway) return null;
    if (this.envResolver) return this.envResolver;
    const ip = (await this.kube.get(this.nsPath("service", ENV_RESOLVER.service)).catch(() => null))?.spec?.clusterIP;
    this.envResolver = typeof ip === "string" && /^[0-9a-f.:]+$/i.test(ip) ? ip : null;
    return this.envResolver;
  }

  /** Whether the fence points a Do's environment's pods at the cell's resolver (AFK-1622): its ConfigMap says so. */
  async environmentDnsByFence(): Promise<boolean> {
    return !!(await this.kube.get(this.nsPath("configmap", ENV_DNS_MARKER)).catch(() => null));
  }

  /**
   * What a check's or a build's pod is made with where the cell runs a
   * gateway (AFK-1457): the cell's resolver, and the address its Zot's name
   * resolves to (its Service's), since that resolver answers no outside name.
   * Null where the cell runs no gateway, or its resolver isn't there yet.
   */
  async fencedNet(): Promise<FencedNet | null> {
    const resolver = await this.cellResolver();
    if (!resolver) return null;
    if (this.zotAddress === undefined) {
      const ip = (await this.kube.get(this.nsPath("service", "zot")).catch(() => null))?.spec?.clusterIP;
      this.zotAddress = typeof ip === "string" && /^[0-9a-f.:]+$/i.test(ip) ? ip : null;
    }
    return { resolver, zot: this.zotAddress };
  }

  /** A client's own store for the gateway's credentials: its `gateway` JWT reads only its own path. */
  async gatewayStore(c: CellClient): Promise<void> {
    const name = `openbao-gateway-${slugOf(c.slug, 30)}`;
    const labels = { [CELL_LABEL]: this.cfg.cell, [CLIENT_LABEL]: c.id, app: "afk-gateway" };
    const { jwt } = await this.call(this.cfg.machines, "/api/cells/agent/openbao-jwt", { clientId: c.id, purpose: "gateway" } satisfies CellOpenBaoJwtAsk);
    await this.kube.apply(this.nsPath("secret", name), {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name, namespace: this.cfg.namespace, labels },
      type: "Opaque",
      data: { jwt: Buffer.from(jwt).toString("base64") },
    });
    await this.kube.apply(this.nsPath("secretstore", name), {
      apiVersion: "external-secrets.io/v1",
      kind: "SecretStore",
      metadata: { name, namespace: this.cfg.namespace, labels },
      spec: {
        provider: {
          vault: {
            server: `http://${this.cfg.serviceHost}:8200`,
            path: "gateway",
            version: "v2",
            auth: { jwt: { path: "jwt-cells", role: "gateway", secretRef: { name, key: "jwt" } } },
          },
        },
      },
    });
  }

  async removeGatewayStore(c: CellClient): Promise<void> {
    const name = `openbao-gateway-${slugOf(c.slug, 30)}`;
    await this.kube.remove(this.nsPath("secretstore", name));
    await this.kube.remove(this.nsPath("secret", name));
  }

  /**
   * The gateway's orders, applied: its credentials synced from OpenBao, a
   * certificate from the cell's CA for each inspected host, and Envoy's
   * config written where it watches for it. Again at least each minute while
   * the orders are unchanged, so a certificate or credential that has
   * arrived since is taken up. Its digest is the one the hub takes of the
   * orders it sent (`ordersDigest`, AFK-1710), reported once all of it applied.
   * A credentials' apply refused is no failure of the rest (AFK-5819): the
   * config is written from what the Secret holds, and the refusal reported
   * as the gateway's error beside the digest.
   */
  async reconcileGateway(orders: GatewayOrders, now = Date.now()): Promise<void> {
    if (!this.cfg.gateway) return;
    const digest = createHash("sha256").update(JSON.stringify(orders)).digest("hex");
    if (digest === this.gatewayAt.digest && now - this.gatewayAt.at < 60_000) return;
    const labels = { [CELL_LABEL]: this.cfg.cell, app: "afk-gateway" };
    const { secretData, held, syncs, refused } = await this.syncGatewayCredentials(orders, labels);

    // Each Roles Anywhere certificate's hour counts as held once the agent has written it (AFK-3892): until then, or
    // after its trade failed, its entry is refused like any credential not held, and never waited on, since a failed
    // trade is in error rather than on its way.
    for (const k of await this.tradeRolesAnywhere(orders, secretData, labels, now)) held.add(k);

    // A certificate per inspected host. Which hosts those are is the render's
    // own answer, so render once to learn them, then again with what is held.
    const want = new Set(renderGateway(orders, new Set(), held).inspectedHosts);
    const certified = await this.gatewayCertificates(want, labels, now);

    // Envoy's files, written only when they change: a write is a reload.
    // A research session never reaches its hub (AFK-1007): the hub's own domain is refused to it.
    const { files: config, revoked, generation, short, cut } = renderGateway(
      orders,
      certified,
      held,
      [new URL(this.cfg.machines).hostname],
      this.cfg.gatewayUpstream,
      !!this.cfg.upstreamCa,
      this.cfg.gatewayMemory,
      // Held at another version than the orders' (AFK-11195): served still, but on its way, as one not held is.
      staleCredentials(orders.credentials, secretData),
    );
    // The revocations, in a ConfigMap of their own (AFK-7821). A replica from before mounts none: while one runs,
    // or none can be read, they are written beside the config too.
    const revokedFiles = { [REVOKED_FILE]: revoked };
    const pods = await this.kube.list(`/api/v1/namespaces/${this.cfg.namespace}/pods?labelSelector=${encodeURIComponent("app=afk-gateway")}`).catch(() => null);
    const files = pods && mountsRevoked(pods) ? config : { ...config, ...revokedFiles };
    const pending = this.gatewayPending(short, want, syncs);
    // Sized before it is sent (AFK-1707): over the limit, the apply is a bare 422 each minute.
    const size = configSize(files);
    const revokedSize = configSize(revokedFiles);
    this.tellGatewayConfig(size, revokedSize, cut, now);
    await this.writeGatewayFiles({ files, revokedFiles, size, revokedSize, cut, labels }, `${certified.size} of ${want.size} inspected hosts certified, ${held.size} credentials held`);
    await this.stampGateway(pods ?? [], configHash({ ...files, ...revokedFiles }));
    await this.rollGateway(config["envoy.yaml"]);
    this.gatewayWrites = [...this.gatewayWrites.filter((w) => w.generation !== generation), { generation, digest, pending }].slice(-20);
    this.gatewayCa = await this.gatewayCaChain();
    this.gatewayAt = { digest, at: now };
    this.gatewayError = refused;
    this.gatewayCredentialsShort = credentialsShort(short, refused);
  }

  /** What the gateway waits on is only what is on its way: a certificate asked of cert-manager, never one a slim cell minted, or a credential syncing. */
  private gatewayPending(short: GatewayPending[], want: Set<string>, syncs: Set<string>): GatewayPending[] {
    const certManager = !!this.cfg.certManager;
    return short.filter((s) => (s.host ? certManager && want.has(s.host) : !!s.credential && syncs.has(s.credential)));
  }

  /**
   * The gateway's credentials, from each client's own store, into one Secret
   * the gateway mounts: what the Secret holds, the keys still syncing, and why
   * an apply was refused, where it was. A slim cell's hub writes that Secret
   * itself (AFK-1507).
   */
  private async syncGatewayCredentials(orders: GatewayOrders, labels: Record<string, string>) {
    const stores = new Map([...this.served.values()].map((c) => [c.id, `openbao-gateway-${slugOf(c.slug, 30)}`]));
    const { entries, keys: syncedKeys } = credentialsSync(orders.credentials, stores);
    // An apply refused (External Secrets' webhook not answering, AFK-5819) leaves the gateway on the credentials it holds:
    // its routes, revocations and the kill switch still go on, and only a credential new to it waits for an apply that passes.
    const refused = await this.applyGatewayCredentials(entries, syncedKeys.length > 0, labels);
    const secretData: Record<string, string> = (await this.kube.get(this.nsPath("secret", "afk-gateway-credentials")))?.data ?? {};
    const held = new Set(Object.keys(secretData));
    // A credential not held yet is on its way while its ExternalSecret syncs, never while it is in error (AFK-2972), or its apply was refused.
    const syncing = this.cfg.openbao && syncedKeys.length > 0 && !refused && (await this.gatewayCredentialsSyncing());
    return { secretData, held, syncs: new Set(syncing ? syncedKeys : []), refused };
  }

  /** The gateway's ExternalSecret applied, or removed where it syncs no key: null, or why the apply was refused. */
  private async applyGatewayCredentials(entries: ReturnType<typeof credentialsSync>["entries"], any: boolean, labels: Record<string, string>): Promise<string | null> {
    if (!this.cfg.openbao) return null;
    try {
      if (!any) {
        await this.kube.remove(this.nsPath("externalsecret", "afk-gateway-credentials"));
        return null;
      }
      await this.kube.apply(this.nsPath("externalsecret", "afk-gateway-credentials"), {
        apiVersion: "external-secrets.io/v1",
        kind: "ExternalSecret",
        metadata: { name: "afk-gateway-credentials", namespace: this.cfg.namespace, labels },
        spec: { refreshInterval: "1m", target: { name: "afk-gateway-credentials", creationPolicy: "Owner", deletionPolicy: "Delete" }, ...entries },
      });
      return null;
    } catch (e) {
      const refused = `credentials not synced: ${(e as Error).message}`;
      log(`gateway: ${refused}`);
      return refused;
    }
  }

  /** Whether the gateway's ExternalSecret reads, and is not in error. */
  private async gatewayCredentialsSyncing(): Promise<boolean> {
    const external = await this.kube.get(this.nsPath("externalsecret", "afk-gateway-credentials")).catch(() => null);
    return !!external && !(external.status?.conditions ?? []).some((c: { type?: string; status?: string }) => c.type === "Ready" && c.status === "False");
  }

  /**
   * A certificate for each host the gateway inspects, asked of cert-manager
   * or, in a cell with none, a slim cell's (AFK-1507), minted by the agent
   * (AFK-10161), and gathered into Secret `afk-gateway-certs`: the hosts
   * whose certificate it holds.
   */
  private async gatewayCertificates(want: Set<string>, labels: Record<string, string>, now: number): Promise<Set<string>> {
    if (this.cfg.certManager) await this.askGatewayCertificates(want, labels);
    else await this.mintGatewayCerts(want, labels, now);
    const bundle: Record<string, string> = {};
    const certified = new Set<string>();
    for (const host of want) {
      const sec = await this.kube.get(this.nsPath("secret", gatewayCertName(host)));
      if (!sec?.data?.["tls.crt"] || !sec.data["tls.key"]) continue;
      bundle[`${certKey(host)}.crt`] = sec.data["tls.crt"];
      bundle[`${certKey(host)}.key`] = sec.data["tls.key"];
      certified.add(host);
    }
    const heldCerts = await this.kube.get(this.nsPath("secret", "afk-gateway-certs"));
    if (!sameData(heldCerts?.data, bundle)) {
      await this.kube.apply(this.nsPath("secret", "afk-gateway-certs"), {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: "afk-gateway-certs", namespace: this.cfg.namespace, labels },
        type: "Opaque",
        data: bundle,
      });
    }
    return certified;
  }

  /** cert-manager's Certificate for each wanted host it lacks, and each one no longer wanted removed with its Secret. */
  private async askGatewayCertificates(want: Set<string>, labels: Record<string, string>): Promise<void> {
    const certs = await this.kube.list(`${this.nsPath("certificate")}?labelSelector=${encodeURIComponent("afk.dev-squad.com/gateway-host")}`).catch(() => []);
    const have = new Map(certs.map((c) => [String(c.metadata?.annotations?.["afk.dev-squad.com/host"] ?? ""), c]));
    for (const host of [...want].filter((h) => !have.has(h))) {
      const name = gatewayCertName(host);
      await this.kube.apply(this.nsPath("certificate", name), {
        apiVersion: "cert-manager.io/v1",
        kind: "Certificate",
        metadata: { name, namespace: this.cfg.namespace, labels: { ...labels, "afk.dev-squad.com/gateway-host": "1" }, annotations: { "afk.dev-squad.com/host": host } },
        spec: {
          secretName: name,
          dnsNames: [host],
          duration: "2160h",
          renewBefore: "360h",
          privateKey: { algorithm: "ECDSA", size: 256, rotationPolicy: "Always" },
          issuerRef: { name: "afk-gateway-ca", kind: "Issuer" },
        },
      });
    }
    for (const [, c] of [...have].filter(([host]) => !want.has(host))) {
      await this.kube.remove(this.nsPath("certificate", c.metadata.name));
      await this.kube.remove(this.nsPath("secret", c.metadata.name));
    }
  }

  /** What the hub is told of the gateway's config: the fuller of its two ConfigMaps, and what it takes. */
  private tellGatewayConfig(size: ReturnType<typeof configSize>, revokedSize: ReturnType<typeof configSize>, cut: GatewayCut | null, now: number): void {
    const said = revokedSize.bytes > size.bytes ? revokedSize : size;
    // It routes model calls by a token's account (AFK-2758), signs Bedrock by it (AFK-3059), signs through IAM Roles Anywhere (AFK-2634),
    // and puts a Kiro account's key in by it (AFK-6740), for research too (AFK-7049), and a sign-in (AFK-8028), which the hub reads from here.
    this.gatewayConfig = {
      bytes: said.bytes,
      largest: said.largest,
      largestBytes: said.largestBytes,
      at: new Date(now).toISOString(),
      accountSlots: true,
      bedrockSlots: true,
      rolesAnywhere: true,
      kiroSlots: true,
      kiroResearch: true,
      kiroSignIn: true,
      // And takes a key, a query and a search's qualifiers on each rule (AFK-9815).
      ruleKeys: true,
      // Revocations dropped to fit their ConfigMap (AFK-8986), and the cut that refuses their tokens instead.
      ...(cut ? { revokedCut: { dropped: cut.dropped, before: new Date(cut.before * 1000).toISOString() } } : {}),
      ...(this.cfg.registries ? { registries: this.cfg.registries } : {}),
    };
    if (cut && this.revokedCutAt !== cut.before) {
      log(`gateway: revocations past their ConfigMap's limit: ${cut.dropped} oldest dropped, every token issued at or before ${new Date(cut.before * 1000).toISOString()} refused`);
    }
    this.revokedCutAt = cut?.before ?? null;
  }

  /**
   * The gateway's two ConfigMaps, each written where it changed. The
   * revocations are written before the config, so a replica that mounts them
   * finds them there; after it where some were cut (AFK-8986), so the raised
   * cut is in force before the revocations it stands in for leave the file.
   */
  private async writeGatewayFiles(w: GatewayFiles, counts: string): Promise<void> {
    if (!w.cut) await this.writeGatewayRevoked(w);
    const cm = await this.kube.get(this.nsPath("configmap", "afk-gateway"));
    if (!sameData(cm?.data, w.files)) {
      if (w.size.line) log(`gateway: ${w.size.line}`);
      if (w.size.bytes > CONFIGMAP_LIMIT) throw new Error(`config not written: ${w.size.bytes} bytes`);
      await this.kube.apply(this.nsPath("configmap", "afk-gateway"), {
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { name: "afk-gateway", namespace: this.cfg.namespace, labels: w.labels },
        data: w.files,
      });
      log(`gateway: config written (${Object.keys(w.files).length} files, ${counts})`);
    }
    if (w.cut) await this.writeGatewayRevoked(w);
  }

  /** The revocations' ConfigMap (AFK-7821), written where it changed. */
  private async writeGatewayRevoked(w: GatewayFiles): Promise<void> {
    const rcm = await this.kube.get(this.nsPath("configmap", REVOKED_CONFIGMAP));
    if (sameData(rcm?.data, w.revokedFiles)) return;
    if (w.revokedSize.line) log(`gateway: revocations: ${w.revokedSize.line}`);
    if (w.revokedSize.bytes > CONFIGMAP_LIMIT) throw new Error(`revocations not written: ${w.revokedSize.bytes} bytes`);
    await this.kube.apply(this.nsPath("configmap", REVOKED_CONFIGMAP), {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: REVOKED_CONFIGMAP, namespace: this.cfg.namespace, labels: w.labels },
      data: w.revokedFiles,
    });
  }

  /**
   * The CAs the gateway's sessions trust: its own, and chained (AFK-1562) the
   * outer gateway's for the hosts it inspects, an installation's proxy's for
   * every host it tunnels (AFK-2633), or a network's that re-signs with no
   * proxy (AFK-3817).
   */
  private async gatewayCaChain(): Promise<string | null> {
    const ca = await this.kube.get(this.nsPath("secret", "afk-gateway-ca"));
    const own = ca?.data?.["ca.crt"] ? Buffer.from(ca.data["ca.crt"], "base64").toString("utf8") : null;
    return [own, this.cfg.upstreamCa].filter(Boolean).join("\n") || null;
  }

  /**
   * Where the cell runs no cert-manager (AFK-10161): the gateway's CA, minted
   * once into Secret `afk-gateway-ca` under the keys cert-manager writes, and
   * each wanted host's certificate from it into the Secret its Certificate
   * would have made, `gw-<host>`, which the gateway's reconcile gathers as it
   * gathers cert-manager's. Each is minted again near its end, and a host's
   * once the CA is new; a host no longer wanted has its Secret removed.
   */
  async mintGatewayCerts(want: Set<string>, labels: Record<string, string>, now = Date.now()): Promise<void> {
    const secretOf = (name: string, data: Record<string, string>, extra: Record<string, unknown> = {}) => ({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name, namespace: this.cfg.namespace, labels, ...extra },
      type: "kubernetes.io/tls",
      data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Buffer.from(v).toString("base64")])),
    });
    const text = (d: Record<string, string> | undefined, k: string) => (d?.[k] ? Buffer.from(d[k], "base64").toString("utf8") : null);
    const held = await this.kube.get(this.nsPath("secret", "afk-gateway-ca"));
    let ca = { crt: text(held?.data, "tls.crt") ?? "", key: text(held?.data, "tls.key") ?? "" };
    if (!ca.key || !mintedGood(ca.crt, now)) {
      ca = mintGatewayCa(this.cfg.cell, now);
      await this.kube.apply(this.nsPath("secret", "afk-gateway-ca"), secretOf("afk-gateway-ca", { "ca.crt": ca.crt, "tls.crt": ca.crt, "tls.key": ca.key }));
      log("gateway: minted its CA, as the cell runs no cert-manager");
    }
    // Unlisted, what it holds is unknown: nothing is minted or removed until a list answers, so a failed one never mints every host again.
    const secrets = await this.kube.list(`${this.nsPath("secret")}?labelSelector=${encodeURIComponent("afk.dev-squad.com/gateway-host")}`).catch(() => null);
    if (!secrets) return;
    const have = new Map(secrets.map((c) => [String(c.metadata?.annotations?.["afk.dev-squad.com/host"] ?? ""), c]));
    for (const host of want) {
      if (mintedGood(text(have.get(host)?.data, "tls.crt"), now, ca.crt)) continue;
      const name = `gw-${certKey(host)}`.slice(0, 63).replace(/-+$/, "");
      const minted = mintHostCertificate(host, ca, now);
      await this.kube.apply(
        this.nsPath("secret", name),
        secretOf(name, { "tls.crt": minted.crt, "tls.key": minted.key, "ca.crt": ca.crt }, { labels: { ...labels, "afk.dev-squad.com/gateway-host": "1" }, annotations: { "afk.dev-squad.com/host": host } }),
      );
    }
    for (const [host, c] of have) if (!want.has(host)) await this.kube.remove(this.nsPath("secret", c.metadata.name));
  }

  /**
   * Each Roles Anywhere certificate's hour of credentials (AFK-3892): traded
   * by the agent, through the cell's way out where it names one, again with a
   * third of the hour left or once the certificate is renewed, and written to
   * Secret `afk-gateway-sessions`, which only the gateway's pod mounts. A
   * failed trade keeps the hour it has until it lapses, and is tried again
   * after `RA_RETRY_MS`. Returns the keys of the hours it holds, which the
   * render counts as held.
   */
  async tradeRolesAnywhere(orders: GatewayOrders, held: Record<string, string>, labels: Record<string, string>, now = Date.now(), dial?: TradeDial): Promise<string[]> {
    const trades = rolesAnywhereTrades(orders);
    const upstream = this.cfg.gatewayUpstream;
    const way = {
      outer: upstream ? { address: upstream.address, token: upstream.token, noProxy: upstream.noProxy } : null,
      // Only where it trades through the installation's proxy (the Security standard's *Who is let in*): a CA with no proxy (AFK-3817) isn't trusted here.
      ca: upstream ? this.cfg.upstreamCa : null,
      auth: this.cfg.egressAuth ?? null,
    };
    // The account whose Bedrock route signs with each certificate, which the hub holds while its trade fails (AFK-15210).
    const accounts = new Map(orders.clients.flatMap((c) => (c.bedrock ?? []).flatMap((b) => (b.entry.sigv4?.rolesAnywhere ? [[b.entry.sigv4.credential, b.account] as const] : []))));
    // Concurrently, each bounded, so one account's trade holds the apply every client's orders wait on for one trade's
    // time at most; a failed one is tried again only after RA_RETRY_MS, or at once where its certificate changed.
    await Promise.all(
      trades.map(async (t) => {
        // A half not synced is a failed trade too (AFK-15210), tried again as soon as both are there.
        const halves = slotHalves(held, t);
        if ("missing" in halves) return this.tradeFailed({ key: t.certificate, account: accounts.get(t.certificate) }, halves.missing, "", now);
        const { certificate, key } = halves;
        const traded = createHash("sha256").update(`${certificate}\0${key}\0${JSON.stringify(t)}`).digest("hex");
        const had = this.raSessions.get(t.certificate);
        if (had && had.traded === traded && !sessionDue(had.session, now)) return;
        const failed = this.raFailures.get(t.certificate);
        if (failed && failed.traded === traded && now - failed.at < RA_RETRY_MS) return;
        try {
          const session = await tradeRolesAnywhere(t, certificate, key, way, dial, new Date(now));
          this.raSessions.set(t.certificate, { session, traded });
          if (this.raFailures.delete(t.certificate)) log(`gateway: Roles Anywhere traded ${t.certificate} again`);
        } catch (e) {
          this.tradeFailed({ key: t.certificate, account: accounts.get(t.certificate) }, (e as Error).message, traded, now);
        }
      }),
    );
    const want = new Set(trades.map((t) => t.certificate));
    for (const [k, v] of this.raSessions) if (!want.has(k) || v.session.expires <= now) this.raSessions.delete(k);
    for (const k of this.raFailures.keys()) if (!want.has(k)) this.raFailures.delete(k);
    await this.tradeCodeArtifact(orders, way, now, dial);
    const data = Object.fromEntries([
      ...[...this.raSessions].map(([k, v]) => [sessionKey(k), Buffer.from(sessionFile(v.session)).toString("base64")]),
      ...[...this.caTokens].map(([k, t]) => [k, Buffer.from(codeartifactFile(t)).toString("base64")]),
    ]);
    const sessions = await this.kube.get(this.nsPath("secret", "afk-gateway-sessions"));
    if (sameData(sessions?.data, data)) return Object.keys(data);
    if (Object.keys(data).length === 0) {
      if (sessions) await this.kube.remove(this.nsPath("secret", "afk-gateway-sessions"));
      return [];
    }
    await this.kube.apply(this.nsPath("secret", "afk-gateway-sessions"), {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: "afk-gateway-sessions", namespace: this.cfg.namespace, labels },
      type: "Opaque",
      data,
    });
    return Object.keys(data);
  }

  /** A trade failed (AFK-15210): kept since its first failure, and logged where its reason changed or an hour has passed since it was. */
  private tradeFailed({ key, account }: { key: string; account: string | undefined }, why: string, traded: string, now: number): void {
    const had = this.raFailures.get(key);
    const since = had?.since ?? now;
    const tell = had?.why !== why || now - had.logged >= RA_LOG_MS;
    if (tell) log(`gateway: Roles Anywhere trade of ${key} failed${had ? `, failing since ${new Date(since).toISOString()}` : ""}: ${why}`);
    this.raFailures.set(key, { why, at: now, traded, since, logged: tell ? now : had!.logged, ...(account ? { account } : {}) });
  }

  /**
   * Every Roles Anywhere trade failing since its last success (AFK-15210), as
   * the hub is told it: the account where the orders name one, the words,
   * when it first failed, and whether a live hour from before still serves.
   */
  tradesReport(now = Date.now()): GatewayTrade[] {
    return [...this.raFailures].map(([credential, f]) => ({
      credential,
      ...(f.account ? { account: f.account } : {}),
      why: f.why,
      since: new Date(f.since).toISOString(),
      live: (this.raSessions.get(credential)?.session.expires ?? 0) > now,
    }));
  }

  /**
   * Each CodeArtifact domain's token (AFK-2149), traded by the agent's own
   * role through the cell's way out, again with a third of its hour left, and
   * written with the Roles Anywhere hours to `afk-gateway-sessions`. A failed
   * trade keeps the token it has until it lapses, and is tried again after
   * `RA_RETRY_MS`.
   */
  async tradeCodeArtifact(orders: GatewayOrders, way: Parameters<typeof tradeCodeArtifact>[2], now = Date.now(), dial?: TradeDial): Promise<void> {
    const trades = codeartifactTrades(orders);
    const due = trades.filter((t) => {
      const key = codeartifactKey(t);
      const failed = this.caFailures.get(key);
      return tokenDue(this.caTokens.get(key), now) && !(failed && now - failed.at < RA_RETRY_MS);
    });
    if (due.length > 0) {
      try {
        const creds = await this.roleCredentials();
        for (const t of due) {
          const key = codeartifactKey(t);
          try {
            this.caTokens.set(key, await tradeCodeArtifact(t, creds, way, dial, new Date(now)));
            if (this.caFailures.delete(key)) log(`gateway: CodeArtifact traded ${key} again`);
          } catch (e) {
            const why = (e as Error).message;
            if (this.caFailures.get(key)?.why !== why) log(`gateway: CodeArtifact trade of ${key} failed: ${why}`);
            this.caFailures.set(key, { why, at: now });
          }
        }
      } catch (e) {
        const why = (e as Error).message;
        for (const t of due) {
          const key = codeartifactKey(t);
          if (this.caFailures.get(key)?.why !== why) log(`gateway: CodeArtifact trade of ${key} failed: ${why}`);
          this.caFailures.set(key, { why, at: now });
        }
      }
    }
    const want = new Set(trades.map(codeartifactKey));
    for (const [k, t] of this.caTokens) if (!want.has(k) || t.expires <= now) this.caTokens.delete(k);
    for (const k of this.caFailures.keys()) if (!want.has(k)) this.caFailures.delete(k);
  }

  /**
   * The newest orders every Ready gateway replica has loaded (AFK-2972), from
   * the generation each answers with: the oldest of theirs among the configs
   * it rendered. A replica that can't open a file its config names counts as
   * the one before, and one that answers with none of them, or doesn't
   * answer, leaves it unknown, as does a gateway with no Ready replica: null.
   */
  async gatewayServed(ready: any[] | null = null): Promise<{ digest: string; pending: GatewayPending[] } | null> {
    if (!this.cfg.gateway || this.gatewayWrites.length === 0) return null;
    ready ??= await this.readyReplicas();
    if (ready.length === 0) return null;
    let at = this.gatewayWrites.length - 1;
    for (const pod of ready) {
      const got = readGeneration(await this.askReplica(replicaUrl(pod, "/generation")).catch(() => ""));
      let i = got ? this.gatewayWrites.findIndex((w) => w.generation === got.generation) : -1;
      if (got && i >= 0 && got.missing > 0) i -= 1;
      if (i < 0) return null;
      at = Math.min(at, i);
    }
    const { digest, pending } = this.gatewayWrites[at];
    return { digest, pending };
  }

  /** Its gateway's Ready replicas: running, not ending, with an address. */
  async readyReplicas(): Promise<any[]> {
    const pods = await this.kube.list(`/api/v1/namespaces/${this.cfg.namespace}/pods?labelSelector=${encodeURIComponent("app=afk-gateway")}`);
    return pods.filter(
      (p) => p.status?.phase === "Running" && !p.metadata?.deletionTimestamp && p.status?.podIP && (p.status?.conditions ?? []).some((c: { type?: string; status?: string }) => c.type === "Ready" && c.status === "True"),
    );
  }

  /**
   * The listeners Envoy rejected on each Ready replica (AFK-10349), from its
   * `/rejected`: Envoy applies every listener of an update but a bad one, so
   * a replica can serve the newest generation without that listener. Each
   * rejection is logged whole once, while it stands; the hub is told the
   * replica, the listener and the reason with any regex cut out. A replica
   * that doesn't answer, or answers from a config older than the route,
   * says nothing.
   */
  async gatewayRejected(ready: any[]): Promise<GatewayRejected[]> {
    const out: GatewayRejected[] = [];
    const seen = new Set<string>();
    for (const pod of ready) {
      const replica = String(pod.metadata?.name ?? "");
      const got = readRejected(await this.askReplica(replicaUrl(pod, "/rejected")).catch(() => ""));
      for (const r of got ?? []) {
        const key = `${replica}\0${r.listener}\0${r.reason}`;
        seen.add(key);
        if (!this.rejectedLogged.has(key)) log(`gateway: replica ${replica} rejected listener ${r.listener}: ${r.reason}`, "warn");
        out.push({ replica, listener: r.listener, reason: rejectedReason(r.reason) });
      }
    }
    this.rejectedLogged = seen;
    // The hub reads 20 at most: more says nothing the first don't.
    return out.slice(0, 20);
  }

  /**
   * Each gateway pod stamped with what its ConfigMaps now hold (AFK-11175,
   * `CONFIG_ANNOTATION`), once they are written: the pod's update has its
   * kubelet remount them at once, rather than at its next sync, up to about
   * a minute on. The pods are those the round listed before it wrote, so a
   * stamp lists nothing more. A pod stamped already, or ending, is left
   * alone, so the same files stamp each pod once; a pod made since mounted
   * them fresh, and the next round's stamp only says so. A stamp refused is
   * said and left to the next round, which the kubelet's own sync overtakes
   * at worst.
   */
  async stampGateway(pods: Record<string, any>[], mark: string): Promise<void> {
    let stamped = 0;
    for (const pod of pods) {
      if (pod.metadata?.deletionTimestamp || pod.metadata?.annotations?.[CONFIG_ANNOTATION] === mark) continue;
      try {
        await this.kube.patch(`/api/v1/namespaces/${this.cfg.namespace}/pods/${pod.metadata.name}`, { metadata: { annotations: { [CONFIG_ANNOTATION]: mark } } });
        stamped++;
      } catch (e) {
        log(`gateway: replica ${pod.metadata.name} not stamped: ${(e as Error).message}`);
      }
    }
    if (stamped > 0) log(`gateway: ${stamped} replica${stamped === 1 ? "" : "s"} stamped with config ${mark.slice(0, 12)}, so each loads it now`);
  }

  /**
   * The gateway's replicas rolled onto a new bootstrap (AFK-10348): Envoy
   * reads `envoy.yaml` only at its start, so its runtime, its overload
   * manager and anything else there would otherwise wait for the next pod.
   * Called once the ConfigMap holds it, it stamps the bootstrap's hash on the
   * Deployment's pod template, which rolls the replicas one at a time
   * (`maxUnavailable: 0`), each new one mounting it; the same hash again
   * changes nothing, so a bootstrap rolls them once.
   */
  async rollGateway(envoyYaml: string): Promise<void> {
    const want = bootstrapHash(envoyYaml);
    if (this.gatewayBootstrap === want) return;
    const at = `/apis/apps/v1/namespaces/${this.cfg.namespace}/deployments/afk-gateway`;
    const d = await this.kube.get(at);
    if (!d) return;
    if (d.spec?.template?.metadata?.annotations?.[BOOTSTRAP_ANNOTATION] !== want) {
      await this.kube.patch(at, { spec: { template: { metadata: { annotations: { [BOOTSTRAP_ANNOTATION]: want } } } } });
      log(`gateway: its bootstrap is new (${want}), so its replicas roll onto it`);
    }
    this.gatewayBootstrap = want;
  }

  /**
   * Its gateway replicas' memory (AFK-6687), for the hub's alert: each
   * running replica's working set from the cluster's metrics API, read at most
   * once a {@link GATEWAY_MEMORY_LOOK_MS}. A cluster that serves no metrics
   * API, or a Role from before this one that may not read it, leaves each
   * working set null, said once in the log, and its OOM kills still read
   * from the pods.
   */
  async gatewayMemory(): Promise<GatewayReplicaMemory[]> {
    if (this.gatewayMemoryAt && Date.now() - this.gatewayMemoryAt.at < GATEWAY_MEMORY_LOOK_MS) return this.gatewayMemoryAt.replicas;
    const selector = encodeURIComponent("app=afk-gateway");
    const pods = await this.kube.list(`/api/v1/namespaces/${this.cfg.namespace}/pods?labelSelector=${selector}`);
    const metrics = await this.kube.list(`/apis/metrics.k8s.io/v1beta1/namespaces/${this.cfg.namespace}/pods?labelSelector=${selector}`).catch((e) => {
      if (!this.gatewayMemoryAt || this.gatewayMemoryAt.replicas.some((r) => r.workingSetBytes !== null)) log(`gateway: memory: the metrics API: ${(e as Error).message}`);
      return [];
    });
    const replicas = gatewayReplicasOf(pods, metrics);
    this.gatewayMemoryAt = { at: Date.now(), replicas };
    return replicas;
  }

  /**
   * Its own pod (AFK-5351), read at each hello: the kubelet's restarts of its
   * container, how the instance before this one ended, its memory limit, and
   * its own memory's per-minute peaks (AFK-12618).
   * A pod it can't read says only its name and this process's start, and
   * the failure once in the log.
   */
  async ownPod(): Promise<CellAgentPod> {
    const name = hostname();
    try {
      const pod = await this.kube.get(`/api/v1/namespaces/${this.cfg.namespace}/pods/${encodeURIComponent(name)}`);
      if (!pod) throw new Error(`no pod ${name} in ${this.cfg.namespace}`);
      this.ownPodUnread = false;
      return { ...agentPodOf(pod, name, this.startedAt), peaks: this.ownMemory.peaks() };
    } catch (e) {
      if (!this.ownPodUnread) log(`agent: its own pod: ${(e as Error).message}`, "warn");
      this.ownPodUnread = true;
      return { pod: name, startedAt: new Date(this.startedAt).toISOString(), restarts: null, lastEnd: null, limitBytes: null, peaks: this.ownMemory.peaks() };
    }
  }

  /**
   * The gateway's request log, shipped to the hub: each of its pods' new
   * lines since the last shipped, read through the cluster's API. The hub
   * keeps each line once, so reading a little twice (a restart re-reads ten
   * minutes) costs nothing; a batch the hub refuses is read again next time.
   */
  async shipGatewayLog(): Promise<number> {
    if (!this.cfg.gateway || this.shipping) return 0;
    this.shipping = true;
    let shipped = 0;
    try {
      const pods = await this.kube.list(`/api/v1/namespaces/${this.cfg.namespace}/pods?labelSelector=${encodeURIComponent("app=afk-gateway")}`);
      for (const pod of pods) {
        const name = String(pod.metadata?.name ?? "");
        if (!name || pod.status?.phase !== "Running") continue;
        const since = this.logSince.get(name) ?? new Date(Date.now() - 10 * 60_000).toISOString();
        const text = await this.kube.text(
          `/api/v1/namespaces/${this.cfg.namespace}/pods/${name}/log?container=envoy&timestamps=true&limitBytes=8000000&sinceTime=${encodeURIComponent(since.replace(/\.\d+Z$/, "Z"))}`,
        );
        const lines = gatewayLogLines(text, since);
        for (let i = 0; i < lines.length; i += GATEWAY_LOG_BATCH) {
          const batch = lines.slice(i, i + GATEWAY_LOG_BATCH);
          await this.call(this.cfg.machines, "/api/cells/agent/gateway-log", { pod: name, requests: batch.map((l) => l.request) } satisfies GatewayLogBatch);
          this.logSince.set(name, batch[batch.length - 1].ts);
          shipped += batch.length;
        }
      }
      for (const known of this.logSince.keys()) if (!pods.some((p) => p.metadata?.name === known)) this.logSince.delete(known);
    } finally {
      this.shipping = false;
    }
    return shipped;
  }

  // -------------------------------------------------------------------------
  // Upgrading to the chart the hub names.

  async upgradeTo(chart: CellChart | null): Promise<void> {
    if (!chart || chart.version === this.cfg.chartVersion || this.upgrading) return;
    if (this.failedUpgrade?.version === chart.version && Date.now() - this.failedUpgrade.at < 30 * 60_000) return;
    this.upgrading = true;
    const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-chart-"));
    try {
      log(`the hub names chart ${chart.version}; this cell runs ${this.cfg.chartVersion}: upgrading`);
      await run(this.helm, ["pull", `oci://${this.cfg.zotHost}/afk/charts/afk-cell`, "--version", chart.version, "--destination", dir]);
      const file = path.join(dir, `afk-cell-${chart.version}.tgz`);
      const digest = `sha256:${createHash("sha256").update(readFileSync(file)).digest("hex")}`;
      if (digest !== chart.digest) throw new Error(`the chart pulled is ${digest}, not the ${chart.digest} the hub named: not installed`);
      // Where the cell verifies afk's releases (AFK-3764), only a chart signed by the release key: the agent's own code ships in it.
      if (this.cfg.releaseKey) {
        const why = await chartUnsignedBecause(this.zotRegistry(), releaseKey(this.cfg.releaseKey), "afk/charts/afk-cell", chart.version, digest);
        if (why) {
          this.unsignedRefused = { version: chart.version, why };
          throw new Error(`${why}: not installed`);
        }
      }
      // The agent's own image, where the chart names one (AFK-4677): every
      // part of it in the cell's Zot, and signed, while this pod still runs
      // to sync it, since the new pod is made only once this one has gone.
      const agentImage = agentImageOf(await run(this.helm, ["show", "values", file]));
      if (agentImage) {
        const held = await agentImageHeldBecause(this.zotPull(), agentImage);
        if (held) throw new Error(`${held}: not installed`);
        if (this.cfg.releaseKey) {
          const { repository, digest: pin } = agentImageParts(agentImage)!;
          const why = await unsignedBecause(this.zotRegistry(), releaseKey(this.cfg.releaseKey), repository, pin);
          if (why) {
            this.unsignedRefused = { version: chart.version, why };
            throw new Error(`${why}: not installed`);
          }
        }
      }
      // Client-side, as install.sh installs: an unchanged object is then left
      // alone, where a server-side apply would patch even the chart's
      // cluster-scoped objects, which this agent may only read. The new
      // chart's defaults under the cell's own values (AFK-1403): with
      // --reuse-values Helm kept the old chart's defaults too, so a bumped
      // image pin never reached a running cell.
      await run(this.helm, ["upgrade", this.cfg.release, file, "--namespace", this.cfg.namespace, "--reset-then-reuse-values", "--server-side=false", "--set", `chart.version=${chart.version}`]);
      log(`upgraded to ${chart.version}; this pod is replaced by the new one, and takes no more tasks`);
      this.replacing = Date.now();
    } catch (e) {
      log(`the upgrade failed: ${(e as Error).message}`, "error");
      this.failedUpgrade = { version: chart.version, at: Date.now() };
      this.upgrading = false;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // Tasks.

  /**
   * Every task the hub can send, by action (AFK-1096): typed off the hub's
   * `CellTasks`, so a task it adds that isn't handled here fails the
   * typecheck. Each handler still checks what actually arrives.
   */
  readonly handlers: { [A in CellAction]: (args: CellTasks[A]["args"], taskId?: string) => Promise<CellTasks[A]["result"]> } = {
    copy: (a) => this.copy(a),
    digest: (a) => this.digest(a),
    check: (a, taskId) => this.check(a, taskId),
    "check-stop": (a) => this.checkStop(a),
    "check-head": (a) => this.checkHead(a),
    "check-keep": (a) => this.checkKeep(a),
    "env-build": (a, taskId) => this.envBuild(a, taskId),
    "image-build": (a, taskId) => this.imageBuild(a, taskId),
    "release-sign": (a) => this.releaseSign(a),
    "release-keep": (a) => this.releaseKeep(a),
    "release-drop": (a) => this.releaseDrop(a),
    "release-unhold": (a) => this.releaseUnhold(a),
    "env-hold": (a) => this.envHold(a),
    "env-install": (a) => this.envInstall(a),
    "env-restart": (a) => this.envAct("env-restart", a),
    "env-stop": (a) => this.envAct("env-stop", a),
    "env-status": (a) => this.envAct("env-status", a),
    "env-logs": (a) => this.envAct("env-logs", a),
    "env-report": (a) => this.envAct("env-report", a),
    "env-remove": (a) => this.envAct("env-remove", a),
    "env-door": (a) => this.envDoor(a),
    "env-exec": (a) => this.envExec(a),
    "env-secret": (a) => this.envSecret(a),
    "check-service": (a) => this.checkService(a),
    session: (a) => this.startSession(a),
    "toolchain-build": (a, taskId) => this.buildToolchain(a, taskId),
    "delivery-build": (a, taskId) => this.deliveryBuild(a, taskId),
    "click-op-run": (a, taskId) => this.clickOpRun(a, taskId),
    "click-op-run-stop": (a) => this.clickOpRunStop(a),
    "click-op-run-code": (a) => this.clickOpRunCode(a),
    images: () => this.images(),
    "pool-room": () => this.poolRoom(),
    probe: (a) => this.probe(a),
    "cell-read": (a) => this.cellRead(a),
  };

  /**
   * Run a task and report how it went (AFK-6104). The report goes until the
   * hub answers it, and the task stays held meanwhile, so the hub never
   * judges it lost. A report that fails on the way is never the task's own
   * error. Where the hub refuses a result, one short failure naming the
   * refusal goes in its place, so the task is settled rather than asked again.
   */
  async task(cmd: CellCommand): Promise<void> {
    this.held.add(cmd.taskId);
    let answered: CellTaskReport | null = null;
    try {
      let report: CellTaskReport;
      try {
        if (!Object.hasOwn(this.handlers, cmd.action)) throw new Error(`no such task: ${cmd.action}`);
        const handle = this.handlers[cmd.action] as (args: unknown, taskId: string) => Promise<Record<string, unknown> | object>;
        report = { taskId: cmd.taskId, ok: true, result: await handle(cmd.args, cmd.taskId) };
      } catch (e) {
        report = { taskId: cmd.taskId, ok: false, error: (e as Error).message };
      }
      try {
        await this.sendReport(cmd.action, report);
        answered = report;
      } catch (e) {
        if (e instanceof ReportGaveUp) {
          log(`${cmd.action} ${cmd.taskId}: ${e.message}`, "error");
          return;
        }
        log(`${cmd.action} ${cmd.taskId}: the hub refused its report (${(e as Error).message})`, "warn");
        if (report.ok) await this.sendReport(cmd.action, { taskId: cmd.taskId, ok: false, error: `the hub refused this ${cmd.action}'s result: ${(e as Error).message}` }).catch((e: Error) => log(`${cmd.action} ${cmd.taskId}: the hub refused its failure too (${e.message})`, "warn"));
      }
    } finally {
      this.held.delete(cmd.taskId);
    }
    // A check that made no pod (AFK-13521): the hub asks for what needs it as its answer arrives, so the agent polls for that at once.
    if (madeNoPod(cmd.action, answered)) this.pollAgain();
  }

  /**
   * The extra poll (AFK-13521): one outside the round, sent once a check
   * answered without a pod, since the hub asks for the checks that need it
   * as that answer arrives, while the round polls again only after its
   * orders, its reads and a second's sleep. It carries only the tasks the
   * agent holds, so the hub judges no Sandbox and orders no resize, and
   * only the tasks its answer brings are started: every other order comes
   * again with the round's next poll. None goes from the moment a hello
   * or the round's poll is sent until the tasks its answer brings have all
   * started (`ordersOpen`), since its list of tasks held would miss them
   * and the hub would hand them again, to run twice: one wanted then goes
   * once they have. One at a time, and none while the agent is being
   * replaced. The round's hello and poll end it first (`ordersOf`): its
   * answer, whenever it comes, starts nothing, and a task the hub handed
   * into it is one no poll listed as held, which the hub hands again.
   */
  extraPoll: { ended: boolean; done: Promise<void> } | null = null;
  ordersOpen = false;
  extraWanted = false;

  pollAgain(): void {
    if (this.ordersOpen) {
      this.extraWanted = true;
      return;
    }
    this.extraWanted = false;
    if (this.extraPoll || holdsOff(this.replacing, Date.now())) return;
    const body: CellPoll = { tasks: [...this.held] };
    const extra: { ended: boolean; done: Promise<void> } = { ended: false, done: Promise.resolve() };
    extra.done = this.call(this.cfg.machines, "/api/cells/agent/poll", body, true, POLL_TIMEOUT_MS)
      .then(
        (orders: Partial<CellOrders> | null) => {
          // Ended by the round, or being replaced, it starts nothing: the hub hands what no poll listed as held again (AFK-4589).
          if (extra.ended || this.replacing !== null) return;
          for (const cmd of orders?.commands ?? []) if (cmd.type === "task") void this.task(cmd);
        },
        (e: Error) => {
          if (!extra.ended) log(`its extra poll: ${e.message}`, "warn");
        },
      )
      .finally(() => {
        if (this.extraPoll === extra) this.extraPoll = null;
      });
    this.extraPoll = extra;
  }

  /** Orders asked of the hub by a hello or the round's poll, once any extra poll is ended (AFK-13521): open until `apply` starts their tasks. */
  async ordersOf<T>(ask: () => Promise<T>): Promise<T> {
    if (this.extraPoll) this.extraPoll.ended = true;
    this.extraPoll = null;
    this.ordersOpen = true;
    return await ask();
  }

  /** The tasks of the orders asked all started, or never to be (AFK-13521): an extra poll wanted meanwhile goes now. */
  tasksStarted(): void {
    this.ordersOpen = false;
    if (this.extraWanted) this.pollAgain();
  }

  /** Every report waits on this hold while the hub fails to take them (AFK-6104). */
  readonly reportHold = new ReportHold(hubRefused, REPORT_BACKOFF_MS, REPORT_GIVE_UP_MS, (line) => log(line, "warn"));

  /**
   * Send a finished task's report until the hub answers it (AFK-6104),
   * through the agent's one hold on reports. One that failed on the way
   * may have reached the hub and lost its answer: that is safe, since the
   * hub takes a report for a task it has settled as a repeat. Rejects where
   * the hub refuses it, or with a `ReportGaveUp` past the bound.
   */
  sendReport(action: string, report: CellTaskReport): Promise<void> {
    return this.reportHold.send(`${action} ${report.taskId}'s report`, () => this.call(this.cfg.machines, "/api/cells/agent/report", report));
  }

  /**
   * Every image its cell's pods run (AFK-1453), by namespace: what the hub's
   * vulnerability monitor scans, since the hub reads no cell's pods. It lists
   * pods only where it holds them (AFK-1530): its own namespace, under its
   * own Role, and each namespace labelled for its cell, under the client role
   * it bound there. Never cluster-wide, since a pod's spec carries other
   * cells' and the hub's credentials.
   */
  async images(): Promise<CellTasks["images"]["result"]> {
    // Only namespaces it made, which carry a client and its client role: one labelled for the cell by hand (a stand-in target) holds no binding of its own.
    const labelled = await this.kube.list(`/api/v1/namespaces?labelSelector=${encodeURIComponent(`${CELL_LABEL}=${this.cfg.cell},${CLIENT_LABEL}`)}`);
    const own = { metadata: { name: this.cfg.namespace, labels: { [CELL_LABEL]: this.cfg.cell } } };
    const namespaces = [own, ...labelled.filter((n) => n.metadata?.name !== this.cfg.namespace)];
    const pods = await Promise.all(namespaces.map(async (n) => await this.kube.list(`/api/v1/namespaces/${n.metadata.name}/pods`)));
    return { cell: this.cfg.cell, ...runningImages(namespaces, pods.flat()) };
  }

  /** The least disks a node of its environments' pool attaches, as last read: kept for while the pool has no node up. */
  envDisksPerNode: number | null = null;

  /**
   * What its environments' pool can attach and what holds it (AFK-4379),
   * for the hub to judge a copy's or a Do's own environment's room by. It
   * reads the pool's nodes and their CSINodes, and lists claims only in the
   * environment namespaces it made, under the client role bound there.
   */
  async poolRoom(): Promise<EnvRoomResult> {
    if (!this.cfg.environments) throw new Error("this cell's chart names no environments domain, so it serves no environments");
    const pool = this.cfg.environmentsPool;
    if (!pool) return { perNode: null, most: null, nodes: 0, foreign: 0, namespaces: [] };
    const selector = { ...pool.nodeSelector, ...(pool.toleration ? { [pool.toleration.key]: pool.toleration.value } : {}) };
    const label = Object.entries(selector).map(([k, v]) => `${k}=${v}`).join(",");
    const nodes = await this.kube.list(`/api/v1/nodes?labelSelector=${encodeURIComponent(label)}`);
    const csinodes = await Promise.all(nodes.map((n) => this.kube.get(`/apis/storage.k8s.io/v1/csinodes/${n.metadata.name}`).catch(() => null)));
    const labelled = await this.kube.list(`/api/v1/namespaces?labelSelector=${encodeURIComponent(`${CELL_LABEL}=${this.cfg.cell},${PURPOSE_LABEL}=environment`)}`);
    // A namespace being torn down, or one whose client role binding has gone, is left out rather than failing the read (AFK-7685): the disks its claims hold still count, as attached.
    const claims = await Promise.all(
      labelled.map(async (n) => {
        try {
          return {
            namespace: n,
            claims: await this.kube.list(`/api/v1/namespaces/${n.metadata.name}/persistentvolumeclaims`),
            pods: await this.kube.list(`/api/v1/namespaces/${n.metadata.name}/pods`),
          };
        } catch (e) {
          if (n.status?.phase === "Terminating" || /: (403|404)\b/.test((e as Error).message)) return null;
          throw e;
        }
      }),
    );
    const room = envRoomOf(nodes, csinodes, claims.filter((c) => c !== null), this.cfg.environmentsMost);
    if (room.perNode !== null) this.envDisksPerNode = room.perNode;
    // What else asks for the pool's nodes (AFK-8179): the system's daemons on each, and a journey's record run where the cell puts one here.
    const replays = recordPool(this.cfg, { record: "x" }) === pool;
    const checks = await this.kube.list(`/api/v1/namespaces?labelSelector=${encodeURIComponent(`${CELL_LABEL}=${this.cfg.cell},${PURPOSE_LABEL}=checks`)}`);
    const others = await this.kube.list(`/api/v1/namespaces/kube-system/pods`).catch(() => []);
    const checking: Record<string, any>[] = [];
    for (const ns of checks.map((n) => String(n.metadata?.name ?? "")).filter(Boolean)) {
      checking.push(...(await this.kube.list(`/api/v1/namespaces/${ns}/pods`).catch(() => [])));
    }
    const requests = envRequestsOf(nodes, others, pool, replays, checking);
    if (requests.node) this.envNodeGives = requests.node;
    return { ...room, perNode: room.perNode ?? this.envDisksPerNode, requests: { ...requests, node: requests.node ?? this.envNodeGives } };
  }

  /** What the least node of its environments' pool gives by request, as last read (AFK-8179): kept for while the pool has no node up. */
  envNodeGives: RoomResources | null = null;

  /**
   * A read of the cell for product afk's sessions' `read_cell` (AFK-7221, on
   * the Security lead's terms, AFK-7189). Its own pods' log, under its own
   * Role; events and pods in the client namespaces where it bound the client
   * role, never a client pod's log; and pods, their logs and events in
   * `CELL_READS_SYSTEM`, through the fence's two Roles there. Never
   * cluster-wide, never a Secret or a ConfigMap. Before anything leaves the
   * cell, a pod is reduced to `podStateOf`'s fields, and every name of a
   * client other than the reader is masked (`cellReadMasker`). The hub
   * redacts what it sends on.
   */
  async cellRead(args: CellReadArgs): Promise<CellReadResult> {
    const read = String(args?.read ?? "");
    const sinceSeconds = Math.min(Math.max(Math.round(Number(args.sinceSeconds) || 3600), 60), 24 * 3600);
    const tailLines = Math.min(Math.max(Math.round(Number(args.tailLines) || 2000), 1), CELL_READ_LINES);
    const wanted = args.namespace === undefined || args.namespace === null ? null : String(args.namespace);
    const pod = args.pod === undefined || args.pod === null ? null : String(args.pod);
    if (pod !== null && !/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/.test(pod)) throw new Error("that is not a pod's name");
    // Only namespaces it made, which carry a client and its client role, as images() lists them.
    const labelled = await this.kube.list(`/api/v1/namespaces?labelSelector=${encodeURIComponent(`${CELL_LABEL}=${this.cfg.cell},${CLIENT_LABEL}`)}`);
    const clientNs: CellReadNamespace[] = labelled
      .filter((n) => typeof n.metadata?.name === "string" && n.metadata.name !== this.cfg.namespace)
      .map((n) => ({ name: n.metadata.name, clientId: String(n.metadata.labels?.[CLIENT_LABEL] ?? ""), purpose: textOr(n.metadata.labels?.[PURPOSE_LABEL]) }));
    const masker = cellReadMasker(clientNs, String(args.readerClientId ?? ""), [...this.served.values()]);
    // What the read reaches is templates.mts's to decide, before anything is read.
    const namespaces = cellReadScope(read, wanted, clientNs, (n) => masker.namespace(n));
    const errors: CellReadResult["errors"] = [];
    let masked = 0;
    const clean = (text: string) => {
      const m = masker.mask(text);
      masked += m.count;
      return m.text;
    };
    // A fence from before the system Roles answers 403 there: the agent's self-upgrade comes before the fence's delivery.
    const why = (ns: string, e: Error) => (CELL_READS_SYSTEM.includes(ns) && /\b403\b|forbidden/i.test(e.message) ? `${CELL_FENCE_UNREAD} in ${ns} yet` : clean(e.message));
    // Another client's pods' names, learned before any text is masked, so a log or an event naming one hides it.
    const foreignPods = new Map<string, Record<string, any>[]>();
    for (const ns of clientNs.filter((n) => masker.foreign(n.name))) {
      const pods = await this.kube.list(`/api/v1/namespaces/${ns.name}/pods`).catch((e: Error) => (errors.push({ where: masker.namespace(ns.name), error: clean(e.message) }), []));
      for (const p of pods) if (typeof p.metadata?.name === "string") masker.learn(p.metadata.name);
      foreignPods.set(ns.name, pods);
    }
    // The containers whose scan stopped at `tailLines` (AFK-8984): their older lines in the window weren't read.
    const scanFull: string[] = [];
    let cut = 0;
    const logs = async (ns: string, p: Record<string, any>, only?: string[], previous = false): Promise<{ stamp: string; line: string }[]> => {
      const name = String(p.metadata?.name);
      const out: { stamp: string; line: string }[] = [];
      for (const c of [...(p.spec?.initContainers ?? []), ...(p.spec?.containers ?? [])].map((c: Record<string, any>) => String(c?.name ?? "")).filter((c) => c && (!only || only.includes(c)))) {
        const q = new URLSearchParams({ container: c, sinceSeconds: String(sinceSeconds), tailLines: String(tailLines), timestamps: "true", ...(previous ? { previous: "true" } : {}) });
        // The container before a restart, marked so (AFK-12618).
        const where = previous ? `${name}/${c} (previous)` : `${name}/${c}`;
        try {
          const text = await this.kube.text(`/api/v1/namespaces/${ns}/pods/${encodeURIComponent(name)}/log?${q}`);
          const read = logLinesOf(text, where);
          if (read.length >= tailLines) scanFull.push(clean(where));
          out.push(...read);
        } catch (e) {
          errors.push({ where, error: why(ns, e as Error) });
        }
      }
      return out;
    };
    const newest = (lines: { stamp: string; line: string }[]) => {
      cut += Math.max(0, lines.length - CELL_READ_LINES);
      return lines
        .sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0))
        .slice(-CELL_READ_LINES)
        .map((l) => clean(l.line));
    };

    if (read === "agent-log") {
      const pods = (await this.kube.list(`/api/v1/namespaces/${this.cfg.namespace}/pods?labelSelector=${encodeURIComponent("app=afk-cell-agent")}`)).filter((p) => !pod || p.metadata?.name === pod);
      if (pod && pods.length === 0) throw new Error(`${pod} is not one of this cell's agent pods`);
      const lines = newest((await agentLogReads(pods, (p, previous) => logs(this.cfg.namespace, p, ["agent"], previous))).flat());
      return { lines, namespaces: [this.cfg.namespace], masked, errors, cut, scanFull };
    }
    if (read === "pod-log") {
      const ns = namespaces[0].name;
      if (!pod) throw new Error("a pod's log names its pod");
      const p = await this.kube.get(`/api/v1/namespaces/${ns}/pods/${encodeURIComponent(pod)}`).catch((e: Error) => {
        throw new Error(why(ns, e));
      });
      if (!p) throw new Error(`there is no pod ${pod} in ${ns}`);
      const lines = newest(await logs(ns, p));
      return { lines, namespaces: [ns], masked, errors, cut, scanFull };
    }
    if (read === "pods") {
      const pods: CellPodState[] = [];
      for (const ns of namespaces) {
        const foreign = masker.foreign(ns.name);
        const listed = foreign ? (foreignPods.get(ns.name) ?? []) : await this.kube.list(`/api/v1/namespaces/${ns.name}/pods`).catch((e: Error) => (errors.push({ where: ns.name, error: why(ns.name, e) }), []));
        for (const p of listed) {
          const name = String(p.metadata?.name ?? "");
          if (pod && name !== pod) continue;
          const state = podStateOf(p, foreign ? MASKED_NAME : name, masker.namespace(ns.name));
          if (foreign) masked++;
          pods.push(maskPodState(state, clean));
          if (pods.length >= CELL_READ_ITEMS) break;
        }
      }
      return { pods, namespaces: namespaces.map((n) => masker.namespace(n.name)), masked, errors };
    }
    const events: CellEvent[] = [];
    const since = Date.now() - sinceSeconds * 1000;
    for (const ns of namespaces) {
      const foreign = masker.foreign(ns.name);
      const listed = await this.kube.list(`/api/v1/namespaces/${ns.name}/events`).catch((e: Error) => (errors.push({ where: masker.namespace(ns.name), error: why(ns.name, e) }), []));
      if (foreign) for (const e of listed) if (typeof e.involvedObject?.name === "string") masker.learn(e.involvedObject.name);
      for (const e of listed) {
        const last = eventLast(e);
        if (last && Date.parse(last) < since) continue;
        const name = textOr(e.involvedObject?.name ?? e.regarding?.name);
        if (pod && name !== pod) continue;
        if (foreign && name) masked++;
        events.push({
          namespace: masker.namespace(ns.name),
          kind: textOr(e.involvedObject?.kind ?? e.regarding?.kind),
          name: foreign && name ? MASKED_NAME : name,
          type: textOr(e.type),
          reason: textOr(e.reason),
          message: clean(String(e.message ?? e.note ?? "").slice(0, CELL_READ_LINE_BYTES)),
          count: Number(e.count ?? e.series?.count) || 1,
          last,
        });
      }
    }
    events.sort((a, b) => String(a.last).localeCompare(String(b.last)));
    return { events: events.slice(-CELL_READ_ITEMS), namespaces: namespaces.map((n) => masker.namespace(n.name)), masked, errors };
  }

  /**
   * One GET of each URL its hub asks (AFK-1753), and each probe in another
   * form (AFK-4639): what a product's accepted
   * Ops policy declares to probe of its delivery targets, timed from this
   * cell to the end of each body, so the hub fetches nothing of a client's
   * places itself. Redirects aren't followed, so a probe reaches only the URL
   * named, and a redirect answers as its own status. The hub's `probeUrl`
   * (`src/lib/probes.ts`) runs the same steps off a hub.
   */
  async probe(args: ProbeArgs): Promise<CellTasks["probe"]["result"]> {
    const urls = Array.isArray(args?.urls) ? args.urls.filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u)).slice(0, 100) : [];
    const tasks = Array.isArray(args?.probes) ? args.probes.map(probeTaskOf).filter((t): t is ProbeTask => t !== null).slice(0, 100) : [];
    const timeoutMs = Math.min(Math.max(Number(args?.timeoutMs) || 30_000, 1_000), 60_000);
    return { outcomes: await Promise.all([...urls.map((u) => probeOnce(u, timeoutMs)), ...tasks.map((t) => probeTask(t, timeoutMs))]) };
  }

  /**
   * A delivery's copy, as a Job in the client's delivery namespace: its first
   * container signs in to OpenBao with the client's delivery JWT and writes
   * the target's sign-in into a registry config in memory, and oras copies
   * by digest with it. No other namespace holds that JWT.
   */
  async copy(args: CopyArgs): Promise<CellTasks["copy"]["result"]> {
    const digest = args.source.split("@")[1] ?? "";
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${args.source} is not pinned by digest`);
    const targetHost = args.target.split("/")[0];
    const plain = /\.svc(\.cluster\.local)?(:\d+)?$/.test(targetHost);
    // It reads the cell's Zot as its client's reader (AFK-6259), from its pull secret, mounted.
    const { output } = await this.deliveryJob(args.clientId, "copy", args.target + digest, targetHost, args.credential, [
      "cp",
      "--from-registry-config",
      `${ZOT_PULL_DIR}/config.json`,
      "--to-registry-config",
      "/work/config.json",
      ...(plain ? ["--to-plain-http"] : []),
      `${this.cfg.zotHost}/${args.source}`,
      `${args.target}:${args.tags.join(",")}`,
    ]);
    return { digest, output };
  }

  /**
   * The digest a tag names in a delivery target's registry now (AFK-1195),
   * read as the copy is, from a Job in the client's delivery namespace under
   * its delivery identity: a hub holds no delivery secret and reaches no
   * target registry. Null where the tag names nothing yet.
   */
  async digest(args: DigestArgs): Promise<CellTasks["digest"]["result"]> {
    if (!/^[A-Za-z0-9.-]+(:\d+)?\/[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(String(args.ref))) throw new Error(`${args.ref} is not a registry's tag`);
    const host = args.ref.split("/")[0];
    const plain = /\.svc(\.cluster\.local)?(:\d+)?$/.test(host);
    const { output, failed, logs } = await this.deliveryJob(
      args.clientId,
      "digest",
      args.ref,
      host,
      args.credential,
      ["manifest", "fetch", "--descriptor", "--registry-config", "/work/config.json", ...(plain ? ["--plain-http"] : []), args.ref],
      { allowFail: true },
    );
    // Only oras's own output says whether the tag is there: a sign-in refused is a failure, whatever status it names.
    const fetchedOut = logs.digest ?? "";
    const fetched = /"digest"\s*:\s*"(sha256:[0-9a-f]{64})"/.exec(fetchedOut);
    if (fetched && !failed) return { digest: fetched[1] };
    if (/not ?found|404|manifest unknown/i.test(fetchedOut)) return { digest: null };
    throw new Error(`reading ${args.ref} failed: ${output.slice(-1500)}`);
  }

  /**
   * One oras command as a Job in a client's delivery namespace, its sign-in
   * for `host` written by an init container from the client's delivery
   * secret `credential` under its delivery JWT. Answers with both
   * containers' output; a failed Job throws unless `allowFail`.
   */
  async deliveryJob(
    clientId: string,
    task: "copy" | "digest",
    key: string,
    host: string,
    credential: string | null,
    orasArgs: string[],
    opts: { allowFail?: boolean } = {},
  ): Promise<{ output: string; failed: boolean; logs: Record<string, string> }> {
    const client = this.served.get(clientId);
    if (!client) throw new Error("this cell does not serve that client");
    const ns = namespacesOf(this.cfg, client).delivery;
    const credPath = credential ? credential.replace(/^openbao:/, "").replace(/^delivery\//, "") : "";
    if (credPath && !/^[A-Za-z0-9._/-]+$/.test(credPath)) throw new Error("that credential reference is not a path");
    const name = `${task}-${createHash("sha256").update(key + Date.now()).digest("hex").slice(0, 10)}`;
    const login = `
const fs=require("fs");
const jwt=fs.readFileSync("/jwt/jwt","utf8").trim();
const base=process.env.BAO;
(async()=>{
  const auths={};
  if(process.env.CRED){
    const l=await fetch(base+"/v1/auth/jwt-cells/login",{method:"POST",body:JSON.stringify({role:"delivery",jwt})});
    if(!l.ok) throw new Error("OpenBao refused the delivery identity: "+l.status);
    const t=(await l.json()).auth.client_token;
    const r=await fetch(base+"/v1/delivery/data/"+process.env.CRED,{headers:{"x-vault-token":t}});
    if(!r.ok) throw new Error("OpenBao refused the target's sign-in: "+r.status);
    const c=(await r.json()).data.data;
    auths[process.env.HOST]={auth:Buffer.from(c.username+":"+c.password).toString("base64")};
    await fetch(base+"/v1/auth/token/revoke-self",{method:"POST",headers:{"x-vault-token":t}});
  }
  fs.writeFileSync("/work/config.json",JSON.stringify({auths}),{mode:0o600});
})().catch(e=>{console.error(e.message);process.exit(1)});`;
    const job = {
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: { name, namespace: ns, labels: { [CELL_LABEL]: this.cfg.cell, [CLIENT_LABEL]: client.id, "afk.dev-squad.com/task": task } },
      spec: {
        backoffLimit: 0,
        ttlSecondsAfterFinished: 3600,
        activeDeadlineSeconds: 1200,
        template: {
          metadata: { labels: { [CELL_LABEL]: this.cfg.cell, "afk.dev-squad.com/task": task } },
          spec: {
            restartPolicy: "Never",
            automountServiceAccountToken: false,
            ...pullSecrets(this.cfg),
            // fsGroup, so oras's uid reads the pull secret, which no one else in the pod can.
            securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532, seccompProfile: { type: "RuntimeDefault" } },
            ...placementSpec(burstPool(this.cfg)),
            volumes: [
              { name: "jwt", secret: { secretName: "openbao-jwt" } },
              { name: "work", emptyDir: { medium: "Memory" } },
              ...(task === "copy" ? [zotPullVolume()] : []),
            ],
            initContainers: [
              {
                name: "sign-in",
                image: process.env.CELL_NODE_IMAGE ?? "node:24-alpine",
                command: ["node", "-e", login],
                env: [
                  { name: "BAO", value: `http://${this.cfg.serviceHost}:8200` },
                  { name: "CRED", value: credPath },
                  { name: "HOST", value: host },
                ],
                volumeMounts: [{ name: "jwt", mountPath: "/jwt", readOnly: true }, { name: "work", mountPath: "/work" }],
                securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
                resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "256Mi" } },
              },
            ],
            containers: [
              {
                name: task,
                image: this.cfg.oras,
                args: orasArgs,
                volumeMounts: [{ name: "work", mountPath: "/work", readOnly: true }, ...(task === "copy" ? [ZOT_PULL_MOUNT] : [])],
                securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
                resources: { requests: { cpu: "100m", memory: "128Mi" }, limits: { memory: "1Gi" } },
              },
            ],
          },
        },
      },
    };
    await this.kube.create(`/apis/batch/v1/namespaces/${ns}/jobs`, job);
    log(`${task === "copy" ? "copying" : "reading"} ${key.replace(/sha256:[0-9a-f]{64}$/, "")} as Job ${ns}/${name}`);
    for (const until = Date.now() + 20 * 60_000; Date.now() < until; ) {
      await sleep(3_000);
      const j = await this.kube.get(`/apis/batch/v1/namespaces/${ns}/jobs/${name}`);
      const done = j?.status?.succeeded > 0;
      const failed = j?.status?.failed > 0;
      if (!done && !failed) continue;
      const pods = await this.kube.list(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(`job-name=${name}`)}`);
      let output = "";
      const logs: Record<string, string> = {};
      for (const p of pods) {
        for (const c of ["sign-in", task]) {
          const r = await this.logOf(ns, p.metadata.name, c);
          if (r) {
            output += `[${c}] ${r}\n`;
            logs[c] = (logs[c] ?? "") + r;
          }
        }
      }
      if (failed && !opts.allowFail) throw new Error(`the ${task} failed: ${output.slice(-2000)}`);
      return { output: output.slice(-4000), failed, logs };
    }
    throw new Error(`the ${task} did not finish in 20 minutes`);
  }

  /**
   * A lander's check (AFK-812): its pod, watched until it ends, and its
   * setup's and check's output. A pod that can't get on (an image that won't
   * pull, a service that never comes up) is ended at once, with why. The pod
   * is removed afterwards; its output is in the answer. While it runs, its
   * output so far goes to the hub every few seconds (AFK-2288), as task
   * `taskId`'s progress. A check the hub asks to hand files back
   * (AFK-2585) gets a token of its own, which its pod posts them under; its
   * answer carries them only where the check ended 0, and a pass whose files
   * never arrived is no pass. A check that declares a report (AFK-3178)
   * gets a token too, and its answer carries the report, passed or failed,
   * or why there is none; a report never makes a check pass or fail.
   */
  async check(given: CheckArgs, taskId?: string): Promise<CellTasks["check"]["result"]> {
    const client = this.served.get(given.clientId);
    if (!client) throw new Error("this cell does not serve that client");
    // An eval's run is never adopted (AFK-4320): its pod goes at its deadline, and the hub's run is lost.
    if (given.adopt && given.eval === true) return { setup: null, check: null, error: null, adopted: { how: "lost", pod: given.name, why: "an eval's run is not adopted across a restart" } };
    if (given.adopt) return await this.adoptCheck(client, given, taskId);
    const key = `${given.eval === true ? namespacesOf(this.cfg, client).sessions : namespacesOf(this.cfg, client).checks}/${given.name}`;
    // Asked again for a run it still watches, one it re-watched after a restart included (AFK-4200), it joins it, never making the pod twice.
    const live = this.inflight.get(key);
    if (live && sameRun(given, live)) return await joinRun(live, taskId);
    const run: CheckInFlight = { candidate: given.candidate ?? null, tree: given.tree, listeners: new Set<string>(taskId ? [taskId] : []), done: null as unknown as Promise<CellTasks["check"]["result"]>, claimed: true };
    // Named before anything is awaited, so its pod's first ask finds it (AFK-14918).
    this.treeShares.name(given.tree, key.slice(0, key.indexOf("/")), given.candidate);
    run.done = this.runCheck(client, given, run.listeners)
      .then((r) => this.withClamp(r, given.name))
      .finally(() => {
        this.checkClamps.delete(given.name);
        this.treeShares.unname(given.tree);
      });
    this.inflight.set(key, run);
    try {
      const r = await run.done;
      this.checkAnswers.keep(key, run.candidate, r, run.tree);
      return r;
    } finally {
      if (this.inflight.get(key) === run) this.inflight.delete(key);
    }
  }

  /**
   * A hub that restarted asks again for a check its last life started
   * (AFK-4042), under the same name, never making a pod: the agent joins the
   * one it still watches, its `-retry` first, sending its progress to this
   * task too; or answers with what it kept of one that ended. Where that
   * run checked another tree, or named none, its pod goes and the run is
   * lost. Where nothing of it is known, a pod an earlier life of this agent
   * left goes, and the run is lost if a pod of it was made, or might have
   * been before this agent started; otherwise it never started, and the
   * hub runs it under the same name. A pod it removes is gone before it
   * answers, so the run that follows has its room.
   */
  async adoptCheck(client: CellClient, given: CheckArgs, taskId?: string): Promise<CellTasks["check"]["result"]> {
    const ns = namespacesOf(this.cfg, client).checks;
    const lost = (pod: string, why: string): CellTasks["check"]["result"] => ({ setup: null, check: null, error: why, adopted: { how: "lost", pod, why } satisfies CheckAdopted });
    const otherTree = (candidate: string | null) => (candidate ? "it checked another tree than this run's" : "its run named no tree, so it can't be told to check this run's");
    const names = [`${given.name}-retry`, given.name];
    // What no task of this agent's watches may be in the record its last life is still writing (AFK-7730).
    if (!names.some((pod) => this.inflight.has(`${ns}/${pod}`))) await this.checkRecord.readAgain(names.map((pod) => `${ns}/${pod}`)).catch((e) => log(`its record of checks wasn't read again: ${(e as Error).message}`, "warn"));
    for (const pod of names) {
      const key = `${ns}/${pod}`;
      const live = this.inflight.get(key);
      if (live) {
        if (!sameRun(given, live)) {
          await this.kube.remove(`/api/v1/namespaces/${ns}/pods/${pod}`).catch(() => {});
          await live.done.catch(() => null);
          await this.checkPodGone(ns, pod);
          log(`removed check pod ${key} for an adopt: ${otherTree(live.candidate)}`);
          return lost(pod, otherTree(live.candidate));
        }
        const joined = await joinRun(live, taskId);
        if (live.lost) return lost(pod, live.lost);
        return { ...joined, adopted: { how: "joined", pod } };
      }
      const kept = this.checkAnswers.get(key);
      if (kept) return sameRun(given, kept) ? { ...kept.result, adopted: { how: "kept", pod } } : lost(pod, otherTree(kept.candidate));
      // One this agent, or the life before it, knows why it lost (AFK-7730).
      const why = this.checkAnswers.lostWhy(key);
      if (why) return lost(pod, why);
    }
    let removed = false;
    for (const pod of names) {
      // Only a pod labelled as a check, in the asking client's checks namespace, as `sweepCheckPods` reads them.
      const left = await this.kube.get(`/api/v1/namespaces/${ns}/pods/${pod}`).catch(() => null);
      if (left?.metadata?.labels?.[TASK_LABEL] !== "check") continue;
      await this.kube.remove(`/api/v1/namespaces/${ns}/pods/${pod}`).catch(() => {});
      await this.kube.remove(`/api/v1/namespaces/${ns}/secrets/${pod}`).catch(() => {});
      await this.checkPodGone(ns, pod);
      log(`removed check pod ${ns}/${pod} for an adopt: no task of this agent's watched it`);
      removed = true;
    }
    if (removed || this.checkAnswers.hasRun(`${ns}/${given.name}`) || this.checkAnswers.hasRun(`${ns}/${given.name}-retry`)) {
      return lost(given.name, "its pod ended while no hub was listening, and its answer is no longer kept");
    }
    const since = Date.parse(given.adopt!.since);
    if (!(since >= this.startedAt)) return lost(given.name, "this agent started after the run did, so it can't say whether a pod of it ran");
    return { setup: null, check: null, error: null, adopted: { how: "unstarted", pod: given.name } };
  }

  /**
   * Where a check pod no node has taken stands (AFK-4435): waiting for a node
   * where the cluster's autoscaler last said it is adding one for it, else
   * for room, once it has waited `CHECK_ROOM_GRACE_MS` with no word (the
   * autoscaler reads a new pod within seconds); before that, nothing yet.
   * A pod on the cell's own pool where its sessions' room is fixed
   * (`fixed`, AFK-14623) waits for room at once (AFK-14853): no node is
   * added there, so no word comes to wait for. Only its own events since it
   * was made count, since a pod made again on the cell's pool has the same
   * name. The autoscaler's newest word comes back beside it (AFK-5383).
   */
  async checkPodWait(ns: string, pod: Record<string, any>, unplacedMs: number, fixed = false): Promise<{ room: CheckPodRoom | null; word: CheckScaleWord | null }> {
    const name = String(pod.metadata?.name ?? "");
    const selector = encodeURIComponent(`involvedObject.kind=Pod,involvedObject.name=${name}`);
    const events = await this.kube.list(`/api/v1/namespaces/${ns}/events?fieldSelector=${selector}`).catch(() => []);
    // The word itself goes back too, so a pod that falls back records the word its hub was told (AFK-5383).
    const word = scaleWordOf(events, pod.metadata?.creationTimestamp ?? null);
    return { room: waitOfWord(word) ?? (fixed || unplacedMs >= CHECK_ROOM_GRACE_MS ? "room" : null), word };
  }

  /**
   * A check pod's landing became its train's head (AFK-4435): from `at` its
   * pod may fall back to the cell's pool, and its deadline counts. Told for
   * a pod this agent doesn't watch, nothing changes.
   */
  async checkHead(args: CheckHeadArgs): Promise<CellTasks["check-head"]["result"]> {
    const client = this.served.get(args.clientId);
    if (!client) throw new Error("this cell does not serve that client");
    const key = `${namespacesOf(this.cfg, client).checks}/${args.name}`;
    if (!this.checking.has(key)) return { told: false };
    this.heads.set(key, args.at);
    return { told: true };
  }

  /** Wait until a check's pod is gone, for at most two minutes. */
  async checkPodGone(ns: string, pod: string): Promise<void> {
    const until = Date.now() + 120_000;
    while (Date.now() < until && (await this.kube.get(`/api/v1/namespaces/${ns}/pods/${pod}`).catch(() => null))) await sleep(CHECK_POLL_MS);
  }

  /**
   * A check's pod clamped at what the largest node it lands on can give it
   * (AFK-10860, {@link clampPodMemory}; its CPU since AFK-13231,
   * {@link clampPodCpu}), read as the pod is made: what it declared and
   * asks, or null where it fits, where no node it lands on is up, or where
   * the nodes, their DaemonSets or the cluster's own workloads can't be
   * read, so its room isn't known.
   */
  async fitCheckPod(pod: Record<string, any>): Promise<CheckClamp | null> {
    try {
      const [nodes, daemonSets, workloads] = await this.checkRoomReads();
      // The cluster's own workloads unread, the room isn't known, so nothing is clamped, as on the session side.
      if (!workloads) return null;
      const memory = await this.fitCheckMemory(pod, { nodes, daemonSets, workloads });
      const cpu = await this.fitCheckCpu(pod, { nodes, daemonSets, workloads });
      return memory || cpu ? { ...memory, ...cpu } : null;
    } catch (e) {
      log(`${pod.metadata?.name}: its room wasn't read, so its requests stand as declared: ${(e as Error).message}`, "warn");
      return null;
    }
  }

  /** Whether a check's pod runs under the cell's sandbox, whose RuntimeClass overhead its node pays too. */
  private sandboxedPod(pod: Record<string, any>): boolean {
    return !!this.cfg.sandbox && pod.spec?.runtimeClassName === this.cfg.sandbox.runtimeClass;
  }

  /** A check pod's memory request clamped by {@link clampPodMemory}, logged where it was. */
  private async fitCheckMemory(pod: Record<string, any>, read: RoomRead): Promise<CheckClamp | null> {
    const room = podRoomBytes(pod, { ...read, overhead: this.sandboxedPod(pod) ? await this.sandboxOverheadBytes() : 0 }, bytesOf);
    const clamp = room === null ? null : clampPodMemory(pod, room, bytesOf);
    if (clamp) log(`${pod.metadata?.name}: its memory request clamped to ${Math.round(clamp.askedBytes! / 2 ** 20)} MiB of the ${Math.round(clamp.declaredBytes! / 2 ** 20)} MiB it declares, the most a node it lands on gives`);
    return clamp;
  }

  /** A check pod's CPU request clamped by {@link clampPodCpu} (AFK-13231), a container naming none counted at its namespace's default, logged where it was. */
  private async fitCheckCpu(pod: Record<string, any>, read: RoomRead): Promise<CheckClamp | null> {
    const room = podRoom(pod, { ...read, overhead: this.sandboxedPod(pod) ? await this.sandboxOverheadMillis() : 0 }, CPU);
    const clamp = room === null ? null : clampPodCpu(pod, room, cpuMillisOf((this.cfg.limits ?? CLIENT_LIMITS).defaultRequest.cpu));
    if (clamp) log(`${pod.metadata?.name}: its CPU request clamped to ${clamp.askedMillis}m of the ${clamp.declaredMillis}m it declares, the most a node it lands on gives`);
    return clamp;
  }

  /** Each check pod's clamp as it was last made (AFK-10860), by its run's name, until its run's answer takes it. */
  checkClamps = new Map<string, CheckClamp | null>();

  /** A check's pod made, its memory request first clamped by {@link fitCheckPod}, which its run's answer says. */
  async createCheckPod(ns: string, pod: Record<string, any>): Promise<void> {
    this.checkClamps.set(String(pod.metadata?.name), await this.fitCheckPod(pod));
    try {
      await this.kube.create(`/api/v1/namespaces/${ns}/pods`, pod);
    } catch (e) {
      // A fence from before AFK-14079 admits no Do class in a checks namespace: a Verify ask's pod
      // then waits in no class, which evicts no Do either, until a fence delivery admits it.
      const cls = pod.spec?.priorityClassName;
      if (cls !== `afk-cell-${this.cfg.cell}-do` || !String((e as Error).message).includes(`may not name PriorityClass ${cls}`)) throw e;
      log(`${ns}/${pod.metadata?.name} runs in no class: the fence doesn't let a checks namespace name ${cls} yet`, "warn");
      delete pod.spec.priorityClassName;
      await this.kube.create(`/api/v1/namespaces/${ns}/pods`, pod);
    }
  }

  /** A check run's answer with the clamp its last pod took, where it took one. */
  withClamp(r: CellTasks["check"]["result"], name: string): CellTasks["check"]["result"] {
    const clamped = this.checkClamps.get(name);
    return clamped ? { ...r, clamped } : r;
  }

  /** What {@link fitCheckPod} reads, kept {@link CHECK_ROOM_READ_MS}, so a landing's pods made together read the cluster once. */
  checkRoomRead: { at: number; reads: Promise<[Record<string, any>[], Record<string, any>[], Workload[] | null]> } | null = null;

  checkRoomReads(): Promise<[Record<string, any>[], Record<string, any>[], Workload[] | null]> {
    const held = this.checkRoomRead;
    if (held && Date.now() - held.at < CHECK_ROOM_READ_MS) return held.reads;
    const reads = Promise.all([this.kube.list("/api/v1/nodes"), this.kube.list("/apis/apps/v1/daemonsets"), this.readWorkloads()]);
    // A read that fails is asked again by the next pod.
    reads.catch(() => (this.checkRoomRead = null));
    this.checkRoomRead = { at: Date.now(), reads };
    return reads;
  }

  /**
   * `stuck`'s line on a check's failed service made whole (AFK-11425): the
   * pod's events for it and the log of the instance that ended, read with
   * `previous=true`, since the one running now has only just been started
   * again. Null where no service has restarted.
   */
  async serviceFailed(path: string, pod: Record<string, any>): Promise<string | null> {
    const svc = (pod.status?.initContainerStatuses ?? []).find((c: any) => String(c.name).startsWith(SERVICE_PREFIX) && (c.restartCount ?? 0) > 0);
    if (!svc) return null;
    const name = String(pod.metadata?.name ?? path.split("/").at(-1));
    const selector = encodeURIComponent(`involvedObject.kind=Pod,involvedObject.name=${name}`);
    const events = await this.kube.list(`${path.replace(/\/pods\/[^/]+$/, "/events")}?fieldSelector=${selector}`).catch(() => []);
    // Read as every check pod's log is, again across a kubelet out of reach (AFK-8597); one that still fails gives its words, never an instance that logged nothing.
    let failed = false;
    const kube = {
      text: async (p: string) => {
        failed = false;
        try {
          return await this.kube.text(p);
        } catch (e) {
          failed = true;
          throw e;
        }
      },
    };
    const read = await checkLogs(kube, path)(`container=${svc.name}&previous=true&tailLines=2000`);
    return serviceFailure(pod, svc.name, events, failed ? { unread: read } : { lines: logTail(read).slice(-4_000) });
  }

  /** A check's run, as `check` describes it, its progress going to each of `listeners`. */
  async runCheck(client: CellClient, given: CheckArgs, listeners: Set<string>): Promise<CellTasks["check"]["result"]> {
    // When it took the ask, before what it does ahead of the pod (AFK-5295): its needs' copies, its keep, its network.
    const takenAt = new Date().toISOString();
    const ask: CheckAsk = { ...(await this.checkAsked(given)), client, listeners, takenAt };
    // What its needs kept, on read tokens, and a stage token for what it keeps (AFK-4127); none kept for a need ends it here.
    const out = await this.outputsFor(client, ask.args);
    const notRun = checkNotRun(ask.args, out);
    if (notRun) return notRun;
    const placed = await this.checkPlace(ask.args);
    if ("refused" in placed) return { setup: null, check: null, error: placed.refused };
    const w = await this.checkRunOf(ask, out, placed);
    this.holdCheckRun(w);
    try {
      // Stopped while it was readied, it makes no pod (AFK-14879), and what it took goes back as any run's does.
      if (this.stopsKept.delete(w.key)) {
        log(`${w.key} not run: the hub stopped it before its pod was made`);
        return { setup: null, check: null, error: STOPPED_UNMADE };
      }
      if (w.secret) await this.kube.create(`/api/v1/namespaces/${w.ns}/secrets`, w.secret);
      await this.createCheckPod(w.ns, w.pod);
      // Stopped while its pod was made, it goes at once, and its watch answers it removed.
      if (this.stopsKept.delete(w.key)) await this.kube.remove(w.path);
      this.checkAnswers.ran(w.key);
      log(`checking as pod ${w.key}`);
      await this.watchCheckRun(w);
      return await this.checkRunAnswer(w);
    } finally {
      await this.endCheckRun(w);
    }
  }

  /**
   * A check's args as it runs, and the token its pod hands back on, where it
   * hands back files, a report or a recording. A Mac check's held pod
   * (AFK-3650) runs its services and nothing the hub names, until the hub
   * stops it.
   */
  private async checkAsked(given: CheckArgs): Promise<Pick<CheckAsk, "args" | "wants" | "handBack">> {
    const asked = given.hold === true ? heldArgs(this.cfg, given) : given;
    const args = asked.compose ? { ...asked, compose: { ...asked.compose, image: await this.pinAfk(asked.compose.image) } } : asked;
    const wants = { files: args.handsBack === true, report: args.report !== undefined, recording: args.record !== undefined };
    const handBack = wants.files || wants.report || wants.recording ? randomBytes(24).toString("base64url") : null;
    return { args, wants, handBack };
  }

  /**
   * Which pool a check's pod waits on. The check pods' own pool, where the
   * cell names one (AFK-4739), for a check that neither records nor holds:
   * those stay on the cell's pool. An eval's pod has the eval pool, never the
   * check pods' (AFK-4320), and the lander's own secrets scan the cell's,
   * never waiting on the pool for a node (AFK-5380). A check naming an
   * architecture (AFK-6471) runs only on nodes of it: off a checks pool of
   * another, onto the cell's pool, pinned, else the environments' pool
   * (AFK-12688), and nowhere where none has it ({@link checkPoolOf}).
   */
  private async checkPlace(args: CheckArgs): Promise<CheckPlace | { refused: string }> {
    const nodes = args.arch !== undefined ? await Promise.resolve().then(() => this.kube.list("/api/v1/nodes")).catch((): null => null) : null;
    const placed = checkPoolOf(this.cfg, args, nodes);
    if ("refused" in placed) log(`${args.name} not run: ${placed.refused}`, "warn");
    return placed;
  }

  /**
   * A check's run before its pod is made: what setup made, kept for its key
   * (AFK-4099), setup's image pinned to the digest the key names, and on that
   * pool its architecture; its pod; and its run's proxy URL, which its setup
   * and check read from a Secret rather than the pod's spec (AFK-1531). On a
   * pool its cell's sessions share (AFK-5532), it waits for a node in the
   * check class, which evicts nobody, where the fence has made it, as it does
   * on the cell's pool where its sessions have a fixed room (AFK-14623),
   * where nothing makes it again, and there in the fixed-room check class,
   * which no conversation preempts, once the fence makes it (AFK-14862); a
   * Verify ask's own pod among Dos waits in
   * the Do class where the fence hasn't (AFK-14079).
   */
  private async checkRunOf(ask: CheckAsk, out: CheckOutputs, placed: CheckPlace): Promise<CheckRun> {
    const { client, args } = ask;
    const shared = placed.onPool !== null && sharedPool(this.cfg);
    const cls = checkPodClass(args, { onPool: placed.onPool !== null, shared, fixed: fixedRoom(this.cfg), checkClass: await this.checkClass(), fixedCheckClass: await this.fixedCheckClass() });
    const keep = await this.keepFor(client, out.args, keepArch({ ...placed, args }));
    const warm = this.warmFor(client, args);
    const pod = checkPod(this.cfg, client, keep.args, { net: await this.fencedNet(), gatewayCa: this.gatewayCa, handBack: ask.handBack, keep: keep.tokens, outputs: out.tokens, warm: warm.tokens, onPool: placed.onPool, toEnvironments: placed.toEnvironments, cls });
    const ns = pod.metadata.namespace as string;
    const way = wayOut(this.cfg, "check", args, client);
    return {
      ...ask,
      ...placed,
      out,
      outStage: out.tokens?.stage ?? null,
      shared,
      cls,
      keep,
      warm,
      pod,
      ns,
      path: `/api/v1/namespaces/${ns}/pods/${args.name}`,
      key: `${ns}/${args.name}`,
      secret: way.gateway ? checkSecret(this.cfg, client, args.name, way.gateway, args.eval === true) : null,
      until: 0,
      placedAt: 0,
      firstAt: null,
      besideStart: null,
      fellBackAt: null,
      word: null,
      fellBackWhy: {},
      error: null,
      last: null,
      seen: null,
      told: 0,
      checkEnded: null,
      pulled: { seenAt: null, zot: null },
      roomSaid: null,
      unplacedSince: null,
      prepSaid: "",
    };
  }

  /** A check's run held while it runs: its key, its train's head where it may fall back (AFK-4435), and where its files, report and recording arrive. */
  private holdCheckRun(w: CheckRun): void {
    this.checking.add(w.key);
    // Where it may fall back from (AFK-4435): a hub from before names nothing, and it falls back as it did.
    if (w.args.fallBackFrom !== undefined) this.heads.set(w.key, w.args.fallBackFrom);
    if (!w.handBack) return;
    if (w.wants.files) this.handBacks.set(w.handBack, { body: null, refused: null });
    if (w.wants.report) this.reports.set(w.handBack, null);
    if (w.wants.recording) this.recordings.set(w.handBack, { hub: w.args.record!, state: null });
  }

  /** What a check's run held let go, and its pod and Secret removed, however it ended. */
  private async endCheckRun(w: CheckRun): Promise<void> {
    if (w.handBack) {
      this.handBacks.delete(w.handBack);
      this.reports.delete(w.handBack);
      this.recordings.delete(w.handBack);
    }
    this.checking.delete(w.key);
    this.heads.delete(w.key);
    this.stopsKept.delete(w.key);
    this.keeps?.forget(w.keep.tokens?.read ?? null, w.keep.tokens?.stage ?? null, w.outStage, ...(w.out.tokens?.reads.map((r) => r.token) ?? []), w.warm.tokens?.read ?? null, w.warm.tokens?.stage ?? null);
    await this.kube.remove(w.path).catch(() => {});
    if (w.secret) await this.kube.remove(`/api/v1/namespaces/${w.ns}/secrets/${w.args.name}`).catch(() => {});
  }

  /** A check's pod polled until it ends, is stuck, passes its deadline or goes. */
  private async watchCheckRun(w: CheckRun): Promise<void> {
    // The pod's own deadline, plus room for the pool to scale up from nothing.
    w.until = checkPodUntil(w.pod);
    w.placedAt = Date.now();
    // Off the checks pool for its architecture, it takes the cell's room from the start, as a fallen-back pod does;
    // on the environments' pool it takes none of the cell's (AFK-12688), that pool's room counting it as a replay's.
    if (w.archOff && !w.toEnvironments) await this.tellCheckRoom(w, "cell");
    for (;;) {
      await sleep(CHECK_POLL_MS);
      if ((await this.checkPoll(w)) === "ended") return;
    }
  }

  /** One poll of a check's pod: `ended` once the watch is over, `next` to poll again. */
  private async checkPoll(w: CheckRun): Promise<"ended" | "next"> {
    const last = await this.kube.get(w.path);
    w.last = last;
    if (!last) {
      w.error = "the check's pod was removed before it finished";
      return "ended";
    }
    w.seen = last;
    const placing = await this.checkPlacing(w, last);
    if ((await this.checkFallsBack(w, placing)) || (await this.checkKeepUnpulled(w, last))) return "next";
    return (await this.checkPollEnds(w, last, placing.unscheduled)) ? "ended" : "next";
  }

  /** Whether a check's watch is over at this poll: its pod finished, all it sends back arrived, it is stuck or past its deadline. */
  private async checkPollEnds(w: CheckRun, last: Record<string, any>, unscheduled: string | null): Promise<boolean> {
    if (podFinished(last) || this.checkSentBack(w, last)) return true;
    await this.tellWatchedOutput(w, w.args, last);
    w.error = stuck(last);
    if (w.error) return true;
    return this.checkPastDeadline(w, last, unscheduled);
  }

  /** Where a check's pod stands, told to the hub as it changes: placed, or why no node has taken it and since when. */
  private async checkPlacing(w: CheckRun, last: Record<string, any>): Promise<CheckPlacing> {
    await this.checkStarted(w, last);
    const unscheduled = unscheduledOf(last);
    w.unplacedSince = unscheduled ? (w.unplacedSince ?? Date.now()) : null;
    const waiting = await this.checkWaiting(w, last, unscheduled);
    // Why no node of the checks pool took it, as read at its last poll there and kept once it falls back (AFK-5383).
    if (waiting && w.onPool) w.word = waiting.word ?? w.word;
    if (last.spec?.nodeName) await this.tellCheckRoom(w, "placed", podPrepOf(last));
    else await this.tellCheckRoom(w, waiting?.room ?? null);
    return { unscheduled, waiting };
  }

  /** What an unplaced check's pod waits for, read only where no node has taken it. */
  private async checkWaiting(w: CheckRun, last: Record<string, any>, unscheduled: string | null): Promise<CheckPodWaiting | null> {
    if (last.spec?.nodeName || !unscheduled) return null;
    return await this.checkPodWait(w.ns, last, Date.now() - w.unplacedSince!, fixedRoom(this.cfg) && checkRanOn(w) === "cell");
  }

  /** When a check's first pod was made, and what else of its client's its node held as its command started (AFK-4595). */
  private async checkStarted(w: CheckRun, last: Record<string, any>): Promise<void> {
    w.firstAt ??= typeof last.metadata?.creationTimestamp === "string" ? last.metadata.creationTimestamp : null;
    if (w.besideStart || !statusOf(last, "check")?.state?.running) return;
    w.besideStart = await this.besideOf(w.client, last);
  }

  /** Where a check's pod stands, as last told to the hub (AFK-4435), and a placed one's step (AFK-5810): told again only once either changes. */
  private async tellCheckRoom(w: CheckRun, room: CheckPodRoom | null, prep: CheckPodPrep | null = null): Promise<void> {
    const step = prep ? `${prep.step}:${prep.pulling}` : "";
    if (room === null) return;
    if (room === w.roomSaid && step === w.prepSaid) return;
    w.roomSaid = room;
    w.prepSaid = step;
    for (const taskId of w.listeners) await this.call(this.cfg.machines, "/api/cells/agent/progress", podRoomProgress(taskId, room, prep)).catch(() => {});
  }

  /** When a check's landing became its train's head, null while one is ahead (AFK-4435); from a hub that names none, when it was made. */
  private checkHeadFrom(w: CheckRun): number | null {
    return w.args.fallBackFrom === undefined ? w.placedAt : (this.heads.get(w.key) ?? null);
  }

  /**
   * A check's pod no node of its pool took in time made again where it can
   * run, and whether it was. Only the head's pods fall back, five minutes
   * from when it became the head (AFK-4435): a later landing's wait for the
   * pool is its train's back-pressure. At once where the autoscaler's newest
   * word says the pool can't grow now (AFK-5380): waiting out the five
   * minutes then only delays the landing.
   */
  private async checkFallsBack(w: CheckRun, placing: CheckPlacing): Promise<boolean> {
    if (!placing.unscheduled) return false;
    const from = this.checkHeadFrom(w);
    if (from === null) return false;
    const waitedOut = Date.now() - Math.max(w.placedAt, from) > CHECKS_POOL_WAIT_MS;
    if (w.shared) return await this.checkToLandingClass(w, placing.unscheduled, placing.waiting, waitedOut);
    return await this.checkToCellPool(w, placing.unscheduled, placing.waiting, waitedOut);
  }

  /**
   * On a pool shared with sessions (AFK-5532) there is no other pool to go
   * to: the same wait, and the same word, remake it in the landing class,
   * which preempts a Do. So does a word that the pool is at its maximum
   * (AFK-7974): no node is coming, and only a Do leaving makes room. A
   * Verify ask's own pod never is: it waits beside the Do that asked
   * until the ask's bound stops it (AFK-14079).
   */
  private async checkToLandingClass(w: CheckRun, unscheduled: string, waiting: CheckPodWaiting | null, waitedOut: boolean): Promise<boolean> {
    if (w.cls !== "check" || w.args.evictsNoDo) return false;
    const full = poolWontTake(waiting, true);
    if (!full && !waitedOut) return false;
    if (full) log(`the shared pool can't grow now (${waiting!.word!.reason}: ${waiting!.word!.message}), so ${w.key} is made again in the landing class`);
    else log(`no node of the shared pool took ${w.key} in ${Math.round(CHECKS_POOL_WAIT_MS / 60_000)} minutes (${unscheduled}): it is made again in the landing class`);
    await this.dropCheckPod(w);
    this.forgetCheckKeep(w);
    w.cls = "landing";
    checkFellBack(w, full, unscheduled, { remadeIn: "landing" });
    w.keep = await this.keepFor(w.client, w.out.args, w.onPool!.arch);
    await this.remakeCheckPod(w, w.onPool, w.cls);
    return true;
  }

  /**
   * No node of the check pods' pool took it in time (AFK-4739): out of
   * quota, or out of Azure's capacity. It runs on the cell's pool instead, as
   * a new pod of the same name, never one the scheduler may put on either,
   * in the fixed-room check class or the check class where the cell's
   * sessions have a fixed room (AFK-14623, AFK-14862), else in the Do class where it is a Verify ask's own
   * (AFK-14079). One naming
   * an architecture the cell's pool lacks keeps waiting for the checks pool
   * (AFK-6471).
   */
  private async checkToCellPool(w: CheckRun, unscheduled: string, waiting: CheckPodWaiting | null, waitedOut: boolean): Promise<boolean> {
    if (!w.onPool || !fallsToCellPool(w.args, w.poolArches)) return false;
    const refused = poolWontTake(waiting, false);
    if (!refused && !waitedOut) return false;
    if (refused) log(`the checks pool can't grow now (${waiting!.word!.reason}: ${waiting!.word!.message}), so ${w.key} runs on the cell's pool`);
    else log(`no node of the checks pool took ${w.key} in ${Math.round(CHECKS_POOL_WAIT_MS / 60_000)} minutes (${unscheduled}): it runs on the cell's pool`);
    await this.dropCheckPod(w);
    this.forgetCheckKeep(w);
    w.onPool = null;
    checkFellBack(w, refused, unscheduled, {});
    await this.tellCheckRoom(w, "cell");
    w.keep = await this.keepFor(w.client, w.out.args, w.args.arch ?? null);
    w.cls = checkPodClass(w.args, { onPool: false, shared: false, fixed: fixedRoom(this.cfg), checkClass: await this.checkClass(), fixedCheckClass: await this.fixedCheckClass() });
    await this.remakeCheckPod(w, null, w.cls);
    return true;
  }

  /**
   * A kept copy's image the node can't pull (AFK-5239): the check runs as a
   * new pod of the same name that fetches the copy from this agent, and
   * whether it does. Only a pull refused to every node holds the image off
   * the cell (AFK-11694). One the Zot no longer holds is made again, one it
   * couldn't be asked about is read again, and a transfer's failure first
   * waits on the kubelet's next try; that failing too, or any other of the
   * node's own, holds only its node.
   */
  private async checkKeepUnpulled(w: CheckRun, last: Record<string, any>): Promise<boolean> {
    const layer = w.keep.tokens?.layer;
    const unpulled = layer ? statusOf(last, "keep-copy")?.state?.waiting : null;
    if (!unpulled || !PULL_FAILURES.has(unpulled.reason)) return false;
    const hold = await this.keepPullStep({ ns: w.ns, pod: last, image: layer! }, unpulled, w.pulled);
    if (hold === "wait") return true;
    log(unpulledLine(w, last, unpulled, hold), "warn");
    await this.dropCheckPod(w);
    this.keepPullHold(w.keep.key ?? null, nodeOf(last), hold, unpulled);
    w.keep = await this.keepFor(w.client, w.out.args, keepArch(w), false);
    w.keep.how = `[afk] the node couldn't pull the kept copy's image (${unpulled.reason}), so keep-fetch fetched it from the cell's agent`;
    await this.remakeCheckPod(w, w.onPool, w.cls);
    return true;
  }

  /** A check's pod removed, to be made again under the same name. */
  private async dropCheckPod(w: CheckRun): Promise<void> {
    await this.kube.remove(w.path).catch(() => {});
    await this.checkPodGone(w.ns, w.args.name);
  }

  /** The keep's tokens a check's dropped pod held, let go. */
  private forgetCheckKeep(w: CheckRun): void {
    this.keeps?.forget(w.keep.tokens?.read ?? null, w.keep.tokens?.stage ?? null);
  }

  /** A check's pod made again from its keep as it now stands, with a deadline of its own. */
  private async remakeCheckPod(w: CheckRun, onPool: ChecksPool | null, cls?: CheckRun["cls"]): Promise<void> {
    w.pod = checkPod(this.cfg, w.client, w.keep.args, { net: await this.fencedNet(), gatewayCa: this.gatewayCa, handBack: w.handBack, keep: w.keep.tokens, outputs: w.out.tokens, warm: w.warm.tokens, onPool, toEnvironments: !onPool && w.toEnvironments, cls });
    await this.createCheckPod(w.ns, w.pod);
    w.until = checkPodUntil(w.pod);
  }

  /**
   * Whether a check's pod that runs on past its check is done: once the
   * check failed or its files arrived, and its report arrived where it
   * declares one, or they had a minute to and didn't. What it keeps runs on
   * past it the same way, until `keep-out` has sent it or said why not
   * (AFK-4127).
   */
  private checkSentBack(w: CheckRun, last: Record<string, any>): boolean {
    const ended = sendsAfterCheck(w) ? statusOf(last, "check")?.state?.terminated : null;
    if (!ended) return false;
    w.checkEnded ??= Date.now();
    const sent = this.checkSends(w, last, ended.exitCode);
    const waited = Date.now() - w.checkEnded;
    if (sent.all) return true;
    // Its clip is composed after the check, so the wait starts once `compose` has ended, up to the pod's own deadline.
    if (w.wants.recording && !statusOf(last, "compose")?.state?.terminated) {
      w.checkEnded = Date.now();
      return false;
    }
    return waited > sent.waitMs;
  }

  /** Whether all a check's pod sends after its check has arrived, and how long to wait for what hasn't. */
  private checkSends(w: CheckRun, last: Record<string, any>, exitCode: number): { all: boolean; waitMs: number } {
    const held = this.heldBack(w.handBack);
    // A recording on its way has longer to arrive: it is video, streamed to the hub (AFK-3519).
    const recordingState = w.handBack ? this.recordings.get(w.handBack)?.state : undefined;
    // A check that didn't end 0 keeps nothing, so keep-out isn't waited on: one OOM-killed never writes its code for it to read.
    const outDone = keptOutSent(w.outStage, exitCode, last) && keptOutSent(w.warm.tokens?.stage ?? null, exitCode, last, "warm-out");
    const done = [filesSent(w.wants.files, exitCode, held, handBackExit(last)), !w.wants.report || !!this.reports.get(w.handBack!), recordingSent(w.wants.recording, recordingState), outDone];
    return { all: done.every(Boolean), waitMs: recordingState === "receiving" ? RECORDING_WAIT_MS : !outDone ? KEEP_OUT_WAIT_MS : HAND_BACK_WAIT_MS };
  }

  /** What a check pod has handed back on its token, where it has one. */
  private heldBack(token: string | null): HeldBack | undefined {
    return token ? this.handBacks.get(token) : undefined;
  }

  /** A watched check pod's output told to its listeners, at most once each `CHECK_PROGRESS_MS`. */
  private async tellWatchedOutput(t: { listeners: Set<string>; path: string; told: number }, shape: CheckArgs, last: Record<string, any>): Promise<void> {
    if (t.listeners.size === 0 || Date.now() - t.told < CHECK_PROGRESS_MS) return;
    t.told = Date.now();
    await this.tellCheckOutput([...t.listeners], t.path, shape, last);
  }

  /**
   * Whether a check's pod has passed its deadline, with why. A pod waiting for
   * a node while a landing is ahead of its own never passes its deadline
   * (AFK-4435); once its landing is the head, the deadline counts from then.
   */
  private checkPastDeadline(w: CheckRun, last: Record<string, any>, unscheduled: string | null): boolean {
    const head = this.checkHeadFrom(w);
    const past = head === null ? !unscheduled && Date.now() > w.until : Date.now() > Math.max(w.until, checkPodUntil(w.pod, head));
    if (!past) return false;
    const unscheduledNow = (last.status?.conditions ?? []).find((c: any) => c.type === "PodScheduled" && c.status !== "True");
    w.error = unscheduledNow ? `no node took the check's pod: ${unscheduledNow.message ?? unscheduledNow.reason}` : "the check's pod never finished";
    return true;
  }

  /** What a check's watch answers once it is over: its steps, what it kept, its report and its files. */
  private async checkRunAnswer(w: CheckRun): Promise<CellTasks["check"]["result"]> {
    // Read again through a kubelet the API server can't reach, as its pod's output is all a scan's findings come in (AFK-8597).
    const logs = checkLogsTail(this.kube, w.path);
    const said = await this.checkSaid(w, logs);
    const kept = await this.checkKept(w, said);
    w.error = await this.checkEndError(w, said.unpacked, logs);
    // How the line ended it, where it did (AFK-4200): the hub runs it again once.
    const ended = checkPodEndOf(w.last ?? w.seen, !w.last);
    if (ended) kept.podEnd = ended;
    const ran = ranOf(said.check);
    const back = { ...(await this.checkReportBack(w, ran, logs)), ...kept };
    if (!w.handBack || !w.wants.files) return { setup: said.setup, check: ran, error: w.error, ...back };
    return await this.checkFilesAnswer(w, { setup: said.setup, ran }, back, logs);
  }

  /** What a check's pod said in each step: its keep's words with setup's, its needs' and what it keeps with the check's (AFK-4127), and its times. */
  private async checkSaid(w: CheckRun, logs: (container: string) => Promise<string>): Promise<CheckSaid> {
    const last = w.last;
    if (!last) return { fetched: "", setup: null, unpacked: "", sentOut: "", times: withPressure(null, "").times, check: null };
    const { fetched, sent } = await keepLogs(w.keep.tokens, logs);
    const setup = w.args.setup ? stepOf(last, "setup", saidLines([w.keep.how ?? "", fetched, await logs("setup"), sent])) : null;
    // keep-in's words go before the check's, keep-out's after, as they ran (AFK-4127).
    const unpacked = w.out.tokens && w.out.tokens.reads.length > 0 ? await logs("keep-in") : "";
    const sentOut = w.outStage ? await logs("keep-out") : "";
    // Whether it started warm, and what it sent back to start from, with the check's own words (AFK-13247).
    const { warmed, warmOut } = await warmSaid(w.warm, logs);
    // What its container said of the pressure ends its output (AFK-4595), read into its times and left out of what it said.
    const said = withPressure(timesOf(last), await logs("check"));
    const check = stepOf(last, "check", saidLines([warmed, unpacked, said.output, sentOut, warmOut]));
    return { fetched, setup, unpacked, sentOut, times: said.times, check };
  }

  /** What a check's answer carries beside its steps: setup's time, its times, its keep and what it keeps. */
  private async checkKept(w: CheckRun, said: CheckSaid): Promise<CheckKept> {
    const besideEnd = w.last ? await this.besideOf(w.client, w.last) : null;
    const times = this.checkTimes(w, withBeside(said.times, w.besideStart, besideEnd));
    return {
      ...(w.args.setup && w.last ? { setupMs: ranFor(w.last, "setup") } : {}),
      ...(times ? { times } : {}),
      ...(w.args.keep ? { keep: keepBack(w.keep, w.last, said.fetched, this.keeps) } : {}),
      ...this.checkOutputsBack(w, said.sentOut),
    };
  }

  /**
   * A check's times, with when it took the ask; and where the cell has a
   * checks pool (AFK-4739), or put it on the environments' pool (AFK-12688),
   * where it ran, counted from the first pod's creation.
   */
  private checkTimes(w: CheckRun, read: CheckTimes | null): CheckTimes | null {
    if (!read) return read;
    if (!this.cfg.checksPool && !w.toEnvironments) return { ...read, takenAt: w.takenAt };
    return { ...read, takenAt: w.takenAt, podAt: w.firstAt ?? read.podAt, pool: checkRanOn(w), ...(w.fellBackAt ? { fellBackAt: w.fellBackAt, ...w.fellBackWhy } : {}) };
  }

  /** What a check keeps for checks that need it (AFK-4127), as `keep-out` sent it, where it keeps anything. */
  private checkOutputsBack(w: CheckRun, sentOut: string): { outputs?: CheckOutputsBack } {
    if (!w.out.file) return {};
    return { outputs: outputsBack(w.out.file, sentOut, !!w.outStage && !!this.keeps?.stages.get(w.outStage)?.staged) };
  }

  /** Why a check's pod ended short, read once its watch is over, with a failed service's log (AFK-11425) and a failed tree fetch's (AFK-5846). */
  private async checkEndError(w: CheckRun, unpacked: string, logs: (container: string) => Promise<string>): Promise<string | null> {
    const error = w.error ? w.error : podEndError(w.last, unpacked);
    if (error === TREE_LOST) return `${error}: ${(await logs("tree")).slice(-2_000)}`;
    if (!error?.startsWith("service ") || !w.last) return error;
    return (await this.serviceFailed(w.path, w.last)) ?? error;
  }

  /**
   * A check's report, where it declares one: what arrived, or none where the
   * check never ran, or lost where it ran and nothing came (AFK-3178). Its
   * recording, where it records: how it went on to the hub, or why it never
   * did (AFK-3519).
   */
  private async checkReportBack(w: CheckRun, ran: CheckStep | null, logs: (container: string) => Promise<string>): Promise<{ report?: CheckReportBack; recording?: CheckRecordingBack }> {
    const report: { report?: CheckReportBack; recording?: CheckRecordingBack } = w.wants.report ? { report: this.reports.get(w.handBack!) ?? { missing: ran ? "lost" : "none" } } : {};
    if (w.wants.recording) report.recording = await this.recordingBack(w, ran, logs);
    return report;
  }

  /** How a check's recording went on to the hub, or why it never did (AFK-3519). */
  private async recordingBack(w: CheckRun, ran: CheckStep | null, logs: (container: string) => Promise<string>): Promise<CheckRecordingBack> {
    const state = this.recordings.get(w.handBack!)?.state;
    if (state && state !== "receiving") return state;
    if (state === "receiving") return { error: "its recording was still on its way to the hub" };
    if (!ran) return { error: "the check never ran, so it recorded nothing" };
    return { error: `its recording never reached the cell's agent: compose said ${(await logs("compose")).slice(-2_000) || "nothing"}; hand-back said ${(await logs("hand-back")).slice(-1_000) || "nothing"}` };
  }

  /** A check that hands files back: passed, its files; without them, landing the change would land what the check passed by regenerating. */
  private async checkFilesAnswer(w: CheckRun, steps: { setup: CheckStep | null; ran: CheckStep | null }, back: Record<string, unknown>, logs: (container: string) => Promise<string>): Promise<CellTasks["check"]["result"]> {
    const { setup, ran } = steps;
    if (ran?.code !== 0 || w.error) return { setup, check: ran, error: w.error, ...back };
    const held = this.handBacks.get(w.handBack!);
    if (held?.body) return { setup, check: ran, error: null, handBack: held.body, ...back };
    const large = await tooLargeAnswer(held, w.last ?? w.seen, ran, logs);
    if (large) return { setup, ...large, ...back };
    const why = held?.refused ?? `what it handed back never reached the cell's agent: ${(await logs("hand-back")).slice(-2_000) || "its hand-back container said nothing"}`;
    return { setup, check: { ...ran, code: null, reason: "HandBackLost" }, error: `the check passed, but ${why}`, ...back };
  }

  /**
   * What a check pod whose kept copy's image failed to pull does at this
   * read (AFK-11694): `wait` on its kubelet's next try, or fetch, holding
   * the image off every node (`image`), dropping it to be made again where
   * the Zot no longer holds it (`gone`), holding nothing where the Zot
   * couldn't be read (`unread`), or holding only its node (`node`). The Zot
   * is read once a pod, at its first transfer failure.
   */
  async keepPullStep(at: KeepPullAt, unpulled: Record<string, any>, pulled: KeepPulled): Promise<"wait" | KeepPullHold> {
    pulled.seenAt ??= Date.now();
    const failure = pullFailureOf(unpulled.reason, String(unpulled.message ?? ""));
    if (failure === "refused") return "image";
    if (failure === "local") return "node";
    pulled.zot ??= { holds: await this.zotHolds(at.image).catch(() => null) };
    const off = ZOT_SAYS.get(pulled.zot.holds);
    if (off) return off;
    return (await this.keepPullWaits(at, pulled.seenAt)) ? "wait" : "node";
  }

  /** What a pod's fetch past a kept copy's image holds after it (AFK-11694), as `keepPullStep` named it. */
  keepPullHold(key: string | null, node: string | null, hold: KeepPullHold, unpulled: Record<string, any>): void {
    this.pruneNodeHolds();
    if (hold === "node") {
      if (node) this.keepNodeUnpulled.set(node, { at: Date.now(), why: `${unpulled.reason}: ${pullWords(unpulled)}` });
      return;
    }
    if (!key) return;
    this.keepLayerSeen.delete(key);
    if (hold === "image") this.keepLayerUnpulled.set(key, { at: Date.now(), why: String(unpulled.reason) });
    if (hold === "gone") this.keeps!.dropLayer(key);
  }

  /** Forget each node's hold on a kept copy's image once it has run its time (AFK-11694). */
  pruneNodeHolds(): void {
    for (const [node, held] of this.keepNodeUnpulled) if (Date.now() - held.at >= KEEP_NODE_HOLD_MS) this.keepNodeUnpulled.delete(node);
  }

  /** Whether a pod watched again after the agent's restart still waits on its kubelet's next try at its kept copy's image (AFK-11694): it can't fetch, since its pod is the last life's. */
  async rewatchPullWaits(ns: string, pod: Record<string, any>, pulled: KeepPulled): Promise<boolean> {
    const unpulled = statusOf(pod, "keep-copy")?.state?.waiting;
    const image = (pod.spec?.initContainers ?? []).find((c: Record<string, any>) => c.name === "keep-copy")?.image;
    if (!unpulled || !image) return false;
    if (!PULL_FAILURES.has(unpulled.reason)) return false;
    if (pullFailureOf(unpulled.reason, String(unpulled.message ?? "")) !== "transfer") return false;
    pulled.seenAt ??= Date.now();
    return this.keepPullWaits({ ns, pod, image: String(image) }, pulled.seenAt);
  }

  /**
   * Whether a check pod whose kept copy's image failed to pull in transfer
   * waits on, rather than fetching past, its kubelet's next try (AFK-11694):
   * until the pod's own events say that try failed too, or KEEP_PULL_WAIT_MS
   * after the first failure, or a hold on its node, which a pod beside it
   * set, ends the wait. `seenAt` stands for the first failure where no event
   * says when it was.
   */
  async keepPullWaits(at: KeepPullAt, seenAt: number): Promise<boolean> {
    const node = nodeOf(at.pod);
    const held = node ? this.keepNodeUnpulled.get(node) : undefined;
    if (held && Date.now() - held.at < KEEP_NODE_HOLD_MS) return false;
    const uid = at.pod.metadata?.uid;
    const events = uid ? await this.kube.list(`/api/v1/namespaces/${at.ns}/events?fieldSelector=${encodeURIComponent(`involvedObject.uid=${uid}`)}`).catch(() => []) : [];
    const tries = pullFailuresOf(events, at.image);
    return tries.failed < 2 && Date.now() - (tries.firstAt ?? seenAt) < KEEP_PULL_WAIT_MS;
  }

  /**
   * What a landing's check starts from warm (AFK-13247): its key, from the
   * client this agent verified and the hub's reading, and tokens for the
   * copy a landed landing left and for what this one sends back; else why
   * neither. One the hub named wrongly is refused here, so the check starts
   * cold rather than failing.
   */
  warmFor(client: CellClient, args: CheckArgs): { tokens: WarmTokens | null; note: string | null } {
    if (!args.warm) return { tokens: null, note: null };
    if (!this.keeps) return { tokens: null, note: "[afk] the check starts cold: this cell's agent has no disk to keep its warm copy on" };
    const refused = warmRefusal(args.warm);
    if (refused) return { tokens: null, note: `[afk] the check starts cold: ${refused}` };
    const tokens = this.keeps.mintWarm(client.id, args.warm.landing, warmKey(client.id, args.warm));
    return { tokens, note: tokens.read ? null : "[afk] the check starts cold: no landed landing's run of it has left a warm copy for its inputs yet" };
  }

  /**
   * A check's keep (AFK-4099): its key, from the client this agent verified
   * and the digest setup's image resolves to in the cell's Zot, which the
   * pod's setup is then pinned to; a read token where a copy is kept for
   * that key, else a stage token where the hub named a landing and nobody
   * else is staging it. Where the digest can't be read, nothing is kept.
   */
  async keepFor(
    client: CellClient,
    args: CheckArgs,
    arch: string | null = null,
    layer = true,
  ): Promise<{ args: CheckArgs; tokens: { read: string | null; stage: string | null; layer?: string | null } | null; note: string | null; how?: string; key?: string }> {
    if (!args.keep || !args.setup) return { args, tokens: null, note: null };
    if (!this.keeps) return { args, tokens: null, note: "this cell's agent has no disk to keep it on" };
    const pinned = await this.digestOf(args.setupImage, "setup's image");
    if ("note" in pinned) return { args, tokens: null, note: pinned.note };
    const { digest } = pinned;
    const key = keepKey(client.id, args.keep, digest, arch);
    const pinnedArgs = { ...args, setupImage: pinned.image };
    if (this.keeps.has(key).kept) {
      // Its image, where one is made and still in the cell's Zot (AFK-5239); else fetched from this agent, as before one is.
      const made = layer ? await this.keepLayerOf(key, args.keep.product) : { why: "the kept copy's image couldn't be pulled, so keep-fetch fetched it from the cell's agent" };
      if ("image" in made) return { args: pinnedArgs, tokens: { read: null, stage: null, layer: made.image }, note: null, key };
      return { args: pinnedArgs, tokens: { read: this.keeps.mintRead(key), stage: null }, note: null, how: `[afk] ${made.why}`, key };
    }
    const stage = args.keep.landing ? this.keeps.mintStage(client.id, args.keep.landing, key) : null;
    const note = stage ? null : args.keep.landing ? "another check is staging the same copy" : "no copy is kept for these lockfiles yet";
    return { args: pinnedArgs, tokens: { read: null, stage }, note };
  }

  /**
   * A kept copy's image in the cell's Zot (AFK-5239), where one is made of
   * it and the Zot still holds it, read there at most every ten minutes;
   * else why not, and the image is made now, in the background, for later
   * checks. It is made only of a copy already kept, so only once its
   * landing has landed, and only by this agent.
   */
  async keepLayerOf(key: string, product: string): Promise<{ image: string } | { why: string }> {
    // An image a node couldn't pull isn't named again for a while, as one that couldn't be made isn't made again.
    const unpulled = this.keepLayerUnpulled.get(key);
    if (unpulled && Date.now() - unpulled.at < KEEP_LAYER_RETRY_MS) return { why: `a node couldn't pull the kept copy's image ${Math.round((Date.now() - unpulled.at) / 60_000)} minutes ago (${unpulled.why}), so keep-fetch fetched it from the cell's agent` };
    const made = this.keeps!.layer(key);
    if (made) {
      const seen = this.keepLayerSeen.get(key);
      if (seen !== undefined && Date.now() - seen < KEEP_LAYER_SEEN_MS) return { image: made.image };
      const there = await this.zotHolds(made.image).catch(() => null);
      if (there === null) return { why: "the cell's Zot couldn't be read for the kept copy's image, so keep-fetch fetched it from the cell's agent" };
      if (there) {
        this.keepLayerSeen.set(key, Date.now());
        return { image: made.image };
      }
      // Pruned from the Zot: made again.
      this.keeps!.dropLayer(key);
      this.keepLayerSeen.delete(key);
    }
    // A make that failed, or that the agent's restart cut off, isn't started again for a while (AFK-5344).
    const failed = this.keepLayerMaking.has(key) ? null : this.keeps!.layerTry(key);
    if (failed && Date.now() - failed.at < KEEP_LAYER_RETRY_MS) return { why: `the kept copy's image couldn't be made ${Math.round((Date.now() - failed.at) / 60_000)} minutes ago (${failed.why}), so keep-fetch fetched it from the cell's agent` };
    this.makeKeepLayer(key, product);
    return { why: "the kept copy has no image in the cell's Zot yet, so keep-fetch fetched it from the cell's agent" };
  }

  /** Make a kept copy's image, one at a time, once for a key however many checks ask. */
  makeKeepLayer(key: string, product: string): Promise<void> {
    const making = this.keepLayerMaking.get(key);
    if (making) return making;
    const run = this.keepLayerQueue
      .then(async () => {
        if (this.keeps?.layer(key)) return;
        const started = Date.now();
        this.keeps!.setLayerTry(key, "the agent restarted while making it");
        const made = await this.buildKeepLayer(key, product);
        this.keeps!.setLayer(key, made);
        this.keeps!.dropLayerTry(key);
        this.keepLayerSeen.set(key, Date.now());
        const memory = ownMemoryNow();
        log(`made the kept copy ${key.slice(0, 12)}'s image ${made.image} in ${Math.round((Date.now() - started) / 1000)} s${memory ? `, ${memory}` : ""}`);
      })
      .catch((e) => {
        const why = (e as Error).message.slice(0, 300);
        this.keeps?.setLayerTry(key, why);
        log(`the kept copy ${key.slice(0, 12)}'s image couldn't be made: ${why}`, "warn");
      })
      .finally(() => this.keepLayerMaking.delete(key));
    this.keepLayerMaking.set(key, run);
    this.keepLayerQueue = run;
    return run;
  }

  /**
   * The image of a kept copy (AFK-5239): for each platform of the cell's
   * node image, its layers, mounted from the node image's repository, and
   * the kept archive as it was staged as one more layer, uncompressed, so
   * its digest is its diff id; an index over them, tagged with the key in
   * the product's `keep` repository so the Zot's retention keeps it. Never
   * from an afk image, which the fence would want signed.
   */
  async buildKeepLayer(key: string, product: string): Promise<KeepLayer> {
    const repo = keepLayerRepo(product);
    const tar = this.keeps!.kept(key);
    const base = mirrorImage(this.cfg, this.cfg.nodeImage);
    if (!base.startsWith(`${this.cfg.zotHost}/`)) throw new Error(`the node image ${base} isn't in the cell's Zot`);
    const named = base.slice(this.cfg.zotHost.length + 1);
    // By digest where it names one, its tag dropped from the repository (`node:24-alpine@sha256:…`, as the chart pins it); else by tag.
    const at = named.indexOf("@");
    const bare = at >= 0 ? named.slice(0, at) : named;
    const colon = bare.lastIndexOf(":");
    const tagged = colon > bare.lastIndexOf("/");
    const from = tagged ? bare.slice(0, colon) : bare;
    const ref = at >= 0 ? named.slice(at + 1) : tagged ? bare.slice(colon + 1) : "latest";
    if (from.startsWith("afk/")) throw new Error(`the node image ${base} is afk's own, whose images the fence wants signed`);
    const layer = await this.zotPushFile(repo, tar);
    const top = await this.zotRead(`${from}/manifests/${ref}`, MANIFEST_TYPES);
    const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
    const topDoc = JSON.parse(top.body.toString("utf8"));
    const isIndex = Array.isArray(topDoc.manifests);
    const platforms: { platform?: Record<string, any>; doc: Record<string, any> }[] = [];
    if (isIndex) {
      for (const m of topDoc.manifests as Record<string, any>[]) {
        // An attestation's entry names no platform a node runs.
        if (!m.platform || m.platform.os === "unknown" || m.platform.architecture === "unknown") continue;
        platforms.push({ platform: m.platform, doc: JSON.parse((await this.zotRead(`${from}/manifests/${m.digest}`, MANIFEST_TYPES)).body.toString("utf8")) });
      }
    } else platforms.push({ doc: topDoc });
    if (platforms.length === 0) throw new Error(`the node image ${base} names no platform`);
    const OCI_LAYER: Record<string, string> = {
      "application/vnd.docker.image.rootfs.diff.tar.gzip": "application/vnd.oci.image.layer.v1.tar+gzip",
      "application/vnd.docker.image.rootfs.diff.tar": "application/vnd.oci.image.layer.v1.tar",
    };
    const manifests: Record<string, any>[] = [];
    for (const p of platforms) {
      const config = JSON.parse((await this.zotRead(`${from}/blobs/${p.doc.config.digest}`)).body.toString("utf8"));
      config.rootfs = { type: "layers", diff_ids: [...(config.rootfs?.diff_ids ?? []), layer.digest] };
      config.history = [...(config.history ?? []), { created_by: `afk: the kept copy ${key.slice(0, 12)} (AFK-5239)` }];
      const configBlob = Buffer.from(JSON.stringify(config));
      for (const l of p.doc.layers as Record<string, any>[]) await this.zotMount(repo, from, l.digest);
      await this.zotBlob(repo, configBlob);
      const body = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          config: { mediaType: "application/vnd.oci.image.config.v1+json", size: configBlob.length, digest: sha(configBlob) },
          layers: [
            ...(p.doc.layers as Record<string, any>[]).map((l) => ({ mediaType: OCI_LAYER[l.mediaType] ?? l.mediaType, size: l.size, digest: l.digest })),
            { mediaType: "application/vnd.oci.image.layer.v1.tar", size: layer.size, digest: layer.digest },
          ],
        }),
      );
      await this.zotPutManifest(repo, sha(body), body, "application/vnd.oci.image.manifest.v1+json");
      manifests.push({ mediaType: "application/vnd.oci.image.manifest.v1+json", size: body.length, digest: sha(body), ...(p.platform ? { platform: p.platform } : {}) });
    }
    const index = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests }));
    await this.zotPutManifest(repo, key, index, "application/vnd.oci.image.index.v1+json");
    const digest = sha(index);
    return { image: `${this.cfg.zotHost}/${repo}@${digest}`, digest };
  }

  /** A kept copy's image trimmed with its copy (AFK-5239): its index deleted, so the Zot's collector frees what nothing else names. */
  async dropKeepLayer(layer: KeepLayer): Promise<void> {
    const repo = layer.image.slice(this.cfg.zotHost.length + 1, -(layer.digest.length + 1));
    const res = await fetch(this.zotUrl(`${repo}/manifests/${layer.digest}`), { method: "DELETE", headers: this.zotAuth() });
    if (!res.ok && res.status !== 404) throw new Error(`deleting ${layer.image} answered ${res.status}`);
  }

  /**
   * An image as the cell's Zot names it, pinned to its digest there, for a
   * key to name (AFK-4099, AFK-4128); or why it can't be, where it isn't in
   * the Zot or has no digest.
   */
  async digestOf(given: string, what: string): Promise<{ image: string; digest: string } | { note: string }> {
    const image = mirrorImage(this.cfg, given);
    const at = image.indexOf("@");
    const named = at >= 0 ? image.slice(0, at) : image;
    const colon = named.lastIndexOf(":");
    const tagged = colon > named.lastIndexOf("/");
    const bare = tagged ? named.slice(0, colon) : named;
    if (!bare.startsWith(`${this.cfg.zotHost}/`)) return { note: `${what} ${given} isn't in the cell's Zot to key it by` };
    const digest = at >= 0 ? image.slice(at + 1) : await this.zotDigest(bare.slice(this.cfg.zotHost.length + 1), tagged ? named.slice(colon + 1) : "latest").catch(() => null);
    if (!digest) return { note: `${what} ${given} has no digest in the cell's Zot to key it by` };
    return { image: `${bare}@${digest}`, digest };
  }

  /**
   * What a check of a run keeps and reads (AFK-4127), filed under the client
   * this agent verified: a read token for each need that keeps something,
   * and a stage token for its own `keep:`. A need whose paths aren't here
   * (it kept none, or they went) ends the check before its pod is made,
   * with why; so does any of it where this agent has no disk to keep on.
   * A keyed check (AFK-4128) is keyed by its image's digest, which its pod
   * is pinned to; where a published copy is kept for its key, it is filed
   * as this run's output and the check is `reused`, with no pod. Otherwise,
   * on a landing, what it sends is staged under the landing for its key.
   */
  async outputsFor(
    client: CellClient,
    given: CheckArgs,
  ): Promise<{ args: CheckArgs; tokens: { stage: string | null; reads: { check: string; token: string; paths: string[] }[] } | null; file: string | null; error: string | null; reused?: { from: string } }> {
    let args = given;
    const o = args.outputs;
    if (!o) return { args, tokens: null, file: null, error: null };
    const refused = outputsRefusal(o);
    if (refused) return { args, tokens: null, file: null, error: refused };
    if (!this.keeps) return { args, tokens: null, file: null, error: "this cell's agent has no disk to keep a check's paths on, so checks that keep or need them can't run here" };
    const file = o.keep.length > 0 ? this.keeps.output(client.id, o.group, outputKey(client.id, o, o.check)) : null;
    let also: { clientId: string; landing: string; key: string; from: string } | undefined;
    if (o.reuse && file) {
      // Setup's image too, where it runs setup: a tag pushed again under it would serve a stale copy.
      const pinned = await this.digestOf(args.image, "the check's image");
      const setup = args.setup ? await this.digestOf(args.setupImage, "setup's image") : null;
      const unpinned = "note" in pinned ? pinned.note : setup && "note" in setup ? setup.note : null;
      if (unpinned === null && "digest" in pinned) {
        const setupDigest = setup && "digest" in setup ? setup.digest : null;
        const key = reuseKey(client.id, o, o.reuse.inputs, pinned.digest, setupDigest);
        const from = this.keeps.reuse(key, file);
        if (from) return { args, tokens: null, file, error: null, reused: { from } };
        args = { ...args, image: pinned.image, ...(setup && "image" in setup ? { setupImage: setup.image } : {}) };
        if (o.reuse.landing) also = { clientId: client.id, landing: o.reuse.landing, key, from: o.reuse.from };
      } else log(`${args.name} is neither reused nor published: ${unpinned}`);
    }
    const reads: { check: string; token: string; paths: string[] }[] = [];
    for (const n of o.needs) {
      const token = this.keeps.mintOutputRead(this.keeps.output(client.id, o.group, outputKey(client.id, o, n.check)));
      if (!token) {
        this.keeps.forget(...reads.map((r) => r.token));
        return { args, tokens: null, file: null, error: `what ${n.check} keeps (${n.paths.join(", ")}) isn't in its cell for this run of the checks, so the check can't run` };
      }
      reads.push({ check: n.check, token, paths: n.paths });
    }
    // A retry's pod finds what an earlier pod of the same check sent, and sends nothing again.
    const stage = file ? this.keeps.mintOutputStage(file, also) : null;
    return { args, tokens: { stage, reads }, file, error: null };
  }

  /** Publish or discard what a landing's checks staged (AFK-4099), for a client this agent serves. */
  async checkKeep(args: CheckKeepArgs): Promise<CellTasks["check-keep"]["result"]> {
    if (!this.served.get(args.clientId)) throw new Error("this cell does not serve that client");
    if (!this.keeps) return { published: 0, discarded: 0 };
    const done = this.keeps.settle(args.clientId, args.landing, args.publish);
    if (done.published + done.discarded > 0) log(`keeps: ${args.publish ? `published ${done.published}` : `discarded ${done.discarded}`} for a landing of client ${args.clientId}`);
    return done;
  }

  /**
   * Remove a check's pod before it ends (AFK-2483), since another check of
   * its landing failed first: only one this agent is checking, in the
   * client's checks namespace. Its `check` task then answers that the pod
   * was removed before it finished, and cleans up after it as ever. The
   * stop is kept until that run ends (AFK-14879), so a check whose task
   * reaches this agent after it, or is readied or made as it arrives, makes
   * no pod, or loses it at once. Kept in memory alone: an agent that
   * restarts between the stop and the task forgets it.
   */
  async checkStop(args: CheckStopArgs): Promise<CellTasks["check-stop"]["result"]> {
    const client = this.served.get(args.clientId);
    if (!client) throw new Error("this cell does not serve that client");
    const ns = namespacesOf(this.cfg, client).checks;
    const key = `${ns}/${args.name}`;
    this.stopsKept.delete(key);
    this.stopsKept.add(key);
    for (const old of this.stopsKept) {
      if (this.stopsKept.size <= STOPS_KEPT) break;
      this.stopsKept.delete(old);
    }
    if (!this.checking.has(key)) return { removed: false };
    await this.kube.remove(`/api/v1/namespaces/${ns}/pods/${args.name}`);
    log(`stopped check pod ${ns}/${args.name}: another check of its landing failed first`);
    return { removed: true };
  }

  /**
   * What else of its client's a check pod's node holds now (AFK-4595): its
   * other check pods and its session pods there that haven't ended, by
   * count. Only its client's own namespaces are read. Null where the pod has
   * no node yet, or either list fails.
   */
  async besideOf(client: CellClient, pod: Record<string, any>): Promise<CheckBeside | null> {
    const node = pod.spec?.nodeName;
    if (typeof node !== "string" || !node) return null;
    const names = namespacesOf(this.cfg, client);
    const on = (ns: string) => this.kube.list(`/api/v1/namespaces/${ns}/pods?fieldSelector=${encodeURIComponent(`spec.nodeName=${node}`)}`);
    try {
      const [checks, sessions] = await Promise.all([on(names.checks), on(names.sessions)]);
      const live = (p: Record<string, any>) => p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed";
      return { checks: checks.filter((p) => live(p) && p.metadata?.name !== pod.metadata?.name).length, sessions: sessions.filter(live).length };
    } catch {
      return null;
    }
  }

  /**
   * A running check's output so far, from its pod's log, sent to the hub as
   * its task's progress (AFK-2288), in the shape its answer takes: setup's,
   * then the check's, each once it has started. A hub without the route
   * refuses it, which is no matter: it reads the output at the end.
   */
  async tellCheckOutput(taskIds: string[], path: string, args: CheckArgs, pod: Record<string, any>): Promise<void> {
    const read = async (container: string) =>
      stepOf(pod, container, "") ? logTail(await this.kube.text(`${path}/log?container=${container}&tailLines=500&limitBytes=65536`).catch(() => "")) : null;
    const setup = args.setup ? await read("setup") : null;
    const said = await read("check");
    // The pressure its container says at its end is the agent's to read, never part of what the check said (AFK-4595).
    const check = said === null ? null : pressureOf(said, null).output;
    const parts: string[] = [];
    if (setup !== null) parts.push(`[afk] setup:\n${setup}`);
    if (check !== null) parts.push(`${args.setup ? "[afk] check:\n" : ""}${check}`);
    if (parts.length === 0) return;
    for (const taskId of taskIds) {
      const body: CellTaskProgress = { taskId, output: parts.join("\n") };
      await this.call(this.cfg.machines, "/api/cells/agent/progress", body).catch(() => {});
    }
  }

  /**
   * A click op's device-code run (AFK-10223): its Secret, ConfigMap and pod
   * in the client's checks namespace (`clickOpRunManifests`), watched until
   * it ends, its log so far going to the hub every few seconds as the
   * task's progress, where afk reads the code and the link. All three are
   * removed once it ends, however it ended, and a Stop removes the pod at
   * once. Answers with how it ended and the tail of what it printed.
   */
  async clickOpRun(args: ClickOpRunArgs, taskId?: string): Promise<ClickOpRunResult> {
    const client = this.servedClient(args.clientId);
    const pinned = args.image === null ? args : { ...args, image: await this.pinAfk(args.image) };
    const { secret, configMap, pod, codeSecret } = clickOpRunManifests(this.cfg, client, pinned, { net: await this.fencedNet(), gatewayCa: this.gatewayCa });
    const ns = pod.metadata.namespace as string;
    const name = pod.metadata.name as string;
    const podPath = `/api/v1/namespaces/${ns}/pods/${name}`;
    const key = `${ns}/${name}`;
    const stop = { stopped: false };
    this.clickOpRuns.set(key, stop);
    const read = async () => logTail(await this.kube.text(`${podPath}/log?container=run&tailLines=200&limitBytes=32768`).catch(() => ""));
    const tell = async () => {
      const output = await read();
      if (taskId && output) await this.call(this.cfg.machines, "/api/cells/agent/progress", { taskId, output } satisfies CellTaskProgress).catch(() => {});
    };
    try {
      await this.kube.create(`/api/v1/namespaces/${ns}/secrets`, secret);
      if (codeSecret) await this.kube.create(`/api/v1/namespaces/${ns}/secrets`, codeSecret);
      await this.kube.create(`/api/v1/namespaces/${ns}/configmaps`, configMap);
      await this.kube.create(`/api/v1/namespaces/${ns}/pods`, pod);
      log(`running click op run ${args.runId} as pod ${key}`);
      return await this.watchClickOpPod(podPath, args.deadlineS, stop, { read, tell });
    } finally {
      this.clickOpRuns.delete(key);
      for (const kind of ["pods", "configmaps", "secrets"]) await this.kube.remove(`/api/v1/namespaces/${ns}/${kind}/${name}`).catch(() => {});
      if (codeSecret) await this.kube.remove(`/api/v1/namespaces/${ns}/secrets/${codeSecret.metadata.name}`).catch(() => {});
    }
  }

  /**
   * A click op run's pod watched to its end: every two seconds whether a
   * Stop removed it, it ended, it stuck or it passed its deadline, its log
   * so far told every few seconds in between.
   */
  async watchClickOpPod(podPath: string, deadlineS: number, stop: { stopped: boolean }, out: { read: () => Promise<string>; tell: () => Promise<void> }): Promise<ClickOpRunResult> {
    const { read, tell } = out;
    const until = Date.now() + (deadlineS + 120) * 1000;
    let told = 0;
    for (;;) {
      await sleep(2_000);
      const last = stop.stopped ? null : await this.kube.get(podPath).catch(() => null);
      if (!last) return { ended: stop.stopped ? "stopped" : "failed", output: "" };
      const ended = podEnding(last);
      if (ended) return { ended, output: await read() };
      const why = stuck(last);
      if (why) return { ended: "failed", output: `${await read()}\n[afk] ${why}` };
      if (Date.now() > until) return { ended: "deadline", output: await read() };
      if (Date.now() - told >= CHECK_PROGRESS_MS) {
        told = Date.now();
        await tell();
      }
    }
  }

  /**
   * The approver's pasted code for a code-back run (AFK-11666, AFK-11904):
   * written into that run's own code Secret, once, and only while this agent
   * watches the run, then the pod's annotation touched so its kubelet reads
   * the Secret again now rather than at its next sync. Neither the code nor
   * anything of it is logged.
   */
  async clickOpRunCode(args: ClickOpRunCodeArgs): Promise<{ sent: boolean }> {
    const client = this.servedClient(args.clientId);
    if (!isRunCode(args.code)) throw new Error("that is not a code a run takes");
    const ns = namespacesOf(this.cfg, client).checks;
    const name = clickOpRunName(args.runId);
    const held = this.clickOpRuns.get(`${ns}/${name}`);
    if (!held) return { sent: false };
    if (held.stopped || held.coded) return { sent: false };
    held.coded = true;
    const data = { [RUN_CODE_MOUNT.key]: Buffer.from(args.code, "utf8").toString("base64") };
    await this.kube.patch(`/api/v1/namespaces/${ns}/secrets/${clickOpRunCodeName(args.runId)}`, { data });
    await this.kube.patch(`/api/v1/namespaces/${ns}/pods/${name}`, { metadata: { annotations: { "afk.dev/code-at": new Date().toISOString() } } }).catch(() => {});
    log(`wrote the code for click op run ${args.runId}`);
    return { sent: true };
  }

  /** A person's Stop on a click op's run: its pod goes at once, and the run's watch answers stopped. */
  async clickOpRunStop(args: ClickOpRunStopArgs): Promise<{ stopped: boolean }> {
    const client = this.servedClient(args.clientId);
    const ns = namespacesOf(this.cfg, client).checks;
    const name = clickOpRunName(args.runId);
    const held = this.clickOpRuns.get(`${ns}/${name}`);
    if (held) held.stopped = true;
    await this.kube.remove(`/api/v1/namespaces/${ns}/pods/${name}`).catch(() => {});
    return { stopped: held !== undefined };
  }

  /**
   * Build a product's toolchain (AFK-1070) as a pod in the client's builds
   * namespace, from the builder image, at a commit on its toolchain repo's
   * main the hub offered as a tree. Its one credential is a token for the
   * push forwarder, good under `products/<slug>/toolchain` for this build's
   * life, in a Secret made for it and removed with it. Answers with the
   * builder's result: the digest, what afk reads from the devcontainer.json,
   * the image's user and PATH, the services' images and their files.
   */
  async buildToolchain(given: ToolchainBuildArgs, taskId?: string): Promise<Record<string, unknown>> {
    const args = { ...given, builderImage: await this.pinAfk(given.builderImage) };
    const client = this.servedClient(args.clientId);
    if (!this.cfg.sessions) throw new Error("this cell runs no sessions, so it builds no toolchains");
    const id = randomBytes(6).toString("hex");
    const name = `afk-build-${id}`;
    const token = randomBytes(24).toString("base64url");
    // Its pool's platform, and the next pool's where the cell names one (AFK-5532): one image for both.
    const platforms = toolchainPlatforms(await this.nodeArchitectures(), this.cfg.poolNext);
    const pod = buildPod(this.cfg, client, args, { name, secret: name, platform: platforms, net: await this.fencedNet(), gatewayCa: this.gatewayCa });
    const way = wayOut(this.cfg, "toolchain-build", args, client);
    const ns = pod.metadata.namespace as string;
    const podPath = `/api/v1/namespaces/${ns}/pods/${name}`;
    const secretPath = `/api/v1/namespaces/${ns}/secrets/${name}`;
    const key = `${ns}/${name}`;
    this.building.add(key);
    this.pushTokens.set(token, toolchainRepository(args.product));
    const waited: string[] = [];
    // Its RUN steps' credential at the step forwarder (AFK-10183), live as long as the agent waits for the build.
    const deadline = Date.now() + (pod.spec.activeDeadlineSeconds + 25 * 60) * 1000;
    const step = way.gateway && way.buildkit?.client ? await this.steps.mint(way.buildkit.client, way.gateway, deadline) : null;
    const unsaid = (text: string) => (step ? text.split(step.credential).join(`${STEP_FORWARDER.prefix}***`) : text);
    try {
      await this.kube.create(`/api/v1/namespaces/${ns}/secrets`, buildSecret(this.cfg, client, name, token, way.gateway, step?.credential ?? null));
      return await this.withBuildKit(way, async () => {
        // The BuildKit is up now: read where its steps come from before the first.
        if (step && way.buildkit?.client) await this.steps.read(way.buildkit.client);
        await this.kube.create(`/api/v1/namespaces/${ns}/pods`, pod);
        log(`building ${args.product}'s toolchain at ${args.sha.slice(0, 7)} as pod ${key}`);
        const until = Date.now() + pod.spec.activeDeadlineSeconds * 1000 + 20 * 60_000;
        let error: string | null = null;
        let last: Record<string, any> | null = null;
        for (;;) {
          await sleep(3_000);
          last = await this.kube.get(podPath);
          // A pod gone (evicted, its node lost) is a failed build, never waited on.
          if (!last) {
            error = "the build's pod was removed before it finished";
            break;
          }
          const phase = last.status?.phase;
          if (phase === "Succeeded" || phase === "Failed") break;
          error = stuck(last);
          if (error) break;
          if (Date.now() > until) {
            error = "the build's pod never finished";
            break;
          }
        }
        // A step that printed its env leaves no live credential in the record the hub keeps (AFK-10183).
        const output = unsaid(last ? await this.kube.text(`${podPath}/log?container=build&limitBytes=${8 << 20}`).catch((e) => (e as Error).message) : "");
        const shown = tailOf([...waited, ...output.split("\n").filter((l) => !l.startsWith(BUILD_RESULT_MARK))].join("\n"));
        if (!error && last?.status?.phase !== "Succeeded") error = last?.status?.reason === "DeadlineExceeded" ? "the build passed its hour" : "the build failed";
        if (error) throw new Error(`${error}:\n${shown.slice(-6_000)}`);
        const result = buildResult(output);
        if (!result || !/^sha256:[0-9a-f]{64}$/.test(String(result.digest ?? ""))) throw new Error(`the builder named no image:\n${shown.slice(-6_000)}`);
        // The platforms it was built for (AFK-5532), which the hub keeps so it rebuilds one that lacks a platform the cell reports.
        return { ...result, repository: toolchainRepository(args.product), platforms: platforms.split(",").map((p) => p.slice("linux/".length)), output: shown };
      }, { turn: { clientId: client.id, product: args.product, sha: args.sha, kind: "a toolchain" }, told: this.turnTold(taskId, waited) });
    } finally {
      step?.retire();
      this.building.delete(key);
      this.pushTokens.delete(token);
      await this.kube.remove(podPath).catch(() => {});
      await this.kube.remove(secretPath).catch(() => {});
    }
  }

  /** Wait for a build's ExternalSecret to sync every key it names (AFK-1168), or say why it didn't: its condition's message, which names no value. */
  async awaitBuildSecrets(ns: string, name: string, keys: number): Promise<void> {
    const until = Date.now() + 120_000;
    for (;;) {
      const synced = await this.kube.get(`/api/v1/namespaces/${ns}/secrets/${deliveryBuildSecretsName(name)}`);
      if (synced && Object.keys(synced.data ?? {}).length >= keys) return;
      if (Date.now() > until) {
        const es = await this.kube.get(`/apis/external-secrets.io/v1/namespaces/${ns}/externalsecrets/${name}`).catch(() => null);
        const why = (es?.status?.conditions ?? []).map((c: any) => String(c.message ?? c.reason ?? "")).filter(Boolean).join("; ");
        throw new Error(`the build's secrets never synced from OpenBao${why ? `: ${why}` : ""}`);
      }
      await sleep(2_000);
    }
  }

  /**
   * Build a delivery's images (AFK-1195) as a pod in the client's delivery
   * namespace, for the target's platform, at a commit the hub offered as a
   * tree: BuildKit emulates where the cell's nodes are another platform. Its
   * one credential is a token for the push forwarder, good under the
   * target's delivery repository for this build's life, in a Secret made for
   * it and removed with it. Answers with each image's digest in the cell's
   * Zot, and whether it was emulated.
   */
  async deliveryBuild(args: DeliveryBuildArgs, taskId?: string): Promise<CellTasks["delivery-build"]["result"]> {
    const client = this.servedClient(args.clientId);
    const id = randomBytes(6).toString("hex");
    const name = `afk-delivery-${id}`;
    const token = randomBytes(24).toString("base64url");
    // buildctl's image through the cell's Zot, as a check's is (AFK-2149): its client's namespace pulls from no public registry itself.
    const pod = deliveryBuildPod(this.cfg, client, withUpstreamArgs(args, this.cfg.gatewayUpstream), name, name, mirrorImage(this.cfg, this.cfg.buildctlImage));
    const repository = deliveryRepository(args.product, args.target);
    const native = platformOf(await this.nodeArchitectures());
    const ns = pod.metadata.namespace as string;
    const podPath = `/api/v1/namespaces/${ns}/pods/${name}`;
    const secretPath = `/api/v1/namespaces/${ns}/secrets/${name}`;
    // Its build secrets (AFK-1168): a store and an ExternalSecret made for this build, syncing exactly the keys it names.
    const secretManifests = deliveryBuildSecretManifests(this.cfg, client, args, name);
    const syncedPath = `/api/v1/namespaces/${ns}/secrets/${deliveryBuildSecretsName(name)}`;
    const key = `${ns}/${name}`;
    const syncedKey = `${ns}/${deliveryBuildSecretsName(name)}`;
    this.building.add(key);
    this.building.add(syncedKey);
    this.pushTokens.set(token, repository);
    const waited: string[] = [];
    try {
      await this.kube.create(`/api/v1/namespaces/${ns}/secrets`, deliveryBuildSecret(this.cfg, client, name, token));
      for (const m of secretManifests) await this.kube.create(m.path, m.body);
      if (secretManifests.length > 0) await this.awaitBuildSecrets(ns, name, secretManifests[1].body.spec.data.length);
      return await this.withBuildKit(wayOut(this.cfg, "delivery-build", args, client), async () => {
        await this.kube.create(`/api/v1/namespaces/${ns}/pods`, pod);
        log(`building ${args.images.map((i) => i.name).join(", ")} of ${args.product} at ${args.sha.slice(0, 7)} for ${args.target} (${args.platform}${args.platform === native ? "" : `, emulated on ${native}`}) as pod ${key}`);
        const until = Date.now() + pod.spec.activeDeadlineSeconds * 1000 + 20 * 60_000;
        let error: string | null = null;
        let last: Record<string, any> | null = null;
        for (;;) {
          await sleep(3_000);
          last = await this.kube.get(podPath);
          if (!last) {
            error = "the build's pod was removed before it finished";
            break;
          }
          const phase = last.status?.phase;
          if (phase === "Succeeded" || phase === "Failed") break;
          error = stuck(last);
          if (error) break;
          if (Date.now() > until) {
            error = "the build's pod never finished";
            break;
          }
        }
        const logs = async (container: string) => (last ? await this.kube.text(`${podPath}/log?container=${container}&limitBytes=${4 << 20}`).catch((e) => (e as Error).message) : "");
        const parts: string[] = [];
        for (const c of ["tree", ...pod.spec.initContainers.slice(1).map((c: any) => String(c.name))]) {
          const out = await logs(c);
          if (out.trim()) parts.push(`▶ ${c}\n${out}`);
        }
        const shown = tailOf([...waited, ...parts].join("\n"));
        if (!error && last?.status?.phase !== "Succeeded") error = last?.status?.reason === "DeadlineExceeded" ? "the build passed its hour" : "the build failed";
        if (error) throw new Error(`${error}${args.platform === native ? "" : ` (emulated for ${args.platform} on this cell's ${native} nodes)`}:\n${shown.slice(-6_000)}`);
        const digests = deliveryBuildDigests(await logs("report"));
        const images: Record<string, { ref: string; repository: string; digest: string }> = {};
        for (const i of args.images) {
          const digest = digests[i.name];
          if (!digest) throw new Error(`BuildKit named no digest for ${i.name}:\n${shown.slice(-3_000)}`);
          const repo = `${this.cfg.zotHost}/${repository}/${i.name}`;
          images[i.name] = { ref: `${repo}@${digest}`, repository: repo, digest };
        }
        return { images, native, emulated: args.platform !== native, output: shown };
      }, { turn: { clientId: client.id, product: args.product, sha: args.sha, kind: `a delivery build for ${args.target}` }, told: this.turnTold(taskId, waited) });
    } finally {
      this.building.delete(key);
      this.building.delete(syncedKey);
      this.pushTokens.delete(token);
      await this.kube.remove(podPath).catch(() => {});
      await this.kube.remove(secretPath).catch(() => {});
      for (const m of [...secretManifests].reverse()) await this.kube.remove(`${m.path}/${name}`).catch(() => {});
      if (secretManifests.length > 0) await this.kube.remove(syncedPath).catch(() => {});
    }
  }

  /** Remove build pods and their sign-ins no task of this agent's is watching (AFK-1070, AFK-1195): a previous life's, whose token died with it. */
  async sweepBuildPods(): Promise<void> {
    for (const c of this.served.values()) {
      const held: [string, string][] = [[namespacesOf(this.cfg, c).delivery, "delivery-build"]];
      if (this.cfg.sessions) held.push([namespacesOf(this.cfg, c).builds, "build"]);
      for (const [ns, task] of held) await this.sweepBuildsIn(ns, task);
      await this.sweepBuildSecretsIn(namespacesOf(this.cfg, c).delivery);
    }
  }

  /** A previous life's build stores and ExternalSecrets (AFK-1168), which no build is waiting on. */
  async sweepBuildSecretsIn(ns: string): Promise<void> {
    for (const kind of ["externalsecrets", "secretstores"]) {
      const base = `/apis/external-secrets.io/v1/namespaces/${ns}/${kind}`;
      const held = await this.kube.list(`${base}?labelSelector=${encodeURIComponent(`${TASK_LABEL}=delivery-build`)}`).catch(() => []);
      for (const h of held) {
        if (this.building.has(`${ns}/${h.metadata?.name}`)) continue;
        log(`removing ${kind.slice(0, -1)} ${ns}/${h.metadata?.name}, which no build is waiting on`);
        await this.kube.remove(`${base}/${h.metadata.name}`).catch(() => {});
      }
    }
  }

  async sweepBuildsIn(ns: string, task: string): Promise<void> {
    for (const kind of ["pods", "secrets"]) {
      const held = await this.kube.list(`/api/v1/namespaces/${ns}/${kind}?labelSelector=${encodeURIComponent(`${TASK_LABEL}=${task}`)}`).catch(() => []);
      for (const h of held) {
        if (this.building.has(`${ns}/${h.metadata?.name}`)) continue;
        log(`removing ${kind.slice(0, -1)} ${ns}/${h.metadata?.name}, which no build is waiting on`);
        await this.kube.remove(`/api/v1/namespaces/${ns}/${kind}/${h.metadata.name}`).catch(() => {});
      }
    }
  }

  /** The repository a push token may push under, while its build runs: {@link pushScopeOf}'s, a guardrail file's. */
  pushScope(authorization: string | undefined): string | null {
    return pushScopeOf(authorization, this.pushTokens);
  }

  /**
   * Builds' pushes, on `PUSH_PORT` (AFK-1070): BuildKit, given a build's
   * sign-in by buildx's session, pushes here, and each request a token's
   * scope admits (`pushForwardable`) goes on to the cell's Zot, signed in as
   * its builder. An upload's Location comes back under the same name, or not
   * at all.
   */
  pushForwarder(
    port = PUSH_PORT,
    upstream = `https://${this.cfg.zotHost}`,
    builder = () => {
      const auths = (JSON.parse(readFileSync("/etc/zot-builder/config.json", "utf8")) as { auths?: Record<string, { auth?: string }> }).auths ?? {};
      return auths[this.cfg.zotHost]?.auth ?? "";
    },
  ): Server {
    const send = upstream.startsWith("http:") ? httpRequest : httpsRequest;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const scope = this.pushScope(req.headers.authorization);
      if (!scope) {
        res.writeHead(401, { "content-type": "text/plain", "www-authenticate": 'Basic realm="afk-cell build"' });
        res.end("a build's sign-in is needed here\n");
        return;
      }
      const allowed = pushForwardable(req.method ?? "GET", req.url ?? "/", scope);
      if (!allowed) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("a build pushes only its own toolchain here\n");
        req.resume();
        return;
      }
      if (allowed.name === null) {
        res.writeHead(200, { "content-type": "application/json", "docker-distribution-api-version": "registry/2.0" });
        res.end("{}");
        return;
      }
      const headers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !["host", "authorization", "connection"].includes(k)) headers[k] = v;
      headers.authorization = `Basic ${builder()}`;
      const up = send(`${upstream}${allowed.path}`, { method: req.method, headers, timeout: 600_000 }, (r) => {
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !["www-authenticate", "connection", "location"].includes(k)) out[k] = v;
        if (r.headers.location) {
          const loc = pushLocation(String(r.headers.location), allowed.name!);
          if (!loc) {
            r.resume();
            res.writeHead(502, { "content-type": "text/plain" });
            res.end("Zot pointed the upload outside its repository\n");
            return;
          }
          out.location = loc;
        }
        res.writeHead(r.statusCode ?? 502, out);
        // An answer that breaks off at Zot breaks BuildKit's too (AFK-10629): pipe alone would leave it open.
        r.once("close", () => {
          if (!r.complete) res.destroy();
        });
        r.pipe(res);
      });
      up.on("timeout", () => up.destroy(new Error("Zot did not answer")));
      up.on("error", (e) => {
        // Past its headers BuildKit can only hear a break, never words that would read as the answer's body.
        if (res.headersSent) return void res.destroy();
        res.writeHead(502, { "content-type": "text/plain" });
        res.end(`${e.message}\n`);
      });
      req.pipe(up);
    });
    server.listen(port, "0.0.0.0", () => log(`forwards builds' pushes on :${port}`));
    return server;
  }

  /**
   * At its first hello, watch again the check pods an earlier life of this
   * agent left running (AFK-4200), so a hub whose task that life lost asks
   * again and joins one, rather than the sweep removing it. Only a pod
   * `rewatchOf` reads as joinable is; any other goes with the sweep, and
   * its check runs again. Each goes in `checking`, its Secret with it, so
   * no later sweep takes it while it runs, and in `inflight` under its own
   * name and tree, for `check` or an adopt to join. One no hub asks for
   * within `REWATCH_CLAIM_MS` is removed.
   */
  async rewatchCheckPods(): Promise<void> {
    for (const c of this.served.values()) {
      const ns = namespacesOf(this.cfg, c).checks;
      const held = await this.kube.list(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(`${TASK_LABEL}=check`)}`).catch(() => []);
      for (const pod of held) {
        const name = String(pod.metadata?.name ?? "");
        const key = `${ns}/${name}`;
        if (this.checking.has(key) || this.inflight.has(key)) continue;
        const rw = rewatchOf(pod);
        if ("why" in rw) {
          log(`check pod ${key} isn't watched again, so its check runs again: ${rw.why}`);
          // So an adopt names why rather than reading as a run never seen (AFK-7730).
          this.checkAnswers.lose(key, `this agent didn't watch its pod again after its restart, as ${rw.why}`);
          continue;
        }
        this.checking.add(key);
        if (rw.report) this.reports.set(rw.report, null);
        if (rw.handBack) this.handBacks.set(rw.handBack, { body: null, refused: null });
        const run: CheckInFlight = { candidate: rw.candidate, tree: rw.tree, listeners: new Set(), done: null as unknown as Promise<CellTasks["check"]["result"]>, claimed: false };
        run.done = this.watchRewatched(ns, name, rw, run);
        this.inflight.set(key, run);
        this.checkAnswers.ran(key);
        log(`watching check pod ${key} again, left by this agent's last life`);
        const unclaimed = setTimeout(() => {
          if (run.claimed) return;
          log(`removing check pod ${key}: no hub asked for it within ${Math.round(REWATCH_CLAIM_MS / 60_000)} min of this agent's start`);
          void this.kube.remove(`/api/v1/namespaces/${ns}/pods/${name}`).catch(() => {});
        }, REWATCH_CLAIM_MS);
        unclaimed.unref?.();
        void run.done
          .then(
            // An answer that can't stand for its run isn't kept: an adopt then reads the run as lost.
            (r) => (run.lost ? undefined : this.checkAnswers.keep(key, rw.candidate, r, rw.tree)),
            (e) => log(`check pod ${key}, watched again: ${(e as Error).message}`, "warn"),
          )
          .finally(async () => {
            clearTimeout(unclaimed);
            if (this.inflight.get(key) === run) this.inflight.delete(key);
            if (rw.report) this.reports.delete(rw.report);
            if (rw.handBack) this.handBacks.delete(rw.handBack);
            this.checking.delete(key);
            await this.kube.remove(`/api/v1/namespaces/${ns}/pods/${name}`).catch(() => {});
            await this.kube.remove(`/api/v1/namespaces/${ns}/secrets/${name}`).catch(() => {});
          });
      }
    }
  }

  /**
   * A re-watched check pod (AFK-4200), watched to its end as `runCheck`
   * watches one it made, its progress going to the run's listeners: setup's
   * and the check's output, its report where it declares one, the files it
   * hands back where it does (AFK-5010), its times, and how the line ended
   * it where it did. A pass whose files never reached this agent marks the
   * run lost, since they may have gone to its last life.
   */
  async watchRewatched(ns: string, name: string, rw: Rewatch, run: Pick<CheckInFlight, "listeners" | "lost">): Promise<CellTasks["check"]["result"]> {
    const t: RewatchRun = {
      ns,
      rw,
      run,
      listeners: run.listeners,
      path: `/api/v1/namespaces/${ns}/pods/${name}`,
      shape: { setup: rw.setup ? "setup" : undefined } as unknown as CheckArgs,
      last: null,
      seen: null,
      error: null,
      told: 0,
      checkEnded: null,
      pulled: { seenAt: null, zot: null },
    };
    for (;;) {
      if ((await this.rewatchPoll(t)) === "ended") break;
      await sleep(CHECK_POLL_MS);
    }
    return await this.rewatchAnswer(t);
  }

  /** One poll of a re-watched check pod: `ended` once the watch is over, `next` to poll again. */
  private async rewatchPoll(t: RewatchRun): Promise<"ended" | "next"> {
    const last = await this.kube.get(t.path).catch(() => t.seen);
    t.last = last;
    if (!last) {
      t.error = "the check's pod was removed before it finished";
      return "ended";
    }
    t.seen = last;
    if (podFinished(last) || this.rewatchSentBack(t, last)) return "ended";
    await this.tellWatchedOutput(t, t.shape, last);
    // A kept copy's image its node failed to pull in transfer: the wait on the kubelet's next try goes on, as the agent's last life waited (AFK-11694).
    if (await this.rewatchPullWaits(t.ns, last, t.pulled)) return "next";
    return rewatchStuck(t, last) ? "ended" : "next";
  }

  /** Whether a re-watched pod's report and files, which come after its check as a pod `runCheck` made sends them, have arrived or had their minute. */
  private rewatchSentBack(t: RewatchRun, last: Record<string, any>): boolean {
    const ended = t.rw.report || t.rw.handBack ? statusOf(last, "check")?.state?.terminated : null;
    if (!ended) return false;
    t.checkEnded ??= Date.now();
    const filesDone = filesSent(!!t.rw.handBack, ended.exitCode, this.heldBack(t.rw.handBack), handBackExit(last));
    const reportDone = !t.rw.report || !!this.reports.get(t.rw.report);
    return (filesDone && reportDone) || Date.now() - t.checkEnded > HAND_BACK_WAIT_MS;
  }

  /** What a re-watched check's watch answers once it is over, as `runCheck`'s does. */
  private async rewatchAnswer(t: RewatchRun): Promise<CellTasks["check"]["result"]> {
    const logs = checkLogsTail(this.kube, t.path);
    const said = await rewatchSaid(t, logs);
    t.error = await this.rewatchError(t, logs);
    const ran = ranOf(said.check);
    const kept = rewatchKept(t, said.times);
    const podEnd = checkPodEndOf(t.last ?? t.seen, !t.last);
    const report = this.rewatchReport(t, ran);
    if (rewatchHandsBack(t, ran)) return await this.rewatchFilesAnswer(t, { setup: said.setup, ran: ran! }, { report, kept }, logs);
    return { setup: said.setup, check: ran, error: t.error, ...report, ...kept, ...(podEnd ? { podEnd } : {}) };
  }

  /** A re-watched check's report, where it declares one: what arrived, or none where the check never ran, or lost where it ran and nothing came. */
  private rewatchReport(t: RewatchRun, ran: CheckStep | null): { report?: CheckReportBack } {
    if (!t.rw.report) return {};
    return { report: this.reports.get(t.rw.report) ?? { missing: ran ? "lost" : "none" } };
  }

  /** Why a re-watched pod ended short: a tree fetch that failed, as `runCheck`'s watch names it (AFK-5846), since a pod watched again may still have been fetching on the old server's offer (AFK-5702). */
  private async rewatchError(t: RewatchRun, logs: (container: string) => Promise<string>): Promise<string | null> {
    if (t.error) return t.error;
    const error = podTreeError(t.last);
    return error === TREE_LOST ? `${error}: ${(await logs("tree")).slice(-2_000)}` : error;
  }

  /**
   * A re-watched check that passed and hands files back: its files; refused,
   * it is the change's to answer for; never arrived, they may have gone to
   * the agent's last life, so the run is lost rather than failed.
   */
  private async rewatchFilesAnswer(
    t: RewatchRun,
    steps: { setup: CheckStep | null; ran: CheckStep },
    parts: { report: { report?: CheckReportBack }; kept: { setupMs?: number | null; times?: CheckTimes } },
    logs: (container: string) => Promise<string>,
  ): Promise<CellTasks["check"]["result"]> {
    const { setup, ran } = steps;
    const held = this.handBacks.get(t.rw.handBack!);
    if (held?.body) return { setup, check: ran, error: null, handBack: held.body, ...parts.report, ...parts.kept };
    const large = await tooLargeAnswer(held, t.last ?? t.seen, ran, logs);
    if (large) return { setup, ...large, ...parts.report };
    if (!held?.refused) t.run.lost = "it passed, but what it handed back never reached the agent that watched it again";
    const why = held?.refused ?? `what it handed back never reached the cell's agent: ${(await logs("hand-back")).slice(-2_000) || "its hand-back container said nothing"}`;
    return { setup, check: { ...ran, code: null, reason: "HandBackLost" }, error: `the check passed, but ${why}`, ...parts.report };
  }

  /** Remove check pods, and their Secrets (AFK-1531), no task of this agent's is watching: a previous life's, whose answer is lost. */
  async sweepCheckPods(): Promise<void> {
    for (const c of this.served.values()) {
      // And an eval's pod and Secret in the sessions namespace (AFK-4320), which no restart adopts.
      for (const [ns, task] of [[namespacesOf(this.cfg, c).checks, "check"], [namespacesOf(this.cfg, c).sessions, "eval"]] as const)
      for (const kind of ["pods", "secrets"]) {
        const held = await this.kube.list(`/api/v1/namespaces/${ns}/${kind}?labelSelector=${encodeURIComponent(`${TASK_LABEL}=${task}`)}`).catch(() => []);
        for (const h of held) {
          const key = `${ns}/${h.metadata?.name}`;
          // Only what is labelled as its own task: never a session's pod or Secret beside an eval's.
          if (this.checking.has(key) || h.metadata?.labels?.[TASK_LABEL] !== task) continue;
          log(`removing ${kind === "pods" ? "" : "secret "}${key}, which no check is waiting on`);
          await this.kube.remove(`/api/v1/namespaces/${ns}/${kind}/${h.metadata.name}`).catch(() => {});
        }
      }
    }
  }
  /**
   * A click op's run left behind (AFK-10223): its pod, ConfigMap and Secret
   * in a checks namespace that no run of this agent watches, which no
   * restart adopts, since its hub hears the run lost.
   */
  async sweepClickOpRuns(): Promise<void> {
    for (const c of this.served.values()) {
      const ns = namespacesOf(this.cfg, c).checks;
      for (const kind of ["pods", "configmaps", "secrets"]) {
        const held = await this.kube.list(`/api/v1/namespaces/${ns}/${kind}?labelSelector=${encodeURIComponent(`${TASK_LABEL}=click-op-run`)}`).catch(() => []);
        // A code-back run's code Secret is its run's, by the run's name before `-code` (AFK-11666).
        const runOf = (h: Record<string, any>) => String(h.metadata?.name ?? "").replace(/-code$/, "");
        for (const h of held.filter((h) => h.metadata?.labels?.[TASK_LABEL] === "click-op-run" && !this.clickOpRuns.has(`${ns}/${runOf(h)}`))) {
          log(`removing ${kind} ${ns}/${h.metadata.name}, which no click op run is waiting on`);
          await this.kube.remove(`/api/v1/namespaces/${ns}/${kind}/${h.metadata.name}`).catch(() => {});
        }
      }
    }
  }


  /**
   * A check pod's tree: read from its check's share where its check named
   * its token (AFK-14918), and otherwise fetched from the hub on its own.
   */
  async checkTree(token: string, packing: "tar" | "gzip"): Promise<ForwardedTree> {
    const shared = await this.treeShares.serve(token, packing, (t) => this.fetchTree(t, packing));
    if (shared) return shared;
    const up = await this.fetchTree(token, packing);
    return { type: typeOf(up), body: up };
  }

  /**
   * A tree the hub offered this cell (AFK-812), as a tar stream: the
   * candidate a check checks, or another repo it mounts. The token is all the
   * cell names; the hub decided which commit it is. Asked `gzip`, a hub that
   * gzips trees sends the tar gzipped (AFK-13362), and one older sends it
   * plain, so whatever reads it reads either.
   */
  fetchTree(token: string, packing: "tar" | "gzip" = "tar"): Promise<IncomingMessage> {
    if (!TOKEN.test(token)) return Promise.reject(new Error("that is not a tree's token"));
    return new Promise((resolve, reject) => {
      let body: IncomingMessage | null = null;
      const req = httpsRequest(
        new URL(`/api/cells/agent/tree/${token}${packing === "gzip" ? "?packed=gzip" : ""}`, this.cfg.machines),
        { method: "GET", agent: this.https ?? undefined, timeout: this.treeIdleMs, headers: this.identity ? { authorization: `Bearer ${this.identity.token}` } : {} },
        (res) => {
          if ((res.statusCode ?? 0) >= 300) {
            res.resume();
            reject(new Error(`the hub refused the tree: ${res.statusCode}`));
          } else resolve((body = res));
        },
      );
      // Once the body is flowing, the promise has settled: the reason goes on the body, or its reader hears only "aborted" (AFK-4722).
      req.on("timeout", () => {
        const idle = new Error(body ? `the hub sent nothing more for ${this.treeIdleMs / 1000} s` : "the hub did not answer");
        if (body) body.destroy(idle);
        req.destroy(idle);
      });
      req.on("error", reject);
      req.end();
    });
  }

  /**
   * The fence's webhooks, on `PLACE_PORT`, where the fence renders one and
   * its certificate is mounted. POST `/place` (AFK-1290, `pool.placeByPolicy:
   * false`): an AdmissionReview for a pod made in one of the cell's client
   * namespaces, or an ephemeral container added to one, answered with the
   * patch `placementReview` makes, which also has it pull what isn't open to
   * all (AFK-6331). It reads
   * each namespace's labels, briefly cached, since a review carries no
   * namespace object. POST `/verify` (AFK-3764), where the cell verifies
   * afk's release signatures: the same pod allowed only where every afk image
   * it names is signed by the release key (`verifyReview`).
   */
  admissionWebhook(
    dir = PLACE_TLS,
    port = PLACE_PORT,
    opts: { heldMax?: number; timeoutMs?: number; keepAliveMs?: number } = {},
  ): Server | null {
    const heldMax = opts.heldMax ?? reviewHeldBytes(Number(process.env.CELL_AGENT_MEMORY) || null);
    const crt = path.join(dir, "tls.crt");
    const key = path.join(dir, "tls.key");
    if (!existsSync(crt) || !existsSync(key)) return null;
    const labels = new Map<string, { at: number; labels: Record<string, string> }>();
    const nsLabels = async (ns: string): Promise<Record<string, string>> => {
      const held = labels.get(ns);
      if (held && Date.now() - held.at < 60_000) return held.labels;
      const got = ((await this.kube.get(`/api/v1/namespaces/${encodeURIComponent(ns)}`))?.metadata?.labels ?? {}) as Record<string, string>;
      labels.set(ns, { at: Date.now(), labels: got });
      return got;
    };
    const timeoutMs = opts.timeoutMs ?? REVIEW_TIMEOUT_MS;
    // A review sent slowly is ended, with a 408 once its headers are in, when the API server has given up on it (AFK-10612).
    // These time a review from its first byte, so a connection idle between reviews is kept to the keep-alive, set
    // past the API server's own idle timeout so it closes first (AFK-12583).
    const slow = { handshakeTimeout: timeoutMs, headersTimeout: timeoutMs, requestTimeout: timeoutMs, connectionsCheckingInterval: Math.min(1_000, timeoutMs) };
    const server = createHttpsServer({ cert: readFileSync(crt), key: readFileSync(key), ...slow, keepAliveTimeout: opts.keepAliveMs ?? REVIEW_KEEP_ALIVE_MS }, (req: IncomingMessage, res: ServerResponse) => {
      const url = (req.url ?? "").split("?")[0];
      if (req.method !== "POST" || (url !== "/place" && !(url === "/verify" && this.cfg.releaseKey))) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("the cell agent answers only /place, and /verify where it verifies afk's releases\n");
        return;
      }
      // Read whole up to REVIEW_MAX_BYTES, above any review the API server sends (AFK-8997), and refused past it
      // before reading more (AFK-9955): reading stops, the refusal is written and ended, and the socket goes a moment
      // after it is sent, so the caller reads the refusal before the reset that unread bytes bring.
      const refuse = (status: number, text: string, headers: Record<string, string> = {}) => {
        req.removeAllListeners("data");
        req.pause();
        res.writeHead(status, { "content-type": "text/plain", connection: "close", ...headers });
        res.end(text, () => setTimeout(() => req.destroy(), REFUSED_GRACE_MS).unref());
      };
      const tooLarge = () => refuse(413, `a review is at most ${REVIEW_MAX_BYTES / 2 ** 20} MiB\n`);
      const length = Number(req.headers["content-length"] ?? 0);
      if (length > REVIEW_MAX_BYTES) {
        tooLarge();
        return;
      }
      // Its share of the budget, reserved before a byte is read and held until its answer is sent or its socket
      // closes, since the parse and the awaits after it hold the review (AFK-10612).
      const reserved = (length > 0 ? length : REVIEW_MAX_BYTES) * REVIEW_HOLD_FACTOR;
      if (this.reviewsHeld + reserved > heldMax) {
        refuse(503, "the cell agent is reading as many reviews as it holds at once\n", { "retry-after": "1" });
        return;
      }
      this.reviewsHeld += reserved;
      res.once("close", () => (this.reviewsHeld -= reserved));
      const chunks: Buffer[] = [];
      let read = 0;
      req.on("data", (c: Buffer) => {
        read += c.length;
        if (read > REVIEW_MAX_BYTES) {
          chunks.length = 0;
          tooLarge();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        if (read > REVIEW_MAX_BYTES) return;
        void (async () => {
          const review = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (url === "/verify") {
            const answer = await verifyReview(this.cfg.zotHost, review, (repository, digest) => this.releaseSigned(repository, digest));
            const refused = verifyRefusalLine(review, answer);
            if (refused) log(refused);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(answer));
            return;
          }
          const ns = String(review?.request?.namespace ?? "");
          const labels = ns ? await nsLabels(ns) : {};
          // An environment's pod goes in the standing class (AFK-6952), once the agent reads it.
          const standing = labels[PURPOSE_LABEL] === "environment" && (await this.standingClass()) ? standingClassName(this.cfg) : null;
          const answer = placementReview(this.cfg, review, labels, { envResolver: environmentDnsHeld(this.cfg, labels) ? await this.environmentResolver() : null, standing });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(answer));
        })().catch((e: Error) => {
          log(`${url === "/verify" ? "verifying" : "placing"} a pod: ${e.message}`);
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(`${e.message}\n`);
        });
      });
    });
    server.listen(port, "0.0.0.0", () => log(`answers the fence's webhooks on :${port}${this.cfg.releaseKey ? ", verifying afk's release signatures" : ""}`));
    return server;
  }

  /**
   * Why an afk image in the cell's Zot isn't signed by the release key, or
   * null where it is (AFK-3764). A digest found signed stays so for an hour,
   * since a signature by digest can't change what it signs; one found
   * unsigned is read again at the next pod, so a signature attached late is
   * taken.
   */
  async releaseSigned(repository: string, digest: string): Promise<string | null> {
    if (!this.cfg.releaseKey) return "the cell holds no release key";
    const at = `${repository}@${digest}`;
    const held = this.signedDigests.get(at);
    if (held && Date.now() - held < 60 * 60_000) return null;
    const why = await unsignedBecause(this.zotRegistry(), releaseKey(this.cfg.releaseKey), repository, digest);
    if (!why) this.signedDigests.set(at, Date.now());
    return why;
  }

  /** The cell's Zot, read as the verifier reads it: a manifest or a blob, null where it is absent. */
  zotRegistry(): { manifest(repository: string, reference: string): Promise<Buffer | null>; blob(repository: string, digest: string): Promise<Buffer | null> } {
    const read = async (url: string, accept?: string): Promise<Buffer | null> => {
      const res = await fetch(`https://${this.cfg.zotHost}/v2/${url}`, { headers: { ...this.zotAuth(), ...(accept ? { accept } : {}) }, signal: AbortSignal.timeout(8_000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`reading ${url} in the cell's Zot answered ${res.status}`);
      const body = Buffer.from(await res.arrayBuffer());
      if (body.length > 4 << 20) throw new Error(`${url} in the cell's Zot is over 4 MiB`);
      return body;
    };
    return {
      manifest: (repository, reference) => read(`${repository}/manifests/${reference}`, "application/vnd.oci.image.manifest.v1+json"),
      blob: (repository, digest) => read(`${repository}/blobs/${digest}`),
    };
  }

  /**
   * The afk images a task names, pinned to the digests their tags name while
   * the cell verifies afk's releases (AFK-3764), so a node pulls exactly what
   * the webhook verified; unchanged where it doesn't. A tag's digest is kept
   * for ten minutes: afk's release tags are commits, and never move.
   */
  async pinAfk(ref: string): Promise<string> {
    if (!this.cfg.releaseKey) return ref;
    return pinned(ref, async (repository, tag) => {
      const at = `${repository}:${tag}`;
      const held = this.pinnedTags.get(at);
      if (held && Date.now() - held.at < 10 * 60_000) return held.digest;
      const digest = await this.zotDigest(repository, tag);
      if (digest) this.pinnedTags.set(at, { digest, at: Date.now() });
      return digest;
    });
  }

  /**
   * Check pods' trees, on `TREE_PORT`: GET `/trees/<token>`, and POST
   * `/hand-backs/<token>`, what a hand-back check's pod hands back
   * (AFK-2585), `/reports/<token>`, its declared test report (AFK-3178),
   * `/recordings/<token>`, a record run's recording (AFK-3519), and GET or
   * POST `/keeps/<token>`, what a check keeps of its setup (AFK-4099), each
   * under a token this agent minted for that pod. Nothing else. A tree
   * asked for with exactly `?packed=gzip` is asked of the hub gzipped
   * (AFK-13362); no other query reaches the hub.
   */
  treeForwarder(port = TREE_PORT): Server {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const [url, query] = (req.url ?? "").split("?");
      const back = /^\/hand-backs\/([A-Za-z0-9_-]+)$/.exec(url);
      if (req.method === "POST" && back) {
        this.receiveHandBack(back[1], req, res);
        return;
      }
      const report = /^\/reports\/([A-Za-z0-9_-]+)$/.exec(url);
      if (req.method === "POST" && report) {
        this.receiveReport(report[1], req, res);
        return;
      }
      const recording = /^\/recordings\/([A-Za-z0-9_-]+)$/.exec(url);
      if (req.method === "POST" && recording) {
        this.passRecording(recording[1], req, res);
        return;
      }
      // What a check keeps of its setup (AFK-4099): read, or sent back, each on its own pod's token.
      const keep = /^\/keeps\/([A-Za-z0-9_-]+)$/.exec(url);
      if (keep && this.keeps && (req.method === "GET" || req.method === "POST")) {
        if (req.method === "GET") this.keeps.serve(keep[1], res);
        else this.keeps.receive(keep[1], req, res);
        return;
      }
      const m = /^\/trees\/([A-Za-z0-9_-]+)$/.exec(url);
      if (req.method !== "GET" || !m) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("the cell agent serves only a check's trees here\n");
        return;
      }
      this.checkTree(m[1], treePackingOf(query)).then(
        ({ type, body }) => {
          res.writeHead(200, { "content-type": type });
          // A cut download cuts the pod's too, rather than throw with nobody listening (AFK-4722).
          body.on("error", (e) => {
            log(`a check's tree was cut: ${e.message}`, "warn");
            res.destroy(e);
          });
          // A pod gone mid-tree lets go of what it read, and of nothing another pod reads (AFK-14918).
          res.on("close", () => body.destroy());
          body.pipe(res);
        },
        (e: Error) => {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end(`${e.message}\n`);
        },
      );
    });
    server.listen(port, "0.0.0.0", () => log(`serves checks' trees on :${port}`));
    return server;
  }

  /**
   * A hand-back check's pod posting its directory (AFK-2585): kept for the
   * check's answer only under a token a running check holds, once, and only
   * as the shape `CheckHandBack` declares and within its size. The hub reads
   * it again, and the lander judges every path in it.
   */
  receiveHandBack(token: string, req: IncomingMessage, res: ServerResponse): void {
    const answer = (code: number, text: string) => {
      res.writeHead(code, { "content-type": "text/plain" });
      res.end(`${text}\n`);
    };
    const held = this.handBacks.get(token);
    if (!held || held.body || held.refused) {
      req.resume();
      answer(404, "no check is waiting on that hand-back");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= HAND_BACK_MAX_BYTES) chunks.push(c);
    });
    req.on("end", () => {
      if (size > HAND_BACK_MAX_BYTES) {
        held.refused = `it handed back more than ${HAND_BACK_MAX_BYTES / 1024 ** 2} MiB, which no cell returns`;
        held.tooLarge = true;
        answer(413, held.refused);
        return;
      }
      const body = handBackOf(Buffer.concat(chunks).toString("utf8"));
      if (!body) {
        held.refused = "what it handed back was not a hand-back's shape";
        answer(400, held.refused);
        return;
      }
      held.body = body;
      answer(200, "kept");
    });
  }

  /**
   * A check's pod posting its declared report (AFK-3178): gzipped bytes,
   * under a token a running check holds, once, within
   * `REPORT_PACKED_MAX_BYTES`. `x-afk-report` says whether it is the file
   * or why there is none, as one of `CheckReportMissing`'s codes, so nothing
   * the check wrote reaches the hub but the file itself, which the hub
   * reads again.
   */
  receiveReport(token: string, req: IncomingMessage, res: ServerResponse): void {
    const answer = (code: number, text: string) => {
      res.writeHead(code, { "content-type": "text/plain" });
      res.end(`${text}\n`);
    };
    if (!this.reports.has(token) || this.reports.get(token)) {
      req.resume();
      answer(404, "no check is waiting on that report");
      return;
    }
    const kind = String(req.headers["x-afk-report"] ?? "");
    if (kind !== "file" && !REPORT_MISSING.has(kind)) {
      req.resume();
      answer(400, "a report says it is a file or why there is none");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= REPORT_PACKED_MAX_BYTES) chunks.push(c);
    });
    req.on("end", () => {
      if (!this.reports.has(token) || this.reports.get(token)) {
        answer(404, "no check is waiting on that report");
        return;
      }
      if (kind !== "file") {
        this.reports.set(token, { missing: kind as CheckReportMissing });
        answer(200, "kept");
        return;
      }
      if (size > REPORT_PACKED_MAX_BYTES) {
        this.reports.set(token, { missing: "packed" });
        answer(413, `a report gzipped is at most ${REPORT_PACKED_MAX_BYTES / 1024 ** 2} MiB`);
        return;
      }
      this.reports.set(token, { gzip: Buffer.concat(chunks).toString("base64") });
      answer(200, "kept");
    });
  }

  /**
   * A record run's pod posting its recording (AFK-3519): streamed straight
   * on to the hub, on this agent's certificate and token, under the token
   * the hub minted for that run, once, and cut off past
   * `RECORDING_MAX_BYTES`. The agent keeps none of it; it keeps only how
   * it went, for the check's answer, and tells the pod the same.
   */
  passRecording(token: string, req: IncomingMessage, res: ServerResponse): void {
    const answer = (code: number, text: string) => {
      res.writeHead(code, { "content-type": "text/plain" });
      res.end(`${text}\n`);
    };
    const held = this.recordings.get(token);
    if (!held || held.state !== null) {
      req.resume();
      answer(404, "no check is waiting on that recording");
      return;
    }
    held.state = "receiving";
    const settle = (back: CheckRecordingBack, code: number, text: string) => {
      if (held.state !== "receiving") return;
      held.state = back;
      answer(code, text);
    };
    const up = httpsRequest(
      new URL(`/api/cells/agent/recording/${held.hub}`, this.cfg.machines),
      {
        method: "POST",
        agent: this.https ?? undefined,
        timeout: 120_000,
        headers: { "content-type": "application/octet-stream", ...(this.identity ? { authorization: `Bearer ${this.identity.token}` } : {}) },
      },
      (r) => {
        let text = "";
        r.setEncoding("utf8");
        // An answer cut off after its headers: without this, the pod waits on it for good.
        r.on("error", (e) => settle({ error: `the recording didn't reach the hub: ${e.message}` }, 502, e.message));
        r.on("data", (c: string) => (text += c.slice(0, 2_000)));
        r.on("end", () => {
          let said = text;
          try {
            const j = JSON.parse(text);
            said = j.error ?? j.kept ?? text;
          } catch {}
          const code = r.statusCode ?? 0;
          if (code >= 200 && code < 300) settle({ sent: true }, 200, `the hub ${said}`);
          else settle({ error: `the hub refused the recording: ${code} ${said}`.trim() }, code === 413 ? 413 : 502, `the hub refused the recording: ${said}`);
        });
      },
    );
    up.on("timeout", () => up.destroy(new Error("the hub did not answer")));
    up.on("error", (e) => settle({ error: `the recording didn't reach the hub: ${e.message}` }, 502, e.message));
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > RECORDING_MAX_BYTES) {
        const why = `the recording was past the ${RECORDING_MAX_BYTES / 1024 ** 2} MiB a cell hands back`;
        settle({ error: why }, 413, why);
        up.destroy(new Error(why));
        req.destroy();
        return;
      }
      if (!up.write(c)) {
        req.pause();
        up.once("drain", () => req.resume());
      }
    });
    req.on("end", () => up.end());
    req.on("error", (e) => {
      settle({ error: `the pod's recording broke off: ${e.message}` }, 400, e.message);
      up.destroy(e);
    });
  }

  async logOf(ns: string, pod: string, container: string): Promise<string> {
    try {
      const r = await this.kube.get(`/api/v1/namespaces/${ns}/pods/${pod}/log?container=${container}&tailLines=50`);
      return typeof r === "string" ? r : r?.message ?? "";
    } catch (e) {
      return (e as Error).message;
    }
  }

  // -------------------------------------------------------------------------
  // Environments (AFK-814).

  /** The served client a task names; a task for a client this cell doesn't serve is refused. */
  servedClient(clientId: unknown): CellClient {
    const client = this.served.get(String(clientId ?? ""));
    if (!client) throw new Error("this cell does not serve that client");
    return client;
  }

  /** A tree the hub offered this cell, unpacked into a new directory under /tmp. */
  async unpackTree(token: unknown, into: string): Promise<void> {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{16,200}$/.test(token)) throw new Error("that is not a tree token");
    const res = await this.fetchTree(token);
    let came = 0;
    res.on("data", (d: Buffer) => (came += d.length));
    await new Promise<void>((resolve, reject) => {
      const tar = execFile("tar", ["-x", "-C", into], { cwd: tmpdir(), maxBuffer: CHILD_OUTPUT_BYTES }, (err, _o, stderr) => (err ? reject(new Error(`unpacking the tree: ${overrunOf(err)}${stderr || err.message}`)) : resolve()));
      // Node names a body that ends early only "aborted" (AFK-4722): say it was the tree's download, and how much came.
      res.on("error", (e) => {
        const why = e.message === "aborted" ? "the hub's connection closed before the whole tree came (the hub's log names why it stopped)" : e.message;
        reject(new Error(`the tree's download was cut after ${(came / 2 ** 20).toFixed(1)} MiB: ${why}`));
        tar.kill();
      });
      // A tar gone, cut or failed, closes its stdin under the pipe: its own end names why.
      tar.stdin!.on("error", () => {});
      res.pipe(tar.stdin!);
    });
  }

  /**
   * What a build waiting for its BuildKit's turn says (AFK-4217): in the
   * agent's log, in the build's output, and to the hub as its task's
   * progress, which an environment's deploy shows as its step.
   */
  turnTold(to: string | Set<string> | undefined, out: string[]): (line: string) => void {
    return (line) => {
      const ids = typeof to === "string" ? [to] : [...(to ?? [])];
      log(`build${ids.length > 0 ? ` ${ids.join(", ")}` : ""}: ${line}`);
      out.push(`▶ ${line}`);
      for (const taskId of ids) void this.call(this.cfg.machines, "/api/cells/agent/progress", { taskId, output: line } satisfies CellTaskProgress).catch(() => {});
    };
  }

  /**
   * A BuildKit up, and kept up while `fn` runs: the agent's own idle scaler
   * reads the stamp. The run's way out ({@link wayOut}) names it: the open
   * one, or its client's own fenced BuildKit, the one behind the gateway
   * (AFK-1457) for unreviewed builds, made from the chart's
   * PodTemplate on its first build and brought up to it on each (AFK-1532);
   * where the cell's sandbox names a runtime, it runs under it, as a check's
   * pod does, rootful from the chart's sandboxed template (AFK-3011).
   */
  async withBuildKit<T>(way: WayOut, fn: () => Promise<T>, ask: { turn?: BuildTurn; told?: (line: string) => void; again?: boolean; turnWaitMs?: number } = {}): Promise<T> {
    if (!way.buildkit) throw new Error("that run builds nothing, so it scales no BuildKit");
    const which = way.buildkit.client;
    const p = this.buildkitDeployment(way);
    // Its turn first (AFK-4217): one build at a time, and nothing applied to a BuildKit another build is using.
    const named = which ? "the fenced BuildKit" : "the cell's BuildKit";
    const told = (line: string) => ask.told?.(line);
    const { release, waitedMs } = await this.turns.take(p, ask.turn ?? { clientId: "", product: "", sha: "", kind: "a build" }, told, named, ask.turnWaitMs);
    let open: OpenTurn | undefined;
    try {
      // The release before it read once (AFK-12695), so a build run again reads the same.
      open = await this.openTurn(way, ask.turn);
      if (waitedMs > 0) told(`${named}'s turn came after waiting ${waitedMs < 60_000 ? `${Math.round(waitedMs / 1000)} s` : `${Math.round(waitedMs / 60_000)} min`}`);
      // What else held it since the last build of the same kind (AFK-5146): a release's cache is shared with every reviewed build.
      if (ask.turn?.kind === "a release's images") told(this.turns.heldSince(p, ask.turn, named));
      // A build lost with its BuildKit says how the BuildKit ended (AFK-4299),
      // and where `again` allows, is built once more, still holding the turn,
      // so alone in it.
      // The pods up as the build starts, so one gone with a Spot node it
      // lost is named too.
      const attempt = async () => {
        const since = Date.now();
        let seen: string[] = [];
        try {
          const value = await this.inBuildKit(way, p, async () => {
            const pods = await this.buildkitPods(p);
            seen = pods.filter((pod) => pod.status?.phase === "Running").map((pod) => String(pod.metadata?.name));
            // A release's says which pod and node, and since when (AFK-5146): spells of slow builds have begun on fresh ones.
            if (ask.turn?.kind === "a release's images") told(`${named} is ${buildkitPodsLine(pods)}`);
            return fn();
          }, { told, turn: open });
          return { ok: true as const, value };
        } catch (e) {
          return { ok: false as const, error: e, ends: await this.buildkitEnds(p, since, seen) };
        }
      };
      const first = await attempt();
      if (first.ok) return first.value;
      if (first.ends.length === 0) throw first.error;
      if (!ask.again) throw lostWithBuildKit(first.error, named, first.ends);
      told(`${named} died under the build (${first.ends.join("; ")}): building it again, alone`);
      const second = await attempt();
      if (second.ok) return second.value;
      throw second.ends.length > 0 ? lostWithBuildKit(second.error, named, second.ends, first.ends) : second.error;
    } finally {
      this.endRelease(p, open);
      release();
    }
  }

  /** The addresses of the running pods of `client`'s fenced BuildKit (AFK-10183): throws where they can't be read. */
  async fencedBuildkitAddresses(client: CellClient): Promise<string[]> {
    return runningAddresses(await this.kube.list(fencedBuildkitPods(this.cfg.namespace, client)));
  }

  /** The Deployment of the BuildKit a way out names: its client's fenced one, or the cell's. */
  buildkitDeployment(way: WayOut): string {
    const which = way.buildkit?.client;
    return `/apis/apps/v1/namespaces/${this.cfg.namespace}/deployments/${which ? fencedBuildkitName(which) : "buildkit"}`;
  }

  /** The pods of the BuildKit behind `p`, by its Deployment's selector; none where they can't be read. */
  async buildkitPods(p: string): Promise<Record<string, any>[]> {
    try {
      const d = await this.kube.get(p);
      const labels = d?.spec?.selector?.matchLabels as Record<string, string> | undefined;
      if (!labels || Object.keys(labels).length === 0) return [];
      const selector = Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(",");
      return await this.kube.list(`/api/v1/namespaces/${this.cfg.namespace}/pods?labelSelector=${encodeURIComponent(selector)}`);
    } catch {
      return [];
    }
  }

  /**
   * Why the BuildKit behind `p` isn't up ({@link buildkitWaitsOf}), as words
   * that follow its timeout's (AFK-6906): its pods and each one's newest
   * Warning event, in its own namespace; nothing where none of it can be read.
   */
  async buildkitWaits(p: string, d: Record<string, any> | null): Promise<string> {
    const pods = await this.buildkitPods(p);
    const warnings = new Map<string, Record<string, any>[]>();
    for (const pod of pods) {
      const name = String(pod.metadata?.name ?? "");
      const selector = encodeURIComponent(`involvedObject.kind=Pod,involvedObject.name=${name},type=Warning`);
      warnings.set(name, await this.kube.list(`/api/v1/namespaces/${this.cfg.namespace}/events?fieldSelector=${selector}`).catch(() => []));
    }
    const words = buildkitWaitsOf(d, pods, warnings);
    return words.length > 0 ? `: ${words.join("; ")}` : "";
  }

  /** How the BuildKit's pods ended since `since` ({@link buildkitEndsOf}), and each of `seen` that is gone altogether. */
  async buildkitEnds(p: string, since: number, seen: string[] = []): Promise<string[]> {
    const pods = await this.buildkitPods(p);
    const listed = new Set(pods.map((pod) => String(pod.metadata?.name)));
    return [...buildkitEndsOf(pods, since), ...seen.filter((n) => !listed.has(n)).map((n) => `${n} is gone (deleted, or lost with a node preempted or removed)`)];
  }

  /**
   * The BuildKit {@link withBuildKit} holds the turn on, brought up and kept
   * up while `fn` runs, with room on its disk for the build ({@link makeRoom}).
   */
  async inBuildKit<T>(way: WayOut, p: string, fn: () => Promise<T>, { told = () => {}, turn }: { told?: (line: string) => void; turn?: OpenTurn } = {}): Promise<T> {
    const which = way.buildkit!.client;
    const stamp = () =>
      this.kube.patch(p, { metadata: { annotations: { "afk.dev-squad.com/last-used": new Date().toISOString() } } }).catch(() => {});
    const up = async () => {
      if (which) {
        const net = await this.fencedNet();
        if (!net) throw new Error("the cell's resolver has no address yet, so no fenced BuildKit is started");
        const template = await this.kube.get(`/api/v1/namespaces/${this.cfg.namespace}/podtemplates/${fencedBuildkitTemplate(this.cfg)}`);
        if (!template) throw new Error(`the cell's chart holds no ${fencedBuildkitTemplate(this.cfg)} to copy, so it builds nothing unreviewed`);
        // Applied unchanged, nothing restarts: only a changed chart or sandbox rolls it.
        for (const m of fencedBuildkitManifests(this.cfg, which, template, net, this.gatewayCa)) await this.kube.apply(m.path, m.body);
      } else await this.standBuildkit(p);
      await stamp();
      await this.kube.patch(`${p}/scale`, { spec: { replicas: 1 } });
      // A pool at zero takes a few minutes to bring a node up.
      for (const until = Date.now() + BUILDKIT_RISE_MS; ; ) {
        const d = await this.kube.get(p);
        if ((d?.status?.readyReplicas ?? 0) >= 1) break;
        if (Date.now() > until) throw new Error(`BuildKit did not come up in ${Math.round(BUILDKIT_RISE_MS / 60_000)} minutes${await this.buildkitWaits(p, d)}`);
        await sleep(5_000);
      }
    };
    const detached = await this.detachGrown(p, told);
    await up();
    if (detached) await this.grownOnMount(p, told);
    if (await this.makeRoom(way, p, told, turn)) await up();
    const beat = setInterval(() => void stamp(), 120_000);
    try {
      return await fn();
    } finally {
      clearInterval(beat);
      await stamp();
    }
  }

  /**
   * A BuildKit's grown disk detached before a build brings it up
   * (AFK-10765). Where a pool grows a disk only while no node holds it, as
   * afk-devsquad's system pool did twice, a claim grown by a fence delivery
   * reads short for as long as the BuildKit runs, and the open one never
   * idles to zero on a busy cell. So where the claim waits for a detach
   * ({@link claimWaitsDetach}), the build holding the turn scales it to zero
   * and waits, at most {@link BUILDKIT_DETACH_MS} and never past the time
   * the oldest build queued behind it needs for the BuildKit's rise within
   * its wait for the turn, until its pods are gone, no VolumeAttachment holds the claim's
   * volume, and the disk itself reads the request ({@link diskGrown}); the
   * caller then brings it up, and its mount grows the filesystem. Up any
   * sooner, it would mount the old size, and every later turn would detach
   * again.
   *
   * The turn is what makes the stop safe: every client of a BuildKit runs
   * inside {@link withBuildKit}'s turn (an environment's build, a check's
   * and a release's images, a toolchain's and a delivery's build pods, and
   * the agent's own reads of the disk), and a previous life's build pods are
   * removed at its first round, so nothing else is solving on it.
   *
   * A fence that doesn't let the agent read VolumeAttachments, a controller
   * that can't grow the volume, or a disk still short at the bound leaves it
   * to come up as it is, in the build's output and the agent's log: no build
   * waits on a grow longer than that. A controller that can't grow it stops
   * nothing, and a stop that didn't grow it has the turns of the next
   * {@link BUILDKIT_DETACH_SKIP_MS} leave it attached ({@link detachSkips}),
   * so a grow that can't happen stops a BuildKit at most once in that bound.
   * Answers whether it went to zero and the disk grew, so that its mount
   * grows the filesystem ({@link grownOnMount}): a stop that didn't grow it
   * has said so already.
   */
  async detachGrown(p: string, told: (line: string) => void = () => {}): Promise<boolean> {
    const ns = this.cfg.namespace;
    const name = p.slice(p.lastIndexOf("/") + 1);
    const claimPath = `/api/v1/namespaces/${ns}/persistentvolumeclaims/${name}-state`;
    const claim = await this.kube.get(claimPath).catch(() => null);
    const short = claimWaitsDetach(claim, Date.now());
    const pv = claim?.spec?.volumeName as string | undefined;
    if (!short || !pv) return false;
    const want = claim!.spec.resources.requests.storage as string;
    const skip = this.detachSkips.get(name);
    if (skip && skip.request === want && Date.now() < skip.until) {
      told(`${short}: ${skip.outcome}, so it stays up as it is until ${hhmmUtc(skip.until)}`);
      return false;
    }
    const fault = (outcome: string) => {
      told(`${name}-state's disk didn't grow: ${outcome}`);
      log(`${name}-state: ${claimSizes(claim)}: ${outcome}`, "warn");
    };
    // A grow that can't happen here: turns leave the disk attached for the bound.
    const stuck = (outcome: string, after: "stays up" | "comes up" = "comes up") => {
      const until = Date.now() + BUILDKIT_DETACH_SKIP_MS;
      this.detachSkips.set(name, { request: want, until, outcome });
      fault(`${outcome}, so it ${after} as it is, and ${skipWords(until)}`);
      return false;
    };
    const infeasible = diskGrown(claim, null);
    if (typeof infeasible === "string") {
      told(short);
      return stuck(infeasible, "stays up");
    }
    const held = async (): Promise<string[] | string> => {
      try {
        const out = attachmentsOf(await this.kube.list("/apis/storage.k8s.io/v1/volumeattachments"), pv);
        this.allowedByFence("volume attachments");
        return out;
      } catch (e) {
        if (this.refusedByFence("volume attachments", e)) return "the installed fence doesn't let the agent read VolumeAttachments, so it comes up as it is: a delivery of the cell's fence target brings that read";
        return `its VolumeAttachments couldn't be read (${(e as Error).message}), so it comes up as it is`;
      }
    };
    const first = await held();
    if (typeof first === "string") {
      told(short);
      fault(first);
      return false;
    }
    // The oldest build queued behind this turn must still get it within its wait, after the rise.
    const begun = Date.now();
    const until = () => Math.min(begun + BUILDKIT_DETACH_MS, ...(this.turns.lines.get(p) ?? []).slice(1).map((w) => w.since + BUILDKIT_WAIT_MS - BUILDKIT_RISE_MS));
    if (until() - Date.now() < 60_000) {
      told(short);
      fault(`a build queued behind this one would run out of its ${Math.round(BUILDKIT_WAIT_MS / 60_000)}-minute wait for its turn, so it comes up as it is, and a later turn detaches it`);
      return false;
    }
    told(`${short}: its disk grows only detached, so ${name} goes to zero until no VolumeAttachment holds it and the disk reads its size, and its mount then grows the filesystem`);
    log(`${name}: ${short}, so it goes to zero until its disk detaches`);
    await this.kube.patch(`${p}/scale`, { spec: { replicas: 0 } });
    for (;;) {
      const pods = (await this.buildkitPods(p)).map((pod) => String(pod.metadata?.name));
      const now = await held();
      const c = await this.kube.get(claimPath).catch(() => null);
      const grown = diskGrown(c, await this.kube.get(`/api/v1/persistentvolumes/${pv}`).catch(() => null));
      if (pods.length === 0 && Array.isArray(now) && now.length === 0 && grown === true) {
        told(`✓ ${name}-state's disk reads ${want} and is detached: ${name} comes up on it`);
        log(`${name}: its disk reads ${want} and is detached, so its mount grows the filesystem`);
        return true;
      }
      if (typeof now === "string") return stuck(now.replace(/, so it comes up as it is.*$/, ""));
      if (typeof grown === "string") return stuck(grown);
      if (Date.now() > until()) {
        const cut = begun + BUILDKIT_DETACH_MS > until();
        const still = [
          ...(pods.length > 0 ? [`${pods.join(", ")} still ran`] : []),
          ...(now.length > 0 ? [`VolumeAttachment ${now.join(", ")} still held it`] : []),
          ...(grown === false ? [`its PersistentVolume didn't read ${want}`] : []),
        ];
        const waited = Math.round((Date.now() - begun) / 60_000);
        return stuck(`after ${waited} minute${waited === 1 ? "" : "s"} ${still.join(" and ")}${cut ? ", before a build queued behind it ran out of its wait for its turn" : ""}`);
      }
      await sleep(5_000);
    }
  }

  /**
   * After a detach, whether the BuildKit's mount grew the filesystem
   * (AFK-10765): its claim read for a minute once it is up, and where it
   * still reads short, the agent's log says so, beside the build's output.
   */
  async grownOnMount(p: string, told: (line: string) => void = () => {}): Promise<void> {
    const name = p.slice(p.lastIndexOf("/") + 1);
    const claimPath = `/api/v1/namespaces/${this.cfg.namespace}/persistentvolumeclaims/${name}-state`;
    let c: Record<string, any> | null = null;
    for (const until = Date.now() + 60_000; ; ) {
      c = await this.kube.get(claimPath).catch(() => null);
      if (claimAtSize(c)) {
        told(`✓ ${name}-state reads ${c!.status.capacity.storage}`);
        return;
      }
      if (Date.now() > until) break;
      await sleep(5_000);
    }
    const until = Date.now() + BUILDKIT_DETACH_SKIP_MS;
    const request = c?.spec?.resources?.requests?.storage;
    if (typeof request === "string") this.detachSkips.set(name, { request, until, outcome: `it still read short a minute after ${name} came up on its detached disk` });
    const outcome = `still short a minute after ${name} came up on the detached disk: ${skipWords(until)}`;
    told(`${name}-state ${outcome}`);
    log(`${name}-state: ${claimSizes(c)}: ${outcome}`, "warn");
  }

  /**
   * The cell's BuildKit in the standing class (AFK-6952), set on its
   * Deployment as a build brings it up, once the agent reads the class: no
   * session then evicts a build, and BuildKit evicts none. Its chart can't
   * name the class, since a hub release can reach the cell before the fence
   * delivery that makes it, and a pod naming a missing class is refused.
   * Set once; the chart's upgrades leave a field it never names.
   */
  async standBuildkit(p: string): Promise<void> {
    if (!(await this.standingClass())) return;
    const d = await this.kube.get(p);
    const name = standingClassName(this.cfg);
    if (!d || d.spec?.template?.spec?.priorityClassName === name) return;
    await this.kube.patch(p, { spec: { template: { spec: { priorityClassName: name } } } });
    log(`BuildKit runs in PriorityClass ${name}`);
  }

  /**
   * Room on a BuildKit's disk for the build that holds its turn (AFK-6222).
   * BuildKit's GC runs only between builds and caps only the records it
   * doesn't mark Shared, so on 9 Nov eight copies of afk filled the fenced
   * BuildKit's 32Gi and every build after them failed with `no space left on
   * device`. Here, before each build, the agent reads the disk
   * ({@link readBuildkitDisk}) and says it in the build's output. Where less
   * than {@link BUILDKIT_ROOM} of it is free (the half one build's working
   * set needs, AFK-1406), it prunes the cache
   * until that much is; and where that still leaves too little, as a disk
   * held outside the cache's records would, it remakes a fenced BuildKit's
   * Deployment and claim, as it does for a client it no longer serves, so
   * the build starts on an empty cache. The open BuildKit's disk is the
   * chart's, never remade here. Its prune leaves today's apt-get upgrades
   * and what releases left ({@link BuildkitKept}), giving those up a pass at
   * a time where room still falls short, and a release's turn stamps what
   * its own left ({@link ReleaseStamp}). Its reading goes in the hello. Answers
   * whether it remade the BuildKit, which the caller then brings up again.
   * A reading that fails says so and holds no build back.
   */
  async makeRoom(way: WayOut, p: string, told: (line: string) => void, turn: OpenTurn = NOT_A_RELEASE): Promise<boolean> {
    const client = way.buildkit!.client;
    const name = p.split("/").at(-1)!;
    const key = client ? client.id : "open";
    const named = client ? "the fenced BuildKit" : "the cell's BuildKit";
    // A release's turn on the open BuildKit stamps what its prune left, or would have, whether or not it prunes (AFK-12695).
    const stamp = async (left?: string[]) => {
      if (!client && turn.release) this.stampRelease(p, { at: turn.at, kept: left ?? (await this.stampKept(way, turn)) });
    };
    const read = await this.readBuildkitDisk(name, way.buildkit!.addr).catch((e: Error) => {
      told(`${named}'s disk can't be read: ${e.message.slice(0, 300)}`);
      return null;
    });
    if (!read) return (await stamp(), false);
    const { sharedFreeBytes, ...figures } = read;
    const disk: BuildkitDisk = { ...figures, kind: client ? "fenced" : "open", clientId: client?.id ?? null, made: null };
    told(`${named}'s ${buildkitDiskLine(read)}`);
    this.buildkitDisks.set(key, disk);
    const room = Math.floor(disk.sizeBytes * BUILDKIT_ROOM);
    if (disk.sizeBytes - disk.usedBytes >= room) return (await stamp(), false);
    const kept = await this.keptOn(way, turn).catch(() => null);
    const { after, left } = await this.pruneInPasses(way, { name, room }, kept ?? NOTHING_KEPT, told);
    // Where `buildctl du` can't be read, what the release before kept is carried on: the next read drops what the prune took.
    await stamp(kept ? left : turn.stamp?.kept);
    disk.made = { by: "prune", usedBytes: after?.usedBytes ?? null };
    if (after && after.sizeBytes - after.usedBytes >= room) {
      told(`${named}'s cache pruned to leave ${gib(after.sizeBytes - after.usedBytes)} free`);
      return false;
    }
    const short = after ? `${gib(after.sizeBytes - after.usedBytes)} free` : "a disk that can't be read";
    if (!remakesShort({ fenced: !!client, sandbox: !!this.cfg.sandbox, readAfter: !!after, shared: sharedFreeBytes !== undefined })) {
      told(`${named}'s prune left ${short}, short of the ${gib(room)} one build needs: building anyway`);
      return false;
    }
    told(`${named}'s prune left ${short}, short of the ${gib(room)} one build needs: remaking it on an empty disk`);
    await this.remakeFencedBuildkit(name);
    disk.made = { by: "remake", usedBytes: 0 };
    return true;
  }

  /**
   * The cache pruned until `room` of the disk is free, leaving what `kept`
   * names, and where that leaves too little, again, giving up one keep a
   * pass ({@link keepPasses}). `name` is the BuildKit's Deployment. Answers
   * the disk as the last prune left it, null where it can't be read, and
   * what that prune left.
   */
  async pruneInPasses(way: WayOut, { name, room }: { name: string; room: number }, kept: BuildkitKept, told: (line: string) => void): Promise<{ after: BuildkitDiskRead | null; left: string[] }> {
    const addr = way.buildkit!.addr;
    const named = way.buildkit!.client ? "the fenced BuildKit" : "the cell's BuildKit";
    let after: BuildkitDiskRead | null = null;
    let left: string[] = [];
    for (const pass of keepPasses(kept)) {
      left = keptIds(pass);
      const line = passLineOf(named, pass, after, room);
      if (line) told(line);
      try {
        // What it took, by record (AFK-5146): the records a cached build never loads read as least recently used.
        const took = await this.pruneBuildkit(addr, Math.ceil(room / 1e6), left);
        if (typeof took === "string") told(`${named}'s prune ${pruneLineOf(took)}`);
      } catch (e) {
        told(`${named}'s prune failed: ${(e as Error).message.slice(0, 300)}`);
      }
      after = await this.readBuildkitDisk(name, addr).catch(() => null);
      if (!after || after.sizeBytes - after.usedBytes >= room) break;
    }
    return { after, left };
  }

  /** What the BuildKit's prune leaves on this turn ({@link BuildkitKept}): nothing on a fenced one (AFK-9644). Throws where `buildctl du` can't be read. */
  async keptOn(way: WayOut, turn: OpenTurn): Promise<BuildkitKept> {
    if (way.buildkit!.client) return NOTHING_KEPT;
    return await this.buildkitKept(way.buildkit!.addr, turn.stamp, new Date());
  }

  /** What a release's stamp keeps where its turn prunes nothing: what a prune would leave, or where `buildctl du` can't be read, what the release before kept (AFK-12695). */
  async stampKept(way: WayOut, turn: OpenTurn): Promise<string[]> {
    return await this.keptOn(way, turn).then(keptIds, () => turn.stamp?.kept ?? []);
  }

  /** The {@link ReleaseStamp} each open BuildKit's Deployment was last given, by its path, so the release's end can add `until`. */
  releaseStamps = new Map<string, ReleaseStamp>();

  /** A release's {@link ReleaseStamp} written on the open BuildKit's Deployment; one that fails leaves the stamp before it. */
  stampRelease(p: string, stamp: ReleaseStamp): void {
    this.releaseStamps.set(p, stamp);
    void this.kube.patch(p, { metadata: { annotations: { [RELEASE_STAMP]: JSON.stringify(stamp) } } }).catch(() => {});
  }

  /** A release's turn ended: its stamp gains `until`, so what builds after it falls outside its window (AFK-12695). Nothing for any other turn. */
  endRelease(p: string, turn: OpenTurn | undefined): void {
    const stamp = this.releaseStamps.get(p);
    if (turn?.release && stamp?.at === turn.at) this.stampRelease(p, { ...stamp, until: new Date().toISOString() });
  }

  /** What a turn on the BuildKit `way` names holds ({@link OpenTurn}), read once as the turn begins, before a release stamps its own; nothing on a fenced one. */
  async openTurn(way: WayOut, turn?: BuildTurn): Promise<OpenTurn | undefined> {
    if (way.buildkit?.client) return undefined;
    return { release: turn?.kind === "a release's images", stamp: await this.releaseStamp(this.buildkitDeployment(way)), at: new Date().toISOString() };
  }

  /**
   * A fenced BuildKit's Deployment and claim deleted, and the claim waited
   * on until it is gone, past its finalizer, so the apply that follows makes
   * a new, empty one rather than meeting the old one being deleted.
   */
  async remakeFencedBuildkit(name: string, waitMs = 5 * 60_000): Promise<void> {
    const ns = this.cfg.namespace;
    const claim = `/api/v1/namespaces/${ns}/persistentvolumeclaims/${name}-state`;
    log(`fenced BuildKit ${name}: its disk has no room a prune can make, so it is remade on an empty one`, "warn");
    await this.kube.remove(`/apis/apps/v1/namespaces/${ns}/deployments/${name}`);
    await this.kube.remove(claim);
    for (const until = Date.now() + waitMs; (await this.kube.get(claim)) !== null; ) {
      if (Date.now() > until) throw new Error(`the fenced BuildKit's old disk ${name}-state was not gone ${Math.round(waitMs / 60_000)} minutes after it was deleted`);
      await sleep(3_000);
    }
  }

  /**
   * A BuildKit's disk: df and the ingests' size from its pod's `disk`
   * sidecar, which mounts its state read-only (as Zot's does, AFK-1813), and
   * what the cache's records hold from `buildctl du`, Shared apart from the
   * rest. Where df reads a filesystem its claim shares, as local-path's does
   * (AFK-14836), the disk is the claim's size ({@link sharedClaimBytes}) with
   * du of its state as used, and what the filesystem has free besides.
   * Throws where df, or that du, can't be read; `buildctl du` and the
   * ingests read as null.
   */
  async readBuildkitDisk(name: string, addr: string): Promise<BuildkitDiskRead> {
    const exec = (args: string[]) => this.buildkitDiskExec(name, args);
    const df = parseDf(await exec(["df", "-Pk", BUILDKIT_STATE]), new Date().toISOString());
    if (!df) throw new Error("df said nothing that reads as a disk");
    const claim = sharedClaimBytes(df, await this.kube.get(`/api/v1/namespaces/${this.cfg.namespace}/persistentvolumeclaims/${name}-state`).catch(() => null));
    // On a filesystem the claim shares, BuildKit's own use is what du counts under its state: one du can't read throws, never falling back to df's (AFK-14836).
    const own = claim === null ? null : kbOf(await exec(["du", "-sk", BUILDKIT_STATE]));
    if (claim !== null && own === null) throw new Error(`du said nothing that reads as ${BUILDKIT_STATE}'s size`);
    const ingest = await exec(["du", "-sk", `${BUILDKIT_STATE}/runc-overlayfs/content/ingest`]).then(kbOf, () => null);
    const du = await this.buildkitDu(addr).catch(() => null);
    const figures = claim === null ? df : { usedBytes: own!, sizeBytes: claim, at: df.at, sharedFreeBytes: Math.max(0, df.sizeBytes - df.usedBytes) };
    return { ...figures, sharedBytes: du?.sharedBytes ?? null, privateBytes: du?.privateBytes ?? null, ingestBytes: ingest };
  }

  /** What the cache's records hold, by `buildctl du` ({@link parseBuildkitDu}); null where it doesn't parse. */
  async buildkitDu(addr: string): Promise<{ sharedBytes: number; privateBytes: number } | null> {
    return parseBuildkitDu(await sh("/tools/buildctl", ["--addr", addr, "du", "--format", "{{json .}}"], { timeoutMs: 60_000, stdoutOnly: true }));
  }

  /** A command in a BuildKit's `disk` sidecar, which mounts its state read-only; answers its stdout. */
  async buildkitDiskExec(name: string, args: string[]): Promise<string> {
    return await sh("/tools/kubectl", ["-n", this.cfg.namespace, "exec", `deploy/${name}`, "-c", "disk", "--", ...args], { timeoutMs: 60_000, stdoutOnly: true });
  }

  /**
   * The cache pruned until `freeMb` of the disk is free, Shared records and
   * internal ones included, but for the records `keep` names: answers what
   * it took, record by record ({@link pruneLineOf}).
   */
  async pruneBuildkit(addr: string, freeMb: number, keep: string[] = []): Promise<string | void> {
    return await sh("/tools/buildctl", pruneArgsOf(addr, freeMb, keep), { timeoutMs: 15 * 60_000, stdoutOnly: true });
  }

  /** The records a prune of the open BuildKit leaves, read from `buildctl du` ({@link keptOf}). */
  async buildkitKept(addr: string, stamp: ReleaseStamp | null, now: Date): Promise<BuildkitKept> {
    return keptOf(await sh("/tools/buildctl", ["--addr", addr, "du", "--format", "{{json .}}"], { timeoutMs: 60_000, stdoutOnly: true }), now, stamp);
  }

  /** The newest release's stamp on the open BuildKit's Deployment ({@link releaseStampOf}); null where there is none or it can't be read. */
  async releaseStamp(p: string): Promise<ReleaseStamp | null> {
    try {
      return releaseStampOf((await this.kube.get(p))?.metadata?.annotations?.[RELEASE_STAMP]);
    } catch {
      return null;
    }
  }

  /** What the cache's records hold, Shared and not, by `buildctl du`; null where it doesn't answer (AFK-5146). */
  async buildkitCacheBytes(addr: string): Promise<number | null> {
    const du = await this.buildkitDu(addr).catch(() => null);
    return du ? du.sharedBytes + du.privateBytes : null;
  }

  /**
   * Build each image an environment declares, at the commit the hub offered,
   * into the cell's Zot as `products/<slug>/env-<name>:<sha>`, and answer
   * with each one's pull reference by digest.
   */
  async envBuild(args: EnvBuildArgs, taskId?: string): Promise<CellTasks["env-build"]["result"]> {
    const client = this.servedClient(args.clientId);
    const slug = productSlug(args.product);
    if (!/^[0-9a-f]{40}$/.test(String(args.sha))) throw new Error("that is not a commit");
    // A Do's own environment builds its unlanded branch's Dockerfiles: on the
    // client's fenced BuildKit, their RUN steps leaving only through the
    // step forwarder with this build's step credential, as a check's images
    // do (AFK-1562, AFK-10183).
    const way = wayOut(this.cfg, "env-build", args, client);
    const dir = mkdtempSync(path.join(tmpdir(), "afk-env-build-"));
    const out: string[] = [];
    try {
      await this.unpackTree(args.tree, dir);
      const images: Record<string, { ref: string; repository: string; digest: string; tag: string }> = {};
      await this.withBuildKit(way, async () => {
        for (const image of args.images ?? []) {
          if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(image.name)) throw new Error(`${image.name} is not an image name`);
          const repository = `${this.cfg.zotHost}/products/${slug}/env-${image.name}`;
          const named = await previousContexts(repository, image, (tag) => this.zotDigest(`products/${slug}/env-${image.name}`, tag));
          for (const [ctx, ref] of Object.entries(named)) out.push(`▶ ${image.name} takes ${ctx}: ${ref}`);
          out.push(`▶ building ${image.name}`);
          const built = await this.buildctl(dir, image, `${repository}:${args.sha}`, way, { contexts: named });
          out.push(built.output);
          const digest = built.digest;
          images[image.name] = { ref: `${repository}@${digest}`, repository, digest, tag: args.sha };
        }
      }, { turn: { clientId: client.id, product: args.product, sha: args.sha, kind: `${args.env}'s images` }, told: this.turnTold(taskId, out), again: true, turnWaitMs: turnWaitOf(args) });
      return { images, output: tailOf(out.join("\n")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Images the hub orders built from a tree it offered, beside an
   * environment's (AFK-638):
   * - `check`: a lander's check image or a check service's (`build:`), as
   *   `products/<slug>/check-<name>:<sha>`, for the cell's own nodes;
   * - `release`: afk's own platform images at a landed commit, as
   *   `release/<name>:<short>`, for the platforms each names, and its cell
   *   chart packaged as `release/charts/<chart>:<version>`. Never under
   *   `afk/`, which the cell's Zot syncs from its hub: only a judged `hub`
   *   delivery copies a release's digests there.
   * Answers with each image's digest, and the chart's version and package
   * sha256 (what a hub names in `cells.chart`).
   *
   * A release asked again while this agent builds it, or within
   * {@link RELEASE_KEEP_MS} of building it, is joined, never built twice
   * (AFK-5290): a hub that restarted asks again with `adopt`, and its new
   * build of that commit would otherwise wait in BuildKit's line behind the
   * one its last life gave up. An `adopt` of a release this agent holds
   * nothing of answers `lost` and builds nothing.
   */
  async imageBuild(args: ImageBuildArgs, taskId?: string): Promise<CellTasks["image-build"]["result"]> {
    const client = this.servedClient(args.clientId);
    if (!/^[0-9a-f]{40}$/.test(String(args.sha))) throw new Error("that is not a commit");
    if (args.purpose !== "check" && args.purpose !== "release") throw new Error(`no such build purpose: ${String(args.purpose)}`);
    const listeners = new Set<string>(taskId ? [taskId] : []);
    if (args.purpose !== "release") return await this.buildImages(client, args, listeners);
    const key = `${client.id}/${args.sha}`;
    const now = Date.now();
    for (const [k, b] of this.releaseBuilds) if (b.endedAt !== null && now - b.endedAt > RELEASE_KEEP_MS) this.releaseBuilds.delete(k);
    const held = this.releaseBuilds.get(key);
    if (held) {
      log(`release ${args.sha.slice(0, 12)} asked again${args.adopt ? " by a hub that restarted" : ""}: ${held.endedAt === null ? "joining the build under way" : "answering with the build that ended"}`);
      if (taskId) held.listeners.add(taskId);
      try {
        return await held.done;
      } finally {
        if (taskId) held.listeners.delete(taskId);
      }
    }
    if (args.adopt) return { images: {}, chart: null, output: "", lost: "this agent holds no build of it: it started after the build did, or the build failed" };
    const run: ReleaseBuildRun = { done: this.buildImages(client, args, listeners), listeners, endedAt: null };
    this.releaseBuilds.set(key, run);
    try {
      const r = await run.done;
      run.endedAt = Date.now();
      return r;
    } catch (e) {
      // A failed build is built again when asked again, never answered from memory.
      if (this.releaseBuilds.get(key) === run) this.releaseBuilds.delete(key);
      throw e;
    }
  }

  /** {@link imageBuild}'s build, its progress going to each of `listeners`. */
  async buildImages(client: CellClient, args: ImageBuildArgs, listeners: Set<string>): Promise<CellTasks["image-build"]["result"]> {
    const slug = productSlug(args.product);
    const release = args.purpose === "release";
    // A check's images are built from a branch's or main's Dockerfiles, which
    // no review has passed: on the fenced BuildKit, their RUN steps leaving
    // only through the gateway, as the check itself does (AFK-1457).
    const way = wayOut(this.cfg, "image-build", args, client);
    const dir = mkdtempSync(path.join(tmpdir(), "afk-image-build-"));
    const b: ImagesBuild = { args, release, slug, tag: release ? args.sha.slice(0, 12) : args.sha, way, dir, out: [], images: {}, platform: null };
    try {
      await this.unpackTree(args.tree, dir);
      const turn = { clientId: client.id, product: args.product, sha: args.sha, kind: release ? "a release's images" : "a check's images" };
      await this.withBuildKit(way, async () => {
        // A check's, for the nodes its pod lands on (AFK-12328), read once its BuildKit is up.
        if (!release) b.platform = await this.checkImagePlatform(args.pod ?? {}, way);
        for (const image of args.images ?? []) await this.buildImage(b, image);
      }, { turn, told: this.turnTold(listeners, b.out), again: true });
      const chart = release && args.chart ? await this.packChart(b, args.chart) : null;
      return { images: b.images, chart, output: tailOf(b.out.join("\n")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** One of a build's images built and pushed to the cell's Zot, timed (AFK-5146). */
  private async buildImage(b: ImagesBuild, image: ImageBuildArgs["images"][number]): Promise<void> {
    if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(image.name)) throw new Error(`${image.name} is not an image name`);
    const repository = `${this.cfg.zotHost}/${b.release ? `release/${image.name}` : `products/${b.slug}/check-${image.name}`}`;
    const platforms = imagePlatforms(b, image);
    b.out.push(`▶ building ${image.name}${platforms?.length ? ` for ${platforms.join(", ")}` : ""}`);
    // Each image timed (AFK-5146), and a release's cache read either side of it, since BuildKit's GC runs between solves.
    const before = await this.releaseCacheBytes(b);
    const since = Date.now();
    const built = await this.buildctl(b.dir, image, `${repository}:${b.tag}`, b.way, { platforms, attest: b.release });
    const wallMs = Date.now() - since;
    b.out.push(built.output);
    const after = await this.releaseCacheBytes(b);
    const timing = imageTimingLine(image.name, wallMs, built.output, b.release ? { before, after } : null);
    log(`build of ${b.args.product} at ${b.args.sha.slice(0, 7)}: ⏱ ${timing}`);
    b.out.push(`⏱ ${timing}`);
    const digest = b.release ? await this.releaseHostCleared(b, image.name, built.digest) : built.digest;
    b.images[image.name] = { ref: `${repository}@${digest}`, repository, digest, tag: b.tag, ...(b.platform ? { platform: b.platform } : {}) };
    if (b.release) await this.releaseImageConfig(b, image.name, digest);
  }

  /**
   * The platform a check's images are built for (AFK-12688): that of the
   * node running their BuildKit, so the build is native, never emulated;
   * the hub pins their pod to it (AFK-12328), and the agent places that pod
   * on a pool of it ({@link checkPoolOf}). Refused by name before any build
   * where the check names another, or no pool a check may use has it
   * ({@link checkImageRefusal}).
   */
  private async checkImagePlatform(pod: CheckImagePod, way: WayOut): Promise<string> {
    const nodes = await Promise.resolve().then(() => this.kube.list("/api/v1/nodes")).catch((): null => null);
    const arch = await this.buildkitArch(way, nodes);
    const refused = checkImageRefusal(this.cfg, pod, arch, nodes);
    if (refused) throw new Error(refused);
    return `linux/${arch}`;
  }

  /** The architecture of the node its BuildKit's running pod is on, or null where none is read. */
  private async buildkitArch(way: WayOut, nodes: Record<string, any>[] | null): Promise<string | null> {
    if (!way.buildkit || !nodes) return null;
    const pods = await this.buildkitPods(this.buildkitDeployment(way));
    const on = new Set(pods.filter((p) => p.status?.phase === "Running").map((p) => p.spec?.nodeName));
    const arches = nodes.filter((n) => on.has(n.metadata?.name)).map((n) => String(n.status?.nodeInfo?.architecture ?? ""));
    return arches.find(Boolean) ?? null;
  }

  /** BuildKit's cache, read for a release's build alone. */
  private async releaseCacheBytes(b: ImagesBuild): Promise<number | null> {
    return b.release ? await this.buildkitCacheBytes(b.way.buildkit!.addr) : null;
  }

  /** What a copy's slim cell runs a release's toolchain as (AFK-4392); a config that can't be read fails nothing, and the copy builds instead. */
  private async releaseImageConfig(b: ImagesBuild, name: string, digest: string): Promise<void> {
    const config = await imageRunsAs((ref, accept) => this.zotRead(`release/${name}/manifests/${ref}`, accept), (d) => this.zotRead(`release/${name}/blobs/${d}`).then((r) => r.body), digest, nodeArch()).catch((e: Error) => {
      b.out.push(`✗ ${name}'s config wasn't read: ${e.message}`);
      return null;
    });
    if (config) b.images[name].config = config;
  }

  /** A release's chart packaged from its tree and pushed to the cell's Zot. */
  private async packChart(b: ImagesBuild, chart: NonNullable<ImageBuildArgs["chart"]>): Promise<BuiltChart> {
    const pkg = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      const src = chartSource(b.dir, chart, pkg);
      // The agent's own image, as this build made it, in place of its packed source (AFK-4677).
      const agentImage = chart.image !== undefined ? stampChartImage(src, String(chart.image), b.tag, b.images) : undefined;
      b.out.push(await sh("/tools/helm", ["package", src, "--destination", pkg]));
      return { ...(await this.pushChart(b, pkg, chart.path)), ...(agentImage ? { agentImage } : {}) };
    } finally {
      rmSync(pkg, { recursive: true, force: true });
    }
  }

  /** The chart package helm made pushed to the cell's Zot, by its name, version and digests. */
  private async pushChart(b: ImagesBuild, pkg: string, chartPath: string): Promise<BuiltChart> {
    const file = readdirSync(pkg).find((f) => f.endsWith(".tgz"));
    if (!file) throw new Error(`helm package made nothing of ${chartPath}`);
    const m = /^(.+)-(\d+\.\d+\.\d+[^/]*)\.tgz$/.exec(file);
    if (!m) throw new Error(`${file} is not a chart package's name`);
    const digest = `sha256:${createHash("sha256").update(readFileSync(path.join(pkg, file))).digest("hex")}`;
    const pushed = await sh("/tools/helm", ["push", path.join(pkg, file), `oci://${this.cfg.zotHost}/release/charts`, "--registry-config", "/etc/zot-builder/config.json"]);
    b.out.push(pushed);
    const manifest = /Digest:\s*(sha256:[0-9a-f]{64})/.exec(pushed)?.[1] ?? "";
    if (!manifest) throw new Error(`helm push named no digest for ${file}`);
    return { name: m[1], version: m[2], digest, manifest, repository: `${this.cfg.zotHost}/release/charts/${m[1]}` };
  }

  /** buildctl's bundle of the system roots and the upstream CA, written to the agent's own /tmp once ({@link writeBuildctlCa}); the vcluster chart's pull trusts it too. */
  buildctlCaFile(): string | null {
    if (this.buildctlCa === undefined) this.buildctlCa = writeBuildctlCa(this.cfg.upstreamCa, path.join(tmpdir(), "afk-buildctl-ca.crt"));
    return this.buildctlCa;
  }

  /**
   * One image, built from an unpacked tree on the BuildKit its run's way out
   * names ({@link wayOut}), its RUN steps going by the step forwarder where
   * that way is fenced (AFK-10183), and pushed
   * to `ref` in the cell's Zot, answering with its digest. `platforms` builds
   * for several (an index), as the platform images are (AFK-638); left out,
   * BuildKit builds for its own node's.
   */
  async buildctl(
    dir: string,
    image: { name: string; dockerfile: string; context: string; target: string | null; args: Record<string, string> },
    ref: string,
    way: WayOut,
    opts: { contexts?: Record<string, string>; platforms?: string[]; attest?: boolean } = {},
  ): Promise<{ digest: string; output: string }> {
    const meta = path.join(dir, `.meta-${image.name}-${randomBytes(4).toString("hex")}.json`);
    // A fenced build's steps go by the step forwarder, with a credential of this build's own (AFK-10183).
    const client = way.buildkit?.client ?? null;
    const step = way.fenced && way.gateway && client ? await this.steps.mint(client, way.gateway, Date.now() + 45 * 60_000) : null;
    const hide = (text: string) => (step ? text.split(step.credential).join(`${STEP_FORWARDER.prefix}***`) : text);
    let output: string;
    try {
      const steps = step && client && way.gateway ? stepProxyVariables(this.cfg, way.gateway, step.credential) : undefined;
      output = hide(await sh(this.buildctlBin, buildctlArgv(dir, image, ref, way, meta, this.cfg.gatewayUpstream, { ...opts, steps }), { env: buildctlEnv(this.cfg.gatewayUpstream, this.buildctlCaFile()), timeoutMs: 40 * 60_000 }));
    } catch (err) {
      // A failed build's error holds what a RUN step printed, or buildctl's argv where it printed nothing: a new one, since the stack repeats the message (AFK-10584).
      throw step ? new Error(hide(err instanceof Error ? err.message : String(err))) : err;
    } finally {
      step?.retire();
    }
    const digest = String(JSON.parse(readFileSync(meta, "utf8"))["containerimage.digest"] ?? "");
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`BuildKit named no digest for ${image.name}`);
    return { digest, output };
  }

  /**
   * Attach a release's signatures beside what this cell built (AFK-1874):
   * each one cosign's tag-based signature, an image manifest at
   * `sha256-<hex>.sig` in the artefact's own repository whose one layer is
   * the payload, carrying the signature as cosign's annotation. afk's server
   * made the signatures with its OpenBao's transit key, which no cell holds
   * (`release-signing.ts`). Only under `release/`, and only a payload naming
   * the digest it is attached to. The format is release-verify.mts's, which
   * the cell checks with, and release-signature.test.ts holds the hub's
   * `signingPayload` and `signatureTag` to it.
   */
  async releaseSign(args: ReleaseSignArgs): Promise<CellTasks["release-sign"]["result"]> {
    const signatures: Record<string, string> = {};
    for (const s of args.signatures ?? []) {
      const repo = this.releaseRepo(s.repository);
      const tag = signatureTag(String(s.digest));
      if (!/^[A-Za-z0-9+/]+=*$/.test(String(s.signature))) throw new Error(`the signature of ${repo}@${s.digest} is not base64`);
      const payload = Buffer.from(String(s.payload), "base64");
      if (!payloadNames(payload, s.digest)) throw new Error(`the payload for ${repo}@${s.digest} is not cosign's naming that digest`);
      const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
      const config = Buffer.from(JSON.stringify({ architecture: "", created: "0001-01-01T00:00:00Z", history: [{ created: "0001-01-01T00:00:00Z" }], os: "", rootfs: { type: "layers", diff_ids: [sha(payload)] }, config: {} }));
      await this.zotBlob(repo, config);
      await this.zotBlob(repo, payload);
      const manifest = Buffer.from(JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.image.config.v1+json", size: config.length, digest: sha(config) },
        layers: [{ mediaType: SIMPLE_SIGNING, size: payload.length, digest: sha(payload), annotations: { [SIGNATURE_ANNOTATION]: s.signature } }],
      }));
      const res = await fetch(`https://${this.cfg.zotHost}/v2/${repo}/manifests/${tag}`, {
        method: "PUT",
        headers: { ...this.zotAuth(), "content-type": "application/vnd.oci.image.manifest.v1+json" },
        body: new Uint8Array(manifest),
      });
      if (!res.ok) throw new Error(`attaching the signature of ${repo}@${s.digest} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
      signatures[`${s.repository}@${s.digest}`] = sha(manifest);
      log(`signed ${repo}@${s.digest.slice(0, 19)}`);
    }
    return { signatures };
  }

  /**
   * Keep a release in the cell's Zot by a tag of its own (AFK-4096): each
   * artefact's manifest, read at its digest, put again at `tag`, and each
   * signature's at `<tag>.sig`. Moving a tag that names another digest
   * untags that one, as `_prepared` moves from one prepared release to the
   * next, `_integration` from the release afk's integration ran to the
   * one it runs (AFK-5202), and `_pinned` onto the release a rehearsal hub's
   * release.json names (AFK-7102), and `_held-<short>` on a release an
   * environment, a copy or a rehearsal pin holds, until `release-unhold`
   * takes it off (AFK-10747). Only under `release/`, only the tags Zot's
   * retention counts apart (`templates/zot.yaml`), and only a manifest whose
   * bytes are the digest asked for.
   */
  async releaseKeep(args: ReleaseKeepArgs): Promise<CellTasks["release-keep"]["result"]> {
    if (!/^_(built-[0-9a-f]{12}|held-[0-9a-f]{12}|prepared|integration|pinned)$/.test(String(args.tag))) throw new Error(`${args.tag} is not a tag a release is kept by`);
    for (const a of args.artefacts ?? []) this.releaseRepo(a.repository);
    return this.inZotTurn(() => this.keepNow(args));
  }

  /** {@link releaseKeep}'s tagging, in its turn with every drop. */
  private async keepNow(args: ReleaseKeepArgs): Promise<CellTasks["release-keep"]["result"]> {
    const wanted: { repo: string; digest: string; tag: string }[] = [];
    for (const a of args.artefacts ?? []) {
      const repo = this.releaseRepo(a.repository);
      for (const [digest, tag] of [[a.digest, args.tag], ...(a.signature ? [[a.signature, `${args.tag}.sig`]] : [])] as [string, string][]) {
        if (!/^sha256:[0-9a-f]{64}$/.test(String(digest))) throw new Error(`${digest} is not a digest`);
        wanted.push({ repo, digest, tag });
      }
    }
    const base = `https://${this.cfg.zotHost}/v2`;
    for (const w of wanted) {
      const got = await fetch(`${base}/${w.repo}/manifests/${w.digest}`, { headers: { ...this.zotAuth(), accept: MANIFEST_TYPES } });
      if (!got.ok) throw new Error(`reading ${w.repo}@${w.digest.slice(0, 19)} answered ${got.status}`);
      const body = Buffer.from(await got.arrayBuffer());
      if (`sha256:${createHash("sha256").update(body).digest("hex")}` !== w.digest) throw new Error(`${w.repo}@${w.digest.slice(0, 19)} answered other bytes`);
      const put = await fetch(`${base}/${w.repo}/manifests/${w.tag}`, {
        method: "PUT",
        headers: { ...this.zotAuth(), "content-type": got.headers.get("content-type") ?? "application/vnd.oci.image.manifest.v1+json" },
        body: new Uint8Array(body),
      });
      if (!put.ok) throw new Error(`tagging ${w.repo}@${w.digest.slice(0, 19)} ${w.tag} answered ${put.status}: ${(await put.text()).slice(0, 300)}`);
    }
    if (wanted.length) log(`kept ${wanted.length} release manifests as ${args.tag}`);
    return { kept: wanted.length };
  }

  /**
   * Take `_held-<short>` off each release nothing holds any longer
   * (AFK-10747): every such tag in each repository asked, and its `.sig`,
   * but those `keep` names, deleted by tag. Zot then keeps the manifest
   * untagged, and its retention takes it at the next GC unless another tag
   * still names it. Only under `release/`, and in its turn with
   * `release-keep`, so a keep asked before it is read.
   */
  async releaseUnhold(args: ReleaseUnholdArgs): Promise<CellTasks["release-unhold"]["result"]> {
    const keep = new Set<string>();
    for (const t of args.keep ?? []) {
      if (!HELD_TAG.test(String(t))) throw new Error(`${t} is not a tag a held release is kept by`);
      keep.add(t);
    }
    const repos = [...new Set((args.repositories ?? []).map((r) => this.releaseRepo(r)))];
    return this.inZotTurn(async () => {
      const untagged: string[] = [];
      for (const repo of repos) {
        for (const t of await this.zotTags(repo)) {
          const tag = t.endsWith(".sig") ? t.slice(0, -4) : t;
          if (!HELD_TAG.test(tag) || keep.has(tag)) continue;
          const res = await fetch(`https://${this.cfg.zotHost}/v2/${repo}/manifests/${t}`, { method: "DELETE", headers: this.zotAuth() });
          if (!res.ok && res.status !== 404) throw new Error(`untagging ${repo}:${t} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
          if (res.ok) untagged.push(`${repo}:${t}`);
        }
      }
      if (untagged.length) log(`took ${untagged.length} _held- tags off releases nothing holds`);
      return { untagged: untagged.length };
    });
  }

  /**
   * Hold each image a product's environments run by its `_held-` tag in
   * the cell's Zot, and take every other `_held-` tag in the product's
   * `env-*` repositories off (AFK-10882): Zot's retention keeps a held tag
   * apart from the repository's newest `keepTags` (`templates/zot.yaml`),
   * so an image a pod names by digest outlives ten newer builds. Each
   * manifest is read by digest and its bytes checked before it is tagged.
   * A ref on another host is answered as elsewhere, one Zot no longer has
   * as gone, and a tag that couldn't be written as failed, never thrown,
   * so the rest still apply; and every tag asked stays on, written or not,
   * so a failed write never takes a hold off. Only `products/<slug>/env-*`
   * of a client this cell serves, in a turn of its own.
   */
  async envHold(args: EnvHoldArgs): Promise<CellTasks["env-hold"]["result"]> {
    this.servedClient(args.clientId);
    const slug = productSlug(args.product);
    const { asked, elsewhere } = envHoldAsked(args.images ?? [], slug, this.cfg.zotHost);
    const run = (this.envHoldTurn ?? Promise.resolve()).then(async () => {
      const done = { kept: 0, gone: [] as string[], elsewhere, failed: [] as string[], untagged: 0 };
      for (const a of asked) {
        const held = await this.holdEnvImage(a).catch((e: Error) => e);
        if (held === "kept") done.kept++;
        else if (held === "gone") done.gone.push(a.ref);
        else done.failed.push(`${a.ref}: ${held.message}`);
      }
      // Every pair asked stays, written or not: what no environment holds goes.
      done.untagged = await this.unholdEnvImages(slug, new Set(asked.map((a) => `${a.repo}:${a.tag}`)));
      if (done.kept || done.untagged) log(`held ${done.kept} of ${slug}'s environments' images, and took ${done.untagged} _held- tags off images none runs`);
      return done;
    });
    this.envHoldTurn = run.catch(() => undefined);
    return run;
  }

  /** One environment's image tagged as held, its manifest read by digest and its bytes checked: `gone` where Zot no longer has it. */
  private async holdEnvImage(a: EnvHeld): Promise<"kept" | "gone"> {
    const base = `https://${this.cfg.zotHost}/v2`;
    const got = await fetch(`${base}/${a.repo}/manifests/${a.digest}`, { headers: { ...this.zotAuth(), accept: MANIFEST_TYPES } });
    if (got.status === 404) return "gone";
    if (!got.ok) throw new Error(`reading it answered ${got.status}`);
    const body = Buffer.from(await got.arrayBuffer());
    if (`sha256:${createHash("sha256").update(body).digest("hex")}` !== a.digest) throw new Error("it answered other bytes");
    const put = await fetch(`${base}/${a.repo}/manifests/${a.tag}`, {
      method: "PUT",
      headers: { ...this.zotAuth(), "content-type": got.headers.get("content-type") ?? "application/vnd.oci.image.manifest.v1+json" },
      body: new Uint8Array(body),
    });
    if (!put.ok) throw new Error(`tagging it answered ${put.status}: ${(await put.text()).slice(0, 300)}`);
    return "kept";
  }

  /** Every `_held-` tag in a product's `env-*` repositories that `keep` (`<repository>:<tag>`) doesn't name, deleted by tag: how many. */
  private async unholdEnvImages(slug: string, keep: Set<string>): Promise<number> {
    let untagged = 0;
    for (const repo of await this.zotCatalog(`products/${slug}/env-`)) {
      for (const t of (await this.zotTags(repo)).filter((t) => HELD_TAG.test(t) && !keep.has(`${repo}:${t}`))) {
        const res = await fetch(`https://${this.cfg.zotHost}/v2/${repo}/manifests/${t}`, { method: "DELETE", headers: this.zotAuth() });
        if (!res.ok && res.status !== 404) throw new Error(`untagging ${repo}:${t} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
        if (res.ok) untagged++;
      }
    }
    return untagged;
  }

  /** The turn env-hold runs in, one at a time, so a later set of holds applies last (AFK-10882). */
  private envHoldTurn?: Promise<unknown>;

  /**
   * Every repository in the cell's Zot whose name starts `prefix`, following
   * the catalog's pages. At most {@link CATALOG_PAGES} pages are read, so a
   * `Link` header that loops can't hold env-hold's turn for ever; a catalog
   * longer than that throws rather than answering a part of it, so an untag
   * never runs on a list it read short.
   */
  async zotCatalog(prefix: string): Promise<string[]> {
    const out: string[] = [];
    let next: string | null = `/v2/_catalog?n=1000`;
    for (let page = 0; next; page++) {
      if (page === CATALOG_PAGES) throw new Error(`the cell's Zot's catalog ran past ${CATALOG_PAGES} pages of 1000 repositories`);
      const res: Response = await fetch(`https://${this.cfg.zotHost}${next}`, { headers: this.zotAuth() });
      if (!res.ok) throw new Error(`listing the cell's Zot's repositories answered ${res.status}`);
      out.push(...(((await res.json()) as { repositories?: string[] | null }).repositories ?? []).filter((r) => r.startsWith(prefix)));
      next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1] ?? null;
    }
    return out;
  }

  /** The turn a release's tags are moved or its manifests dropped in, one at a time (AFK-7309). */
  private zotTurn?: Promise<unknown>;

  /** Run `fn` once every keep and drop asked before it has ended, so a drop reads the tags a keep just moved. */
  inZotTurn<T>(fn: () => Promise<T>): Promise<T> {
    const run = (this.zotTurn ?? Promise.resolve()).then(fn, fn);
    this.zotTurn = run.catch(() => undefined);
    return run;
  }

  /**
   * Take superseded releases out of the cell's Zot (AFK-7309): each
   * artefact's manifest, by digest or by its build's own tag, deleted, and
   * then each blob it named, so the bytes go now rather than at Zot's GC,
   * an hour after they are no manifest's. A DELETE by digest takes every tag
   * on it, and an unchanged image keeps its digest from build to build, so
   * just before deleting, the agent reads every tag in the repository again,
   * the dropped builds' own tags apart (the one each pushed, and its
   * `_built-` one), and keeps whatever any of them
   * names, as it keeps what the hub names in `keep`, an index's manifests
   * with it. Zot refuses a blob another manifest still names (405), which
   * then stays. Only under `release/`, and in its turn with `release-keep`.
   */
  async releaseDrop(args: ReleaseDropArgs): Promise<CellTasks["release-drop"]["result"]> {
    const asked: { repo: string; digest: string | null; tag: string | null }[] = [];
    for (const a of args.artefacts ?? []) {
      const repo = this.releaseRepo(a.repository);
      const digest = a.digest ?? null;
      const tag = a.tag ?? null;
      if (digest !== null && !DIGEST.test(String(digest))) throw new Error(`${digest} is not a digest`);
      if (tag !== null && !/^[0-9a-f]{12}$/.test(String(tag))) throw new Error(`${tag} is not a release build's own tag`);
      if (digest === null && tag === null) throw new Error(`${repo}: drop names neither a digest nor a tag`);
      asked.push({ repo, digest, tag });
    }
    const keep: { repo: string; digest: string }[] = [];
    for (const k of args.keep ?? []) {
      if (!DIGEST.test(String(k.digest))) throw new Error(`${k.digest} is not a digest`);
      keep.push({ repo: this.releaseRepo(k.repository), digest: k.digest });
    }
    return this.inZotTurn(async () => {
      const done = { manifests: 0, blobs: 0, bytes: 0, kept: 0 };
      for (const repo of [...new Set(asked.map((a) => a.repo))]) {
        const mine = asked.filter((a) => a.repo === repo);
        // A dropped build's own tags: the one it pushed, and the `_built-` one it kept, which retention prunes past the newest only at its GC.
        const own = new Set(mine.flatMap((a) => (a.tag ? [a.tag, `_built-${a.tag}`] : [])));
        // What stays: every other tag's manifest as Zot holds it now, and the hub's keeps, each an index's manifests too.
        const held = new Set<string>();
        const hold = (m: ZotManifest | null) => {
          if (!m) return;
          held.add(m.digest);
          for (const c of m.manifests) held.add(c);
        };
        for (const t of await this.zotTags(repo)) if (!own.has(t) && !t.endsWith(".sig")) hold(await this.zotManifest(repo, t));
        for (const k of keep) if (k.repo === repo) hold(await this.zotManifest(repo, k.digest));
        for (const a of mine) {
          const top = await this.zotManifest(repo, a.digest ?? a.tag!);
          if (!top) continue;
          if (held.has(top.digest)) {
            done.kept++;
            continue;
          }
          const children = (await Promise.all(top.manifests.filter((c) => !held.has(c)).map((c) => this.zotManifest(repo, c)))).filter((m): m is ZotManifest => !!m);
          // The index first, then what it named; a manifest Zot refuses, such as one another index still names, stays with its blobs.
          const blobs = new Map<string, number>();
          for (const m of [top, ...children]) {
            const res = await fetch(`https://${this.cfg.zotHost}/v2/${repo}/manifests/${m.digest}`, { method: "DELETE", headers: this.zotAuth() });
            if (res.status >= 500) throw new Error(`deleting ${repo}@${m.digest.slice(0, 19)} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
            if (!res.ok && res.status !== 404) {
              done.kept++;
              if (m === top) break;
              continue;
            }
            if (res.ok) done.manifests++;
            for (const b of m.blobs) blobs.set(b.digest, b.size);
          }
          for (const [digest, size] of blobs) {
            const res = await fetch(`https://${this.cfg.zotHost}/v2/${repo}/blobs/${digest}`, { method: "DELETE", headers: this.zotAuth() });
            if (res.ok) {
              done.blobs++;
              done.bytes += size;
            } else if (res.status !== 404 && res.status !== 405) throw new Error(`deleting ${repo}'s blob ${digest.slice(0, 19)} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
          }
        }
      }
      log(`dropped ${done.manifests} release manifests and ${done.blobs} blobs (${(done.bytes / 2 ** 30).toFixed(1)} GB), keeping ${done.kept} a tag or the hub still names`);
      return done;
    });
  }

  /** A repository's tags in the cell's Zot; none where it has none. */
  async zotTags(repo: string): Promise<string[]> {
    const res = await fetch(`https://${this.cfg.zotHost}/v2/${repo}/tags/list`, { headers: this.zotAuth() });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`listing ${repo}'s tags answered ${res.status}`);
    return ((await res.json()) as { tags?: string[] | null }).tags ?? [];
  }

  /** A manifest in the cell's Zot by tag or digest: its digest, the manifests an index names, and the blobs an image names; null where Zot has none. */
  async zotManifest(repo: string, ref: string): Promise<ZotManifest | null> {
    const res = await fetch(`https://${this.cfg.zotHost}/v2/${repo}/manifests/${ref}`, { headers: { ...this.zotAuth(), accept: MANIFEST_TYPES } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`reading ${repo}:${ref.slice(0, 19)} answered ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    if (DIGEST.test(ref) && ref !== digest) throw new Error(`${repo}@${ref.slice(0, 19)} answered other bytes`);
    const m = JSON.parse(body.toString("utf8")) as { manifests?: { digest: string }[]; config?: { digest: string; size: number }; layers?: { digest: string; size: number }[] };
    return {
      digest,
      manifests: (m.manifests ?? []).map((c) => c.digest),
      blobs: [...(m.config ? [m.config] : []), ...(m.layers ?? [])].map((b) => ({ digest: b.digest, size: b.size })),
    };
  }

  /** A repository under `release/` in this cell's Zot, by its path there; throws for any other. */
  releaseRepo(repository: string): string {
    const prefix = `${this.cfg.zotHost}/release/`;
    const repo = String(repository).slice(this.cfg.zotHost.length + 1);
    if (!String(repository).startsWith(prefix) || !/^release\/[a-z0-9][a-z0-9._/-]{0,127}$/.test(repo) || repo.includes("..")) throw new Error(`${repository} is not a release repository in this cell's Zot`);
    return repo;
  }

  /** The cell's Zot's sign-in as its builder, as a header. */
  zotAuth(): Record<string, string> {
    const auths = (JSON.parse(readFileSync("/etc/zot-builder/config.json", "utf8")) as { auths?: Record<string, { auth?: string }> }).auths ?? {};
    const auth = auths[this.cfg.zotHost]?.auth;
    return auth ? { authorization: `Basic ${auth}` } : {};
  }

  /**
   * The cell's Zot as an upgrade reads the agent's image from it (AFK-4677):
   * a manifest, which Zot syncs from the hub through this agent on first
   * asking, so it waits as long as that takes, and whether a blob is held.
   */
  zotPull(): AgentImageZot {
    return {
      manifest: async (repository, reference) => {
        const res = await fetch(this.zotUrl(`${repository}/manifests/${reference}`), { headers: { ...this.zotAuth(), accept: MANIFEST_TYPES }, signal: AbortSignal.timeout(10 * 60_000) });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`reading ${repository}:${reference.slice(0, 19)} in the cell's Zot answered ${res.status}`);
        const body = Buffer.from(await res.arrayBuffer());
        if (body.length > 4 << 20) throw new Error(`${repository}:${reference.slice(0, 19)} in the cell's Zot is over 4 MiB`);
        return body;
      },
      held: async (repository, digest) => {
        const res = await fetch(this.zotUrl(`${repository}/blobs/${digest}`), { method: "HEAD", headers: this.zotAuth(), signal: AbortSignal.timeout(30_000) });
        if (res.status === 404) return false;
        if (!res.ok) throw new Error(`reading ${repository}@${digest.slice(0, 19)} in the cell's Zot answered ${res.status}`);
        return true;
      },
    };
  }

  /** A path of the cell's Zot's registry API. */
  zotUrl(path: string): string {
    return `https://${this.cfg.zotHost}/v2/${path}`;
  }

  /** A manifest or blob of the cell's Zot, signed in as its builder, with its type; throws where it isn't there. */
  async zotRead(path: string, accept?: string): Promise<{ body: Buffer; type: string }> {
    const res = await fetch(this.zotUrl(path), { headers: { ...this.zotAuth(), ...(accept ? { accept } : {}) }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`reading ${path} in the cell's Zot answered ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > 4 << 20) throw new Error(`${path} in the cell's Zot is over 4 MiB`);
    return { body, type: res.headers.get("content-type") ?? "" };
  }

  /** Whether the cell's Zot holds an image it names by digest (AFK-5239). */
  async zotHolds(image: string): Promise<boolean> {
    const at = image.indexOf("@");
    const res = await fetch(this.zotUrl(`${image.slice(this.cfg.zotHost.length + 1, at)}/manifests/${image.slice(at + 1)}`), { method: "HEAD", headers: { ...this.zotAuth(), accept: MANIFEST_TYPES }, signal: AbortSignal.timeout(8_000) });
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`reading ${image} answered ${res.status}`);
    return true;
  }

  /** Put a manifest in a repository of the cell's Zot, at a tag or its digest. */
  async zotPutManifest(repo: string, reference: string, body: Buffer, type: string): Promise<void> {
    const res = await fetch(this.zotUrl(`${repo}/manifests/${reference}`), { method: "PUT", headers: { ...this.zotAuth(), "content-type": type }, body: new Uint8Array(body) });
    if (!res.ok) throw new Error(`putting ${repo}:${reference.slice(0, 19)} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }

  /**
   * Make a blob of another repository of the cell's Zot one of `repo`'s too
   * (AFK-5239): mounted, which costs the Zot nothing, or else streamed across.
   */
  async zotMount(repo: string, from: string, digest: string): Promise<void> {
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${digest} is not a digest`);
    const head = await fetch(this.zotUrl(`${repo}/blobs/${digest}`), { method: "HEAD", headers: this.zotAuth() });
    if (head.ok) return;
    const mount = await fetch(this.zotUrl(`${repo}/blobs/uploads/?mount=${encodeURIComponent(digest)}&from=${encodeURIComponent(from)}`), { method: "POST", headers: this.zotAuth() });
    if (mount.status === 201) return;
    const location = mount.headers.get("location");
    if (mount.status !== 202 || !location) throw new Error(`mounting ${digest.slice(0, 19)} from ${from} into ${repo} answered ${mount.status}`);
    const got = await fetch(this.zotUrl(`${from}/blobs/${digest}`), { headers: this.zotAuth() });
    if (!got.ok || !got.body) throw new Error(`reading ${from}@${digest.slice(0, 19)} answered ${got.status}`);
    const url = new URL(location, this.zotUrl(""));
    url.searchParams.set("digest", digest);
    const length = got.headers.get("content-length");
    const status = await zotPutStream(url, { ...this.zotAuth(), "content-type": "application/octet-stream", ...(length ? { "content-length": length } : {}) }, Readable.fromWeb(got.body as import("node:stream/web").ReadableStream<Uint8Array>));
    if (status !== 201) throw new Error(`copying ${digest.slice(0, 19)} from ${from} into ${repo} answered ${status}`);
  }

  /** Push a file on the agent's disk as a blob of `repo` (AFK-5239), streamed, where it isn't there already: its digest and size. */
  async zotPushFile(repo: string, file: string): Promise<{ digest: string; size: number }> {
    const size = statSync(file).size;
    const hash = createHash("sha256");
    for await (const c of createReadStream(file)) hash.update(c as Buffer);
    const digest = `sha256:${hash.digest("hex")}`;
    const head = await fetch(this.zotUrl(`${repo}/blobs/${digest}`), { method: "HEAD", headers: this.zotAuth() });
    if (head.ok) return { digest, size };
    const start = await fetch(this.zotUrl(`${repo}/blobs/uploads/`), { method: "POST", headers: this.zotAuth() });
    const location = start.headers.get("location");
    if (start.status !== 202 || !location) throw new Error(`starting an upload to ${repo} answered ${start.status}`);
    const url = new URL(location, this.zotUrl(""));
    url.searchParams.set("digest", digest);
    const status = await zotPutStream(url, { ...this.zotAuth(), "content-type": "application/octet-stream", "content-length": String(size) }, createReadStream(file));
    if (status !== 201) throw new Error(`uploading ${digest.slice(0, 19)} to ${repo} answered ${status}`);
    return { digest, size };
  }

  /** A release image's index with the cell's Zot host cleared from its attestations ({@link clearAttestationHost}), saying the subjects it gives ({@link attestationsLine}). */
  async releaseHostCleared(b: ImagesBuild, name: string, digest: string): Promise<string> {
    const repo = `release/${name}`;
    const store: AttestationStore = {
      manifest: (d) => this.zotRead(`${repo}/manifests/${d}`, MANIFEST_TYPES),
      blob: async (d) => {
        const res = await fetch(this.zotUrl(`${repo}/blobs/${d}`), { headers: this.zotAuth(), signal: AbortSignal.timeout(10 * 60_000) });
        if (!res.ok || !res.body) throw new Error(`reading ${repo}@${d.slice(0, 19)} in the cell's Zot answered ${res.status}`);
        return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>);
      },
      putBlob: (d, size, body) => this.zotPushStream(repo, d, size, body),
      putManifest: (reference, body, type) => this.zotPutManifest(repo, reference, body, type),
    };
    const cleared = await clearAttestationHost(store, digest, b.tag, this.cfg.zotHost);
    b.out.push(attestationsLine(name, digest, cleared));
    return cleared.digest;
  }

  /** Push a blob streamed to the agent to `repo` (AFK-12631), piped as the Zot takes it, where it isn't there already. */
  async zotPushStream(repo: string, digest: string, size: number, body: Readable): Promise<void> {
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${digest} is not a digest`);
    const head = await fetch(this.zotUrl(`${repo}/blobs/${digest}`), { method: "HEAD", headers: this.zotAuth() });
    if (head.ok) {
      body.destroy();
      return;
    }
    const start = await fetch(this.zotUrl(`${repo}/blobs/uploads/`), { method: "POST", headers: this.zotAuth() });
    const location = start.headers.get("location");
    if (start.status !== 202 || !location) throw new Error(`starting an upload to ${repo} answered ${start.status}`);
    const url = new URL(location, this.zotUrl(""));
    url.searchParams.set("digest", digest);
    const status = await zotPutStream(url, { ...this.zotAuth(), "content-type": "application/octet-stream", "content-length": String(size) }, body);
    if (status !== 201) throw new Error(`uploading ${digest.slice(0, 19)} to ${repo} answered ${status}`);
  }

  /** Push one blob to a repository of the cell's Zot, where it isn't there already. */
  async zotBlob(repo: string, blob: Buffer): Promise<void> {
    const digest = `sha256:${createHash("sha256").update(blob).digest("hex")}`;
    const head = await fetch(this.zotUrl(`${repo}/blobs/${digest}`), { method: "HEAD", headers: this.zotAuth() });
    if (head.ok) return;
    const start = await fetch(this.zotUrl(`${repo}/blobs/uploads/`), { method: "POST", headers: this.zotAuth() });
    const location = start.headers.get("location");
    if (start.status !== 202 || !location) throw new Error(`starting an upload to ${repo} answered ${start.status}`);
    const url = new URL(location, this.zotUrl(""));
    url.searchParams.set("digest", digest);
    const put = await fetch(url, { method: "PUT", headers: { ...this.zotAuth(), "content-type": "application/octet-stream" }, body: new Uint8Array(blob) });
    if (put.status !== 201) throw new Error(`uploading ${digest} to ${repo} answered ${put.status}`);
  }

  /** The digest a tag names in the cell's Zot, signed in as its builder; null where it names nothing. */
  async zotDigest(repository: string, tag: string): Promise<string | null> {
    const auths = (JSON.parse(readFileSync("/etc/zot-builder/config.json", "utf8")) as { auths?: Record<string, { auth?: string }> }).auths ?? {};
    const auth = auths[this.cfg.zotHost]?.auth;
    const res = await fetch(`https://${this.cfg.zotHost}/v2/${repository}/manifests/${tag}`, {
      method: "HEAD",
      headers: {
        ...(auth ? { authorization: `Basic ${auth}` } : {}),
        accept: MANIFEST_TYPES,
      },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`reading ${repository}:${tag} in the cell's Zot answered ${res.status}`);
    return res.headers.get("docker-content-digest");
  }

  /**
   * Whether the fence renders the environment API role (AFK-15220), as it
   * does under `network.webhookFromNode`: read at each install, so a cell
   * release that upgrades ahead of its fence writes what it wrote before.
   */
  async apiEntity(): Promise<boolean> {
    return !!(await this.kube.get(`/apis/rbac.authorization.k8s.io/v1/clusterroles/${this.cfg.environments!.apiRole}`).catch(() => null));
  }

  /** Whether the fence admits an environment's own NetworkPolicies (AFK-1570): read off its deployer role at each install. */
  async ownPolicies(): Promise<boolean> {
    const role = await this.kube.get(`/apis/rbac.authorization.k8s.io/v1/clusterroles/${this.cfg.environments!.deployerRole}`).catch(() => null);
    return ownPoliciesOf(role);
  }

  /**
   * Make the environment's namespace and what it holds, and its client's
   * secret-store identity there; for a Do's own, behind the gateway, its way
   * out, `afk-egress`, with the token its hub sent (AFK-1562). Its way out
   * ({@link wayOut}) is decided, and any refusal made, before it is called.
   */
  async ensureEnvironment(client: CellClient, slug: string, env: string, way: WayOut, opts: { virtual?: boolean } = {}): Promise<string> {
    const ns = environmentNamespace(this.cfg, slug, env);
    const ownPolicies = await this.ownPolicies();
    // Off the cluster's DNS only once the fence points its pods at the cell's resolver (AFK-1622).
    const resolver = way.fenced && (await this.environmentDnsByFence());
    const apiEntity = await this.apiEntity();
    const manifests = environmentManifests(this.cfg, client, slug, env, { fenced: way.fenced, virtual: opts.virtual, ownPolicies, resolver, apiEntity, pull: this.pulls.get(client.id) ?? null });
    // Past its own RoleBinding, a write refused with a 403 is retried until the binding counts or the bound runs out (AFK-4543).
    let boundAt = 0;
    for (const m of manifests) {
      for (;;) {
        try {
          await this.kube.apply(m.path, m.body);
          break;
        } catch (e) {
          const refused = boundAt > 0 && /: 403\b/.test((e as Error).message);
          if (!refused) throw e;
          if (Date.now() - boundAt >= this.bindingWaitMs) throw new Error(`${(e as Error).message} (still refused ${Math.round(this.bindingWaitMs / 1000)} s after the agent's own RoleBinding in ${ns})`);
          await sleep(this.bindingPollMs);
        }
      }
      if (bindsAgent(m.path, ns)) boundAt = Date.now();
    }
    if (way.fenced && way.gateway) {
      // A policy left from before it was fenced, or from when it ran without a virtual cluster, goes.
      if (!opts.virtual) await this.dropVirtualPolicies(ns, apiEntity);
      const labels = { [CELL_LABEL]: this.cfg.cell, [CLIENT_LABEL]: client.id };
      const address = (await this.kube.get(this.nsPath("service", "afk-gateway")).catch(() => null))?.spec?.clusterIP;
      const own = `${environmentHostLabel(slug, env)}.${this.cfg.environments!.domain}`;
      const secret = egressSecret(this.cfg, ns, labels, way.gateway, own, this.gatewayCa, typeof address === "string" && /^[0-9a-f.:]+$/i.test(address) ? address : null);
      await this.kube.apply(secret.path, secret.body);
      // Its pods from before the fence held its DNS have none now: their controllers remake them on the resolver.
      const envResolver = resolver ? await this.environmentResolver() : null;
      if (envResolver) {
        for (const name of podsOffResolver(await this.kube.list(`/api/v1/namespaces/${ns}/pods`), ns, envResolver)) {
          await this.kube.remove(`/api/v1/namespaces/${ns}/pods/${name}`).catch(() => {});
          log(`${ns}: remade pod ${name} on the cell's resolver`);
        }
      }
    }
    if (this.cfg.openbao) await this.writeJwt(client, ns, { clientId: client.id, purpose: "eso", product: slug, environment: env });
    return ns;
  }

  /**
   * A virtual cluster's way to the cluster's API, where the environment has
   * none now: its NetworkPolicy, and where the fence renders the environment
   * API role (AFK-15220), its CiliumNetworkPolicy while the binding that
   * grants it stands, then the binding.
   */
  async dropVirtualPolicies(ns: string, apiEntity: boolean): Promise<void> {
    await this.kube.remove(`/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${VCLUSTER_API_POLICY}`).catch(() => {});
    if (!apiEntity) return;
    await this.kube.remove(`/apis/cilium.io/v2/namespaces/${ns}/ciliumnetworkpolicies/${VCLUSTER_API_POLICY}`).catch(() => {});
    await this.kube.remove(`/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings/${VCLUSTER_API_BINDING}`).catch(() => {});
  }

  /**
   * Has External Secrets validate a SecretStore again where it doesn't read
   * Ready (AFK-2841): it validates one only when the object changes, so a
   * store that failed once (a lapsed JWT, OpenBao sealed, the door down)
   * stayed invalid after its fresh JWT was written. A changed annotation is
   * the change. Whether it annotated; nothing where the store is absent.
   */
  async revalidateStore(path: string): Promise<boolean> {
    const store = await this.kube.get(path);
    if (!store) return false;
    const ready = ((store.status?.conditions ?? []) as { type?: string; status?: string; reason?: string }[]).find((c) => c.type === "Ready");
    if (ready?.status === "True") return false;
    await this.kube.patch(path, { metadata: { annotations: { [FORCE_SYNC]: String(Date.now()) } } });
    log(`${store.metadata?.namespace ?? ""}/${store.metadata?.name ?? ""}: its secret store read ${ready?.reason ?? "not Ready"}: asked External Secrets to validate it again`);
    return true;
  }

  /** A JWT for the hub's OpenBao, as the namespace's Secret `openbao-jwt`. */
  async writeJwt(c: CellClient, ns: string, ask: CellOpenBaoJwtAsk & { purpose: "eso" | "delivery" }): Promise<void> {
    const { jwt } = await this.call(this.cfg.machines, "/api/cells/agent/openbao-jwt", ask);
    await this.kube.apply(`/api/v1/namespaces/${ns}/secrets/openbao-jwt`, {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: "openbao-jwt", namespace: ns, labels: { [CELL_LABEL]: this.cfg.cell, [CLIENT_LABEL]: c.id } },
      type: "Opaque",
      data: { jwt: Buffer.from(jwt).toString("base64") },
    });
  }

  /** A kubeconfig, in `dir`, as the environment's deployer: an hour's token, bound to the cell's deployer role there. */
  async deployerKubeconfig(ns: string, dir: string): Promise<string> {
    const r = await this.kube.create(`/api/v1/namespaces/${ns}/serviceaccounts/${DEPLOYER}/token`, {
      apiVersion: "authentication.k8s.io/v1",
      kind: "TokenRequest",
      spec: { expirationSeconds: 3600 },
    });
    const token = String(r.status?.token ?? "");
    if (!token) throw new Error("the cluster gave the deployer no token");
    const host = process.env.KUBERNETES_SERVICE_HOST ?? "kubernetes.default.svc";
    const port = process.env.KUBERNETES_SERVICE_PORT ?? "443";
    return writeKubeconfig(dir, "host", `https://${host.includes(":") ? `[${host}]` : host}:${port}`, { "certificate-authority": `${SA}/ca.crt` }, { token });
  }

  /**
   * Where an environment's chart goes: the host namespace, as its deployer;
   * or, for `cluster: virtual`, a virtual cluster installed there (by the
   * deployer, with the fence's vcluster role bound for its syncer), as that
   * cluster's own admin.
   */
  async environmentTarget(ns: string, virtual: boolean, dir: string, log: string[], egress = false, throwaway = false): Promise<string> {
    const host = await this.deployerKubeconfig(ns, dir);
    if (!virtual) return host;
    const binding = vclusterBinding(this.cfg, ns);
    await this.kube.apply(binding.path, binding.body);
    const values = path.join(dir, "vcluster-values.json");
    // A Do's throwaway environment's store goes on the node (AFK-8179), unless its syncer already keeps one on a claim: changing it would lose the cluster.
    // Read by the claim, which the client role reads, never the StatefulSet, which it doesn't (AFK-8268); any refusal throws rather than reading as none.
    const onNode = throwaway && !(await this.kube.get(`/api/v1/namespaces/${ns}/persistentvolumeclaims/${VCLUSTER_CLAIM}`));
    writeFileSync(values, JSON.stringify(vclusterValues(this.cfg, ns, { ownPolicies: await this.ownPolicies(), egress, throwaway: onNode })), { mode: 0o600 });
    const e = this.cfg.environments!;
    log.push("▶ its virtual cluster");
    log.push(
      await this.helmUpgrade("host", ns, "vcluster", [
        ...(await this.vclusterChart(dir)),
        "--namespace", ns, "-f", values, "--wait", "--timeout", "10m",
      ], { env: { KUBECONFIG: host }, timeoutMs: 12 * 60_000 }, log),
    );
    // Helm's wait ends once its pod is ready, which can be before it has
    // written its kubeconfig, and before its API answers: wait for both.
    let config = "";
    for (const until = Date.now() + 3 * 60_000; !config; ) {
      const secret = await this.kube.get(`/api/v1/namespaces/${ns}/secrets/vc-vcluster`);
      config = secret?.data?.config ? Buffer.from(secret.data.config, "base64").toString("utf8") : "";
      if (config) break;
      if (Date.now() > until) throw new Error("the virtual cluster wrote no kubeconfig in 3 minutes");
      await sleep(5_000);
    }
    const file = path.join(dir, "kubeconfig-virtual");
    // Its kubeconfig names the syncer's own loopback: the agent reaches it by
    // its Service, as `vcluster.<namespace>`, a name its certificate carries
    // (`.svc` is not one).
    writeFileSync(file, config.replace(/server: https:\/\/[^\s]+/g, `server: https://vcluster.${ns}:443`), { mode: 0o600 });
    const y = await sh(this.kubectl, ["create", "namespace", ns, "--dry-run=client", "-o", "yaml"], { env: { KUBECONFIG: file } });
    for (const until = Date.now() + 3 * 60_000; ; ) {
      try {
        await sh(this.kubectl, ["apply", "-f", "-"], { env: { KUBECONFIG: file }, input: y, timeoutMs: 30_000 });
        break;
      } catch (e) {
        if (Date.now() > until) throw e;
        await sleep(5_000);
      }
    }
    return file;
  }

  /**
   * The vcluster chart, as `helm upgrade` takes it: by its repo, fetched by
   * that upgrade, where the cell sets no proxy and no upstream CA; otherwise
   * pulled first into `dir` with the installation's proxy and CA
   * ({@link upstreamFetchEnv}, AFK-11106), and installed from the archive, so
   * the upgrade's own calls to the kube API never meet the proxy.
   */
  async vclusterChart(dir: string): Promise<string[]> {
    const { repo, version } = this.cfg.environments!.vcluster;
    const env = upstreamFetchEnv(this.cfg.gatewayUpstream, this.buildctlCaFile());
    if (Object.keys(env).length === 0) return ["vcluster", "--repo", repo, "--version", version];
    const into = path.join(dir, "vcluster-chart");
    rmSync(into, { recursive: true, force: true });
    mkdirSync(into, { recursive: true });
    await sh(this.helm, ["pull", "vcluster", "--repo", repo, "--version", version, "--destination", into], { env, timeoutMs: 5 * 60_000 });
    const archive = readdirSync(into).find((f) => f.endsWith(".tgz"));
    if (!archive) throw new Error(`helm pull left no vcluster ${version} archive`);
    return [path.join(into, archive)];
  }

  /**
   * `helm upgrade --install` of an environment's release (AFK-6145), its lock
   * cleared first where a helm run that ended unfinished left one: an agent
   * replaced mid-deploy, or helm killed at its timeout, leaves the newest
   * revision pending, and helm then refuses every upgrade with "another
   * operation (install/upgrade/rollback) is in progress". Where no run of
   * this agent's is under way on the release, that pending revision's Secret
   * goes, so the upgrade starts from the last deployed revision, or adopts
   * what an unfinished install made. One under way is left alone. `where`
   * tells the host cluster from the environment's virtual one.
   */
  async helmUpgrade(where: "host" | "virtual", ns: string, release: string, args: string[], opts: { env: Record<string, string>; timeoutMs: number }, log: string[]): Promise<string> {
    const key = `${where}/${ns}/${release}`;
    // Taken before the first await. Only the call that finds the release free
    // reads its lock, and every call runs helm only once that read is done,
    // so no call clears a revision a run of this agent's has just written.
    const held = this.helmRuns.get(key);
    const run = held ?? { count: 0, cleared: this.clearEndedRun(ns, release, opts.env, log) };
    run.count++;
    if (!held) this.helmRuns.set(key, run);
    try {
      if (held) await run.cleared.catch(() => {});
      else await run.cleared;
      return await sh(this.helm, ["upgrade", "--install", release, ...args], opts);
    } finally {
      if (--run.count === 0) this.helmRuns.delete(key);
    }
  }

  /** Delete a release's newest revision where it reads pending: what a helm run that ended unfinished left (AFK-6145). */
  async clearEndedRun(ns: string, release: string, env: Record<string, string>, log: string[]): Promise<void> {
    const listed = await sh(this.kubectl, ["-n", ns, "get", "secrets", "-l", `owner=helm,name=${release}`, "-o", "json"], { env, timeoutMs: 60_000, stdoutOnly: true });
    const pending = pendingRevision(JSON.parse(listed || "{}").items ?? []);
    if (!pending) return;
    await sh(this.kubectl, ["-n", ns, "delete", "secret", pending.name, "--ignore-not-found"], { env, timeoutMs: 60_000 });
    log.push(`cleared ${release}'s revision ${pending.version}, left ${pending.status} by a helm run that ended unfinished`);
  }

  /**
   * Delete, once, each virtual pod whose host pod still holds its token in an
   * annotation, made by a syncer before `useSecretsForSATokens` (AFK-4156),
   * and wait until each one's controller has a Ready replacement. A pod no
   * controller would remake is left, and named; one that has finished goes.
   */
  async sweepTokens(ns: string, kc: string, log: string[]): Promise<void> {
    const held = tokensHeld(await this.kube.list(`/api/v1/namespaces/${ns}/pods`));
    if (!held.length) return;
    const as = { env: { KUBECONFIG: kc }, timeoutMs: 60_000 };
    const podsIn = async (namespace: string) => JSON.parse(await sh("/tools/kubectl", ["-n", namespace, "get", "pods", "-o", "json"], as)).items as Record<string, any>[];
    log.push("▶ replacing the pods whose tokens were in annotations");
    const want = new Map<string, { namespace: string; live: number }>();
    const gone: { namespace: string; uid: string }[] = [];
    for (const h of held) {
      const r = await sh("/tools/kubectl", ["-n", h.namespace, "get", "pod", h.name, "-o", "json", "--ignore-not-found"], as);
      const pod = r.trim() ? JSON.parse(r) : null;
      const action = tokenSweepAction(pod);
      if (action === "gone") continue;
      if (action === "leave") {
        log.push(`left pod ${h.namespace}/${h.name}: its token is in an annotation on ${h.host}, and no controller would remake it`);
        continue;
      }
      if (action === "replace") {
        const owner = pod.metadata.ownerReferences.find((o: { controller?: boolean }) => o.controller).uid as string;
        // Only as many Ready pods as the controller runs now: one it has
        // scaled away from wants none back.
        const live = podsByController(await podsIn(h.namespace)).get(owner)?.live ?? 0;
        if (!want.has(owner) && live) want.set(owner, { namespace: h.namespace, live });
      }
      await sh("/tools/kubectl", ["-n", h.namespace, "delete", "pod", h.name, "--wait=false"], as);
      gone.push({ namespace: h.namespace, uid: pod.metadata.uid });
      log.push(`deleted pod ${h.namespace}/${h.name}: its token was in an annotation on ${h.host}`);
    }
    for (const until = Date.now() + 10 * 60_000; ; ) {
      const namespaces = [...new Set([...gone.map((g) => g.namespace), ...[...want.values()].map((w) => w.namespace)])];
      const pods = (await Promise.all(namespaces.map(podsIn))).flat();
      const counts = podsByController(pods);
      const uids = new Set(pods.map((p) => p.metadata?.uid));
      if (gone.every((g) => !uids.has(g.uid)) && [...want].every(([uid, w]) => (counts.get(uid)?.ready ?? 0) >= w.live)) break;
      if (Date.now() > until) throw new Error("the pods deleted for their annotated tokens weren't replaced in 10 minutes");
      await sleep(5_000);
    }
  }

  /**
   * Install an environment: its namespace (and virtual cluster) made, the
   * product's chart or its filled manifests installed as the deployer, every
   * workload rolled out, and its health path answering at its own URL,
   * through the cell's ingress, as anyone reaches it.
   */
  async envInstall(args: EnvInstallArgs): Promise<CellTasks["env-install"]["result"]> {
    const client = this.servedClient(args.clientId);
    const slug = productSlug(args.product);
    const env = environmentName(args.env);
    const way = wayOut(this.cfg, "env-install", args, client);
    const dir = mkdtempSync(path.join(tmpdir(), "afk-env-install-"));
    const log: string[] = [];
    // A start-up pass leaves this namespace alone from here, and one writing it now finishes first (AFK-8165).
    const installing = environmentNamespace(this.cfg, slug, env);
    this.envInstalls.set(installing, (this.envInstalls.get(installing) ?? 0) + 1);
    try {
      await this.envPasses.get(installing);
      log.push(`▶ preparing ${installing}`);
      const ns = await this.ensureEnvironment(client, slug, env, way, { virtual: !!args.virtual });
      const kc = await this.environmentTarget(ns, !!args.virtual, dir, log, way.fenced, env.startsWith("do-"));
      // The chart's wait is the declaration's (AFK-7861), since a copy of afk seeds its board inside it.
      const wait = installWaitOf(args);
      const as = { env: { KUBECONFIG: kc }, timeoutMs: (wait + 10) * 60_000 };
      await this.envInstallWorkloads({ args, ns, env, dir, log, as, wait });
      if (args.virtual) await this.sweepTokens(ns, kc, log);
      await envRollOut(ns, as, log);
      if (args.health) await this.envHealthAnswers(slug, env, args.health, log);
      return { output: tailOf(log.join("\n")) };
    } catch (e) {
      throw new Error(`${tailOf(log.join("\n"), 6000)}\n${(e as Error).message}`);
    } finally {
      this.envInstallDone(installing);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** An environment's install let go, so a start-up pass may write its namespace again once no other install holds it (AFK-8165). */
  private envInstallDone(installing: string): void {
    const left = (this.envInstalls.get(installing) ?? 1) - 1;
    if (left > 0) this.envInstalls.set(installing, left);
    else this.envInstalls.delete(installing);
  }

  /** The product's chart installed, or its filled manifests applied, into an environment's namespace as the deployer. */
  private async envInstallWorkloads(at: EnvInstallAt): Promise<void> {
    if (at.args.chart) await this.envInstallChart(at, at.args.chart);
    else if (at.args.manifests) await envApplyManifests(at.ns, at.args.manifests, at.as, at.log);
    else throw new Error("the hub named neither a chart nor manifests");
  }

  /** The product's chart, from its tree, installed with its values and sets, waiting the declaration's wait. */
  private async envInstallChart(at: EnvInstallAt, chart: NonNullable<EnvInstallArgs["chart"]>): Promise<void> {
    const src = path.join(at.dir, "src");
    mkdirSync(src);
    await this.unpackTree(at.args.tree, src);
    const inside = (p: string) => {
      const full = path.resolve(src, p);
      if (full !== src && !full.startsWith(src + path.sep)) throw new Error(`${p} is outside the tree`);
      return full;
    };
    at.log.push(`▶ installing ${chart.path}`);
    try {
      at.log.push(
        await this.helmUpgrade(at.args.virtual ? "virtual" : "host", at.ns, at.env.startsWith("do-") ? "do" : at.env, [
          inside(chart.path),
          "--namespace", at.ns,
          ...chart.values.flatMap((v) => ["-f", inside(v)]),
          ...chart.set.flatMap((kv) => ["--set", kv]),
          "--wait", "--timeout", `${at.wait}m`,
        ], at.as, at.log),
      );
    } catch (e) {
      // Helm names a failed hook, not why it failed: say what its pods said (AFK-5995).
      const lines = await failedPodsSaid("/tools/kubectl", at.ns, at.as.env);
      if (lines.length) at.log.push("▶ its failed pods", ...lines);
      throw e;
    }
  }

  /** An environment's health path answering at its own URL, through the cell's ingress, as anyone reaches it. */
  private async envHealthAnswers(slug: string, env: string, health: string, log: string[]): Promise<void> {
    const url = `https://${environmentHostLabel(slug, env)}.${this.cfg.environments!.domain}${health.startsWith("/") ? health : `/${health}`}`;
    log.push(`▶ waiting for ${url}`);
    const status = await answers(url, 3 * 60_000);
    if (status === null) throw new Error(`${url} didn't answer within 3 minutes`);
    log.push(`${health} answered ${status}`);
  }

  /** Restart, stop, read, list or remove an environment, as its deployer (or in its virtual cluster). */
  async envAct(action: Exclude<CellAction & `env-${string}`, "env-build" | "env-install">, args: EnvActArgs): Promise<Record<string, unknown>> {
    this.servedClient(args.clientId);
    const slug = productSlug(args.product);
    const env = environmentName(args.env);
    const ns = environmentNamespace(this.cfg, slug, env);
    if (action === "env-remove") {
      await this.kube.remove(`/api/v1/namespaces/${ns}`);
      await this.kube.remove(vclusterBinding(this.cfg, ns).path).catch(() => {});
      log(`removed environment ${ns}`);
      return { removed: ns };
    }
    if (!(await this.kube.get(`/api/v1/namespaces/${ns}`))) return action === "env-status" ? { services: [] } : action === "env-report" ? { report: null } : { missing: ns };
    if (action === "env-logs") return this.envLogs(ns, args);
    const dir = mkdtempSync(path.join(tmpdir(), "afk-env-act-"));
    try {
      let kc = await this.deployerKubeconfig(ns, dir);
      if (args.virtual) {
        const secret = await this.kube.get(`/api/v1/namespaces/${ns}/secrets/vc-vcluster`);
        const config = secret?.data?.config ? Buffer.from(secret.data.config, "base64").toString("utf8") : "";
        if (config) {
          kc = path.join(dir, "kubeconfig-virtual");
          writeFileSync(kc, config.replace(/server: https:\/\/[^\s]+/g, `server: https://vcluster.${ns}:443`), { mode: 0o600 });
        }
      }
      const as = { env: { KUBECONFIG: kc }, timeoutMs: 60_000 };
      if (action === "env-restart") return { output: await sh("/tools/kubectl", ["-n", ns, "rollout", "restart", "deployments,statefulsets"], as) };
      if (action === "env-stop") return { output: await sh("/tools/kubectl", ["-n", ns, "scale", "deployments,statefulsets", "--all", "--replicas=0"], as).catch((e) => (e as Error).message) };
      if (action === "env-report") {
        // What the environment says of itself (AFK-1368): its ConfigMap's data, each value a string, or null where it has written none.
        const r = await sh("/tools/kubectl", ["-n", ns, "get", "configmap", ENVIRONMENT_REPORT, "-o", "json", "--ignore-not-found"], as);
        return { report: readEnvironmentReport(r.trim() ? JSON.parse(r) : null) };
      }
      if (action === "env-status") {
        const items = JSON.parse(await sh("/tools/kubectl", ["-n", ns, "get", "deployments,statefulsets", "-o", "json"], as)).items as any[];
        // Each pod that can't come up by itself (AFK-4808), which the hub takes the environment down for past its bound.
        const pods = JSON.parse(await sh("/tools/kubectl", ["-n", ns, "get", "pods", "-o", "json"], as)).items as any[];
        return {
          services: items.map((i) => ({
            name: i.metadata?.labels?.["app.kubernetes.io/component"] ?? i.metadata?.labels?.["app.kubernetes.io/name"] ?? i.metadata.name,
            ready: i.status?.readyReplicas ?? 0,
            desired: i.spec?.replicas ?? 0,
          })),
          trouble: pods.map(environmentTrouble).filter(Boolean),
        };
      }
      throw new Error(`no such task: ${action}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Its pods' logs, for the Do or Verify the hub found holds it
   * (`read_copy_log`, AFK-13434): each container of each pod in the
   * namespace computed here, or of those whose name holds `pod`, read as
   * this agent's own account since `sinceSeconds` ago, at most `tailLines`
   * of its newest and `ENV_LOG_BYTES` of it, each line led by its timestamp
   * and `<pod>/<container>`, by the name the pod has inside a virtual
   * cluster where it runs in one. Nothing is filtered by its text here: the
   * hub redacts every line before any text filter (AFK-4102's terms).
   */
  async envLogs(ns: string, args: EnvActArgs): Promise<EnvLogsResult> {
    // The hub always names both, within read_copy_log's window of a day and read_cell's SCAN_LINES, which the env-logs
    // test runs here unclamped; the bounds and defaults are cellRead's, so a log read here is held as read_cell's is.
    const sinceSeconds = Math.min(Math.max(Math.round(Number(args.sinceSeconds) || 3600), 60), 24 * 3600);
    const tailLines = Math.min(Math.max(Math.round(Number(args.tailLines) || 2000), 1), CELL_READ_LINES);
    const want = typeof args.pod === "string" ? args.pod : "";
    const read: EnvPodLogs = { lines: [], scanFull: [], errors: [] };
    for (const p of await this.kube.list(`/api/v1/namespaces/${ns}/pods`)) {
      if (envPodName(p).includes(want)) await this.envPodLogs(ns, p, { sinceSeconds, tailLines }, read);
    }
    const { kept, cut } = newestLogLines(read.lines);
    return { logs: true, lines: kept, cut, scanFull: read.scanFull, errors: read.errors };
  }

  /** Each container's log of one of an environment's pods, into `read`, for `envLogs`. */
  private async envPodLogs(ns: string, p: Record<string, any>, window: { sinceSeconds: number; tailLines: number }, read: EnvPodLogs): Promise<void> {
    const name = envPodName(p);
    for (const c of [...(p.spec?.initContainers ?? []), ...(p.spec?.containers ?? [])].map((c: Record<string, any>) => String(c?.name ?? "")).filter(Boolean)) {
      const where = `${name}/${c}`;
      const q = new URLSearchParams({ container: c, sinceSeconds: String(window.sinceSeconds), tailLines: String(window.tailLines), timestamps: "true", limitBytes: String(ENV_LOG_BYTES) });
      try {
        const lines = logLinesOf(await this.kube.text(`/api/v1/namespaces/${ns}/pods/${encodeURIComponent(String(p.metadata?.name))}/log?${q}`), where);
        if (lines.length >= window.tailLines) read.scanFull.push(where);
        read.lines.push(...lines);
      } catch (e) {
        read.errors.push({ where, error: (e as Error).message.slice(0, 500) });
      }
    }
  }

  /**
   * One command in a workload of an environment (AFK-4977), for the Do or
   * Verify the hub found holds it: `kubectl exec` as its deployer (or in its
   * virtual cluster), in the namespace computed here, so the hub can't point
   * it at another's. The command's own exit code is kept apart from
   * kubectl's: kubectl ends a command that exited non-zero with `command
   * terminated with exit code N`, and anything else it ends on is its own.
   */
  async envExec(args: EnvExecArgs): Promise<EnvExecResult> {
    this.servedClient(args.clientId);
    const slug = productSlug(args.product);
    const env = environmentName(args.env);
    const ns = environmentNamespace(this.cfg, slug, env);
    if (!EXEC_WORKLOAD.test(String(args.workload))) throw new Error(`not a workload: ${String(args.workload).slice(0, 80)}`);
    if (args.container != null && !EXEC_CONTAINER.test(String(args.container))) throw new Error(`not a container: ${String(args.container).slice(0, 80)}`);
    if (!Array.isArray(args.command) || args.command.length === 0 || !args.command.every((a) => typeof a === "string")) throw new Error("the command is an argv of strings");
    if (!(await this.kube.get(`/api/v1/namespaces/${ns}`))) return { exitCode: null, output: "", cut: false, error: `${ns} is not there` };
    const dir = mkdtempSync(path.join(tmpdir(), "afk-env-exec-"));
    try {
      const kc = await this.environmentKubeconfig(ns, !!args.virtual, dir);
      const limitMs = Math.max(1_000, Math.min(Number(args.limitMs) || EXEC_LIMIT_MS, EXEC_LIMIT_MS));
      const argv = ["-n", ns, "exec", args.workload, ...(args.container ? ["-c", args.container] : []), "--", ...args.command];
      return execOutcome(await runCapped("/tools/kubectl", argv, { KUBECONFIG: kc }, limitMs), limitMs);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** A kubeconfig, in `dir`, for an environment's own objects: its deployer's, or its virtual cluster's admin's. */
  async environmentKubeconfig(ns: string, virtual: boolean, dir: string): Promise<string> {
    const kc = await this.deployerKubeconfig(ns, dir);
    if (!virtual) return kc;
    const secret = await this.kube.get(`/api/v1/namespaces/${ns}/secrets/vc-vcluster`);
    const config = secret?.data?.config ? Buffer.from(secret.data.config, "base64").toString("utf8") : "";
    if (!config) return kc;
    const file = path.join(dir, "kubeconfig-virtual");
    writeFileSync(file, config.replace(/server: https:\/\/[^\s]+/g, `server: https://vcluster.${ns}:443`), { mode: 0o600 });
    return file;
  }

  /**
   * Values into one Secret of a Do's own copy (AFK-7610), for the Do the hub
   * found holds it, with the Secret and keys main's declaration names: only
   * in a `do-` environment, in the namespace computed here. Written by
   * server-side apply as the copy's deployer, with the manifest on stdin, so
   * no value is on an argument or on disk, and no key but these changes.
   * Nothing the agent logs or answers holds a value: kubectl's words are
   * scrubbed of each. Then each workload named is restarted and waited on.
   */
  async envSecret(args: EnvSecretArgs): Promise<EnvSecretResult> {
    this.servedClient(args.clientId);
    const slug = productSlug(args.product);
    const put = secretPut(args);
    const ns = environmentNamespace(this.cfg, slug, put.env);
    if (!(await this.kube.get(`/api/v1/namespaces/${ns}`))) throw new Error(`${ns} is not there`);
    const dir = mkdtempSync(path.join(tmpdir(), "afk-env-secret-"));
    try {
      const kc = await this.environmentKubeconfig(ns, !!args.virtual, dir);
      const as = { env: { KUBECONFIG: kc }, timeoutMs: SECRET_STEP_MS };
      // One apply a key, each as a manager of its own: an apply drops every key its manager set before and leaves out.
      for (const v of put.values) {
        try {
          await sh("/tools/kubectl", ["-n", ns, "apply", "--server-side", `--field-manager=${secretManager(v.key)}`, "--force-conflicts", "-f", "-"], { ...as, input: JSON.stringify(secretManifest(ns, put.secret, [v])) });
        } catch (e) {
          throw new Error(scrubValues(`${v.key} of ${put.secret} was not written: ${(e as Error).message}`, put.values));
        }
      }
      const limitMs = Math.max(10_000, Math.min(Number(args.limitMs) || ROLLOUT_LIMIT_MS, ROLLOUT_LIMIT_MS));
      const restarted: EnvSecretResult["restarted"] = [];
      for (const workload of put.restart) {
        const r = await runCapped("/tools/kubectl", ["-n", ns, "rollout", "restart", workload], { KUBECONFIG: kc }, SECRET_STEP_MS);
        const status = r.code === 0 ? await runCapped("/tools/kubectl", ["-n", ns, "rollout", "status", workload, `--timeout=${Math.round(limitMs / 1000)}s`], { KUBECONFIG: kc }, limitMs + 10_000) : null;
        const said = `${r.out}${status ? status.out : ""}`.trim();
        restarted.push({ workload, ready: status?.code === 0, output: scrubValues(said.slice(-2000), put.values) });
      }
      log(`wrote ${put.values.map((v) => v.key).join(", ")} into secret ${put.secret} in ${ns}${put.restart.length ? `, restarting ${put.restart.join(", ")}` : ""}`);
      return { written: put.values.map((v) => v.key), restarted };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * One connection to a Do's own environment's machines door (AFK-1683), for
   * that Do's Mac agent in a VM: the door in the environment's virtual
   * cluster, as its syncer names it here, connected and dialled back to the
   * hub's side port on the stream the hub asked for, with this cell's
   * certificate and token. The hub picked the environment from the Mac's
   * job, and this agent picks the door from the environment: nothing the Mac
   * or its VM says names an address. The bytes are the TLS between the VM
   * and the door, unread. Answered once both ends are up.
   */
  async envDoor(args: EnvDoorArgs): Promise<CellTasks["env-door"]["result"]> {
    this.servedClient(args.clientId);
    const slug = productSlug(args.product);
    const env = environmentName(args.env);
    if (!env.startsWith("do-") || !args.virtual) throw new Error("only a Do's own environment's door is piped, in its virtual cluster");
    if (typeof args.stream !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(args.stream)) throw new Error("no stream to dial back on");
    if (!this.https || !this.identity) throw new Error("this cell holds no identity of its hub's yet");
    const ns = environmentNamespace(this.cfg, slug, env);
    const door = await connectTo(environmentDoorHost(ns), ENV_DOOR_PORT, 10_000);
    try {
      const up = await upgradeTo(new URL(`/ws${ENV_DOOR_PATH}/${args.stream}`, this.cfg.machines), this.https, { authorization: `Bearer ${this.identity.token}` }, 10_000);
      if (up.head.length) door.write(up.head);
      up.socket.on("error", () => door.destroy());
      door.on("error", () => up.socket.destroy());
      door.on("close", () => up.socket.destroy());
      up.socket.on("close", () => door.destroy());
      up.socket.pipe(door);
      door.pipe(up.socket);
    } catch (e) {
      door.destroy();
      throw e;
    }
    return { piped: ns };
  }

  /**
   * One connection to a service of a Mac check's held pod (AFK-3650), for
   * the Mac job the check runs: a pod this agent is holding in the client's
   * checks namespace, on a port one of its services declares, connected and
   * dialled back to the hub's side port on the stream the hub asked for, as
   * `envDoor` does. The hub picked the pod from the job's forward; this
   * agent reads its address and ports from the pod itself, so nothing the
   * Mac says names an address. Answered once both ends are up.
   */
  async checkService(args: CheckServiceArgs): Promise<CellTasks["check-service"]["result"]> {
    const client = this.servedClient(args.clientId);
    if (typeof args.name !== "string" || !POD_NAME.test(args.name)) throw new Error("that is not a check pod's name");
    if (typeof args.stream !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(args.stream)) throw new Error("no stream to dial back on");
    if (!this.https || !this.identity) throw new Error("this cell holds no identity of its hub's yet");
    const ns = namespacesOf(this.cfg, client).checks;
    if (!this.checking.has(`${ns}/${args.name}`)) throw new Error("this agent holds no such pod");
    const at = heldPort(await this.kube.get(`/api/v1/namespaces/${ns}/pods/${args.name}`), args.port);
    if (typeof at === "string") throw new Error(at);
    const svc = await connectTo(at.ip, at.port, 10_000);
    try {
      const up = await upgradeTo(new URL(`/ws${ENV_DOOR_PATH}/${args.stream}`, this.cfg.machines), this.https, { authorization: `Bearer ${this.identity.token}` }, 10_000);
      if (up.head.length) svc.write(up.head);
      up.socket.on("error", () => svc.destroy());
      svc.on("error", () => up.socket.destroy());
      svc.on("close", () => up.socket.destroy());
      up.socket.on("close", () => svc.destroy());
      up.socket.pipe(svc);
      svc.pipe(up.socket);
    } catch (e) {
      svc.destroy();
      throw e;
    }
    return { piped: `${args.name}:${at.port}` };
  }

  // -------------------------------------------------------------------------
  // Sessions (AFK-639).

  sandboxPath(ns: string, name?: string): string {
    return `${SANDBOX_API}/namespaces/${ns}/sandboxes${name ? `/${name}` : ""}`;
  }

  claimPath(ns: string, name?: string): string {
    return `${EXTENSIONS_API}/namespaces/${ns}/sandboxclaims${name ? `/${name}` : ""}`;
  }

  /** The Sandbox this cell holds for a session: made for it under its name, or adopted from a warm pool by its claim. */
  async heldSandbox(ns: string, args: Pick<SessionArgs, "name" | "session">): Promise<Record<string, any> | null> {
    const named = await this.kube.get(this.sandboxPath(ns, args.name));
    if (named) return named;
    const labelled = await this.kube.list(`${this.sandboxPath(ns)}?labelSelector=${encodeURIComponent(`${SESSION_LABEL}=${args.session}`)}`);
    return labelled.find((sb) => sb.metadata?.labels?.[SESSION_LABEL] === args.session && !sb.metadata?.deletionTimestamp) ?? null;
  }

  /**
   * Start a session: its Sandbox made, a warm one claimed for it (AFK-966),
   * or one this cell holds for it given its new ticket and resumed. A Sandbox
   * applies a change to its pod only as it resumes (AFK-640's record), so a
   * running one is suspended first, and its old runner, whose token the hub
   * no longer takes, goes with its pod.
   */
  async startSession(given: SessionArgs): Promise<StartedSession> {
    // A research pod holds nothing of its product's (AFK-1007).
    const asked = given.job === "research" ? researchPodArgs(given) : given;
    const args = {
      ...asked,
      runnerImage: await this.pinAfk(asked.runnerImage),
      toolchain: { ...asked.toolchain, image: await this.pinAfk(asked.toolchain.image) },
      // The person class only where the cell has it (AFK-4497).
      person: asked.person === true && (await this.personClass()),
      // The verdict class only for a Do, and only where the cell has it (AFK-6072).
      verdict: asked.verdict === true && asked.job === "do" && (await this.verdictClass()),
      // The incident class only for a Do, and only where the cell has it (AFK-3999).
      incident: asked.incident === true && asked.job === "do" && (await this.incidentClass()),
      // A do-back tier only for a Do, and only where the cell has its class (AFK-7449).
      preempted: asked.job === "do" ? await this.doBackClass(asked.preempted) : 0,
    };
    const client = this.served.get(args.clientId);
    if (!client) throw new Error("this cell does not serve that client");
    await this.sessionVolumes(client, args);
    const sb = sessionSandbox(this.cfg, client, args, this.gatewayCa, await this.cellResolver());
    const ns = sb.metadata.namespace as string;
    const held = await this.heldSandbox(ns, args);
    if (!held && args.warm) return this.claimWarm(client, { ...args, warm: args.warm }, sb);
    if (!held) {
      await this.kube.create(this.sandboxPath(ns), sb);
      log(`session ${args.session}: Sandbox ${ns}/${args.name} made`);
      return { applied: "made" };
    }
    if (held.metadata?.labels?.[SESSION_LABEL] !== args.session) throw new Error(`${ns}/${held.metadata?.name} is another session's Sandbox`);
    const at = this.sandboxPath(ns, held.metadata.name);
    if (sandboxMode(held) === "Running") {
      await this.kube.patch(at, { spec: { operatingMode: "Suspended" } });
      for (const until = Date.now() + 120_000; Date.now() < until; ) {
        const pods = await this.kube.list(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(`${SESSION_LABEL}=${args.session}`)}`);
        if (pods.length === 0) break;
        await sleep(2_000);
      }
    }
    // An adopted Sandbox's pod metadata is its claim's to keep, so it is
    // given only the pod's spec, which carries its new ticket in its env.
    // The spec is replaced whole, keys it drops nulled, so a pool switch
    // leaves nothing of the old pool's placement behind (AFK-7367).
    const spec = replacingPatch(held.spec?.podTemplate?.spec ?? {}, sb.spec.podTemplate.spec);
    const resume = claimOf(held)
      ? { spec: { podTemplate: { spec }, operatingMode: "Running" } }
      : { metadata: { annotations: sb.metadata.annotations }, spec: { podTemplate: { ...sb.spec.podTemplate, spec }, operatingMode: "Running" } };
    await this.kube.patch(at, resume);
    log(`session ${args.session}: Sandbox ${ns}/${held.metadata.name} resumed`);
    return { applied: "resumed" };
  }

  /**
   * What a session's pod mounts beside its own disk (AFK-1070): its
   * toolchain's service files, made once per toolchain build. A files
   * ConfigMap no Sandbox names any more is removed as a newer one is made,
   * as is the mise cache its product's pods once shared (AFK-1934).
   */
  async sessionVolumes(client: CellClient, a: SessionArgs): Promise<void> {
    if (!a.product) return;
    const ns = namespacesOf(this.cfg, client).sessions;
    if (a.files) {
      const cm = filesConfigMap(this.cfg, client, a.files.name, a.files.data);
      const at = `/api/v1/namespaces/${ns}/configmaps`;
      if (!(await this.kube.get(`${at}/${a.files.name}`))) {
        await this.kube.create(at, cm);
        const used = new Set<string>();
        for (const sb of await this.kube.list(this.sandboxPath(ns)).catch(() => [])) {
          for (const v of sb.spec?.podTemplate?.spec?.volumes ?? []) if (v.configMap?.name) used.add(v.configMap.name);
        }
        used.add(a.files.name);
        for (const old of await this.kube.list(`${at}?labelSelector=${encodeURIComponent(`${TASK_LABEL}=toolchain-files`)}`).catch(() => [])) {
          if (!used.has(old.metadata?.name)) await this.kube.remove(`${at}/${old.metadata.name}`).catch(() => {});
        }
      }
    }
    await this.removeSharedMise(ns, a.product);
  }

  /**
   * Remove the disks a product's pods once shared as their mise cache, its
   * own and a sandboxed cell's (AFK-1135), each once no Sandbox in the
   * namespace names it: a running pod's would otherwise be held in
   * Terminating, and a suspended one's resumes with a spec that no longer
   * names it (AFK-1934).
   */
  async removeSharedMise(ns: string, product: string): Promise<void> {
    for (const name of new Set([miseClaimName(product), miseClaimName(product, this.cfg)])) {
      const at = `/api/v1/namespaces/${ns}/persistentvolumeclaims/${name}`;
      try {
        if (!(await this.kube.get(at))) continue;
        const named = (await this.kube.list(this.sandboxPath(ns))).some((sb: any) =>
          (sb.spec?.podTemplate?.spec?.volumes ?? []).some((v: any) => v.persistentVolumeClaim?.claimName === name),
        );
        if (named) continue;
        await this.kube.remove(at);
        log(`${product}'s shared mise cache ${name} removed from ${ns}: each session keeps its own`);
      } catch (e) {
        log(`${product}'s shared mise cache ${name} in ${ns} not removed: ${(e as Error).message}`);
      }
    }
  }

  /** Whether the fence refused this (a 403), noting what it is short of, once; true where it did. */
  refusedByFence(what: string, e: unknown): boolean {
    if (!/\b403\b|forbidden/i.test((e as Error)?.message ?? "")) return false;
    if (!this.fenceShort.has(what)) log(`the installed fence doesn't allow ${what}: a delivery of cell ${this.cfg.cell}'s fence target brings it up`);
    this.fenceShort.set(what, Date.now());
    return true;
  }

  /** What the fence once refused it now allows: the Cells card stops showing it as behind. */
  allowedByFence(what: string): void {
    if (this.fenceShort.delete(what)) log(`the installed fence now allows ${what}`);
  }

  /** Whether to try what the fence refused: not within ten minutes of its refusal. */
  mayTry(what: string, now = Date.now()): boolean {
    const at = this.fenceShort.get(what);
    return at === undefined || now - at >= REHELLO_MS;
  }

  /**
   * Claim a warm pod for a session (AFK-966): agent-sandbox adopts a ready
   * Sandbox from the pool and puts the claim's ticket on its pod, which its
   * runner is waiting to read. The adopted Sandbox is labelled as the
   * session's, so reports and verdicts find it as they find one made for it.
   * Where no warm pod is ready after all, the claim makes one from the pool's
   * template, cold, the same way.
   */
  async claimWarm(client: CellClient, args: SessionArgs & { warm: string }, made: Record<string, any>): Promise<StartedSession> {
    const claim = sessionClaim(this.cfg, client, args);
    const ns = claim.metadata.namespace as string;
    const at = this.claimPath(ns, args.name);
    // A claim left from an earlier start whose Sandbox is gone holds an old ticket.
    if (await this.kube.get(at)) await this.kube.remove(at);
    this.claiming.set(`${ns}/${args.name}`, args.warm);
    let unbound: Record<string, any> | null = null;
    try {
      await this.kube.create(this.claimPath(ns), claim);
      for (const until = Date.now() + this.claimWaitMs; Date.now() < until; await sleep(500)) {
        unbound = await this.kube.get(at);
        const name = unbound?.status?.sandbox?.name;
        if (!name) continue;
        const sb = await this.kube.get(this.sandboxPath(ns, name));
        if (!sb) continue;
        await this.kube.patch(this.sandboxPath(ns, name), { metadata: { labels: made.metadata.labels, annotations: made.metadata.annotations } });
        const how = sb.metadata?.labels?.[LAUNCH_LABEL] === "warm" ? "warm" : "cold";
        log(`session ${args.session}: Sandbox ${ns}/${name} claimed from ${args.warm} (${how})`);
        return { applied: how === "warm" ? "claimed" : "claimed cold" };
      }
      // What the controller said of it, read before it goes (AFK-3956).
      const reason = claimReason(unbound);
      const why = `no Sandbox came for ${ns}/${args.name}'s claim on ${args.warm} in a minute${reason ? `: ${reason}` : ""}`;
      if (args.unclaimed !== "cold") throw new Error(why);
      await this.releaseClaim(ns, args.name);
      log(`session ${args.session}: ${why}; released, for the hub to start it cold`, "warn");
      return { applied: "unclaimed", claim: `${ns}/${args.name}`, reason };
    } catch (e) {
      // A claim given up on goes, so one that binds later holds no pod for a session already failed (AFK-1740).
      await this.releaseClaim(ns, args.name).catch((r) => log(`session ${args.session}: its claim ${ns}/${args.name} stays: ${(r as Error).message}`));
      throw e;
    } finally {
      this.claiming.delete(`${ns}/${args.name}`);
    }
  }

  /** A claim deleted, and the Sandbox it bound, which would otherwise wait for the claim's owner to be collected. */
  async releaseClaim(ns: string, name: string): Promise<void> {
    const bound = (await this.kube.get(this.claimPath(ns, name)))?.status?.sandbox?.name;
    await this.kube.remove(this.claimPath(ns, name));
    if (bound) await this.kube.remove(this.sandboxPath(ns, bound));
  }

  /**
   * Its orphaned warm-pod claims (AFK-1740), deleted: a claim no start is
   * waiting on, older than a start would wait, with no Sandbox labelled as
   * its session's. That is a claim a start gave up on that bound later, or
   * one whose Sandbox was never labelled: either holds a pod no session runs,
   * and the hub, which knows only labelled Sandboxes, never judges it. A
   * suspended session's Sandbox carries its label, so its claim stays.
   */
  async releaseOrphanClaims(now = Date.now()): Promise<void> {
    if (!this.cfg.sessions || !this.mayTry("warm pools") || now - this.claimsSweptAt < OOM_LOOK_MS) return;
    this.claimsSweptAt = now;
    for (const c of this.served.values()) {
      const ns = namespacesOf(this.cfg, c).sessions;
      const claims = await this.kube.list(this.claimPath(ns)).catch(() => []);
      if (claims.length === 0) continue;
      const held = new Set<string>();
      for (const sb of await this.kube.list(this.sandboxPath(ns)).catch(() => [])) {
        const session = sb.metadata?.labels?.[SESSION_LABEL];
        if (session && !sb.metadata?.deletionTimestamp) held.add(session);
      }
      for (const claim of claims) {
        const name = String(claim.metadata?.name ?? "");
        const session = claim.metadata?.labels?.[SESSION_LABEL];
        if (!name || claim.metadata?.deletionTimestamp || this.claiming.has(`${ns}/${name}`)) continue;
        if (session && held.has(session)) continue;
        const made = Date.parse(claim.metadata?.creationTimestamp ?? "");
        if (!Number.isFinite(made) || now - made < 2 * this.claimWaitMs) continue;
        await this.releaseClaim(ns, name);
        log(`session ${session ?? "?"}: its claim ${ns}/${name} held a pod no session runs, deleted`);
      }
    }
  }

  /**
   * Its session pods' OOM kills (AFK-1291), looked for every
   * {@link OOM_LOOK_MS}: each kill a container status shows that the hub has
   * not yet taken, by the Sandbox it is in (its pod has the Sandbox's name).
   */
  async lookForOomKills(ns: string, sessionOf: Map<string, string>, now = Date.now(), listed?: Record<string, any>[]): Promise<void> {
    const pods = listed ?? (await this.kube.list(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent("app=afk-session")}`).catch(() => []));
    for (const pod of pods) {
      const session = sessionOf.get(String(pod.metadata?.name ?? ""));
      if (!session) continue;
      for (const k of oomKillsOf(pod, session)) {
        const key = `${pod.metadata?.uid ?? pod.metadata?.name}/${k.container}/${k.at}`;
        if (!this.oomTaken.has(key) && !this.oomPending.has(key)) this.oomPending.set(key, k);
      }
      // A pod that ended and stays ended (AFK-2624), where no watch saw it go.
      const end = podEndOf(pod, session);
      if (end) this.notePodEnd(end, now, { ns, pod });
    }
    for (const [key, at] of this.oomTaken) if (now - at > 24 * 60 * 60_000) this.oomTaken.delete(key);
  }

  /** The hub took these: they are not sent again. */
  oomKillsTaken(keys: string[], now = Date.now()): void {
    for (const key of keys) {
      this.oomPending.delete(key);
      this.oomTaken.set(key, now);
    }
  }

  /**
   * Its client pools as the hub admits by them (AFK-1292): each one's node
   * size and most nodes, from the chart, and the nodes it has now, by its
   * selector. A pool with no selector names no nodes, so the hub counts all
   * of them as still to be made.
   */
  async poolsReport(pools: NonNullable<Config["pools"]>): Promise<CellPoolsReport> {
    const nodesOf = async (selector: Record<string, string>): Promise<string[]> => {
      const pairs = Object.entries(selector);
      if (pairs.length === 0) return [];
      const q = encodeURIComponent(pairs.map(([k, v]) => `${k}=${v}`).join(","));
      const nodes = await this.kube.list(`/api/v1/nodes?labelSelector=${q}`).catch(() => []);
      return nodes.filter((n) => !n.metadata?.deletionTimestamp && !n.spec?.unschedulable).map((n) => String(n.metadata?.name ?? "")).filter(Boolean);
    };
    const burst = { ...pools.burst, nodes: await nodesOf(this.cfg.nodeSelector) };
    if (!pools.steady || !this.cfg.steady) return { burst };
    return { burst, steady: { ...pools.steady, nodes: await nodesOf(this.cfg.steady.nodeSelector) } };
  }

  /** Every session Sandbox this cell holds, and its warm pods, for the hub's admission and verdicts. */
  async sessionReport(): Promise<SentSessionReport | null> {
    const sessions = this.cfg.sessions;
    if (!sessions) return null;
    const into: SessionsHeld = { sandboxes: [], warm: new Map(), quotaPods: [] };
    const lookForOoms = Date.now() - this.oomLookedAt >= OOM_LOOK_MS;
    if (lookForOoms) this.oomLookedAt = Date.now();
    for (const c of this.served.values()) await this.clientSessionsReport(c, lookForOoms, into);
    return {
      budget: await this.sessionBudgetReport(sessions),
      ...this.runtimeClassesReport(),
      server: `http://${this.cfg.serviceHost}:${RUNNER_PORT}`,
      sandboxes: into.sandboxes,
      // No warm pools where the fence refuses them, so the hub orders none.
      ...(this.fenceShort.has("warm pools") ? {} : { warm: [...into.warm.values()] }),
      gateway: await this.gatewayReport(),
      fence: [...this.fenceShort.keys()],
      // Its sessions' OOM kills (AFK-1291), sent until a poll takes them.
      ...(this.oomPending.size > 0 ? { oomKills: [...this.oomPending].map(([key, k]) => ({ ...k, key })) } : {}),
      // Every cell's sessions are placed by Kubernetes (AFK-2631): said for a hub from before, which reads its absence as its own admission.
      placement: "kubernetes" as const,
      // What became of the resizes its hub asked (AFK-2628), sent until a poll takes them.
      ...(await this.resizesReport()),
      ...(sessions.queueDepth ? { queueDepth: sessions.queueDepth } : {}),
      // The percentile its sessions are sized at (AFK-13695), where its values name one.
      ...(sessions.learnedPercentile ? { learnedPercentile: sessions.learnedPercentile } : {}),
      // Each client's sessions pod limit and what it holds (AFK-7831), which the hub holds new Dos short of.
      pods: into.quotaPods,
    };
  }

  /** The cell's budget for sessions, as the hub admits by it. */
  private async sessionBudgetReport(sessions: NonNullable<Config["sessions"]>): Promise<SentSessionReport["budget"]> {
    return {
      memoryBytes: sessions.memoryBytes,
      reserveBytes: sessions.reserveBytes,
      // A sandboxed pod's overhead (AFK-1135), which the hub adds to each session.
      ...(this.cfg.sandbox ? { overheadBytes: await this.sandboxOverheadBytes() } : {}),
      // And its CPU (AFK-13336), which the hub takes off what a node gives a session's CPU request.
      ...(this.cfg.sandbox ? await this.sandboxOverheadMillis().then((m) => (m > 0 ? { overheadMillis: m } : {})) : {}),
      // Its client pools' nodes (AFK-1292), which the hub admits by.
      ...(this.cfg.pools ? { pools: await this.poolsReport(this.cfg.pools) } : {}),
    };
  }

  /** The runtime classes its sandboxed sessions and evals run in, where it has them. */
  private runtimeClassesReport(): { sandbox?: string; evals?: string } {
    return {
      ...(this.cfg.sandbox ? { sandbox: this.cfg.sandbox.runtimeClass } : {}),
      ...(this.cfg.evals ? { evals: this.cfg.evals.runtimeClass } : {}),
    };
  }

  /**
   * Its sessions' egress gateway (AFK-1000): the hub routes their pods through it. With
   * what it last applied (AFK-1710), so the hub knows the orders it sent took.
   * And what every replica serves (AFK-2972), which a session's start waits on.
   */
  private async gatewayReport(): Promise<SentSessionReport["gateway"]> {
    if (!this.cfg.gateway) return null;
    return {
      ...this.cfg.gateway,
      applied: this.gatewayAt.digest || null,
      ...this.gatewayErrorReport(),
      // The Roles Anywhere trades failing (AFK-15210), which hold their accounts' work in this cell once no hour serves.
      trades: this.tradesReport(),
      ...(await this.readyReplicas().then(
        async (ready) => ({
          served: await this.gatewayServed(ready),
          // The listeners Envoy rejected (AFK-10349), which the hub reads as behind.
          rejected: await this.gatewayRejected(ready),
        }),
        (e) => {
          log(`gateway: which config it serves: ${(e as Error).message}`);
          return { served: null };
        },
      )),
      // Its replicas' memory and OOM kills (AFK-6687), for the hub's alert.
      replicas: await this.gatewayMemory().catch((e) => {
        log(`gateway: memory: ${(e as Error).message}`);
        return [];
      }),
    };
  }

  /** The gateway's last error, and how many credentials wait beside a credentials' apply refused (AFK-8614). */
  private gatewayErrorReport(): { error?: string; credentialsShort?: number } {
    if (!this.gatewayError) return {};
    return { error: this.gatewayError, ...(this.gatewayCredentialsShort !== null ? { credentialsShort: this.gatewayCredentialsShort } : {}) };
  }

  /** One client's session Sandboxes and warm pods, and what its pod quota holds, added to `into`. */
  private async clientSessionsReport(c: CellClient, lookForOoms: boolean, into: SessionsHeld): Promise<void> {
    const ns = namespacesOf(this.cfg, c).sessions;
    const held = await this.kube.list(this.sandboxPath(ns)).catch(() => []);
    const sessionOf = sessionsOfSandboxes(held);
    this.sessionsByPod.set(ns, sessionOf);
    this.watchSessionPods(ns);
    // Its session pods, listed once a poll for whichever reading below needs them.
    let listed: Promise<Record<string, any>[] | null> | null = null;
    const sessionPods = () => (listed ??= this.kube.list(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent("app=afk-session")}`).catch(() => null));
    if (lookForOoms && sessionOf.size > 0) await this.lookForOomKills(ns, sessionOf, Date.now(), (await sessionPods()) ?? []);
    // Each session pod's node, and whether it waits for a node the
    // autoscaler is adding or for room (AFK-1292, AFK-2627).
    const podList = await sessionPods();
    const pods = podPlaces(podList ?? []);
    const scaling = await this.scalingFor(ns, pods);
    // A session Sandbox with no pod, its pod refused (AFK-4374): by the quota, most often.
    const podless = podlessSandboxes(held, sessionOf, pods);
    const refused = await this.podlessRefused(ns, podless);
    const quota = await this.quotaPodsReport(c, ns, podList, podless.size - (refused?.size ?? 0));
    if (quota) into.quotaPods.push(quota);
    const { diskRefused, stuckPods } = await this.unreadySessions(ns, held, sessionOf, sessionPods);
    const seen: SandboxSeen = { pods, scaling, refused, diskRefused, stuckPods };
    for (const sb of held) this.sandboxHeld(c, sb, seen, into);
  }

  /**
   * What a client's pod quota holds (AFK-7831): the pods it counts, and each
   * Sandbox whose pod is still to be made, unrefused (`waiting`).
   */
  private async quotaPodsReport(c: CellClient, ns: string, podList: Record<string, any>[] | null, waiting: number): Promise<SessionsHeld["quotaPods"][number] | null> {
    const quota = await this.kube.get(`/api/v1/namespaces/${ns}/resourcequotas/afk-cell`).catch(() => null);
    const used = quotaPodsOf(quota, podList);
    return used === null ? null : { clientId: c.id, limit: this.cfg.sessions?.pods ?? this.nodePods, used: used + waiting };
  }

  /** The nodes the autoscaler is adding for a namespace's session pods, read only where one of them waits. */
  private async scalingFor(ns: string, pods: ReturnType<typeof podPlaces>): Promise<Set<string> | null> {
    return [...pods.values()].some((p) => p.waiting) ? await this.scalingUpFor(ns) : null;
  }

  /** Why podless Sandboxes' pods were refused, read only where there are any. */
  private async podlessRefused(ns: string, podless: Map<string, string>): Promise<Map<string, { message: string; at: number }> | null> {
    return podless.size > 0 ? await this.podRefusalsIn(ns, podless) : null;
  }

  /**
   * A session whose pod isn't ready yet: its disk perhaps refused by the
   * cloud (AFK-5153), or its pod unable to come up by itself (AFK-9570), an
   * image that won't pull or a crash loop. Its pod is named as its Sandbox.
   */
  private async unreadySessions(ns: string, held: Record<string, any>[], sessionOf: Map<string, string>, sessionPods: () => Promise<Record<string, any>[] | null>) {
    const unready = held.filter((sb) => sb.metadata?.labels?.[SESSION_LABEL] && sessionOf.has(String(sb.metadata?.name ?? "")) && !sandboxReady(sb)).map((sb) => String(sb.metadata.name));
    if (unready.length === 0) return { diskRefused: null, stuckPods: new Map<string, ReturnType<typeof environmentTrouble>>() };
    const diskRefused = await this.diskRefusalsIn(ns, unready);
    const unreadyPods = (await sessionPods()) ?? [];
    const stuckPods = new Map(unreadyPods.flatMap((p) => (unready.includes(String(p.metadata?.name ?? "")) ? [[String(p.metadata.name), environmentTrouble(p)] as const] : [])));
    return { diskRefused, stuckPods };
  }

  /** One Sandbox a client holds, counted into its warm pool or reported as its session's. */
  private sandboxHeld(c: CellClient, sb: Record<string, any>, seen: SandboxSeen, into: SessionsHeld): void {
    if (sb.metadata?.deletionTimestamp) return;
    const session = sb.metadata?.labels?.[SESSION_LABEL];
    const pool = warmPoolOf(sb);
    if (!session && pool) countWarm(into.warm, c.id, pool, sb);
    else if (session) into.sandboxes.push(this.sandboxReport(sb, session, seen));
  }

  /** The pool a session's pod runs in, where the cell has pools: a warm launch's steady, where the cell has one. */
  private sandboxPool(sb: Record<string, any>, warmLaunch: boolean): Pick<CellSandboxReport, "pool"> {
    if (!this.cfg.pools) return {};
    return { pool: warmLaunch && this.cfg.steady ? "steady" : sandboxPoolOf(sb) };
  }

  /** A session's Sandbox as the hub reads it: its pod's place, its wait and what holds it up. */
  private sandboxReport(sb: Record<string, any>, session: string, seen: SandboxSeen): CellSandboxReport {
    const name = String(sb.metadata?.name ?? "");
    const warmLaunch = sb.metadata?.labels?.[LAUNCH_LABEL] === "warm";
    const place = seen.pods.get(name);
    return {
      session,
      job: String(sb.metadata?.labels?.["afk.dev-squad.com/job"] ?? ""),
      mode: sandboxMode(sb),
      memoryBytes: Number(sb.metadata?.annotations?.["afk.dev-squad.com/memory"] ?? 0) || 0,
      ...(warmLaunch ? { warm: true } : {}),
      ...this.sandboxPool(sb, warmLaunch),
      node: place?.node ?? null,
      ...sandboxWait(name, place, seen.scaling),
      ...sandboxTrouble(name, seen),
    };
  }

  /**
   * Why these podless Sandboxes' pods were refused (AFK-4374), from the
   * namespace's Warning events on Sandboxes. Unreadable (a fence from before
   * its events grant), none: each waits for its hello as before.
   */
  async podRefusalsIn(ns: string, madeAt: Map<string, string>): Promise<Map<string, { message: string; at: number }>> {
    const selector = encodeURIComponent(`involvedObject.kind=Sandbox,type=Warning,reason=${POD_REFUSED_REASON}`);
    const events = await this.kube.list(`/api/v1/namespaces/${ns}/events?fieldSelector=${selector}`).catch(() => []);
    return podRefusals(events, madeAt);
  }

  /**
   * Why these unready Sandboxes' disks weren't made (AFK-5153): each one's
   * claim read, and where any is still Pending, the namespace's Warning
   * events on claims. Unreadable, none: each waits for its hello as before.
   */
  async diskRefusalsIn(ns: string, sandboxes: string[]): Promise<Map<string, { message: string; at: number }>> {
    const pending = new Map<string, string>();
    for (const name of sandboxes) {
      const claim = await this.kube.get(`/api/v1/namespaces/${ns}/persistentvolumeclaims/disk-${name}`).catch(() => null);
      if (claim?.status?.phase === "Pending" && !claim.metadata?.deletionTimestamp) pending.set(`disk-${name}`, String(claim.metadata?.creationTimestamp ?? ""));
    }
    if (pending.size === 0) return new Map();
    const selector = encodeURIComponent(`involvedObject.kind=PersistentVolumeClaim,type=Warning,reason=${DISK_REFUSED_REASON}`);
    const events = await this.kube.list(`/api/v1/namespaces/${ns}/events?fieldSelector=${selector}`).catch(() => []);
    return diskRefusals(events, pending);
  }

  /**
   * The session pods in a namespace a cluster's autoscaler has said it is
   * adding a node for (AFK-2627), by their Sandbox's name: the cluster
   * autoscaler's `TriggeredScaleUp` event on the pod, or Karpenter's
   * `Nominated`. Unreadable, none: each waits for room.
   */
  async scalingUpFor(ns: string): Promise<Set<string>> {
    const events = await this.kube.list(`/api/v1/namespaces/${ns}/events?fieldSelector=${encodeURIComponent("involvedObject.kind=Pod")}`).catch(() => []);
    return podsScalingUp(events);
  }

  /**
   * Its session pods, watched (AFK-2624) for as long as it serves their
   * namespace: why a pod ended is on the pod only while it goes, within its
   * grace period, so a poll misses a preemption or a deletion. Made again a
   * few seconds after the API ends the stream or it fails.
   */
  watchSessionPods(ns: string): void {
    if (!this.kube.watch || this.podWatches.has(ns)) return;
    this.podWatches.add(ns);
    const path = `/api/v1/namespaces/${ns}/pods?watch=1&timeoutSeconds=300&labelSelector=${encodeURIComponent("app=afk-session")}`;
    void (async () => {
      while ([...this.served.values()].some((c) => namespacesOf(this.cfg, c).sessions === ns)) {
        await this.kube.watch!(path, (type, pod) => {
          if (type !== "MODIFIED" && type !== "DELETED") return;
          const name = String(pod.metadata?.name ?? "");
          const session = this.sessionsByPod.get(ns)?.get(name);
          const end = session ? podEndOf(pod, session) : null;
          if (!end) return;
          if (end.reason !== "deleted") return this.notePodEnd(end, Date.now(), { ns, pod });
          // A pod deleted for no reason it names is a move only while its
          // Sandbox still runs: a suspend afk asked for deletes it too.
          void this.kube.get(this.sandboxPath(ns, name)).then((sb) => {
            if (sb && !sb.metadata?.deletionTimestamp && sb.spec?.operatingMode !== "Suspended") this.notePodEnd(end);
          }, () => {});
        }).catch((e) => log(`session pods in ${ns}: ${(e as Error).message}`, "warn"));
        await sleep(3_000);
      }
      this.podWatches.delete(ns);
    })();
  }

  /**
   * A pod's end, held until the hub takes it, and sent now. A preemption
   * seen on its pod is held apart while its preemptor is looked for
   * (AFK-14624), so neither the watch's next event nor a poll sends it
   * without one or looks again, and sent once the look ends, however it ends.
   */
  notePodEnd(end: CellPodEnd, now = Date.now(), seen?: { ns: string; pod: Record<string, any> }): void {
    if ([this.podEndsTaken, this.podEndsPending, this.podEndsLooking].some((held) => held.has(end.key))) return;
    if (seen && this.looksForPreemptor(end, seen)) return;
    this.podEndsPending.set(end.key, end);
    log(`session ${end.session}: its pod ended, ${end.reason}${preemptorWords(end.preemptor)}`);
    for (const [key, at] of this.podEndsTaken) if (now - at > 24 * 60 * 60_000) this.podEndsTaken.delete(key);
    void this.sendPodEnds();
  }

  /** A preempted end held apart while its preemptor is looked for (AFK-14624), then noted with it, however the look ends; false for any other end. */
  looksForPreemptor(end: CellPodEnd, seen: { ns: string; pod: Record<string, any> }): boolean {
    if (end.reason !== "preempted" || end.preemptor !== undefined) return false;
    this.podEndsLooking.set(end.key, end);
    void this.preemptorFor(seen.ns, seen.pod)
      .catch((e) => {
        log(`session ${end.session}: its preemptor wasn't read: ${(e as Error).message}`, "warn");
        return null;
      })
      .then((preemptor) => {
        this.podEndsLooking.delete(end.key);
        this.notePodEnd({ ...end, preemptor });
      });
    return true;
  }

  /**
   * What preempted a session's pod (AFK-14624): the scheduler's `Preempted`
   * event on it, looked for after each of {@link preemptorWaitsMs}, since
   * the scheduler records it after it deletes the pod, and the pod it names
   * where that can still be read. Null where no event shows, as once events
   * have aged out.
   */
  async preemptorFor(ns: string, pod: Record<string, any>): Promise<CellPreemptor | null> {
    const by = await this.preemptedByEvent(ns, String(pod.metadata?.uid ?? ""));
    if (!by) return null;
    const there = await this.preemptorPod(by);
    const ref = there ? { namespace: String(there.metadata?.namespace ?? ""), name: String(there.metadata?.name ?? "") } : by;
    return preemptorOf(this.cfg, this.served.values(), { victimNs: ns, by: ref, pod: there, sessionOf: this.sessionOfPod(ref) });
  }

  /** The session a pod of a Sandbox it reported runs, by its namespace and name. */
  sessionOfPod(ref: { namespace?: string; name?: string }): string | undefined {
    return this.sessionsByPod.get(ref.namespace ?? "")?.get(ref.name ?? "");
  }

  /** What the scheduler's `Preempted` event on the pod of this uid names, looked for after each of {@link preemptorWaitsMs}; null where none shows. */
  async preemptedByEvent(ns: string, uid: string): Promise<{ namespace?: string; name?: string; uid?: string } | null> {
    if (!uid) return null;
    const selector = encodeURIComponent(`involvedObject.uid=${uid},reason=Preempted`);
    for (const wait of this.preemptorWaitsMs) {
      await sleep(wait);
      const events = await this.kube.list(`/api/v1/namespaces/${ns}/events?fieldSelector=${selector}`).catch(() => []);
      const by = events.map(preemptedBy).find((b) => b !== null);
      if (by) return by;
    }
    return null;
  }

  /**
   * The preemptor's pod, where the agent can read it: by its name, else by
   * its uid among the pods of the namespaces it serves. The agent reads pods
   * only there, so a preemptor elsewhere is read by its name alone.
   */
  async preemptorPod(by: { namespace?: string; name?: string; uid?: string }): Promise<Record<string, any> | null> {
    if (by.namespace && by.name) return this.kube.get(`/api/v1/namespaces/${by.namespace}/pods/${by.name}`).catch(() => null);
    return by.uid ? this.podOfUid(by.uid) : null;
  }

  /** The pod of this uid in a namespace of the clients it serves (AFK-14624), its sessions' and checks' first; null where none holds it. */
  async podOfUid(uid: string): Promise<Record<string, any> | null> {
    const order: Purpose[] = ["sessions", "checks", "builds", "delivery", "workloads"];
    for (const purpose of order) {
      for (const c of this.served.values()) {
        const pods = await this.kube.list(`/api/v1/namespaces/${namespacesOf(this.cfg, c)[purpose]}/pods`).catch(() => []);
        const found = pods.find((p) => p.metadata?.uid === uid);
        if (found) return found;
      }
    }
    return null;
  }

  /** Its pods' ends the hub hasn't taken, sent to it; again at each poll while any is left. */
  async sendPodEnds(): Promise<void> {
    if (this.podEndsSending || this.podEndsPending.size === 0) return;
    this.podEndsSending = true;
    try {
      const reply = await this.call(this.cfg.machines, "/api/cells/agent/pod-ends", { ends: [...this.podEndsPending.values()] });
      for (const key of Array.isArray(reply?.taken) ? (reply.taken as unknown[]) : []) {
        if (typeof key !== "string" || !this.podEndsPending.delete(key)) continue;
        this.podEndsTaken.set(key, Date.now());
      }
    } catch (e) {
      log(`its pods' ends weren't sent: ${(e as Error).message}`);
    } finally {
      this.podEndsSending = false;
    }
  }

  /**
   * What the hub said of each Sandbox: suspend those it no longer runs, delete
   * those that can't come back. An adopted one goes with its claim, which
   * would otherwise make its session a new one. Each is applied on its own
   * (AFK-4339): one that fails at every poll once stopped every Sandbox after
   * it by name, whose ended sessions' pods then held the namespace's quota.
   */
  async applyVerdicts(verdicts: SandboxVerdict[]): Promise<void> {
    if (!this.cfg.sessions || verdicts.length === 0) return;
    const want = new Map(verdicts.map((v) => [v.session, v.mode]));
    for (const c of this.served.values()) {
      const ns = namespacesOf(this.cfg, c).sessions;
      for (const sb of await this.kube.list(this.sandboxPath(ns)).catch(() => [])) {
        const session = sb.metadata?.labels?.[SESSION_LABEL];
        const mode = session ? want.get(session) : undefined;
        if (!mode || sb.metadata?.deletionTimestamp) continue;
        const at = this.sandboxPath(ns, sb.metadata.name);
        try {
          if (mode === "Delete") {
            const claim = claimOf(sb);
            await this.kube.remove(claim ? this.claimPath(ns, claim) : at);
            if (claim) await this.kube.remove(at);
            log(`session ${session}: Sandbox ${ns}/${sb.metadata.name} deleted, with its disk`);
          } else if (mode === "Suspended" && sandboxMode(sb) === "Running") {
            await this.kube.patch(at, { spec: { operatingMode: "Suspended" } });
            log(`session ${session}: Sandbox ${ns}/${sb.metadata.name} suspended`);
          }
        } catch (e) {
          log(`session ${session}: Sandbox ${ns}/${sb.metadata.name} not ${mode === "Delete" ? "deleted" : "suspended"}: ${(e as Error).message}`, "warn");
        }
      }
    }
  }

  /**
   * The warm pools the hub orders (AFK-966), in each served client's
   * sessions namespace: each template and pool applied, and every pool the
   * orders no longer name removed with its template, its unclaimed pods going
   * with it. A claimed pod is its claim's, and stays.
   */
  async reconcileWarm(orders: WarmOrder[]): Promise<void> {
    if (!this.cfg.sessions) return;
    if (!this.mayTry("warm pools")) return;
    // No warm pod is made without the cell's resolver (AFK-1065).
    const resolver = await this.cellResolver();
    if (this.cfg.gateway && !resolver) return log("warm pools: the cell's resolver has no address yet");
    // Warm pods are people's (AFK-4344), in their class where the cell has it (AFK-4497).
    const person = await this.personClass();
    for (const c of this.served.values()) {
      const ns = namespacesOf(this.cfg, c).sessions;
      const mine = orders.filter((o) => o.clientId === c.id && o.replicas > 0);
      for (const order of mine) {
        const o = { ...order, runnerImage: await this.pinAfk(order.runnerImage), toolchain: { ...order.toolchain, image: await this.pinAfk(order.toolchain.image) } };
        const { template, pool } = warmPool(this.cfg, c, o, this.gatewayCa, resolver, person);
        // Applied when it changes, and at least every ten minutes, rather than at every poll.
        const key = `${ns}/${o.pool}`;
        const body = JSON.stringify([template, pool]);
        const last = this.warmApplied.get(key);
        if (last && last.body === body && Date.now() - last.at < REHELLO_MS) continue;
        try {
          await this.kube.apply(`${EXTENSIONS_API}/namespaces/${ns}/sandboxtemplates/${o.pool}`, template);
          await this.kube.apply(`${EXTENSIONS_API}/namespaces/${ns}/sandboxwarmpools/${o.pool}`, pool);
        } catch (e) {
          // A fence from before afk-cell 0.1.18 doesn't let the agent keep warm
          // pools: sessions start cold, as they did then.
          if (this.refusedByFence("warm pools", e)) return;
          throw e;
        }
        this.allowedByFence("warm pools");
        this.warmApplied.set(key, { body, at: Date.now() });
      }
      const want = new Set(mine.map((o) => o.pool));
      // A pool a start's claim is in flight on stays, template and pod, until
      // the claim binds or is given up (AFK-3956): removed, the claim names a
      // pool that isn't there, and the controller makes it nothing.
      for (const [key, pool] of this.claiming) if (key.startsWith(`${ns}/`)) want.add(pool);
      const selector = `?labelSelector=${encodeURIComponent(`${CELL_LABEL}=${this.cfg.cell}`)}`;
      for (const p of await this.kube.list(`${EXTENSIONS_API}/namespaces/${ns}/sandboxwarmpools${selector}`).catch(() => [])) {
        const name = p.metadata?.name as string;
        if (want.has(name)) continue;
        await this.kube.remove(`${EXTENSIONS_API}/namespaces/${ns}/sandboxwarmpools/${name}`);
        await this.kube.remove(`${EXTENSIONS_API}/namespaces/${ns}/sandboxtemplates/${name}`);
        this.warmApplied.delete(`${ns}/${name}`);
        log(`sessions: warm pool ${ns}/${name} removed`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // BuildKit sleeps at zero.

  async idleBuildKit(now = Date.now()): Promise<void> {
    const fenced = this.cfg.fencedBuildkit ? await this.kube.list(`/apis/apps/v1/namespaces/${this.cfg.namespace}/deployments?labelSelector=${encodeURIComponent(`app=${FENCED_BUILDKIT.app}`)}`) : [];
    for (const name of ["buildkit", ...fenced.map((d) => d.metadata?.name as string)]) {
      const p = `/apis/apps/v1/namespaces/${this.cfg.namespace}/deployments/${name}`;
      const d = await this.kube.get(p);
      if (!d || !d.spec?.replicas) continue;
      const used = Date.parse(d.metadata?.annotations?.["afk.dev-squad.com/last-used"] ?? "") || 0;
      if (now - used < BUILDKIT_IDLE_MS) continue;
      await this.kube.patch(`${p}/scale`, { spec: { replicas: 0 } });
      log(`${name === "buildkit" ? "BuildKit" : `The fenced BuildKit ${name}`} has been idle: scaled to zero`);
    }
  }

  /**
   * Each fenced BuildKit of a client this cell no longer serves, and its disk,
   * removed (AFK-1532). It is found by its Deployment as well as its disk,
   * since a sandboxed cell's keeps its state in memory and has none (AFK-3011).
   */
  async removeFencedBuildkits(released: Set<string>): Promise<void> {
    const ns = this.cfg.namespace;
    const selector = encodeURIComponent(`app=${FENCED_BUILDKIT.app},${CLIENT_LABEL}`);
    const disks = await this.kube.list(`/api/v1/namespaces/${ns}/persistentvolumeclaims?labelSelector=${selector}`);
    const deployments = await this.kube.list(`/apis/apps/v1/namespaces/${ns}/deployments?labelSelector=${selector}`);
    const gone = new Map<string, { clientId: string; disk: boolean }>();
    for (const d of disks) {
      const clientId = d.metadata?.labels?.[CLIENT_LABEL];
      const disk = d.metadata?.name as string;
      if (!clientId || !released.has(clientId) || !disk?.endsWith("-state")) continue;
      gone.set(disk.slice(0, -"-state".length), { clientId, disk: true });
    }
    for (const d of deployments) {
      const clientId = d.metadata?.labels?.[CLIENT_LABEL];
      const name = d.metadata?.name as string;
      if (!clientId || !released.has(clientId) || !name || gone.has(name)) continue;
      gone.set(name, { clientId, disk: false });
    }
    for (const [name, { clientId, disk }] of gone) {
      log(`released from client ${clientId}: removing its fenced BuildKit ${name}`);
      await this.kube.remove(`/apis/apps/v1/namespaces/${ns}/deployments/${name}`);
      await this.kube.remove(`/api/v1/namespaces/${ns}/services/${name}`);
      await this.kube.remove(`/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${name}`);
      if (disk) await this.kube.remove(`/api/v1/namespaces/${ns}/persistentvolumeclaims/${name}-state`);
    }
  }

  // -------------------------------------------------------------------------
  // The forwarders.

  forwarder(kind: Forward, port: number): Server {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const pool = this.forwards;
      if (!forwardable(kind, req.method ?? "GET", req.url ?? "/") || !pool) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("the cell agent does not forward that to its hub\n");
        return;
      }
      const target = new URL(req.url ?? "/", this.cfg.machines);
      const headers: Record<string, string | string[]> = {};
      // A runner's own token rides on (AFK-639): the hub holds it to that
      // session's routes. Every other forwarder's caller signs in to what's
      // behind the door some other way, or not at all.
      const dropped = ["host", "connection", "x-afk-door", "x-afk-door-person", CELL_HEADER, ...(kind === "runner" ? [] : ["authorization"])];
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined || dropped.includes(k)) continue;
        headers[k] = v;
      }
      // Which cell a pod is in, said by the agent alone: the hub takes a
      // runner's token only from the cell that serves its session's client.
      if (kind === "runner" && this.identity) headers[CELL_HEADER] = this.identity.token;
      const took = Date.now();
      if (kind === "runner") {
        this.runnersHeld++;
        res.once("close", () => this.runnersHeld--);
      }
      const up = httpsRequest(target, { method: req.method, agent: pool, headers, timeout: kind === "runner" ? 600_000 : 120_000 }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        // An answer that breaks off upstream breaks the caller's too (AFK-8181): ended cleanly, it would read whole.
        r.once("close", () => {
          if (!r.complete) res.destroy();
        });
        r.pipe(res);
      });
      // How long it waited here before going on (AFK-7287): a kept socket is
      // ready at once, and a fresh one once it has shaken hands.
      if (kind === "runner") {
        up.once("socket", (s) => {
          const ready = () => this.runnerWaited(Date.now() - took);
          if ((s as Socket).connecting) s.once("secureConnect", ready);
          else ready();
        });
      }
      up.on("timeout", () => up.destroy(new Error("the hub did not answer")));
      up.on("error", (e) => {
        if (res.writableEnded || res.destroyed) return;
        // Past its headers the caller can only hear a break, never words that would read as the answer's end.
        if (res.headersSent) {
          res.destroy();
          return;
        }
        res.writeHead(502, { "content-type": "text/plain" });
        res.end(`${e.message}\n`);
      });
      // The caller gone before the answer ended, the request upstream goes too, and its socket with it.
      res.once("close", () => {
        if (!res.writableFinished) up.destroy();
      });
      req.pipe(up);
    });
    // A pod's simulator pipe (AFK-965): the upgrade goes on to the hub with
    // the cell's token added, and the two connections are joined once the
    // hub has switched protocols. Every other upgrade is refused.
    if (kind === "runner") server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => this.forwardUpgrade(req, socket, head));
    server.listen(port, "0.0.0.0", () => log(`forwards ${kind} on :${port}`));
    return server;
  }

  forwardUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    if (!runnerUpgradable(req.method ?? "GET", req.url ?? "/") || !this.forwards) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || ["host", "x-afk-door", "x-afk-door-person", CELL_HEADER].includes(k)) continue;
      headers[k] = v;
    }
    if (this.identity) headers[CELL_HEADER] = this.identity.token;
    const up = httpsRequest(new URL(req.url ?? "/", this.cfg.machines), { method: "GET", agent: this.forwards, headers });
    up.on("upgrade", (res: IncomingMessage, upstream: Duplex, upHead: Buffer) => {
      const lines = [`HTTP/1.1 ${res.statusCode ?? 101} ${res.statusMessage ?? "Switching Protocols"}`];
      for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upHead.length) socket.write(upHead);
      if (head.length) upstream.write(head);
      upstream.on("error", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
      upstream.on("close", () => socket.destroy());
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    up.on("response", (res: IncomingMessage) => {
      socket.end(`HTTP/1.1 ${res.statusCode ?? 502} ${res.statusMessage ?? "Bad Gateway"}\r\nConnection: close\r\n\r\n`);
      res.resume();
    });
    up.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"));
    up.end();
  }

  /** A runner request that waited here past `RUNNER_WAIT_SAID_MS` is said, once a minute at most (AFK-7287). */
  runnerWaited(ms: number, now = Date.now()): void {
    const line = runnerWaitLine(ms, this.runnersHeld, this.runnerWaitSaidAt, now);
    if (!line) return;
    this.runnerWaitSaidAt = now;
    log(line, "warn");
  }

  // -------------------------------------------------------------------------

  /**
   * Its orders, applied. A poll's tasks start even where reconciling its
   * clients throws (AFK-1794), so each is held by the next poll's or hello's
   * list rather than dropped: the reconcile's error still ends the apply, and
   * the loop says hello again.
   */
  async apply(orders: Partial<CellOrders> & { refused?: string }): Promise<void> {
    // Refused (AFK-3358), the answer carries nothing to reconcile, only the chart to upgrade to.
    if (orders.refused) log(`refused by the hub: ${orders.refused}`, "warn");
    try {
      if (orders.clients) await this.reconcile(orders.clients, orders.released, orders.releasedAt);
    } catch (e) {
      for (const cmd of orders.commands ?? []) if (cmd.type === "task") void this.task(cmd);
      this.tasksStarted();
      // The chart still (AFK-6062): one the hub names to fix what threw is taken, and the round still ends without its mark.
      if (orders.chart !== undefined) await this.upgradeTo(orders.chart);
      throw e;
    }
    if (orders.gateway) {
      await this.reconcileGateway(orders.gateway).catch((e) => {
        this.gatewayError = (e as Error).message;
        this.gatewayCredentialsShort = null;
        log(`gateway: ${this.gatewayError}`);
      });
    }
    for (const cmd of orders.commands ?? []) if (cmd.type === "task") void this.task(cmd);
    this.tasksStarted();
    if (orders.sandboxes) await this.applyVerdicts(orders.sandboxes).catch((e) => log(`sessions: ${(e as Error).message}`, "warn"));
    if (orders.resizes) await this.applyResizes(orders.resizes);
    await this.releaseOrphanClaims().catch((e) => log(`warm claims: ${(e as Error).message}`, "warn"));
    if (orders.warm) await this.reconcileWarm(orders.warm).catch((e) => log(`warm pools: ${(e as Error).message}`, "warn"));
    if (orders.chart !== undefined) await this.upgradeTo(orders.chart);
  }

  /**
   * The fence release's node fence set (AFK-6291), kept to the cluster's
   * nodes: read every NODE_FENCE_MS, so a node a pool adds is in it within
   * that, about as long as its network takes to come up, and written only
   * where it differs. The release makes the set, and the agent may only
   * read and change that one, so one it can't find is said, never made.
   */
  async keepNodeFence(): Promise<void> {
    // One read at a time: a slow API's calls never pile up behind each other.
    if (this.nodeFenceBusy) return;
    this.nodeFenceBusy = true;
    try {
      await this.keepNodeFenceOnce();
    } finally {
      this.nodeFenceBusy = false;
    }
  }

  async keepNodeFenceOnce(): Promise<void> {
    const path = `/apis/crd.projectcalico.org/v1/namespaces/${this.cfg.namespace}/networksets/${NODE_FENCE_SET}`;
    let said: string;
    try {
      const nets = nodeFenceNets(await this.kube.list("/api/v1/nodes"));
      const set = await this.kube.get(path);
      if (!set) said = `the node fence's set ${NODE_FENCE_SET} isn't in ${this.cfg.namespace}: the fence release makes it`;
      else if (nets.length === 0) said = "no node has an address yet: the node fence's set is left as it is";
      else {
        const held: string[] = [...(set.spec?.nets ?? [])].sort();
        if (JSON.stringify(held) !== JSON.stringify(nets)) await this.kube.patch(path, { spec: { nets } });
        said = `the node fence holds ${nets.length} node addresses: ${nets.join(", ")}`;
      }
    } catch (e) {
      said = `the node fence's set wasn't kept: ${(e as Error).message}`;
    }
    if (said !== this.nodeFenceSaid) log(said, said.startsWith("the node fence holds") ? "info" : "warn");
    this.nodeFenceSaid = said;
  }

  /**
   * Read what its last life recorded of its checks, then record each change
   * (AFK-7730): before its first hello, so a hub's adopt finds what that
   * life kept, and before any check of its own.
   */
  async recordChecks(): Promise<void> {
    await this.checkRecord.load().catch((e) => log(`its record of checks wasn't read: ${(e as Error).message}`, "warn"));
    this.checkRecord.start();
  }

  async loop(): Promise<never> {
    this.ownMemory.start();
    sayOwnMemoryAtStart();
    await this.ensureIdentity();
    await this.recordChecks();
    this.forwarder("zot", 8081);
    this.forwarder("openbao", 8200);
    this.treeForwarder();
    this.admissionWebhook();
    if (this.cfg.sessions) this.forwarder("runner", RUNNER_PORT);
    if (this.cfg.sessions) this.pushForwarder();
    if (this.cfg.gateway && this.cfg.fencedBuildkit) void this.steps.start({ host: this.cfg.gateway.host, port: GATEWAY.proxyPort }).catch((e) => log((e as Error).message, "warn"));
    if (this.cfg.nodeFence) {
      void this.keepNodeFence();
      setInterval(() => void this.keepNodeFence(), NODE_FENCE_MS).unref();
    }
    if (this.cfg.gateway) {
      setInterval(() => void this.shipGatewayLog().catch((e) => log(`gateway log: ${(e as Error).message}`, "warn")), 10_000).unref();
    }
    for (;;) {
      // Being replaced (AFK-4382), it takes no task that would die with it: the hub asks the agent that comes back.
      if (holdsOff(this.replacing, Date.now())) {
        await sleep(1_000);
        continue;
      }
      if (this.replacing !== null) {
        log("not replaced after its upgrade: polling again", "warn");
        this.replacing = null;
      }
      try {
        await this.round();
        await sleep(1_000);
      } catch (e) {
        log((e as Error).message);
        this.helloAt = 0;
        await sleep(5_000);
      }
    }
  }

  /**
   * One round: a hello where one is due, a poll, and the orders of each
   * applied, then the mark that it took them (AFK-6062). Anything that
   * throws ends the round without its mark.
   */
  async round(): Promise<void> {
    try {
      await this.oneRound();
    } finally {
      // Its orders' tasks that never started are the hub's to hand again (AFK-4589), so an extra poll may go.
      if (this.ordersOpen) this.tasksStarted();
    }
  }

  async oneRound(): Promise<void> {
    await this.renewIfDue();
    void this.readWebhookPathIfDue();
    if (this.helloDue()) {
      await this.apply(await this.ordersOf(() => this.hello()));
      await this.syncWildcard().catch((e) => log(`wildcard: ${(e as Error).message}`, "warn"));
      // Before the first sweep, and before the first poll brings a hub's asks again (AFK-4200).
      if (!this.rewatched) {
        this.rewatched = true;
        await this.rewatchCheckPods().catch((e) => log(`check pods watched again: ${(e as Error).message}`, "warn"));
      }
      await this.sweepCheckPods().catch((e) => log(`check pods: ${(e as Error).message}`, "warn"));
      await this.sweepClickOpRuns().catch((e) => log(`click op runs: ${(e as Error).message}`, "warn"));
      await this.sweepBuildPods().catch((e) => log(`build pods: ${(e as Error).message}`, "warn"));
      try {
        this.keeps?.sweep();
      } catch (e) {
        log(`keeps: ${(e as Error).message}`, "warn");
      }
      this.helloAt = Date.now();
      log(`hello: ${this.cfg.displayName} at chart ${this.cfg.chartVersion}, serving ${this.served.size}`);
    }
    await this.idleBuildKit().catch((e) => log(`BuildKit: ${(e as Error).message}`, "warn"));
    const sessions = await this.sessionReport().catch((e) => {
      log(`sessions: ${(e as Error).message}`);
      return null;
    });
    // The tasks it holds (AFK-1794), read once no extra poll is out: one it was handed and doesn't hold, its hub fails as lost.
    const orders = await this.ordersOf(() => {
      const body: CellPoll = { ...(sessions ? { sessions } : {}), tasks: [...this.held] };
      return this.call(this.cfg.machines, "/api/cells/agent/poll", body, true, POLL_TIMEOUT_MS);
    });
    if (sessions?.oomKills) this.oomKillsTaken(sessions.oomKills.map((k) => k.key));
    if (sessions?.resized) for (const r of sessions.resized) this.resizedPending.delete(r.key);
    await this.sendPodEnds();
    await this.apply(orders);
    void this.markOrders();
  }

  /**
   * Its mark (AFK-6062), at most once a minute. Not waited on, so a write
   * that hangs never slows the round, and one that fails is only logged.
   */
  markOrders(now = Date.now()): Promise<void> | null {
    if (now - this.markedAt < ORDERS_MARK_MS) return null;
    this.markedAt = now;
    return this.kube
      .apply(`/api/v1/namespaces/${this.cfg.namespace}/configmaps/${ORDERS_MARK}`, ordersMark(this.cfg, new Date(now), this.unsignedRefused))
      .then(
        () => {},
        (e) => log(`its orders' mark: ${(e as Error).message}`, "warn"),
      );
  }
}

/**
 * The released clients whose release is no newer than when the hub last gave
 * this cell the client (AFK-3227): the newest stamp on any of its namespaces,
 * against the release's own time, both on the hub's clock. A namespace with
 * no stamp, made by an agent from before, counts from when it was made, on
 * the cluster's clock: a release older than the namespace can't have meant
 * it. A release with no time is from a hub from before, which held, so it
 * deletes as it always did.
 */
export function staleReleases(ns: Record<string, any>[], released: Set<string>, releasedAt: Record<string, string>): string[] {
  const since = new Map<string, number>();
  for (const n of ns) {
    const clientId = n.metadata?.labels?.[CLIENT_LABEL];
    const at = Date.parse(n.metadata?.annotations?.[SERVED_SINCE] ?? n.metadata?.creationTimestamp ?? "");
    if (clientId && released.has(clientId) && !Number.isNaN(at)) since.set(clientId, Math.max(at, since.get(clientId) ?? at));
  }
  return [...since].filter(([clientId, at]) => {
    const rel = Date.parse(releasedAt[clientId] ?? "");
    return !Number.isNaN(rel) && rel <= at;
  }).map(([clientId]) => clientId).sort();
}

/** How long its probe pod has to print its first line, how often it is read, and how long its resize has to land (AFK-2628). */
const PROBE_START_MS = Number(process.env.CELL_PROBE_START_MS ?? 180_000);
const PROBE_READ_MS = Number(process.env.CELL_PROBE_READ_MS ?? 2_000);
const PROBE_RESIZE_MS = Number(process.env.CELL_PROBE_RESIZE_MS ?? 60_000);
/** How long a session's resize is watched before it is given up (AFK-2628). */
const RESIZE_WATCH_MS = 15 * 60_000;

/** What starts a probe again: the version, each node's kubelet and kernel (AFK-6628), and whether its pool has a node. */
export function probeKey(version: string | null, nodes: CellClusterNode[]): string {
  return JSON.stringify([version, nodes.map((n) => `${n.pool}:${n.kubelet}${n.kernel ? `:${n.kernel}` : ""}`).sort().filter((v, i, a) => a.indexOf(v) === i)]);
}

/** Whether a task answered as a check that made no pod (AFK-13521): one reused, whose needers the hub asks for at once. */
export function madeNoPod(action: string, answered: CellTaskReport | null): boolean {
  return action === "check" && !!answered?.ok && !!(answered.result as { reused?: unknown } | undefined)?.reused;
}

// ---------------------------------------------------------------------------
// What a node's DaemonSets take of it (AFK-6479).

/**
 * What a node's DaemonSets take of it (AFK-6479): the memory requests of
 * every DaemonSet whose pods the scheduler puts on that node, which no
 * session's pod can be given beside them. Read from the DaemonSets'
 * templates under the fence's cluster-wide read, never from a running pod
 * (AFK-1530): each template is reduced here to a byte figure, and nothing
 * else of it is kept, logged or sent.
 */

/** The taints the DaemonSet controller tolerates on every DaemonSet pod by itself: a node's conditions, never a pool's. */
const CONDITION_TAINT = /^node\.kubernetes\.io\//;

/** Whether one toleration tolerates one taint, as the scheduler reads them. */
function tolerates(t: Record<string, any>, taint: Record<string, any>): boolean {
  if (t.effect && t.effect !== taint.effect) return false;
  if (t.operator === "Exists") return !t.key || t.key === taint.key;
  return t.key === taint.key && (t.value ?? "") === (taint.value ?? "");
}

/** Whether one of a required node affinity's expressions holds of a node: by its labels, or by its name for `matchFields`. */
function holds(e: Record<string, any>, value: string | undefined): boolean {
  const values: string[] = Array.isArray(e.values) ? e.values.map(String) : [];
  switch (e.operator) {
    case "In":
      return value !== undefined && values.includes(value);
    case "NotIn":
      return value === undefined || !values.includes(value);
    case "Exists":
      return value !== undefined;
    case "DoesNotExist":
      return value === undefined;
    case "Gt":
    case "Lt": {
      const [n, v] = [Number(value), Number(values[0])];
      if (value === undefined || !Number.isInteger(n) || !Number.isInteger(v)) return false;
      return e.operator === "Gt" ? n > v : n < v;
    }
    default:
      return false;
  }
}

/** Whether a DaemonSet's pod template lands on this node: its nodeSelector, its required node affinity, and every NoSchedule or NoExecute taint tolerated. */
export function daemonLands(template: Record<string, any>, node: Record<string, any>): boolean {
  const spec = template?.spec ?? {};
  const labels: Record<string, string> = node?.metadata?.labels ?? {};
  if (!Object.entries((spec.nodeSelector ?? {}) as Record<string, string>).every(([k, v]) => labels[k] === v)) return false;
  const terms: Record<string, any>[] = spec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms ?? [];
  if (terms.length > 0) {
    const fields: Record<string, string> = { "metadata.name": String(node?.metadata?.name ?? "") };
    const met = terms.some(
      (term) =>
        ((term.matchExpressions ?? []).length > 0 || (term.matchFields ?? []).length > 0) &&
        (term.matchExpressions ?? []).every((e: Record<string, any>) => holds(e, labels[e.key])) &&
        (term.matchFields ?? []).every((e: Record<string, any>) => holds(e, fields[e.key])),
    );
    if (!met) return false;
  }
  const tolerations: Record<string, any>[] = spec.tolerations ?? [];
  return ((node?.spec?.taints ?? []) as Record<string, any>[])
    .filter((taint) => taint.effect !== "PreferNoSchedule" && !CONDITION_TAINT.test(String(taint.key ?? "")))
    .every((taint) => tolerations.some((t) => tolerates(t, taint)));
}

/**
 * A resource the scheduler counts requests of (AFK-13231): memory in bytes,
 * or CPU in millicores, each read from a quantity by `of`. `unnamed` is what
 * a container naming neither a request nor a limit of it counts, as a
 * namespace's LimitRange gives it one; 0 unless named.
 */
export interface Counted {
  key: "memory" | "cpu";
  of: (q: string) => number;
  unnamed?: number;
}

/** CPU, counted in millicores (AFK-13231). */
export const CPU: Counted = { key: "cpu", of: cpuMillisOf };

const memoryIn = (bytes: (q: string) => number): Counted => ({ key: "memory", of: bytes });

/**
 * What a pod template requests of a resource, as the scheduler counts it:
 * its containers' and native sidecars' requests (a limit standing in where
 * it names no request), or its largest ordinary init container where that
 * is more, plus its overhead.
 */
export function templateRequest(template: Record<string, any>, res: Counted): number {
  const read = (c: Record<string, any>) => {
    const q = c?.resources?.requests?.[res.key] ?? c?.resources?.limits?.[res.key];
    if (q === undefined || q === null) return res.unnamed ?? 0;
    try {
      return res.of(String(q));
    } catch {
      return 0;
    }
  };
  const spec = template?.spec ?? {};
  const inits: Record<string, any>[] = spec.initContainers ?? [];
  const running = [...(spec.containers ?? []), ...inits.filter((c) => c.restartPolicy === "Always")].reduce((n: number, c: Record<string, any>) => n + read(c), 0);
  const init = Math.max(0, ...inits.filter((c) => c.restartPolicy !== "Always").map(read));
  const overhead = spec.overhead?.[res.key] ? read({ resources: { requests: { [res.key]: spec.overhead[res.key] } } }) : 0;
  return Math.max(running, init) + overhead;
}

/** The memory a pod template requests, as {@link templateRequest} counts it. */
export function templateRequestBytes(template: Record<string, any>, bytes: (q: string) => number): number {
  return templateRequest(template, memoryIn(bytes));
}

/** How long a check pod's read of its cluster's room stands for the pods made after it (AFK-10860). */
export const CHECK_ROOM_READ_MS = 30_000;

/** How many check stops an agent keeps for runs not yet ended (AFK-14879): far more than a cell checks at once. */
export const STOPS_KEPT = 1_000;

/** A check's answer where the hub stopped it before its pod was made (AFK-14879). */
export const STOPPED_UNMADE = "the hub stopped this check before its pod was made: another check of its landing failed first";

/** A cluster as a pod's room is read from (AFK-10860): its nodes, DaemonSets and own workloads, and the pod's RuntimeClass overhead. */
export interface RoomRead {
  nodes: Record<string, any>[];
  daemonSets: Record<string, any>[];
  workloads: Workload[];
  overhead?: number;
}

/**
 * What the largest node a pod lands on can give it of a resource (AFK-10860,
 * AFK-13231), as the scheduler would: the node's allocatable, less its
 * DaemonSets' requests and its share of the cluster's own workloads, as
 * {@link daemonRequestsByNode} and {@link workloadRequestsByNode} count
 * them, less the pod's RuntimeClass overhead. Null where no node it lands on
 * is up, as a pool scaling from nothing has none.
 */
export function podRoom(pod: Record<string, any>, cluster: RoomRead, res: Counted): number | null {
  const { nodes, daemonSets, workloads, overhead = 0 } = cluster;
  const names: string[] = nodes.map((n) => n?.metadata?.name).filter((n): n is string => typeof n === "string");
  const landing = nodes.filter((n) => typeof n?.metadata?.name === "string" && daemonLands(pod, n));
  if (landing.length === 0) return null;
  const counted = { key: res.key, of: res.of };
  const daemons = daemonRequestsByNode(daemonSets, nodes, names, counted);
  const held = workloadRequestsByNode(workloads, nodes, names, { res: counted, daemons });
  const room = (n: Record<string, any>) => res.of(String(n?.status?.allocatable?.[res.key] ?? "0")) - (daemons.get(n.metadata.name) ?? 0) - (held.get(n.metadata.name) ?? 0);
  return Math.max(...landing.map(room)) - overhead;
}

/** The memory the largest node a pod lands on can give it, as {@link podRoom} reads it. */
export function podRoomBytes(pod: Record<string, any>, cluster: RoomRead, bytes: (q: string) => number): number | null {
  return podRoom(pod, cluster, memoryIn(bytes));
}

/**
 * A pod's memory request clamped at `roomBytes` (AFK-10860): where what it
 * requests, as {@link templateRequestBytes} counts it, is more, each
 * container's request is cut in the same proportion, to whole MiB, and every
 * limit is kept, so it is scheduled and can still use what its node has.
 * What it declared and asks, or null where it fits or the room is nothing.
 */
export function clampPodMemory(pod: Record<string, any>, roomBytes: number, bytes: (q: string) => number): CheckClamp | null {
  const declaredBytes = templateRequestBytes(pod, bytes);
  if (roomBytes <= 0 || declaredBytes <= roomBytes) return null;
  for (const c of [...(pod.spec?.initContainers ?? []), ...(pod.spec?.containers ?? [])] as Record<string, any>[]) cutRequest(c, roomBytes / declaredBytes, bytes);
  return { declaredBytes, askedBytes: templateRequestBytes(pod, bytes) };
}

/** A container's memory request, or its limit where it names none, times `share`, to whole MiB, its limit kept. */
function cutRequest(c: Record<string, any>, share: number, bytes: (q: string) => number): void {
  const q = c.resources?.requests?.memory ?? c.resources?.limits?.memory;
  if (q === undefined || q === null) return;
  const mib = Math.floor((bytes(String(q)) * share) / 2 ** 20);
  c.resources = { ...c.resources, requests: { ...(c.resources?.requests ?? {}), memory: `${mib}Mi` } };
}

/**
 * A pod's CPU request clamped at `roomMillis` (AFK-13231), as
 * {@link clampPodMemory} clamps its memory: where what it requests, as
 * {@link templateRequest} counts it, a container naming no CPU at
 * `unnamedMillis` (its namespace's LimitRange default), is more, each
 * container's request is cut in the same proportion, to whole millicores, and
 * every limit is kept. What it declared and asks, or null where it fits or
 * the room is nothing.
 */
export function clampPodCpu(pod: Record<string, any>, roomMillis: number, unnamedMillis: number): CheckClamp | null {
  const res = { ...CPU, unnamed: unnamedMillis };
  const declaredMillis = templateRequest(pod, res);
  if (roomMillis <= 0 || declaredMillis <= roomMillis) return null;
  for (const c of [...(pod.spec?.initContainers ?? []), ...(pod.spec?.containers ?? [])] as Record<string, any>[]) cutCpu(c, roomMillis / declaredMillis, unnamedMillis);
  return { declaredMillis, askedMillis: templateRequest(pod, res) };
}

/** A container's CPU request, or its limit, or `unnamed` where it names neither, times `share`, to whole millicores, its limit kept. */
function cutCpu(c: Record<string, any>, share: number, unnamed: number): void {
  const q = c.resources?.requests?.cpu ?? c.resources?.limits?.cpu;
  const millis = q === undefined || q === null ? unnamed : cpuMillisOf(q);
  if (millis <= 0) return;
  c.resources = { ...c.resources, requests: { ...(c.resources?.requests ?? {}), cpu: `${Math.max(1, Math.floor(millis * share))}m` } };
}

/** Each named node's DaemonSets' memory requests, by node name: what the scheduler gives them there before any session. */
export function daemonBytesByNode(daemonSets: Record<string, any>[], nodes: Record<string, any>[], names: Iterable<string>, bytes: (q: string) => number): Map<string, number> {
  return daemonRequestsByNode(daemonSets, nodes, names, memoryIn(bytes));
}

/** Each named node's DaemonSets' requests of a resource, by node name (AFK-13231). */
export function daemonRequestsByNode(daemonSets: Record<string, any>[], nodes: Record<string, any>[], names: Iterable<string>, res: Counted): Map<string, number> {
  const wanted = new Set(names);
  const sized = daemonSets.filter((d) => !d?.metadata?.deletionTimestamp).map((d) => ({ template: d?.spec?.template ?? {}, bytes: templateRequest(d?.spec?.template ?? {}, res) }));
  const out = new Map<string, number>();
  for (const n of nodes) {
    const name = n?.metadata?.name;
    if (!wanted.has(name)) continue;
    out.set(
      name,
      sized.filter((d) => d.bytes > 0 && daemonLands(d.template, n)).reduce((sum, d) => sum + d.bytes, 0),
    );
  }
  return out;
}

/** One of the cluster's own workloads (AFK-10742): its namespace, how many pods it runs, and the template each runs from. */
export interface Workload {
  namespace: string;
  replicas: number;
  template: Record<string, any>;
}

/**
 * Deployments, StatefulSets and CloudNativePG clusters as workloads: a
 * cluster's instances run its `resources` beside the nodeSelector and
 * tolerations its `affinity` names. One being deleted, or at no replicas,
 * runs nothing.
 */
export function clusterWorkloads(sets: Record<string, any>[], cnpg: Record<string, any>[]): Workload[] {
  const count = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  const live = (o: Record<string, any>) => !o?.metadata?.deletionTimestamp;
  return [
    ...sets.filter(live).map((d) => ({ namespace: String(d?.metadata?.namespace ?? ""), replicas: d?.spec?.replicas === undefined ? 1 : count(d.spec.replicas), template: d?.spec?.template ?? {} })),
    ...cnpg.filter(live).map((c) => ({
      namespace: String(c?.metadata?.namespace ?? ""),
      replicas: c?.spec?.instances === undefined ? 1 : count(c.spec.instances),
      template: { spec: { nodeSelector: c?.spec?.affinity?.nodeSelector, tolerations: c?.spec?.affinity?.tolerations, containers: [{ resources: c?.spec?.resources ?? {} }] } },
    })),
  ].filter((w) => w.replicas > 0);
}

/**
 * What kubeadm's etcd asks on a control-plane node that also runs pods, as a
 * kind node does (AFK-10742): a static pod, which no workload the agent may
 * read says, at kubeadm's default request. The control plane's other static
 * pods ask no memory.
 */
export const CONTROL_PLANE_BYTES = 100 * 2 ** 20;

/**
 * What kubeadm's control plane asks of CPU on such a node (AFK-13231), at
 * its default requests: etcd 100m, the API server 250m, the controller
 * manager 200m and the scheduler 100m.
 */
export const CONTROL_PLANE_MILLIS = 650;

/**
 * Each named node's share of the cluster's own workloads (AFK-10742), by
 * node name: no session can be given it beside them. Their pods are placed
 * as the scheduler spreads them, each on the node it could land on with the
 * most memory still free (its allocatable less its DaemonSets' and the pods
 * placed before it), the largest first, and a control-plane node its etcd
 * ({@link CONTROL_PLANE_BYTES}). Exact on a pool of one node; on more,
 * the largest node is never left holding pods that another could take.
 */
export function workloadBytesByNode(workloads: Workload[], nodes: Record<string, any>[], names: Iterable<string>, bytes: (q: string) => number, daemons: Map<string, number> = new Map()): Map<string, number> {
  return workloadRequestsByNode(workloads, nodes, names, { res: memoryIn(bytes), daemons });
}

/**
 * Each named node's share of the cluster's own workloads' requests of a
 * resource (AFK-13231), placed as {@link workloadBytesByNode} places them by
 * that resource, a control-plane node holding its static pods'
 * ({@link CONTROL_PLANE_MILLIS} of CPU).
 */
export function workloadRequestsByNode(workloads: Workload[], nodes: Record<string, any>[], names: Iterable<string>, by: { res: Counted; daemons?: Map<string, number> }): Map<string, number> {
  const { res } = by;
  const wanted = new Set(names);
  const { free, held } = nodesBeforeWorkloads(nodes, res, by.daemons ?? new Map());
  const pods = workloads
    .map((w) => ({ w, bytes: templateRequest(w.template, res), on: nodes.filter((n) => daemonLands(w.template, n)).map((n) => n?.metadata?.name) }))
    .filter((p) => p.bytes > 0 && p.on.length > 0)
    .flatMap((p) => Array.from({ length: p.w.replicas }, () => p))
    .sort((a, b) => b.bytes - a.bytes);
  for (const p of pods) {
    const to = p.on.reduce((a, b) => ((free.get(b) ?? 0) > (free.get(a) ?? 0) ? b : a));
    free.set(to, (free.get(to) ?? 0) - p.bytes);
    held.set(to, (held.get(to) ?? 0) + p.bytes);
  }
  return new Map([...held].filter(([name]) => wanted.has(name)));
}

/** Each node's room of a resource before the cluster's own workloads, and what a control plane's static pods hold of it (AFK-10742, AFK-13231). */
function nodesBeforeWorkloads(nodes: Record<string, any>[], res: Counted, daemons: Map<string, number>): { free: Map<string, number>; held: Map<string, number> } {
  const free = new Map<string, number>();
  const held = new Map<string, number>();
  const plane = res.key === "cpu" ? CONTROL_PLANE_MILLIS : CONTROL_PLANE_BYTES;
  for (const n of nodes) {
    const name = n?.metadata?.name;
    if (typeof name !== "string") continue;
    const etcd = "node-role.kubernetes.io/control-plane" in (n?.metadata?.labels ?? {}) ? plane : 0;
    free.set(name, res.of(String(n?.status?.allocatable?.[res.key] ?? "0")) - (daemons.get(name) ?? 0) - etcd);
    held.set(name, etcd);
  }
  return { free, held };
}

/**
 * The cluster's nodes with their CPU in millicores (AFK-13336), counted as
 * their memory is: each one's allocatable, and, where they were read, its
 * DaemonSets' requests and its share of the cluster's own workloads', from
 * the same lists, so the hub can cut a session's CPU request to what a node
 * gives it.
 */
export function withNodeCpu(nodes: CellClusterNode[], raw: Record<string, any>[], daemonSets: Record<string, any>[] | null, workloads: Workload[] | null): CellClusterNode[] {
  const names = nodes.map((n) => n.name);
  const allocatable = new Map(raw.map((n) => [n?.metadata?.name, cpuMillisOf(n?.status?.allocatable?.cpu)]));
  const daemons = daemonSets ? daemonRequestsByNode(daemonSets, raw, names, CPU) : null;
  const held = workloads ? workloadRequestsByNode(workloads, raw, names, { res: CPU, daemons: daemons ?? new Map() }) : null;
  return nodes.map((n) => ({
    ...n,
    allocatableMillis: allocatable.get(n.name) ?? 0,
    ...(daemons ? { daemonMillis: daemons.get(n.name) ?? 0 } : {}),
    ...(held ? { workloadMillis: held.get(n.name) ?? 0 } : {}),
  }));
}

/** What a cluster report says, its time aside, to tell whether it changed. */
function clusterKey(c: CellCluster | null): string {
  if (!c) return "";
  const { at: _at, ...rest } = c;
  return JSON.stringify(rest);
}

/** A pod's resize the kubelet holds (`PodResizePending`): deferred until there is room, or infeasible on its node; null where none is. */
export function resizePending(pod: Record<string, any>): "deferred" | "infeasible" | null {
  const c = (pod.status?.conditions ?? []).find((x: any) => x.type === "PodResizePending" && x.status === "True");
  if (!c) return null;
  return c.reason === "Infeasible" ? "infeasible" : "deferred";
}

/** A container's resources with its memory request raised to `bytes`, in MiB, never past its limit; every other resource kept, as a resize must name them. */
export function withMemoryRequest(resources: { requests?: Record<string, string>; limits?: Record<string, string> }, bytes: number): { requests: Record<string, string>; limits: Record<string, string> } {
  const limit = resources.limits?.memory ? bytesOf(resources.limits.memory) : Infinity;
  const mib = Math.floor(Math.min(bytes, limit) / 2 ** 20);
  return { requests: { ...(resources.requests ?? {}), memory: `${mib}Mi` }, limits: { ...(resources.limits ?? {}) } };
}

/** What a list of unclaimed clients says, to tell whether it changed. */
function unclaimedKey(u: CellUnclaimed[] | null): string {
  return u ? JSON.stringify(u) : "";
}

/** How full Zot's disk may get, in percent, before the agent logs it at each hello and its hub wakes the ops manager (AFK-1813). */
export const REGISTRY_DISK_WARN_PCT = 80;

/** `df -Pk`'s line for one mount, as a reading; null where it doesn't parse. */
export function parseDf(stdout: string, at: string): CellDisk | null {
  const cols = (stdout.trim().split("\n").at(-1) ?? "").trim().split(/\s+/);
  if (cols.length < 6) return null;
  const [size, used] = [Number(cols[1]), Number(cols[2])];
  if (!Number.isFinite(size) || !Number.isFinite(used) || size <= 0 || used < 0) return null;
  return { usedBytes: used * 1024, sizeBytes: size * 1024, at };
}

/** The line to log for a reading past {@link REGISTRY_DISK_WARN_PCT}; null below it. */
export function registryDiskLine(disk: CellDisk): string | null {
  const pct = Math.round((disk.usedBytes / disk.sizeBytes) * 100);
  if (pct < REGISTRY_DISK_WARN_PCT) return null;
  const gb = (b: number) => `${(b / 2 ** 30).toFixed(1)} GB`;
  return `disk ${pct}% full (${gb(disk.usedBytes)} of ${gb(disk.sizeBytes)}): a build's push may not fit`;
}

/** Where a BuildKit pod's `disk` sidecar mounts its state (AFK-6222). */
export const BUILDKIT_STATE = "/state";
/** The share of a BuildKit's disk a build takes its turn with free, pruning or remaking to make it (AFK-6222): the half one build's working set needs (AFK-1406), and on the open BuildKit, whose GC caps the cache only at the disk's own size, all that holds its cache (AFK-9644). */
export const BUILDKIT_ROOM = 0.5;

const gib = (b: number) => `${(b / 2 ** 30).toFixed(1)} GB`;

/** A BuildKit's disk as {@link Agent.readBuildkitDisk} reads it: on a filesystem its claim shares, what that filesystem has free besides, which stays in the agent. */
export type BuildkitDiskRead = Omit<BuildkitDisk, "kind" | "clientId" | "made"> & { sharedFreeBytes?: number };

/**
 * How much larger than its claim a BuildKit's filesystem reads before the
 * claim is taken to share it (AFK-14836). A claim with a size of its own
 * (a cloud disk) reads at or a little under its capacity, for the
 * filesystem's own overhead, and a claim growing reads under its new request
 * until the disk grows; so a filesystem half as large again as the larger of
 * the two can only be one the claim shares, as local-path's directory on a
 * node shares the node's disk.
 */
export const SHARED_DISK_PAST = 1.5;

/**
 * The size a BuildKit's disk is read at where df reads a filesystem its
 * claim shares (AFK-14836): the larger of the claim's request and capacity.
 * Null where it doesn't share one, where the claim is missing (a fenced
 * BuildKit whose state is in its memory) or its size can't be read: df's
 * figures stand then.
 */
export function sharedClaimBytes(df: Pick<CellDisk, "sizeBytes">, claim: Record<string, any> | null): number | null {
  const sizes = [claim?.spec?.resources?.requests?.storage, claim?.status?.capacity?.storage].flatMap((q) => {
    try {
      return typeof q === "string" ? [bytesOf(q)] : [];
    } catch {
      return [];
    }
  });
  const size = sizes.length > 0 ? Math.max(...sizes) : 0;
  return size > 0 && df.sizeBytes > size * SHARED_DISK_PAST ? size : null;
}

/**
 * Whether a BuildKit the prune left short is remade on an empty disk. A
 * sandboxed cell's fenced BuildKit keeps its state in its memory, and the
 * open one's disk is the chart's: neither is. Nor is one on a filesystem its
 * claim shares whose disk can't be read after the prune, since a new claim
 * lands on the same filesystem (AFK-14836).
 */
export function remakesShort(d: { fenced: boolean; sandbox: boolean; readAfter: boolean; shared: boolean }): boolean {
  return d.fenced && !d.sandbox && (d.readAfter || !d.shared);
}

/** The bytes `du -sk` says a path holds; null where its output doesn't read as a size. */
function kbOf(out: string): number | null {
  const kb = Number(out.trim().split(/\s+/)[0]);
  return out.trim() !== "" && Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
}

/** `buildctl du --format '{{json .}}'`'s records, totalled: Shared apart from the rest; null where it doesn't parse. */
export function parseBuildkitDu(stdout: string): { sharedBytes: number; privateBytes: number } | null {
  let records: unknown;
  try {
    records = JSON.parse(stdout.trim() || "null");
  } catch {
    return null;
  }
  if (!Array.isArray(records)) return null;
  let sharedBytes = 0;
  let privateBytes = 0;
  for (const r of records as Record<string, unknown>[]) {
    const size = Number(r?.Size ?? r?.size ?? 0);
    if (!Number.isFinite(size) || size <= 0) continue;
    if (r?.Shared === true || r?.shared === true) sharedBytes += size;
    else privateBytes += size;
  }
  return { sharedBytes, privateBytes };
}

/** `buildctl prune`'s arguments ({@link Agent.pruneBuildkit}): one filter, its terms ANDed, takes every record but those `keep` names. */
export function pruneArgsOf(addr: string, freeMb: number, keep: string[]): string[] {
  const filter = keep.length > 0 ? ["--filter", keep.map((id) => `id!=${id}`).join(",")] : [];
  return ["--addr", addr, "prune", "--all", "--verbose", "--keep-storage", String(freeMb), "--free-storage", String(freeMb), ...filter];
}

const APT_UPGRADE = /\bapt-get\b[^&|;]*\bupgrade\b/;

/**
 * The apt-get upgrade records of `buildctl du` that the open BuildKit's
 * prune leaves (AFK-9644): each step running `apt-get upgrade`, options between the two
 * words or not, used since the UTC day began. The release train keys those
 * steps to the day (`AFK_APT_DAY`, AFK-7910), and a later build that day
 * takes them from the cache without loading them, so BuildKit, which
 * prunes first what was used longest ago and least often, took them first,
 * and the day's later releases ran the upgrade again. Their parent steps
 * stay with them, since BuildKit prunes no record another holds.
 * Yesterday's go as any record does.
 */
export function dayKeptOf(stdout: string, now: Date): string[] {
  let records: unknown;
  try {
    records = JSON.parse(stdout.trim() || "null");
  } catch {
    return [];
  }
  if (!Array.isArray(records)) return [];
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const kept: string[] = [];
  for (const r of records as Record<string, unknown>[]) {
    const id = String(r?.id ?? r?.ID ?? "");
    const description = String(r?.description ?? r?.Description ?? "");
    const used = Date.parse(String(r?.lastUsedAt ?? r?.LastUsedAt ?? r?.createdAt ?? r?.CreatedAt ?? ""));
    // An id is a filter's value, so only one that reads as BuildKit's own goes into it.
    if (/^[a-z0-9]+$/i.test(id) && APT_UPGRADE.test(description) && used >= day) kept.push(id);
  }
  return kept;
}

/** The annotation on the open BuildKit's Deployment that a release's turn writes (AFK-12695): {@link ReleaseStamp}, as JSON. */
export const RELEASE_STAMP = "afk.dev-squad.com/last-release";

/** The newest release's turn on the open BuildKit (AFK-12695): when it began and, once it has, ended, and the records its prune left. */
export interface ReleaseStamp {
  at: string;
  until?: string;
  kept: string[];
}

/** What a turn on the open BuildKit holds ({@link Agent.makeRoom}): whether it builds a release, the stamp the release before it left, read once as the turn began, and when it began. */
export interface OpenTurn {
  release: boolean;
  stamp: ReleaseStamp | null;
  at: string;
}

/**
 * The records the open BuildKit's prune leaves, by why: today's apt-get
 * upgrades ({@link dayKeptOf}); those the newest release used or made, inside
 * its own turn, which no other build shares (`recent`); and those an earlier
 * release's prune left, which `buildctl du` still lists and no record of the
 * newest release's has superseded (`carried`). A cached build never loads a
 * record again, so a record keeps the time of the build that made it, and
 * only what each release left, carried on, holds it through the releases
 * that take it from the cache (AFK-12695). A record of the newest release's
 * supersedes a carried one with the same description in the same stage, the
 * step rebuilt ({@link stageOf}), so what is carried stays about one
 * release's own records, and every other build's go as BuildKit chooses.
 */
export interface BuildkitKept {
  day: string[];
  recent: string[];
  carried: string[];
}

export const NOTHING_KEPT: BuildkitKept = { day: [], recent: [], carried: [] };

/** A turn that builds no release, and reads no stamp: every fenced BuildKit's. */
export const NOT_A_RELEASE: OpenTurn = { release: false, stamp: null, at: "" };

/** Every id a {@link BuildkitKept} names, once. */
export const keptIds = (k: BuildkitKept): string[] => [...new Set([...k.day, ...k.recent, ...k.carried])];

/** A {@link ReleaseStamp} as the annotation holds it; null where it doesn't read as one. */
export function releaseStampOf(annotation: unknown): ReleaseStamp | null {
  const v = jsonOf(annotation) as Partial<ReleaseStamp> | null;
  if (typeof v?.at !== "string" || !Array.isArray(v.kept)) return null;
  if (!Number.isFinite(Date.parse(v.at))) return null;
  const until = typeof v.until === "string" && Number.isFinite(Date.parse(v.until)) ? { until: v.until } : {};
  return { at: v.at, ...until, kept: v.kept.filter(isRecordId) };
}

/** A string parsed as JSON; null where it isn't a string or doesn't parse. */
function jsonOf(text: unknown): unknown {
  try {
    return typeof text === "string" ? JSON.parse(text.trim() || "null") : null;
  } catch {
    return null;
  }
}

/** An id is a filter's value, so only one that reads as BuildKit's own goes into it. */
const isRecordId = (id: unknown): id is string => typeof id === "string" && /^[a-z0-9]+$/i.test(id);

/** The first of a record's fields that is set, as `buildctl du` names it in either case. */
const fieldOf = (r: Record<string, unknown>, ...names: string[]): unknown => names.map((n) => r?.[n]).find((v) => v !== undefined && v !== null);

/** One of `buildctl du`'s records, as {@link keptOf} reads it. */
interface DuRecord {
  id: string;
  description: string;
  used: number;
  parents: string[];
}

/** `buildctl du`'s records by id, each with its description, its parents and when it was last used, or made where it never was; none where it doesn't parse. */
function duRecordsOf(stdout: string): DuRecord[] {
  const records = jsonOf(stdout);
  if (!Array.isArray(records)) return [];
  return (records as Record<string, unknown>[])
    .map((r) => ({
      id: String(fieldOf(r, "id", "ID") ?? ""),
      description: String(fieldOf(r, "description", "Description") ?? ""),
      used: Date.parse(String(fieldOf(r, "lastUsedAt", "LastUsedAt", "createdAt", "CreatedAt") ?? "")),
      parents: [fieldOf(r, "parents", "Parents") ?? []].flat().map(String),
    }))
    .filter((r) => isRecordId(r.id));
}

/** A step's own label in a build's description, `[linux/amd64 build 19/19]`, which names its platform, where the build has several, and its stage. */
const STEP_LABEL = /^\[(.+?)\s+\d+\/\d+\]/;

/**
 * The platform and stage a record was built in, `linux/amd64 build`, read
 * from the nearest description up its first parents that labels its step;
 * null where none does, or a parent is missing (AFK-13933). An exec's record
 * is described `mount / from exec <its command>` alone, so the amd64 and
 * arm64 records of one step share a description, and only their parents
 * tell them apart.
 */
function stageOf(id: string, byId: ReadonlyMap<string, DuRecord>): string | null {
  const seen = new Set<string>();
  for (let r = byId.get(id); r && !seen.has(r.id); r = byId.get(r.parents[0] ?? "")) {
    seen.add(r.id);
    const label = STEP_LABEL.exec(r.description);
    if (label) return label[1].replace(/\s+/g, " ");
  }
  return null;
}

/** Whether `newer` rebuilt `older`'s step: the same description in the same stage, or in any where either's stage can't be read. */
function rebuilds(newer: DuRecord, older: DuRecord, byId: ReadonlyMap<string, DuRecord>): boolean {
  if (newer.description !== older.description) return false;
  const [a, b] = [stageOf(newer.id, byId), stageOf(older.id, byId)];
  if (a === null || b === null) return true;
  return a === b;
}

/** The records of `buildctl du` the open BuildKit's prune leaves ({@link BuildkitKept}); `stamp` null keeps only today's upgrades. */
export function keptOf(stdout: string, now: Date, stamp: ReleaseStamp | null): BuildkitKept {
  const day = dayKeptOf(stdout, now);
  if (!stamp) return { day, recent: [], carried: [] };
  const all = duRecordsOf(stdout);
  const records = all.filter((r) => !day.includes(r.id));
  // A release's turn holds its BuildKit alone, so what it used or made between `at` and `until` is its own; a turn with no end read reaches to now.
  const [from, to] = [Date.parse(stamp.at), Date.parse(stamp.until ?? "") || Infinity];
  const newest = records.filter((r) => r.used >= from && r.used <= to);
  const recent = [...new Set(newest.map((r) => r.id))];
  // A carried record goes only where the newest release rebuilt its step, on its own platform: another platform's record of the step is described the same (AFK-13933).
  const byId = new Map(all.map((r) => [r.id, r]));
  const rebuilt = (r: DuRecord) => r.description !== "" && newest.some((n) => rebuilds(n, r, byId));
  const carried = records.filter((r) => stamp.kept.includes(r.id) && !recent.includes(r.id) && !rebuilt(r)).map((r) => r.id);
  return { day, recent, carried: [...new Set(carried)] };
}

/** The keeps of each prune a turn runs, while room still falls short: all it keeps, then without earlier releases' records, then without the newest release's (AFK-12695). */
export function keepPasses(k: BuildkitKept): BuildkitKept[] {
  const passes = [k];
  if (k.carried.length > 0) passes.push({ ...k, carried: [] });
  if (k.recent.length > 0) passes.push({ ...k, carried: [], recent: [] });
  return passes;
}

/** What a pass of {@link Agent.pruneInPasses} says as it begins: what it leaves, and after a prune that fell short, how short; null where the first leaves nothing. */
export function passLineOf(named: string, pass: BuildkitKept, after: Pick<BuildkitDisk, "usedBytes" | "sizeBytes"> | null, room: number): string | null {
  const leaves = keptLineOf(pass);
  if (after) return `${named}'s prune left ${gib(after.sizeBytes - after.usedBytes)} free, short of the ${gib(room)} one build needs: pruning again, leaving ${leaves || "nothing"}`;
  return leaves ? `${named}'s prune leaves ${leaves}` : null;
}

/** What a prune leaves, as the build's output says it; empty where it leaves nothing. */
export function keptLineOf(k: BuildkitKept): string {
  const n = (count: number, what: string) => `${count} ${what.replace("{s}", count === 1 ? "" : "s")}`;
  const parts: string[] = [];
  if (k.day.length > 0) parts.push(`today's ${n(k.day.length, "apt-get upgrade record{s}")}`);
  if (k.recent.length > 0) parts.push(`${n(k.recent.length, "record{s}")} the newest release used`);
  if (k.carried.length > 0) parts.push(`${n(k.carried.length, "record{s}")} earlier releases left`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "");
}

/** A BuildKit's reading as its build's output says it: df's figures, or on a filesystem its claim shares the claim's ({@link sharedClaimBytes}), then what the cache's records hold, and what is outside them. */
export function buildkitDiskLine(d: Pick<BuildkitDiskRead, "usedBytes" | "sizeBytes" | "sharedBytes" | "privateBytes" | "ingestBytes" | "sharedFreeBytes">): string {
  const pct = Math.round((d.usedBytes / d.sizeBytes) * 100);
  const parts = [`disk ${pct}% full (${gib(d.usedBytes)} of ${gib(d.sizeBytes)}, ${gib(Math.max(0, d.sizeBytes - d.usedBytes))} free)`];
  if (d.sharedFreeBytes !== undefined) parts[0] += ` as its claim reads it, on a filesystem it shares with ${gib(d.sharedFreeBytes)} free`;
  if (d.privateBytes !== null && d.sharedBytes !== null) {
    parts.push(`cache ${gib(d.privateBytes)} private and ${gib(d.sharedBytes)} shared`);
    parts.push(`${gib(Math.max(0, d.usedBytes - d.privateBytes - d.sharedBytes))} outside the cache's records`);
  } else parts.push("cache unread");
  if (d.ingestBytes !== null) parts.push(`ingests ${gib(d.ingestBytes)}`);
  return parts.join("; ");
}

/** One step of a buildctl build, as its plain progress says it (AFK-5146). */
export interface BuildStep {
  label: string;
  /** The platform its label names, `linux/amd64`; null for BuildKit's own steps. */
  platform: string | null;
  /** CACHED, a FROM that fetched layers, a step that ran, or one that said neither (still running, or failed). */
  outcome: "cached" | "pulled" | "ran" | "unsaid";
  seconds: number;
}

/**
 * A buildctl build's steps, read from its plain progress (AFK-5146): each
 * `#N` by the first line that names it, `CACHED` where BuildKit reused it,
 * pulled where it is a FROM that fetched or extracted layers, otherwise ran,
 * with its longest `DONE`. `exporting to image` is kept apart, its `DONE`s
 * summed, since the export and the push each end in one.
 */
export function buildStepsOf(output: string): { steps: BuildStep[]; exportSeconds: number } {
  const byId = new Map<string, BuildStep & { fetched: boolean; done: boolean }>();
  let exportSeconds = 0;
  for (const line of output.split("\n")) {
    const m = /^#(\d+) (.*?)\r?$/.exec(line);
    if (!m) continue;
    const [, id, rest] = m;
    let step = byId.get(id);
    if (!step) {
      step = { label: rest, platform: /^\[(linux\/[a-z0-9]+)[\s\]]/.exec(rest)?.[1] ?? null, outcome: "unsaid", seconds: 0, fetched: false, done: false };
      byId.set(id, step);
      continue;
    }
    const done = /^DONE (\d+(?:\.\d+)?)s$/.exec(rest);
    if (rest === "CACHED") step.outcome = "cached";
    else if (done) {
      if (step.label === "exporting to image") exportSeconds += Number(done[1]);
      step.seconds = Math.max(step.seconds, Number(done[1]));
      step.done = true;
    } else if (/^(extracting sha256:|sha256:[0-9a-f]+ [\d.]+[kMG]?B \/ )/.test(rest)) step.fetched = true;
  }
  const steps: BuildStep[] = [];
  for (const { fetched, done, ...step } of byId.values()) {
    if (step.label === "exporting to image") continue;
    if (step.outcome !== "cached" && done) step.outcome = fetched ? "pulled" : "ran";
    steps.push(step);
  }
  return { steps, exportSeconds };
}

/** A span as a timing line says it: `12m03s`, or `84.1s` under a minute. */
export function spanWords(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/**
 * One image's `⏱` line in its build's output and the agent's log (AFK-5146):
 * how long it took, in its steps and in its export and push; on each
 * platform how many steps ran, hit the cache or pulled; its slowest few;
 * and the cache's size before and after it, where read, since BuildKit's
 * GC runs between one image's build and the next.
 */
export function imageTimingLine(name: string, wallMs: number, output: string, cache: { before: number | null; after: number | null } | null = null): string {
  const { steps, exportSeconds } = buildStepsOf(output);
  const wall = wallMs / 1000;
  const parts = [`${name} took ${spanWords(wall)}: ${spanWords(Math.max(0, wall - exportSeconds))} in its steps, ${spanWords(exportSeconds)} in export and push`];
  const platforms = [...new Set(steps.map((s) => s.platform).filter((p): p is string => p !== null))].sort();
  for (const p of platforms) {
    const on = steps.filter((s) => s.platform === p);
    const n = (o: BuildStep["outcome"]) => on.filter((s) => s.outcome === o).length;
    parts.push(`${p} ${n("ran")} ran, ${n("cached")} cached, ${n("pulled")} pulled`);
  }
  const slowest = steps
    .filter((s) => (s.outcome === "ran" || s.outcome === "pulled") && s.seconds >= 1)
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, 3)
    .map((s) => `${s.label.length > 90 ? `${s.label.slice(0, 89)}…` : s.label} ${spanWords(s.seconds)}${s.outcome === "pulled" ? " (pulled)" : ""}`);
  parts.push(slowest.length > 0 ? `slowest: ${slowest.join(", ")}` : "no step took a second");
  if (cache) parts.push(`cache ${cache.before === null ? "unread" : gib(cache.before)} before, ${cache.after === null ? "unread" : gib(cache.after)} after`);
  return parts.join("; ");
}

/** A size as BuildKit's verbose listings print it (`1.234GB`, `512kB`, `0B`), in bytes; null where it isn't one. */
export function humanBytes(size: string): number | null {
  const m = /^([\d.]+)\s*([kKMGT]?)(i?)B$/.exec(size.trim());
  if (!m) return null;
  const base = m[3] ? 1024 : 1000;
  return Number(m[1]) * base ** ({ "": 0, k: 1, K: 1, M: 2, G: 3, T: 4 } as Record<string, number>)[m[2]];
}

/**
 * What `buildctl prune --verbose` took (AFK-5146), as one line: how many
 * records, how much, and the largest three by their description, since the
 * records a cached build never loads read as least recently used and go
 * first.
 */
export function pruneLineOf(stdout: string): string {
  const records: { description: string; bytes: number }[] = [];
  for (const block of stdout.split(/\n\s*\n/)) {
    const field = (name: string) => new RegExp(`^${name}:[ \\t]*(.*)$`, "m").exec(block)?.[1]?.trim();
    if (field("ID") === undefined) continue;
    records.push({ description: field("Description") || "(no description)", bytes: humanBytes(field("Size") ?? "") ?? 0 });
  }
  if (records.length === 0) return "took no record";
  const total = records.reduce((n, r) => n + r.bytes, 0);
  const largest = [...records]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 3)
    .map((r) => `${r.description.length > 90 ? `${r.description.slice(0, 89)}…` : r.description} (${gib(r.bytes)})`);
  return `took ${records.length} record${records.length === 1 ? "" : "s"}, ${gib(total)}; largest ${largest.join(", ")}`;
}

/** The BuildKit's running pods as a build's output names them (AFK-5146): each one's node and when it started. */
export function buildkitPodsLine(pods: Record<string, any>[]): string {
  const up = pods.filter((p) => p.status?.phase === "Running");
  if (up.length === 0) return "no pod read as running";
  return up
    .map((p) => {
      const at = typeof p.status?.startTime === "string" ? `, up since ${p.status.startTime.slice(0, 19).replace("T", " ")} UTC` : "";
      return `pod ${p.metadata?.name} on node ${p.spec?.nodeName ?? "unread"}${at}`;
    })
    .join("; ");
}

/** How often the agent reads its gateway replicas' memory (AFK-6687): the metrics API reads a pod about once a minute anyway. */
export const GATEWAY_MEMORY_LOOK_MS = 30_000;

/**
 * Each running gateway replica's memory (AFK-6687): its envoy's working set,
 * as the metrics API reads it (`usage.memory`, what `kubectl top` shows),
 * null where the API has no reading of the pod; the limit in the pod's own
 * spec, so a cell that sets its own is judged by it; and its envoy's last
 * OOM kill, its current termination or its last.
 */
/**
 * Whether every gateway pod mounts the revocations' own ConfigMap (AFK-7821),
 * so none reads the copy beside the config: each pod, whatever its phase, a
 * terminating one still draining included, and at least one.
 */
export function mountsRevoked(pods: Record<string, any>[]): boolean {
  return pods.length > 0 && pods.every((p) => (p.spec?.volumes ?? []).some((v: Record<string, any>) => v.configMap?.name === REVOKED_CONFIGMAP));
}

export function gatewayReplicasOf(pods: Record<string, any>[], metrics: Record<string, any>[]): GatewayReplicaMemory[] {
  const quantity = (q: unknown): number | null => {
    if (typeof q !== "string" && typeof q !== "number") return null;
    try {
      return bytesOf(q) || null;
    } catch {
      return null;
    }
  };
  const out: GatewayReplicaMemory[] = [];
  for (const pod of pods) {
    const name = String(pod.metadata?.name ?? "");
    if (!name || pod.status?.phase !== "Running" || pod.metadata?.deletionTimestamp) continue;
    const envoy = (pod.spec?.containers ?? []).find((c: Record<string, any>) => c.name === "envoy");
    const usage = (metrics.find((m) => m.metadata?.name === name)?.containers ?? []).find((c: Record<string, any>) => c.name === "envoy")?.usage?.memory;
    const status = (pod.status?.containerStatuses ?? []).find((c: Record<string, any>) => c.name === "envoy");
    const killed = [status?.state?.terminated, status?.lastState?.terminated].find((t: Record<string, any> | undefined) => t?.reason === "OOMKilled" && t.finishedAt);
    out.push({ pod: name, workingSetBytes: quantity(usage), limitBytes: quantity(envoy?.resources?.limits?.memory), oomKilledAt: killed ? String(killed.finishedAt) : null });
  }
  return out;
}

/**
 * The agent's own pod as its hello says it (AFK-5351): its `agent`
 * container's restarts, the instance before this one's end, and its memory
 * limit, from the pod `name`; `startedAt` is this process's start.
 */
export function agentPodOf(pod: Record<string, any>, name: string, startedAt: number): CellAgentPod {
  const status = (pod.status?.containerStatuses ?? []).find((c: Record<string, any>) => c.name === "agent");
  const spec = (pod.spec?.containers ?? []).find((c: Record<string, any>) => c.name === "agent");
  let limitBytes: number | null = null;
  try {
    limitBytes = spec?.resources?.limits?.memory ? bytesOf(spec.resources.limits.memory) || null : null;
  } catch {
    // A quantity this can't read: the restarts still count.
  }
  const t = status?.lastState?.terminated;
  const at = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    pod: name,
    startedAt: new Date(startedAt).toISOString(),
    restarts: typeof status?.restartCount === "number" ? status.restartCount : null,
    lastEnd: t ? { reason: at(t.reason), exitCode: typeof t.exitCode === "number" ? t.exitCode : null, startedAt: at(t.startedAt), finishedAt: at(t.finishedAt) } : null,
    limitBytes,
  };
}

/**
 * Each agent pod's log, as `read` reads one, and, where the kubelet has
 * restarted its agent, the log of the instance before this one too, where an
 * OOM kill's lead-up is (AFK-12618).
 */
export function agentLogReads<T>(pods: Record<string, any>[], read: (pod: Record<string, any>, previous: boolean) => Promise<T[]>): Promise<T[][]> {
  const restarted = (p: Record<string, any>) => (p.status?.containerStatuses ?? []).some((c: Record<string, any>) => c?.name === "agent" && Number(c.restartCount) > 0);
  return Promise.all(pods.flatMap((p) => [read(p, false), ...(restarted(p) ? [read(p, true)] : [])]));
}

/** How often the agent reads its own memory (AFK-12618): often enough to see a push that fills it within a minute. */
export const OWN_MEMORY_MS = 2_000;
/** How many minutes of its own peaks it keeps and says: a release build's bound, and its wait for BuildKit. */
export const OWN_MEMORY_MINUTES = 180;

/**
 * The agent's own memory from its cgroup's `memory.current` and
 * `memory.stat` (AFK-12618, AFK-14216): what it holds less its file pages,
 * active or not, which the kernel takes back before it kills for memory,
 * though `shmem` among them stays, since nothing can take it back. Not the
 * kubelet's working set, which keeps active file pages: a kept copy the
 * agent reads twice to make its image, hashing then pushing it, leaves the
 * copy's pages active long after the push. Null where any of the three can't be read as
 * a whole number.
 */
export function ownBytesOf(current: string, stat: string): number | null {
  const held = Number(current.trim());
  const file = /^file (\d+)$/m.exec(stat);
  const shmem = /^shmem (\d+)$/m.exec(stat);
  if (!file || !shmem) return null;
  if (!(Number.isSafeInteger(held) && held >= 0)) return null;
  return Math.max(0, held - Math.max(0, Number(file[1]) - Number(shmem[1])));
}

/**
 * The agent's own memory and what its cgroup holds beside it, in MiB, as
 * its log says them (AFK-14216): at its start, and once it has made a kept
 * copy's image, where page cache from the copy rises. Null where
 * {@link ownBytesOf} can't read them.
 */
export function ownMemoryWords(current: string, stat: string): string | null {
  const own = ownBytesOf(current, stat);
  if (own === null) return null;
  const mib = (n: number) => Math.round(n / 2 ** 20);
  const of = (k: string) => Number(new RegExp(`^${k} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
  return `its own memory ${mib(own)} MiB (anon ${mib(of("anon"))} MiB), beside ${mib(of("active_file"))} MiB of active and ${mib(of("inactive_file"))} MiB of inactive file pages it leaves out`;
}

/** Log {@link ownMemoryNow} as the agent starts, where its cgroup can be read. */
function sayOwnMemoryAtStart(): void {
  const memory = ownMemoryNow();
  if (memory) log(`started: ${memory}`);
}

/** {@link ownMemoryWords} read from the agent's own cgroup now, or null where it can't be. */
function ownMemoryNow(): string | null {
  try {
    return ownMemoryWords(readFileSync("/sys/fs/cgroup/memory.current", "utf8"), readFileSync("/sys/fs/cgroup/memory.stat", "utf8"));
  } catch {
    return null;
  }
}

/**
 * The agent's own memory, read from its cgroup every {@link OWN_MEMORY_MS}
 * and kept as each minute's highest {@link ownBytesOf}, the newest
 * {@link OWN_MEMORY_MINUTES} (AFK-12618). Its hello says them, so a staging
 * hub reads the agent's peak across a build it ran from the agent's own
 * cgroup rather than the metrics API's minute. Where its cgroup can't be
 * read, it keeps nothing and its hello says no peaks.
 */
export class OwnMemory {
  private readonly minutes = new Map<number, number>();
  private timer: ReturnType<typeof setInterval> | null = null;

  private readonly read: () => number | null;

  // A plain field, not a parameter property: the agent runs under Node's type stripping, which refuses one.
  constructor(read: () => number | null = () => ownBytesOf(readFileSync("/sys/fs/cgroup/memory.current", "utf8"), readFileSync("/sys/fs/cgroup/memory.stat", "utf8"))) {
    this.read = read;
  }

  /** One reading at `at`, kept where it is its minute's highest. */
  note(bytes: number, at = Date.now()): void {
    const minute = Math.floor(at / 60_000);
    if (bytes > (this.minutes.get(minute) ?? -1)) this.minutes.set(minute, bytes);
    for (const m of this.minutes.keys()) if (m <= minute - OWN_MEMORY_MINUTES) this.minutes.delete(m);
  }

  /** Read it now; quiet where the cgroup can't be read. */
  sample(at = Date.now()): void {
    let bytes: number | null = null;
    try {
      bytes = this.read();
    } catch {
      bytes = null;
    }
    if (bytes !== null) this.note(bytes, at);
  }

  start(): void {
    if (this.timer) return;
    this.sample();
    this.timer = setInterval(() => this.sample(), OWN_MEMORY_MS);
    this.timer.unref();
  }

  /** Each minute's peak, oldest first, its minute's start as ISO. */
  peaks(): { at: string; bytes: number }[] {
    return [...this.minutes.entries()].sort((a, b) => a[0] - b[0]).map(([m, bytes]) => ({ at: new Date(m * 60_000).toISOString(), bytes }));
  }
}

/** How often the agent looks at its session pods for OOM kills (AFK-1291). */
export const OOM_LOOK_MS = 15_000;

/**
 * The OOM kills a session pod's statuses show: each container, sidecars
 * included, whose current or last termination was `OOMKilled`. On cgroup v2
 * the kubelet kills the whole container (`memory.oom.group`), so a kill of
 * any process in it shows here; which process the kernel chose is only in
 * the node's kernel log, which the agent can't read.
 */
export function oomKillsOf(pod: Record<string, any>, session: string): CellOomKill[] {
  const limits = new Map<string, number | null>();
  for (const c of [...(pod.spec?.containers ?? []), ...(pod.spec?.initContainers ?? [])]) {
    let limit: number | null = null;
    try {
      limit = c.resources?.limits?.memory ? bytesOf(c.resources.limits.memory) : null;
    } catch {
      // A quantity this can't read: the kill is still a kill.
    }
    limits.set(c.name, limit);
  }
  const out: CellOomKill[] = [];
  for (const st of [...(pod.status?.containerStatuses ?? []), ...(pod.status?.initContainerStatuses ?? [])]) {
    for (const t of [st.state?.terminated, st.lastState?.terminated]) {
      if (t?.reason !== "OOMKilled" || !t.finishedAt) continue;
      if (out.some((k) => k.container === st.name && k.at === t.finishedAt)) continue;
      out.push({ session, container: String(st.name), at: String(t.finishedAt), limitBytes: limits.get(st.name) ?? null, exitCode: typeof t.exitCode === "number" ? t.exitCode : null });
    }
  }
  return out;
}

/** The scheduler's and the kubelet's DisruptionTarget reasons (AFK-2624), as the pod's end they name. */
const DISRUPTIONS: Record<string, PodEndReason> = {
  PreemptionByScheduler: "preempted",
  PreemptionByKubeScheduler: "preempted",
  TerminationByKubelet: "evicted",
  DeletionByTaintManager: "node_lost",
  DeletionByPodGC: "node_lost",
  EvictionByEvictionAPI: "deleted",
};

/**
 * Why a session's pod ended (AFK-2624), from the pod as it goes or as it
 * stays: its session container killed for memory, whether or not it restarts
 * in place (AFK-3978), the kubelet's eviction
 * (`status.reason`, or its DisruptionTarget), the scheduler's preemption, its
 * node gone, or a deletion with none of those. Null for a pod still running
 * or one going because afk suspended its Sandbox, which the caller leaves out
 * by naming only running Sandboxes' pods; a pod deleted without a reason only
 * counts while its Sandbox still runs, which the hub judges again.
 */
export function podEndOf(pod: Record<string, any>, session: string): CellPodEnd | null {
  const uid = String(pod.metadata?.uid ?? pod.metadata?.name ?? "");
  const ended = podEndReasonOf(pod, ["session"]);
  return ended ? { key: `${uid}/${ended.reason}`, session, reason: ended.reason, at: ended.at, limitBytes: ended.limitBytes, message: ended.message } : null;
}

/**
 * Why a pod ended under what it ran (AFK-2624, AFK-4200), shared by a
 * session's pod and a check's: one of `containers` killed for memory, its
 * current termination or its last, whether or not it restarts in place
 * (AFK-3978), with that container's limit; else the kubelet's eviction
 * (`status.reason`, or its DisruptionTarget) with its words (AFK-4213), the
 * scheduler's preemption, its node gone, or a deletion with none of those.
 * Null where none shows.
 */
export function podEndReasonOf(
  pod: Record<string, any>,
  containers: string[],
): { reason: PodEndReason; at: string; container: string | null; limitBytes: number | null; message: string | null } | null {
  const limitOf = (name: string): number | null => {
    const c = [...(pod.spec?.containers ?? []), ...(pod.spec?.initContainers ?? [])].find((x: Record<string, any>) => x.name === name);
    try {
      return c?.resources?.limits?.memory ? bytesOf(c.resources.limits.memory) : null;
    } catch {
      // Unreadable: the end is still an end.
      return null;
    }
  };
  const end = (reason: PodEndReason, at: string | undefined, message: string | null = null, container: string | null = null) => ({
    reason,
    at: at && !Number.isNaN(Date.parse(at)) ? at : new Date().toISOString(),
    container,
    // A session's end names its session container's limit, whatever ended it.
    limitBytes: limitOf(container ?? containers[0]),
    message,
  });
  // Its current termination, or its last where a pod from before restarted
  // its container (AFK-3978): the restarted container's runner finds its
  // ticket spent and exits, so the kill ended the session all the same.
  for (const st of [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]) {
    if (!containers.includes(st.name)) continue;
    const killed = [st.state?.terminated, st.lastState?.terminated].find((t: Record<string, any> | undefined) => t?.reason === "OOMKilled");
    if (killed) return end("oom_killed", killed.finishedAt, null, String(st.name));
  }
  const disruption = (pod.status?.conditions ?? []).find((c: Record<string, any>) => c.type === "DisruptionTarget" && c.status === "True");
  const named = disruption ? DISRUPTIONS[String(disruption.reason)] : undefined;
  // The kubelet's own words for an eviction (AFK-4213), such as which
  // emptyDir went past its limit: the pod's message, else its condition's.
  const words = (...m: unknown[]) => (m.find((w) => typeof w === "string" && w.trim()) as string | undefined) ?? null;
  if (pod.status?.reason === "Evicted") return end("evicted", disruption?.lastTransitionTime, words(pod.status?.message, disruption?.message));
  if (named) return end(named, disruption.lastTransitionTime, named === "evicted" ? words(pod.status?.message, disruption.message) : null);
  if (pod.status?.reason === "NodeLost" || pod.status?.reason === "Terminated") return end("node_lost", undefined);
  if (pod.metadata?.deletionTimestamp) return end("deleted", pod.metadata.deletionTimestamp);
  return null;
}

const KUBE_NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const KUBE_POD = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/**
 * The pod a scheduler's `Preempted` event on its victim names (AFK-14624):
 * the event's `related` object, else its message's `by <namespace>/<pod>`,
 * as schedulers before the uid wrote it, else its `by pod <uid>`, which
 * current schedulers write with no `related` (Kubernetes 1.36, read on a
 * full copy). `{}` where it names a preemptor in no form it can read; null
 * where it names none.
 */
export function preemptedBy(event: Record<string, any>): { namespace?: string; name?: string; uid?: string } | null {
  const r = event?.related;
  if (isPodRef(r?.namespace, r?.name)) return { namespace: r.namespace, name: r.name };
  const message = String(event?.message ?? "");
  const named = /^Preempted by (?:pod )?([^/\s]+)\/(\S+) on node /.exec(message);
  if (named && isPodRef(named[1], named[2])) return { namespace: named[1], name: named[2] };
  const uid = /^Preempted by pod ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) on node /.exec(message)?.[1];
  if (uid) return { uid };
  return /^Preempted by /.test(message) || r ? {} : null;
}

/** How a pod end's log line names its preemptor (AFK-14624): its kind and class, never its namespace, session or run. */
function preemptorWords(p: CellPreemptor | null | undefined): string {
  if (p === undefined) return "";
  if (!p) return ", by nothing an event still names";
  return `, by ${p.kind}${p.class ? ` in ${p.class}` : ""}`;
}

/** Whether these name a pod as Kubernetes names one: a namespace and a pod's name. */
function isPodRef(namespace: unknown, name: unknown): boolean {
  return KUBE_NAMESPACE.test(String(namespace ?? "")) && KUBE_POD.test(String(name ?? ""));
}

/**
 * What preempted a session's pod (AFK-14624), from the preemptor's pod where
 * it could be read, else its namespace and name: a session, with its id for
 * the hub to name its job; a check, with its run where it is the preempted
 * session's own client's; an eval, a build, a delivery's build, an
 * environment, or other. Its class is afk's class word, Kubernetes' own
 * `system-` name, `other` for any other, `none` for a pod with no class,
 * and null where no pod was read. Never a namespace or a client's name.
 */
export function preemptorOf(cfg: Pick<Config, "cell">, clients: Iterable<CellClient>, seen: PreemptorSeen): CellPreemptor {
  const cls = preemptorClass(cfg, seen.pod);
  const labels: Record<string, string> = seen.pod?.metadata?.labels ?? {};
  const at = servedAt(cfg, clients, seen.by.namespace, seen.victimNs);
  const session = labels[SESSION_LABEL] ?? seen.sessionOf;
  const kind = preemptorKind(labels, session, at.purpose, cls);
  return { kind, class: cls, ...preemptorRef(kind, session, at.same ? seen.by.name : undefined) };
}

/**
 * What the agent saw of a preemption (AFK-14624): the preempted pod's
 * namespace, the preemptor's namespace and name where it read them, its pod
 * where it could read it, and the session its Sandbox runs.
 */
export interface PreemptorSeen {
  victimNs: string;
  by: { namespace?: string; name?: string };
  pod: Record<string, any> | null;
  sessionOf?: string;
}

/** A session preemptor's id, or a check's run where `name` is the pod of the preempted session's own client's (else undefined), and nothing else. */
function preemptorRef(kind: CellPreemptor["kind"], session: string | undefined, name: string | undefined): { session?: string; run?: string } {
  if (kind === "session") return session && /^[0-9a-f-]{36}$/.test(session) ? { session } : {};
  const run = kind === "check" ? CHECK_POD_RUN.exec(name ?? "")?.[1] : undefined;
  return run ? { run } : {};
}

/** A check pod's name, `afk-check-<run>` with the first 8 of its run's id, and `-retry` on its second try. */
const CHECK_POD_RUN = /^afk-check-([0-9a-f]{8})(?:-retry)?$/;

/** What a preemptor's task label says it ran (AFK-14624); a task not here is told by its namespace. */
const TASK_KINDS: Record<string, CellPreemptor["kind"]> = { eval: "eval", check: "check", build: "build", "delivery-build": "delivery", "click-op-run": "other", "toolchain-files": "other" };

/** What a pod in each of a client's namespaces ran, where its labels don't say; a session's pod is told by its own. */
const PURPOSE_KINDS: Partial<Record<Purpose, CellPreemptor["kind"]>> = { checks: "check", builds: "build", delivery: "delivery", workloads: "environment" };

/** A preemptor's kind (AFK-14624): a session by its label or Sandbox, else its task, else its namespace, else an environment by its standing class, else other. */
function preemptorKind(labels: Record<string, string>, session: string | undefined, purpose: Purpose | undefined, cls: string | null): CellPreemptor["kind"] {
  if (session || labels.app === "afk-session") return "session";
  const told = TASK_KINDS[labels[TASK_LABEL] ?? ""] ?? (purpose ? PURPOSE_KINDS[purpose] : undefined);
  if (told) return told;
  return cls === "standing" ? "environment" : "other";
}

/** A preemptor's class (AFK-14624): afk's class word, Kubernetes' `system-` name, `other`, `none` for a pod in no class, null for no pod read. */
function preemptorClass(cfg: Pick<Config, "cell">, pod: Record<string, any> | null): string | null {
  if (!pod) return null;
  const name = pod.spec?.priorityClassName;
  if (typeof name !== "string" || !name) return "none";
  const ours = `afk-cell-${cfg.cell}-`;
  if (name.startsWith(ours)) return name.slice(ours.length);
  return name.startsWith("system-") ? name : "other";
}

/** Which of a served client's namespaces this is, and whether the preempted pod's namespace is that client's too. */
function servedAt(cfg: Pick<Config, "cell">, clients: Iterable<CellClient>, ns: string | undefined, victimNs: string): { purpose?: Purpose; same: boolean } {
  for (const c of clients) {
    const spaces = namespacesOf(cfg, c);
    const purpose = PURPOSES.find((k) => spaces[k] === ns);
    if (purpose) return { purpose, same: Object.values(spaces).includes(victimNs) };
  }
  return { same: false };
}

/** What a check pod's query asks of its tree (AFK-13362): the gzip on exactly `packed=gzip`, and a plain tar on anything else. */
function treePackingOf(query: string | undefined): "tar" | "gzip" {
  return query === "packed=gzip" ? "gzip" : "tar";
}

/**
 * How the line ended a check's pod (AFK-4200), from the last of it the
 * agent saw: its setup or check killed at its memory limit, or the pod
 * evicted, preempted, lost with its node or deleted, as a session's pod's
 * end is read; a pod gone with none of those showing was deleted. Null for
 * a pod that succeeded, or one that ended on its own.
 */
export function checkPodEndOf(pod: Record<string, any> | null, gone: boolean): CheckPodEnd | null {
  if (pod?.status?.phase === "Succeeded" && !gone) return null;
  const ended = pod ? podEndReasonOf(pod, ["setup", "check"]) : null;
  if (ended) return { reason: ended.reason, ...(ended.container ? { container: ended.container, limitBytes: ended.limitBytes } : {}) };
  return gone ? { reason: "deleted" } : null;
}

/**
 * How a BuildKit's pods ended since `since` (AFK-4299), oldest first, each
 * as words for a build's failure: evicted by the kubelet, with what it held
 * against its request and what was left on the node, from the eviction's
 * message; killed by the kernel for memory, which doesn't say whether it was
 * the container's limit or the node, so the limit is named beside it;
 * preempted or its node lost; or its buildkitd exited. An evicted pod's own
 * kill isn't counted again as an exit.
 */
export function buildkitEndsOf(pods: Record<string, any>[], since: number): string[] {
  const at = (t: unknown) => (typeof t === "string" && !Number.isNaN(Date.parse(t)) ? Date.parse(t) : null);
  const hhmm = (t: number) => `${new Date(t).toISOString().slice(11, 16)} UTC`;
  const gib = (ki: string) => `${(Number(ki) / 1024 ** 2).toFixed(2)} GiB`;
  const ends: { t: number; words: string }[] = [];
  for (const pod of pods) {
    const name = String(pod.metadata?.name ?? "its pod");
    const main = (pod.spec?.containers ?? []).find((c: Record<string, any>) => c.name === "buildkitd") ?? pod.spec?.containers?.[0];
    const limit = main?.resources?.limits?.memory as string | undefined;
    const terminations = (pod.status?.containerStatuses ?? []).flatMap((st: Record<string, any>) => [st.state?.terminated, st.lastState?.terminated]).filter(Boolean) as Record<string, any>[];
    const disruption = (pod.status?.conditions ?? []).find((c: Record<string, any>) => c.type === "DisruptionTarget" && c.status === "True");
    const lastEnd = Math.max(...terminations.map((t) => at(t.finishedAt) ?? 0), 0) || null;
    for (const t of terminations) {
      const when = at(t.finishedAt);
      if (t.reason !== "OOMKilled" || when === null || when < since) continue;
      ends.push({ t: when, words: `${name} was killed by the kernel for memory at ${hhmm(when)}${limit ? ` (its limit is ${limit})` : ""}` });
    }
    const gone = at(disruption?.lastTransitionTime) ?? lastEnd;
    if (pod.status?.reason === "Evicted") {
      if (gone === null || gone < since) continue;
      const m = /available: (\d+)Ki\. Container \S+ was using (\d+)Ki, request is (\S+?),/.exec(String(pod.status?.message ?? ""));
      ends.push({
        t: gone,
        words: m
          ? `${name} was evicted for node memory at ${hhmm(gone)}, holding ${gib(m[2])} against its ${m[3]} request with ${Math.round(Number(m[1]) / 1024)} MiB left on the node`
          : `${name} was evicted at ${hhmm(gone)}: ${String(pod.status?.message ?? "no reason given").trim()}`,
      });
      continue;
    }
    if (disruption && gone !== null && gone >= since) {
      const why = DISRUPTIONS[String(disruption.reason)];
      ends.push({ t: gone, words: `${name} was ${why === "preempted" ? "preempted" : why === "node_lost" ? "lost with its node (a Spot node preempted, or one removed)" : `ended (${disruption.reason})`} at ${hhmm(gone)}` });
      continue;
    }
    for (const t of terminations) {
      const when = at(t.finishedAt);
      if (t.reason === "OOMKilled" || t.reason === "Completed" || when === null || when < since) continue;
      ends.push({ t: when, words: `${name}'s buildkitd exited at ${hhmm(when)} (${t.reason ?? "no reason"}, code ${t.exitCode ?? "unknown"})` });
    }
  }
  return ends.sort((a, b) => a.t - b.t).map((e) => e.words);
}

/**
 * Whether a BuildKit's claim waits for its disk to detach before it grows
 * (AFK-10765): its request above its capacity, with a resize condition
 * (`Resizing`, `FileSystemResizePending`) standing for
 * {@link BUILDKIT_GROW_ATTACHED_MS}. Its words where it does, for the
 * build's output; null where it doesn't, or the claim can't be read. A claim
 * with no condition yet waits for the resizer, not for a detach.
 */
export function claimWaitsDetach(c: Record<string, any> | null, now: number): string | null {
  const want = c?.spec?.resources?.requests?.storage;
  const have = c?.status?.capacity?.storage;
  if (typeof want !== "string" || typeof have !== "string") return null;
  try {
    if (bytesOf(have) >= bytesOf(want)) return null;
  } catch {
    return null;
  }
  const conditions = ((c!.status?.conditions ?? []) as Record<string, any>[]).filter((x) => x?.status !== "False" && typeof x?.type === "string");
  if (conditions.length === 0) return null;
  const since = Math.min(...conditions.map((x) => Date.parse(x.lastTransitionTime ?? "")).map((t) => (Number.isFinite(t) ? t : -Infinity)));
  if (now - since < BUILDKIT_GROW_ATTACHED_MS) return null;
  const at = Number.isFinite(since) ? ` since ${new Date(since).toISOString().slice(11, 16)} UTC` : "";
  return `${c!.metadata?.name ?? "its claim"} reads ${have} of ${want} (${conditions.map((x) => x.type).join(", ")}${at})`;
}

/** A time as `HH:MM UTC`, for the build's output and the agent's log. */
const hhmmUtc = (t: number) => `${new Date(t).toISOString().slice(11, 16)} UTC`;

/** What a BuildKit's turns do about a disk that didn't grow, until `until` (AFK-11051): the one warning in each {@link BUILDKIT_DETACH_SKIP_MS}. */
const skipWords = (until: number) => `builds leave it attached until ${hhmmUtc(until)}, when the next build's turn tries again; a new request or an agent restart tries at once`;

/** The VolumeAttachments that hold `pv`, as `<pv> on <node>` (AFK-10765), from every VolumeAttachment in the cluster. */
export function attachmentsOf(items: Record<string, any>[], pv: string): string[] {
  return items.filter((va) => va?.spec?.source?.persistentVolumeName === pv).map((va) => `${pv} on ${va.spec?.nodeName ?? "no node"}`);
}


/**
 * A claim's request and capacity, for the agent's log (AFK-10765):
 * `request 128Gi, capacity 64Gi`.
 */
export function claimSizes(c: Record<string, any> | null): string {
  return `request ${c?.spec?.resources?.requests?.storage ?? "unread"}, capacity ${c?.status?.capacity?.storage ?? "unread"}`;
}

/** Whether a claim's capacity reads its request (AFK-10765); false where either can't be read. */
export function claimAtSize(c: Record<string, any> | null): boolean {
  const want = c?.spec?.resources?.requests?.storage;
  const have = c?.status?.capacity?.storage;
  if (typeof want !== "string" || typeof have !== "string") return false;
  try {
    return bytesOf(have) >= bytesOf(want);
  } catch {
    return false;
  }
}

/**
 * Whether the disk under a claim has grown to its request, whatever its
 * filesystem reads (AFK-10765), as deploy/hub/volume_detach.py's disk_grown reads
 * it: the PersistentVolume's capacity, which the resizer writes once the
 * controller has grown the volume, unless the claim's
 * allocatedResourceStatuses says the controller is still at it. The claim's
 * conditions say nothing: from Kubernetes 1.32 `Resizing` stays beside
 * FileSystemResizePending until a pod mounts the volume (AFK-9854). Words
 * where the controller can't grow it (`ControllerResizeInfeasible`), so the
 * wait stops early; false where either can't be read.
 */
export function diskGrown(c: Record<string, any> | null, pv: Record<string, any> | null): boolean | string {
  const status = String(c?.status?.allocatedResourceStatuses?.storage ?? "");
  if (status === "ControllerResizeInfeasible") return `the controller can't grow its volume (${status})`;
  if (status.startsWith("ControllerResize")) return false;
  const want = c?.spec?.resources?.requests?.storage;
  const have = pv?.spec?.capacity?.storage;
  if (typeof want !== "string" || typeof have !== "string") return false;
  try {
    return bytesOf(have) >= bytesOf(want);
  } catch {
    return false;
  }
}

/**
 * Why a BuildKit never became ready (AFK-6906), as words for its timeout:
 * each pod's waiting reason (a container's, else why it isn't scheduled),
 * with its newest Warning event from `warnings`, by pod name. On 13 Nov 2026
 * the cell's BuildKit waited in ContainerCreating for its push Secret, which
 * only its events named. With no pod at all, the Deployment's
 * `ReplicaFailure` condition says why its ReplicaSet made none (a quota, an
 * admission refusal, a missing PriorityClass).
 */
export function buildkitWaitsOf(d: Record<string, any> | null, pods: Record<string, any>[], warnings: Map<string, Record<string, any>[]>): string[] {
  const at = (e: Record<string, any>) => Date.parse(e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp ?? "") || 0;
  const hhmm = (t: number) => `${new Date(t).toISOString().slice(11, 16)} UTC`;
  if (pods.length === 0) {
    const failure = (d?.status?.conditions ?? []).find((c: Record<string, any>) => c.type === "ReplicaFailure" && c.status === "True");
    return [failure ? `it has no pod: ${String(failure.message ?? failure.reason ?? "its ReplicaSet made none").trim()}` : "it has no pod, and its Deployment says nothing of why"];
  }
  return pods.map((pod) => {
    const name = String(pod.metadata?.name ?? "its pod");
    const waiting = (pod.status?.containerStatuses ?? []).map((st: Record<string, any>) => st.state?.waiting).find(Boolean) as Record<string, any> | undefined;
    const unscheduled = (pod.status?.conditions ?? []).find((c: Record<string, any>) => c.type === "PodScheduled" && c.status === "False");
    const state = waiting
      ? `${name} waits in ${waiting.reason ?? "an unnamed state"}${waiting.message ? ` (${String(waiting.message).trim()})` : ""}`
      : unscheduled
        ? `${name} isn't scheduled (${unscheduled.reason ?? "no reason"}${unscheduled.message ? `: ${String(unscheduled.message).trim()}` : ""})`
        : pod.status?.phase === "Running"
          ? `${name} runs but isn't ready`
          : `${name} is ${pod.status?.phase ?? "in no phase"}`;
    const newest = [...(warnings.get(name) ?? [])].sort((a, b) => at(b) - at(a))[0];
    if (!newest) return state;
    const count = Number(newest.count ?? newest.series?.count ?? 1);
    const when = at(newest);
    const seen = [...(count > 1 ? [`${count} times`] : []), ...(when ? [`last at ${hhmm(when)}`] : [])];
    return `${state}, its newest warning ${newest.reason ?? "unnamed"}${seen.length > 0 ? ` (${seen.join(", ")})` : ""}: ${String(newest.message ?? newest.note ?? "").trim()}`;
  });
}

/** A build's error with how its BuildKit ended under it (AFK-4299), last, so a tail of the failure keeps it. */
export function lostWithBuildKit(e: unknown, named: string, ends: string[], before: string[] = []): Error {
  const message = e instanceof Error ? e.message : String(e);
  const first = before.length > 0 ? ` It had died under the first try too (${before.join("; ")}), and this was the build again, alone.` : "";
  return new Error(`${message}\n${named} died under this build: ${ends.join("; ")}. The build was lost with its BuildKit, not failed by a step.${first}`);
}

/** A Do's environment's door's port, nginx's in the environment (`deploy/integration/chart`, AFK-1683). */
export const ENV_DOOR_PORT = 8443;
/** Where a door's pipe is dialled back, on the hub's side port: `ENV_DOOR_PATH` in `src/lib/mac-service/env-door-path.ts`, pinned equal by `wire.test.ts`. */
export const ENV_DOOR_PATH = "/api/cells/agent/env-door";

/** A TCP connection, or why not within `ms`. */
export function connectTo(host: string, port: number, ms: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = netConnect({ host, port });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`${host}:${port} didn't answer within ${ms / 1000} s`));
    }, ms);
    s.once("connect", () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.once("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`${host}:${port}: ${e.message}`));
    });
  });
}

/**
 * A websocket upgrade to `url`, and the raw connection it gives: the doors
 * between carry an upgraded connection unread, so after the 101 both ends
 * speak the bytes of what it carries, with no frames (AFK-1683).
 */
export function upgradeTo(url: URL, agent: HttpsAgent | undefined, headers: Record<string, string>, ms: number): Promise<{ socket: Duplex; head: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "GET",
      ...(agent && url.protocol === "https:" ? { agent } : {}),
      timeout: ms,
      headers: { ...headers, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64") },
    });
    req.on("upgrade", (_res: IncomingMessage, socket: Duplex, head: Buffer) => resolve({ socket, head }));
    req.on("response", (res: IncomingMessage) => {
      res.resume();
      reject(new Error(`the hub answered ${res.statusCode} for the door's pipe`));
    });
    req.on("timeout", () => req.destroy(new Error("the hub didn't answer the door's pipe")));
    req.on("error", reject);
    req.end();
  });
}

/** Whether a ConfigMap's or Secret's data is these entries, whatever order the cluster's API lists its keys in. */
/** The ConfigMap an environment reports itself in (AFK-1368): afk-integration's release proof. */
export const ENVIRONMENT_REPORT = "afk-environment-report";

/** An environment's report, from its ConfigMap as kubectl printed it: string values only, each cut to 4K, at most 16 of them; null for none. */
export function readEnvironmentReport(cm: { data?: Record<string, unknown> } | null): Record<string, string> | null {
  if (!cm?.data) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(cm.data).slice(0, 16)) if (typeof v === "string" && /^[A-Za-z0-9._-]{1,63}$/.test(k)) out[k] = v.slice(0, 4096);
  return out;
}

export function sameData(held: Record<string, string> | undefined | null, want: Record<string, string>): boolean {
  const a = Object.entries(held ?? {}).sort(([x], [y]) => (x < y ? -1 : 1));
  const b = Object.entries(want).sort(([x], [y]) => (x < y ? -1 : 1));
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * A gateway pod's log (`timestamps=true`), as the lines after `since` that
 * are its access log, each with the timestamp it is shipped up to and a ref
 * the hub keeps it once by.
 */
export function gatewayLogLines(text: string, since: string): { ts: string; request: GatewayRequest & { ref: string } }[] {
  const out: { ts: string; request: GatewayRequest & { ref: string } }[] = [];
  for (const raw of text.split("\n")) {
    const sp = raw.indexOf(" ");
    if (sp < 0) continue;
    const ts = raw.slice(0, sp);
    if (ts <= since) continue;
    const request = parseLogLine(raw.slice(sp + 1));
    if (!request) continue;
    out.push({ ts, request: { ...request, ref: createHash("sha256").update(raw).digest("hex").slice(0, 32) } });
  }
  return out;
}

/**
 * Why a failed install's pods failed, as `failedPodLines` says it, read with
 * `kubectl` as `env` names it. Best-effort: a read that fails, or prints
 * anything but pods, says nothing, so the install's own error is the one
 * thrown. Only stdout is parsed, since kubectl warns on stderr (AFK-5995).
 */
export async function failedPodsSaid(kubectl: string, ns: string, env?: Record<string, string>): Promise<string[]> {
  try {
    const out = await sh(kubectl, ["-n", ns, "get", "pods", "-o", "json"], { env, timeoutMs: 60_000, stdoutOnly: true });
    const items = JSON.parse(out)?.items;
    return Array.isArray(items) ? failedPodLines(items) : [];
  } catch {
    return [];
  }
}

/**
 * The newest of a release's helm storage Secrets where it reads pending
 * (AFK-6145): its name, revision and status; null where the newest is
 * settled or there are none.
 */
export function pendingRevision(secrets: Record<string, any>[]): { name: string; version: number; status: string } | null {
  let newest: { name: string; version: number; status: string } | null = null;
  for (const s of secrets) {
    const l = s.metadata?.labels ?? {};
    const version = Number(l.version);
    if (!Number.isInteger(version) || typeof s.metadata?.name !== "string") continue;
    if (!newest || version > newest.version) newest = { name: s.metadata.name, version, status: String(l.status ?? "") };
  }
  return newest && /^pending-(install|upgrade|rollback)$/.test(newest.status) ? newest : null;
}

/**
 * The field manager each key of a copy's Secret is written as (AFK-7610).
 * Server-side apply removes a field its manager set before and an apply
 * leaves out, so one manager for every key would have a write of one key
 * drop the others: each key has a manager of its own, and a write changes
 * only the keys it carries.
 */
export function secretManager(key: string): string {
  return `afk-put-in-copy-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}
/** How long each workload a write restarts may take to roll out ready. */
export const ROLLOUT_LIMIT_MS = 5 * 60_000;
/** The most one key's apply, or one workload's `rollout restart`, takes: the hub's wait counts each (`secretPutMs`). */
const SECRET_STEP_MS = 60_000 satisfies typeof HUB_SECRET_STEP_MS;
const SECRET_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const SECRET_KEY = /^[-._a-zA-Z0-9]{1,253}$/;
const RESTARTABLE = /^(deployment|statefulset|daemonset)\/[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
/** The most a value may be, decoded. */
const SECRET_VALUE_MAX = 64 * 1024;
/**
 * Secrets in an environment that afk, Helm or the virtual cluster write
 * themselves, which no Do's values go into whatever the hub sends: the pull
 * secret, the OpenBao JWT, a virtual cluster's own and Helm's releases.
 */
export function secretAfkOwns(name: string): boolean {
  return name === ZOT_PULL_SECRET || name === "openbao-jwt" || name.startsWith("vc-") || name.startsWith("afk-") || name.startsWith("sh.helm.release.");
}

/** A Secret write as the hub sent it, checked: its name, each key and value, and the workloads to restart. */
export function secretPut(args: Pick<EnvSecretArgs, "env" | "secret" | "values" | "restart">): { env: string; secret: string; values: { key: string; bytes: Buffer }[]; restart: string[] } {
  const env = environmentName(args.env);
  if (!env.startsWith("do-")) throw new Error(`${env} is not a Do's own environment: values go only into one`);
  if (typeof args.secret !== "string" || !SECRET_NAME.test(args.secret)) throw new Error(`not a Secret's name: ${String(args.secret).slice(0, 80)}`);
  if (secretAfkOwns(args.secret)) throw new Error(`${args.secret} is one afk writes itself, and takes no values`);
  if (!Array.isArray(args.values) || args.values.length === 0) throw new Error("no values to write");
  const values = args.values.map((v) => {
    if (!v || typeof v.key !== "string" || !SECRET_KEY.test(v.key)) throw new Error(`not a key: ${String(v?.key).slice(0, 80)}`);
    if (typeof v.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(v.data)) throw new Error(`the value for ${v.key} is not base64`);
    const bytes = Buffer.from(v.data, "base64");
    if (bytes.length === 0 || bytes.length > SECRET_VALUE_MAX) throw new Error(`the value for ${v.key} is ${bytes.length} bytes: a value is 1 to ${SECRET_VALUE_MAX}`);
    return { key: v.key, bytes };
  });
  if (new Set(values.map((v) => v.key)).size !== values.length) throw new Error("a key is given twice");
  const restart = Array.isArray(args.restart) ? args.restart : [];
  for (const w of restart) if (typeof w !== "string" || !RESTARTABLE.test(w)) throw new Error(`not a workload to restart: ${String(w).slice(0, 80)}`);
  return { env, secret: args.secret, values, restart };
}

/** The Secret as server-side apply takes it: its name and these keys alone. */
export function secretManifest(ns: string, name: string, values: { key: string; bytes: Buffer }[]): Record<string, unknown> {
  return { apiVersion: "v1", kind: "Secret", metadata: { name, namespace: ns }, data: Object.fromEntries(values.map((v) => [v.key, v.bytes.toString("base64")])) };
}

/** Words with each value taken out, as it is and in base64, for whatever kubectl said. */
export function scrubValues(text: string, values: { bytes: Buffer }[]): string {
  let out = text;
  for (const v of values) {
    for (const form of [v.bytes.toString("utf8").trim(), v.bytes.toString("base64")]) if (form.length >= 4) out = out.split(form).join("[a value]");
  }
  return out;
}

const EXEC_WORKLOAD = /^(deployment|statefulset|daemonset|pod)\/[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const EXEC_CONTAINER = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
/** The most an environment's command may run (AFK-4977), as a declared tool's call may. */
export const EXEC_LIMIT_MS = 60 * 60_000;
/** The most of a command's output the agent keeps, its tail. */
export const EXEC_OUTPUT_MAX = 256 * 1024;

/** A process run to its end or its limit, its stdout and stderr together as they came, the tail past `EXEC_OUTPUT_MAX`. */
export function runCapped(cmd: string, args: string[], env: Record<string, string>, limitMs: number): Promise<{ code: number | null; out: string; cut: boolean; timedOut: boolean; spawnError?: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: tmpdir(), env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    const take = (b: Buffer) => {
      chunks.push(b);
      size += b.length;
      if (size > EXEC_OUTPUT_MAX * 2) {
        const all = Buffer.concat(chunks);
        chunks = [all.subarray(all.length - EXEC_OUTPUT_MAX)];
        size = EXEC_OUTPUT_MAX;
        cut = true;
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      // A child of its own can hold the pipes past it, and the call ends at the limit all the same.
      child.stdout.destroy();
      child.stderr.destroy();
    }, limitMs);
    let spawnError: string | undefined;
    child.on("error", (e) => (spawnError = e.message));
    child.on("close", (code) => {
      clearTimeout(timer);
      let all = Buffer.concat(chunks);
      if (all.length > EXEC_OUTPUT_MAX) {
        all = all.subarray(all.length - EXEC_OUTPUT_MAX);
        cut = true;
      }
      resolve({ code, out: all.toString("utf8"), cut, timedOut, ...(spawnError ? { spawnError } : {}) });
    });
  });
}

/** kubectl exec's ending, read (AFK-4977): the command's exit code, or what kept it from giving one. */
export function execOutcome(r: { code: number | null; out: string; cut: boolean; timedOut: boolean; spawnError?: string }, limitMs: number): EnvExecResult {
  if (r.spawnError) return { exitCode: null, output: r.out, cut: r.cut, error: `kubectl didn't start: ${r.spawnError}` };
  if (r.timedOut) return { exitCode: null, output: r.out, cut: r.cut, error: `stopped at its limit, ${Math.round(limitMs / 1000)} s, before it ended` };
  if (r.code === 0) return { exitCode: 0, output: r.out, cut: r.cut };
  // Its stderr line follows the command's output, on a line of its own unless the output ended mid-line.
  const ended = /command terminated with exit code (\d+)\n*$/.exec(r.out);
  if (ended && Number(ended[1]) === r.code) return { exitCode: r.code, output: r.out.slice(0, ended.index).replace(/\n$/, ""), cut: r.cut };
  const last = r.out.replace(/\n+$/, "").split("\n").at(-1) ?? "";
  return { exitCode: null, output: r.out, cut: r.cut, error: `kubectl ended ${r.code === null ? "on a signal" : `with ${r.code}`}, giving no exit code of the command's: ${last.slice(0, 500) || "(nothing said)"}` };
}

/** A tool, with environment added and stdin, its output (stdout and stderr, or stdout alone) on success and its tail in the error. */
function sh(cmd: string, args: string[], opts: { env?: Record<string, string>; input?: string; timeoutMs?: number; stdoutOnly?: boolean } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { cwd: tmpdir(), env: { ...process.env, ...opts.env }, timeout: opts.timeoutMs ?? 10 * 60_000, maxBuffer: CHILD_OUTPUT_BYTES },
      (err, stdout, stderr) =>
        err ? reject(new Error(`${path.basename(cmd)} ${args.find((a) => !a.startsWith("-")) ?? ""}: ${overrunOf(err)}${(stderr || stdout || err.message).slice(-3000)}`)) : resolve(`${stdout}${stderr && !opts.stdoutOnly ? `\n${stderr}` : ""}`.trim()),
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

// A log's tail, with every `afk build memory peak:` line from before the cut
// kept ahead of it: the hub image builds first, and its peak is what the hub
// reads of a release's or an environment's build (AFK-4216). So are the
// agent's own `▶` and `⏱` lines (AFK-5146): which image each part is, and
// how long each took; and each release image's `✓ <name>'s attestations
// name` line (AFK-13209), the subjects its attestations give. As
// src/lib/build-memory.ts keeps them on the hub's side.
const BUILD_PEAK_MARK = "afk build memory peak:";
/** What a release image's attestation line holds after its name ({@link attestationsLine}), as src/lib/build-memory.ts reads it. */
const ATTESTATIONS_MARK = "'s attestations name ";
/**
 * How much of a log the agent sends of a check's or a build's container:
 * what the hub keeps of a run's output (`OUTPUT_TAIL`, `src/lib/output-tail.ts`),
 * the same by its type, so nothing is sent that the hub cuts on arrival
 * (AFK-8998). A cut log starts with `…`, as the hub marks its own cuts.
 */
export const CHECK_LOG_TAIL = 16_000 satisfies typeof HUB_OUTPUT_TAIL;
/** A container's log as the agent sends it: its last `CHECK_LOG_TAIL` characters, marked where cut. */
export const logTail = (text: string) => (text.length <= CHECK_LOG_TAIL ? text : `…${text.slice(-(CHECK_LOG_TAIL - 1))}`);
/** Whether a line is kept ahead of a cut log's tail, as src/lib/build-memory.ts's keptAhead says it. */
const keptAhead = (line: string) => line.includes(BUILD_PEAK_MARK) || line.startsWith("▶ ") || line.startsWith("⏱ ") || (line.startsWith("✓ ") && line.includes(ATTESTATIONS_MARK));
export function tailOf(text: string, max = CHECK_LOG_TAIL): string {
  if (text.length <= max) return text;
  const lines: { start: number; end: number; line: string }[] = [];
  let at = 0;
  for (const line of text.split("\n")) {
    if (keptAhead(line)) lines.push({ start: at, end: at + line.length + 1, line });
    at += line.length + 1;
  }
  // A peak line the cut falls inside is kept whole, and the tail starts after it; keeping leaves the tail less room.
  let from = text.length - max;
  for (;;) {
    const kept = lines.filter((l) => l.start < from);
    const head = kept.map((l) => l.line).join("\n");
    const next = Math.min(text.length, Math.max(text.length - (head ? Math.max(0, max - head.length - 1) : max), kept.at(-1)?.end ?? 0, from));
    if (next === from) return head ? `${head}\n…${text.slice(from)}` : `…${text.slice(from)}`;
    from = next;
  }
}

/** A kubeconfig file for one cluster and one credential. */
function writeKubeconfig(dir: string, name: string, server: string, cluster: Record<string, string>, user: Record<string, string>): string {
  const file = path.join(dir, `kubeconfig-${name}`);
  const config = {
    apiVersion: "v1",
    kind: "Config",
    clusters: [{ name, cluster: { server, ...cluster } }],
    users: [{ name, user }],
    contexts: [{ name, context: { cluster: name, user: name } }],
    "current-context": name,
  };
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  return file;
}

/** GET a URL until it answers below 500; its status, or null once `withinMs` has passed. */
async function answers(url: string, withinMs: number): Promise<number | null> {
  for (const until = Date.now() + withinMs; Date.now() < until; ) {
    const status = await new Promise<number | null>((resolve) => {
      const req = httpsRequest(url, { method: "GET", timeout: 10_000 }, (res) => {
        res.resume();
        resolve(res.statusCode ?? null);
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(null));
      req.end();
    });
    if (status !== null && status < 500) return status;
    await sleep(5_000);
  }
  return null;
}

/** How a chart names the agent's image it was stamped with (AFK-4677), as the hub's `agentImageRef` says it. */
export function stampAgentImage(name: string, tag: string, digest: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name)) throw new Error(`${name} is not an image name`);
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${digest} is not a digest`);
  return `afk/${name}:${tag}@${digest}`;
}

/**
 * A release's chart, unpacked at `dir`, made to run the agent from `name`,
 * one of the images this build made (AFK-4677): its values' `agentImage`
 * stamped with it, and the files/agent.br a hub from before AFK-7337 packs
 * into the tree left out, so the chart holds none of the agent's source.
 * Answers what it stamped.
 */
export function stampChartImage(dir: string, name: string, tag: string, images: Record<string, { digest: string }>): string {
  const built = images[name];
  if (!built) throw new Error(`the chart is to name the ${name} image, which this build didn't make`);
  const agentImage = stampAgentImage(name, tag, built.digest);
  const valuesFile = path.join(dir, "values.yaml");
  writeFileSync(valuesFile, stampedValues(readFileSync(valuesFile, "utf8"), agentImage));
  rmSync(path.join(dir, "files", "agent.br"), { force: true });
  return agentImage;
}

/** A chart's values.yaml with its `agentImage` stamped (AFK-4677); refuses values that hold no such line, or more than one. */
export function stampedValues(values: string, agentImage: string): string {
  const lines = values.match(/^agentImage: .*$/gm) ?? [];
  if (lines.length !== 1) throw new Error(`the chart's values hold ${lines.length} agentImage lines, not one`);
  return values.replace(/^agentImage: .*$/m, `agentImage: ${JSON.stringify(agentImage)}`);
}

/** The agent's image a chart's values name, or null where they name none (AFK-4677). */
export function agentImageOf(values: string): string | null {
  const m = /^agentImage:[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s#"']*))[ \t]*(?:#.*)?$/m.exec(values);
  const named = m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
  return named || null;
}

/** An agent image's parts: its repository under afk/, its tag and its digest; null where it is not one. */
export function agentImageParts(ref: string): { repository: string; tag: string; digest: string } | null {
  const m = /^(afk\/[a-z0-9][a-z0-9._-]{0,62}):([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})@(sha256:[0-9a-f]{64})$/.exec(ref);
  return m ? { repository: m[1], tag: m[2], digest: m[3] } : null;
}

/** How {@link agentImageHeldBecause} reads the cell's Zot: a manifest by tag or digest, null where absent, and whether a blob is held. */
export interface AgentImageZot {
  manifest(repository: string, reference: string): Promise<Buffer | null>;
  held(repository: string, digest: string): Promise<boolean>;
}

/**
 * Why the cell's Zot can't serve the agent's image a chart names, or null
 * where it can (AFK-4677): asked by its tag, so Zot syncs it and keeps it
 * by the tag; the tag's manifest the pinned digest; and every manifest the
 * index names, and each of their config and layers, held, for every
 * platform, since a node of either may make the next pod and nothing syncs
 * once this agent has gone.
 */
export async function agentImageHeldBecause(zot: AgentImageZot, ref: string): Promise<string | null> {
  const parts = agentImageParts(ref);
  if (!parts) return `${ref} is not an agent image by tag and digest`;
  const { repository, tag, digest } = parts;
  const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
  const read = async (reference: string): Promise<any> => {
    const body = await zot.manifest(repository, reference);
    if (!body) return null;
    return { body, json: JSON.parse(body.toString("utf8")) };
  };
  const top = await read(tag);
  if (!top) return `${repository}:${tag} is not in the cell's Zot`;
  if (sha(top.body) !== digest) return `${repository}:${tag} is ${sha(top.body)}, not the ${digest} the chart names`;
  const manifests: { body: Buffer; json: any; digest: string }[] = [];
  if (Array.isArray(top.json?.manifests)) {
    if (top.json.manifests.length === 0) return `${repository}@${digest} names no manifest`;
    for (const m of top.json.manifests) {
      const d = String(m?.digest ?? "");
      if (!/^sha256:[0-9a-f]{64}$/.test(d)) return `${repository}@${digest} names a manifest that isn't a digest`;
      const got = await read(d);
      if (!got) return `${repository}@${d}, which ${repository}@${digest} names, is not in the cell's Zot`;
      if (sha(got.body) !== d) return `${repository}@${d} reads as ${sha(got.body)}`;
      if (Array.isArray(got.json?.manifests)) return `${repository}@${d} is an index inside an index`;
      manifests.push({ ...got, digest: d });
    }
  } else manifests.push({ ...top, digest });
  for (const m of manifests) {
    const blobs = [m.json?.config, ...(Array.isArray(m.json?.layers) ? m.json.layers : [])].map((b) => String(b?.digest ?? ""));
    if (!m.json?.config || blobs.some((b) => !/^sha256:[0-9a-f]{64}$/.test(b))) return `${repository}@${m.digest} names a blob that isn't a digest`;
    for (const b of blobs) if (!(await zot.held(repository, b))) return `${repository}@${m.digest}'s blob ${b} is not in the cell's Zot`;
  }
  return null;
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd: tmpdir(), timeout: 10 * 60_000, maxBuffer: CHILD_OUTPUT_BYTES }, (err, stdout, stderr) =>
      err ? reject(new Error(`${path.basename(cmd)} ${args[0]}: ${overrunOf(err)}${(stderr || stdout || err.message).slice(-1500)}`)) : resolve(stdout),
    ),
  );
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const agent = new Agent(readConfig(), inClusterKube());
  // Stopped (AFK-4382), it polls no more, and lets a task's answer or a forwarded boot finish before it goes.
  process.once("SIGTERM", () => {
    log("stopping: taking no more tasks");
    agent.replacing = Date.now();
    // What ended in its grace is written before it goes (AFK-7730), for at most RECORD_FLUSH_MS more.
    setTimeout(() => void Promise.race([agent.checkRecord.flush(), sleep(RECORD_FLUSH_MS)]).finally(() => process.exit(0)), STOP_GRACE_MS).unref();
  });
  void agent.loop();
}

/**
 * How a session's start went: `unclaimed` where its warm claim bound nothing
 * and was released (AFK-3956), with the claim and what the controller set on it.
 */
export type StartedSession = { applied: string; claim?: string; reason?: string | null };

/**
 * What agent-sandbox's controller set on a claim that didn't bind
 * (AFK-3956): each condition not true, as `Type: Reason (message)`, or null
 * where it set none.
 */
export function claimReason(claim: Record<string, any> | null): string | null {
  const said = ((claim?.status?.conditions ?? []) as Record<string, any>[])
    .filter((c) => c && c.status !== "True" && (c.reason || c.message))
    .map((c) => `${c.type ?? "?"}: ${[c.reason, c.message ? `(${c.message})` : ""].filter(Boolean).join(" ")}`);
  return said.length ? said.join("; ").slice(0, 400) : null;
}
