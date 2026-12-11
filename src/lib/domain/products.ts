/* ---------- products ---------- */

import type { Actor, RoleJob } from "./jobs";

/**
 * A product: a codebase and its unfinished intent, owned by a client.
 *
 * The row carries the ask and little else. What this product *is* beyond one
 * paragraph lives in its documents, which are canonical — what is written
 * there is always safe to believe. Unfinished intent lives in todos. The
 * remote, the run and the architecture stamp belong to a repo, because each
 * of them is a property of a codebase and a product holds more than one.
 */
export interface Product {
  id: string;
  name: string;
  /**
   * The directory name under the products root, frozen at creation and never
   * rewritten — not by a rename, not by any tool. It is what the ref used to
   * be: a readable, immutable name for a place on disk (repo-path.ts).
   */
  slug: string;
  /** The client the product belongs to ("personal" by default). */
  clientId: string;
  /**
   * Goals: what this product must become and the constraints on it,
   * markdown at any length (AFK-373). Still the `ask` column, grown rather
   * than replaced — a product session grills it into todos. On a product
   * with `rolesOn` including `product_manager` these are the user's alone:
   * `update_product` refuses a session's write to it there, and the product
   * manager proposes a change for the user to make at a sitting.
   */
  ask: string;
  /** Emoji or image URL ("" = app renders the default monogram). */
  icon: string;
  /**
   * This product's own todo prefix, overriding its client's — null when it
   * inherits, which is the normal case. See Client.todoPrefix.
   */
  todoPrefix: string | null;
  /**
   * Upkeep's share of this product's line, in percent (AFK-1184, decision 41
   * of AFK-1179's plan): of the todos the order starts, this share comes from
   * upkeep's own order, and what upkeep does not use is lent to the placed
   * rows. 25 until changed.
   */
  upkeepShare: number;
  /**
   * The dollars a day the sweep holds this product to (AFK-1187, decision
   * 21): Dos start side by side while their spend fits, and nothing new
   * starts once today's spend reaches it. Null until someone chooses one,
   * and then nothing holds it; the projection reads last week's rate instead.
   */
  paceUsdPerDay: number | null;
  /**
   * The person who owns from the start what agents file here with no person
   * behind it (AFK-13838): a todo or ask a session nobody owns files, the
   * Dos on it, and the product's own sessions no person started. Set by an
   * Admin of the product on Settings › People; null where it names nobody,
   * and then such work is unowned until the first answer takes it.
   */
  defaultOwner: Actor | null;
  /**
   * Both states are explicit acts, and both are reversible. Archiving keeps
   * the record, the docs, the todos and the whole workspace, and stops runs
   * being started; restoring is the same switch.
   */
  status: "active" | "archived";
  /**
   * Who runs it (AFK-2647, ADR 0106): true where afk does, landing into its
   * repos and keeping its todos and documents; false where another team
   * does, and afk only reads it. Set when the product is made and never
   * changed. An unmanaged product refuses everything that would make afk run
   * it (`unmanaged.ts` says what), and has at most the four roles
   * `UNMANAGED_ROLES` names.
   */
  managed: boolean;
  createdAt: string;
  /**
   * When a UX pass on this product last stamped `record_ux_pass` — null if
   * one never has. A timestamp, not a HEAD commit: a UX pass judges the
   * product's surfaces as a whole, not one repo's history.
   */
  lastUxPassAt: string | null;
  /**
   * When a codebase pass on this product last stamped
   * `record_architecture_pass` — null if one never has. Product-level, not
   * per-repo like `ProductRepo.lastArchPassCommit`: a pass looks at the
   * whole product in one act, and the schedule that replaces the commit
   * nudge on a role product needs a single "when", not one SHA per repo
   * (AFK-341).
   */
  lastArchPassAt: string | null;
  /**
   * The codebase pass's schedule (AFK-341): whole days between passes,
   * read by the pass-schedule sweep on a product with `tech_lead` on. Null —
   * every product's state until set — means never scheduled by itself; Run
   * now still always works regardless.
   */
  archPassIntervalDays: number | null;
  /**
   * The codebase pass's schedule in commits (AFK-2561): due once the
   * commits since its last stamp (`commitsSinceArchPass`) reach this, even
   * before its days have passed. Null means commits never make it due. Only
   * the codebase pass has one: a UX or security pass is stamped with a
   * time, and most commits touch no screen.
   */
  archPassIntervalCommits: number | null;
  /** The UX pass's schedule (AFK-341) — `archPassIntervalDays`'s sibling, read on a product with `ux_manager` on. */
  uxPassIntervalDays: number | null;
  /** When a security pass last stamped `record_security_pass` (AFK-992) — null if one never has. */
  lastSecurityPassAt: string | null;
  /** The security pass's schedule (AFK-992) — read on a product with `security_lead` on, and never tied to a demo. */
  securityPassIntervalDays: number | null;
  /** When an operations pass last stamped `record_operations_pass` (AFK-2878) — null if one never has. */
  lastOperationsPassAt: string | null;
  /**
   * The serving places that stamp judged: the accepted Ops policy's `serves:`
   * places at the call. A place the policy names that isn't here makes the
   * pass due at once. Empty before the first stamp.
   */
  lastOperationsPassPlaces: string[];
  /** The operations pass's schedule (AFK-2878): 28 days on every product unless changed, read only while the policy names a serving place. */
  operationsPassIntervalDays: number | null;
  /**
   * The demo cadence's schedule and last wake (AFK-340), retired with the
   * recurring sitting (AFK-1955): always null, and nothing reads them. Kept
   * on the answer so a tab still running the release before, which tests
   * `demoCadenceIntervalDays !== null` and formats the next demo from the
   * hour, reads a product with no cadence rather than throwing.
   */
  demoCadenceIntervalDays: null;
  demoCadenceHour: null;
  lastDemoWakeAt: null;
  /* Derived: */
  /**
   * The container directory holding this product's repos — a pure function of
   * the slug, never stored (repo-path.ts). Not a checkout: the repos are.
   */
  workspacePath: string;
  /**
   * This product's repos, in the order they were added. A product is a
   * container of them at every count, including one: a codebase whose layers
   * are split across an API and a UI is one product with two repos, not two
   * products.
   */
  repos: ProductRepo[];
  /**
   * The repos retired from this product (AFK-147), in the order they were
   * added — kept, and restorable, but out of everything that works on the
   * product. They are a list of their own rather than a flag on `repos`, so
   * the briefing, the fan-out, the staleness meter, the push readout and every
   * other reader of `repos` leaves them out without having to remember to.
   */
  archivedRepos: ProductRepo[];
  /**
   * Whether there is anywhere to work yet — true once at least one repo holds
   * a checkout. A product with rows but no directories is a declaration, not
   * a workspace.
   */
  workspaceReady: boolean;
  /**
   * Which standing roles (AFK-335, AFK-336) are switched on for this product
   * — one row per role in `product_roles`, presence meaning on. Empty is the
   * ordinary state of every product until someone turns one on, and leaves
   * the product exactly as it was before roles existed: nothing wakes one,
   * routes a question to one, or offers to start one.
   */
  rolesOn: RoleJob[];
}

/**
 * A repo's pull-request mode (AFK-10411, AFK-10372's plan): when afk merges
 * and how (`rebase`, `squash` or `merge`, AFK-10416). `checks` merges once GitHub says it may and every
 * check that reported on the latest push has passed; `rules` as soon as
 * GitHub's rules allow, whatever checks they don't require; `auto` turns on
 * GitHub's auto-merge (AFK-10417). Where main needs a merge queue, afk
 * enqueues the pull request at the moment its rule would merge it.
 */
export interface PullRequestMode {
  merge: PullRequestMerge;
  method: PullRequestMethod;
}

/** How afk merges a pull request, the values `PullRequestMode.method` takes (AFK-10416): GitHub's three merge methods. */
export const PULL_REQUEST_METHODS = ["rebase", "squash", "merge"] as const;
export type PullRequestMethod = (typeof PULL_REQUEST_METHODS)[number];

/** When afk merges a pull request, the values `PullRequestMode.merge` takes. */
export const PULL_REQUEST_MERGES = ["checks", "rules", "auto"] as const;
export type PullRequestMerge = (typeof PULL_REQUEST_MERGES)[number];

/**
 * One repo of a product: a git checkout inside the product's workspace
 * container, named for the layer it is (`api`, `ui`, `infra`).
 *
 * A repo says nothing here about what it runs: a product's environments are
 * declared in one of its repos' `.afk/environment.yaml` (AFK-637).
 */
export interface ProductRepo {
  id: string;
  productId: string;
  /** Its directory inside the container, and how tools address it. Unique per product. */
  name: string;
  /**
   * The forge remote, or null for a repo that has not grown legs yet. The
   * checkout does not move when this is set; the remote is just a remote.
   */
  remoteUrl: string | null;
  /**
   * Whether a session pushes what it fast-forwards into main. True — the
   * default, and what every repo did before there was a choice — and a Do
   * session commits, merges and pushes. False and it stops at the merge: main
   * carries the work, the run serves it, and it sits unpushed until a human
   * has looked at it and pressed Push.
   */
  autoPush: boolean;
  /**
   * Whether a session lands this repo through afk's lander (AFK-648, ADR
   * 0059): it pushes its branch to afk's remote and calls `land`, and the
   * lander rebases, runs `.afk/checks.yaml`, fast-forwards and pushes. Every
   * repo lands direct to main (AFK-742): there is no pull-request route. Off,
   * sessions land by hand, pushing as `autoPush` says. A repo moves onto it once
   * its product's Ops policy names `land`.
   */
  lander: boolean;
  /**
   * Whether this repo's `.devcontainer/devcontainer.json` is its product's
   * toolchain (AFK-641): the image a session's pod runs in, built from the
   * file at main whenever its inputs change, with the Compose services it
   * names running beside the session. One repo per product, at most; a
   * product with none runs in afk's default image.
   */
  toolchain: boolean;
  /**
   * Whether a landing here is certified to DCO 1.1 by the work's owner
   * (AFK-1042): a repo whose work is offered to a public upstream. Off by
   * default, and on no repo of Dev Squad's own line. On, `land` puts
   * *Certify DCO 1.1 for this contribution* to the owner once per todo, and
   * their recorded yes is each landed commit's `Signed-off-by`.
   */
  dco: boolean;
  /**
   * Whether the repo's code reaches people outside its client, published or
   * installed by other organisations, so what each landing on it adds does
   * too (AFK-1050). On,
   * the lander refuses a landing that adds another client's name, product,
   * repo, ref prefix or GitHub owner, read from the store at landing, or
   * that gitleaks finds a secret in (`src/lib/public-guard.ts`). Off by
   * default; set with `update_repo`, and no screen shows it.
   */
  public: boolean;
  /**
   * The line's own branch on the git of record, or null: off, the default,
   * and what afk recommends (AFK-1060, ADR 0093). Set, afk's App pushes
   * afk's main to this branch instead of main, and main moves only by a
   * release pull request a person approves under the installation's own
   * ruleset (`src/lib/releases.ts`). `land` is unchanged, and a delivery
   * takes only a commit that has reached the record's main. Only for a repo
   * the App lands; set with `update_repo`, and no screen shows it.
   */
  releaseBranch: string | null;
  /**
   * The branch on the git of record that afk pushes its main to in place of
   * main, or null: off, the default (AFK-10294). Set, every push of afk's
   * main to the record goes there, on every route (afk's App, a client's git
   * connection, the checkout's own remote), creating it where it is missing,
   * and nothing afk does writes the record's main; the stray-write guard
   * reads this branch in place of main. Deliveries are unchanged. Never set
   * beside a release branch; set with `update_repo`, and no screen shows it.
   */
  pushBranch: string | null;
  /**
   * How the repo lands through pull requests on the client's own GitHub, or
   * null: off, the default (AFK-10411). Set, each landing passes every gate
   * of the lander, then afk pushes it to GitHub as `s/<ref>/<branch>` and
   * opens a pull request into main, which afk merges by `method` under
   * `merge`'s rule, and nothing afk does pushes main there. Never on afk's
   * own product, nor beside a push branch or a release branch; set with
   * `update_repo`'s pull_requests, on an Admin's Accept.
   */
  pullRequests: PullRequestMode | null;
  /** HEAD at the last codebase pass (/improve-codebase-architecture); null = never. */
  lastArchPassCommit: string | null;
  createdAt: string;
  /**
   * When the repo was retired from its product, or null while it is in use
   * (AFK-147). Archived, never deleted: the row, its remote, its runs'
   * declarations and whatever checkout is on disk all stay, and restoring
   * sets this back to null. Which list of the product a repo is in —
   * `repos` or `archivedRepos` — is this field and nothing else.
   */
  archivedAt: string | null;
  /* Derived: */
  /** Absolute path of the checkout — a pure function of slug and name, never stored. */
  localPath: string;
  /** Whether localPath actually holds a checkout yet. Derived at read time. */
  cloned: boolean;
}

/**
 * A commit on main on GitHub that afk didn't land (AFK-10413), as the
 * record of them holds it for a repo landing through pull requests: afk's
 * main took it by following main there, and nothing counts it as afk's.
 */
export interface NotLandedCommit {
  sha: string;
  /** The commit's author, `name <email>`. */
  author: string;
  /** Its committer time, as git has it. */
  committedAt: string;
  subject: string;
}

/** A repo's commits afk didn't land in a window: how many, and the newest few (the Overview chip's popover, AFK-10413). */
export interface NotLandedCommits {
  count: number;
  newest: NotLandedCommit[];
}

/**
 * Whether a product's repos have been pushed up, in the phrase the indexes
 * show beside it. Read across the repos: a product with its API pushed and
 * its UI still local is not partway to anything, and the middle phrase exists
 * so that state is visible rather than rounded to whichever end is nearer.
 */
export function remoteState(repos: ProductRepo[]): string {
  const pushed = repos.filter((r) => r.remoteUrl).length;
  if (pushed === 0) return "local-only";
  return pushed === repos.length ? "pushed up" : `${pushed}/${repos.length} pushed up`;
}

/**
 * A product as an index shows it: the owning client denormalised for display
 * (a product's own row carries no name for it), plus the two counts that say
 * whether there is anything in it — open todos, and documents.
 */
export interface ProductWithContext extends Product {
  clientName: string;
  openTodos: number;
  docCount: number;
}

/**
 * A product as a name (AFK-721): what a caller needing only to name one —
 * a need's chip, an exploration's band, a filter row — reads instead of the
 * whole product.
 */
export interface ProductName {
  id: string;
  name: string;
  /** What `/p/<slug>/…` names it by (AFK-829). */
  slug: string;
  clientId: string;
  status: Product["status"];
  /** False on a product afk doesn't manage (AFK-2647); absent on one it does. */
  managed?: false;
}

/** A product named, with its documents counted: a sibling as a briefing lists it (AFK-728). */
export interface ProductDocCount extends ProductName {
  docCount: number;
}

/** A product as `list_products` lists it, with nothing it does not say (AFK-728). */
export interface ProductBrief extends ProductDocCount {
  clientName: string;
  todoPrefix: string | null;
}

/**
 * A product's todos counted as its briefing says them, by aggregate rather
 * than by reading every row (AFK-728). `open` leaves the scheduled out, and
 * `iced`, `held` and `startable` are parts of it: `held` is open, neither
 * scheduled nor iced, with a need not done; `startable` is the same with
 * none, and no hold.
 */
export interface TodoCounts {
  open: number;
  scheduled: number;
  closed: number;
  iced: number;
  held: number;
  startable: number;
}

/**
 * A product as the landing page draws it: the store's row plus the live
 * fact only the server can answer, who is working on it, which rides the
 * request rather than the table.
 */
export interface ProductIndexRow extends ProductWithContext {
  /** How many sessions are live on this product right now, todo sessions included. */
  liveSessions: number;
}

/**
 * What the index says is wrong with a product, or null when nothing is — the
 * one peach badge a row may carry. Ordered by how much it blocks work.
 *
 * Deliberately not the architecture meter: that is peach on a healthy,
 * actively-worked product, so a badge for it would sit on nearly every row
 * and stop meaning anything.
 */
export function productAlarm(p: ProductIndexRow): string | null {
  if (p.repos.length === 0) return "no repos yet";
  // An unmanaged product's repos are mirrors, with no checkout to clone (AFK-2651).
  const uncloned = p.managed === false ? 0 : p.repos.filter((r) => !r.cloned).length;
  if (uncloned > 0) {
    return `${uncloned} repo${uncloned === 1 ? "" : "s"} not cloned`;
  }
  return null;
}

