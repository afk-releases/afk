/* ---------- declared tools (AFK-991) ---------- */

import type { Actor } from "./jobs";

/** One argument a declared tool takes. `ask`: a call that supplies it (a boolean, as true) waits on the user's yes. */
export interface DeclaredToolArg {
  type: "string" | "integer" | "boolean" | "enum";
  description: string;
  required: boolean;
  ask: boolean;
  /** A string's whole value must match it. */
  pattern: string | null;
  /** An enum's values. */
  values: string[] | null;
  /** What a boolean's lone `{name}` token becomes when it is true: `--<name>` unless named. */
  flag: string | null;
}

/** One step a declared tool may target: a delivery target, and where in it the tool runs, with what. */
export interface DeclaredToolStep {
  step: string;
  /** The kubectl context; null takes the step's own, where afk rolls it out. */
  context: string | null;
  /** The namespace; null takes the step's own, where afk rolls it out. */
  namespace: string | null;
  /** A delivery secret holding a kubeconfig scoped to what the tool does; null only where the step's own target runs on afk's access. */
  credential: string | null;
  /** The session jobs that may call it on this step: the ops manager alone on a step only it may deliver to. */
  jobs: string[];
}

/**
 * A tool a product declares (AFK-991, T8 of AFK-988's plan): one command
 * afk runs for it, inside the workload already deployed at a step, as a
 * credential the declaration names, or one of afk's own tools (AFK-1001).
 * Declared in the store on the user's card, so no landing widens one.
 */
export type DeclaredToolSpec = ExecToolSpec | AfkToolSpec;

/** afk's own tools (AFK-1001, T9 of AFK-988's plan): code of afk's, run on afk's server for a product. */
export const AFK_TOOLS = [
  "terraform-plan",
  "terraform-apply",
  "restore-drill",
  "prune-registry",
  "prune-buildkit",
  "mint-asc-token",
  "mint-graph-token",
  "mint-argocd-token",
  "db-query",
  "dns-check",
  "rollout-restart",
  "terraform-throwaway",
  "take-base-backup",
  "restart-pg-replica",
  "remake-pg-slot",
] as const;
export type AfkToolName = (typeof AFK_TOOLS)[number];

/**
 * One of afk's own tools, declared for a product: which, its config (what
 * the card shows: a workspace, a scratch namespace, a scope…), and its
 * steps. Its arguments are the tool's own, never declared.
 */
export interface AfkToolSpec {
  afk: AfkToolName;
  description: string;
  config: Record<string, unknown>;
  steps: DeclaredToolStep[];
}

/** A command exec'd into a step's deployed workload (AFK-991). */
export interface ExecToolSpec {
  afk?: undefined;
  description: string;
  /** The deployed workload it execs into: deployment/api, statefulset/couchdb, pod/x. */
  workload: string;
  container: string | null;
  /** The argv, no shell: `{name}` puts an argument in. A token naming an argument the call leaves out is left out. */
  command: string[];
  args: Record<string, DeclaredToolArg>;
  steps: DeclaredToolStep[];
}

export interface DeclaredTool {
  id: string;
  productId: string;
  name: string;
  spec: DeclaredToolSpec;
  createdAt: string;
  updatedAt: string;
}

/**
 * Where a call is:
 * - `running`: exec'd, not yet exited;
 * - `ok` / `failed`: exited 0, or otherwise (or never ran: the exec could not start);
 * - `refused`: the gate refused it (a job the step doesn't allow, a step it doesn't target, a bad argument);
 * - `stored`: an "ask" call whose card waits in the user's Inbox;
 * - `declined`: the user said No to an "ask" call;
 * - `interrupted`: afk restarted while it ran, so how it ended is not known (AFK-2013).
 */
export type ToolCallState = "running" | "ok" | "failed" | "refused" | "stored" | "declined" | "interrupted";

/** One attempt to call a declared tool, whatever came of it: the record deliveries read as evidence. */
export interface ToolCall {
  id: string;
  productId: string;
  tool: string;
  step: string;
  args: Record<string, string | number | boolean>;
  /** The argv as it ran, or would have. */
  command: string[];
  sessionId: string | null;
  job: string | null;
  state: ToolCallState;
  /** Why it was refused or declined. */
  reason: string | null;
  exitCode: number | null;
  /** The output, whole up to RECORD_LINES, else its head and tail around a line saying how many it cut (AFK-8984). */
  output: string | null;
  startedAt: string;
  endedAt: string | null;
}

/**
 * One line of a change set: what changes, where, from what to what. Every
 * adapter speaks it, so a change set is one list whatever the target is.
 * `from` null is something new; `to` null is something removed.
 */
export interface ChangeItem {
  /**
   * `project` and `secrets` (AFK-1145) are what an ArgoCD target's version
   * changes beyond its app's own diff: the AppProject it runs under, and the
   * secret stores it reads. `vercel`, `vercel-config` and `vercel-env`
   * (AFK-6274) are a Vercel environment's build, `vercel.json`'s diff, and
   * the names of its variables changed since the build it serves.
   * `requests` (AFK-9593) is a workload whose containers' CPU or memory
   * requests the rendered object raises over the live one, beside the
   * workload's own diff.
   */
  adapter: "pointer" | "image" | "workload" | "project" | "secrets" | "config" | "migration" | "terraform" | "testflight" | "publish" | "vercel" | "vercel-config" | "vercel-env" | "requests";
  /** What it is: a branch, an image, a resource, a key, a migration, a Terraform address. */
  what: string;
  /** Where it is: a repo, a registry, a namespace, a store, a workspace. */
  where: string;
  from: string | null;
  to: string | null;
  /** A migration or a Terraform change that destroys or rewrites data. */
  destructive?: boolean;
  /** The statements or attributes behind it, carried so the judge sees them. */
  detail?: string[];
}

/**
 * Where a delivery is:
 * - `evaluated`: its change set is computed and waits on the confirming call;
 * - `superseded`: the target moved, or another evaluation replaced it, before it was confirmed; or what it
 *   executed was a step ahead of the version, a Terraform workspace's variables (AFK-9174), and the
 *   evaluation of the plan on them replaced it, so it never reads as having delivered the version;
 * - `refused`: the gate refused the confirming call (it says why in `judgement`);
 * - `declined`: the target reserves deliveries to the user, and they said No;
 * - `withdrawn`: its asker, the session that evaluated it or another of its role, took it back unconfirmed
 *   (AFK-12493), and `judgement` says who and why;
 * - `running`: executing exactly what was judged;
 * - `delivered`: executed and verified;
 * - `failed`: executing or verifying failed, and `output` says how;
 * - `interrupted`: afk restarted while it ran and it wasn't resumed (AFK-2013), or nothing of it ever ran on the target, as an archive no Mac took (AFK-8886); `output` says why.
 */
export type DeliveryState = "evaluated" | "superseded" | "refused" | "declined" | "withdrawn" | "running" | "delivered" | "failed" | "interrupted";

/**
 * What a read of a product's deliveries narrows to (AFK-8983): a gate asks
 * for the rows it judges rather than the newest few of every state, so the
 * row it wants is never past a count behind rows it doesn't. `before` and
 * `since` bound when it was evaluated (`createdAt`), `finishedBefore` and
 * `finishedSince` when it ended, `acceptedSince` when a person accepted its card. `listDeliveries` reads it in SQL; `meetsDeliveryQuery` is the
 * same test on a row in hand.
 */
export interface DeliveryQuery {
  target?: string;
  state?: DeliveryState | readonly DeliveryState[];
  version?: string;
  /** Any version but this one. */
  notVersion?: string;
  job?: string;
  before?: string;
  since?: string;
  finishedBefore?: string;
  finishedSince?: string;
  /** A person accepted its card at or after this. */
  acceptedSince?: string;
}

/** Whether a delivery meets a `DeliveryQuery`: the store's filter, for a world held in memory. */
export function meetsDeliveryQuery(d: Pick<Delivery, "target" | "state" | "version" | "job" | "createdAt" | "finishedAt" | "acceptedAt">, q: DeliveryQuery): boolean {
  const states = q.state === undefined ? null : typeof q.state === "string" ? [q.state] : q.state;
  return (
    (!q.target || d.target === q.target) &&
    (!states || states.includes(d.state)) &&
    (!q.version || d.version === q.version) &&
    (!q.notVersion || d.version !== q.notVersion) &&
    (!q.job || d.job === q.job) &&
    (!q.before || d.createdAt < q.before) &&
    (!q.since || d.createdAt >= q.since) &&
    (!q.finishedBefore || (!!d.finishedAt && d.finishedAt < q.finishedBefore)) &&
    (!q.finishedSince || (!!d.finishedAt && d.finishedAt >= q.finishedSince)) &&
    (!q.acceptedSince || (!!d.acceptedAt && d.acceptedAt >= q.acceptedSince))
  );
}

/** One delivery, the record of who asked, the change set, the judgement and the result (AFK-636). */
export interface Delivery {
  id: string;
  productId: string;
  target: string;
  /** The commit it delivers. */
  version: string;
  state: DeliveryState;
  changes: ChangeItem[];
  /** The change set as text: what the confirming call carries back, and the safety check reads. */
  changeText: string;
  /** What executing needs pinned beyond the change set: a Terraform run's id, each image's source. */
  pins: Record<string, string>;
  sessionId: string | null;
  job: string | null;
  /** The confirming call's one line on what it is. */
  what: string | null;
  /** How it was judged: the policy's line that allowed it, and the user's yes where it was reserved. */
  judgement: string | null;
  /** The tail of executing and verifying it. */
  output: string | null;
  /** What its chain step's gates read (AFK-1002), and the targets it hosts (AFK-1141): empty for a target in no chain that hosts none. Written at evaluate, read afresh at the confirming call. */
  evidence: EvidenceItem[];
  createdAt: string;
  confirmedAt: string | null;
  /** The session whose confirming call ran it (AFK-9220); null where a person's press ran it, where afk made the call on a stored item (`madeOnItem`), or before afk recorded it. `sessionId` is the session that evaluated it. */
  confirmedBy: string | null;
  /** When a person accepted its card, where one was put (AFK-3125): a stored card's answer time, or a live card's yes. */
  acceptedAt: string | null;
  /** The person who accepted it, and their name then (AFK-9669): a stored card's answerer, a live card's, or Install now's presser. Null where no person did, or before afk recorded it. */
  acceptedBy: Actor | null;
  /** The stored Delivery item whose Accept afk's own confirming call rested on (AFK-11872): afk made that call, so `confirmedBy` is null. Null on every other delivery. */
  madeOnItem: string | null;
  /** When a confirming call last came back held on lines a wait lifts (AFK-8400): nothing ran, and it stayed evaluated. */
  heldAt: string | null;
  finishedAt: string | null;
}

/**
 * A delivery as Deployments reads it (AFK-5512): its move, without the change
 * set, evidence or output a delivery carries, which can run to megabytes a
 * row. `judgement` and `output` are cut to their first `MOVE_TEXT_CHARS`.
 */
export type DeliveryMove = Pick<Delivery, "id" | "productId" | "target" | "version" | "state" | "job" | "judgement" | "output" | "createdAt" | "confirmedAt" | "acceptedAt" | "acceptedBy" | "madeOnItem" | "finishedAt"> & {
  /** The roles whose approval its whole judgement records (`APPROVERS`, AFK-11460), read before the cut, which a clause past it would miss. */
  approvedBy?: (typeof APPROVERS)[number][];
  /** On a chain step's move, read where asked for: whether its chain recorded a rollback line (`rollbackRead`'s judgement, AFK-6661). */
  rollback?: boolean;
  /** Set by `acceptersShown` where a person accepted it or pressed, but the reader may not see who (AFK-11011). */
  accepterHidden?: boolean;
};

/** A delivery as Releases by version reads it (AFK-6186): a move, its `what` cut as its judgement is, and whether it changed anything. */
export type VersionDelivery = Pick<Delivery, "id" | "target" | "version" | "state" | "job" | "what" | "judgement" | "output" | "createdAt" | "confirmedAt" | "finishedAt"> & { changed: boolean };

/** The roles whose approval the gate records on a delivery's judgement (AFK-9443), as `; approved by ⟨role⟩: ⟨rule⟩`. */
export const APPROVERS = ["the Security lead", "the ops manager"] as const;

/** How much of a move's judgement and output Deployments reads: enough for their first line. */
export const MOVE_TEXT_CHARS = 300;

/** One line of a delivery's evidence: a gate, whether it is met, and what was read. */
export interface EvidenceItem {
  /** `step`, `rollback`, `soak`, `window`, `watch`, `targets`, `targets:watch`, `tool:<name>`, `verdicts`, `checks`, `hosted:<product>/<target>`, `shown:<staging target>`. */
  key: string;
  /** The line a reader sees: "soaked 26h on stg (policy: 24h)". */
  label: string;
  met: boolean;
  /** Whether a Production approver may override it where it isn't met. */
  overridable: boolean;
  /** Where a person overrode it: who and why. */
  override?: { by: string; reason: string; at: string } | null;
  /** Lines under it: commits without a verdict, the calls read. */
  detail?: string[];
  /**
   * Only a new evaluation, or an override, lifts this line (AFK-4489): a
   * failed range review or journey replay, or a range whose review lapsed,
   * where a lapse's own re-read asked for no other (AFK-4518). Absent on
   * every other line, met or not.
   */
  untilReevaluated?: true;
  /**
   * A reading that holds nothing (AFK-9439): staging's proof of a production
   * change set, `shown:<staging target>`. Unmet, it never refuses a
   * confirming call; the judge reads the proof itself.
   */
  informs?: true;
}
