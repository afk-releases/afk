/* ---------- delivery chains (AFK-1002) ---------- */

import type { DeclaredToolArg, EvidenceItem, ToolCallState } from "./declared-tools";
import type { Actor, ReviewerRole, RoleJob, RoleScope } from "./jobs";
import type { PlatformChange } from "./click-op-platforms";

/**
 * The told-once readings (AFK-2562), by the name `findings.ts` keys
 * `READINGS` under, which holds itself to exactly these, so a finding the
 * model carries names one without the model reaching above itself (AFK-5216).
 */
export type ReadingName = "route" | "board" | "stall" | "landing" | "a11y" | "browser" | "wake";

/**
 * One gate a chain step names (AFK-1002, T10 of AFK-988's plan): what a
 * version needs before it may be delivered to that step. Having passed the
 * step before is not one of them: every step after the first needs it,
 * always, and it is never overridden.
 * - `soak`: the version reached the step before at least the Ops policy's `soak:` ago;
 * - `window`: one of the Ops policy's promotion windows is open;
 * - `watch`: the Ops policy's `watch:` has passed since this step's last delivery;
 * - `targets` (AFK-1752): measured. Unless `before` is false, the version ran on the step before (for the first step, this board's install of the afk commit it runs) for the Ops policy's `soak:`, within the targets the product's accepted Quality register signs on its `targets:` line; and, unless `watch` is false, the place has been within them for the `watch:` since this step's last delivery, read from its probes, or from this board's own route readings where the place is this board (AFK-3573). A missing reading holds;
 * - `watched` (AFK-5511): the version reached the step before, and that step's watch after delivering it ended within the targets the product's accepted Quality register signs, read as the `targets` gate's after-half reads a place; a breach, a watch cut short by a later delivery there, or a missing reading holds. Ordered places are steps in a row, each later one naming it: one cell, then the next;
 * - `tool`: a passing call of a declared tool on a step since the version reached the step before (the migration replay, fold-parity, backup, rehearsal);
 * - `verdicts`: every commit in the range has a pass from each reviewing role switched on;
 * - `verified` (AFK-1749): every commit in the range was verified at its Do, read through the landing that carried it; any other commit has a pass from each reviewing role switched on, as `verdicts` reads it;
 * - `range` (AFK-1749): a release Verify read the delivered range as a whole, for how its changes interact, and passed it;
 * - `journeys-accepted` (AFK-1867): every complete journey the build declares has its newest recording accepted by a person, with nothing changed since; none complete holds;
 * - `journeys-replayed` (AFK-1867): every complete journey the build declares was replayed against its commit, in its place, and passed; none complete holds;
 * - `floor` (AFK-1142): another chain's step constrains this one. The number at `from` (`<file>#<dotted.path>`) in the version, the oldest app build it accepts, is no higher than the build the App Store sells of `target`'s app: a till app's floor against the till on sale;
 * - `alerts` (AFK-9442): no alert group of the product whose key `groups` names (a key, or a prefix ending `*`) reads bad, the cell-start watch's `cell-start:<cell id>` among them: what the ops manager read before a confirming call, such as the hub's node disk;
 * - `no-eval` (AFK-9442): no eval ran in the `cell` (its id) for the last 15 minutes, read from that cell's gateway and from the evals this server runs there, since a fence's apply restarts the cell's agent, which ends a running eval;
 * - `published` (AFK-12419): the product's `publish` target (the one `target` names, else the one publishing the repo) has published the commit the version runs, read from its mirror's `Published-from:` trailers; met where nothing of the product publishes that repo;
 * - `changes` (AFK-9593): never holds the step by itself. A change set with an item one of `match` names waits for the user as a Delivery on every `deliver:` line, whatever staging proved and whatever a role's verdict says: what the Ops policy keeps for the user, such as a cell's base or a move onto another pool.
 */
export type ChainGate =
  | { gate: "soak" }
  | { gate: "window" }
  | { gate: "watch" }
  | { gate: "targets"; watch?: boolean; before?: boolean }
  | { gate: "watched" }
  | { gate: "tool"; tool: string; step?: string | null }
  | { gate: "verdicts" }
  | { gate: "verified" }
  | { gate: "range" }
  | { gate: "floor"; target: string; from: string }
  | { gate: "journeys-accepted" }
  | { gate: "journeys-replayed" }
  | { gate: "alerts"; groups: string[] }
  | { gate: "no-eval"; cell: string }
  | { gate: "changes"; match: ChangePattern[] }
  | { gate: "check"; check: string; repo: string }
  | { gate: "published"; target?: string | null };

/**
 * Which change-set items a step's `changes` gate keeps for the user
 * (AFK-9593). Each field is a glob, `*` any run of characters, and every
 * field given must hold. `kind` and `name` read a workload's `Kind/name`, or
 * a Terraform address's resource type and name; `key` reads the values keys
 * a release's line names where its stored values differ (`differ at
 * pool.node.memory,…`), a list cut at `and N more` matching any key; `line`
 * is text a detail line holds anywhere in it.
 */
export interface ChangePattern {
  kind?: string;
  name?: string;
  key?: string;
  line?: string;
}

/** A gate as it is judged: a stored `verdicts` reads as `verified` and `range` (AFK-1751), so the judge never meets one. */
export type LiveChainGate = Exclude<ChainGate, { gate: "verdicts" }>;

/** A release a step's target is never rolled back past (AFK-11123), and the line of why its Delivery shows. */
export interface RollbackFloor {
  /** A commit, 7 to 40 hex characters. */
  release: string;
  /** The repo it is a commit of: the step's own where absent, or the one its target runs at a pin. */
  repo?: string;
  why: string;
}

export interface ChainStep {
  /** A delivery target of the product. */
  target: string;
  gates: ChainGate[];
  /** Releases a rollback of the target may not go past (AFK-11123). */
  rollbackFloors?: RollbackFloor[];
}

/** A chain's declaration, as `set_chain` takes it and the user's card shows it. */
export interface DeliveryChainSpec {
  /** The artefact it carries, in a few words: "backend", "iOS app". */
  artefact: string;
  /** In order; the workshop comes before the first. */
  steps: ChainStep[];
  /** How many earlier versions each step keeps on afk's Zot besides what it runs (AFK-1144); 3 where absent. */
  rollback?: number;
}

export interface DeliveryChain {
  id: string;
  productId: string;
  name: string;
  spec: DeliveryChainSpec;
  /** The repo every step's version is a commit of. */
  repo: string;
  /** main's head on that repo when the user accepted the chain: where a first delivery's range starts, and the signed version checks run from until a step runs something. */
  baseline: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * What a reviewing role says of one commit (AFK-1002). `held` (AFK-1587) is a
 * commit whose only missing piece is the answer on a stored card it names:
 * the gates read it as a fail, and the review lists the commit again once
 * that card is answered or withdrawn.
 */
export type VerdictOutcome = "pass" | "fail" | "held";

export interface CommitVerdict {
  id: string;
  productId: string;
  repo: string;
  sha: string;
  role: ReviewerRole;
  verdict: VerdictOutcome;
  note: string;
  /** A held verdict's stored card (a deferred question's id); null on a pass or a fail. */
  cardId: string | null;
  sessionId: string | null;
  createdAt: string;
  /** A fail's: the todo filed for its fix, whose closing done puts the commit back to review (AFK-1627). */
  fixTodoId: string | null;
  /** A pass that replaced a fail: the commit that fixed it. A gate counts the pass only in a range that holds it, and reads `replacedNote`, the fail's note, elsewhere. */
  fixedBy: string | null;
  replacedNote: string | null;
}

/** A gate a person overrode for one version on one target (AFK-1002): who, and why. */
export interface DeliveryOverride {
  id: string;
  productId: string;
  target: string;
  version: string;
  /** The gate's key, as `EvidenceItem.key` names it: `soak`, `tool:replay`, `verdicts`. */
  gate: string;
  reason: string;
  by: Actor | null;
  createdAt: string;
}

/**
 * What an agent image is (AFK-641, part P23 of AFK-634's plan):
 * - `runner`: afk's runner, built from an afk commit and copied into every
 *   session's pod, so its protocol matches the server built from that commit;
 * - `default`: the toolchain a product without one of its own runs in;
 * - `toolchain`: a product's own, built from a repo's devcontainer.json;
 * - `service`: a Compose service's image that has a `build:`, such as
 *   a themed Keycloak, built from that repo.
 */
export type ImageKind = "runner" | "default" | "toolchain" | "service";

export type ImageState = "building" | "built" | "failed" | "interrupted";

/**
 * One build of afk's own release on a hub (AFK-638): after a landing on
 * afk's repo, the cell serving afk's client builds its platform images and
 * its cell chart from the landed commit into that cell's Zot, under
 * `release/`. Install now promotes a built one: afk-deploy is written to
 * name it (`deployCommit`) and the `hub` delivery evaluated from that
 * (`deliveryId`), whose apply copies these digests into the hub's Zot.
 */
/** Where a repo's release into its git of record's main stands (AFK-1060). */
export type RecordReleaseState = "open" | "merged" | "closed";

/**
 * A release into the git of record's main (AFK-1060, ADR 0093), where a repo
 * sets `releaseBranch`: a branch on the record cut at the line's tip, and a
 * pull request from it into main, which a person approves. Never moved once
 * open, so a later landing can't dismiss an approval.
 */
export interface RecordRelease {
  id: string;
  productId: string;
  repoName: string;
  /** The pull request's number and page on the git of record. */
  number: number;
  url: string;
  /** The release's own branch on the record, and the line's commit it was cut at. */
  branch: string;
  sha: string;
  /** The record's main when it was cut. */
  baseSha: string;
  state: RecordReleaseState;
  /** What the record's main named once it merged. */
  mergedSha: string | null;
  /** The todo a change requested on it filed, which holds the next cut until it closes. */
  todoId: string | null;
  createdAt: string;
  closedAt: string | null;
}

export interface ReleaseBuild {
  id: string;
  productId: string;
  /** afk's commit, landed on main. */
  sha: string;
  cellId: string;
  state: ImageState;
  /**
   * Each image by name (hub, runner, default, builder, shell), as the cell's Zot holds it. A signed
   * release (AFK-1874, `release-signing.ts`) names each one's cosign signature manifest beside it,
   * at `sha256-<hex>.sig`, and the public key, PEM, that verifies it. `config` is what the image's own
   * config says it runs as, for the cell's platform (AFK-4392): its `User` as written and its `PATH`.
   */
  images: Record<string, { repository: string; digest: string; tag: string; signature?: string; signedBy?: string; config?: { user: string; path: string | null } }>;
  /** The cell chart it packaged, where it did, signed as its images are, with the agent image it was stamped with (AFK-4677). */
  chart: { name: string; version: string; digest: string; manifest: string; repository: string; signature?: string; signedBy?: string; agentImage?: string } | null;
  output: string | null;
  createdAt: string;
  endedAt: string | null;
  /** The afk-deploy commit Install now's preparation wrote, naming this release. */
  deployCommit: string | null;
  /** The `hub` delivery evaluated from it. */
  deliveryId: string | null;
  /** When the train took it out of its cell's Zot, superseded (AFK-7309): null while it is there. */
  droppedAt?: string | null;
}

/** A build as Releases by version reads it (AFK-6186): no images and no output. */
export type ReleaseBuildLine = Pick<ReleaseBuild, "id" | "sha" | "state" | "chart" | "createdAt" | "endedAt" | "deliveryId">;

/** One build of an agent image, and the digest it made in Zot. */
export interface AgentImage {
  id: string;
  kind: ImageKind;
  /** The product a toolchain or service image is of; null for afk's own. */
  productId: string | null;
  repoName: string | null;
  /** A service's name; '' for the others. */
  name: string;
  /**
   * What it was built from: a hash of every input, so the same inputs are
   * never built twice. A runner built before AFK-792 has its commit here.
   */
  inputs: string;
  /** The repo's commit the build read. */
  sha: string;
  /** Zot's repository, as `afk/runner`; a pod pulls `<registry>/<repository>@<digest>`. */
  repository: string;
  digest: string | null;
  state: ImageState;
  /**
   * What a pod needs to know beside the digest, as JSON: a toolchain's user,
   * lifecycle commands and services ({@link ToolchainSpec}).
   */
  detail: Record<string, unknown> | null;
  /** The tail of the build's output. */
  output: string | null;
  createdAt: string;
  endedAt: string | null;
}

/* ---------------------------------------------------------------------------
 * Overview's read (AFK-979, part P3 of AFK-977's plan): what a place is and
 * how it is doing, at All clients, a client or a product. Three bands — Now,
 * This week and Worth a look — and below them what the scope is made of.
 * Every figure is one another page owns and shows the same: the Inbox,
 * Explorations, Activity, Backlog, Metrics and Spend.
 * ------------------------------------------------------------------------- */

/** One of the things holding Ready todos back at the scope, with how many it holds. */
export type ReadyHold =
  /** A cell is at its ceiling (AFK-1188): nothing more starts there until a Do finishes. */
  | { kind: "cap"; count: number; live: number; cap: number; cell: string }
  /** A cell placed by Kubernetes holds new Dos for room (AFK-4037): `ahead` of its sessions wait for room before them. */
  | { kind: "room"; count: number; cell: string; ahead: number }
  /** A cell whose ceiling is 0 (AFK-1111): nothing can start there at all. */
  | { kind: "no-room"; count: number; cell: string }
  /** A cell is paused (AFK-1188): nothing new starts there until Resume. */
  | { kind: "paused"; count: number; cell: string }
  /** A Claude account at its weekly limit: nothing on its clients starts until it resets. */
  | { kind: "account"; count: number; accountId: string; accountName: string; resetsAt: string | null; stop?: string | null }
  /** A product's spend ceiling (AFK-342). */
  | { kind: "ceiling"; count: number; products: { productId: string; name: string }[] }
  /** Work on a subscription its owner isn't the holder of (AFK-1053): it waits for an account its owner may use. */
  | { kind: "holder"; count: number; products: { productId: string; name: string }[] }
  /** A product's pace (AFK-1266): its next start waits on it, and `line` says why, as `paceHold` does. */
  | { kind: "pace"; count: number; products: { productId: string; name: string; line: string }[] }
  /**
   * The meter guard (AFK-1946): a client's subscriptions would run low
   * (AFK-8265), and `line` says so, as `meterLine` does. `started` names its
   * tier-1 upkeep that started anyway (AFK-3084), so `count` may be 0.
   */
  | { kind: "meter"; count: number; line: string; started?: string[] }
  /** Room on a pool's accounts kept for the sessions running there (AFK-12491), once per reason, R. */
  | { kind: "room-kept"; count: number; line: string }
  /** Ready todos whose needs will not finish by themselves; `on` is what they wait on, oldest filed first. */
  | { kind: "stalled"; count: number; on: string[] };

export interface OverviewNow {
  /** The Inbox at the scope: its count is the badge's. */
  needsYou: {
    count: number;
    /**
     * By kind, in `INBOX_KINDS` order, only those with any: they add up to
     * `count`. An ask carrying a click op counts as `click_op`, just after
     * the asks (AFK-10219).
     */
    kinds: { kind: InboxKind | "click_op"; count: number }[];
    /** When the longest-waiting item arrived; null with none. */
    oldestAt: string | null;
    /** Explorations waiting on your turn at the scope: in the line, never the figure. */
    explorations: number;
  };
  working: {
    /**
     * Sessions working now at the scope, whatever their job (AFK-1274): the
     * tile's figure, counted as the status bar's Working pill counts.
     */
    sessions: number;
    /** Live Do sessions at the scope that hold a slot: the line beneath. */
    live: number;
    /** The one cell's ceiling off a hub (AFK-1188), at All clients only. */
    cap: number | null;
    /** When the longest-running started; null with none. */
    since: string | null;
    /** Where the scope's work is in one cell placed by Kubernetes (AFK-2627), its sessions running and waiting, from its pods: the line beneath, in place of the Do count. */
    queue?: { cell: string; running: number; waiting: number };
  };
  /** The queue at the scope (AFK-1184): the products' orders, in place of the Ready mark. */
  ready: {
    /** Todos queued in the orders at the scope, with the due rests. */
    count: number;
    /** Up next's length at the scope (AFK-3593): what could start, at most the cells' slots plus two. The tile's figure. Absent from a server before it. */
    upNext?: number;
    held: ReadyHold[];
    /** The next the sweep would start, where nothing holds them. */
    next: string | null;
    /** When the order runs out at its pace (AFK-1187: the chosen one, else last week's rate): the next todo's product's, or the scope's. Null with no pace yet. */
    runOut: { at: string; productName: string } | null;
  };
  landedToday: {
    /** 00:00 London time today, as an instant. */
    since: string;
    landings: number;
    deliveries: number;
    last:
      | { kind: "landing"; ref: string; productId: string; repo: string; at: string }
      | { kind: "delivery"; ref: string | null; productId: string; target: string; at: string }
      | null;
  };
}

/** One of This week's yardsticks: six weeks, oldest first, the last the week now running. */
export interface OverviewWeek {
  /** When the figures were computed: at most a minute old, give or take a poll. */
  computedAt: string;
  /** Each week's Monday, `YYYY-MM-DD`. */
  mondays: string[];
  /** Metrics' *hands-off*: Do sessions that finished without you, of those that ended. */
  handsOff: { ended: number; handsOff: number }[];
  /** Metrics' *lead time*: the median filed to done, over todos that had a Do. */
  leadTime: { ms: number | null; count: number }[];
  /** Line speed's *Start to close*: the median from the first Do to done, over todos that had a Do (AFK-2374). */
  startToClose: { ms: number | null; count: number }[];
  /** The median cost of a done todo, every kind together, at API list price. */
  costPerDone: { usd: number | null; count: number }[];
  /**
   * At a product: its spend in its account's last six windows, as Spend
   * reads them, and its ceiling with the ceiling's own rolling reading.
   * Null elsewhere.
   */
  spend: {
    windows: { startsAt: string; resetsAt: string; usd: number }[];
    ceiling: { capUsd: number; readingUsd: number | null } | null;
  } | null;
}

export interface LookBase {
  /** Stable across polls. */
  key: string;
  /** When the condition began, where afk knows. */
  since: string | null;
  /** Where it is dealt with. */
  href: string;
}

/**
 * A told-once finding's row as the server words it (AFK-2562): what it says
 * at this scope, and the label of where it is dealt with. The page words its
 * `when` from `since`, which ages.
 */
export interface FindingRowWords {
  text: string;
  label: string;
}

/** A condition: off normal, and nobody is asking you about it. */
export type LookItem =
  | (LookBase & {
      kind: "account";
      accountId: string;
      accountName: string;
      percent: number;
      resetsAt: string | null;
      held: number;
      /** Its window is a Kiro seat's month of credits (AFK-6742). */
      credits?: true;
      /** Where what it holds is a pool of several (AFK-2754): that pool's level, and when its first account comes back. */
      pool?: { name: string; backAt: string | null };
    })
  | (LookBase & { kind: "landing"; productId: string; productName: string; repo: string; ref: string; failed: number; checks: number })
  | (LookBase & { kind: "delivery"; productId: string; productName: string; target: string; version: string; interrupted?: true })
  | (LookBase & { kind: "checkout"; productId: string; productName: string })
  | (LookBase & {
      /**
       * A told-once reading's finding (AFK-2562, AFK-2685), drawn by the row
       * the server words (`finding-words.ts`): what it read to word it stays
       * on the server, so every reading's finding is this one shape.
       */
      kind: "finding";
      reading: ReadingName;
      productId: string;
      productName: string;
      row: FindingRowWords;
      /** The manager it told, or would tell; null where none of its row's owners is on (`registerOwner`). */
      owner: RoleJob | null;
    });

/**
 * One route's requests in one hour under one install (AFK-1745), as
 * `route-timings.ts` tallies them: `histogram[i]` counts the timed requests
 * that took up to 2^(i/4) ms. `timed` leaves out answers held open by design
 * (a stream, git, a session's tool call), whose duration is not a speed.
 * `noted` are the timed requests, whose statements are kept beside
 * (AFK-2133); a row written before migration 112 has none, and its
 * statements are those of its `counted` requests. `counted` are the
 * requests `readRoute` rendered, whose bytes are kept beside. `warm` rows hold what was answered in a server's
 * first minutes (`WARM_UP_MS`, AFK-1805), kept apart and judged by nothing.
 * `prefetch` rows hold Next's link prefetches (AFK-2211), which nobody
 * waits on: kept in `route_prefetches` and judged by nothing. `automated`
 * rows hold software's requests (AFK-2470), from a script or a session's
 * browser, prefetches and warm-up included: kept in `route_automated` and
 * judged by nothing. `refetch` rows hold a person's tab fetching again an
 * answer it already draws, at a nudge, a poll or a kept answer's remount
 * (AFK-6307): kept in `route_refetches`, counted toward Q5 and left out of
 * Q1's and Q2's speeds and the slower rule. A row with none of them, a
 * place's probes among them, is page loads.
 * `started` is when the server that tallied it started, the earliest where
 * a hub's replicas share a row (AFK-2122): what installs are ordered by.
 * Rows written before migration 110, and a place's probes, have none.
 */
export interface RouteTally {
  version: string;
  method: string;
  route: string;
  hour: string;
  warm: boolean;
  prefetch?: boolean;
  automated?: boolean;
  /** A person's tab fetching again an answer it already draws (AFK-6307), marked `REFETCH_HEADER`. */
  refetch?: boolean;
  started?: string | null;
  requests: number;
  errors: number;
  timed: number;
  histogram: number[];
  noted?: number | null;
  counted: number;
  statements: number;
  statementsMax: number;
  bytes: number;
  bytesMax: number;
  /**
   * The timed requests slower than their target (Q1 for a GET, Q2 for
   * anything else), and their time split by what it waited on, in ms summed
   * over them (AFK-2213): in flight behind a full pool, another
   * transaction's turn, statements of their own otherwise, and none of
   * those. Null on a row written before the migration that added them.
   */
  slow?: number | null;
  slowWait?: number | null;
  slowTurn?: number | null;
  slowQuery?: number | null;
  slowOther?: number | null;
  /**
   * The same slow requests' time split by stage, in ms summed over them
   * (AFK-7934). `slowProxy`, `slowRender` and `slowAnswer` sum to their
   * time: the sign-in gate, the route up to the answer's first byte, and
   * the answer from its first byte to its last. Inside them, `slowKeys` is
   * the wait on the issuer's keys inside the proxy, and `slowKept` the
   * wait on kept readings, mostly in the render, as the store's split is.
   * `slowHeld` is how long the server's thread was held while they ran, by
   * anything, their own work included, so it overlaps every stage. Zero on
   * a row written before the migration that added them.
   */
  slowProxy?: number | null;
  slowKeys?: number | null;
  slowKept?: number | null;
  slowRender?: number | null;
  slowAnswer?: number | null;
  slowHeld?: number | null;
  /**
   * Processes the timed requests forked (AFK-2271), summed over `noted`, and
   * the most one forked; and those forked behind them, by work they began
   * and didn't answer with, such as a kept read's flight. Null on a row
   * written before the migration that added them.
   */
  processes?: number | null;
  processesMax?: number | null;
  processesBehind?: number | null;
  /**
   * The store's time over every `noted` request, in ms summed over them
   * (AFK-10953): in flight behind a full pool, another transaction's turn,
   * and statements of their own otherwise, as `slowWait`, `slowTurn` and
   * `slowQuery` split the slow ones. A route held open by design that ends,
   * such as a runner's hello or event post, keeps them too, so the line's
   * share of the store reads by route. Zero on a row written before the
   * migration that added them.
   */
  storeWait?: number | null;
  storeTurn?: number | null;
  storeQuery?: number | null;
}

export type RouteReading = RouteTally;

/**
 * One process's stalls in an hour (AFK-2295): the windows its stall log read
 * held past `AFK_STALL_MS`, the longest, and the time they held summed, in
 * ms. Keyed by the process's role as well as its install (`leader`,
 * `standby`, `hub` or `mac`), since a stall holds one process, and a hub
 * standby's must never read as the leader's. A server's warm-up is counted
 * with the rest: a freeze is a freeze however soon after the start.
 */
export interface StallTally {
  version: string;
  hour: string;
  role: string;
  started?: string | null;
  stalls: number;
  longestMs: number;
  heldMs: number;
  /** What V8's collections took inside those stalls, in ms (AFK-6912); null on a row the release before wrote. */
  gcMs?: number | null;
}

/**
 * A spell of long stalls by one holder (AFK-2295): the clocks whose ticks
 * spanned the stall, comma-separated, or `none`. A stall back after the
 * holder went quiet two hours starts a new spell, untold. `version` and
 * `role` are the latest stall's.
 */
export interface StallSpell {
  holder: string;
  since: string;
  lastAt: string;
  lastMs: number;
  /** What V8's collections took inside the last stall, in ms (AFK-6912); null where it wasn't read. */
  lastGcMs?: number | null;
  longestMs: number;
  stalls: number;
  version: string;
  role: string;
  wokenRole: string | null;
  wokenAt: string | null;
}

/**
 * A spell of a role's unattended wakes refused `already-live` by one live
 * session of the role, at rest throughout (AFK-8391), on one product:
 * `holder` is that session's id. A refusal back after two quiet hours, or
 * after one that found the holder mid-turn, starts a new spell, untold. `label`, `holderStatus` and `refusals` are the
 * latest refusal's and the spell's count.
 *
 * A scheduled pass's spell is the pass's own (AFK-9568): `holder` is
 * `pass:<kind>` (`passSpellHolder`), never a session's id, so the sessions
 * that refuse it in turn make one spell. Its `holderStatus` lists each
 * reason the spell met (`passSpellReasons`), and a refusal that explains
 * the wait (a running pass of its kind, money, a pause, a held pool) breaks
 * it as a holder mid-turn breaks one.
 */
export interface HeldWake {
  ownerId: string;
  job: string;
  /** A session's id, or on a pass's spell `pass:<kind>`. */
  holder: string;
  since: string;
  lastAt: string;
  label: string;
  /** The holder's status at the latest refusal, or on a pass's spell the reasons it met, `, `-joined. */
  holderStatus: string;
  /** Whether the latest refusal found the holder at rest rather than mid-turn: only a spell at rest is told. */
  atRest: boolean;
  refusals: number;
  wokenRole: string | null;
  wokenAt: string | null;
}

const PASS_SPELL = "pass:";

/** The holder a scheduled pass's spell is kept under (AFK-9568): one per product and pass kind. */
export function passSpellHolder(pass: string): string {
  return `${PASS_SPELL}${pass}`;
}

/** Whether a held wake is a pass's spell, whose `holder` names no session. */
export function isPassSpell(held: Pick<HeldWake, "holder">): boolean {
  return held.holder.startsWith(PASS_SPELL);
}

/**
 * One reason a pass's spell met, as its `holderStatus` lists it (AFK-9568):
 * the refusal's reason, and `:<session id>` where a live pass of its kind
 * refused it.
 */
export function passSpellReason(reason: string, session?: string): string {
  return session ? `${reason}:${session}` : reason;
}

/** The reasons a pass's spell met, from its `holderStatus`, each with the refusing session where one refused. */
export function passSpellReasons(holderStatus: string): { reason: string; session: string | null }[] {
  return holderStatus
    .split(", ")
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf(":");
      return at < 0 ? { reason: entry, session: null } : { reason: entry.slice(0, at), session: entry.slice(at + 1) };
    });
}

/**
 * A rule afk's pages broke at one width, as the accessibility check read it
 * in a browser after an install (AFK-2045, Q8): an axe rule (WCAG 2.2 AA), or
 * one of afk's own, `target-44` (a control under 44pt below \`lg\`) and
 * `overflow-320` (at 1024, 768 or 320, the page wider than the window, a
 * control's words past its sides, a control cut off by a box that hides
 * overflow, or a column scrolling sideways). `sample` is a few of the
 * elements that broke it.
 */
export interface A11yFinding {
  rule: string;
  impact: string | null;
  help: string;
  page: string;
  width: number;
  nodes: number;
  sample: string[];
}

/** A page at a width, as the accessibility check reads it. */
export interface A11yPlace {
  page: string;
  width: number;
  /**
   * Where it read the page settled but ran out of time scrolling through it
   * (AFK-2511): the rules it left partial there, `target-size` and
   * `color-contrast`. Absent on a place it read before it settled, where
   * every rule is partial.
   */
  rules?: string[];
  /**
   * Where it couldn't read the place at all (AFK-2750): why, such as "reading
   * /audit at 1280 took longer than 30s", once it had failed there
   * `A11Y_TRIES` times. Nothing there was judged, so the next install's
   * `newSince` excuses it as it does a place read unsettled.
   */
  failed?: string;
  /**
   * Where it read the place before it settled, or couldn't read it
   * (AFK-6723): the requests the page still waited on when the read gave up,
   * at the settle cap or past `PAGE_MS`, longest first and at most
   * `WAITING_MAX`. Absent where none was out.
   */
  waiting?: A11yWaiting[];
  /** On a place a leg left for the next (AFK-2750): how many legs have failed to read it. */
  tries?: number;
}

/** A request a place still waited on when its read gave up (AFK-6723). */
export interface A11yWaiting {
  /** Its path and query on the read's own origin, or the whole URL elsewhere. */
  url: string;
  /** How long it had waited, from when the page first asked for it. */
  ms: number;
}

/**
 * A place the accessibility check couldn't draw, so read nothing at
 * (AFK-2722): a page of one thing the board holds none of, or a list whose
 * link drew another in its place. It keeps no findings there, so the next
 * read that draws it calls what it finds there new, as for a place never read.
 */
export interface A11yUndrawn {
  /** The place as *Worth a look* names it: "afk's Icebox", "a design's page". */
  name: string;
  /** The URL it asked for, or null where the board held nothing to ask for. */
  page: string | null;
  /** Why it wasn't drawn: "drew /p/afk/todos in its place", "afk holds no design". */
  why: string;
}

/**
 * The things a page of one thing is read at (AFK-2573): one of each the board
 * always holds, the oldest, so every install reads the same one. Null where
 * the board holds none.
 */
export interface A11yThings {
  /** afk's client's slug, for its Overview and Settings. */
  client: string | null;
  /** A todo's ref on afk. */
  todo: string | null;
  /** A Do's session on one of afk's todos. */
  session: string | null;
  /**
   * A design on afk or one of its todos, never another product's: what the
   * check finds there, samples of its markup among it, is kept as afk's.
   */
  design: string | null;
  /** The first board of `design`'s latest version, by its file, for a board's own address (AFK-11930). */
  designBoard: string | null;
  /** A landing on afk, for its own page (AFK-4952). */
  landing: string | null;
  /** A document of afk's own. */
  doc: string | null;
  /** The oldest epic homed on afk, never one homed elsewhere that holds afk's todos (AFK-2848): its pane in afk's Todos (AFK-2794), and its page and sections. */
  epic: string | null;
  /** The ref of afk's todo longest on Activity, for its card's pane. */
  card: string | null;
  /** A document attached to one of afk's todos (`attached`), and that todo's ref (`attachedTo`). */
  attached: string | null;
  attachedTo: string | null;
  /** A journey's ref on afk, for its page (AFK-1856). */
  journey: string | null;
  /** An exploration on afk, open in Explorations' pane. */
  exploration: string | null;
  /** A document an exploration on afk keeps (`kept`), and that exploration (`keptBy`). */
  kept: string | null;
  keptBy: string | null;
  /** The slug of a product afk doesn't manage on afk's client, the oldest, for its own Overview (AFK-2658). */
  unmanaged: string | null;
  /** A team of the product's client (AFK-14294), by id, for a team's record. */
  team: string | null;
  /**
   * The key of one open Inbox item of each kind, the oldest whose owner is
   * afk's client, within afk's reach, or nobody (`inboxOwner`): another
   * client's never, a client-level one included. A kind it holds none of is
   * absent. A question's is the oldest a stored question leads, and each of
   * `INBOX_LEADS` the oldest that card leads (AFK-3532).
   */
  inbox: Partial<Record<InboxKind | InboxLead, string>>;
}

/** What the accessibility check made of one install (AFK-2045). */
export interface A11yCheck {
  version: string;
  checkedAt: string;
  /**
   * `read`, `reading` while a leg has left places for the next (AFK-2750),
   * or why it couldn't: `no browser`, `not here`, `failed`.
   */
  outcome: string;
  detail: string | null;
  findings: A11yFinding[];
  /**
   * The pages and widths it read before they settled (AFK-2195), in the order
   * it read them, and those it read settled but couldn't scroll through in
   * time, with the rules that left partial (AFK-2511).
   */
  unsettled: A11yPlace[];
  /** The places it couldn't draw, each with why (AFK-2722), in the order it came to them. */
  undrawn: A11yUndrawn[];
  /** The places its legs have yet to read (AFK-2750), each with the legs that failed it as `tries`; empty once the read is whole. */
  left: A11yPlace[];
  wokenRole: string | null;
  wokenAt: string | null;
  /** How many legs have read this install (AFK-2750): a `failed` read is tried again up to `A11Y_TRIES` (AFK-2094). */
  tries: number;
}

/** A minute's probes of one URL of a delivery target (AFK-1753), added into its hour's row of `place_readings`. */
export interface PlaceTally {
  productId: string;
  target: string;
  url: string;
  hour: string;
  /** What the target last received when it was probed; '' before any delivery. */
  version: string;
  /** What it answered: its status ('200', '302'), or 'timeout' or 'failed'. */
  status: string;
  requests: number;
  /** Probes that failed: a 5xx, or no answer. */
  errors: number;
  histogram: number[];
  bytes: number;
  bytesMax: number;
}

/** A route over its register target, or slower than under the last install. */
export type RouteFlagKind = "target" | "slower";

/**
 * An install whose people's page breaks passed Q5's browser target against
 * people's page views in its window (AFK-2873): one row per install.
 */
export interface BrowserFlag {
  /** The install, as `NEXT_PUBLIC_AFK_VERSION` names it and its pages' build. */
  version: string;
  /** People's `page` and `app` throws on its pages. */
  breaks: number;
  /** People's page views in its window. */
  views: number;
  /** The share of views it was judged against (0.001 is 0.1%). */
  target: number;
  since: string;
  seenAt: string;
  clearedAt: string | null;
  wokenRole: string | null;
  wokenAt: string | null;
}

/**
 * An hour of the hub's front door's access log (AFK-4641, `door-log.ts`):
 * the requests it answered with one status, by route as the app names it,
 * method and whether software sent them, with their durations' histogram,
 * as route timings bucket them. Nothing else of a request is kept.
 */
export interface DoorReading {
  hour: string;
  method: string;
  route: string;
  status: number;
  automated: boolean;
  requests: number;
  histogram: number[];
}

/** Why the front door failed some of an hour's requests on a route (AFK-5335): `door_causes`' row, `causeOf` in `door-log.ts`. */
export interface DoorCause {
  hour: string;
  method: string;
  route: string;
  status: number;
  automated: boolean;
  cause: string;
  requests: number;
}

/**
 * A count the real board holds more of than `REAL` says (AFK-2105), as the
 * board-size reading found it: one per count and `REAL`'s value for it.
 */
export interface BoardFlag {
  /** One of `REAL`'s keys (`real-board.ts`). */
  count: string;
  /** What `REAL` said of it when it was outgrown. */
  real: number;
  /** What the board held at the last reading. */
  held: number;
  since: string;
  seenAt: string;
  clearedAt: string | null;
  wokenRole: string | null;
  wokenAt: string | null;
}

/**
 * What the landing-speed reading judges (AFK-2359): land to landed in a
 * repo, a check's median passing run, a check's share of runs lost to the
 * line, or the lander's place, which slowed when every product judged for
 * check time against the week before slowed, each with more than half its
 * judged checks risen (AFK-8647; a place slowdown raising half or fewer of a
 * product's checks is left to each check's own flag), kept on afk, repo and
 * check empty; or a check's memory room (AFK-5645), its highest peak leaving less
 * than a fifth of itself under its limit, setup's under check `setup`.
 */
export type LandingMeasure = "landing" | "check" | "lost" | "place" | "memory";

/** What a landing-speed measure is judged against: the week before, four weeks earlier, the signed target, or, for memory, the limit its runs ran under. */
export type LandingBasis = "week_before" | "four_weeks" | "target" | "limit";

/** A product's landings or checks slower than its past or its targets, as the landing-speed reading found them (AFK-2359). */
export interface LandingFlag {
  productId: string;
  /** The repo, or empty for the place. */
  repo: string;
  measure: LandingMeasure;
  /** The check's name, or empty for land to landed and the place. */
  check: string;
  basis: LandingBasis;
  /** This week's figure, and what it was judged against: ms for a time, a share (0.02 is 2%) for lost runs, GiB for memory (the peak and the limit), and for the place afk's own checks risen against those judged (AFK-8647). */
  now: number;
  than: number;
  since: string;
  seenAt: string;
  clearedAt: string | null;
  wokenRole: string | null;
  /** The latest tell: a flag still past on its last day is told again a day on (AFK-3287). */
  wokenAt: string | null;
  /** This week's figure at the latest tell; null for a tell before it was kept. */
  toldValue: number | null;
  /** The tell before the latest, and its figure: set on a re-told flag. */
  toldBeforeAt: string | null;
  toldBeforeValue: number | null;
  /** The tech lead's decision on a check-time flag (AFK-3329), until a new spell drops it. */
  decision: LandingDecision | null;
}

/** What the tech lead may decide for one file dominating a flagged check (AFK-3329). */
export const LANDING_FILE_ACTIONS = ["push_down", "cheaper_fixtures", "cheaper_edge", "narrow_loads", "capacity", "none"] as const;
export type LandingFileAction = (typeof LANDING_FILE_ACTIONS)[number];

/**
 * The tech lead's decision on a check-time landing flag (AFK-3329): for each
 * file, its action and the todo that does it, or `none` with its reason; the
 * date by which the figure will be back within (required where any file is
 * `none`); and the session that decided, and when.
 */
export interface LandingDecision {
  files: { path: string; action: LandingFileAction; todo: string | null; reason: string | null }[];
  /** A day, `YYYY-MM-DD`. */
  backBy: string | null;
  decidedBy: string;
  decidedAt: string;
}

/** A condition route timings' check found (AFK-1745). */
export interface RouteFlag {
  version: string;
  method: string;
  route: string;
  kind: RouteFlagKind;
  quality: string;
  reading: {
    /** p95 in ms under this install, over the window judged. */
    p95: number | null;
    /** p95 in ms under the last install, for `slower`. */
    beforeP95: number | null;
    /** The install before, for `slower`. */
    beforeVersion: string | null;
    requests: number;
    errors: number;
    /** The target crossed: ms for Q1 and Q2, a share for Q5. */
    target: number | null;
    /** Where this install served too few looks for a p95 (AFK-3247): the day's timed looks it was read over, and how many installs before this one they reach back over. */
    pooled?: { looks: number; before: number };
    /**
     * A Q1 or Q2 target row's latest slow look in its window (AFK-3247):
     * the hour, and how many slow looks that hour held. A row back after its
     * hold with the mark it last stood with keeps its spell (rule 2.17).
     */
    slowMark?: { hour: string; slow: number } | null;
    /**
     * A Q1 or Q2 row raised on one slow request to a route too quiet for a
     * p95 (AFK-4640): about how long the slowest took, in ms, and the
     * window's timed looks. A newer slow request is a new finding.
     */
    single?: { ms: number; looks: number } | null;
    /**
     * Q5's 5xx as the hub's front door counted them on people's requests
     * (AFK-4641), where its access log reached afk: `errors` the door's,
     * `server` the server's own. `requests` and `errors` above are the
     * larger of the two, since the door's log holds the server's 5xx too.
     */
    door?: { errors: number; server: number } | null;
  };
  since: string;
  seenAt: string;
  clearedAt: string | null;
  wokenRole: string | null;
  wokenAt: string | null;
}

/** A route's figures over the route check's window, as a hold records them and the slower rule reads them. */
export interface RouteHoldFigures {
  requests: number;
  errors: number;
  timed: number;
  p50: number | null;
  p95: number | null;
}

/**
 * The open todo on afk's list that holds the fix for a route row (AFK-7384),
 * recorded by `decide_route_flag`: keyed by the row's method, route, kind and
 * quality, never its install. While the todo is open, a new spell of the row
 * is stamped untold unless it reads worse by the slower rule against
 * `figures`; once it closes, what still stands tells again, where it landed
 * nothing, and otherwise once an install carrying `landed` serves the route
 * (AFK-10766).
 */
export interface RouteHold {
  method: string;
  route: string;
  kind: RouteFlagKind;
  quality: string;
  todoId: string;
  /** The todo's ref, and whether it is open; a todo gone from the store reads closed. */
  todo: string;
  open: boolean;
  closedAt: string | null;
  /** The row's reading when the hold was decided. */
  reading: RouteFlag["reading"];
  /** The route's figures over the check's window then. */
  figures: RouteHoldFigures;
  decidedBy: string | null;
  decidedAt: string;
  /**
   * The newest commit that landed the todo on afk's repo, where it closed
   * done with one (AFK-10766): the hold stands until an install carrying it
   * serves the route. Null for an open todo, one closed won't do, or one
   * that landed nothing there, which lifts at close.
   */
  landed: string | null;
  /** When the check saw the todo closed and took the stamp off the rows still standing. */
  liftedAt: string | null;
}

/** What a client's or a product's row below the bands counts. */
export interface OverviewCounts {
  needsYou: number;
  working: number;
  /** Its todos queued in their orders (AFK-1184), under the key Ready counted. */
  ready: number;
  /** Its spend in its account's window now running, as Spend reads it; null where the account has no window yet. */
  weekUsd: number | null;
  /** When that window started, so the row says what it counts (AFK-3212); null with `weekUsd`. */
  weekSince: string | null;
}

export interface OverviewClientRow extends OverviewCounts {
  id: string;
  name: string;
  slug: string;
  /** Its live products. */
  products: number;
}

export interface OverviewProductRow extends OverviewCounts {
  id: string;
  name: string;
  slug: string;
  archived: boolean;
  /** False on a product another team runs (AFK-2661); absent on one afk runs. */
  managed?: false;
  /**
   * On a product another team runs (AFK-2661): its linked todos still open,
   * the things afk has asked of the team, and how many of those drew afk's
   * one follow-up with no reply since. Absent on one afk runs.
   */
  asked?: { open: number; noReply: number };
}

/** GET /api/overview: one scope's dashboard. */
export interface OverviewRead {
  scope: { kind: "all" } | { kind: "client" | "product"; id: string; name: string };
  now: OverviewNow;
  week: OverviewWeek;
  /** Every condition at the scope; empty is "All quiet". */
  worthALook: LookItem[];
  /**
   * What the scope is made of. A product's Overview lists nothing here
   * (AFK-6134), and says so as `none` rather than null, so the release
   * before's tab, which reads `below.kind`, draws nothing rather than throwing.
   */
  below:
    | { kind: "clients"; clients: OverviewClientRow[] }
    | { kind: "products"; products: OverviewProductRow[] }
    | { kind: "none" };
}

/** One call of a declared tool as a screen lists it (AFK-991): the ops manager's tab and a product's Settings. */
export interface ToolCallView {
  id: string;
  tool: string;
  step: string;
  state: ToolCallState;
  /** Its arguments in a line, or why it was refused or declined. */
  detail: string;
  exitCode: number | null;
  startedAt: string;
  /** A stored call the same session has since made again: the user answered its card. */
  answered: boolean;
  /** Who asked: a Do's ref, or its job. */
  who: string;
  href: string | null;
}

/** One declared tool as a product's Settings shows it (AFK-991). */
export interface DeclaredToolView {
  name: string;
  description: string;
  /** One of afk's own tools (AFK-1001), by name, with its config as the card says it; null for a command exec'd into a workload. */
  afk: { tool: string; lines: string[] } | null;
  command: string;
  workload: string;
  args: { name: string; type: DeclaredToolArg["type"]; values: string[] | null; required: boolean; ask: boolean; description: string }[];
  steps: { step: string; jobs: string[]; credential: string | null; unscoped: boolean; where: string | null }[];
  lastCall: ToolCallView | null;
}

export interface ProductToolsPayload {
  tools: DeclaredToolView[];
  calls: ToolCallView[];
}

/**
 * A human afk knows (AFK-1036, ADR 0075): an id, a display name, an email or
 * sign-in name, and one or more sign-in identities, each an issuer and a
 * subject. On a hub an identity is the provider's issuer and the ID token's
 * subject claim; on a Mac it is `tailnet` and the login, or `mac` and the
 * macOS account.
 */
export interface Person {
  id: string;
  name: string;
  email: string | null;
  firstSeenAt: string;
}

/** One way a person signs in: unique across afk, and only ever one person's. */
export interface PersonIdentity {
  personId: string;
  issuer: string;
  subject: string;
  createdAt: string;
}

/**
 * A one-time code a person minted to link a hub sign-in to themself
 * (AFK-1937). Only its hash is kept; once redeemed it names the identity it
 * linked.
 */
export interface PersonLinkCode {
  personId: string;
  createdAt: string;
  expiresAt: string;
  redeemedAt: string | null;
  redeemed: { issuer: string; subject: string } | null;
}

/** A person here now in a session (AFK-1038): who, and the role they hold at its scope, or null for none. */
/**
 * What the person reading a session may do in it (AFK-1039): its stream's
 * `reader` frame. A Viewer reads and doesn't steer.
 */
export interface SessionReader {
  steers: boolean;
  /** Their role at the session's scope: "Viewer", "Member" or "Admin"; null where they hold none. */
  role: string | null;
  /** The session's product or client, by name. */
  where: string;
  /** Its work's owner (AFK-1040), named on a Viewer's line; null while it's unowned. Absent from a stream before owners. */
  owner?: Actor | null;
  /**
   * Whether this reader may answer its questions (AFK-1132): they steer, and
   * it's theirs or nobody's. A card read by anyone else says whose it is
   * before a press, and the press is refused anyway (ADR 0005).
   */
  answers?: boolean;
  /** The work's ref, as the card's footer names it: its todo's for a Do, else the session's. */
  ownerRef?: string | null;
  /** Where its Admin is, who may reassign it from the card; null where it's at no scope. */
  scope?: RoleScope | null;
}

export interface HereView extends Actor {
  role: string | null;
}

/* ---------------------------------------------------------------------------
 * Roles at a scope (AFK-1037).
 * ------------------------------------------------------------------------- */

/** A role that reaches a scope: what a person may do there. The highest held at a scope wins. */
export type ReachRole = "admin" | "member" | "viewer";
/**
 * A role a person may hold at a scope: one that reaches it, or Guest
 * (AFK-14304), held only at a client, which reaches nothing there and
 * admits its holder only to what is addressed to them (the Security
 * standard's *Who is let in*).
 */
export type ScopeRole = ReachRole | "guest";
/** Who may approve a gate (P6 of the multi-user plan), held at a scope like a role. */
export type ApproverGroup = "production" | "policy" | "guardrail";
export type RoleOrGroup = ScopeRole | ApproverGroup;

export const SCOPE_ROLES: readonly ScopeRole[] = ["admin", "member", "viewer", "guest"];
/** The roles that reach a scope, highest first: every role but Guest. */
export const REACH_ROLES: readonly ReachRole[] = ["admin", "member", "viewer"];
export const APPROVER_GROUPS: readonly ApproverGroup[] = ["production", "policy", "guardrail"];

export const ROLE_OR_GROUP_LABEL: Record<RoleOrGroup, string> = {
  admin: "Admin",
  member: "Member",
  viewer: "Viewer",
  guest: "Guest",
  production: "Production approver",
  policy: "Policy approver",
  guardrail: "Guardrail approver",
};

/** A role afk gave a person (AFK-1037): by whom and when, and once removed, by whom and when. */
export interface RoleGrant {
  id: string;
  personId: string;
  scope: RoleScope;
  role: RoleOrGroup;
  grantedAt: string;
  grantedBy: Actor | null;
  removedAt: string | null;
  removedBy: Actor | null;
}

/**
 * A person an Admin named before their first sign-in, to hold Guest at a
 * client as a team's holder or as one of its people (AFK-14304, the
 * Security standard's *Who is let in*): bound to whoever first signs in
 * with a verified email claim matching `email`, and lapsing at `expiresAt`.
 */
export interface PendingGuest {
  id: string;
  clientId: string;
  teamId: string;
  /** Named as the team's holder; otherwise as one of its people. */
  asHolder: boolean;
  /** The team's person row it was named from, for one of its people. */
  rowName: string | null;
  name: string;
  email: string;
  createdAt: string;
  createdBy: Actor | null;
  expiresAt: string;
}

/** A person who holds Guest at a team's client, as one of that team's people (AFK-14304, AFK-14317). */
export interface GuestLink {
  teamId: string;
  personId: string;
  /** The team's person row it was made from, where one was. */
  rowName: string | null;
}

/** A provider's group or app-role value, giving whoever is in it a role at a scope (AFK-1037). */
export interface ProviderGroupMapping {
  id: string;
  value: string;
  scope: RoleScope;
  role: RoleOrGroup;
  createdAt: string;
  createdBy: Actor | null;
}

/** A person's groups claim, as their last sign-in read it (AFK-1037). */
export interface PersonGroups {
  personId: string;
  groups: string[];
  readAt: string;
}

/** A settings write, as afk records it (AFK-1036): who, at which scope, what, and to what. */
export interface SettingWrite {
  id: string;
  at: string;
  person: Actor | null;
  /** `all`, `client:<id>` or `product:<id>`. */
  scope: string;
  what: string;
  value: unknown;
}

/* ---------------------------------------------------------------------------
 * Approvals that name who may give them, and Audit (AFK-1041, ADR 0079).
 * ------------------------------------------------------------------------- */

/** A gate's state, for its card (AFK-1041): who has approved, how many it needs, and everyone who may. */
export interface GateState {
  group: ApproverGroup;
  needed: number;
  approvals: { person: Actor | null; name: string; at: string; asRole: string; asSource: string }[];
  /** Everyone in the group here, by name. */
  approvers: { id: string; name: string }[];
}

/** A held setting as its Inbox item carries it (AFK-1041). */
export interface InboxHeld {
  id: string;
  what: HeldSettingWhat;
  group: ApproverGroup | null;
  value: string;
  was: string;
  /** Its scope, by name. */
  scope: string;
  askedBy: Actor | null;
  askedByName: string;
  state: GateState;
  /** An allow-list addition's host and what it would allow (AFK-1006). */
  egress?: { host: string; port: number; lines: string[]; why: string };
  /** A SIEM sink's change: the endpoint its records would go to, null for off, and where they go now (AFK-1061). */
  siem?: { to: string | null; from: string | null };
  /** The health metrics' change: the collector they would go to, null for off, and where they go now (AFK-2223). */
  metrics?: { to: string | null; from: string | null };
}

/** What kind of decision an audit row records. */
export type AuditKind =
  | "approval"
  | "answer"
  | "permission"
  | "acceptance"
  | "install"
  | "role"
  | "setting"
  | "held"
  /** A Production approver let one version past one gate of its chain step (AFK-1002). */
  | "override"
  /** An Admin threw, released or drilled the kill switch (AFK-1062). */
  | "kill_switch"
  /** A person retired a journey on its page (AFK-1856). */
  | "journey"
  /** A person accepted or redirected a todo's still (AFK-1866). */
  | "still"
  /** An Admin exported a product's record of changes (AFK-3776). */
  | "export"
  /** An Admin purged a deleted document's versions (AFK-6802). */
  | "purge"
  /** A request to a team (AFK-14295): its filing, each refusal by its judge, and its closing, by the session or part of afk that did it. */
  | "request";

/** One step of an engagement of the kill switch, and how long it took to hold (AFK-1062). */
export interface KillSwitchStep {
  step: "gateway" | "sessions" | "landings";
  /** Milliseconds from the engagement until the step held, or until it was given up on. */
  ms: number;
  /** Whether it held: within the switch's stated time (`KILL_SWITCH_STATED_MS`), or later at a quiet cell's report (AFK-2339), with `ms` then past it. */
  held: boolean;
  /**
   * The gateway step's alone: milliseconds from the engagement until a cell
   * not reached within the stated time was, at its agent's report, while
   * `held` stays false and `ms` stays the limit (AFK-11176).
   */
  reachedMs?: number;
  /** What it did, in a line: "3 sessions stopped, 2 Dos rested". */
  note: string;
}

/** One act on the kill switch (AFK-1062): an engagement or a release, by a person, with why. */
export interface KillSwitchAct {
  id: string;
  act: "engage" | "release";
  /** One half of a drill: an engagement released at once. */
  drill: boolean;
  at: string;
  /** The person, where the act was a signed-in person's; null for an operator's command, named in `personName`. */
  person: Actor | null;
  personName: string;
  why: string;
  /** An engagement's timings, once a server has carried it out; empty otherwise. */
  steps: KillSwitchStep[];
  enforcedAt: string | null;
}

/**
 * How many decisions one read of Audit's list takes unless it names a limit,
 * and one page of an export, which reads the month a page at a time and
 * streams each (AFK-8984), so the server's heap holds a page, never a month.
 */
export const AUDIT_PAGE = 2000;

/**
 * One decision a person made, as it was made (AFK-1041): the role or
 * approver group they made it as and where it came from, as they stood
 * then; what, on what, and the signed policy it was judged against.
 */
export interface AuditDecision {
  id: string;
  at: string;
  person: Actor | null;
  /** The person's name then, also where no person row stands behind it. */
  personName: string;
  /** "Production approver", "Owner of SHOP-951", "Admin". */
  asRole: string;
  /** "Entra group afk-prd-approvers", "the hub's chart", "this Mac", "Started the exploration". */
  asSource: string;
  kind: AuditKind;
  /** On a gate: approve or decline. */
  verdict: "approve" | "decline" | null;
  what: string;
  /** The todo's or session's ref it was on, where it has one. */
  on: string | null;
  clientId: string | null;
  productId: string | null;
  /** The gate a vote counts towards: a stored card, a live card, an amendment, a release, a held setting. */
  gate: string | null;
  group: ApproverGroup | null;
  /** The signed document the decision was judged against, and when its text was accepted. */
  policyDocId: string | null;
  policyAcceptedAt: string | null;
}

/** What a held setting changes (AFK-1041): an approvals-needed number, or roles from the provider only. */
/**
 * `guardrail_hold`: turning a product's hold on guardrail changes off
 * (AFK-1004), held only that way, the way that loosens.
 * `record_retention`: choosing or shortening how many months of the record
 * an installation keeps (AFK-1063), its value the months; going back to
 * keeping more is written at once.
 */
export type HeldSettingWhat = "approvals_needed" | "provider_only" | "guardrail_hold" | "record_retention" | "egress_add" | "egress_ci" | "siem_export" | "metrics_export";

/**
 * The Security lead's verdict on a held guardrail change (AFK-1004, final
 * since AFK-2863): `approve` lands it, `decline` refuses it, and `widen`
 * waits on an amendment to its Security standard the user answers.
 */
export const GUARDRAIL_VERDICTS = ["approve", "decline", "widen"] as const;
export type GuardrailVerdict = (typeof GUARDRAIL_VERDICTS)[number];

/**
 * A change held for the Security lead's verdict (AFK-1004, ADR 0081 as
 * amended by AFK-2863): a landing that changes a guardrail file, or a
 * session's change to its product's allow-list. One row per exact guardrail
 * diff a todo's branch brought: the verdict binds to `digest`, so a later
 * push that changes a guardrail file is held again as a row of its own.
 */
export interface GuardrailHold {
  id: string;
  productId: string;
  repoName: string;
  /** The namespace the branch is under, `s/<ref>/`, and the todo it is. */
  ref: string;
  todoId: string | null;
  /** The session that wrote the change: never its judge (AFK-2863). */
  sessionId: string | null;
  branch: string;
  landingId: string | null;
  /** What the confirming call said the landing is. */
  what: string;
  /** The guardrail diff's digest, as `guardrailDigest` takes it. */
  digest: string;
  /** The guardrail files it changes, and the landing's other files. */
  guarded: string[];
  others: string[];
  /** The guardrail files' diff, in full: the Security lead's to read, never shown to a person. */
  diff: string;
  askedAt: string;
  /** When the Security lead was last asked for its verdict; null until a wake went out. */
  judgeAskedAt: string | null;
  verdict: GuardrailVerdict | null;
  /** Why, as the Security lead gave it. */
  why: string | null;
  /** The section of the Security standard the verdict rests on. */
  rule: string | null;
  judgedAt: string | null;
  /** A widening's trust todo, carrying the Security standard amendment the change waits on. */
  wideningTrustId: string | null;
  /** When that amendment was accepted, from when the change is judged again. */
  widenedAt: string | null;
  outcome: "approved" | "declined" | "superseded" | null;
  settledAt: string | null;
  /** The person whose Decline of a widening declined it; null where the Security lead settled it. */
  settledBy: Actor | null;
  /** Settled by the Security lead's own verdict. */
  byRole: boolean;
  note: string | null;
  /** When the Do was told how it was settled. */
  toldAt: string | null;
  /** An allow-list change a session proposed (AFK-1006), written on approval; null for a landing's hold. */
  egress: EgressChange | null;
  /** A click-op platform's declaration a session proposed (AFK-11816), written on approval; null for any other hold. */
  platform: PlatformChange | null;
}

/**
 * A verdict a delivery's change set needs before it goes (AFK-9443, part 6
 * of AFK-9415's plan), in place of the user's card: from the Security lead
 * on a Delivery danger staging didn't prove, or on every change under an
 * `ask-security` line; from the ops manager on a destroy or a data store's
 * restart afk asks about. One row per judge and exact change set (`digest`):
 * a fresh evaluation of an identical change set meets the same verdict.
 */
export interface DeliveryVerdictHold {
  id: string;
  productId: string;
  target: string;
  version: string;
  /** The evaluated delivery that asked: the newest one, where an identical change set asked again. */
  deliveryId: string;
  judge: "security_lead" | "ops_manager";
  /** Of the target, the version and its change set's text (`verdictDigest`). */
  digest: string;
  /** What the judge reads, as the gate words each change. */
  lines: string[];
  /** Who asks for the delivery: `afk_promotion` for afk's own, a session's job, or null for none recorded. */
  askerJob: string | null;
  askerSessionId: string | null;
  askedAt: string;
  /** When the judge was last asked; null until a wake went out. */
  judgeAskedAt: string | null;
  verdict: GuardrailVerdict | null;
  why: string | null;
  /** The section of the standard or the policy it rests on. */
  rule: string | null;
  /** The session that gave it. */
  judgedBy: string | null;
  judgedAt: string | null;
  wideningTrustId: string | null;
  /** That trust todo's ref, kept so a read names it without reading todos. */
  wideningTrustRef: string | null;
  widenedAt: string | null;
  outcome: "approved" | "declined" | "superseded" | null;
  settledAt: string | null;
  note: string | null;
  /** When the asker was told how it was settled. */
  toldAt: string | null;
}

/** How long after a verdict settles the sweep still tells its asker (`deliveryVerdictSweep`), and a lost tell is put back for it (AFK-9711). */
export const VERDICT_RETELL_MS = 7 * 24 * 60 * 60 * 1000;

/** A verdict as a move's gate draws it (row W2 of AFK-9415's plan): asked when (or widened when), about how many changes, and a widen's trust todo. */
export interface DeliveryVerdictSeen {
  id: string;
  deliveryId: string;
  target: string;
  judge: DeliveryVerdictHold["judge"];
  askedAt: string;
  changes: number;
  verdict: DeliveryVerdictHold["verdict"];
  outcome: DeliveryVerdictHold["outcome"];
  rule: string | null;
  /** The trust todo whose amendment an open widen waits on, by ref. */
  widenRef: string | null;
}

/**
 * A credential the egress gateway puts into a request to an inspected host
 * (AFK-1000, AFK-1006): a product credential's variable, or `@claude`.
 */
export interface CredentialBinding {
  /** The request header it overwrites: `authorization`, `x-api-key`. */
  header: string;
  /**
   * The product credential's environment variable, as Settings › Credentials
   * names it; or `@claude`, the client's own Claude account's credential, as
   * the model listener injects it (an API key's raw key, a subscription's
   * `Bearer` token).
   */
  credential: string;
  /** Put before the value: `Bearer ` for a token kept bare. */
  prefix?: string;
  /** A field of a JSON or YAML credential (`users.0.user.token` in a kubeconfig), where only that is the secret. */
  field?: string;
}

/** How one host on an allow-list is reached: everything of an entry but its host and port (AFK-1006). */
export interface AllowListSpec {
  /** `tunnel`: its bytes pass unread, past a ClientHello naming its host but on 22 or 80 (AFK-13742). `inspect`: TLS ends at the gateway, for a credential or a rule. */
  mode: "tunnel" | "inspect";
  /** Inspected only: what is allowed; none means everything. A `deny` rule refuses what it matches; a `bare` one passes it with nothing put in. */
  rules?: { methods: string[]; path?: string; deny?: boolean; bare?: boolean }[];
  /** Inspected only: the credentials put in. */
  inject?: CredentialBinding[];
  /** Inspected only: connection upgrades passed through (`websocket`). */
  upgrades?: string[];
  /**
   * Inspected only: the upstream's own CA, PEM, where its certificate isn't
   * public (a Kubernetes API server's cluster CA, AFK-1933). It is that host's
   * only trust root at the gateway, and the host's name is still matched.
   */
  upstreamCa?: string;
}

/** One host on a product's allow-list, as afk's store keeps it (AFK-1006). */
export interface EgressEntryRecord extends AllowListSpec {
  productId: string;
  host: string;
  port: number;
  /** Why the product's sessions need it, as the card and Settings say it. */
  why: string;
  /** Who added it: a person's name, or the session that proposed it. */
  addedBy: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * A client's allow-list entry (AFK-11819): reached by every product of the
 * client and the client's own sessions, putting in only the client's own
 * credentials.
 */
export interface ClientEgressEntryRecord extends Omit<EgressEntryRecord, "productId"> {
  clientId: string;
}

/** A change to a product's allow-list as it waits for the Security lead's verdict (AFK-1006, AFK-2863). */
export interface EgressChange {
  action: "add" | "change" | "remove";
  /** The proposing product, whose Security lead judges it. */
  productId: string;
  /** Where the change is to its client's list rather than the product's (AFK-11819): that client. */
  clientId?: string;
  host: string;
  port: number;
  /** The entry as it would be; null for a removal. */
  entry: AllowListSpec | null;
  /** The entry as it stands; null for an addition. */
  before: AllowListSpec | null;
  why: string;
  /** Who asked: the session's ref. */
  by: string;
}

/** A host a product's research sessions keep fetching, offered for its allow-list (AFK-1006). */
export interface EgressSuggestion {
  productId: string;
  host: string;
  fetches: number;
  days: number;
  lastAt: string;
  foundAt: string;
  askedAt: string | null;
  /** The Security lead's judgement: a poor way to leak data (`safe`), or not; null until it judges. */
  verdict: "safe" | "unsafe" | null;
  why: string | null;
  judgedAt: string | null;
  dismissedAt: string | null;
  dismissedBy: string | null;
}

/**
 * A held guardrail change nothing can judge, because its product's Security
 * lead is off (AFK-2863): what its Inbox item carries. It names the change,
 * never its diff, and its one press switches the role on.
 */
export interface InboxGuardrail {
  id: string;
  productId: string;
  /** The change in words: the todo's title, or the allow-list change. */
  change: string;
}

/** A setting change waiting for a Guardrail approver other than its asker (AFK-1041). */
export interface HeldSetting {
  id: string;
  what: HeldSettingWhat;
  scope: RoleScope;
  /** For an approvals-needed number, whose. */
  group: ApproverGroup | null;
  /** The value it asks for, and the value it had when asked: a number, or "on" / "off". */
  value: string;
  was: string;
  askedAt: string;
  askedBy: Actor | null;
  askedByName: string;
  settledAt: string | null;
  outcome: "approved" | "declined" | "withdrawn" | null;
  settledBy: Actor | null;
  note: string | null;
}

/* ---------------------------------------------------------------------------
 * The Delivery lead (AFK-1189, P9 of AFK-1179's plan)
 * ------------------------------------------------------------------------- */

/**
 * What one of the Delivery lead's questions to a filer is about. `stale` asks
 * whether a todo that has sat unmoved, or that a landing or an epic touched,
 * still applies. `wait` asks the filer to set a wait where its condition is
 * only written in prose. `incident` asks whether an incident the role judged
 * no longer live should keep its mark: sent at once, outside the daily batch,
 * since a false incident jumps everything (settled with AFK-1123). `stuck`
 * asks whether the filer will move, re-date or close what holds a chain
 * nothing is moving (AFK-1537): a wait past its re-check date, or a need on
 * work that is won't-do, iced or that nothing will start.
 */
export const STALE_ASK_KINDS = ["stale", "wait", "incident", "stuck"] as const;
export type StaleAskKind = (typeof STALE_ASK_KINDS)[number];

/** How a filer answered: it still applies as written, the filer changed it, or it no longer applies and the filer closed it. */
export const STALE_ANSWERS = ["applies", "changed", "no_longer"] as const;
export type StaleAnswer = (typeof STALE_ANSWERS)[number];

/** How long a todo sits unmoved before the Delivery lead asks its filer about it: about two weeks (Decided 16). */
export const STALE_AFTER_MS = 14 * 24 * 3_600_000;

/**
 * One todo the Delivery lead asked its filer about, kept in the store so the
 * answer outlives the session that asked (settled with AFK-1123). A null
 * filer is a todo nobody filed, which the role puts to the user.
 */
export interface StaleAsk {
  id: string;
  productId: string;
  todoId: string;
  filerSessionId: string | null;
  /** The batch it went in: one per filer per day. */
  batch: string;
  kind: StaleAskKind;
  why: string;
  askedBySessionId: string | null;
  askedAt: string;
  answer: StaleAnswer | null;
  answerLine: string | null;
  answeredBySessionId: string | null;
  answeredAt: string | null;
  /** The answer came from a filer that can't write the todo, so the act its line names is the Delivery lead's (AFK-5068). */
  leadActs: boolean;
  /** When the Delivery lead said it had made that act, and which session. */
  actedAt: string | null;
  actedBySessionId: string | null;
}

/** One place in upkeep's order as the Delivery lead wrote it, with its reason. */
export interface UpkeepOrderEntry {
  todoId: string;
  ref: string;
  why: string;
  /** The Balance standard's tier and the likelihood the Delivery lead scored it at (AFK-2930); absent on orders written before. */
  tier?: number;
  likelihood?: UpkeepLikelihood;
}

/** How likely an upkeep todo is to bite (AFK-2930), most likely first: certain, often, rare, unseen. */
export type UpkeepLikelihood = "certain" | "often" | "rare" | "unseen";

/**
 * An upkeep todo's latest score (AFK-2930): the tier and likelihood the
 * Delivery lead gave it, when, and since when it has stood below upkeep's
 * floor, which the expiry sweep reads. `belowFloorSince` is null while the
 * product's accepted standard names no floor, and for a todo an open todo needs.
 */
export interface UpkeepScore {
  todoId: string;
  productId: string;
  tier: number;
  likelihood: UpkeepLikelihood;
  scoredAt: string;
  scoredBySessionId: string | null;
  belowFloorSince: string | null;
}

/** One write of upkeep's order: what the Delivery lead put first, and why. */
export interface UpkeepOrderRecord {
  id: string;
  productId: string;
  sessionId: string | null;
  entries: UpkeepOrderEntry[];
  createdAt: string;
}

/** The Delivery lead's check that an incident is still live, and why it goes first. */
export interface IncidentCheck {
  id: string;
  productId: string;
  todoId: string;
  sessionId: string | null;
  live: boolean;
  why: string;
  createdAt: string;
}

/**
 * When the Delivery lead's sweep last woke it on a product: `seenAt` is how
 * far its events have been read, `lastDailyAt` its daily run,
 * `lastEventWakeAt` its last wake on other events (at most hourly),
 * `draftedAt` its last wake to draft a balance standard.
 */
export interface DeliveryLeadState {
  productId: string;
  seenAt: string | null;
  lastDailyAt: string | null;
  lastEventWakeAt: string | null;
  draftedAt: string | null;
  /** When the platform told it to file the likelihood amendment (AFK-2930): once per product, whatever its answer. */
  likelihoodToldAt: string | null;
  /** When the one tell asking for the asked-for amendment went out (AFK-3596). */
  askedForToldAt: string | null;
}

/** What happened on a product since a time, as the Delivery lead's sweep counts it. */
export interface DeliveryLeadEvents {
  filed: number;
  incidents: number;
  landings: number;
  placed: number;
  delivered: number;
  iced: number;
}

export const INBOX_KINDS = ["ask", "question", "amendment", "stuck", "demo", "by_eye", "alert", "held", "guardrail", "limit", "reset", "proposal", "place_next", "journey", "still", "let_through", "team", "new_team"] as const;

export type InboxKind = (typeof INBOX_KINDS)[number];

/**
 * What else can lead a question's Inbox item than a stored question
 * (AFK-3532): a command, or a card to allow, by the body its pane draws. The
 * accessibility check reads a place for each.
 */
export const INBOX_LEADS = ["command", "delivery", "tool", "loose_end", "repo_guards", "issue"] as const;

export type InboxLead = (typeof INBOX_LEADS)[number];
