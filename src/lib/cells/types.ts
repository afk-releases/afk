export type { GatewayRequest, GatewayMeter, GatewayLimitWindow, GatewayLogBatch } from "../gateway/log";

/**
 * Cells' nouns (AFK-811): a cell joined to this hub, what its agent reports,
 * and what the hub tells it. Shared by the store, the coordinator, the routes
 * and the Cells card, and by the agent (`cell-agent/*.mts`), which takes them
 * with `import type`: node's type stripping erases that import, so the files
 * the chart carries still run on their own (AFK-1096). Keep this file free of
 * runtime imports the agent would need.
 *
 * A cell is a workshop that serves one or more clients (AFK-805's plan): each
 * client names its cell as it names its Claude account (`clients.cell_id`).
 * The cell's agent dials out to its hub through the front door and is told
 * which clients it serves; the hub holds no credential for the cell's cluster.
 */

/** What a cell's agent says about it at each hello. */
export interface CellReport {
  /** As people name it: "Dev Squad's cell". The chart's `name`. */
  name: string;
  /** Where it runs: "Azure AKS", "OVH Managed Kubernetes". */
  provider: string | null;
  /** The cluster and region: "afk-devsquad · UK South". */
  cluster: string | null;
  /** The cell's node pool: "Standard_D2ps_v6, 0–1 nodes". */
  poolType: string | null;
  /** How many sessions the cell admits at once (AFK-639 holds them to it). */
  sessionBudget: number;
  /** The afk-cell chart version it runs. */
  chartVersion: string | null;
  /** The agent's own version: the first 12 hex of its source's sha256. */
  agentVersion: string | null;
  /** The cell's nodes' architectures, as Kubernetes names them. */
  architectures: string[];
  /** Where its clients' environments are reached (AFK-814); null where its chart names no `environments.domain`, or from an agent older than that. */
  environments: CellEnvironments | null;
  /** How full the cell's Zot's disk is (AFK-1813); null where it couldn't be read, absent from an agent older than that. */
  registryDisk?: CellDisk | null;
  /**
   * Each of its BuildKits' disks, as its agent last read it, at the start of
   * a build (AFK-6222). Absent from an agent older than that, and from one
   * that has built nothing since it started, which keeps what was last said.
   */
  buildkitDisks?: BuildkitDisk[];
  /** How big its gateway's ConfigMap last rendered (AFK-1815); null where it runs no gateway, absent from an agent older than that. */
  gatewayConfig?: CellGatewayConfig | null;
  /**
   * The clients it holds namespaces for that this hub neither assigns it nor
   * released from it (AFK-3154): kept, not removed. Absent where its agent
   * hasn't reconciled since it started, or predates that, which keeps what
   * was last said.
   */
  unclaimed?: CellUnclaimed[];
  /**
   * What its cluster can do (AFK-2628), as its agent last read it. Absent
   * from an agent older than that, which keeps what was last said; null
   * where it hasn't read it yet.
   */
  capabilities?: CellCluster | null;
  /**
   * Whether its agent joins a check it still runs when a hub that restarted
   * asks it again (`CheckArgs.adopt`, AFK-4042). Absent from an agent older
   * than that, which reads as no: the hub then asks it no adopt.
   */
  adoptsChecks?: boolean;
  /**
   * Whether its agent runs the probe forms beyond a bare GET (`ProbeArgs.probes`,
   * AFK-4639). Absent from an agent older than that, which reads as no: the
   * hub then asks it only the GETs, and leaves the other lines unread.
   */
  probeForms?: boolean;
  /**
   * Whether its agent places landings' and scans' check pods on a checks
   * pool of their own (the chart's `checks.pool`, AFK-4739), said at every
   * hello (AFK-5387). The lander takes a repo's landings by room only there.
   * Absent from an agent older than that, which the hub stores as no pool:
   * its trains then take one landing at a time, or the repo's `depth:`.
   */
  checksPool?: boolean;
  /**
   * Whether its agent stamps a release's chart with the agent's own image
   * (`ImageBuildArgs.chart.image`, AFK-4677). Absent from an agent older
   * than that, which reads as no: the hub then names it no chart, since
   * every chart runs the agent from that image (AFK-7337). The hub asks
   * every agent for the stamp, and fails a release whose chart names none.
   */
  stampsAgentImage?: boolean;
  /**
   * Whether its agent honours a closed gateway variant (`closed`, AFK-10220),
   * laying no base-list host under it (AFK-10222). Absent from an agent older
   * than that, which reads as no: the hub then starts no click op driver for
   * a real platform in the cell, since the base list would lie under its hosts.
   */
  closesVariants?: boolean;
  /**
   * Whether its agent runs a click op's code-back run (`ClickOpRunArgs.codeBack`,
   * AFK-11666): mounts the run's own code Secret and writes the approver's
   * code into it (`click-op-run-code`). Absent from an agent older than that,
   * which reads as no: the hub then starts no code-back run in the cell.
   */
  readsCodeBack?: boolean;
}

/**
 * What a cell's cluster can do (AFK-2628): its Kubernetes version, the nodes
 * its sessions run on, and what its probe pod found. Swap, throttling and
 * resizing are each null where the probe couldn't say, `unread` saying why:
 * no node in its pool yet, or a fence that doesn't yet grant the read. The
 * kubelet's eviction thresholds aren't read, since only `nodes/proxy`
 * reaches them; what each node holds back (capacity less allocatable) stands
 * in for them.
 */
export interface CellCluster {
  /** The API server's version, `1.36.4`; null where it couldn't be read. */
  version: string | null;
  /** The nodes its sessions may run on: its pools', or the cluster's where it names none. */
  nodes: CellClusterNode[];
  /** `limited`: a Burstable pod may swap (LimitedSwap); `none`: no swap, or NoSwap. */
  swap: "limited" | "none" | null;
  /** Whether Memory QoS throttles a pod past its request (`memory.high` set). */
  throttling: boolean | null;
  /** Whether a running pod's resources change in place, as the probe's own resize found. */
  resize: boolean | null;
  /**
   * Whether a session's cgroup keeps its memory peak (AFK-6628): false on a
   * kernel before 5.19, where a session's peaks are sampled every ten seconds
   * instead. From the probe where it ran, else from its nodes' kernels where
   * sessions run on them. Absent from an agent from before.
   */
  peaks?: boolean | null;
  /**
   * Whether a pod's image volume mounts (AFK-10743), as the probe's own did:
   * false where the cluster drops it, as Kubernetes 1.34 does with its
   * ImageVolume gate off by default, and then no session's runner starts
   * there. Absent from an agent from before and from a sandboxed cell,
   * whose sessions copy the runner instead.
   */
  imageVolumes?: boolean | null;
  /** Why the probe couldn't say, where it couldn't. */
  unread?: string | null;
  at: string;
  /**
   * What a node of each pool gave a session's pod when the hub last saw one
   * (AFK-6680), as {@link liveRoom} reads it: kept by the hub across a hello
   * that says the pool has no node, and replaced by the next node it sees.
   * Never the agent's to say.
   */
  lastRoom?: Partial<Record<CellClusterNode["pool"], { bytes: number; daemons: boolean }>>;
}

/** A node its sessions may run on (AFK-2628), as the Node's status gives it. */
export interface CellClusterNode {
  name: string;
  /** Which of its client pools it is in, by selector: `burst` where the cell names no selector. */
  pool: "burst" | "steady";
  /** Its kubelet's version, `v1.36.4`. */
  kubelet: string | null;
  capacityBytes: number;
  allocatableBytes: number;
  /**
   * What the DaemonSets that run on it request (AFK-6479), which no session
   * can be given beside them. Absent where its agent can't read DaemonSets:
   * one from before, or a fence that doesn't yet grant the read.
   */
  daemonBytes?: number;
  /**
   * What the cluster's own workloads that could run on it request
   * (AFK-10742): its Deployments, StatefulSets and CloudNativePG clusters
   * outside its clients' namespaces, such as a hub's or this cell's own
   * parts, which no session moves. Absent where its agent can't read them.
   */
  workloadBytes?: number;
  /**
   * Its CPU in millicores, as the three memory figures above (AFK-13336):
   * its allocatable, its DaemonSets' requests and its share of the cluster's
   * own workloads' requests. Absent from an agent before, and the last two
   * where it can't read DaemonSets or workloads.
   */
  allocatableMillis?: number;
  daemonMillis?: number;
  workloadMillis?: number;
  /** The swap the node reports (`nodeInfo.swap.capacity`), 0 where none. */
  swapBytes: number;
  /** Its kernel, `5.15.0-125-generic` (AFK-6628); absent where it wasn't read. */
  kernel?: string;
}

/**
 * A client whose namespaces a cell holds unclaimed (AFK-3154), and those
 * namespaces. `name` is the hub's, for the Cells card, where it knows the
 * client; an agent never says it.
 */
export interface CellUnclaimed {
  clientId: string;
  namespaces: string[];
  name?: string | null;
}

/** A disk's reading, as `df` gives it: what is used, the whole, and when it was read. */
export interface CellDisk {
  usedBytes: number;
  sizeBytes: number;
  at: string;
}

/**
 * A BuildKit's disk as the agent read it when a build took its turn
 * (AFK-6222), before it made room: df's figures, with what `buildctl du`
 * counts. BuildKit's GC caps only the records it doesn't mark Shared, and
 * the content store's ingests, which an export that failed leaves, are in
 * no record at all. Sizes alone: the fenced one is named by its client's
 * id, never its name.
 */
export interface BuildkitDisk extends CellDisk {
  /** The cell's own BuildKit (`open`), or a client's fenced one. */
  kind: "open" | "fenced";
  /** The fenced one's client; null for the open one. */
  clientId: string | null;
  /** What the cache's records hold, Shared and not; null where `buildctl du` didn't answer. */
  sharedBytes: number | null;
  privateBytes: number | null;
  /** The content store's ingests; null where they couldn't be read. */
  ingestBytes: number | null;
  /** What the agent did to make room for the build, and df's used once it had; null where the disk had room. */
  made: { by: "prune" | "remake"; usedBytes: number | null } | null;
}

/**
 * The gateway's ConfigMap as its agent last rendered it (AFK-1815): every
 * file's key and value in bytes, which is what Kubernetes counts against its
 * 1 MiB, and the largest file, which is what to cut. Said whether or not the
 * render was applied, so one too large to send is still seen.
 */
export interface CellGatewayConfig {
  bytes: number;
  largest: string;
  largestBytes: number;
  at: string;
  /**
   * Its gateway routes model calls by the account a token names, through a
   * slot per account (AFK-2758): the hub hands its sessions account-bearing
   * tokens only then. Absent from an agent older than that.
   */
  accountSlots?: boolean;
  /**
   * It signs Bedrock by the account a token names too, through a slot per
   * Bedrock account on its runtime host (AFK-3059). Absent from an agent
   * older than that, whose Bedrock sessions share their client's one slot.
   */
  bedrockSlots?: boolean;
  /**
   * It signs Bedrock through IAM Roles Anywhere (AFK-2634): it trades a
   * slot's certificate for an hour's credentials, the agent itself since
   * AFK-3892. Absent from an agent older than that, which would sign with
   * the certificate as a key file.
   */
  rolesAnywhere?: boolean;
  /**
   * It puts a Kiro account's key in on that account's own two hosts, for a
   * token naming the account, and refuses those hosts to every other token
   * and to evals (AFK-6740). Absent from an agent older than that, which
   * would ignore a client's `kiro` slots.
   */
  kiroSlots?: boolean;
  /**
   * It lets a research token naming a Kiro account meet that account's two
   * hosts through its slot (AFK-7049). Absent from an agent older than that,
   * which refuses them to research.
   */
  kiroResearch?: boolean;
  /**
   * It puts a Kiro account's sign-in in (AFK-8027, made by AFK-8028): an
   * access token in place of a key, `tokentype` dropped and the profile's ARN
   * supplied. Absent from an agent older than that, which would send a
   * sign-in as a key and have Kiro answer `Invalid token`.
   */
  kiroSignIn?: boolean;
  /**
   * It takes an inspected entry's rules with keys, query parameters and a
   * search's qualifiers of their own (AFK-9815, `EgressRule`): the hub joins
   * every source's rules for github.com and api.github.com into one entry,
   * and gives its sessions a client's `read` uses, only then. Absent from an
   * agent older than that, which would put no key in on such a rule.
   */
  ruleKeys?: boolean;
  /**
   * Its revocations outgrew their ConfigMap (AFK-8986): the oldest `dropped`
   * were left out, and its gateway refuses every token issued at or before
   * `before` in their place. Absent where all fit, and from an agent older
   * than that, which stopped writing new revocations instead.
   */
  revokedCut?: { dropped: number; before: string };
  /**
   * The installation's own registries its cell reads packages and images from
   * (AFK-2149), as the cell's values name them: the hub's orders then send it
   * afk's base list without the public registries those replace. Absent where
   * the cell names none, and from an agent older than that.
   */
  registries?: CellRegistries;
}

/** A cell's own registries (AFK-2149): where its pods install npm and PyPI packages, in place of the public registries. */
export interface CellRegistries {
  /** An AWS CodeArtifact domain, whose token the cell's agent trades by its own role and its gateway alone holds. */
  codeartifact: CodeArtifactDomain;
}

/** A CodeArtifact domain and the repositories in it that npm and pip read. */
export interface CodeArtifactDomain {
  domain: string;
  /** The account that owns the domain. */
  owner: string;
  region: string;
  npm: string;
  pypi: string;
  /** The S3 bucket CodeArtifact keeps the domain's packages in, which it redirects npm's tarball reads to. */
  assets: string;
}

/**
 * An agent's hello: its report, and the tasks it holds now (AFK-1273), which
 * an agent from before sends none of. Absent is unknown, never none: the hub
 * fails no task of an agent that didn't say.
 */
export interface CellHello extends CellReport {
  tasks?: string[];
  /** Its agent's own pod (AFK-5351), said at every hello: absent from an agent older than that. */
  agentPod?: CellAgentPod;
  /** The API server's way to its webhooks, as its last dry run read it (AFK-10973): null where it reads none, absent from an agent older than that. */
  webhookPath?: CellWebhookPath | null;
}

/**
 * The API server's way to the cell's own webhooks (AFK-10973), read by a
 * server-side dry run of a pod made in one of its clients' namespaces that
 * names an afk image no release signed, so the verify webhook is called and
 * always refuses it:
 * - `answered`: the verify webhook refused it, so the whole way, through the
 *   agent's NetworkPolicy, reached the agent and back;
 * - `unanswered`: the API server failed calling one of the cell's webhooks,
 *   so every pod start in its clients' namespaces is refused as well;
 * - `admitted`: the pod was let in, so the verify webhook was skipped or let
 *   it through;
 * - `unread`: refused by something else first, or the call failed.
 */
export interface CellWebhookPath {
  verdict: "answered" | "unanswered" | "admitted" | "unread";
  namespace: string;
  /** When the dry run was sent. */
  at: string;
  /** What the API server answered, cut short; null where it admitted the pod. */
  message: string | null;
}

/**
 * A poll's body: what the agent says of its sessions (AFK-639), where it runs
 * them, and the tasks it holds as it polls (AFK-1794), which an agent from
 * before sends none of: absent is unknown, never none.
 */
export interface CellPoll {
  sessions?: CellSessionReport;
  tasks?: string[];
}

/**
 * A new cell's join (AFK-811), posted to `/api/cells/join` on the door's join
 * hostname: its one-time token, the request for its first client
 * certificate, and the display name its chart gives it.
 */
export interface CellJoin {
  token: string;
  csr: string;
  name: string;
}

/** A cell's agent renewing its client certificate with the one it holds (AFK-811), at `/api/cells/agent/certificate`. */
export interface CellCertificateRequest {
  csr: string;
}

/**
 * A cell's ask for a JWT for the hub's OpenBao (AFK-811), at
 * `/api/cells/agent/openbao-jwt`: for one client it serves and one purpose,
 * its External Secrets (`eso`), a delivery's copy (`delivery`) or its egress
 * gateway's credentials (`gateway`, AFK-1000). An `eso` one names the
 * environment whose store holds it (AFK-2529): `product`, its slug, and
 * `environment`, its name, each in `cells/names.ts`'s grammar. An agent from
 * before that names neither.
 */
export interface CellOpenBaoJwtAsk {
  clientId: string;
  purpose: "eso" | "delivery" | "gateway";
  product?: string;
  environment?: string;
}

/**
 * What an agent says of a task it still runs (AFK-2288), posted to
 * `/api/cells/agent/progress`: a check's output so far, in its answer's
 * shape, setup's then the check's.
 */
export interface CellTaskProgress {
  taskId: string;
  /** Its output so far; absent where the word is only where its pod stands. */
  output?: string;
  /** Where a check's pod stands (AFK-4435), said as it changes; an agent from before says nothing of it. */
  pod?: CheckPodRoom;
  /** Beside `placed`, what its pod prepares before its command (AFK-5810); an agent from before says nothing of it. */
  step?: CheckPodStep;
  /** Beside `step`, where that step still waits for its image to pull. */
  pulling?: boolean;
}

/**
 * Where a check's pod stands, as its cell's agent says (AFK-4435): on a
 * node; Pending for a node the cluster's autoscaler is adding; Pending for
 * room no node can make; or made again on the cell's own pool, having
 * fallen back from the checks pool.
 */
export type CheckPodRoom = "placed" | "node" | "room" | "cell";

/**
 * What a placed check pod prepares before its command, as its cell's agent
 * says (AFK-5810): fetching the tree, copying or fetching the kept files,
 * setup, or starting the check's own container.
 */
export type CheckPodStep = "tree" | "keep" | "setup" | "check";

/** A placed check pod's step, and whether it still waits for that step's image. */
export interface CheckPodPrep {
  step: CheckPodStep;
  pulling: boolean;
}

/** A check pod's landing became its train's head (AFK-4435), at `at` (ms). */
export interface CheckHeadArgs {
  clientId: string;
  /** The pod's name, as its `check` task named it. */
  name: string;
  at: number;
}

/**
 * How long a cell's agent keeps a build waiting for its turn on a BuildKit
 * (AFK-4217), which runs one build at a time, before failing it: what each
 * build's ask, and the gateway token its RUN steps take, add to the build's
 * own time, since both are set when the hub asks.
 */
export const BUILDKIT_WAIT_MS = 1_800_000;

/**
 * How a cell serves its clients' environments (AFK-814, ADR 0070): its short
 * name, which prefixes every namespace it makes; the domain its wildcard
 * certificate and DNS record cover, under which each environment's host is
 * one label; and its ingress, as its clients' production has it.
 */
export interface CellEnvironments {
  /** The chart's `name`: `devsquad`. */
  cell: string;
  /** `cell.afk.example.com`: an environment is `<env>-<slug>.<domain>`. */
  domain: string;
  /** Gateway API on the cell's own Gateway, or ingress-nginx (class `nginx`). */
  ingress: "gateway" | "nginx";
  /** The Gateway routes attach to, where `ingress` is `gateway`. */
  gateway: { name: string; namespace: string } | null;
}

export interface Cell extends CellReport {
  id: string;
  /**
   * `local` is the machine afk runs on, off a hub (AFK-1188): its
   * `sessionBudget` is a count of Do sessions, set on Settings › Cells, and
   * it has no agent. `hosted` is a cell that joined a hub, its budget its
   * agent's report.
   */
  kind: CellKind;
  /** Whether the cell is paused, and how hard (AFK-1188); null while it runs. */
  pause: CellPause | null;
  joinedAt: string;
  lastSeenAt: string | null;
  forgottenAt: string | null;
}

export type CellKind = "local" | "hosted";

/**
 * How hard a cell is paused (AFK-1188), mildest first:
 * - `todos`: nothing new starts, and the Dos running carry on until their
 *   todos close, revivals included;
 * - `turn`: each Do pushes its branch and rests when its turn ends;
 * - `now`: each Do's turn is interrupted and it rests where it is.
 * At `turn` and `now` the managers' scheduled wakes wait too. Explorations,
 * a person's own conversations and a Do answering questions always run.
 */
export type PauseStrength = "todos" | "turn" | "now";
export const PAUSE_STRENGTHS: readonly PauseStrength[] = ["todos", "turn", "now"];

export interface CellPause {
  strength: PauseStrength;
  at: string;
  /** Who paused it, as people are named; null where no person did. */
  by: string | null;
  /**
   * Paused since it joined (AFK-3927): its first hello paused it, dated from
   * its join, until an Admin resumes it once its fence is probed.
   */
  sinceJoin: boolean;
}

/** A client's weight in a cell (AFK-1188): 0–10, 1 where none is set. */
export interface CellShare {
  clientId: string;
  weight: number;
}

/** A client a cell serves, as the agent needs it to make its namespaces. */
export interface CellClient {
  id: string;
  slug: string;
  name: string;
  /**
   * When the client was given this cell (AFK-3227), on the hub's clock: its
   * agent writes it onto the client's namespaces, and a release no newer
   * than it is from before the client came back, and ignored. Absent from a
   * hub from before, or for a client assigned before it was kept.
   */
  since?: string;
  /**
   * Its products' slugs (AFK-6259): what its reader on the cell's Zot reads,
   * `products/<slug>/`, and nothing else there. Sent with a cell's orders
   * alone; absent from a hub from before, whose cells give it no read.
   */
  products?: string[];
}

/** The chart a hub names for its cells (AFK-811): a cell runs exactly this digest. */
export interface CellChart {
  version: string;
  digest: string;
}

/**
 * What the hub asks of a cell, besides the clients it serves (which every
 * poll carries whole, so a cell reconciles rather than replays), each task by
 * its action, with what it is given and what the agent answers. The agent's
 * handler map is typed off this, so a task the hub can send and the agent
 * doesn't handle fails the typecheck (AFK-1096):
 * - `copy`: a delivery's copy (AFK-636), a digest from the cell's Zot into a
 *   target registry, run as a Job in the client's delivery namespace under
 *   that client's delivery identity.
 * - `digest`: what a delivery target's tag names now (AFK-1195), read as
 *   the copy is, in the client's delivery namespace.
 * - `check`: one of the lander's checks (AFK-812), run as a pod in the
 *   client's checks namespace, which holds no secret.
 * - `env-*`: an environment's work (AFK-814, `cells/environments.ts`): its
 *   images built from a tree the hub offered (`env-build`), its chart or
 *   manifests installed (`env-install`), and acting on it once it runs.
 *   `env-exec` runs one command in a workload of it (AFK-4977), as its
 *   deployer, for the Do or Verify that holds it.
 * - `session`: a session's Sandbox (AFK-639).
 * - `toolchain-build`: a product's toolchain (AFK-1070), built as a pod in
 *   the client's builds namespace, its one credential a push sign-in for it.
 * - `image-build`: a check's images or afk's own release (AFK-638).
 * - `delivery-build`: a delivery's images (AFK-1195), built for its target's
 *   platform as a pod in the client's delivery namespace, its one credential
 *   a push sign-in for that target's delivery repository.
 * - `images`: every image the cell's pods run (AFK-1453), for the hub's
 *   vulnerability monitor.
 * - `probe`: one GET of each URL a product's Ops policy declares for its
 *   delivery targets (AFK-1753), timed from the cell, for the measured gate.
 * - `env-door`: one connection to a Do's own environment's machines door,
 *   dialled back to the hub (AFK-1683), for that Do's Mac agent in a VM.
 * - `check-service`: one connection to a service of a Mac check's held pod
 *   (AFK-3650), dialled back to the hub the same way, for the Mac job.
 * - `pool-room`: the disks its environments' pool attaches and what holds
 *   them (AFK-4379), which the hub reads before a copy or a Do's own
 *   environment deploys there.
 * - `cell-read`: the agent's own log, its clients' namespaces' events and
 *   pod state, and the cluster's system pods (AFK-7221), for product afk's
 *   sessions' `read_cell`, reduced and masked in the cell.
 */
export interface CellTasks {
  copy: { args: CopyArgs; result: CopyResult };
  digest: { args: DigestArgs; result: DigestResult };
  check: { args: CheckArgs; result: CheckResult };
  "check-stop": { args: CheckStopArgs; result: CheckStopResult };
  "check-head": { args: CheckHeadArgs; result: { told: boolean } };
  "check-keep": { args: CheckKeepArgs; result: CheckKeepResult };
  "env-build": { args: EnvBuildArgs; result: EnvBuildResult };
  "env-install": { args: EnvInstallArgs; result: EnvInstallResult };
  "env-restart": { args: EnvActArgs; result: Record<string, unknown> };
  "env-stop": { args: EnvActArgs; result: Record<string, unknown> };
  "env-status": { args: EnvActArgs; result: Record<string, unknown> };
  "env-logs": { args: EnvActArgs; result: Record<string, unknown> };
  "env-report": { args: EnvActArgs; result: Record<string, unknown> };
  "env-remove": { args: EnvActArgs; result: Record<string, unknown> };
  "env-exec": { args: EnvExecArgs; result: EnvExecResult };
  "env-secret": { args: EnvSecretArgs; result: EnvSecretResult };
  "env-door": { args: EnvDoorArgs; result: { piped: string } };
  "check-service": { args: CheckServiceArgs; result: { piped: string } };
  session: { args: SessionArgs; result: SessionResult };
  "toolchain-build": { args: ToolchainBuildArgs; result: Record<string, unknown> };
  "image-build": { args: ImageBuildArgs; result: ImageBuildResult };
  "release-sign": { args: ReleaseSignArgs; result: ReleaseSignResult };
  "release-keep": { args: ReleaseKeepArgs; result: ReleaseKeepResult };
  "release-drop": { args: ReleaseDropArgs; result: ReleaseDropResult };
  "release-unhold": { args: ReleaseUnholdArgs; result: ReleaseUnholdResult };
  "env-hold": { args: EnvHoldArgs; result: EnvHoldResult };
  "delivery-build": { args: DeliveryBuildArgs; result: DeliveryBuildResult };
  images: { args: Record<string, never>; result: CellImagesResult };
  "pool-room": { args: Record<string, never>; result: EnvRoomResult };
  probe: { args: ProbeArgs; result: ProbeAnswer };
  "cell-read": { args: CellReadArgs; result: CellReadResult };
  "click-op-run": { args: ClickOpRunArgs; result: ClickOpRunResult };
  "click-op-run-stop": { args: ClickOpRunStopArgs; result: { stopped: boolean } };
  "click-op-run-code": { args: ClickOpRunCodeArgs; result: { sent: boolean } };
}

/**
 * What `read_cell` reads of a cell (AFK-7221, the Security lead's AFK-7189):
 * - `agent-log`: the cell agent's own pods' log;
 * - `events`: events in the cluster's system namespaces (`CELL_READ_SYSTEM`
 *   in `cell-read.ts`) and in the
 *   client namespaces where the agent holds the client role;
 * - `pods`: those namespaces' pods, each reduced to `CellPodState`;
 * - `pod-log`: one pod's log, in a system namespace alone,
 *   never a client's.
 */
export type CellReadKind = "agent-log" | "events" | "pods" | "pod-log";

export interface CellReadArgs {
  read: CellReadKind;
  /** The reading session's client: names in every other client's namespaces are masked in the cell. */
  readerClientId: string;
  /** One namespace, as the cell names it; every one it may read where absent. `pod-log` needs one. */
  namespace?: string;
  /** One pod: `pod-log` needs one; for `agent-log` and `pods`, only that pod. */
  pod?: string;
  sinceSeconds: number;
  /** Most lines read from each container, newest kept. */
  tailLines: number;
}

/**
 * A pod as `read_cell` returns it (AFK-7221): the Security lead's fixed list
 * of fields, never its spec, env, args, volumes or annotations, since a
 * session pod's spec carries a live boot ticket. AFK-7223 shares the list.
 */
export interface CellPodState {
  namespace: string;
  name: string;
  phase: string | null;
  /** The pod's status reason (Evicted, DeadlineExceeded), where it has one. */
  reason: string | null;
  conditions: { type: string; status: string; reason: string | null }[];
  node: string | null;
  priorityClass: string | null;
  containers: CellPodContainer[];
  /** Only for a pod in kube-system (AFK-10921): whether it runs on the host network. */
  hostNetwork?: boolean;
  /** Only for a pod in kube-system (AFK-10921): its labels, as a NetworkPolicy peer selects them. */
  labels?: Record<string, string>;
}

export interface CellPodContainer {
  name: string;
  init: boolean;
  requests: Record<string, string>;
  limits: Record<string, string>;
  restarts: number;
  /** Its state: running, waiting or terminated, with the waiting or terminated reason. */
  state: string | null;
  reason: string | null;
  /** The last end's reason and exit code, where it restarted. */
  lastReason: string | null;
  lastExitCode: number | null;
  /** The digest the node runs, from its status's imageID; never the image's tag or registry. */
  imageDigest: string | null;
}

export interface CellEvent {
  namespace: string;
  /** The object it is about: kind and name. */
  kind: string | null;
  name: string | null;
  type: string | null;
  reason: string | null;
  message: string;
  count: number;
  /** When it was last seen, as an ISO time. */
  last: string | null;
}

export interface CellReadResult {
  /** Log lines, each led by its timestamp, then its pod and container: `agent-log` and `pod-log`. */
  lines?: string[];
  events?: CellEvent[];
  pods?: CellPodState[];
  /** The namespaces read, masked as their names are. */
  namespaces: string[];
  /** Names the agent masked because they are another client's. */
  masked: number;
  /** A namespace or pod it couldn't read, and why. */
  errors: { where: string; error: string }[];
  /** Log lines it read and didn't send, past its most (AFK-8984); absent from an agent before it. */
  cut?: number;
  /** Each `pod/container` whose scan stopped at `tailLines`, so its older lines in the window weren't read (AFK-8984); absent from an agent before it. */
  scanFull?: string[];
}

/**
 * The disks its environments' pool attaches (AFK-4379), as the scheduler
 * counts them: each node's attach limit (its CSINode's allocatable count),
 * the pool's most nodes (the chart's `environments.most`), and every disk
 * claim in each of the cell's environment namespaces, whatever its phase,
 * since a claim waiting for its first pod still takes a slot once it runs.
 * `foreign` counts disks attached on the pool's nodes that none of those
 * claims names: another cell's environments on the same pool.
 */
export interface EnvRoomResult {
  /** Disks one of its nodes attaches, the least any says; null where no node of it is up and none has said since the agent started. */
  perNode: number | null;
  /** The pool's most nodes; null where the chart names none. */
  most: number | null;
  /** Its nodes up now. */
  nodes: number;
  foreign: number;
  namespaces: EnvRoomNamespace[];
  /** What the pool's nodes give by request (AFK-8179); absent from an agent before it, which is judged by disks alone. */
  requests?: EnvRoomRequests;
}

/** CPU, memory and node-local disk, as a pod's requests count them (AFK-8179). */
export interface RoomResources {
  cpuMillis: number;
  memoryBytes: number;
  diskBytes: number;
}

/**
 * The environments pool's room by request (AFK-8179), as the scheduler
 * places a pod: `node`, the least each node gives (its allocatable CPU,
 * memory and ephemeral-storage), kept from the last read while no node is
 * up, else null; `others`, the requests of pods on the pool's nodes outside
 * the environment namespaces (the system's daemons on each, and a journey's
 * replay); `replays`, whether the cell puts a journey's record run on
 * this pool; and `replaying` (AFK-9160), the part of `others` that the
 * cell's checks namespaces' pods ask (journey replays and staging rounds'
 * checks running or waiting there), absent from an agent before it.
 */
export interface EnvRoomRequests {
  node: RoomResources | null;
  others: RoomResources;
  replays: boolean;
  replaying?: RoomResources;
}

/**
 * One pod of an environment that can't come up by itself (AFK-4808), as the
 * agent's `env-status` lists it under `trouble`: its first container waiting
 * on an image that won't pull or a crash loop, and since when.
 */
export interface EnvironmentTrouble {
  pod: string;
  container: string;
  /** The container's waiting reason: ImagePullBackOff, ErrImagePull, InvalidImageName or CrashLoopBackOff. */
  reason: string;
  /** The waiting message, or a crashing container's last exit, cut to 600 characters. */
  message: string;
  /** When the pod last stopped being ready, or was made, as an ISO time: what the hub's bound counts from. */
  since: string | null;
}

/** One environment namespace's disk claims (AFK-4379), by its product's slug and environment's name. */
export interface EnvRoomNamespace {
  product: string;
  env: string;
  claims: number;
  /** Its pods' requests together, placed or waiting for a node (AFK-8179); absent from an agent before it. */
  requests?: RoomResources;
  /** When the namespace was made, as an ISO time (AFK-10922); absent from an agent before it. */
  createdAt?: string;
}

/** The URLs to probe once each (AFK-1753): only what a product's accepted Ops policy declares. */
export interface ProbeArgs {
  urls: string[];
  /** How long one probe may take before it counts as a timeout. */
  timeoutMs: number;
  /**
   * The probes in a form other than a bare GET (AFK-4639), each by the key
   * its outcome answers under. Sent only to a cell whose hello says it reads
   * them (`CellReport.probeForms`); an agent from before ignores the field.
   */
  probes?: ProbeTask[];
}

/**
 * A probe in one of the forms an Ops policy's `probe:` line takes beyond a
 * bare GET (AFK-4639), each read from outside with no credentials and none
 * of them writing: a GET or a HEAD that should answer `expect`, a gRPC
 * health check (`grpc.health.v1.Health/Check`, over TLS where `tls`, of
 * `service`, '' for the server as a whole), or a TCP connect.
 */
export type ProbeSpec =
  | { kind: "http"; method: "GET" | "HEAD"; url: string; expect: string }
  | { kind: "grpc"; host: string; port: number; tls: boolean; service: string }
  | { kind: "tcp"; host: string; port: number };

/** One probe to run, and the key its outcome answers under (`ProbeOutcome.url`). */
export interface ProbeTask {
  key: string;
  spec: ProbeSpec;
}

/**
 * One probe's outcome: the status it answered (a redirect as its own, never
 * followed), or `timeout` or `failed` where it answered nothing, how long the
 * whole response took, and its body's size. A gRPC health check answers its
 * serving status (`SERVING`, `NOT_SERVING`, `UNKNOWN`, `SERVICE_UNKNOWN`), or
 * `grpc-<code>` where the call itself failed, and a TCP connect `open` or
 * `refused` (AFK-4639).
 */
export interface ProbeOutcome {
  /** The URL probed, or a `ProbeTask`'s key. */
  url: string;
  status: string;
  ms: number;
  bytes: number;
}

export interface ProbeAnswer {
  outcomes: ProbeOutcome[];
}

export type CellAction = keyof CellTasks;

/** One task, as the hub asks it: its action and that action's args. */
export type CellTask = { [A in CellAction]: { action: A; args: CellTasks[A]["args"] } }[CellAction];

/** A command at a poll: a task, with the id its answer names. */
export type CellCommand = { [A in CellAction]: { type: "task"; taskId: string; action: A; args: CellTasks[A]["args"] } }[CellAction];

export type EnvironmentAction = Extract<CellAction, `env-${string}`>;

/** What a delivery's copy answers: the digest the target now holds. */
export interface CopyResult {
  digest: string;
  output: string;
}

/** What a target's tag names now; null where it names nothing. */
export interface DigestResult {
  digest: string | null;
}

/**
 * An environment's images to build (AFK-814), at `sha` from the tree the hub
 * offered, into `products/<product>/env-<name>:<sha>`. `contexts` and
 * `before` name an image's `previous` (AFK-1080): the same image at the
 * nearest of `before` the cell's Zot holds.
 */
export interface EnvBuildArgs {
  clientId: string;
  product: string;
  /** Which environment: a Do's own (`do-<ref>`) runs its unlanded branch, so its images build fenced (AFK-1562). */
  env?: string;
  sha: string;
  tree: string;
  images: {
    name: string;
    dockerfile: string;
    context: string;
    target: string | null;
    args: Record<string, string>;
    contexts?: Record<string, string>;
    before?: string[];
  }[];
  /** A Do's own environment's images' way out (AFK-1562): this build's own token, job `build`, which their RUN steps leave through the gateway with. */
  gateway?: RunGateway;
  /**
   * How long, in milliseconds, its build may wait for its BuildKit's turn
   * while the line ahead moves (AFK-7862): its gateway token's life less the
   * build's own time. Absent, or from an agent before it, the build waits
   * `BUILDKIT_WAIT_MS` in all.
   */
  turnWait?: number;
}

export interface EnvBuildResult {
  images: Record<string, BuiltImage>;
  output: string;
}

/** An environment's install (AFK-814): its chart or manifests from the tree, into its own namespace or a virtual cluster there. */
export interface EnvInstallArgs {
  clientId: string;
  product: string;
  env: string;
  virtual: boolean;
  tree?: string;
  chart?: { path: string; values: string[]; set: string[] } | null;
  manifests?: string | null;
  health?: string | null;
  /** A Do's own environment's way out (AFK-1562): its token, job `environment`, which the agent puts in its namespace's Secret `afk-egress`. */
  gateway?: RunGateway;
  /**
   * The minutes the chart's install waits for its pods (AFK-7861): the
   * declaration's `install_wait`. An agent given none waits
   * `INSTALL_WAIT_MINUTES`, and refuses the install for one out of range
   * (AFK-8996); one from before this field ignores it.
   */
  wait?: number;
}

/**
 * How long a chart's install waits for its pods where its declaration names
 * no `install_wait` (AFK-7861), as it always had. Its pods wait on what a
 * check's pod in the same cells waits on, a node and its pulls, and check
 * pods took 25 s at the median from being made to running their command,
 * 6.2 minutes at the 99th percentile and 18.4 at the longest (19,184 pods,
 * check_runs.before_ms, 2 to 23 Nov 2026); afk keeps no install's own time.
 * A product whose pods are slower, as a copy of afk seeding its board is,
 * declares its own (2.47).
 */
export const INSTALL_WAIT_MINUTES = 10;
/**
 * The longest `install_wait`: an install held past an hour is a fault to
 * see, not to wait out. The longest delivery of afk's own hub, which installs
 * the same charts on a cluster, took 21.8 minutes (123 delivered, 14 Oct to
 * 23 Nov 2026), and an install's own wait sits inside the hub's ask for it,
 * `installAskMs`, worked out from the same value.
 */
export const INSTALL_WAIT_MAX = 60;
/**
 * How many of one gateway pod's requests the agent ships to the hub in a
 * call (AFK-1000): a few hundred lines' rows, written by the hub in one
 * store write. The hub takes {@link GATEWAY_LOG_BATCH_MOST} (AFK-8997).
 */
export const GATEWAY_LOG_BATCH = 500;

/**
 * The most requests the hub takes in one gateway log call: four of the
 * agent's batches, so an agent a release ahead whose batch grew is still
 * taken while the hub catches up, and a body past it is no agent's (AFK-8997).
 */
export const GATEWAY_LOG_BATCH_MOST = 4 * GATEWAY_LOG_BATCH;

/**
 * The most a sessions pod limit, or the pods counted against it, may read
 * (AFK-7852): Kubernetes' own tested bound of 150,000 pods a cluster, a bound
 * afk doesn't set. It bounds what a cell's values and report may say, not
 * work, so a derived limit is never dropped as out of range.
 */
export const SESSION_PODS_MAX = 150_000;

export interface EnvInstallResult {
  output: string;
}

/** An act on a running environment: restart, stop, status, logs, its report, or its removal. */
export interface EnvActArgs {
  clientId: string;
  product: string;
  env: string;
  virtual?: boolean;
  /** `env-logs` alone (AFK-13434): only pods whose name, inside a virtual cluster where it runs in one, holds this text. */
  pod?: string;
  /** `env-logs` alone: how far back each container's log is read, in seconds. */
  sinceSeconds?: number;
  /** `env-logs` alone: most lines read from each container, its newest. */
  tailLines?: number;
}

/**
 * An environment's pods' logs (AFK-13434): each line led by its timestamp
 * and `<pod>/<container>`, in time order, the newest kept where they
 * outgrew the agent's most, and `cut` counts those it didn't send.
 * `scanFull` names each container whose read stopped at `tailLines`, so its
 * older lines in the window weren't read. `logs` tells this answer from an
 * agent's before AFK-13434, whose `lines` held each container's last 4,000
 * characters under a `── <pod>/<container> ──` line, or `missing` where
 * the namespace was gone.
 */
export type EnvLogsResult = {
  logs: true;
  lines: string[];
  cut: number;
  scanFull: string[];
  errors: { where: string; error: string }[];
};

/**
 * One command in a workload of a running environment (AFK-4977): `kubectl
 * exec` as the environment's deployer, in the namespace the agent computes
 * from the product and the environment, with no shell and no stdin.
 */
export interface EnvExecArgs {
  clientId: string;
  product: string;
  env: string;
  virtual?: boolean;
  /** `deployment/<name>`, `statefulset/<name>`, `daemonset/<name>` or `pod/<name>`. */
  workload: string;
  container?: string | null;
  command: string[];
  /** How long the command may run before the agent stops it. */
  limitMs: number;
}

/**
 * How it came out. `exitCode` is the command's own, and null where it never
 * gave one: `error` then says what stopped it (no such workload, exec
 * refused, the time limit, a cut stream). `output` is stdout and stderr as
 * they came, its tail where it outgrew the agent's cap, and `cut` says so.
 */
export interface EnvExecResult {
  exitCode: number | null;
  output: string;
  cut: boolean;
  error?: string;
}

/**
 * Values put into one Secret of a Do's own copy (AFK-7610), as the copy's
 * deployer, in the namespace the agent computes from the product and the
 * environment: only a `do-` environment, never integration's. Each value
 * base64; the agent writes them by server-side apply, so it makes the Secret
 * where none stands and changes no key but these, then restarts `restart`
 * and waits up to `limitMs` for each to be ready.
 */
export interface EnvSecretArgs {
  clientId: string;
  product: string;
  env: string;
  virtual?: boolean;
  secret: string;
  values: { key: string; data: string }[];
  /** `deployment/<name>`, `statefulset/<name>` or `daemonset/<name>`. */
  restart: string[];
  limitMs: number;
}

/**
 * How it came out: the keys written, and each workload restarted, whether
 * it rolled out ready in time, and what kubectl said, never a value.
 */
export interface EnvSecretResult {
  written: string[];
  restarted: { workload: string; ready: boolean; output: string }[];
}

/** The most the agent gives one key's apply, or one workload's `rollout restart`. */
export const SECRET_STEP_MS = 60_000;

/**
 * The longest the agent can take over a write, one step after another: an
 * apply for each key, then for each workload a restart and a rollout status
 * up to `limitMs` and the 10 s past it the agent allows kubectl. The hub
 * waits this long, and a minute more, before it calls the write lost.
 */
export function secretPutMs(put: Pick<EnvSecretArgs, "values" | "restart" | "limitMs">): number {
  return put.values.length * SECRET_STEP_MS + put.restart.length * (SECRET_STEP_MS + put.limitMs + 10_000);
}

/**
 * A pipe to a Do's own environment's machines door (AFK-1683): the agent
 * connects to the door in that environment's virtual cluster and dials it
 * back to the hub's side port on `stream`, for a Mac agent in a VM joined to
 * that environment.
 */
export interface EnvDoorArgs {
  clientId: string;
  product: string;
  env: string;
  virtual: boolean;
  stream: string;
}

/**
 * A pipe to one service of a Mac check's held pod (AFK-3650): the agent
 * connects to the pod it is holding, on a port one of its services
 * declares, and dials it back to the hub's side port on `stream`, as
 * `env-door` does, for the Mac job the check runs.
 */
export interface CheckServiceArgs {
  clientId: string;
  /** The held pod, as its `check` task named it. */
  name: string;
  port: number;
  stream: string;
}

/** What a session's task answers: how its Sandbox was applied. */
export interface SessionResult {
  applied: string;
}

/** What an image build answers: each image by digest in the cell's Zot, and a release's chart. */
export interface ImageBuildResult {
  images: Record<string, BuiltImage>;
  chart: BuiltChart | null;
  output: string;
  /** Why an `adopt` found nothing to join (AFK-5290): the agent built nothing. */
  lost?: string;
}

/** Every image a cell's pods run (AFK-1453), by namespace, and each namespace's cell label. */
export interface CellImagesResult {
  cell: string;
  namespaces: Record<string, string | null>;
  images: Record<string, string[]>;
}

/**
 * Images built with the cell's BuildKit from a tree the hub offered
 * (AFK-638, `cells/images.ts`): a lander's check image (`check`), or afk's
 * own release, its platform images and its cell chart (`release`).
 */
/**
 * A release's signatures, which afk's server made with its OpenBao's transit
 * key, for the cell to attach beside each artefact it built (AFK-1874,
 * `release-signing.ts`): each a cosign payload and signature, base64.
 */
export interface ReleaseSignArgs {
  signatures: { repository: string; digest: string; payload: string; signature: string }[];
}

/** Each signature's manifest digest in the cell's Zot, by `<repository>@<digest>`. */
export interface ReleaseSignResult {
  signatures: Record<string, string>;
}

/**
 * A tag the cell's Zot keeps a release by (AFK-4096), put on each of its
 * artefacts and, as `<tag>.sig`, on each one's signature: `_built-<short>`
 * once the release has built in full, the one moving `_prepared` on the
 * release a hub has prepared, the one moving `_integration` on the hub
 * and runner afk's integration runs (AFK-5202), the one moving `_pinned` on
 * the release a rehearsal pins (AFK-7102), or `_held-<short>` on a release
 * something holds (AFK-10747). Zot's retention counts each apart from the
 * build's own tags (`deploy/cell/chart/templates/zot.yaml`), so neither a
 * failed build's images nor a later build's chart can untag a release
 * these name.
 */
export interface ReleaseKeepArgs {
  tag: string;
  artefacts: { repository: string; digest: string; signature?: string | null }[];
}

/** How many manifests it tagged. */
export interface ReleaseKeepResult {
  kept: number;
}

/**
 * `_held-<short>` taken off every release under `repositories` that `keep`
 * doesn't name (AFK-10747): what the hub holds now, so a tag left by a
 * hold the hub no longer remembers goes too.
 */
export interface ReleaseUnholdArgs {
  keep: string[];
  repositories: string[];
}

/** How many tags it took off, signatures' included. */
export interface ReleaseUnholdResult {
  untagged: number;
}

/**
 * The images a product's environments run, each held in the cell's Zot by
 * `tag`, `_held-<digest's first twelve>` (`heldDigestTag`), which Zot's
 * retention keeps apart from the newest `keepTags` of its repository
 * (AFK-10882); and every other `_held-` tag in the product's `env-*`
 * repositories taken off, so Zot's GC takes what no environment runs.
 * `images` is the whole of what the product's environments hold now, each
 * `<zot host>/products/<slug>/env-<name>@sha256:…`.
 */
export interface EnvHoldArgs {
  clientId: string;
  product: string;
  images: { ref: string; tag: string }[];
}

/**
 * What it held: how many tags it put on, each ref whose manifest the
 * cell's Zot no longer has (`gone`), each on another cell's host
 * (`elsewhere`, a row from before its client moved), each it couldn't
 * tag with why (`failed`), and how many tags it took off.
 */
export interface EnvHoldResult {
  kept: number;
  gone: string[];
  elsewhere: string[];
  failed: string[];
  untagged: number;
}

/**
 * Superseded releases taken out of the cell's Zot (AFK-7309): each
 * artefact's manifest deleted by digest, or by the build's own tag where its
 * row has no digests (a failed build), and then each blob it named, so the
 * bytes go at once rather than at Zot's GC. `keep` is every digest the hub
 * still keeps; the agent also keeps whatever any other tag names when it
 * deletes, a release's own build tag (`tag`) apart.
 */
export interface ReleaseDropArgs {
  artefacts: { repository: string; digest?: string | null; tag?: string | null }[];
  keep: { repository: string; digest: string }[];
}

/** What it took out: manifests deleted, blobs deleted and their bytes, and manifests kept because a tag or the hub still names them. */
export interface ReleaseDropResult {
  manifests: number;
  blobs: number;
  bytes: number;
  kept: number;
}

export interface ImageBuildArgs {
  clientId: string;
  product: string;
  purpose: "check" | "release";
  sha: string;
  tree: string;
  images: { name: string; dockerfile: string; context: string; target: string | null; args: Record<string, string>; platforms?: string[] }[];
  /**
   * A chart to package, with tree files copied into its `files/` as
   * `deploy/cell/package.sh` does. `image` names one of `images`, which the
   * agent stamps into the chart's values as `agentImage`, `afk/<image>:<tag>@<digest>`,
   * leaving the chart's files/agent.br out (AFK-4677), which only a hub
   * from before AFK-7337 packs into the tree.
   */
  chart?: { path: string; files?: string[]; image?: string } | null;
  /** A check's images' way out (AFK-1457): its check run's token, which their RUN steps leave through the gateway with. */
  gateway?: RunGateway;
  /**
   * A release a restarted hub asks for again (AFK-5290): the agent joins the
   * build of it it still runs, or answers the one that built within the hour,
   * and otherwise answers `lost`, building nothing. An agent older than that
   * ignores it and builds the commit again.
   */
  adopt?: boolean;
  /**
   * A check's images (AFK-12328): the pod they are for, as its `CheckArgs`
   * places it, so the agent builds them for the architecture of the nodes
   * that pod lands on. An agent older than that ignores it, and builds for
   * its BuildKit's own node.
   */
  pod?: CheckImagePod;
}

/** What places the pod a check's images are for (AFK-12328): `CheckArgs`'s `record`, `hold`, `cellPool` and `arch`, as flags. */
export interface CheckImagePod {
  record?: boolean;
  hold?: boolean;
  cellPool?: boolean;
  arch?: "arm64" | "amd64";
}

/** One image an `image-build` made, in the cell's Zot. */
export interface BuiltImage {
  ref: string;
  repository: string;
  digest: string;
  tag: string;
  /** A check's image's platform (AFK-12328), `linux/amd64`, which its pod is pinned to; absent from a release's, and from an agent older than that. */
  platform?: string;
  /** A release image's own config (AFK-4392): its `User` and the `PATH` in its `Env`, for the cell's platform; absent where it wasn't read. */
  config?: ImageRunsAs;
}

/** What an image's config says it runs as: its `User` as written, and its `PATH`, null where its `Env` has none. */
export interface ImageRunsAs {
  user: string;
  path: string | null;
}

/** A chart a release build packaged and pushed to the cell's Zot. */
export interface BuiltChart {
  name: string;
  version: string;
  /** The package's sha256, which a hub names in `cells.chart.digest`. */
  digest: string;
  /** The OCI manifest's digest in the cell's Zot. */
  manifest: string;
  repository: string;
  /** The agent image it names (AFK-4677), as stamped: `afk/agent:<tag>@<digest>`; absent where it runs the agent from its bundle. */
  agentImage?: string;
}

/**
 * A delivery's images to build in the client's cell (AFK-1195): each one the
 * declaration names at `sha`, its args filled for the target, for
 * `platform`, into `products/<product>/delivery-<target>/<image>` tagged with
 * the commit. `previous`, where an image takes it, is the digest last
 * delivered to the target from that same repository.
 */
export interface DeliveryBuildArgs {
  clientId: string;
  product: string;
  target: string;
  sha: string;
  /** The tree's token, offered this cell alone. */
  tree: string;
  platform: "linux/arm64" | "linux/amd64";
  images: {
    name: string;
    dockerfile: string;
    context: string;
    target: string | null;
    args: Record<string, string>;
    previous?: Record<string, string>;
    /**
     * Its build secrets (AFK-1168): each BuildKit id, and where OpenBao's
     * `delivery` mount holds it for this client (`<scope>/clients/<client>/<name>`)
     * and which field. Never a value: the agent syncs exactly these into a
     * Secret made for this build, which only that image's build mounts.
     */
    secrets?: { id: string; key: string; property: string }[];
  }[];
}

/** What a cell answers a delivery build with: each image by digest in its Zot, and how it was built. */
export interface DeliveryBuildResult {
  images: Record<string, { ref: string; repository: string; digest: string }>;
  /** The cell's nodes' platform, and whether the build was emulated on it. */
  native: string;
  emulated: boolean;
  output: string;
}

/**
 * A session to run in a cell (AFK-639): the agent applies its Sandbox in the
 * client's sessions namespace, resuming it where it is suspended, and answers
 * once it is applied. The pod is given only `ticket`, which its runner trades
 * for its boot.
 */
export interface SessionArgs {
  clientId: string;
  session: string;
  /** The Sandbox's name, and so its pod's hostname. */
  name: string;
  job: string;
  product: string | null;
  /** In the cell's Zot: `afk/runner:<tag>`. */
  runnerImage: string;
  /** The image the session runs in, and what the runner needs to know of it. */
  toolchain: { image: string; uid: number; gid: number; path: string; musl?: boolean };
  resources: { requests: Record<string, string>; limits: Record<string, string> };
  memoryBytes: number;
  ticket: string;
  /** The warm pool to claim its pod from (AFK-966), where the hub saw one ready; otherwise its Sandbox is made cold. */
  warm?: string | null;
  /** The client pool it was admitted to (AFK-1292); absent puts it on the cell's pool, as before. */
  pool?: "burst" | "steady";
  /**
   * A person waits on this start (AFK-4344's `personWaits`): under
   * Kubernetes placement its pod names the person class, ahead of roles and
   * passes, unless it is a Do's or a Verify's (AFK-4497). Absent, it is no
   * person's, as from a hub before it.
   */
  person?: boolean;
  /**
   * A Do revived by its change Verify's verdict (AFK-6072): under Kubernetes
   * placement its pod names the verdict class, ranked above a landing's but
   * evicting nobody, so it takes the room its round's pod frees. Absent, a
   * Do's class, as from a hub before it.
   */
  verdict?: boolean;
  /**
   * A Do on an open incident (AFK-3999), new or coming back: under
   * Kubernetes placement its pod names the incident class, ranked above the
   * verdict class but evicting nobody, so it takes freed room ahead of every
   * Verify and every other Do. Sent with `verdict`, so an agent from before
   * it, or one whose fence lacks the class, names the verdict class.
   */
  incident?: boolean;
  /**
   * How often this Do's session has been preempted (AFK-7449): under
   * Kubernetes placement its pod names the do-back tier that count gives, up
   * to the third, above a fresh Do's class but evicting nobody, so the next
   * preemption falls on a Do preempted fewer times. Absent, a Do's class, as
   * from a hub before it.
   */
  preempted?: number;
  /**
   * Where its warm claim binds no Sandbox in the agent's wait (AFK-3956):
   * `cold` has the agent release the claim and answer `unclaimed`, with what
   * the controller set on it, for the hub to start it cold. Absent, the start
   * fails, as an agent from before it does.
   */
  unclaimed?: "cold";
  /** A Do's Compose services, as sidecars carved from its size (AFK-1070). */
  services?: SidecarArgs[];
  /** The ConfigMap of its toolchain's service files, which the agent makes where it is missing: key to base64. */
  files?: { name: string; data: Record<string, string> } | null;
  /** Its product's mise cache at `/opt/mise` (AFK-1070). */
  mise?: boolean;
}

/** A Compose service in a Do's pod (AFK-1070): AFK-641's subset, its image placed, its memory carved from the Do's size. */
export interface SidecarArgs {
  name: string;
  /** `products/<slug>/toolchain/<service>@sha256:…` where the cell built it, else a public image, pinned, which the cell mirrors. */
  image: string;
  command: string[] | null;
  entrypoint: string[] | null;
  env: Record<string, string>;
  ports: number[];
  aliases: string[];
  health: { exec: string[]; intervalSeconds: number; timeoutSeconds: number; retries: number; startPeriodSeconds: number } | null;
  user: string | null;
  workingDir: string | null;
  /** Each a key of the files ConfigMap, and where the service mounts it. */
  files: { key: string; target: string }[];
  scratch: string[];
  memoryBytes: number;
}

/**
 * A click op's device-code run (AFK-10223, the Security standard's *Click
 * ops › A device-code run*): one pod in the client's checks namespace that
 * signs the approver in with the platform's command line, checks the
 * account and runs one script. Its output so far goes to the hub as the
 * task's progress, where afk reads the code and the link; the token stays in
 * the pod.
 */
export interface ClickOpRunArgs {
  clientId: string;
  /** The run's id, which names its pod and its gateway token. */
  runId: string;
  /** The image its command line runs on: afk's shell image by reference, or null for the cell's own Node image. */
  image: string | null;
  /** afk's fixed entrypoint, the script at its commit, and the stand-in's command line on a copy. */
  files: { entrypoint: string; script: string; standIn?: string };
  /** What the entrypoint reads: the approved account, and on a copy where its stand-in is. */
  env: Record<string, string>;
  /** Its way out through the cell's gateway: the run's own token, held by its forwarder alone. */
  gateway: RunGateway;
  deadlineS: number;
  /**
   * Its sign-in takes a code back (AFK-11666): the pod mounts a Secret of
   * its own, empty until `click-op-run-code` writes the approver's code
   * into it, in its run container alone.
   */
  codeBack?: true;
}

/**
 * The approver's pasted code for a code-back run (AFK-11666, AFK-11904):
 * written once into that run's own code Secret, while the agent watches the
 * run. Never logged or kept by the hub or the agent.
 */
export interface ClickOpRunCodeArgs {
  clientId: string;
  runId: string;
  code: string;
}

/** How a run's pod ended, with the tail of what it printed: the sign-in's lines, which afk reads, and the script's, marked, whose last lines afk keeps redacted (AFK-10227). */
export interface ClickOpRunResult {
  ended: "succeeded" | "failed" | "deadline" | "stopped";
  output: string;
}

/** End a run's pod at once: a person's Stop. */
export interface ClickOpRunStopArgs {
  clientId: string;
  runId: string;
}

/** A product's toolchain build in its client's cell (AFK-1070): a pod in the client's builds namespace, from the builder image. */
export interface ToolchainBuildArgs {
  clientId: string;
  product: string;
  sha: string;
  tree: string;
  config: string;
  builderImage: string;
  /** Its way out through its cell's egress gateway (AFK-1457): this build's own token. */
  gateway?: RunGateway;
}

/**
 * A warm pool the hub orders a cell to keep (AFK-966): ready Sandboxes of one
 * conversation size in one client's sessions namespace, waiting for a claim.
 */
export interface WarmOrder {
  clientId: string;
  /** The pool's name, and its template's: `warm-<size>`. */
  pool: string;
  replicas: number;
  runnerImage: string;
  toolchain: { image: string; uid: number; gid: number; path: string; musl?: boolean };
  resources: { requests: Record<string, string>; limits: Record<string, string> };
  memoryBytes: number;
}

/** The percentiles a cell's `sessions.learnedPercentile` may name (AFK-13695): the chart refuses to render past them, and the hub reads none past them. */
export const LEARNED_PERCENTILE = { least: 50, most: 99 } as const;

/** What a cell's agent says of its sessions at each poll (AFK-639). */
export interface CellSessionReport {
  /**
   * The sessions' budget, from the chart: memory, and the reserve only a
   * conversation may use. A sandboxed cell (AFK-1135) adds what each of its
   * pods costs beyond its limits, which the hub counts on every session: its
   * memory, and its CPU in millicores (AFK-13336) from an agent since.
   */
  budget: { memoryBytes: number; reserveBytes: number; overheadBytes?: number; overheadMillis?: number; pools?: CellPoolsReport };
  /** Where a pod reaches the agent's runner forwarder. */
  server: string;
  /**
   * Every session Sandbox the cell holds. Where it reports its pools
   * (AFK-1292), each says which it is on, the node its pod is on, and
   * `waiting: "node"` while its pod is Pending for a node its pool hasn't made.
   * Under Kubernetes placement (AFK-2627) each says its node, null until the
   * scheduler places it, and its Pending pod's wait: `"node"` once the
   * cluster's autoscaler has said it is adding one, else `"room"`.
   * `refused` (AFK-4374) is why its pod was refused, where it has none: the
   * controller's `SandboxPodCreateFailed` message, a quota's most often, and
   * `refusedAt` when (ms). `refusedDisk` (AFK-5153) marks a refusal of its
   * disk rather than its pod: the cloud's `ProvisioningFailed` on its claim.
   * `nowhere` (AFK-7391) marks a pod waiting for room that no node there
   * could take however much room freed: the scheduler turned every node away
   * for its node selector or affinity, or a taint it doesn't tolerate that
   * no node sheds by itself. Its wait stays `"room"`, for a hub from before.
   * `stuck` (AFK-9570) is its pod, still unready, that can't come up by
   * itself: its first container waiting on an image that won't pull or in a
   * crash loop, the reason, the message cut to 600 characters, and since
   * when (ISO), as `EnvironmentTrouble` reads an environment's pod.
   */
  sandboxes: {
    session: string;
    job: string;
    mode: "Running" | "Suspended";
    memoryBytes: number;
    warm?: boolean;
    pool?: "burst" | "steady";
    node?: string | null;
    waiting?: "node" | "room";
    nowhere?: true;
    refused?: string;
    refusedAt?: number;
    refusedDisk?: true;
    stuck?: { container: string; reason: string; message: string; since: string | null };
  }[];
  /** How many Sandboxes the agent reported where that is past the most the hub reads (AFK-4375), which `sandboxes` is cut to; the hub counts it, never the agent. */
  pastCap?: number;
  /** Its warm pools' unclaimed pods (AFK-966), per client and pool; absent from an agent that predates them. */
  warm?: { clientId: string; pool: string; ready: number; total: number }[];
  /**
   * Its sessions' egress gateway (AFK-1000), where it runs one: the host its
   * pods reach it at, and (AFK-1710) the digest of the orders it last applied
   * and its last apply's error, which an agent from before sends neither of.
   * `served` (AFK-2972) is what every Ready replica has loaded: null while
   * they haven't, absent from an agent that can't say. `replicas` (AFK-6687)
   * is each running replica's memory, absent from an agent from before it.
   * `credentialsShort` (AFK-8614) is, beside a credentials' apply refused,
   * how many credentials its routes need that it doesn't hold. `trades`
   * (AFK-15210) is each Roles Anywhere trade failing since its last success,
   * absent from an agent from before it.
   */
  gateway?: {
    host: string;
    applied?: string | null;
    error?: string | null;
    credentialsShort?: number;
    served?: GatewayServed | null;
    rejected?: GatewayRejected[];
    replicas?: GatewayReplicaMemory[];
    trades?: GatewayTrade[];
  } | null;
  /** What its installed fence doesn't yet allow (AFK-1070): "warm pools". */
  fence?: string[];
  /** The RuntimeClass its sessions and checks run sandboxed under (AFK-1135), where its fence names one. */
  sandbox?: string | null;
  /** The RuntimeClass its eval pool's pods run under (AFK-4320), where its fence names an eval pool: an eval runs only in such a cell. */
  evals?: string | null;
  /** Its sessions' containers the kernel killed for memory (AFK-1291), each sent until a poll takes it. */
  oomKills?: CellOomKill[];
  /**
   * How its sessions are placed (AFK-2624): every agent says `kubernetes`,
   * for a hub from before afk's own admission went (AFK-2631), which admits
   * a cell's sessions by its arithmetic where this is absent. No hub since
   * reads it.
   */
  placement?: "kubernetes";
  /** What became of the resizes its hub asked (AFK-2628), each sent until a poll takes it. */
  resized?: CellResized[];
  /**
   * The percentile of its products' recent use a session there asks
   * (AFK-13695), from the cell's `sessions.learnedPercentile`: a whole number
   * in {@link LEARNED_PERCENTILE}'s bounds. Absent, from an agent from before
   * or a cell that names none, the hub reads p95.
   */
  learnedPercentile?: number;
  /** How many Dos it keeps waiting for a node (AFK-2627): the hub hands over no more. Absent, the hub's own figure, one node's worth of Dos where the pool can grow (AFK-8991). */
  queueDepth?: number;
  /**
   * Each client's sessions namespace (AFK-7831): the
   * pod limit its `afk-cell` quota holds it to, and the pods that quota
   * counts there with every Sandbox whose pod is still to be made. The hub
   * holds new Dos short of the limit less a reserve. Absent from an agent
   * from before, and a client the agent couldn't read is left out.
   */
  pods?: { clientId: string; limit: number; used: number }[];
}

/**
 * A session its hub asks its cell to grow where it is (AFK-2628), under
 * Kubernetes placement on a cluster that resizes in place: its memory
 * request raised to this, in its pod and in its Sandbox, so a resume keeps it.
 */
export interface SessionResize {
  session: string;
  memoryBytes: number;
}

/**
 * What became of a resize (AFK-2628): the kubelet applied it, deferred it
 * until its node has room (it may still apply), or found it can never fit
 * there; `failed` is the agent's, saying why in `detail`.
 */
export type ResizeOutcome = "applied" | "deferred" | "infeasible" | "failed";

export interface CellResized {
  key: string;
  session: string;
  memoryBytes: number;
  outcome: ResizeOutcome;
  detail?: string | null;
}

/**
 * A cell's client pools (AFK-1292), from its chart: what one node of each
 * holds for sessions, the most nodes it may have, and the nodes it has now.
 * `burst` is `pool`, which scales with Dos; `steady` the steady client pool
 * (AFK-1290), where the chart sizes one. Absent, the hub admits by `memoryBytes`.
 */
export interface CellPoolsReport {
  burst: CellPoolReport;
  steady?: CellPoolReport;
}

export interface CellPoolReport {
  nodeBytes: number;
  mostNodes: number;
  nodes: string[];
}

/** A session's container killed for its memory (AFK-1291), from its pod's statuses. */
export interface CellOomKill {
  session: string;
  container: string;
  at: string;
  limitBytes: number | null;
  exitCode: number | null;
}

/**
 * Why a session's pod ended (AFK-2624), as its cell agent's watch saw it:
 * the kubelet evicted it for node pressure, the kernel killed it at its
 * memory limit, the scheduler preempted it, its node went, or it was deleted
 * (a drain's eviction included). Never a suspend afk asked for.
 */
export type PodEndReason = "evicted" | "oom_killed" | "preempted" | "node_lost" | "deleted";

/**
 * Why a session moved: its pod's end, or the hub's own move, which no agent
 * sends: `pressure`, of a session stalled for memory (AFK-3602), or
 * `disk_full`, of one whose own disk filled where a new pod's empty /tmp
 * frees enough (AFK-9717).
 */
export type MoveReason = PodEndReason | "pressure" | "disk_full";

/**
 * A session pod's end (AFK-2624): `key` names it once, `limitBytes` is its
 * session container's memory limit, `message` the kubelet's own words for an
 * eviction (AFK-4213), null where it gave none or the agent predates them.
 * A preemption's `preemptor` is what took its room (AFK-14624), null where the
 * scheduler's event was gone, and absent from an agent that predates it.
 */
export interface CellPodEnd {
  key: string;
  session: string;
  reason: MoveReason;
  at: string;
  limitBytes: number | null;
  message: string | null;
  preemptor?: CellPreemptor | null;
}

/** What a preemptor ran (AFK-14624), as the cell agent tells it from its pod, its labels or its namespace. */
export type PreemptorKind = "session" | "check" | "eval" | "build" | "delivery" | "environment" | "other";
export const PREEMPTOR_KINDS: readonly PreemptorKind[] = ["session", "check", "eval", "build", "delivery", "environment", "other"];

/**
 * The pod that preempted a session's (AFK-14624): its kind, and its
 * PriorityClass, afk's by the class's own word (`do`, `landing`, `check`,
 * `conversation`), else Kubernetes' `system-` name, else `other`, `none`
 * for a pod in no class, and null where its pod couldn't be read. A session's id comes from the agent and the hub records
 * its job in its place; a check's run, by the first 8 of its id, only where
 * the check is the preempted session's own client's.
 */
export interface CellPreemptor {
  kind: PreemptorKind;
  class: string | null;
  session?: string;
  job?: string;
  run?: string;
}

/** A cell agent's session pods' ends (AFK-2624), sent the moment it sees them; the hub answers the keys it took. */
export interface CellPodEnds {
  ends: CellPodEnd[];
}

/** What becomes of a Sandbox a cell reported. */
export interface SandboxVerdict {
  session: string;
  mode: "Running" | "Suspended" | "Delete";
}

/** A delivery target's tag to read (AFK-1195), in the cell, under the client's delivery identity. */
export interface DigestArgs {
  clientId: string;
  /** `host/repository:tag`, in the target's registry. */
  ref: string;
  /** The target registry's sign-in, as a reference; null for none. */
  credential: string | null;
}

export interface CopyArgs {
  clientId: string;
  /** `repository@sha256:…`, in the cell's Zot. */
  source: string;
  /** `host/repository`, in the target's registry. */
  target: string;
  tags: string[];
  /** The target registry's sign-in: a path under `delivery/<scope>/clients/<client>/`, or null. */
  credential: string | null;
}

/**
 * One of the lander's checks (AFK-812), run as a pod in the client's checks
 * namespace. Its images are named as the file names them; the agent pulls
 * each through its own Zot. The candidate's tree, and any other repo it
 * mounts, is fetched by the pod from the agent, which fetches it from the
 * hub with a token that names it for this check alone.
 */
export interface CheckArgs {
  clientId: string;
  /** The pod's name: `afk-check-<run>`. */
  name: string;
  image: string;
  run: string;
  /** The file's setup, as one shell script, run first in the same pod; null for none. */
  setup: string | null;
  /** The image setup runs in: the file's, else the check's. */
  setupImage: string;
  env: Record<string, string>;
  memoryBytes: number;
  cpuMillis: number | null;
  setupMemoryBytes: number;
  setupCpuMillis: number | null;
  timeoutMs: number;
  services: CheckPodService[];
  /** The candidate's tree, unpacked at /work. */
  tree: string;
  /** Other repos' trees, read-only at /repos/<name>. */
  repos: { name: string; tree: string }[];
  /** Its way out through its cell's egress gateway (AFK-1457): this check run's own token. */
  gateway?: RunGateway;
  /**
   * A plugin eval's run (AFK-4320), with `gateway` its session's own eval
   * token. Its pod runs in the client's sessions namespace on the cell's
   * eval pool, under the pool's RuntimeClass, privileged as uid 1000, so
   * the eval's bubblewrap sandbox starts in its VM. It reaches the model as
   * its session through the gateway. A cell that names no eval pool refuses
   * it, and so does an agent from before, which knows no `eval` and is told
   * apart by its report's `evals`.
   */
  eval?: boolean;
  /**
   * Where its pod runs on the cell's own pool even in a cell whose check
   * pods have one of their own (AFK-5380): the lander's secrets scan of a
   * landing, a few milliseconds of work every landing waits on, which a
   * pool scaling up from nothing held up for minutes. An agent from before
   * places it as any other check.
   */
  cellPool?: boolean;
  /**
   * A Verify ask's own pod, before its round (AFK-14079): it waits for room
   * beside the Do that asked rather than take it. On the cell's pool, and on
   * a pool the cell's sessions share where the fence makes no check class,
   * the agent makes it in the Do class, which preempts nobody, and never
   * makes it again in the landing class; a checks pool of its own keeps the
   * landing class there. An agent from before ignores it, and places the pod
   * as any other check.
   */
  evictsNoDo?: boolean;
  /**
   * The CPU architecture its pod needs (AFK-6471), from its `arch:`: the agent
   * places the pod, and any fall-back of it, only on nodes of it, off a checks
   * pool of another, and fails the check where the cell has no such node. An
   * agent from before ignores it, and places the pod as any other check.
   */
  arch?: "arm64" | "amd64";
  /**
   * Where its pod may fall back to the cell's pool from (AFK-4435): when its
   * landing became its train's head (ms), or null while a landing is ahead
   * of it, so it never falls back and its deadline doesn't run while no
   * node has taken it; `check-head` tells the agent once it is the head.
   * Absent, it falls back five minutes after it is made, as an agent from
   * before reads every pod.
   */
  fallBackFrom?: number | null;
  /**
   * Whether the check hands files back (AFK-2585): a landing's check whose
   * `hands_back:` owns some. Its pod then gets an empty directory at
   * `AFK_HANDS_BACK`, and its answer carries what it wrote there. An agent
   * from before ignores it, so the check runs without the variable and only
   * verifies.
   */
  handsBack?: boolean;
  /**
   * Whether its pod packs each file it hands back with gzip (AFK-12596),
   * posting `CheckHandBackPacked`: the hub asks it beside every `handsBack`.
   * An agent from before ignores it and posts the files' own bytes, which
   * the hub reads as before, so it needs no hello of its own.
   */
  packHandBack?: boolean;
  /**
   * The path in the checkout of the check's test report (AFK-3178): a
   * landing's check that declares `report:`. Its pod copies the file out of
   * /work as the check ends, passed or failed, and hands it back gzipped
   * under the pod's own token, so its answer carries `report`. An agent from
   * before ignores it and sends none.
   */
  report?: string;
  /**
   * The paths its landing changes (AFK-3257): a token for the one-file tar
   * the hub offers as it offers a tree (`offerChangedPaths`), unpacked
   * read-only at /afk-changed, where `/afk-changed/paths` holds one path a
   * line, and is empty where no landing is behind the run. The check's
   * container alone is told `AFK_CHANGED_PATHS`, naming that file; setup,
   * which the cell keeps by its lockfiles, never is. Absent for a check that
   * declares a key, whose output later landings reuse, and for a landing
   * that changes a path no line can hold. An agent from before ignores it,
   * and the check runs without the variable, which it reads as no list.
   */
  changed?: string;
  /**
   * A journey's slow run (AFK-3519): afk's kit, offered as a tree is
   * (`offerKit`), unpacked read-only at /afk-kit. Absent for a still's run,
   * which takes no kit. An agent from before ignores it.
   */
  kit?: string;
  /**
   * A record run's recording (AFK-3519): the hub's token for its route back
   * (`/api/cells/agent/recording/<token>`). The pod gets an empty directory
   * at /afk-record, and once the check ends, passed or failed, its plain
   * files go to the agent under the pod's own token and on to the hub under
   * this one, so its answer carries `recording`. An agent from before
   * ignores it and sends none.
   */
  record?: string;
  /**
   * How a record run's files are read where they were written (AFK-3519):
   * a `compose` container on afk's runner image, named as the cell's
   * sessions name it, reads what the check left for the journey's test and
   * composes its clip, and only that and what it came to go back. A
   * still's run names its `attachment` instead: only that image goes back.
   * A terminal or http journey's names its `surfaces` (AFK-3699): a terminal
   * runs under the runner image's busybox `script`, which an init container
   * copies into the pod; an http one's services reach afk's webhook receiver
   * as `afk-webhooks`; and compose reads the run rather than composing it.
   * An agent from before ignores them, so its pod has no pty and the run
   * fails saying so.
   */
  compose?: { image: string; test: { file: string; name: string }; attachment?: string; surfaces?: { terminal: boolean; http: boolean; browser: boolean } };
  /**
   * A Mac check's services (AFK-3650): its pod's check only holds it open,
   * in the agent's own node image, while the services beside it serve a
   * Mac job through `check-service`, until the hub asks `check-stop`. The
   * agent picks the held container's image, command and size, so `image`
   * and `run` are ignored. An agent from before reads it as a check whose
   * image is empty, which it refuses before making a pod, so the check errs
   * rather than runs.
   */
  hold?: boolean;
  /**
   * What the cell keeps of setup's work (AFK-4099): `keep:`'s paths, for
   * later checks of the same client, product and repo, under a key the
   * agent works out from the client it verified, `product`, `repo`,
   * `inputs` and the digest it pins setup's image to. A copy kept under
   * that key is restored before setup, on a read-only token of the pod's
   * own. Where none is kept and `landing` is named, the pod sends what
   * setup made back straight after setup, before the check runs, and the
   * agent holds it aside until the hub asks `check-keep` to publish it once
   * that landing has landed, or to discard it. An agent from before ignores
   * it, so setup starts from nothing, as it always did.
   */
  keep?: CheckKeep;
  /**
   * What a landing's check starts from warm (AFK-13247): `warm:`'s paths,
   * kept per client, product, repo, check and `inputs`, under a key the
   * agent works out from the client it verified. The copy a landed
   * landing's run left is restored after setup and `keep-stage`, so setup's
   * own copy never carries it, on a read-only token of the pod's own, into
   * the pod's own volumes, where the check may write over it. Once the
   * check exits 0, a container beside it sends the paths back on a stage
   * token the check never sees, filed under `landing`, and the agent keeps
   * it, in place of the last, only once the hub asks `check-keep` to
   * publish that landing. The hub names it on a landing's own run alone,
   * never a floor's, a record run's or one with no landing. An agent from
   * before ignores it, so the check starts cold, as it always did.
   */
  warm?: CheckWarm;
  /**
   * What checks of one run keep for each other (AFK-4127): where the check
   * declares `keep:`, a container beside it sends those paths to the agent
   * once the check has exited 0, on a token the check never sees; where it
   * needs checks that keep, an init container unpacks what each kept after
   * setup, at the same paths, on read tokens of its own. Filed under the
   * client the agent verified, `product`, `repo`, `group` and the check's
   * name, and discarded once the hub settles `group` (`check-keep`), or
   * after a while where nobody does. An agent from before ignores it, and
   * answers no `outputs`.
   */
  outputs?: CheckOutputs;
  /**
   * The candidate's tree hash (AFK-4042): what the run checks, which a
   * rebase that signs its commits again keeps, so a hub that restarted can
   * join this run only where its own candidate is the same tree.
   */
  candidate?: string;
  /**
   * Join this run rather than start it (AFK-4042): a hub that restarted asks
   * again, under the same name, for a run its last life started at `since`.
   * The agent joins the pod it still watches, answers from what it kept of
   * one that ended, or says it never ran or is lost (`CheckResult.adopted`),
   * and starts nothing. Sent only to an agent whose hello says it adopts
   * (`CellReport.adoptsChecks`): one from before would make the pod again.
   */
  adopt?: { since: string };
}

/** What a run's checks keep for each other (AFK-4127), as {@link CheckArgs.outputs} says. */
export interface CheckOutputs {
  /** The product's slug. */
  product: string;
  /** The repo's name. */
  repo: string;
  /** The run of checks they live for: a fresh id the hub makes for each. */
  group: string;
  /** The check's own name, which what it keeps is filed under. */
  check: string;
  /** Its own `keep:`, sent once it passes; empty where it keeps nothing. */
  keep: string[];
  /** Each need that keeps something: its name and the paths it keeps. */
  needs: { check: string; paths: string[] }[];
  /**
   * A keyed check's reuse (AFK-4128): where a copy published under its key
   * is kept, the agent makes no pod, files that copy as this run's output
   * for the needers and answers `reused`. Otherwise it runs the check and,
   * where `landing` is named, stages what keep-out sends under that landing
   * too, published as `check-keep` publishes setup's. An agent from before
   * ignores it, so the check runs and nothing is reused.
   */
  reuse?: CheckReuse;
}

/** A keyed check's reuse (AFK-4128), as {@link CheckOutputs.reuse} says. */
export interface CheckReuse {
  /**
   * sha256 of what its output depends on, as the hub read it from the
   * candidate: the check's name, command, env, image and services, setup's
   * commands, env and image, the lockfiles, its keep paths, the blob of every
   * file its key's globs match and each need's own inputs. The agent adds the
   * client it verified, the product, the repo and its image's digest.
   */
  inputs: string;
  /** The landing whose run may publish it once it lands; absent where it only reuses. */
  landing?: string;
  /** The candidate's commit, which a later reuse names. */
  from: string;
}

/** How what a check keeps went (AFK-4127): sent whole to the agent, or why not. */
export interface CheckOutputsBack {
  sent: boolean;
  note: string | null;
  /** Whether it was staged under its landing too, for its key (AFK-4128), to be published once the landing lands. */
  staged?: boolean;
}

/**
 * How an adopt went (AFK-4042): `joined` the pod it still watched, `kept`
 * the answer of one that ended, `unstarted` where no pod of it was ever
 * made, so the hub runs it under the same row; `lost` where its answer is
 * gone or its tree isn't the asker's, its pod removed and gone, so the hub
 * runs it again on a new row. `pod` is the pod it read, `-retry` included.
 */
export interface CheckAdopted {
  how: "joined" | "kept" | "unstarted" | "lost";
  pod: string;
  why?: string;
}

/** A check's keep (AFK-4099), as {@link CheckArgs.keep} says. */
export interface CheckKeep {
  /** The product's slug. */
  product: string;
  /** The repo's name. */
  repo: string;
  /** `keep:`'s paths: under /work where relative, else under /cache. */
  paths: string[];
  /** sha256 of the candidate's lockfiles, setup, its env and image and the paths, as the hub read them. */
  inputs: string;
  /** The landing whose check may stage a copy; absent where it only restores. */
  landing?: string;
}

/**
 * What a landing's check starts from warm (AFK-13247), as {@link CheckArgs.warm} says.
 */
export interface CheckWarm {
  /** The product's slug. */
  product: string;
  /** The repo's name. */
  repo: string;
  /** The check's name: a pod's, for its members' paths in one copy. */
  check: string;
  /** `warm:`'s paths: under /work where relative, else under /cache. */
  paths: string[];
  /** sha256 of the check's name, commands, env and image, setup's commands, env and image, the lockfiles and the paths, as the hub read them. */
  inputs: string;
  /** The landing whose run sends it back, kept only once that landing lands. */
  landing: string;
}

/** How a check's keep went (AFK-4099): restored before setup, sent back after it, or neither, and why. */
export interface CheckKeepBack {
  restored: boolean;
  staged: boolean;
  /** Why it did neither, where it didn't: no copy kept yet, another check staging it, no disk. */
  note: string | null;
}

/**
 * Publish or discard what a landing's checks staged (AFK-4099): `publish`
 * once the landing has landed, else discard. Each staged copy becomes the
 * kept copy for its key. Staged copies nobody settles go after a while.
 * What a run's checks kept for each other under `landing` as its group
 * (AFK-4127) is discarded either way.
 */
export interface CheckKeepArgs {
  clientId: string;
  landing: string;
  publish: boolean;
}

export interface CheckKeepResult {
  published: number;
  discarded: number;
}

/**
 * How a record run's files went back to the hub (AFK-3519), as the agent
 * saw it: sent, or why not. The hub believes only what it received itself.
 */
export type CheckRecordingBack = { sent: true } | { error: string };

/**
 * Why a check's pod handed back no report (AFK-3178), as a code the hub puts
 * into fixed words, so nothing the check wrote is ever quoted: none written,
 * a link or something else that isn't a plain file, past the 64 MiB the
 * lander reads, past the 8 MiB a cell sends gzipped, or never arrived.
 */
export type CheckReportMissing = "none" | "link" | "other" | "large" | "packed" | "lost";

/** What a check's pod handed back of its report (AFK-3178): the file gzipped, in base64, or why there is none. */
export type CheckReportBack = { gzip: string } | { missing: CheckReportMissing };

/**
 * What a passed check's pod handed back (AFK-2585), read from its directory
 * in `hand-back.ts`'s layout: each plain file under `files/`, by its path in
 * the repo and its bytes in base64; each line of `removed`; and the path of
 * anything else there, such as a link, which refuses the lot.
 */
export interface CheckHandBack {
  files: { path: string; content: string }[];
  removed: string[];
  odd: string[];
}

/**
 * The same, as a pod the hub asked to pack (`packHandBack`, AFK-12596) posts
 * it: each file's bytes gzipped, then in base64. Its own key, never
 * `content`, so a hub from before refuses it rather than writing the gzip
 * as the file.
 */
export interface CheckHandBackPacked {
  files: { path: string; gzip: string }[];
  removed: string[];
  odd: string[];
}

/**
 * A check's or a toolchain build's way out through its cell's egress
 * gateway (AFK-1457): a token of its own, naming the run, its client, its
 * product and its job (`check` or `build`), and the run it names, which is
 * the proxy URL's user. A cell with no gateway ignores it.
 */
export interface RunGateway {
  token: string;
  id: string;
}

export interface CheckPodService {
  name: string;
  image: string;
  command: string[] | null;
  env: Record<string, string>;
  ports: number[];
  /** A container path, and the candidate's path it is mounted from, read-only. */
  files: { target: string; source: string }[];
  aliases: string[];
  health: string | null;
  memoryBytes: number;
  cpuMillis: number | null;
}

/** How one container of a check's pod ended. */
export interface CheckStep {
  /** Its exit code; null where it never ran or never finished. */
  code: number | null;
  /** Kubernetes' reason: `OOMKilled`, `Error`, `DeadlineExceeded`. */
  reason: string | null;
  output: string;
}

/** A check pod's answer: setup's step where there was one, and the check's where it got that far. */
export interface CheckResult {
  setup: CheckStep | null;
  check: CheckStep | null;
  /** Why the pod didn't get to the check, where it didn't: a service, a pull, the deadline. */
  error: string | null;
  /** What it handed back, where it was asked to (`handsBack`) and passed (AFK-2585). An agent from before sends none. */
  handBack?: CheckHandBack | CheckHandBackPacked;
  /** Its test report, where it was asked for one (`report`), passed or failed (AFK-3178). An agent from before sends none. */
  report?: CheckReportBack;
  /** Its recording, where it was asked for one (`record`), passed or failed (AFK-3519). An agent from before sends none. */
  recording?: CheckRecordingBack;
  /** How long setup ran, from its container's start to its end (AFK-4099). An agent from before sends none. */
  setupMs?: number | null;
  /** How its keep went, where it was asked for one (`keep`, AFK-4099). An agent from before sends none. */
  keep?: CheckKeepBack;
  /** How what it keeps for its needers went, where it keeps something (`outputs`, AFK-4127). An agent from before sends none. */
  outputs?: CheckOutputsBack;
  /** Where a copy published under its key was used and no pod made (AFK-4128): the commit whose run published it. */
  reused?: { from: string };

  /** When its pod and each of its containers ran (AFK-4131). An agent from before sends none. */
  times?: CheckTimes;
  /** How an adopt went, where it was one (AFK-4042). An agent from before is never asked one. */
  adopted?: CheckAdopted;
  /** Why its pod ended under it, where the line ended it rather than its check (AFK-4200). An agent from before sends none. */
  podEnd?: CheckPodEnd;
  /** Where its pod's memory or CPU request was clamped at what a node it lands on can give it (AFK-10860, AFK-13231). An agent from before clamps nothing and sends none. */
  clamped?: CheckClamp;
}

/**
 * A check pod's requests as its cell's agent clamped them (AFK-10860):
 * `declaredBytes`, the memory its containers declared, as the scheduler
 * counts a pod; `askedBytes`, what it asked instead, each container's
 * request cut in proportion, every limit kept. `declaredMillis` and
 * `askedMillis` are its CPU's the same way (AFK-13231). Each pair is there
 * only where that resource was clamped, and at least one is; an agent from
 * before AFK-13231 sends the memory pair alone.
 */
export interface CheckClamp {
  declaredBytes?: number;
  askedBytes?: number;
  declaredMillis?: number;
  askedMillis?: number;
}

/**
 * How the line ended a check's pod (AFK-4200), as a session's pod's end is
 * read (`PodEndReason`, AFK-2624): a container killed at its memory limit,
 * the pod evicted, preempted, lost with its node, or deleted under it. The
 * hub runs such a check again once, and only a second end fails it.
 */
export interface CheckPodEnd {
  reason: PodEndReason;
  /** The container killed for memory, where that was the end: `setup` or `check`. */
  container?: string;
  /** That container's memory limit, where it had one. */
  limitBytes?: number | null;
}

/** When one of a check pod's containers ran, as Kubernetes recorded it (AFK-4131). */
export interface CheckSpan {
  /** The container's name: `tree`, `keep-fetch`, `setup`, `check` and the rest. */
  name: string;
  startedAt: string;
  /** Null where it was still running when the pod was read. */
  endedAt: string | null;
}

/**
 * When a check's pod ran (AFK-4131): its creation, then each container that
 * started, init containers first, in the pod's order. The check's time
 * before its command is the `check` container's start less the pod's
 * creation: its scheduling, pulls, tree and setup.
 */
export interface CheckTimes {
  podAt: string;
  steps: CheckSpan[];
  /**
   * Before its pod (AFK-5295): `askedAt` when the hub asked its cell for the
   * pod it ran in, its last ask where its cell refused it room first, and
   * `takenAt` when its cell's agent took that ask, before what it does ahead
   * of making the pod. Each on its own clock, the hub's and the agent's, as
   * `podAt` is Kubernetes'. Absent where the hub or agent is from before, so
   * unknown, never zero.
   */
  askedAt?: string;
  takenAt?: string;
  /**
   * Where its pod ran, in a cell whose check pods have a pool of their own
   * (AFK-4739): `checks` there, or `cell` where no node of that pool took
   * it in time and it ran on the cell's pool instead, `fellBackAt` saying
   * when. `podAt` is then the first pod's creation, so the wait counts in
   * its time before its command. `environments` where the agent put it on
   * the environments' pool, the only one with nodes of its architecture
   * (AFK-12688), which a hub from before reads as unknown. Absent in a cell
   * with no such pool.
   */
  pool?: "checks" | "cell" | "environments";
  fellBackAt?: string;
  /**
   * What ended its wait for the pool, on a pod that fell back (AFK-5380):
   * `word` where the autoscaler said the pool can't grow now (`poolCantGrow`),
   * or, on a pod remade in the landing class on a shared pool, that the pool
   * is at its maximum (`poolFull`, AFK-7974); `wait` where the wait ran out. Absent from an agent from before.
   */
  fellBackOn?: "word" | "wait";
  /**
   * Why no node of the checks pool took it, on a pod that fell back
   * (AFK-5383): the cluster autoscaler's newest word on its pod, and the
   * scheduler's own message on why the pod was unschedulable. Each absent
   * where there was none, and both absent on a pod that didn't fall back.
   */
  autoscaler?: CheckScaleWord;
  unschedulable?: string;
  /**
   * On a cell whose sessions and checks share one pool (AFK-5532), where
   * there is no other pool to fall back to: `landing` on a pod that waited
   * in the check class, which evicts nobody, and was made again in the
   * landing class, which preempts a Do. `fellBackAt` then says when, and
   * `fellBackOn`, `autoscaler` and `unschedulable` why, as for a fall-back;
   * `pool` stays `checks`. Absent on any other pod.
   */
  remadeIn?: "landing";
  /**
   * The node its pod ran on (AFK-4595), from the pod's `spec.nodeName`, so a
   * stalled, flaky or lost run can be put on a node after its pod has gone.
   * Absent where it was never placed, or from an agent from before.
   */
  node?: string;
  /**
   * The RuntimeClass its pod ran under (AFK-4595): null under the cluster's
   * default (runc), where `/proc/pressure` is the node kernel's. Absent from
   * an agent from before, so unknown.
   */
  runtime?: string | null;
  /** The pressure over its `check` container's run (AFK-4595); absent where none was read. */
  pressure?: CheckPressure;
  /**
   * What else of its client's ran on its node (AFK-4595), as counts, at its
   * `check` container's start and at its end: other check pods and session
   * pods. No other client's pods are read. Each absent where it wasn't read.
   */
  beside?: { start?: CheckBeside; end?: CheckBeside };
  /**
   * Each fetch its `tree` container made, in order (AFK-14220): the tree,
   * each repo it mounts, the kit and the changed paths, on the node's clock,
   * as that container stamped them. Absent where the container failed or
   * wrote none, as from an agent from before.
   */
  fetches?: CheckFetch[];
  /**
   * Each git tree the hub offered its run, as the hub archived it
   * (AFK-14220), on the hub's clock: the candidate and each repo it mounts.
   * Absent on an adopted run, after the hub restarted, or from a hub from
   * before.
   */
  archives?: CheckArchive[];
}

/**
 * One fetch of a check pod's `tree` container (AFK-14220): what it fetched
 * (`tree`, `repos/<name>`, `kit` or `changed`), when it asked, when the
 * download ended and when its unpack did, and the bytes it downloaded.
 */
export interface CheckFetch {
  of: string;
  startedAt: string;
  fetchedAt: string;
  endedAt: string;
  bytes: number;
}

/**
 * The hub's archive of a tree a check's run was offered (AFK-14220): what it
 * was (`tree` or `repos/<name>`), its packing, when git started it, when it
 * ended (null where it hadn't), and the bytes written by then. An archive
 * started for an earlier run of the same tree starts before this one asked.
 */
export interface CheckArchive {
  of: string;
  packing: "tar" | "gzip";
  startedAt: string;
  endedAt: string | null;
  bytes: number;
}

/** One client's other pods on a check's node at a moment (AFK-4595). */
export interface CheckBeside {
  checks: number;
  sessions: number;
}

/** One pressure file's `some` line over a run (AFK-4595): its `total=` delta in microseconds, and its `avg10` at the end, a percentage. */
export interface PressureDelta {
  someUsec: number;
  avg10: number;
}

/** A pressure set's resources, each absent where the kernel keeps no such file or line. */
export interface PressureSet {
  cpu?: PressureDelta;
  memory?: PressureDelta;
  io?: PressureDelta;
}

/**
 * The pressure over a check's command (AFK-4595), read by its container
 * before and after it: `kernel` from `/proc/pressure`, the node kernel's
 * under runc and a sandbox's own kernel's under a VM runtime (`kernelOf`
 * says which); `cgroup` from the check container's own cgroup, beside
 * `cpu.stat`'s `throttled_usec` delta. Telling the two apart tells a
 * starved node from a pod held at its own limits. A set, file or line its
 * kernel lacks is left out: absent reads as unknown, never zero.
 */
export interface CheckPressure {
  kernelOf: "node" | "sandbox";
  kernel?: PressureSet;
  cgroup?: PressureSet;
  throttledUsec?: number;
}

/** The cluster autoscaler's events on a Pending pod, by reason (AFK-5383). */
export type ScaleWordReason = "TriggeredScaleUp" | "Nominated" | "NotTriggerScaleUp" | "FailedScaleUp";

/**
 * The cluster autoscaler's newest word on a check pod no node took
 * (AFK-5383): its event's reason, its message cut short, and when it last
 * said it. Only the autoscaler's own words: node groups, sizes, quota names.
 */
export interface CheckScaleWord {
  reason: ScaleWordReason;
  message: string;
  at: string;
}

/**
 * Stop a check's pod before it ends (AFK-2483): another check of its
 * landing failed first. The pod's `check` task then answers that the pod
 * was removed, which nobody waits on any more.
 */
export interface CheckStopArgs {
  clientId: string;
  /** The pod's name, as its `check` task named it. */
  name: string;
}

/** Whether the pod was one the agent was checking, and so removed. */
export interface CheckStopResult {
  removed: boolean;
}

/** What a cell is told at each poll. */
export interface CellOrders {
  clients: CellClient[];
  /**
   * The clients released from this cell (AFK-3154): moved away from it, or
   * drained on the Cells card, and not assigned it since. Only these lose
   * their namespaces; a client held but neither named here nor in `clients`
   * is unclaimed, and kept. Absent from a hub from before, which releases
   * nothing.
   */
  released?: string[];
  /**
   * When each released client was released (AFK-3227), on the hub's clock,
   * by client id: the move the release came from. Its agent ignores one no
   * newer than when it was last given the client, as a restored store's can
   * be. Absent from a hub from before, whose releases all hold.
   */
  releasedAt?: Record<string, string>;
  chart: CellChart | null;
  commands: CellCommand[];
  /** What becomes of each session Sandbox the cell reported at this poll (AFK-639); absent where it reported none. */
  sandboxes?: SandboxVerdict[];
  /** Sessions to grow where they are (AFK-2628); absent where there are none. */
  resizes?: SessionResize[];
  /** The warm pools it keeps (AFK-966), judged with the verdicts; absent where it reported no sessions. */
  warm?: WarmOrder[];
  /** Its egress gateway's orders (AFK-1000), where it runs one. */
  gateway?: GatewayOrders;
}

/**
 * A hub's answer to an agent it refuses (AFK-3358), whose chart is below the
 * oldest it serves (`SERVED_CHART`): why, and the chart to upgrade to. It
 * carries no clients, releases, commands or other orders, so an agent of any
 * chart reconciles and deletes nothing, and still upgrades to `chart`. A 200,
 * since every agent rejects any other status without reading it.
 */
export interface CellRefusal {
  refused: string;
  chart: CellChart | null;
}

// ---------------------------------------------------------------------------
// The egress gateway (AFK-1000). The agent renders Envoy's config from these
// (`cell-agent/gateway.mts` takes them with `import type`).

/**
 * One rule of an inspected entry. Past a method and a path, a rule may name
 * (AFK-9815, for a gateway that says `ruleKeys`):
 *
 * - `query`, query parameters that must be present with exactly these values,
 *   as a git fetch's `service=git-upload-pack`;
 * - `search`, a regex the gateway's reading of a search's `q` must match,
 *   anchored as `^@(?:<search>)$`. `RULE_LUA` in `cell-agent/gateway.mts`
 *   writes the reading as `@`, then the `org:`, `user:` and `repo:`
 *   qualifiers, lowercased and joined by spaces in the order the query gives
 *   them, negated ones with their `-`; a bare `@` where it names none; and
 *   `@!` where the request carries two `q`s or a parameter besides `q`,
 *   `sort`, `order`, `per_page` and `page` (`advanced_search`, or
 *   `repository_id`), or `q` holds a parenthesis or an `AND`, `OR` or `NOT`,
 *   which no regex matches;
 * - `inject`, keys put in on this rule alone, in place of the entry's own,
 *   so one entry carries several sources' keys, each on its own paths.
 */
export interface EgressRule {
  methods: string[];
  path?: string;
  deny?: boolean;
  bare?: boolean;
  query?: Record<string, string>;
  search?: string;
  inject?: { header: string; credential: string }[];
}

/** One host a session may reach through its cell's gateway, and how. */
export interface EgressEntry {
  /** A hostname; a tunnelled one may be a suffix wildcard, `*.example.com`. */
  host: string;
  /** 443 unless named. */
  port?: number;
  /** `tunnel`: its bytes pass unread, past a ClientHello naming its host but on 22 or 80 (AFK-13742). `inspect`: TLS ends at the gateway with afk's CA, for a credential or a rule. */
  mode: "tunnel" | "inspect";
  /**
   * Inspected only: what is allowed, matched in order. None means everything;
   * anything no rule matches is refused. A `deny` rule refuses what it
   * matches; a `bare` one allows it with nothing put in (AFK-1006).
   */
  rules?: EgressRule[];
  /** Inspected only: headers overwritten with a credential the gateway holds (its credentials' keys). */
  inject?: { header: string; credential: string }[];
  /**
   * Inspected only: re-signed with AWS SigV4, from an AWS credentials file the gateway holds; or, with
   * `rolesAnywhere` (AFK-2634), with the hour's credentials the cell agent trades the certificate `credential`
   * names and its key for, through IAM Roles Anywhere, held for the gateway alone (AFK-3892).
   */
  sigv4?: {
    service: string;
    region: string;
    credential: string;
    rolesAnywhere?: { privateKey: string; trustAnchorArn: string; profileArn: string; roleArn: string };
  };
  /**
   * Inspected only: Authorization overwritten with a bearer token for this
   * CodeArtifact domain (AFK-2149), which the cell agent trades by its own
   * role and writes for the gateway alone, as it does a Roles Anywhere hour.
   */
  codeartifact?: { domain: string; owner: string; region: string };
  /** Inspected only: a client certificate presented upstream. */
  clientCertificate?: { certificate: string; key: string };
  /**
   * Inspected only: a Kiro sign-in's rewrite (AFK-8028, the Security standard's *Who is let in*): `tokentype`
   * dropped, and the account's `profileArn` set in the `x-amzn-kiro-profile-arn` header and in each JSON body,
   * overwriting any the request carries. A body the gateway can't read as a JSON object is refused, but for a
   * CBOR one where `cbor` says the host takes it (the cloud config's posts), which goes with the header alone.
   * Where `web` (the cloud config's host, Kiro's web service), the profile goes in `X-Kiro-Profile-Arn` beside
   * `X-Kiro-Idp: AWSIdC` instead, as kiro-cli sends a sign-in there (AFK-10541); and where `noCloudCell` (a
   * profile whose region that service has no cell for), the gateway answers the cloud config's posts itself as
   * cloud config off, sending nothing upstream.
   */
  kiroSignIn?: { profileArn: string; cbor?: boolean; web?: boolean; noCloudCell?: boolean };
  /** Inspected only: the CA, as PEM, the upstream's certificate is checked against where it isn't public (AFK-1933): its only trust root. */
  upstreamCa?: string;
  /**
   * Inspected only: a full copy's own stand-in identity provider at the board's host (AFK-11432), which a click op's
   * run or driver reaches past the gateway's refusal of private names. Only afk's click op plan sets it.
   */
  standIn?: boolean;
  /**
   * Beside `standIn` alone: the address the gateway dials for the host, its name still the host's in TLS and Host
   * (AFK-11432), since Envoy's resolver answers every `*.localhost` name with loopback. A full copy's door's own
   * Service; only afk's click op plan sets it.
   */
  address?: string;
  /** Inspected only: connection upgrades passed through (`websocket`, `SPDY/3.1`). */
  upgrades?: string[];
}

export interface GatewayProduct {
  id: string;
  /** Only this job's sessions, where its credentials differ from the product's other jobs'. */
  job?: string;
  /**
   * Only this one session's requests, ahead of its job's variant (AFK-3726):
   * a session holding a pinned copy, whose host it alone is signed in to. A
   * gateway older than this reads it as the product's own variant, which it
   * already has, so it is never met there.
   */
  session?: string;
  /** Any host not listed is tunnelled rather than refused: research alone, since AFK-1008. */
  open: boolean;
  /**
   * It meets no host of the base list, only its own entries (AFK-10220): a
   * click op's driver, whose variant holds its platform's hosts and the
   * model's route and nothing else. A gateway older than this reads the
   * base list beneath it, as every variant has.
   */
  closed?: boolean;
  entries: EgressEntry[];
}

/** How a client's Claude account reaches its provider through the model listener. */
export interface ModelRoute {
  /** The header the real credential goes in: `x-api-key` for an API key, `authorization` for a subscription's bearer. */
  header: "x-api-key" | "authorization";
  credential: string;
}

export interface GatewayClient {
  id: string;
  products: GatewayProduct[];
  /**
   * How its one Claude slot reaches the provider through the model listener,
   * for a token that names no account; null where it doesn't.
   */
  model: ModelRoute | null;
  /**
   * A slot per account its live sessions run on (AFK-2758), for a token that
   * names that account: only for a cell whose gateway routes by account.
   */
  accounts?: AccountModelRoute[];
  /**
   * A slot per Bedrock account its pools hold and its live sessions run on
   * (AFK-3059), for a token that names that account: its runtime host,
   * inspected and signed (or its bearer swapped) with that account's own
   * credential. Only for a cell whose gateway signs Bedrock by account.
   */
  bedrock?: AccountBedrockRoute[];
  /**
   * A slot per Kiro account its pools hold and its live sessions run on
   * (AFK-6740), for a token that names that account: its two hosts,
   * inspected, with the account's key put in. Every other token, and every
   * research or eval token, is refused those hosts. Only for a cell whose
   * gateway takes Kiro slots.
   */
  kiro?: AccountKiroRoute[];
  /**
   * The key of its one Claude slot, whichever provider's secret it holds
   * (AFK-3059), sent beside `bedrock`: a token naming an account is never
   * signed with it.
   */
  slot?: string;
}

/** One account's slot on the model listener (AFK-2758). */
export interface AccountModelRoute extends ModelRoute {
  account: string;
}

/** One Bedrock account's slot on its runtime host (AFK-3059): the inspected entry that signs with its credential. */
export interface AccountBedrockRoute {
  account: string;
  entry: EgressEntry;
}

/** One Kiro account's slot (AFK-6740): the inspected entries of its management and runtime hosts, which put its key in. */
export interface AccountKiroRoute {
  account: string;
  entries: EgressEntry[];
  /**
   * Its engine's telemetry collector (AFK-7065): the exact host for its region, and the credential the gateway's
   * telemetry listener puts in there. Absent where the engine knows no collector for the region. `signIn` where
   * the slot holds a sign-in's access token (AFK-8028): the listener then marks no `x-kiro-token-type`.
   */
  telemetry?: { host: string; credential: string; signIn?: true };
}

/** A credential the gateway holds: a key of its credentials Secret, synced from OpenBao's `gateway` mount. */
export interface GatewayCredential {
  key: string;
  client: string;
  /** Under the mount: `<scope>/clients/<client>/…`. */
  remoteKey: string;
  property: string;
  /**
   * A Kiro sign-in slot's version (AFK-11195): a stamp of the token written beside it, as `version`, so
   * an agent that knows it reads the two in one read and a gateway replica still holding the token before
   * counts as not yet serving these orders. Absent on every other credential, which nothing checks.
   */
  version?: string;
}

/**
 * One thing a gateway's config is still waiting to receive (AFK-2972): an
 * inspected host's certificate the agent has asked for, or a credential its
 * ExternalSecret is syncing. Whose route it is: the base list's (no scope),
 * a product's variant for a job (`job` "" for its own), or a client's model
 * route, its account's slot or (`account` null) its one slot.
 */
export interface GatewayPending {
  host?: string;
  credential?: string;
  client?: string;
  account?: string | null;
  product?: string;
  job?: string;
}

/**
 * One running gateway replica's memory (AFK-6687): its envoy's working set as
 * the cluster's metrics API reads it, null where the cluster serves none or
 * hasn't read the pod yet; the memory limit in the pod's own spec, null where
 * it sets none; and its envoy's last OOM kill, where its status shows one.
 */
export interface GatewayReplicaMemory {
  pod: string;
  workingSetBytes: number | null;
  limitBytes: number | null;
  oomKilledAt: string | null;
}

/**
 * A listener Envoy rejected on one Ready gateway replica (AFK-10349): the
 * replica's pod, the listener's name, and Envoy's reason with any regex it
 * quotes cut out, since a regex can hold a client's names.
 */
export interface GatewayRejected {
  replica: string;
  listener: string;
  reason: string;
}

/**
 * A Roles Anywhere trade the cell agent has failed since its last success
 * (AFK-15210): the certificate's key in the gateway's credentials, the
 * account whose Bedrock route signs with it where the orders name one, the
 * agent's words for the failure, when it first failed, and whether the
 * gateway still holds a live hour from an earlier trade, which serves on.
 */
export interface GatewayTrade {
  credential: string;
  account?: string;
  why: string;
  since: string;
  live: boolean;
}

/**
 * A cell agent's own pod as the agent reads it at a hello (AFK-5351): its
 * name, when this agent process started, and, from the pod's status, how
 * often the kubelet has restarted its `agent` container, how the instance
 * before this one ended, and the container's memory limit. Each read field is
 * null where the agent couldn't read its pod.
 */
export interface CellAgentPod {
  pod: string;
  startedAt: string;
  restarts: number | null;
  lastEnd: CellAgentEnd | null;
  limitBytes: number | null;
  /**
   * Its own memory's highest each minute, oldest first, read from its
   * cgroup every 2 seconds (AFK-12618): a minute's start and its peak in
   * bytes. From an agent carrying AFK-14216, its own memory is
   * memory.current less its file pages but shmem (`ownBytesOf`); an agent
   * before it sends its working set, memory.current less inactive_file.
   * Absent from an agent before AFK-12618, and empty where it can't read its
   * cgroup.
   */
  peaks?: { at: string; bytes: number }[];
}

/** How the instance before this one ended (`lastState.terminated`): `OOMKilled` and 137 for an OOM kill. */
export interface CellAgentEnd {
  reason: string | null;
  exitCode: number | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/** The newest orders every Ready gateway replica has loaded (AFK-2972): their digest, and what that config still waits on. */
export interface GatewayServed {
  digest: string;
  pending: GatewayPending[];
}

export interface GatewayOrders {
  /** The hub's token key's public half, PEM. */
  publicKey: string;
  /** Per session, the time (seconds) before which its tokens are refused. */
  revoked: Record<string, number>;
  /** Every token issued at or before this time (seconds) is refused: the kill switch's last act (AFK-1062). */
  revokedBefore?: number;
  /** The kill switch is engaged (AFK-1062): the gateway refuses every request. */
  stopped?: boolean;
  base: EgressEntry[];
  clients: GatewayClient[];
  credentials: GatewayCredential[];
}

/** A cell as the Cells card on Settings shows it. */
/** A client's weight in a cell as Settings shows it (AFK-1188). */
export interface CellShareRow {
  clientId: string;
  name: string;
  slug: string;
  weight: number;
  /** Its Dos running in the cell now. */
  live: number;
  /** Its todos queued to start, anywhere in the line. */
  queued: number;
}

export interface CellCard extends Cell {
  state: "connected" | "offline" | "new";
  /** Each client it serves, with its weight (AFK-1188). */
  shares: CellShareRow[];
  /** The todos of the Dos running in it now, by ref (AFK-1188). */
  running: string[];
  /** The todos of the Dos whose pods wait for room, by ref (AFK-6586), apart from `running`. */
  waiting: string[];
  /** The todos its pause has rested, and when (AFK-1188). */
  rested: { ref: string; at: string }[];
  clients: CellClient[];
  /** Sessions running in it now (AFK-639 runs them there; none until then). */
  sessionsRunning: number;
  /** Its sessions on a node and those waiting for one (AFK-2627), from its pods; absent where it hasn't reported. */
  queue?: { running: number; waiting: number };
  /** Whether it runs the chart its hub names. */
  current: boolean;
  /** Why its hub refuses its agent (AFK-3358), whose chart is below the oldest the hub serves; null where it is served. */
  refused: string | null;
  /** What its installed fence doesn't yet allow, as its agent last said: a person's install.sh brings it up. */
  fenceShort: string[];
  /**
   * Where its gateway hasn't applied what it was sent for a few minutes (AFK-1710), or Envoy rejected a listener of
   * it (AFK-10349): since when, its agent's last error, and the listeners rejected.
   */
  gatewayBehind: { since: string; error: string | null; rejected: GatewayRejected[] } | null;
  /** Where its gateway is current but its agent has reported an error for a few minutes (AFK-5918): its credentials not syncing, since when, and the error. */
  gatewayUnsynced: { since: string; error: string } | null;
  /** Each account whose Roles Anywhere trade its gateway can't make, with no live hour left (AFK-15210): by name, since when, and its agent's words. */
  gatewayTrades: { account: string; since: string; why: string }[];
  /** Its *This cluster* row (AFK-2628), from what its agent last read of its cluster; null where it hasn't. */
  clusterLine: string | null;
}

/**
 * The jobs the ready sweep asks room for: a Do it revives or an incident's
 * it starts, a queued Verify round (AFK-4749), or a new Do whose todo is no
 * incident (AFK-4037), which a cell holds while anything else in it waits
 * for room. `verdict` is a Do revived by its change Verify's verdict
 * (AFK-6072, `metByVerdict`): a cell takes it at once, outside its queue
 * depth. `incident` is a Do on an open incident, new or coming back
 * (AFK-7391): a cell takes it at once as it takes `verdict`.
 */
export type RoomJob = "do" | "verify" | "new" | "verdict" | "incident";

/**
 * A session's pod: CPU requested small and limited higher, memory requested
 * at its limit, unless `memoryLimitBytes` says otherwise: under a cell's
 * Kubernetes placement (AFK-2625), its pool's node size for sessions, so a
 * limit never kills a session its node could hold.
 */
export interface SessionSize {
  cpuRequestMillis: number;
  cpuLimitMillis: number;
  memoryBytes: number;
  memoryLimitBytes?: number;
}
