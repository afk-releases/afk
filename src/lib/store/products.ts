import type { PgDb } from "./connection";
import { byKeyOf, ownerKeyOf, peopleMatch, peopleWhere } from "../todo-people";
import { TODO_TEXT } from "./prose";
import { BY_SET, byParam } from "./todo-history";
import { explorationSql } from "./sessions";
import { newestFiledSql, oldestFiledSql } from "../filing-order";
import { liveConditionSql } from "../live-condition";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { onHub } from "../hub";
import {
  productRepoPath,
  productSlug,
  PRODUCT_SLUG_MAX,
  productWorkspacePath,
  repoDirName,
} from "../repo-path";
import { mentionsRef, normalizeRef, normalizeTodoPrefix } from "../refs";
import { type DueRest } from "../domain/activity";
import { type TodoPrefix } from "../domain/clients";
import { type Actor, type OwnerIf, ownerFrom, ROLE_JOBS, ROLE_LABEL, type RoleJob } from "../domain/jobs";
import { type Product, type ProductRepo, type ProductName, type ProductDocCount, type ProductBrief, type TodoCounts, type ProductWithContext, type PullRequestMode, type PullRequestMerge, type PullRequestMethod } from "../domain/products";
import { isRoleJob, OPERATIONS_PASS_DAYS } from "../domain/sessions";
import { type NeedAdder, type TodoActor, type TodoPeople, type Todo, type ListedTodo, type ClosedTodoFilter, type ClosedTodoCursor, type ClosedTodoCounts, TODO_KINDS, toTodoKind, toTodoSize, type TodoKindAnswer, type TodoCreator, type TodoFiledBy, type TodoFilingPart, type TodoKind, type TodoOutcome, type TodoSearchHit, type AskCheck, type AskOutput, type AskStep, type AskTick, type AskTicksRewrite, type AskHandBackBy, type AskWorking, type TodoHold, type LinkedIssue, type TodoWait, type TodoAwait, type TodoWaitState, type RestPurpose, type WaitReading, RETIRED_WAIT_EVENTS } from "../domain/todos";
import type { ClickOp, ClickOpApproval, StoredClickOp } from "../domain/click-ops";
import { PERSONAL_CLIENT_ID } from "./clients";
import { teamForNewProduct } from "./teams";
import { likeContains } from "./connection";
import type { Identity } from "./identity";
import { loopsBack } from "./loops";
import { adderOf, adderOfActor, seenRefusal } from "./needs";
import { owesAnswersSql } from "./deferred-questions";
import type { Sees } from "../loop-sight";
import { refuseUnmanaged, roleFitsUnmanaged, UNMANAGED_ROLES, UnmanagedRefused } from "../unmanaged";
import { AskTickRefused, fieldsOf, outputMark, outputNames, readStepAnswers, standingTicks, stepsOf, ticksAfterRewrite } from "../domain/ask-ticks";
import { redactText, type Rules } from "../redaction";

/** Whose a filing makes the todo (AFK-1040): the owner it names, else a hand filing's filer, else nobody. */
export function ownerOfFiling(filedBy: TodoFiledBy): Actor | null {
  if (filedBy.owner !== undefined) return filedBy.owner;
  return filedBy.creator === "human" ? (filedBy.person ?? null) : null;
}

/** A todo row's person columns as {@link TodoPeople} (AFK-1036). */
export function peopleOfTodoRow(r: Record<string, string | null>): TodoPeople {
  const actor = (key: string): Actor | null => {
    const id = r[`${key}_person_id`];
    return id ? { id, name: r[`${key}_person_name`] ?? "" } : null;
  };
  return { creator: actor("creator"), closedBy: actor("closed_by"), handedBackBy: actor("handed_back_by") };
}

interface ProductRow {
  id: string;
  name: string;
  slug: string;
  client_id: string;
  ask: string;
  icon: string;
  todo_prefix: string | null;
  status: "active" | "archived";
  managed: boolean;
  created_at: string;
  creator_session_id: string | null;
  last_ux_pass_at: string | null;
  upkeep_share: number;
  pace_usd_per_day: number | null;
  default_owner_person_id?: string | null;
  default_owner_person_name?: string | null;
  last_arch_pass_at: string | null;
  arch_pass_interval_days: number | null;
  arch_pass_interval_commits: number | null;
  ux_pass_interval_days: number | null;
  last_security_pass_at: string | null;
  security_pass_interval_days: number | null;
  last_operations_pass_at: string | null;
  last_operations_pass_places: string | null;
  operations_pass_interval_days: number | null;
}

/** The merges and methods a stored mode may name: every one, by the type, while this module imports the model's types alone (the mac suite's reach). */
const MERGES = { checks: true, rules: true, auto: true } satisfies Record<PullRequestMerge, true>;
const METHODS = { rebase: true, squash: true, merge: true } satisfies Record<PullRequestMethod, true>;

/** A stored pull-request mode, or null where it is off or reads as no mode this build knows. */
export function pullRequestModeOf(text: string | null | undefined): PullRequestMode | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Partial<PullRequestMode> | null;
    return v && typeof v.merge === "string" && Object.hasOwn(MERGES, v.merge) && typeof v.method === "string" && Object.hasOwn(METHODS, v.method) ? { merge: v.merge, method: v.method } : null;
  } catch {
    return null;
  }
}

/**
 * A hold refused on a repo that lands through pull requests (AFK-10411's
 * Verify, F1): the merge on GitHub is the write a hold would stop, so the
 * two are never set together. This store refuses a write that would leave
 * a repo both, whatever read it before, and the tool and the route refuse
 * sooner in the same words (kept here, beside the parse, so the domain
 * module stays out of what the Mac agent's suite loads).
 */
export function heldBesidePullRequestsWords(repo: string): string {
  return `${repo} lands through pull requests on GitHub, and afk merges each into main there, so its push can't be held: land it straight onto main again (pull_requests off) first.`;
}

interface ProductRepoRow {
  id: string;
  product_id: string;
  name: string;
  remote_url: string | null;
  requires_pr: number;
  auto_push: number;
  lander: number;
  toolchain: number;
  dco: number;
  public: number;
  release_branch: string | null;
  push_branch: string | null;
  pull_requests: string | null;
  last_arch_pass_commit: string | null;
  created_at: string;
  archived_at: string | null;
}

interface TodoRow {
  id: string;
  ref: string;
  product_id: string;
  title: string;
  body: string;
  state: "open" | "closed";
  outcome: TodoOutcome | null;
  creator: TodoCreator | null;
  creator_session_id: string | null;
  creator_part: TodoFilingPart | null;
  /** Raw, read through `toTodoKind`. */
  kind: string | null;
  size: string | null;
  lands_code: boolean | null;
  kind_at: string | null;
  kind_reason: string | null;
  kind_model: string | null;
  /** A `WaitReading`'s JSON (AFK-3166), NULL until read. */
  wait_reading: string | null;
  wait_read_at: string | null;
  wait_read_model: string | null;
  created_at: string;
  updated_at: string;
  /** NULL for never ranked; the surface reads that as ''. */
  ranked_at: string | null;
  closed_at: string | null;
  on_activity_at: string | null;
  rest_at: string | null;
  rest_why: string | null;
  /** 'verifying' is the release before migration 99's word for 'proving', which it still writes (AFK-2170). */
  rest_for: RestPurpose | "verifying" | null;
  wait_on: string | null;
  wait_met_at: string | null;
  park_surfaced_at: string | null;
  surfaces_on: string | null;
  awaits: string | null;
  await_set_at: string | null;
  await_recheck_on: string | null;
  await_lifted_at: string | null;
  await_lifted: string | null;
  iced_at: string | null;
  stopped_at: string | null;
  stopped_by_person_id: string | null;
  stopped_by_person_name: string | null;
  upkeep_position: number | null;
  incident: string | null;
  incident_at: string | null;
  milestone_at: string | null;
  epic_id: string | null;
  acceptance: string | null;
  hold: TodoHold | null;
  hold_action: string | null;
  hold_check: string | null;
  issue: string | null;
  ask_wall: AskWorking["wall"] | null;
  ask_platform: string | null;
  ask_why: string | null;
  ask_tried: string | null;
  ask_steps: string | null;
  ask_due: string | null;
  handed_back_at: string | null;
  handed_back_by: AskHandBackBy | null;
  sent_back_at: string | null;
  sent_back_reason: string | null;
  sent_back_step: number | null;
  sent_back_by: string | null;
  ask_raised_at: string | null;
  ask_ticks: string | null;
  ask_ticks_rewrite: string | null;
  click_op: string | null;
  readiness_checked_at: string | null;
  readiness_asked_at: string | null;
  readiness_woken_at: string | null;
  start_failed_at: string | null;
  start_failed_why: string | null;
  start_failures: number;
  owner_person_id: string | null;
  owner_person_name: string | null;
  account_id: string | null;
  /** Only a whole todo's read selects it (AFK-8575); a list row leaves it out. */
  account_model?: string | null;
  creator_person_id: string | null;
  creator_person_name: string | null;
}

/**
 * Every column a todo's list row reads (AFK-724): all of `TodoRow` but
 * `body` and `acceptance`, which grow with what was written and which no
 * list shows. `list-reads.test.ts` holds a row to the whole todo.
 */
/** The places an operations pass stamped, stored as a JSON array; none before its first stamp, or where the text isn't one. */
function placesOf(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/**
 * A click op's hash (AFK-10219): its column, with the ask's steps and check,
 * as they stand, less the approval. Approve's route compares the one the
 * pane drew with it, and the approval gate is keyed on it, so any change to
 * what a person would approve refuses an Approve given to what came before.
 */
export function clickOpHash(clickOp: Omit<StoredClickOp, "approved">, steps: string | null, check: string | null): string {
  const { approved: _approved, ...rest } = clickOp as StoredClickOp;
  void _approved;
  return createHash("sha256").update(JSON.stringify([rest, steps, check])).digest("hex").slice(0, 16);
}

/** A row's click op, with its hash, or null where it carries none. */
function clickOpOf(r: Pick<TodoRow, "click_op" | "ask_steps" | "hold_check">): ClickOp | null {
  if (r.click_op === null) return null;
  const stored = JSON.parse(r.click_op) as StoredClickOp;
  return { ...stored, settings: stored.settings ?? null, approved: stored.approved ?? null, hash: clickOpHash(stored, r.ask_steps, r.hold_check) };
}

export const TODO_LIST_COLUMNS = [
  "id", "ref", "product_id", "title", "state", "outcome", "creator",
  "creator_session_id", "creator_part", "kind", "size", "lands_code", "kind_at", "kind_reason", "kind_model",
  "wait_reading", "wait_read_at", "wait_read_model",
  "created_at", "updated_at", "ranked_at", "closed_at", "on_activity_at", "rest_at",
  "rest_why", "rest_for", "wait_on", "wait_met_at", "park_surfaced_at", "surfaces_on",
  "awaits", "await_set_at", "await_recheck_on", "await_lifted_at", "await_lifted",
  "iced_at", "stopped_at", "stopped_by_person_id", "stopped_by_person_name", "upkeep_position", "incident", "incident_at", "milestone_at", "account_id", "epic_id", "hold", "hold_action", "hold_check", "issue", "ask_wall",
  "ask_platform", "ask_why", "ask_tried", "ask_steps", "ask_due", "handed_back_at",
  "handed_back_by", "sent_back_at", "sent_back_step", "sent_back_by", "ask_raised_at", "ask_ticks", "ask_ticks_rewrite", "click_op", "readiness_checked_at", "readiness_asked_at", "readiness_woken_at",
  "start_failed_at", "start_failed_why", "start_failures", "owner_person_id", "owner_person_name", "creator_person_id", "creator_person_name",
] as const;

const LISTED = TODO_LIST_COLUMNS.join(", ");

/** What a rewrite reads of an ask before it writes: its steps, ticks and line, and whether it is sent back, by whom (AFK-10869). */
type RewriteRead = Pick<TodoRow, "ask_steps" | "hold_action" | "ask_ticks" | "ask_ticks_rewrite" | "state" | "sent_back_at" | "sent_back_by" | "ask_raised_at">;

/** A JSON column read back, or null where it is null. */
function parsedOrNull<T>(text: string | null): T | null {
  return text === null ? null : (JSON.parse(text) as T);
}
/** The store's two filing orders (`filing-order.ts`, AFK-2910). */
const OLDEST_FILED = oldestFiledSql();
const T_OLDEST_FILED = oldestFiledSql("t");
const NEWEST_FILED = newestFiledSql();
const T_LISTED = TODO_LIST_COLUMNS.map((c) => `t.${c}`).join(", ");
/** A todo's live condition over the row aliased `t` (AFK-2611). */
const LIVE_T = liveConditionSql("t");

/** The page size a caller gets when it names none. */
const CLOSED_PAGE = 50;

/** What searchTodos matches on — kept in step with what it snippets, and on its trigram index (AFK-784). */
const HAYSTACK = TODO_TEXT;

const SNIPPET_RADIUS = 60;

/**
 * `ranked_at`'s write: a human placed this todo, or it came back to the
 * backlog (AFK-220, ADR 0027). Spliced into the UPDATE of each write that
 * means that, so the stamp and the act are one statement.
 */
const RANKED_NOW = "ranked_at = statement_timestamp()";
/**
 * A parked Do's whole wait, cleared as one (AFK-407, AFK-472): the clock,
 * the event, its why, a met stamp, and the once-per-park surfacing.
 */
const NO_WAIT =
  "rest_at = NULL, rest_why = NULL, rest_for = NULL, wait_on = NULL, wait_met_at = NULL, park_surfaced_at = NULL";
/**
 * A Do's own landing or Verify wait not yet ended (AFK-12863): unstamped, or
 * stamped only for answers owed (`markAnswersDue`), since its end always
 * writes the outcome with the stamp. Read on `todos` as the UPDATE names it.
 */
const OWN_END_UNMET = "(wait_met_at IS NULL OR wait_on->>'outcome' IS NULL)";
/**
 * A Start by hand on a todo that waits (AFK-1180): the wait comes off with
 * it, as a schedule does, and the todo page says it was started past it.
 */
const STARTED_PAST_AWAIT =
  "await_lifted_at = CASE WHEN awaits IS NULL THEN await_lifted_at ELSE statement_timestamp() END, " +
  "await_lifted = CASE WHEN awaits IS NULL THEN await_lifted ELSE 'Started by hand before its wait lifted.' END, awaits = NULL";
/**
 * A failed start's record and its backoff, cleared as one (AFK-548): a Do
 * that comes up, a human's Ready or a human's Start each change the facts
 * the backoff was counting.
 */
const NO_START_FAILURE = "start_failed_at = NULL, start_failed_why = NULL, start_failures = 0";
/**
 * `body` with a paragraph appended, in the UPDATE itself (AFK-654): the body
 * as it is at the write, trimmed at its end as `trimEnd` does, then a blank
 * line and the text — or the text alone on an empty body. Two parameters,
 * both the text. A body read first and written back whole loses an edit
 * made between the two.
 */
const BODY_TRIMMED = "rtrim(body, ' ' || chr(9) || chr(10) || chr(13))";
const BODY_APPENDED = `CASE WHEN ${BODY_TRIMMED} = '' THEN ?::text ELSE ${BODY_TRIMMED} || chr(10) || chr(10) || ?::text END`;
/**
 * A schedule's condition at its write (AFK-654): nobody has pressed Start
 * since the caller looked — `on_activity_at` is what it read, or gone —
 * and no Do is resting or waiting on the todo. One parameter, the stamp read.
 */
const UNSTARTED_AS_READ =
  "AND (on_activity_at IS NOT DISTINCT FROM ?::timestamptz OR on_activity_at IS NULL) AND rest_at IS NULL AND wait_on IS NULL";

/**
 * A todo named by either identity, in the WHERE of the write itself
 * (AFK-727): two parameters, `byKey(idOrRef)`. Resolving a ref to its id
 * first was a round trip of its own on every write.
 */
const BY_KEY = "(id = ?::text OR ref = ?::text)";
function byKey(idOrRef: string): [string, string] {
  return [idOrRef, normalizeRef(idOrRef)];
}
/** Todos named by either identity, many at once (AFK-727): two parameters, `inKeys(keys)`. */
const IN_KEYS =
  "(id IN (SELECT json_array_elements_text(?::json)) OR ref IN (SELECT json_array_elements_text(?::json)))";
function inKeys(keys: string[]): [string, string] {
  return [JSON.stringify(keys), JSON.stringify(keys.map(normalizeRef))];
}
/**
 * Where a readiness deferral `d` still holds (AFK-1677): what it waits on,
 * `u`, is open and still one of `<todo>`'s needs. Cut the edge, or close the
 * need either way, and the todo is checked again.
 */
const DEFERRAL_HOLDS_ON = (todo: string) =>
  `u.state = 'open' AND EXISTS (SELECT 1 FROM todo_needs n WHERE n.todo_id = ${todo}.id AND n.needs_todo_id = d.until_todo_id)`;
const DEFERRAL_HOLDS = `t.state = 'open' AND t.readiness_checked_at IS NULL AND ${DEFERRAL_HOLDS_ON("t")}`;

/** The refusal when a todo was started between a caller's check and its write (AFK-654). */
function startedMeanwhile(ref: string, act: "scheduled" | "iced"): string {
  return `${ref} was started, or its Do began a wait, while it was being ${act} — nothing was written; a todo somebody is on is not ${act}`;
}

/**
 * One line of context around the earliest matching term, «marked» the way
 * search_docs marks its FTS snippet so both searches read the same.
 */
function snippet(haystack: string, terms: string[]): string {
  const text = haystack.replace(/\s+/g, " ").trim();
  const lower = text.toLowerCase();
  let at = -1;
  let hit = "";
  for (const term of terms) {
    const i = lower.indexOf(term.toLowerCase());
    if (i >= 0 && (at < 0 || i < at)) [at, hit] = [i, text.slice(i, i + term.length)];
  }
  if (at < 0) return text.slice(0, SNIPPET_RADIUS * 2);
  const start = Math.max(0, at - SNIPPET_RADIUS);
  const end = Math.min(text.length, at + hit.length + SNIPPET_RADIUS);
  return [
    start > 0 ? "… " : "",
    text.slice(start, at),
    `«${hit}»`,
    text.slice(at + hit.length, end),
    end < text.length ? " …" : "",
  ].join("");
}

/** Is a repo checked out at this local path: does `<path>/.git` exist. */
export const defaultRepoStat = (localPath: string) => existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ localPath, ".git"));

export function makeProducts(
  db: PgDb,
  identity: Identity,
  repoStat: (localPath: string) => boolean,
) {
  const { seedRefCounter, nextRefNumber, lookup } = identity;

  function toProductRepo(r: ProductRepoRow, slug: string): ProductRepo {
    const localPath = productRepoPath(slug, r.name);
    return {
      id: r.id,
      productId: r.product_id,
      name: r.name,
      remoteUrl: r.remote_url,
      autoPush: r.auto_push === 1,
      lander: r.lander === 1,
      toolchain: r.toolchain === 1,
      dco: r.dco === 1,
      public: r.public === 1,
      releaseBranch: r.release_branch ?? null,
      pushBranch: r.push_branch ?? null,
      pullRequests: pullRequestModeOf(r.pull_requests),
      lastArchPassCommit: r.last_arch_pass_commit,
      createdAt: r.created_at,
      archivedAt: r.archived_at,
      localPath,
      cloned: repoStat(localPath),
    };
  }

  /**
   * A product row with its repos and enabled roles aggregated beside it
   * (AFK-721): `FROM products p` read through this is one statement however
   * many products it returns, where reading the child tables after it made a
   * product several. A product cannot be read without them (they carry its
   * remotes and its staleness stamps). `product_runs`, the runs a Mac's afk
   * started on the host, is read no longer (AFK-2282).
   */
  const WITH_CHILDREN = `p.*,
    (SELECT json_agg(r ORDER BY r.created_at, r.rowid) FROM product_repos r WHERE r.product_id = p.id) AS repos_json,
    (SELECT json_agg(o.role ORDER BY o.enabled_at, o.rowid) FROM product_roles o WHERE o.product_id = p.id) AS roles_json`;

  type JoinedRow = ProductRow & { repos_json: string | null; roles_json: string | null };

  /**
   * A time out of `json_agg`, in the shape every other read gives one: JSON
   * writes a `timestamptz` with an offset, where the shim gives ISO with `Z`.
   */
  const iso = (at: string | null): string | null => (at === null ? null : new Date(at).toISOString());

  /**
   * A joined row as its product. A role the store no longer recognises (a
   * row from a future version) is dropped rather than handed to a
   * `Record<RoleJob, …>` that cannot hold it.
   */
  function fromJoined(r: JoinedRow): Product {
    const repos = ((r.repos_json ? JSON.parse(r.repos_json) : []) as ProductRepoRow[]).map((repo) =>
      toProductRepo({ ...repo, created_at: iso(repo.created_at)!, archived_at: iso(repo.archived_at) }, r.slug),
    );
    const roles = ((r.roles_json ? JSON.parse(r.roles_json) : []) as string[]).filter(isRoleJob);
    return toProduct(r, repos, roles);
  }

  /**
   * The workspace path is derived from the slug on every read — never stored,
   * never assigned (repo-path.ts). The slug is frozen at creation, so the path
   * is as stable as a URL-derived one and, unlike an id-derived one, is
   * something you can type. It names a *container*: the checkouts are the
   * repos inside it, which is why readiness asks whether any of them exists
   * rather than whether the container does.
   */
  function toProduct(
    r: ProductRow,
    repos: ProductRepo[],
    rolesOn: RoleJob[],
  ): Product {
    return {
      id: r.id,
      name: r.name,
      slug: r.slug,
      clientId: r.client_id,
      ask: r.ask,
      icon: r.icon,
      todoPrefix: r.todo_prefix,
      upkeepShare: Number(r.upkeep_share),
      paceUsdPerDay: r.pace_usd_per_day === null || r.pace_usd_per_day === undefined ? null : Number(r.pace_usd_per_day),
      defaultOwner: r.default_owner_person_id ? { id: r.default_owner_person_id, name: r.default_owner_person_name ?? "" } : null,
      status: r.status,
      managed: r.managed !== false,
      createdAt: r.created_at,
      lastUxPassAt: r.last_ux_pass_at,
      lastArchPassAt: r.last_arch_pass_at,
      archPassIntervalDays: r.arch_pass_interval_days,
      archPassIntervalCommits: r.arch_pass_interval_commits ?? null,
      uxPassIntervalDays: r.ux_pass_interval_days,
      lastSecurityPassAt: r.last_security_pass_at,
      securityPassIntervalDays: r.security_pass_interval_days,
      lastOperationsPassAt: r.last_operations_pass_at ?? null,
      lastOperationsPassPlaces: placesOf(r.last_operations_pass_places),
      // Undefined only on a row read before the column's step ran: the step's own default.
      operationsPassIntervalDays: r.operations_pass_interval_days === undefined ? OPERATIONS_PASS_DAYS : r.operations_pass_interval_days,
      // Retired (AFK-1955): null for the release before's tabs, never read.
      demoCadenceIntervalDays: null,
      demoCadenceHour: null,
      lastDemoWakeAt: null,
      workspacePath: productWorkspacePath(r.slug),
      rolesOn,
      ...splitArchived(repos),
    };
  }

  /**
   * A product's repos, divided at read time into what is in use and what was
   * archived (AFK-147). Done here, once, so that `repos` means "in use" to
   * every reader without any of them having to filter — the
   * briefing, the fan-out, the meter and the push readout all predate
   * archiving and are right about it for free.
   *
   * Readiness asks only of repos in use: a product whose one working repo has
   * no checkout is not made workable by a retired one that has.
   */
  function splitArchived(all: ProductRepo[]): Pick<Product, "repos" | "archivedRepos" | "workspaceReady"> {
    const repos = all.filter((repo) => repo.archivedAt === null);
    const archivedRepos = all.filter((repo) => repo.archivedAt !== null);
    return {
      repos,
      archivedRepos,
      workspaceReady: repos.some((repo) => repo.cloned),
    };
  }

  async function getProduct(id: string): Promise<Product | null> {
    return db.cached(["products", "product_repos", "product_roles"], `product:${id}`, async () => {
      const row = (await db.prepare(`SELECT ${WITH_CHILDREN} FROM products p WHERE p.id = ?`).get(id)) as
        | JoinedRow
        | undefined;
      return row ? fromJoined(row) : null;
    });
  }

  /** These products by id, in one statement (AFK-721). An id with no product is absent. */
  async function productsByIds(ids: string[]): Promise<Map<string, Product>> {
    const out = new Map<string, Product>();
    if (ids.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ${WITH_CHILDREN} FROM products p
          WHERE p.id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
      )
      .all(JSON.stringify([...new Set(ids)]))) as JoinedRow[];
    for (const row of rows) out.set(row.id, fromJoined(row));
    return out;
  }

  /**
   * Every product as `list_products` lists it (AFK-728): named, with its
   * client, its own prefix and its documents counted, ordered by client as
   * `listProductsWithContext` orders, and without the repos and roles
   * that read carries.
   */
  async function listProductBriefs(): Promise<ProductBrief[]> {
    const rows = (await db
      .prepare(
        `SELECT p.id, p.name, p.slug, p.client_id, p.status, p.todo_prefix, c.name AS client_name,
                (SELECT COUNT(*) FROM documents d WHERE d.product_id = p.id) AS doc_count
           FROM products p
           JOIN clients c ON c.id = p.client_id
          ORDER BY lower(c.name), lower(p.name)`,
      )
      .all()) as {
      id: string;
      name: string;
      slug: string;
      client_id: string;
      status: Product["status"];
      todo_prefix: string | null;
      client_name: string;
      doc_count: number | string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      clientId: r.client_id,
      status: r.status,
      todoPrefix: r.todo_prefix,
      clientName: r.client_name,
      docCount: Number(r.doc_count),
    }));
  }

  /**
   * A product's todos counted as its briefing says them (AFK-728): one
   * aggregate, where the briefing read every todo with its body, and every
   * open one's needs, to count them.
   */
  async function todoCountsFor(productId: string): Promise<TodoCounts> {
    const r = (await db.prepare(`SELECT COUNT(CASE WHEN state = 'open' THEN 1 END) AS open_all,
                COUNT(CASE WHEN state = 'open' AND surfaces_on IS NOT NULL THEN 1 END) AS scheduled,
                COUNT(CASE WHEN state = 'open' AND iced_at IS NOT NULL THEN 1 END) AS iced,
                COUNT(CASE WHEN state <> 'open' THEN 1 END) AS closed,
                COUNT(CASE WHEN waiting AND unmet THEN 1 END) AS held,
                COUNT(CASE WHEN waiting AND NOT unmet AND hold IS NULL THEN 1 END) AS startable
           FROM (SELECT t.state, t.surfaces_on, t.iced_at, t.hold,
                        (t.state = 'open' AND t.surfaces_on IS NULL AND t.iced_at IS NULL) AS waiting,
                        EXISTS (SELECT 1 FROM todo_needs n JOIN todos e ON e.id = n.needs_todo_id
                                 WHERE n.todo_id = t.id
                                   AND NOT (e.state = 'closed' AND COALESCE(e.outcome, '') = 'done')) AS unmet
                   FROM todos t WHERE t.product_id = ?) x`).get(productId)) as Record<string, number | string>;
    const n = (k: string) => Number(r[k]);
    return {
      open: n("open_all") - n("scheduled"),
      scheduled: n("scheduled"),
      closed: n("closed"),
      iced: n("iced"),
      held: n("held"),
      startable: n("startable"),
    };
  }

  /**
   * A client's other products, named, with their documents counted
   * (AFK-728): the siblings a briefing lists, read for that client alone
   * rather than off every product with its repos and roles.
   */
  async function clientSiblings(clientId: string, exceptProductId: string): Promise<ProductDocCount[]> {
    const rows = (await db
      .prepare(
        `SELECT p.id, p.name, p.slug, p.client_id, p.status, p.managed,
                (SELECT COUNT(*) FROM documents d WHERE d.product_id = p.id) AS doc_count
           FROM products p
          WHERE p.client_id = ? AND p.id <> ?
          ORDER BY lower(p.name)`,
      )
      .all(clientId, exceptProductId)) as {
      id: string;
      name: string;
      slug: string;
      client_id: string;
      status: Product["status"];
      managed: boolean | null;
      doc_count: number | string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      clientId: r.client_id,
      status: r.status,
      docCount: Number(r.doc_count),
      ...(r.managed === false ? { managed: false } : {}),
    }));
  }

  /**
   * Every product's id, name, client, status and whether afk manages it
   * (AFK-2661), and nothing else (AFK-721):
   * the light read for a caller that names products, such as a need's chip
   * or an exploration's band, and would otherwise read each whole.
   */
  async function listProductNames(): Promise<ProductName[]> {
    return db.cached(["products"], "product-names", async () => {
      const rows = (await db
        .prepare("SELECT id, name, slug, client_id, status, managed FROM products ORDER BY lower(name)")
        .all()) as { id: string; name: string; slug: string; client_id: string; status: Product["status"]; managed: boolean }[];
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        slug: r.slug,
        clientId: r.client_id,
        status: r.status,
        ...(r.managed === false ? { managed: false as const } : {}),
      }));
    });
  }

  async function listProducts(status?: Product["status"]): Promise<Product[]> {
    const rows = (await db
      .prepare(
        `SELECT ${WITH_CHILDREN} FROM products p ${status ? "WHERE p.status = ?" : ""}
         ORDER BY lower(p.name)`,
      )
      .all(...(status ? [status] : []))) as JoinedRow[];
    return rows.map(fromJoined);
  }

  /**
   * Every product whole, as `listProducts` reads them, remembered until one
   * is written (AFK-2129): what a read across products, such as Releases,
   * takes in place of a `getProduct` a product.
   */
  async function listAllProducts(): Promise<Product[]> {
    return db.cached(["products", "product_repos", "product_roles"], "products:all", () => listProducts());
  }

  async function listProductsForClient(clientId: string): Promise<Product[]> {
    const rows = (await db
      .prepare(
        `SELECT ${WITH_CHILDREN} FROM products p WHERE p.client_id = ?
         ORDER BY CASE p.status WHEN 'active' THEN 0 ELSE 1 END, lower(p.name)`,
      )
      .all(clientId)) as JoinedRow[];
    return rows.map(fromJoined);
  }

  /**
   * Products with their client named and their open todos counted — the read
   * behind the landing page and the nav tree, neither of which has a client in
   * hand to derive the name from. One query: the name lives a join up and the
   * count would otherwise be N+1.
   *
   * The status is a filter, not a requirement: the landing page shows the live
   * ones but counts the archived, and asking twice for two numbers is one
   * query too many.
   */
  async function listProductsWithContext(status?: Product["status"]): Promise<ProductWithContext[]> {
    const rows = (await db
      .prepare(
        `SELECT ${WITH_CHILDREN},
                c.name AS client_name,
                (SELECT COUNT(*) FROM todos t
                  WHERE t.product_id = p.id AND t.state = 'open'
                    AND t.surfaces_on IS NULL AND t.iced_at IS NULL) AS open_todos,
                (SELECT COUNT(*) FROM documents d WHERE d.product_id = p.id) AS doc_count
         FROM products p
         JOIN clients c ON c.id = p.client_id
         ${status ? "WHERE p.status = ?" : ""}
         ORDER BY lower(c.name), lower(p.name)`,
      )
      .all(...(status ? [status] : []))) as (JoinedRow & {
      client_name: string;
      open_todos: number;
      doc_count: number;
    })[];
    return rows.map((r) => ({
      ...fromJoined(r),
      clientName: r.client_name,
      openTodos: r.open_todos,
      docCount: r.doc_count,
    }));
  }

  /**
   * A directory name nothing else has taken. The slug is frozen for life, so
   * a collision is settled once here rather than refusing a name a human
   * chose: two products called "api" under different clients are perfectly
   * reasonable, and the second simply lives at `api-2`.
   */
  async function uniqueSlug(name: string): Promise<string> {
    const base = productSlug(name);
    const taken = new Set(
      ((await db.prepare("SELECT slug FROM products").all()) as { slug: string }[]).map(
        (r) => r.slug,
      ),
    );
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      const suffix = `-${n}`;
      const candidate = `${base.slice(0, PRODUCT_SLUG_MAX - suffix.length).replace(/-+$/, "")}${suffix}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /**
   * Raw row writer — the workspace scaffold (the clone, or a `git init` at the
   * derived path) lives in product-workspace.ts, outside the store, so a
   * failed clone leaves a product whose `workspaceReady` reads false rather
   * than a half-made entity.
   *
   * A prefix given here is an override chosen at birth, the same act
   * `updateProduct` performs later and seeded the same way — omit it and the
   * product inherits its client's, which is the normal case.
   *
   * `creatorSessionId` is the session whose `create_product` call this is,
   * where there was one — what an exploration's yield reads (AFK-148).
   */
  async function createProduct(
    name: string,
    opts: {
      ask?: string;
      clientId?: string;
      todoPrefix?: string | null;
      creatorSessionId?: string | null;
      /** False for a product another team runs (AFK-2647): it takes no goals. Managed where absent. */
      managed?: boolean;
      /**
       * The team that runs an unmanaged product (AFK-14294), one of its
       * client's; absent, a new team of the product's name, with no holder.
       * Never on a managed product.
       */
      teamId?: string;
    } = {},
  ): Promise<Product> {
    const managed = opts.managed !== false;
    if (!managed && opts.ask?.trim()) {
      throw new UnmanagedRefused(`${name.trim()} is unmanaged: another team sets its intent, so it takes no goals. Nothing was done.`);
    }
    const id = randomUUID();
    const prefix = opts.todoPrefix ? normalizeTodoPrefix(opts.todoPrefix) : null;
    // One transaction: the slug read free must still be free at the INSERT.
    return db.transaction(async () => {
      await db.prepare(
        `INSERT INTO products (id, name, slug, client_id, ask, todo_prefix, creator_session_id, managed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        name.trim(),
        await uniqueSlug(name),
        opts.clientId ?? PERSONAL_CLIENT_ID,
        opts.ask ?? "",
        prefix,
        opts.creatorSessionId ?? null,
        managed,
      );
      if (prefix) await seedRefCounter(prefix);
      await teamForNewProduct(db, { id, name: name.trim(), clientId: opts.clientId ?? PERSONAL_CLIENT_ID, managed, teamId: opts.teamId });
      return (await getProduct(id))!;
    })();
  }

  /**
   * The products each of these sessions created, keyed by session id, oldest
   * first — a session that created none is absent. An exploration's yield at
   * client altitude, where a product is often the whole outcome.
   */
  async function productsCreatedBy(sessionIds: string[]): Promise<Record<string, { id: string; name: string }[]>> {
    const out: Record<string, { id: string; name: string }[]> = {};
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT creator_session_id AS session, id, name FROM products
          WHERE creator_session_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY created_at`,
      )
      .all(JSON.stringify(sessionIds))) as { session: string; id: string; name: string }[];
    for (const { session, id, name } of rows) (out[session] ??= []).push({ id, name });
    return out;
  }

  /**
   * Everything about a product a human or agent may change. The slug is
   * deliberately absent: it names a directory holding live checkouts and
   * possibly a running dev server, so renaming a product moves nothing —
   * which is the whole reason the slug is frozen rather than derived from the
   * name on read.
   *
   * An empty-string prefix clears the override, so the product goes back to
   * inheriting its client's; a bad one throws.
   *
   * `archPassIntervalDays`/`uxPassIntervalDays` (AFK-341) follow the same
   * `undefined`/`null`/number split, floored at 1 rather than 0: a schedule
   * of "every 0 days" is not a schedule, and null is what turns one off, not
   * zero. `archPassIntervalCommits` (AFK-2561) is the same split, in
   * commits.
   *
   * The demo cadence (AFK-340) retired with the recurring sitting
   * (AFK-1955), and the demo tier's instruction beside it with the demo
   * environment (AFK-1869): their columns are unread.
   */
  async function updateProduct(
    id: string,
    patch: {
      name?: string;
      ask?: string;
      icon?: string;
      clientId?: string;
      todoPrefix?: string | null;
      archPassIntervalDays?: number | null;
      archPassIntervalCommits?: number | null;
      uxPassIntervalDays?: number | null;
      securityPassIntervalDays?: number | null;
      operationsPassIntervalDays?: number | null;
    },
  ): Promise<Product | null> {
    const current = await getProduct(id);
    if (!current) return null;
    if (patch.ask?.trim() && current.managed === false) {
      throw new UnmanagedRefused(`${current.name} is unmanaged: another team sets its intent, so it takes no goals. Nothing was done.`);
    }
    const setsPrefix = patch.todoPrefix !== undefined;
    const prefix = patch.todoPrefix ? normalizeTodoPrefix(patch.todoPrefix) : null;
    const setsArchInterval = patch.archPassIntervalDays !== undefined;
    const archInterval = patch.archPassIntervalDays ?? null;
    if (archInterval !== null && (!Number.isInteger(archInterval) || archInterval < 1)) {
      throw new Error("a pass schedule is a whole number of days of at least 1, or null to turn it off");
    }
    const setsArchCommits = patch.archPassIntervalCommits !== undefined;
    const archCommits = patch.archPassIntervalCommits ?? null;
    if (archCommits !== null && (!Number.isInteger(archCommits) || archCommits < 1)) {
      throw new Error("a pass's commit count is a whole number of at least 1, or null to turn it off");
    }
    const setsUxInterval = patch.uxPassIntervalDays !== undefined;
    const uxInterval = patch.uxPassIntervalDays ?? null;
    if (uxInterval !== null && (!Number.isInteger(uxInterval) || uxInterval < 1)) {
      throw new Error("a pass schedule is a whole number of days of at least 1, or null to turn it off");
    }
    const setsSecurityInterval = patch.securityPassIntervalDays !== undefined;
    const securityInterval = patch.securityPassIntervalDays ?? null;
    if (securityInterval !== null && (!Number.isInteger(securityInterval) || securityInterval < 1)) {
      throw new Error("a pass schedule is a whole number of days of at least 1, or null to turn it off");
    }
    const setsOperationsInterval = patch.operationsPassIntervalDays !== undefined;
    const operationsInterval = patch.operationsPassIntervalDays ?? null;
    if (operationsInterval !== null && (!Number.isInteger(operationsInterval) || operationsInterval < 1)) {
      throw new Error("a pass schedule is a whole number of days of at least 1, or null to turn it off");
    }
    await db.prepare(
      `UPDATE products SET
         name = COALESCE(?, name),
         ask = COALESCE(?, ask),
         icon = COALESCE(?, icon),
         client_id = COALESCE(?, client_id),
         todo_prefix = CASE WHEN ? THEN ? ELSE todo_prefix END,
         arch_pass_interval_days = CASE WHEN ? THEN ? ELSE arch_pass_interval_days END,
         arch_pass_interval_commits = CASE WHEN ? THEN ? ELSE arch_pass_interval_commits END,
         ux_pass_interval_days = CASE WHEN ? THEN ? ELSE ux_pass_interval_days END,
         security_pass_interval_days = CASE WHEN ? THEN ? ELSE security_pass_interval_days END,
         operations_pass_interval_days = CASE WHEN ? THEN ? ELSE operations_pass_interval_days END
       WHERE id = ?`,
    ).run(
      patch.name?.trim() ?? null,
      patch.ask ?? null,
      patch.icon ?? null,
      patch.clientId ?? null,
      setsPrefix ? 1 : 0,
      prefix,
      setsArchInterval ? 1 : 0,
      archInterval,
      setsArchCommits ? 1 : 0,
      archCommits,
      setsUxInterval ? 1 : 0,
      uxInterval,
      setsSecurityInterval ? 1 : 0,
      securityInterval,
      setsOperationsInterval ? 1 : 0,
      operationsInterval,
      id,
    );
    if (prefix) await seedRefCounter(prefix);
    return getProduct(id);
  }

  /**
   * Both states are explicit acts. Archiving keeps the record, the docs, the
   * todos and the whole workspace, and stops runs being started; restoring is
   * the same switch the other way. There is nothing irreversible here, which
   * is why there is no delete.
   */
  async function setProductStatus(id: string, status: "active" | "archived"): Promise<Product | null> {
    if (!(await getProduct(id))) return null;
    await db.prepare("UPDATE products SET status = ? WHERE id = ?").run(status, id);
    return getProduct(id);
  }

  /**
   * Which prefix this product's next todo gets, and where that came from: its
   * own override, its client's choice, or the default nobody chose. One query
   * up the chain rather than a stored copy, so rotating a client's prefix
   * takes effect on its products without touching a second row.
   */
  async function todoPrefixFor(productId: string): Promise<TodoPrefix> {
    const resolved = await identity.prefixAt({ productId });
    return { ...resolved, next: await nextRefNumber(resolved.prefix) };
  }

  /* ---------- a product's repos ---------- */

  async function listProductRepos(productId: string): Promise<ProductRepo[]> {
    return (await getProduct(productId))?.repos ?? [];
  }

  /** One repo in use, by name (its address everywhere), or null. */
  async function getProductRepo(productId: string, name: string): Promise<ProductRepo | null> {
    const wanted = repoDirName(name);
    return (await listProductRepos(productId)).find((r) => r.name === wanted) ?? null;
  }

  /**
   * One repo by name whichever list it is in — for the writes that have to
   * see an archived repo, to restore it or to refuse to touch it by name.
   */
  async function findRepo(productId: string, name: string): Promise<ProductRepo | null> {
    const product = await getProduct(productId);
    if (!product) return null;
    const wanted = repoDirName(name);
    return [...product.repos, ...product.archivedRepos].find((r) => r.name === wanted) ?? null;
  }

  /**
   * Archive a repo, or restore it (AFK-147) — the row's half of it; stopping
   * its live runs is product-workspace.ts's.
   *
   * Idempotent both ways, as a product's status is: archiving what is
   * archived returns it as it stands. The one refusal is a product's last
   * repo in use: a product may be *born* with none (AFK-17, one made to hold
   * repos not added yet), but archiving its last one is retiring the
   * codebase, and that is `archive_product`.
   */
  async function setProductRepoArchived(
    productId: string,
    name: string,
    archived: boolean,
  ): Promise<ProductRepo> {
    // One transaction: the last-repo floor is read and then relied on.
    return db.transaction(async () => {
      const product = await getProduct(productId);
      if (!product) throw new Error(`no product ${productId}`);
      const repo = await findRepo(product.id, name);
      if (!repo) {
        const known =
          [...product.repos, ...product.archivedRepos].map((r) => r.name).join(", ") || "none";
        throw new Error(`${product.name} has no repo named "${name}" — it has: ${known}`);
      }
      if (archived === (repo.archivedAt !== null)) return repo;
      if (archived && product.repos.length === 1) {
        throw new Error(
          `"${repo.name}" is the last repo ${product.name} has in use — archive the product instead (archive_product), or add the repo that replaces it first`,
        );
      }
      await db.prepare(
        `UPDATE product_repos
            SET archived_at = ${archived ? "statement_timestamp()" : "NULL"}
          WHERE id = ?`,
      ).run(repo.id);
      return (await findRepo(product.id, repo.name))!;
    })();
  }

  /**
   * Declare a repo. The row is all this makes — the directory (a clone, or a
   * `git init`) is product-workspace.ts's half, so a failed clone leaves a row
   * whose `cloned` reads false rather than a half-made entity.
   *
   * The name is sanitised rather than validated, because it *is* a directory
   * segment; a collision is refused by name, since two repos sharing a
   * directory is the one state that cannot be recovered from.
   *
   * On a hub a repo starts on the lander (AFK-1427): a session there works
   * in its cell, whose checkout is its pod's own, so only the lander can move
   * the main every session clones. "Direct to main" left a Do's work in its
   * pod and the hub's main at its root commit.
   */
  async function createProductRepo(
    productId: string,
    name: string,
    opts: { remoteUrl?: string | null; autoPush?: boolean } = {},
  ): Promise<ProductRepo> {
    // One transaction: the name read free must still be free at the INSERT.
    return db.transaction(async () => {
      const product = await getProduct(productId);
      if (!product) throw new Error(`no product ${productId}`);
      const dirName = repoDirName(name);
      const taken = await findRepo(productId, dirName);
      if (taken) {
        throw new Error(
          taken.archivedAt
            ? `this product already has a repo named "${dirName}", archived — restore it with archive_repo rather than adding another`
            : `this product already has a repo named "${dirName}"`,
        );
      }
      const remoteUrl = opts.remoteUrl || null;
      await db.prepare(
        `INSERT INTO product_repos (id, product_id, name, remote_url, auto_push, lander)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        randomUUID(),
        productId,
        dirName,
        remoteUrl,
        opts.autoPush === false ? 0 : 1,
        // Nothing lands into an unmanaged product's repo, on a hub or not.
        onHub() && product.managed !== false ? 1 : 0,
      );
      return (await getProductRepo(productId, dirName))!;
    })();
  }

  /**
   * Every field of a repo in one writer. '' clears a remote recorded in error.
   *
   * `requires_pr` is history (AFK-742): every repo lands direct, nothing reads
   * the column, and it is kept only as what a repo once required. Clearing a
   * remote clears it too, so its CHECK against a null remote still holds.
   */
  async function updateProductRepo(
    productId: string,
    name: string,
    patch: {
      remoteUrl?: string | null;
      autoPush?: boolean;
      lander?: boolean;
      toolchain?: boolean;
      dco?: boolean;
      public?: boolean;
      releaseBranch?: string | null;
      pushBranch?: string | null;
      pullRequests?: PullRequestMode | null;
    },
  ): Promise<ProductRepo | null> {
    // One transaction: the fields not patched are read and written back.
    return db.transaction(async () => {
      const repo = await getProductRepo(productId, name);
      if (!repo) {
        if (await findRepo(productId, name)) {
          throw new Error(
            `"${repoDirName(name)}" is archived — restore it with archive_repo before changing it`,
          );
        }
        return null;
      }
      const remoteUrl =
        patch.remoteUrl !== undefined ? patch.remoteUrl || null : repo.remoteUrl;
      const autoPush = patch.autoPush ?? repo.autoPush;
      const lander = patch.lander ?? repo.lander;
      if (lander && !repo.lander) refuseUnmanaged((await getProduct(productId))!, "lands into its repos");
      const toolchain = patch.toolchain ?? repo.toolchain;
    const dco = patch.dco ?? repo.dco;
    const isPublic = patch.public ?? repo.public;
      const releaseBranch = patch.releaseBranch !== undefined ? patch.releaseBranch || null : repo.releaseBranch;
      const pushBranch = patch.pushBranch !== undefined ? patch.pushBranch || null : repo.pushBranch;
      const pullRequests = patch.pullRequests !== undefined ? patch.pullRequests : repo.pullRequests;
      // Never held and through pull requests at once (AFK-10411), read in the write's own transaction, whatever a caller read before a card's wait.
      if (!autoPush && pullRequests) throw new Error(heldBesidePullRequestsWords(repo.name));
      await db.prepare(
        "UPDATE product_repos SET remote_url = ?, requires_pr = CASE WHEN CAST(? AS text) IS NULL THEN 0 ELSE requires_pr END, auto_push = ?, lander = ?, toolchain = ?, dco = ?, public = ?, release_branch = ?, push_branch = ?, pull_requests = ? WHERE id = ?",
      ).run(remoteUrl, remoteUrl, autoPush ? 1 : 0, lander ? 1 : 0, toolchain ? 1 : 0, dco ? 1 : 0, isPublic ? 1 : 0, releaseBranch, pushBranch, pullRequests ? JSON.stringify(pullRequests) : null, repo.id);
      // One toolchain per product: naming this repo's un-names the others.
      if (toolchain && !repo.toolchain) {
        await db.prepare("UPDATE product_repos SET toolchain = 0 WHERE product_id = ? AND id <> ?").run(repo.productId, repo.id);
      }
      return getProductRepo(repo.productId, repo.name);
    })();
  }

  /**
   * Rename a repo, move it to another product, or both (AFK-18) — the row's
   * half; the directory the row derives is product-workspace.ts's.
   *
   * A move drops the rows of the repo's runs on the host, which nothing has
   * read since AFK-2282. The source keeps the same floor archiving does: its
   * last repo in use cannot leave it.
   *
   * An archived repo is refused: restoring it first is one call.
   */
  async function relocateProductRepo(
    productId: string,
    name: string,
    to: { productId?: string; name?: string },
  ): Promise<ProductRepo> {
    // One transaction: every check below is read and then relied on.
    return db.transaction(async () => {
      const source = await getProduct(productId);
      if (!source) throw new Error(`no product ${productId}`);
      const repo = await findRepo(source.id, name);
      if (!repo) {
        const known =
          [...source.repos, ...source.archivedRepos].map((r) => r.name).join(", ") || "none";
        throw new Error(`${source.name} has no repo named "${name}" — it has: ${known}`);
      }
      if (repo.archivedAt) {
        throw new Error(
          `"${repo.name}" is archived — restore it with archive_repo before moving or renaming it`,
        );
      }
      const target = to.productId ? await getProduct(to.productId) : source;
      if (!target) throw new Error(`no product with id ${to.productId}`);
      const newName = to.name !== undefined ? repoDirName(to.name) : repo.name;
      const moving = target.id !== source.id;
      if (!moving && newName === repo.name) {
        throw new Error(
          to.productId
            ? `"${repo.name}" is already in ${source.name}`
            : `"${repo.name}" is already called that`,
        );
      }
      const taken = await findRepo(target.id, newName);
      if (taken && taken.id !== repo.id) {
        throw new Error(
          `${target.name} already has a repo named "${newName}"${taken.archivedAt ? ", archived" : ""} — give this one another name`,
        );
      }
      if (moving) {
        if (source.repos.length === 1) {
          throw new Error(
            `"${repo.name}" is the last repo ${source.name} has in use — a product cannot be left with nowhere to write; add the repo that replaces it first, or archive the product`,
          );
        }
      }
      await db.prepare("UPDATE product_repos SET product_id = ?, name = ? WHERE id = ?").run(
        target.id,
        newName,
        repo.id,
      );
      // The runs a Mac's afk declared on the repo are read by nothing since
      // AFK-2282, and would clash on the target's names: they go with the move.
      if (moving) await db.prepare("DELETE FROM product_runs WHERE repo_id = ?").run(repo.id);
      return (await getProductRepo(target.id, newName))!;
    })();
  }

  /**
   * Stamp the meter: each repo's HEAD at the completed codebase pass. One
   * act covering every repo, because a pass looks at the whole product —
   * stamping one layer and leaving the others reading as never-reviewed would
   * make the meter describe the pass's route rather than the codebase.
   * Repos absent from the map keep the stamp they had.
   *
   * Also stamps `products.last_arch_pass_at`, now, beside the per-repo SHAs
   * (AFK-341): the tool this serves, `record_architecture_pass`, and the
   * skill that calls it are unchanged — a caller still hands over one HEAD
   * per repo and nothing else — but the schedule that replaces the commit
   * nudge on a role product needs a time reading, and a SHA is not one. One
   * column, product-level, the same shape `recordUxPass` already stamps.
   */
  async function recordArchPass(id: string, headByRepo: Record<string, string>): Promise<Product | null> {
    // One transaction: every repo's stamp and the product's land together.
    return db.transaction(async () => {
      const product = await getProduct(id);
      if (!product) return null;
      const stamp = db.prepare(
        "UPDATE product_repos SET last_arch_pass_commit = ? WHERE id = ?",
      );
      for (const repo of product.repos) {
        const head = headByRepo[repo.name];
        if (head) await stamp.run(head, repo.id);
      }
      await db.prepare(
        "UPDATE products SET last_arch_pass_at = statement_timestamp() WHERE id = ?",
      ).run(id);
      return getProduct(id);
    })();
  }

  /**
   * Stamp the UX-pass meter: this product's last `improve-ux` completion,
   * now. Unlike `recordArchPass`, one timestamp on the product itself, not a
   * commit per repo — a UX pass judges surfaces, not commit history.
   */
  async function recordUxPass(id: string): Promise<Product | null> {
    await db.prepare(
      "UPDATE products SET last_ux_pass_at = statement_timestamp() WHERE id = ?",
    ).run(id);
    return getProduct(id);
  }

  /** Stamp the security pass (AFK-992): one timestamp on the product, as `recordUxPass` stamps. */
  async function recordSecurityPass(id: string): Promise<Product | null> {
    await db.prepare(
      "UPDATE products SET last_security_pass_at = statement_timestamp() WHERE id = ?",
    ).run(id);
    return getProduct(id);
  }

  /**
   * Stamp the operations pass (AFK-2878): the time, and the serving places
   * it judged, which the schedule compares with the policy's.
   */
  async function recordOperationsPass(id: string, places: readonly string[]): Promise<Product | null> {
    await db.prepare(
      "UPDATE products SET last_operations_pass_at = statement_timestamp(), last_operations_pass_places = ? WHERE id = ?",
    ).run(JSON.stringify([...places]), id);
    return getProduct(id);
  }

  /**
   * When the ask-check sweep last woke this product's ops manager to run its
   * own checks (AFK-1906), as an ISO string; null where it never has.
   */
  async function lastAskCheckWakeAt(id: string): Promise<string | null> {
    const row = (await db.prepare("SELECT last_ask_check_wake_at FROM products WHERE id = ?").get(id)) as
      | { last_ask_check_wake_at: string | Date | null }
      | undefined;
    const at = row?.last_ask_check_wake_at ?? null;
    return at === null ? null : new Date(at).toISOString();
  }

  /** Claim that wake (AFK-654's way): `at` stamped only while the stamp is still `prev`, so two racing make one wake. */
  async function claimAskCheckWake(id: string, prev: string | null, at: string | null): Promise<boolean> {
    const { changes } = await db
      .prepare("UPDATE products SET last_ask_check_wake_at = ?::timestamptz WHERE id = ? AND last_ask_check_wake_at IS NOT DISTINCT FROM ?::timestamptz")
      .run(at, id, prev);
    return changes > 0;
  }

  /* ---------- roles ---------- */

  /**
   * Switch a standing role on or off for a product (AFK-336). Idempotent
   * both ways, as archiving a repo is: turning on a role already on, or off
   * one already off, returns the product unchanged rather than refusing.
   *
   * This writes the row and nothing else — no briefing is sent, no session is
   * woken, and no document is created. A role switched on with none of its
   * own documents yet simply says so on its next wake.
   */
  async function setProductRole(productId: string, role: RoleJob, on: boolean): Promise<Product> {
    const product = await getProduct(productId);
    if (!product) throw new Error(`no product ${productId}`);
    if (!(ROLE_JOBS as readonly string[]).includes(role)) {
      throw new Error(`role must be one of ${ROLE_JOBS.join(", ")}`);
    }
    if (on && product.managed === false && !roleFitsUnmanaged(role)) {
      throw new UnmanagedRefused(
        `${product.name} is unmanaged: another team runs it, so its ${ROLE_LABEL[role]} stays off. It can have only these: ${UNMANAGED_ROLES.map((r) => ROLE_LABEL[r]).join(", ")}. Nothing was done.`,
      );
    }
    if (on) {
      await db.prepare(
        "INSERT INTO product_roles (product_id, role) VALUES (?, ?) ON CONFLICT DO NOTHING",
      ).run(productId, role);
    } else {
      await db.prepare("DELETE FROM product_roles WHERE product_id = ? AND role = ?").run(
        productId,
        role,
      );
    }
    return (await getProduct(productId))!;
  }

  /**
   * When a role on this product was switched on, or null where it is off.
   * A pass that has never run is due only from then (AFK-2864): the
   * migration that switched the Security lead on everywhere dated each
   * product's a few hours apart, so their first passes come in turn.
   */
  async function roleEnabledAt(productId: string, role: RoleJob): Promise<string | null> {
    const row = (await db
      .prepare("SELECT enabled_at FROM product_roles WHERE product_id = ? AND role = ?")
      .get(productId, role)) as { enabled_at: string | Date } | undefined;
    return row ? new Date(row.enabled_at).toISOString() : null;
  }

  /* ---------- todos ---------- */

  /**
   * The needs written onto todo `t` since its card last went on Activity
   * (AFK-1921), joined to the todo each names as `w`: a correlated subquery
   * the caller narrows with `AND w.…`.
   */
  const SINCE_START_NEEDS = `SELECT 1 FROM todo_needs n JOIN todos w ON w.id = n.needs_todo_id
                              WHERE n.todo_id = t.id AND n.created_at >= t.on_activity_at`;

  function toTodo(r: TodoRow): Todo {
    return {
      id: r.id,
      ref: r.ref,
      productId: r.product_id,
      title: r.title,
      body: r.body,
      state: r.state,
      outcome: r.outcome,
      creator: r.creator,
      creatorSessionId: r.creator_session_id,
      filerPart: r.creator_part ?? null,
      kind: toTodoKind(r.kind),
      size: toTodoSize(r.size),
      landsCode: r.lands_code ?? null,
      kindAt: r.kind_at,
      kindReason: r.kind_reason,
      kindModel: r.kind_model,
      waitReading: r.wait_reading === null ? null : (JSON.parse(r.wait_reading) as WaitReading),
      waitReadAt: r.wait_read_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      rankedAt: r.ranked_at ?? "",
      closedAt: r.closed_at,
      onActivityAt: r.on_activity_at,
      restAt: r.rest_at,
      restWhy: r.rest_why,
      restFor: r.rest_for === "verifying" ? "proving" : r.rest_for,
      waitOn: r.wait_on === null ? null : (JSON.parse(r.wait_on) as TodoWait),
      waitMetAt: r.wait_met_at,
      parkSurfacedAt: r.park_surfaced_at,
      surfacesOn: r.surfaces_on,
      awaits: r.awaits === null ? null : (JSON.parse(r.awaits) as TodoAwait),
      awaitSetAt: r.await_set_at,
      awaitRecheckOn: r.await_recheck_on,
      awaitLiftedAt: r.await_lifted_at,
      awaitLifted: r.await_lifted,
      icedAt: r.iced_at,
      stoppedAt: r.stopped_at,
      stoppedBy: r.stopped_at !== null && r.stopped_by_person_id ? { id: r.stopped_by_person_id, name: r.stopped_by_person_name ?? "" } : null,
      upkeepPosition: r.upkeep_position === null ? null : Number(r.upkeep_position),
      incident: r.incident,
      incidentAt: r.incident_at,
      milestoneAt: r.milestone_at,
      accountId: r.account_id,
      // Only a whole todo's read selects it, so a row without the column says nothing of it.
      ...("account_model" in r ? { accountModel: r.account_model ?? null } : {}),
      epicId: r.epic_id,
      acceptance: r.acceptance,
      hold: r.hold,
      holdAction: r.hold_action,
      askSteps: r.ask_steps === null ? null : (JSON.parse(r.ask_steps) as AskStep[]),
      askDue: r.ask_due,
      holdCheck: r.hold_check === null ? null : (JSON.parse(r.hold_check) as AskCheck),
      issue: r.issue === null ? null : (JSON.parse(r.issue) as LinkedIssue),
      askWorking:
        r.ask_wall === null
          ? null
          : { wall: r.ask_wall, platform: r.ask_platform ?? "", why: r.ask_why ?? "", tried: r.ask_tried ?? "" },
      handedBackAt: r.handed_back_at,
      handedBackBy: r.handed_back_by,
      sentBackAt: r.sent_back_at,
      sentBackReason: r.sent_back_reason,
      sentBackStep: r.sent_back_step,
      sentBackBy: parsedOrNull<Actor>(r.sent_back_by),
      askRaisedAt: r.ask_raised_at,
      askTicks: r.ask_ticks === null ? null : (JSON.parse(r.ask_ticks) as AskTick[]),
      askTicksRewrite: r.ask_ticks_rewrite === null ? null : (JSON.parse(r.ask_ticks_rewrite) as AskTicksRewrite),
      clickOp: clickOpOf(r),
      readinessCheckedAt: r.readiness_checked_at,
      readinessAskedAt: r.readiness_asked_at,
      readinessWokenAt: r.readiness_woken_at,
      startFailedAt: r.start_failed_at,
      startFailedWhy: r.start_failed_why,
      startFailures: r.start_failures,
      owner: r.owner_person_id ? { id: r.owner_person_id, name: r.owner_person_name ?? "" } : null,
      filer: r.creator_person_id ? { id: r.creator_person_id, name: r.creator_person_name ?? "" } : null,
    };
  }

  /** A list row (AFK-724): `toTodo` without the two fields a list leaves out. */
  function toListedTodo(r: Omit<TodoRow, "body" | "acceptance" | "sent_back_reason">): ListedTodo {
    const todo: Partial<Todo> = toTodo({ ...r, body: "", acceptance: null, sent_back_reason: null });
    delete todo.body;
    delete todo.acceptance;
    delete todo.sentBackReason;
    delete todo.accountModel;
    return todo as ListedTodo;
  }

  async function getTodo(idOrRef: string): Promise<Todo | null> {
    return db.cached(["todos"], `todo:${idOrRef}`, async () => {
      const row = await lookup<TodoRow>("todos", idOrRef);
      return row ? toTodo(row) : null;
    });
  }

  /** These todos' states by id, and nothing else of them (AFK-8839): an id with no row is absent. */
  async function todoStatesByIds(ids: string[]): Promise<Map<string, { state: Todo["state"] }>> {
    const out = new Map<string, { state: Todo["state"] }>();
    if (ids.length === 0) return out;
    const rows = (await db
      .prepare("SELECT id, state FROM todos WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
      .all(JSON.stringify([...new Set(ids)]))) as { id: string; state: Todo["state"] }[];
    for (const row of rows) out.set(row.id, { state: row.state });
    return out;
  }

  /**
   * These todos by id, in one statement (AFK-721): the batched `getTodo` a
   * board's helpers reach for, rather than one round trip per id. An id with
   * no todo is absent.
   */
  async function todosByIds(ids: string[]): Promise<Map<string, Todo>> {
    const out = new Map<string, Todo>();
    if (ids.length === 0) return out;
    const rows = (await db
      .prepare("SELECT * FROM todos WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
      .all(JSON.stringify([...new Set(ids)]))) as TodoRow[];
    for (const row of rows) out.set(row.id, toTodo(row));
    return out;
  }

  /**
   * These todos by id as a list reads them (`TODO_LIST_COLUMNS`), in one
   * statement, with no body or criteria: what Up next reads of the cards it
   * shows, to drop one whose todo has moved since the kept order (AFK-5094).
   * An id with no todo is absent.
   */
  async function listedTodosByIds(ids: string[]): Promise<Map<string, ListedTodo>> {
    const out = new Map<string, ListedTodo>();
    if (ids.length === 0) return out;
    const rows = (await db
      .prepare(`SELECT ${LISTED} FROM todos WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`)
      .all(JSON.stringify([...new Set(ids)]))) as TodoRow[];
    for (const row of rows) out.set(row.id, toListedTodo(row));
    return out;
  }

  /**
   * One product's row, its repos and its roles as one hash (AFK-6186): it
   * moves with any of them, and with no other product's.
   */
  async function productStamp(productId: string): Promise<string> {
    const r = (await db
      .prepare(
        `SELECT md5(row_to_json(p)::text
           || coalesce((SELECT string_agg(row_to_json(r)::text, ',' ORDER BY r.name) FROM product_repos r WHERE r.product_id = p.id), '')
           || coalesce((SELECT string_agg(o.role, ',' ORDER BY o.role) FROM product_roles o WHERE o.product_id = p.id), '')) AS stamp
           FROM products p WHERE p.id = ?`,
      )
      .get(productId)) as { stamp: string } | undefined;
    return r?.stamp ?? "";
  }

  /**
   * These todos by ref, keyed by the ref as stored (AFK-1835): list rows,
   * one statement for the set, so a page's refs cost one query however many
   * it shows. A ref no todo carries is absent.
   */
  async function todosByRefs(refs: string[]): Promise<Map<string, ListedTodo>> {
    const out = new Map<string, ListedTodo>();
    if (refs.length === 0) return out;
    const rows = (await db
      .prepare(`SELECT ${LISTED} FROM todos WHERE ref IN (SELECT upper(trim(value)) FROM json_array_elements_text(?::json) AS value)`)
      .all(JSON.stringify([...new Set(refs)]))) as Omit<TodoRow, "body" | "acceptance" | "sent_back_reason">[];
    for (const row of rows) out.set(row.ref, toListedTodo(row));
    return out;
  }

  /**
   * These todos, each named by either identity, keyed by the name it was
   * given — one statement for the set (AFK-727). A name that matches nothing
   * is absent.
   */
  async function todosByKeys(keys: string[]): Promise<Map<string, Todo>> {
    const out = new Map<string, Todo>();
    if (keys.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT k.key AS "key", t.* FROM json_array_elements_text(?::json) AS k(key)
           JOIN todos t ON t.id = k.key OR t.ref = upper(trim(k.key))`,
      )
      .all(JSON.stringify(keys))) as (TodoRow & { key: string })[];
    for (const r of rows) out.set(r.key, toTodo(r));
    return out;
  }

  /** Open first, newest filed first (the list), then closed newest-closed first — as list rows (AFK-724). */
  async function listTodosForProduct(productId: string): Promise<ListedTodo[]> {
    const rows = (await db
      .prepare(
        `SELECT ${LISTED} FROM todos WHERE product_id = ?
         ORDER BY CASE state WHEN 'open' THEN 0 ELSE 1 END, CASE WHEN state = 'closed' THEN closed_at END DESC NULLS LAST, ${NEWEST_FILED}`,
      )
      .all(productId)) as TodoRow[];
    return rows.map(toListedTodo);
  }

  /**
   * A product's open todos as list rows, newest filed first (AFK-724): the board's
   * Open, Icebox and Scheduled halves, which it splits itself. Closed history
   * is paged apart (`closedTodoPage`), so this does not grow with it.
   */
  async function listOpenTodosForProduct(productId: string): Promise<ListedTodo[]> {
    const rows = (await db
      .prepare(`SELECT ${LISTED} FROM todos WHERE product_id = ? AND state = 'open' ORDER BY ${NEWEST_FILED}`)
      .all(productId)) as TodoRow[];
    return rows.map(toListedTodo);
  }

  /**
   * A product's open todos whose live condition (`liveConditionSql`,
   * AFK-2611) is a delivery wait on `target`, a parked Do's or the
   * Backlog's, as list rows, newest filed first (AFK-3924): who waits on a
   * release, without reading every open todo.
   */
  async function listDeliveryWaiting(productId: string, target: string): Promise<ListedTodo[]> {
    const rows = (await db
      .prepare(
        `SELECT ${T_LISTED} FROM todos t WHERE t.product_id = ? AND t.state = 'open'
           AND ${LIVE_T.wait} ->> 'kind' = 'delivery' AND ${LIVE_T.wait} ->> 'target' = ?
         ORDER BY ${newestFiledSql("t")}`,
      )
      .all(productId, target)) as TodoRow[];
    return rows.map(toListedTodo);
  }

  /** The closed half's WHERE, narrowed by the board's filter. */
  function closedWhere(productId: string, filter: ClosedTodoFilter): { sql: string; args: unknown[] } {
    const parts = ["product_id = ?", "state = 'closed'"];
    const args: unknown[] = [productId];
    if (filter.kinds.length > 0) {
      const named = filter.kinds.filter((k) => k !== "none");
      parts.push(`(kind IN (SELECT value FROM json_array_elements_text(?::json) AS value)${filter.kinds.includes("none") ? " OR kind IS NULL" : ""})`);
      args.push(JSON.stringify(named));
    }
    const people = peopleWhere(filter.by ?? [], filter.owners ?? [], (column) => `${column} IN (SELECT value FROM json_array_elements_text(?::json) AS value)`);
    parts.push(...people.parts);
    args.push(...people.args);
    const text = textWhere(filter);
    parts.push(...text.parts);
    args.push(...text.args);
    return { sql: parts.join(" AND "), args };
  }

  /**
   * The epic and search cuts (AFK-833), for the closed half's WHERE and the
   * open halves' search alike. A word matches the ref or the text searchTodos
   * matches, so it reads the same index.
   */
  function textWhere(filter: ClosedTodoFilter): { parts: string[]; args: unknown[] } {
    const parts: string[] = [];
    const args: unknown[] = [];
    const epics = filter.epics ?? [];
    if (epics.length > 0) {
      const named = epics.filter((e) => e !== "none");
      parts.push(
        `(epic_id IN (SELECT id FROM epics WHERE ref IN (SELECT value FROM json_array_elements_text(?::json) AS value))${epics.includes("none") ? " OR epic_id IS NULL" : ""})`,
      );
      args.push(JSON.stringify(named));
    }
    for (const word of filter.words ?? []) {
      parts.push(`(ref ILIKE ? ESCAPE '\\' OR ${HAYSTACK} ILIKE ? ESCAPE '\\')`);
      args.push(likeContains(word), likeContains(word));
    }
    return { parts, args };
  }

  /**
   * The ids of a product's open todos that the search and epic cuts keep
   * (AFK-833): the open halves come whole, so the board narrows them by this.
   */
  async function openTodoIdsMatching(productId: string, filter: ClosedTodoFilter): Promise<string[]> {
    const text = textWhere(filter);
    const rows = (await db
      .prepare(
        `SELECT id FROM todos WHERE product_id = ? AND state = 'open'${text.parts.map((p) => ` AND ${p}`).join("")}`,
      )
      .all(productId, ...text.args)) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /**
   * One page of a product's closed todos, newest-closed first, as list rows
   * (AFK-724): those after `after`, narrowed by `filter`. `next` is where the
   * following page starts, or null where this was the last. Keyset paging on
   * (closed_at, id), so a close landing between pages neither repeats a row
   * nor skips one.
   */
  async function closedTodoPage(
    productId: string,
    filter: ClosedTodoFilter,
    after: ClosedTodoCursor | null,
    limit: number = CLOSED_PAGE,
  ): Promise<{ todos: ListedTodo[]; next: ClosedTodoCursor | null }> {
    const where = closedWhere(productId, filter);
    const key = "COALESCE(closed_at, 'epoch'::timestamptz)";
    const rows = (await db
      .prepare(
        `SELECT ${LISTED} FROM todos
          WHERE ${where.sql}${after ? ` AND (${key}, id) < (?::timestamptz, ?)` : ""}
          ORDER BY ${key} DESC, id DESC
          LIMIT ?`,
      )
      .all(...where.args, ...(after ? [after.closedAt ?? '1970-01-01T00:00:00.000Z', after.id] : []), limit + 1)) as TodoRow[];
    const todos = rows.slice(0, limit).map(toListedTodo);
    const last = todos.at(-1);
    return {
      todos,
      next: rows.length > limit && last ? { closedAt: last.closedAt, id: last.id } : null,
    };
  }

  /**
   * What a product's closed half counts (AFK-724), in one grouped read: how
   * many rows match `filter`, and the filter panel's counts by kind and by
   * creator over the whole half, which the panel has always shown unfiltered.
   */
  async function closedTodoCounts(productId: string, filter: ClosedTodoFilter): Promise<ClosedTodoCounts> {
    const rows = (await db
      .prepare(
        `SELECT t.kind, t.creator, t.creator_person_id, t.creator_person_name, t.owner_person_id, t.owner_person_name, e.ref AS epic, COUNT(*) AS n FROM todos t
          LEFT JOIN epics e ON e.id = t.epic_id
          WHERE t.product_id = ? AND t.state = 'closed'
          GROUP BY t.kind, t.creator, t.creator_person_id, t.creator_person_name, t.owner_person_id, t.owner_person_name, e.ref`,
      )
      .all(productId)) as {
      kind: string | null;
      creator: TodoCreator | null;
      creator_person_id: string | null;
      creator_person_name: string | null;
      owner_person_id: string | null;
      owner_person_name: string | null;
      epic: string | null;
      n: number | string;
    }[];
    const kinds = Object.fromEntries([...TODO_KINDS, "none"].map((k) => [k, 0])) as ClosedTodoCounts["kinds"];
    const by: ClosedTodoCounts["by"] = {};
    const owners: ClosedTodoCounts["owners"] = {};
    const names: ClosedTodoCounts["names"] = {};
    const wantedBy = filter.by ?? [];
    const wantedOwners = filter.owners ?? [];
    const epics: ClosedTodoCounts["epics"] = {};
    let matching = 0;
    const wantedEpics = filter.epics ?? [];
    for (const r of rows) {
      const n = Number(r.n);
      const kind = toTodoKind(r.kind) ?? "none";
      const epic = r.epic ?? "none";
      kinds[kind] += n;
      const row = {
        creator: r.creator,
        filer: r.creator_person_id ? { id: r.creator_person_id, name: r.creator_person_name ?? "" } : null,
        owner: r.owner_person_id ? { id: r.owner_person_id, name: r.owner_person_name ?? "" } : null,
      };
      const byKey = byKeyOf(row);
      if (byKey !== null) by[byKey] = (by[byKey] ?? 0) + n;
      const ownerKey = ownerKeyOf(row);
      owners[ownerKey] = (owners[ownerKey] ?? 0) + n;
      if (row.filer) names[row.filer.id] ??= row.filer.name;
      if (row.owner) names[row.owner.id] ??= row.owner.name;
      epics[epic] = (epics[epic] ?? 0) + n;
      const kindOk = filter.kinds.length === 0 || filter.kinds.includes(kind);
      const peopleOk = peopleMatch(row, wantedBy, wantedOwners);
      const epicOk = wantedEpics.length === 0 || wantedEpics.includes(epic);
      if (kindOk && peopleOk && epicOk) matching += n;
    }
    // The search reads text the grouped read does not, so it counts apart.
    if ((filter.words ?? []).length > 0) {
      const where = closedWhere(productId, filter);
      matching = Number(
        ((await db.prepare(`SELECT COUNT(*) AS n FROM todos WHERE ${where.sql}`).get(...where.args)) as { n: number | string }).n,
      );
    }
    return { matching, kinds, by, owners, names, epics };
  }

  /**
   * Epic id → how many members it has and how many are closed, in one
   * grouped read (AFK-724): what a pill's `N of M done` counts, without
   * reading the members. An epic with none is absent.
   */
  async function epicMemberCounts(epicIds: string[]): Promise<Record<string, { members: number; done: number }>> {
    const out: Record<string, { members: number; done: number }> = {};
    if (epicIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT epic_id, COUNT(*) AS members, COUNT(*) FILTER (WHERE state = 'closed') AS done FROM todos
          WHERE epic_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          GROUP BY epic_id`,
      )
      .all(JSON.stringify([...new Set(epicIds)]))) as { epic_id: string; members: number | string; done: number | string }[];
    for (const r of rows) out[r.epic_id] = { members: Number(r.members), done: Number(r.done) };
    return out;
  }

  /**
   * Find todos by content. A LIKE scan rather than an FTS5 table with its
   * three triggers, because one product's todo list is a few hundred rows and
   * the ceremony would buy nothing at that size; promotable to FTS5 behind
   * this same signature if that ever stops being true.
   *
   * Terms are ANDed across title and body, and closed todos are searched
   * alongside open ones — "has this already been done, or already been
   * decided against?" is most of why anyone searches a todo list.
   *
   * A null productId searches every product's list at once, which is what
   * `search_todos`' `everywhere` is — the same widening `searchDocs` already
   * has, and the same question: has anyone, anywhere, already filed this?
   * Hits read as a list does: open before closed, open ones newest filed
   * first and closed ones newest closed first.
   * Several ids search those lists (AFK-993: what a session's reach covers,
   * filtered here rather than after).
   */
  async function searchTodos(
    productId: string | null | string[],
    queryText: string,
    limit = 20,
  ): Promise<TodoSearchHit[]> {
    const terms = queryText.split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const lists = productId === null ? [] : Array.isArray(productId) ? productId : [productId];
    const where =
      productId === null ? "1 = 1" : lists.length === 0 ? "1 = 0" : `product_id IN (${lists.map(() => "?").join(", ")})`;
    const rows = (await db
      .prepare(
        `SELECT * FROM todos
          WHERE ${where}
           AND ${terms.map(() => `${HAYSTACK} ILIKE ? ESCAPE '\\'`).join(" AND ")}
         ORDER BY CASE state WHEN 'open' THEN 0 ELSE 1 END, CASE WHEN state = 'closed' THEN closed_at END DESC NULLS LAST, ${NEWEST_FILED}
         LIMIT ?`,
      )
      .all(
        ...lists,
        ...terms.map(likeContains),
        limit,
      )) as TodoRow[];
    return rows.map((r) => ({ ...toTodo(r), snippet: snippet(`${r.title} ${r.body}`, terms) }));
  }

  /**
   * Every todo whose title or body names this ref — every product, this one
   * included, minus the todo itself.
   *
   * Global because a ref is globally unique: idx_todos_ref is UNIQUE and
   * numbers are never reused (ref_counters in identity.ts), so there is no
   * second AFK-7 anywhere for this to confuse. Product-scoping it would hide
   * the one case you cannot guess at — another product's todo citing this one.
   *
   * LIKE narrows, the boundary decides: `%AFK-7%` also matches AFK-70 and
   * AFK-71, and only `mentionsRef` knows the difference. Ordered as
   * searchTodos orders its hits, so no caller re-sorts.
   */
  async function listTodosMentioning(ref: string, excludeTodoId: string): Promise<Todo[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM todos
          WHERE id <> ? AND ${HAYSTACK} ILIKE ? ESCAPE '\\'
          ORDER BY CASE state WHEN 'open' THEN 0 ELSE 1 END, CASE WHEN state = 'closed' THEN closed_at END DESC NULLS LAST, ${NEWEST_FILED}`,
      )
      .all(excludeTodoId, likeContains(ref))) as TodoRow[];
    return rows
      .map(toTodo)
      .filter((t) => mentionsRef(`${t.title} ${t.body}`, ref));
  }

  /**
   * A todo's filing time is its place: inside a Roadmap row the oldest filed
   * starts first, and the lists people read show the newest first
   * (AFK-2910).
   *
   * `filedBy` has no default and sits ahead of the body, because who is
   * filing is as much a part of a todo as what it says, and the one way this
   * column can go wrong is a surface that forgets to say. There is no
   * inferring it here: the store cannot see whether an HTTP request or a tool
   * call reached it, so the caller states it or does not compile.
   */
  async function createTodo(
    productId: string,
    title: string,
    filedBy: TodoFiledBy,
    body = "",
    /** A day it is not work before — see `setTodoSurfacesOn`. */
    surfacesOn: string | null = null,
  ): Promise<Todo> {
    // updated_at is named with the very expression the created_at default
    // uses: Postgres evaluates statement_timestamp() once per statement, so
    // the two are equal to the millisecond by construction — which is what
    // lets strict inequality mean "edited" with no grace window anywhere
    // above. Filing a todo places it, so ranked_at is the same instant.
    // One statement after the prefix (AFK-727): the ref taken and the row
    // written together, and nothing at all — not even
    // a number burnt — for a product that does not exist.
    const { prefix } = await identity.prefixAt({ productId });
    const row = (await db
      .prepare(
        `WITH product AS (SELECT id FROM products WHERE id = @productId),
              ref AS (
                INSERT INTO ref_counters (prefix, next) SELECT @prefix, 2 FROM product
                ON CONFLICT(prefix) DO UPDATE SET next = ref_counters.next + 1
                RETURNING next
              )
         INSERT INTO todos (id, ref, product_id, title, body, creator, creator_session_id, creator_part, creator_person_id, creator_person_name, owner_person_id, owner_person_name, surfaces_on, updated_at, ranked_at)
         SELECT @id, @prefix || '-' || (ref.next - 1), @productId, @title, @body,
                @creator, @sessionId, @part, @personId, @personName, @ownerId, @ownerName, @surfacesOn::date, statement_timestamp(), statement_timestamp()
           FROM ref
         RETURNING *`,
      )
      .get({
        id: randomUUID(),
        prefix,
        productId,
        title,
        body,
        creator: filedBy.creator,
        sessionId: filedBy.sessionId ?? null,
        part: filedBy.part ?? null,
        personId: filedBy.person?.id ?? null,
        personName: filedBy.person?.name ?? null,
        ownerId: ownerOfFiling(filedBy)?.id ?? null,
        ownerName: ownerOfFiling(filedBy)?.name ?? null,
        surfacesOn,
      })) as TodoRow | undefined;
    if (!row) throw new Error(`no product ${productId}`);
    return toTodo(row);
  }

  /**
   * Run a filing's writes in one transaction (AFK-3142): the todo and what
   * it is filed with, needs, epic, incident, wait and milestone, so its
   * history's filing entry carries all of them. Only store writes go in
   * `fn`: a timer set inside keeps the transaction's context past its commit.
   */
  async function inFiling<T>(fn: () => Promise<T>): Promise<T> {
    return await db.transaction(fn)();
  }

  /**
   * The todos each of these sessions filed, keyed by session id, oldest first —
   * a session that filed nothing is absent. Read off `creator_session_id`, on
   * whichever product the todo landed: an exploration's yield (AFK-148).
   *
   * Whole rows rather than refs, because Activity draws where each one is now
   * and offers Start and Do on it (AFK-151); the Explorations tab reads the
   * refs off them.
   */
  async function todosFiledBy(sessionIds: string[]): Promise<Record<string, Todo[]>> {
    const out: Record<string, Todo[]> = {};
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT * FROM todos
          WHERE creator_session_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          -- Two filed in one millisecond keep the order they were filed in:
          -- by their refs' numbers, which are minted in that order.
          ORDER BY created_at, substring(ref from '[0-9]+$')::int`,
      )
      .all(JSON.stringify(sessionIds))) as TodoRow[];
    for (const row of rows) {
      const todo = toTodo(row);
      (out[todo.creatorSessionId!] ??= []).push(todo);
    }
    return out;
  }

  /**
   * The refs and products of the todos each of these sessions filed, in the
   * order `todosFiledBy` gives them: what a row on Explorations names
   * (AFK-8570), without the words, which a look read from TOAST for every
   * todo a page's explorations ever filed.
   */
  async function todoRefsFiledBy(sessionIds: string[]): Promise<Record<string, { ref: string; productId: string }[]>> {
    const out: Record<string, { ref: string; productId: string }[]> = {};
    if (sessionIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT creator_session_id, ref, product_id FROM todos
          WHERE creator_session_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY created_at, substring(ref from '[0-9]+$')::int`,
      )
      .all(JSON.stringify(sessionIds))) as { creator_session_id: string; ref: string; product_id: string }[];
    for (const row of rows) (out[row.creator_session_id] ??= []).push({ ref: row.ref, productId: row.product_id });
    return out;
  }

  /**
   * The members of each of these epics, keyed by epic id, open first newest
   * filed first and then closed newest-closed first, as a product's list reads —
   * on whichever product each member sits. An epic with none is absent.
   * Each member as a list reads it, without its words (AFK-1814): the epic
   * pane draws none of them, and they were most of what it read.
   */
  async function todosInEpics(epicIds: string[]): Promise<Record<string, ListedTodo[]>> {
    const out: Record<string, ListedTodo[]> = {};
    if (epicIds.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT ${LISTED} FROM todos
          WHERE epic_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
          ORDER BY CASE state WHEN 'open' THEN 0 ELSE 1 END, CASE WHEN state = 'closed' THEN closed_at END DESC NULLS LAST, ${NEWEST_FILED}`,
      )
      .all(JSON.stringify(epicIds))) as TodoRow[];
    for (const row of rows) {
      const todo = toListedTodo(row);
      (out[todo.epicId!] ??= []).push(todo);
    }
    return out;
  }

  /**
   * The one write path for a todo's text, and therefore the one place
   * updated_at moves — and only when the text actually differs. The diff
   * matters: the todo PATCH route calls this on every request, state-only and
   * kind-only ones included, with title and body undefined — "the UPDATE ran"
   * must never be what "edited" means.
   *
   * `ifBody` makes the write a compare-and-swap (AFK-654): it lands only
   * while the body is still the one the caller read, and null comes back
   * when it is not — `edit_todo` applies its edit to a body it read, and an
   * edit written over a body changed since would quietly undo the change.
   */
  async function updateTodo(
    by: TodoActor | null,
    id: string,
    patch: { title?: string; body?: string },
    { ifBody }: { ifBody?: string } = {},
  ): Promise<Todo | null> {
    return (await writeTodoText(by, id, patch, { ifBody })).todo;
  }

  /**
   * `updateTodo`, saying whether it wrote — which is what `store/bound/todo-writes.ts` asks the
   * classifier on, without a read of its own first (AFK-727).
   *
   * One guarded UPDATE (AFK-727): only the fields patched are written, each
   * from its own parameter, and only where the text differs, so a field read
   * and written back never overwrites `appendTodoBody`'s line landed in
   * between, and the compare is in the UPDATE for the same reason. The todo
   * is read only where nothing was written, to tell a missing todo and a
   * stale body from a save that changed nothing.
   */
  async function writeTodoText(
    by: TodoActor | null,
    id: string,
    patch: { title?: string; body?: string },
    { ifBody }: { ifBody?: string } = {},
  ): Promise<{ todo: Todo | null; changed: boolean }> {
    const title = patch.title ?? null;
    const body = patch.body ?? null;
    const row = (await db
      .prepare(
        `UPDATE todos SET title = COALESCE(?::text, title), body = COALESCE(?::text, body),
                          updated_at = statement_timestamp()
          WHERE ${BY_KEY} ${ifBody === undefined ? "" : "AND body = ?::text"}
            AND (title IS DISTINCT FROM COALESCE(?::text, title) OR body IS DISTINCT FROM COALESCE(?::text, body))
            AND ${BY_SET}
          RETURNING *`,
      )
      .get(title, body, ...byKey(id), ...(ifBody === undefined ? [] : [ifBody]), title, body, byParam(by))) as
      | TodoRow
      | undefined;
    if (row) return { todo: toTodo(row), changed: true };
    const todo = await getTodo(id);
    if (!todo || (ifBody !== undefined && todo.body !== ifBody)) return { todo: null, changed: false };
    return { todo, changed: false };
  }

  /**
   * Add a paragraph to the end of a todo's body (AFK-654) — the platform's
   * dated lines, a readiness check's finding — in one UPDATE that reads the
   * body as it is at the write, so an edit made since the caller last read
   * it is kept. Moves `updated_at`, as any change to the text does.
   */
  async function appendTodoBody(by: TodoActor | null, id: string, text: string): Promise<Todo | null> {
    const row = (await db
      .prepare(`UPDATE todos SET body = ${BODY_APPENDED}, updated_at = statement_timestamp() WHERE ${BY_KEY} AND ${BY_SET} RETURNING *`)
      .get(text, text, ...byKey(id), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * Write what done looks like for this todo (AFK-375) — the product
   * manager's own call, through `set_acceptance`. Trimmed empty reads as
   * cleared, the same idiom an epic's body uses, since a rewrite that shows
   * an old criterion was wrong may have nothing to put in its place yet.
   * Does not move `updated_at`: this is not the todo's own text, and a Do
   * reading "never edited" should still see that. `onlyWhereNone` writes
   * only on an open todo with no criteria, in the same statement, so a
   * write or a close since the caller read it stands (AFK-5443).
   */
  async function setTodoAcceptance(by: TodoActor | null, id: string, text: string, opts: { onlyWhereNone?: boolean } = {}): Promise<Todo | null> {
    const trimmed = text.trim();
    const none = opts.onlyWhereNone ? ` AND state = 'open' AND (acceptance IS NULL OR acceptance = '')` : "";
    // A rewrite re-asks the readiness check (AFK-527): it read the Setup
    // line and criteria this replaces, and a new one may need something new.
    // So it ends a deferral too (AFK-1677): the new criteria may not wait.
    await db.prepare(
      `DELETE FROM readiness_deferrals
        WHERE todo_id IN (SELECT id FROM todos WHERE ${BY_KEY} AND acceptance IS DISTINCT FROM ?::text${none})`,
    ).run(...byKey(id), trimmed === "" ? null : trimmed);
    const row = (await db
      .prepare(
        `UPDATE todos SET acceptance = ?,
                          readiness_checked_at = CASE WHEN acceptance IS NOT DISTINCT FROM ?::text THEN readiness_checked_at END,
                          readiness_woken_at = CASE WHEN acceptance IS NOT DISTINCT FROM ?::text THEN readiness_woken_at END
          WHERE ${BY_KEY}${none} AND ${BY_SET} RETURNING *`,
      )
      .get(
        trimmed === "" ? null : trimmed,
        trimmed === "" ? null : trimmed,
        trimmed === "" ? null : trimmed,
        ...byKey(id),
        byParam(by),
      )) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * Mark this todo an incident with its filer's one line on what is live
   * and broken now, or clear the mark with null (AFK-1181). Trimmed empty
   * reads as cleared. Rewording keeps when it was first marked. Does not
   * move `updated_at`, as acceptance does not: it is not the todo's text.
   */
  async function setTodoIncident(by: TodoActor | null, id: string, line: string | null): Promise<Todo | null> {
    const trimmed = line?.trim() || null;
    const row = (await db
      .prepare(
        `UPDATE todos SET incident = ?::text,
                          incident_at = CASE WHEN ?::text IS NULL THEN NULL
                                             ELSE COALESCE(incident_at, statement_timestamp()) END
          WHERE ${BY_KEY} AND ${BY_SET} RETURNING *`,
      )
      .get(trimmed, trimmed, ...byKey(id), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * Closing records an outcome — 'done' when the work landed, 'wont_do' when
   * it was decided against — because a bare "closed" reads as delivered to
   * whoever finds the todo later. The *why* still goes in the body or
   * nowhere; the outcome only says which. Reopening clears it, since an open
   * todo has no outcome yet by definition, and leaves the todo in its filing
   * place (AFK-2910).
   *
   * Reopening also takes it off Activity: a reopened todo is one nobody has
   * pressed Start on since it became current again, and Start is right there —
   * so it goes back to its product's plain list
   * under your own hand. The rule lives here rather than in either caller,
   * which is what makes the PATCH route and the `close_todo` tool agree about
   * it without either knowing Activity exists (ADR 0002).
   *
   * A person's reopen stops the todo, naming them (AFK-1271), so nothing
   * starts it until a person lifts the stop or starts it. A session's reopen
   * passes `stop: false` (AFK-5676): it comes back unstopped, and starts at
   * its place in the order where it has one.
   */
  async function setTodoState(
    by: TodoActor | null,
    id: string,
    state: "open" | "closed",
    outcome: TodoOutcome = "done",
    /** Who closed it (AFK-790): 'user', 'check', or the closing session's id; null where nothing says. */
    closedBy: string | null = null,
    /** The person who closed it (AFK-1036) or reopened it (AFK-1271), where a person did. */
    person: Actor | null = null,
    /** Reopening: whether it stamps a stop (AFK-1184); a session's reopen does not (AFK-5676). */
    stop = true,
  ): Promise<Todo | null> {
    // One statement either way (AFK-727). A reopened todo keeps its filing
    // place (AFK-2910).
    const row = (await (state === "closed"
      ? // Closing takes any schedule, ice, stop or place in upkeep's order
        // off with it — the CHECKs refuse a closed todo that carries a
        // schedule or ice — because a finished todo has no day left to wait
        // for, and a reopened one comes back current.
        db
          .prepare(
            `UPDATE todos SET state = 'closed', outcome = ?, closed_by = ?, closed_by_person_id = ?, closed_by_person_name = ?,
                              surfaces_on = NULL, iced_at = NULL, awaits = NULL,
                              stopped_at = NULL, stopped_by_person_id = NULL, stopped_by_person_name = NULL, upkeep_position = NULL, ${NO_WAIT}, closed_at = statement_timestamp()
              WHERE ${BY_KEY} AND ${BY_SET} RETURNING *`,
          )
          .get(outcome, closedBy, person?.id ?? null, person?.name ?? null, ...byKey(id), byParam(by))
      : db
          .prepare(
            `UPDATE todos SET state = 'open', outcome = NULL, closed_at = NULL, closed_by = NULL, closed_by_person_id = NULL, closed_by_person_name = NULL,
                              on_activity_at = NULL, incident = NULL, incident_at = NULL, ${RANKED_NOW},
                              -- Stopped until a person lifts it or starts it (AFK-1184), unless a session reopened it (AFK-5676).
                              stopped_at = CASE WHEN ?::boolean THEN statement_timestamp() END,
                              stopped_by_person_id = CASE WHEN ?::boolean THEN ?::text END,
                              stopped_by_person_name = CASE WHEN ?::boolean THEN ?::text END
              WHERE ${BY_KEY} AND ${BY_SET} RETURNING *`,
          )
          .get(stop, stop, person?.id ?? null, stop, person?.name ?? null, ...byKey(id), byParam(by)))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * Reopen a finding a finder met again (AFK-4686): one held closed at
   * upkeep's filing floor, or closed by upkeep's expiry, whose `closed_by`
   * is one of `closers`. Like a session's reopen it sets no stop, so
   * the todo goes back into upkeep for the Delivery lead to score, with the
   * finder's dated line appended. One statement, holding only while the
   * todo is still closed by one of them; null where it no longer is.
   */
  async function reopenHeldFinding(by: TodoActor | null, id: string, line: string, closers: readonly string[]): Promise<Todo | null> {
    const row = (await db
      .prepare(
        `UPDATE todos SET state = 'open', outcome = NULL, closed_at = NULL, closed_by = NULL, closed_by_person_id = NULL, closed_by_person_name = NULL,
                          on_activity_at = NULL, incident = NULL, incident_at = NULL, ${RANKED_NOW},
                          body = ${BODY_APPENDED}, updated_at = statement_timestamp()
          WHERE ${BY_KEY} AND state = 'closed' AND closed_by IN (SELECT json_array_elements_text(?::json)) AND ${BY_SET} RETURNING *`,
      )
      .get(line, line, ...byKey(id), JSON.stringify(closers), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * The people a todo's acts record (AFK-1036): who filed it by hand,
   * closed it and handed it back.
   */
  async function todoPeople(id: string): Promise<TodoPeople | null> {
    const r = (await db.prepare(`SELECT creator_person_id, creator_person_name, closed_by_person_id, closed_by_person_name, handed_back_by_person_id, handed_back_by_person_name FROM todos WHERE ${BY_KEY}`).get(...byKey(id))) as Record<string, string | null> | undefined;
    return r ? peopleOfTodoRow(r) : null;
  }

  /**
   * Make a person this todo's owner, or nobody (AFK-1040): an Admin's
   * reassignment, or the first answer taking unowned work. With `onlyIf` true
   * it writes only where nobody owns it yet, so two first answers racing
   * leave the first one's. With `{ from }` it writes only where the owner
   * is still that person, or nobody for null, so two assigns at once leave
   * the first one's (AFK-13841). The todo as it stands after, or null for none.
   */
  async function setTodoOwner(by: TodoActor | null, id: string, owner: Actor | null, onlyIf: OwnerIf = false): Promise<Todo | null> {
    const from = ownerFrom(onlyIf);
    await db
      .prepare(`UPDATE todos SET owner_person_id = ?, owner_person_name = ? WHERE ${BY_KEY}${from === undefined ? "" : " AND owner_person_id IS NOT DISTINCT FROM ?::text"} AND ${BY_SET}`)
      .run(owner?.id ?? null, owner?.name ?? null, ...byKey(id), ...(from === undefined ? [] : [from]), byParam(by));
    return getTodo(id);
  }

  /**
   * Pin a todo's Do to an account, or give it back to its product's pool
   * (null, AFK-7264). The route that calls it checks who may and which
   * account; this only writes. The todo as it stands after, or null for none.
   */
  async function setTodoAccount(by: TodoActor | null, id: string, accountId: string | null): Promise<Todo | null> {
    // A move off the account clears its Kiro model (AFK-8575): another seat may not serve it.
    await db
      .prepare(
        `UPDATE todos SET account_id = ?, account_model = CASE WHEN account_id IS NOT DISTINCT FROM ?::text THEN account_model END
         WHERE ${BY_KEY} AND ${BY_SET}`,
      )
      .run(accountId, accountId, ...byKey(id), byParam(by));
    return getTodo(id);
  }

  /**
   * Name the Kiro model a pinned todo's Do runs on, or clear it with null
   * (AFK-8575), only while the todo is still pinned to `accountId`, the
   * account the caller checked the model against: a pin moved meanwhile
   * leaves it unwritten. The route checks who may and the seat; this only
   * writes. Whether it wrote.
   */
  async function setTodoAccountModel(by: TodoActor | null, id: string, accountId: string, model: string | null): Promise<boolean> {
    return (
      await db
        .prepare(`UPDATE todos SET account_model = ? WHERE ${BY_KEY} AND account_id = ?::text AND ${BY_SET}`)
        .run(model, ...byKey(id), accountId, byParam(by))
    ).changes > 0;
  }

  /**
   * Whether this todo's Dos reach afk's tools as a shell command (AFK-7507),
   * or null for no such todo. Read apart from the todo's row, since only a
   * Do's spawn and the todo page's Tools row read it.
   */
  async function todoToolsByCommand(id: string): Promise<boolean | null> {
    const row = (await db.prepare(`SELECT tools_by_command FROM todos WHERE ${BY_KEY}`).get(...byKey(id))) as { tools_by_command: boolean } | undefined;
    return row ? row.tools_by_command === true : null;
  }

  /**
   * Set it (AFK-7507). The route that calls it checks who may; this only
   * writes. What it now reads, or null for no such todo.
   */
  async function setTodoToolsByCommand(by: TodoActor | null, id: string, byCommand: boolean): Promise<boolean | null> {
    await db.prepare(`UPDATE todos SET tools_by_command = ? WHERE ${BY_KEY} AND ${BY_SET}`).run(byCommand, ...byKey(id), byParam(by));
    return todoToolsByCommand(id);
  }

  /** Who closed each of these todos, where anything recorded it (AFK-790). */
  async function todoClosers(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = (await db
      .prepare("SELECT id, closed_by FROM todos WHERE closed_by IS NOT NULL AND id IN (SELECT json_array_elements_text(?::json))")
      .all(JSON.stringify(ids))) as { id: string; closed_by: string }[];
    return new Map(rows.map((r) => [r.id, r.closed_by]));
  }

  /**
   * Put a todo on Activity, or take it off — the platform's one durable fact
   * about the board (ADR 0002).
   *
   * A timestamp rather than a flag because the column is also the fallback
   * answer to "how long has this card been here", for a card no session has
   * ever run on. Putting on is idempotent in effect but not in value: pressing
   * Start on a todo already marked re-stamps it, which is the honest reading —
   * this is when a human last put it on the board.
   *
   * Neither knows anything about stages or sessions. What follows
   * from the mark is `activity.ts`'s, and what acts on it is the manager's.
   */
  async function setTodoOnActivity(
    by: TodoActor | null,
    id: string,
    on: boolean,
    /** Taking it off: who stopped it (AFK-1271), as the SQLite store's. */
    person: Actor | null = null,
    /** Taking it off: false leaves it unstopped, as End it in the Inbox does (AFK-5675). */
    stop = true,
  ): Promise<Todo | null> {
    // One statement either way (AFK-727).
    if (!on) {
      // Back to the backlog in its filing place, but freshly handled: a card
      // that sat on Activity for weeks is not stale for it (AFK-220). A
      // person took it off, so it is held out of the order until a person
      // starts it again (AFK-1184): a stop is final, as using up the Ready
      // mark made it. Without the stop it keeps its place, and the sweep
      // starts it again at its turn (AFK-5675).
      const stamp = stop
        ? `, stopped_at = CASE WHEN state = 'open' THEN statement_timestamp() ELSE stopped_at END,
           stopped_by_person_id = CASE WHEN state = 'open' THEN ? ELSE stopped_by_person_id END,
           stopped_by_person_name = CASE WHEN state = 'open' THEN ? ELSE stopped_by_person_name END`
        : "";
      const row = (await db
        .prepare(`UPDATE todos SET on_activity_at = NULL, incident = NULL, incident_at = NULL, ${NO_WAIT}, ${RANKED_NOW}${stamp}
                   WHERE ${BY_KEY} AND ${BY_SET} RETURNING *`)
        .get(...(stop ? [person?.id ?? null, person?.name ?? null] : []), ...byKey(id), byParam(by))) as TodoRow | undefined;
      return row ? toTodo(row) : null;
    }
    // Starting a scheduled todo early is what makes it current, so it stops
    // waiting for its day (AFK-153); it keeps its filing place, as every todo
    // does (AFK-2910). Working an iced todo thaws it (AFK-201). A start
    // ends a stop's hold (AFK-1184): only a person's Start or Lift the stop
    // (AFK-5674) can meet one, since the sweep never starts a stopped todo. A Do that ends without
    // closing leaves a parked card on Activity, which the sweep never
    // restarts. A Start is also the wait ending by hand, so a rest it
    // finds is over (AFK-407).
    const row = (await db
      .prepare(
        `UPDATE todos SET on_activity_at = statement_timestamp(),
                          surfaces_on = NULL, iced_at = NULL, stopped_at = NULL, stopped_by_person_id = NULL, stopped_by_person_name = NULL, ${STARTED_PAST_AWAIT},
                          ${NO_WAIT}
          WHERE ${BY_KEY} AND ${BY_SET} RETURNING *`,
      )
      .get(...byKey(id), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * Take a Done card off Activity (ADR 0004), for the sweep: as
   * `setTodoOnActivity(id, false)` does, but only while the todo is still
   * closed with the `closed_at` the sweep judged (AFK-654). A todo reopened,
   * or reopened and started again, while the sweep scanned the repos stays
   * where it is, and null says so.
   */
  async function takeClosedOffActivity(by: TodoActor | null, id: string, closedAt: string | null): Promise<Todo | null> {
    const row = (await db
      .prepare(
        `UPDATE todos SET on_activity_at = NULL, ${NO_WAIT}, ${RANKED_NOW}
          WHERE ${BY_KEY} AND state = 'closed' AND closed_at IS NOT DISTINCT FROM ?::timestamptz AND on_activity_at IS NOT NULL
            AND ${BY_SET}
          RETURNING *`,
      )
      .get(...byKey(id), closedAt, byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * A Do's wait on the clock (AFK-407): `at` and `why` on the todo, both
   * written or both cleared. `missed` is the third shape — the time cleared
   * and the why rewritten to say the revive could not happen, which is what
   * the card reads until a start or a message clears it. Every shape takes
   * any event wait with it (AFK-472): a todo waits on one thing at a time.
   */
  async function setTodoRest(
    by: TodoActor | null,
    id: string,
    rest: { at: string; why: string; for: RestPurpose } | { missed: string } | null,
    opts: { newWait?: boolean } = {},
  ): Promise<Todo | null> {
    if (rest === null) {
      const row = (await db
        .prepare(`UPDATE todos SET ${NO_WAIT} WHERE ${BY_KEY} AND ${BY_SET} RETURNING *`)
        .get(...byKey(id), byParam(by))) as TodoRow | undefined;
      return row ? toTodo(row) : null;
    }
    // A missed rest keeps no purpose: nothing will wake it, whatever it was for.
    const [at, why, purpose] = "missed" in rest ? [null, rest.missed, null] : [rest.at, rest.why, rest.for];
    // A run of clock rests keeps when it began (AFK-1924), whatever each
    // rest's words: one starts afresh on a card new to Activity, after an
    // event wait (which cleared it), or where the Do says its wait is new.
    const row = (await db
      .prepare(
        `UPDATE todos SET rest_at = ?, rest_why = ?, rest_for = ?, wait_on = NULL, wait_met_at = NULL, park_surfaced_at = NULL,
                          rest_since = CASE WHEN ? OR rest_since IS NULL OR rest_since < on_activity_at
                                            THEN statement_timestamp() ELSE rest_since END
          WHERE ${BY_KEY} AND ${BY_SET} RETURNING *`,
      )
      .get(at, why, purpose, opts.newWait === true, ...byKey(id), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * The rests a cell's pause or the kill switch left, told again once what
   * held them has changed (AFK-14619): each open rest on Activity whose line
   * is one of `from` reads `to`, its time, purpose and run kept, so it stays
   * due as it was. `when` is read in the same statement, so a pause or an
   * engagement written meanwhile wins: `cell` holds the rest only where that
   * cell's pause holds revives (at `turn` or `now`) exactly as `held` says,
   * and `released` only where the kill switch isn't engaged. The refs it told.
   */
  async function retellRests(
    by: TodoActor | null,
    from: readonly string[],
    to: string,
    when: { cell: string; held: boolean } | { released: true },
  ): Promise<string[]> {
    const [cond, args] =
      "cell" in when
        ? [`${when.held ? "" : "NOT "}EXISTS (SELECT 1 FROM cells WHERE id = ? AND paused_strength IN ('turn', 'now'))`, [when.cell]]
        : [`COALESCE((SELECT act FROM kill_switch_acts ORDER BY seq DESC LIMIT 1), 'release') = 'release'`, []];
    const rows = (await db
      .prepare(
        `UPDATE todos SET rest_why = ?
          WHERE state = 'open' AND on_activity_at IS NOT NULL AND rest_at IS NOT NULL
            AND rest_why = ANY(SELECT json_array_elements_text(?::json))
            AND ${cond}
            AND ${BY_SET}
          RETURNING ref`,
      )
      .all(to, JSON.stringify(from), ...args, byParam(by))) as { ref: string }[];
    return rows.map((r) => r.ref);
  }

  /**
   * A Do's wait on an event (AFK-472): what it waits on, and its why in
   * `rest_why` beside it, so the card reads one line whichever kind of wait
   * it is. Replaces any clock rest, and ends a run of them (AFK-1924):
   * `wait_set_at` is when this wait was written.
   */
  async function setTodoWait(by: TodoActor | null, id: string, wait: { on: TodoWait; why: string }): Promise<Todo | null> {
    const row = (await db
      .prepare(
        `UPDATE todos SET rest_at = NULL, rest_why = ?, rest_for = NULL, wait_on = ?, wait_met_at = NULL, park_surfaced_at = NULL,
                          rest_since = NULL, wait_set_at = statement_timestamp()
          WHERE ${BY_KEY} AND ${BY_SET} RETURNING *`,
      )
      .get(wait.why, JSON.stringify(wait.on), ...byKey(id), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /** The park sweep saw this todo's tier wait met. Idempotent: the first stamp stands. */
  async function markWaitMet(id: string): Promise<void> {
    await db.prepare(
      `UPDATE todos SET wait_met_at = statement_timestamp()
        WHERE ${BY_KEY} AND wait_on IS NOT NULL AND wait_met_at IS NULL`,
    ).run(...byKey(id));
  }

  /**
   * The lander's word on a Do's landing wait (AFK-2290): `patch` merged into
   * the wait where it is still on that landing and unmet — the push it
   * stamps, or how the landing ended — and the wait stamped met with it where
   * `met`. Whether it wrote: a wait already met, or moved on, stands. A wait
   * stamped only for answers owed (`markAnswersDue`), carrying no outcome,
   * is unmet, so its end is still written (AFK-12863).
   */
  async function stampLandingWait(by: TodoActor | null, id: string, landingId: string, patch: Record<string, unknown>, met: boolean): Promise<boolean> {
    return (
      await db
        .prepare(
          `UPDATE todos SET wait_on = wait_on || ?::jsonb,
                            wait_met_at = CASE WHEN ?::boolean THEN statement_timestamp() ELSE wait_met_at END
            WHERE ${BY_KEY} AND wait_on->>'kind' = 'landing' AND wait_on->>'landingId' = ? AND ${OWN_END_UNMET} AND ${BY_SET}`,
        )
        .run(JSON.stringify(patch), met, ...byKey(id), landingId, byParam(by))
    ).changes > 0;
  }

  /**
   * A Verify's verdict on a Do's verify wait (AFK-8526): `patch`, the
   * outcome and what the Do hears, merged into the wait where it is still on
   * that round and unmet, and the wait stamped met with it, in one write, so
   * `tellDo` and the park sweep's backstop never undo each other or a Start's
   * clear. Whether it wrote: a wait already met, or moved on, stands. A wait
   * stamped only for answers owed is unmet, as `stampLandingWait` reads it.
   */
  async function stampVerifyWait(by: TodoActor | null, id: string, verificationId: string, patch: Record<string, unknown>): Promise<boolean> {
    return (
      await db
        .prepare(
          `UPDATE todos SET wait_on = wait_on || ?::jsonb, wait_met_at = statement_timestamp()
            WHERE ${BY_KEY} AND wait_on->>'kind' = 'verify' AND wait_on->>'verificationId' = ? AND ${OWN_END_UNMET} AND ${BY_SET}`,
        )
        .run(JSON.stringify(patch), ...byKey(id), verificationId, byParam(by))
    ).changes > 0;
  }

  /**
   * A Do's Accepts settled (AFK-5505): `patch` merged into its `accepted`
   * wait, which is stamped met, where it is still unmet. Whether it wrote.
   */
  async function stampAcceptedWait(by: TodoActor | null, id: string, patch: Record<string, unknown>): Promise<boolean> {
    return (
      await db
        .prepare(
          `UPDATE todos SET wait_on = wait_on || ?::jsonb, wait_met_at = statement_timestamp()
            WHERE ${BY_KEY} AND wait_on->>'kind' = 'accepted' AND wait_met_at IS NULL AND ${BY_SET}`,
        )
        .run(JSON.stringify(patch), ...byKey(id), byParam(by))
    ).changes > 0;
  }

  /**
   * The park sweep's reading of a Do's own sandbox copy (AFK-10914): `patch`,
   * the copy's state and place in the queue where they changed, or how it
   * ended, merged into its `copy` wait where it is still on that copy and
   * unmet, and the wait stamped met with it where the patch says how it
   * ended. Whether it wrote.
   */
  async function stampCopyWait(by: TodoActor | null, id: string, group: string, patch: { state?: string; place?: number | null; outcome?: string }): Promise<boolean> {
    return (
      await db
        .prepare(
          `UPDATE todos SET wait_on = wait_on || ?::jsonb,
                            wait_met_at = CASE WHEN ?::boolean THEN statement_timestamp() ELSE wait_met_at END
            WHERE ${BY_KEY} AND wait_on->>'kind' = 'copy' AND wait_on->>'group' = ? AND wait_met_at IS NULL AND ${BY_SET}`,
        )
        .run(JSON.stringify(patch), patch.outcome !== undefined, ...byKey(id), group, byParam(by))
    ).changes > 0;
  }

  /**
   * A parked Do's wait on a held guardrail change (AFK-2863), told what it
   * waits on now: the amendment a widening waits on, or, with null, the
   * Security lead's verdict again, and no longer the standard's first draft
   * (AFK-5356). Whether a wait on that hold stood to write.
   */
  async function noteGuardrailWait(by: TodoActor | null, holdId: string, amendment: { ref: string; title: string } | null): Promise<boolean> {
    return (
      await db
        .prepare(
          `UPDATE todos SET wait_on = (wait_on - 'amendment' - 'draft') || ?::jsonb
            WHERE wait_on->>'kind' = 'guardrail' AND wait_on->>'holdId' = ? AND wait_met_at IS NULL AND ${BY_SET}`,
        )
        .run(JSON.stringify(amendment ? { amendment } : {}), holdId, byParam(by))
    ).changes > 0;
  }

  /**
   * The park sweep found this todo's wait can never be met (AFK-1924): the
   * questions it waited on withdrawn, the role it waited on off, the commit
   * it waited to see delivered gone from main. The reason goes into the wait
   * as `impossible`, which its revival reads back, and the wait is stamped
   * met so the ready sweep revives it. Idempotent: the first stamp stands.
   */
  async function markWaitImpossible(by: TodoActor | null, id: string, why: string): Promise<boolean> {
    return (
      await db
        .prepare(
          `UPDATE todos SET wait_on = wait_on || jsonb_build_object('impossible', ?::text), wait_met_at = statement_timestamp()
            WHERE ${BY_KEY} AND wait_on IS NOT NULL AND wait_met_at IS NULL AND ${BY_SET}`,
        )
        .run(why, ...byKey(id), byParam(by))
    ).changes > 0;
  }

  /**
   * How long each of these todos' Do has waited (AFK-1924), in one
   * statement: when its run of clock rests began, and when the event wait
   * standing now was written. Null where the release before wrote it.
   */
  async function parkAgesFor(ids: string[]): Promise<Map<string, { restSince: string | null; waitSetAt: string | null }>> {
    const out = new Map<string, { restSince: string | null; waitSetAt: string | null }>();
    if (ids.length === 0) return out;
    const rows = (await db
      .prepare(
        `SELECT id, rest_since, wait_set_at FROM todos
          WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)`,
      )
      .all(JSON.stringify([...new Set(ids)]))) as { id: string; rest_since: string | null; wait_set_at: string | null }[];
    for (const r of rows) out.set(r.id, { restSince: r.rest_since, waitSetAt: r.wait_set_at });
    return out;
  }

  /**
   * Answers a parked Do has not been told have arrived (AFK-589): the ready
   * sweep revives it with them, counted against the caps as a due rest is.
   * Whatever it was waiting on, they are what it hears; stamped whether or
   * not it named a wait, since a Do parked on nothing is still owed them.
   * An open need written since its Start holds a revive for saved peer
   * words, but not for the user's or a holder's answers (`listDueRests`,
   * AFK-8319).
   * Idempotent: the first stamp stands, and holds its place in line.
   */
  async function markAnswersDue(id: string, on?: TodoWait): Promise<void> {
    // With `on`, only while the wait is still that one (AFK-12863), as a stamp put back is.
    await db.prepare(
      `UPDATE todos SET wait_met_at = statement_timestamp()
        WHERE ${BY_KEY} AND wait_met_at IS NULL${on ? " AND wait_on = ?::jsonb" : ""}`,
    ).run(...byKey(id), ...(on ? [JSON.stringify(on)] : []));
  }

  /**
   * A parked Do's whole wait as it stands, for a revive to put back if its
   * process never comes up (AFK-548).
   */
  async function todoWaitOf(id: string): Promise<TodoWaitState | null> {
    const todo = await getTodo(id);
    if (!todo) return null;
    const { restAt, restWhy, restFor, waitOn, waitMetAt, parkSurfacedAt } = todo;
    return { restAt, restWhy, restFor, waitOn, waitMetAt, parkSurfacedAt };
  }

  /**
   * Take a Do's whole wait off its todo and hand back what it was, in one
   * write (AFK-4483): of two deliveries of one met wait — the sweep's to a
   * live Do and a revive, or two servers' sweeps — only one is handed it,
   * and the other reads null. Null too where the todo holds no wait.
   *
   * `keepOwnEnd` (AFK-12863), for a revive for what the Do is owed: its own
   * landing or Verify wait not yet ended stays on the todo, and only the due
   * stamp and the surfacing go, so that end still revives it, or parks it
   * again at its turn's end. What it hands back is the whole wait as it was.
   */
  async function claimTodoWait(by: TodoActor | null, id: string, opts: { keepOwnEnd?: boolean } = {}): Promise<TodoWaitState | null> {
    const row = (await db
      .prepare(
        `WITH old AS (
           SELECT * FROM todos
            WHERE ${BY_KEY}
              AND (rest_at IS NOT NULL OR rest_why IS NOT NULL OR wait_on IS NOT NULL OR wait_met_at IS NOT NULL OR park_surfaced_at IS NOT NULL)
              FOR UPDATE
         ), kept AS (
           SELECT old.id, (?::boolean AND old.wait_on->>'kind' IN ('landing', 'verify') AND old.wait_on->>'outcome' IS NULL) AS k FROM old
         ), cleared AS (
           UPDATE todos SET rest_at = CASE WHEN kept.k THEN todos.rest_at END, rest_why = CASE WHEN kept.k THEN todos.rest_why END,
                            rest_for = CASE WHEN kept.k THEN todos.rest_for END, wait_on = CASE WHEN kept.k THEN todos.wait_on END,
                            wait_met_at = NULL, park_surfaced_at = NULL
             FROM kept WHERE todos.id = kept.id AND ${BY_SET} RETURNING todos.id
         )
         SELECT old.* FROM old JOIN cleared ON cleared.id = old.id`,
      )
      .get(...byKey(id), !!opts.keepOwnEnd, byParam(by))) as TodoRow | undefined;
    if (!row) return null;
    const { restAt, restWhy, restFor, waitOn, waitMetAt, parkSurfacedAt } = toTodo(row);
    return { restAt, restWhy, restFor, waitOn, waitMetAt, parkSurfacedAt };
  }

  /** Put back a wait `todoWaitOf` read: a revive cleared it and its process never came up (AFK-548). */
  async function restoreTodoWait(by: TodoActor | null, id: string, wait: TodoWaitState): Promise<void> {
    await db.prepare(
      `UPDATE todos SET rest_at = ?, rest_why = ?, rest_for = ?, wait_on = ?, wait_met_at = ?, park_surfaced_at = ?
        WHERE ${BY_KEY} AND ${BY_SET}`,
    ).run(
      wait.restAt,
      wait.restWhy,
      wait.restFor,
      wait.waitOn === null ? null : JSON.stringify(wait.waitOn),
      wait.waitMetAt,
      wait.parkSurfacedAt,
      ...byKey(id),
      byParam(by),
    );
  }

  /** Undo `markParkSurfaced`: the filer it was put to never came up (AFK-548). */
  async function clearParkSurfaced(id: string): Promise<void> {
    await db.prepare(`UPDATE todos SET park_surfaced_at = NULL WHERE ${BY_KEY}`).run(...byKey(id));
  }

  /**
   * A session on this todo failed to come up (AFK-548): when, the line the
   * card reads, and one more on the count the backoff doubles on.
   */
  async function recordStartFailure(id: string, why: string): Promise<void> {
    await db.prepare(
      `UPDATE todos SET start_failed_at = statement_timestamp(), start_failed_why = ?,
                        start_failures = start_failures + 1
        WHERE ${BY_KEY}`,
    ).run(why, ...byKey(id));
  }

  /**
   * A Do's start on this todo was lost to a server restart before it came up
   * (AFK-3841): the line the card reads, and nothing the backoff doubles on.
   * The count stays as it was and the time is set only where none is, so the
   * next try is due at once: a lost first start has no count, and a lost
   * retry was made once its backoff had run.
   */
  async function recordLostStart(id: string, why: string): Promise<void> {
    await db.prepare(
      `UPDATE todos SET start_failed_at = COALESCE(start_failed_at, statement_timestamp()), start_failed_why = ?
        WHERE ${BY_KEY}`,
    ).run(why, ...byKey(id));
  }

  /** Forget a failed start: a Do came up, or a human started or readied it afresh (AFK-548). */
  async function clearStartFailure(id: string): Promise<void> {
    await db.prepare(`UPDATE todos SET ${NO_START_FAILURE} WHERE ${BY_KEY} AND start_failed_at IS NOT NULL`).run(
      ...byKey(id),
    );
  }

  /**
   * Stamp why the ready sweep passed this open incident over (AFK-3995):
   * written only where the line or its kind differs from what is there, and
   * `incident_wait_since` reset only where the kind does, so words that move
   * within one reason keep when it began. True where it wrote.
   */
  async function stampIncidentWait(id: string, wait: { kind: string; line: string }): Promise<boolean> {
    return (
      await db.prepare(
        `UPDATE todos SET incident_wait = ?, incident_wait_kind = ?,
                incident_wait_since = CASE WHEN incident_wait_kind IS DISTINCT FROM ?
                                           THEN statement_timestamp() ELSE incident_wait_since END
          WHERE ${BY_KEY} AND (incident_wait IS DISTINCT FROM ? OR incident_wait_kind IS DISTINCT FROM ?)`,
      ).run(wait.line, wait.kind, wait.kind, ...byKey(id), wait.line, wait.kind)
    ).changes > 0;
  }

  /**
   * Clear the stamp from every todo it no longer describes (AFK-3995): one
   * on Activity, unmarked or closed, and any `keep` doesn't name, which is
   * every open incident the sweep stamped this tick. The refs it cleared.
   */
  async function clearIncidentWaits(keep: readonly string[]): Promise<string[]> {
    const rows = (await db
      .prepare(
        `UPDATE todos SET incident_wait = NULL, incident_wait_kind = NULL, incident_wait_since = NULL
          WHERE incident_wait IS NOT NULL
            AND (incident_at IS NULL OR state <> 'open' OR on_activity_at IS NOT NULL
                 OR NOT (id = ANY(SELECT json_array_elements_text(?::json))))
          RETURNING ref`,
      )
      .all(JSON.stringify(keep))) as { ref: string }[];
    return rows.map((r) => r.ref);
  }

  /**
   * Why the sweep passes this open incident over, and since when (AFK-3995),
   * or null: it isn't one, is on Activity, or nothing has held it.
   */
  async function incidentWaitOf(id: string): Promise<{ line: string; kind: string; since: string } | null> {
    const row = (await db
      .prepare(
        `SELECT incident_wait, incident_wait_kind, incident_wait_since FROM todos
          WHERE ${BY_KEY} AND incident_wait IS NOT NULL AND incident_at IS NOT NULL
            AND state = 'open' AND on_activity_at IS NULL`,
      )
      .get(...byKey(id))) as
      | { incident_wait: string; incident_wait_kind: string; incident_wait_since: string }
      | undefined;
    return row ? { line: row.incident_wait, kind: row.incident_wait_kind, since: row.incident_wait_since } : null;
  }

  /**
   * Why the sweep passes each of these open incidents over, and since when
   * (AFK-3995), by id, for Plan's Incidents band and the Held pill
   * (AFK-4027): only those it has stamped. Nothing is read for no ids.
   */
  async function incidentWaitsOf(ids: readonly string[]): Promise<Map<string, { line: string; kind: string; since: string }>> {
    if (ids.length === 0) return new Map();
    const rows = (await db
      .prepare(
        `SELECT id, incident_wait, incident_wait_kind, incident_wait_since FROM todos
          WHERE id = ANY(SELECT json_array_elements_text(?::json)) AND incident_wait IS NOT NULL
            AND incident_at IS NOT NULL AND state = 'open' AND on_activity_at IS NULL`,
      )
      .all(JSON.stringify(ids))) as { id: string; incident_wait: string; incident_wait_kind: string; incident_wait_since: string }[];
    return new Map(rows.map((r) => [r.id, { line: r.incident_wait, kind: r.incident_wait_kind, since: r.incident_wait_since }]));
  }

  /**
   * Undo a sweep's start whose process never came up (AFK-548): off Activity
   * and back where the order had it, with no stop's hold — a failed spawn
   * holds nothing (AFK-1184). Only where it is still open and still on
   * Activity: a human who acted in the spawn window has decided for it.
   */
  async function requeueStart(by: TodoActor | null, id: string): Promise<void> {
    await db.prepare(
      `UPDATE todos SET on_activity_at = NULL, ${NO_WAIT}
        WHERE ${BY_KEY} AND state = 'open' AND on_activity_at IS NOT NULL AND ${BY_SET}`,
    ).run(...byKey(id), byParam(by));
  }

  /** Open todos on Activity carrying a failed start (AFK-548), for the sweep's retries. */
  async function listStartFailedTodos(): Promise<Todo[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM todos
          WHERE state = 'open' AND on_activity_at IS NOT NULL AND start_failed_at IS NOT NULL`,
      )
      .all()) as TodoRow[];
    return rows.map(toTodo);
  }

  /** Stamp that a Do parked here past a day was surfaced (AFK-472). */
  async function markParkSurfaced(id: string): Promise<void> {
    await db.prepare(
      `UPDATE todos SET park_surfaced_at = statement_timestamp() WHERE ${BY_KEY}`,
    ).run(...byKey(id));
  }

  /**
   * Every open todo on Activity whose wait is over by `now`, the
   * longest-due first — what the ready sweep revives before it starts
   * anything Ready. A clock rest whose hour has passed (AFK-407), a tier
   * wait the park sweep has stamped met, or a todo wait whose todo has
   * closed, whatever its outcome (AFK-472).
   *
   * A need written onto the todo since it went on Activity holds its revive
   * while that need is open, whoever wrote it (AFK-1921): each row says so in
   * `heldByNeeds`, and the predicate is otherwise unchanged, so the kill
   * switch's and a paused cell's rested lists still name a held rest, while
   * the ready sweep, the board and Place's closure leave it out. A `needs`
   * wait is nothing but that hold, so it is listed always and held until its
   * needs close. A need closed as won't do, written since then, makes a
   * parked or resting Do due whatever it waits on, and holds nothing: it
   * will never be met, so the Do is revived to re-plan. Needs written before
   * the card's last Start are ones a person started past (Start anyway).
   * Answers owed to the Do, the user's or a holder's, hold nothing either
   * (AFK-8319): a decision may change the need itself, so the Do hears them
   * now and parks on the need again if it still stands. Words a peer saved
   * for it stay held (AFK-2862).
   */
  async function listDueRests(now: string): Promise<DueRest[]> {
    const rows = (await db
      .prepare(
        `SELECT t.*,
                (EXISTS (${SINCE_START_NEEDS} AND w.state = 'open')
                 AND NOT EXISTS (${SINCE_START_NEEDS} AND w.state = 'closed' AND w.outcome = 'wont_do')
                 AND NOT ${owesAnswersSql("t.id")}) AS held_by_needs
           FROM todos t
          WHERE t.state = 'open' AND t.on_activity_at IS NOT NULL
            AND (
              (t.rest_at IS NOT NULL AND t.rest_at <= ?)
              OR t.wait_met_at IS NOT NULL
              OR (t.wait_on ->> 'kind' = 'todo'
                  AND EXISTS (SELECT 1 FROM todos w
                               WHERE w.id = t.wait_on ->> 'todoId' AND w.state = 'closed'))
              OR t.wait_on ->> 'kind' = 'needs'
              OR ((t.rest_at IS NOT NULL OR t.wait_on IS NOT NULL)
                  AND EXISTS (${SINCE_START_NEEDS} AND w.state = 'closed' AND w.outcome = 'wont_do'))
            )
          ORDER BY COALESCE(t.rest_at, t.wait_met_at, t.on_activity_at), ${T_OLDEST_FILED}`,
      )
      .all(now)) as (TodoRow & { held_by_needs: boolean })[];
    return rows.map((r) => ({ ...toTodo(r), heldByNeeds: !!r.held_by_needs }));
  }

  /**
   * Every open todo on Activity — the candidates for a parked Do, which the
   * park sweep narrows by what is live and what its sessions last did
   * (AFK-472). Open and marked is a handful of rows on any board.
   */
  async function listOpenOnActivity(): Promise<Todo[]> {
    const rows = (await db
      .prepare(`SELECT * FROM todos WHERE state = 'open' AND on_activity_at IS NOT NULL ORDER BY ${OLDEST_FILED}`)
      .all()) as TodoRow[];
    return rows.map(toTodo);
  }

  /**
   * Every todo carrying the mark, whatever product it belongs to and whether
   * it is open or closed — the whole of Activity's card set in one query.
   *
   * Global by construction: Activity is the one surface in the app that is
   * not scoped to a product, and scoping this would put an N+1 behind a page
   * that already reads every product to name its cards.
   */
  async function listTodosOnActivity(): Promise<ListedTodo[]> {
    const rows = (await db
      .prepare(`SELECT ${LISTED} FROM todos WHERE on_activity_at IS NOT NULL ORDER BY on_activity_at`)
      .all()) as TodoRow[];
    return rows.map(toListedTodo);
  }

  /**
   * Schedule an open todo for a day, or take its schedule off (AFK-153).
   *
   * A day is `YYYY-MM-DD`, and until it comes the todo is not work: every
   * surface that lists open todos sets it apart. Whether the day is after
   * today is the caller's to check, with `surfacesOnProblem`, because "today"
   * is a clock's answer and the store has none; what the store refuses is
   * what no clock makes right — a schedule on a closed todo. Whether anybody
   * is on the todo is the caller's too (`scheduleBlock`, AFK-417), because
   * liveness is the session manager's map and never a row (ADR 0003).
   *
   * Taking a schedule off is surfacing the todo, whoever does it — the sweep
   * on its day, or Surface now before it. It keeps its filing place, as every
   * todo does (AFK-2910), and is freshly handled.
   *
   * Scheduling an iced todo thaws it (AFK-201): a day is a plan, and a plan is
   * not the icebox. It takes a Ready mark off too (AFK-253): a todo waiting
   * for its day is not one to start now.
   *
   * `unstarted` is the caller's `scheduleBlock` made good at the write
   * (AFK-654): the todo's `on_activity_at` as the caller read it when it
   * found nobody on the todo. The day lands only while that still holds —
   * no Start since (a Start stamps `on_activity_at` afresh), no rest, no
   * wait — and is refused otherwise, so a Start between the check and the
   * write never leaves a scheduled card under a live Do (AFK-417).
   */
  async function setTodoSurfacesOn(
    by: TodoActor | null,
    id: string,
    day: string | null,
    unstarted?: { onActivityAt: string | null },
  ): Promise<Todo | null> {
    // One guarded UPDATE (AFK-727): what the schedule relies on is in its
    // WHERE. The todo is read only where nothing was written, to say why.
    if (day !== null) {
      const row = (await db
        .prepare(
          `UPDATE todos SET surfaces_on = ?, iced_at = NULL
            WHERE ${BY_KEY} AND state = 'open' ${unstarted ? UNSTARTED_AS_READ : ""} AND ${BY_SET}
            RETURNING *`,
        )
        .get(day, ...byKey(id), ...(unstarted ? [unstarted.onActivityAt] : []), byParam(by))) as TodoRow | undefined;
      if (row) return toTodo(row);
      const todo = await getTodo(id);
      if (!todo) return null;
      if (todo.state !== "open") throw new Error(`${todo.ref} is closed — only an open todo can be scheduled`);
      throw new Error(startedMeanwhile(todo.ref, "scheduled"));
    }
    const row = (await db
      .prepare(
        `UPDATE todos SET surfaces_on = NULL, ${RANKED_NOW}
          WHERE ${BY_KEY} AND surfaces_on IS NOT NULL AND ${BY_SET} RETURNING *`,
      )
      .get(...byKey(id), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : getTodo(id);
  }

  /**
   * Surface one todo whose day has come (AFK-153), for the surface sweep:
   * its day off, as `setTodoSurfacesOn(id, null)`
   * does — but only while it is still open and still scheduled for `dueDay`,
   * the day the sweep read (AFK-654). A todo rescheduled, surfaced by hand
   * or closed since that read comes back null, and the sweep pushes nothing.
   */
  async function surfaceTodo(by: TodoActor | null, id: string, dueDay: string): Promise<Todo | null> {
    // One statement, as a surfacing in `setTodoSurfacesOn` is (AFK-727).
    const row = (await db
      .prepare(
        `UPDATE todos SET surfaces_on = NULL, ${RANKED_NOW}
          WHERE ${BY_KEY} AND state = 'open' AND surfaces_on = ?::date AND ${BY_SET} RETURNING *`,
      )
      .get(...byKey(id), dueDay, byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * Set what an open todo waits on, or lift it by hand (AFK-1180).
   *
   * Setting one clears the record of the last lift, since the todo waits
   * again. Lifting by hand (`wait` null) writes `lifted`, the line the todo
   * page shows, and only where a wait stood. A closed todo takes no wait;
   * whether somebody is on the todo is the caller's (`scheduleBlock`).
   * Waiting work sits outside the order, and lifting puts it back in its
   * filing place.
   */
  async function setTodoAwait(
    by: TodoActor | null,
    id: string,
    wait: TodoAwait | null,
    lifted: string | null = null,
    recheckOn: string | null = null,
  ): Promise<Todo | null> {
    if (wait !== null) {
      const row = (await db
        .prepare(
          `UPDATE todos SET awaits = ?::jsonb, await_set_at = statement_timestamp(), await_recheck_on = ?::date,
                            await_lifted_at = NULL, await_lifted = NULL
            WHERE ${BY_KEY} AND state = 'open' AND ${BY_SET} RETURNING *`,
        )
        .get(JSON.stringify(wait), recheckOn, ...byKey(id), byParam(by))) as TodoRow | undefined;
      if (row) return toTodo(row);
      const todo = await getTodo(id);
      if (!todo) return null;
      throw new Error(`${todo.ref} is closed — only an open todo can wait`);
    }
    const row = (await db
      .prepare(
        `UPDATE todos SET awaits = NULL, await_set_at = NULL, await_recheck_on = NULL,
                          await_lifted_at = statement_timestamp(), await_lifted = ?
          WHERE ${BY_KEY} AND awaits IS NOT NULL AND ${BY_SET} RETURNING *`,
      )
      .get(lifted, ...byKey(id), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : getTodo(id);
  }

  /**
   * Re-date the wait standing on an open todo (AFK-1537): the day it should
   * be re-checked by, or null for none, leaving the wait itself and when it
   * was set as they are. A todo with no wait standing comes back null.
   */
  async function redateTodoAwait(id: string, recheckOn: string | null): Promise<Todo | null> {
    const row = (await db
      .prepare(
        `UPDATE todos SET await_recheck_on = ?::date
          WHERE ${BY_KEY} AND state = 'open' AND awaits IS NOT NULL RETURNING *`,
      )
      .get(recheckOn, ...byKey(id))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * Lift one wait the await sweep found met (AFK-1180), with the line that
   * says what lifted it — only while the todo is still open and still waits
   * on exactly `wait`, the wait the sweep read. A wait changed, lifted by
   * hand or closed since comes back null, and the sweep says nothing.
   */
  async function liftTodoAwait(by: TodoActor | null, id: string, wait: TodoAwait, lifted: string): Promise<Todo | null> {
    const row = (await db
      .prepare(
        `UPDATE todos SET awaits = NULL, await_set_at = NULL, await_recheck_on = NULL,
                          await_lifted_at = statement_timestamp(), await_lifted = ?
          WHERE ${BY_KEY} AND state = 'open' AND awaits = ?::jsonb AND ${BY_SET} RETURNING *`,
      )
      .get(lifted, ...byKey(id), JSON.stringify(wait), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * Mark the wait standing on an open todo as one nothing can meet
   * (AFK-11130): the await sweep found its install's commit is on no main
   * of afk's. The wait stays, carrying why as `impossible`, which the
   * Delivery lead's stuck walk lists at once and the Waits-on line says.
   * Only while `wait` is still the one standing, unmarked, so a wait changed
   * or lifted meanwhile is left as it is.
   */
  async function markAwaitImpossible(by: TodoActor | null, id: string, wait: TodoAwait, why: string): Promise<boolean> {
    return (
      await db
        .prepare(
          `UPDATE todos SET awaits = awaits || jsonb_build_object('impossible', ?::text)
            WHERE ${BY_KEY} AND state = 'open' AND awaits = ?::jsonb AND awaits ->> 'impossible' IS NULL AND ${BY_SET}`,
        )
        .run(why, ...byKey(id), JSON.stringify(wait), byParam(by))
    ).changes > 0;
  }

  /** Every open todo that waits on something, across every product, oldest filed first — what the await sweep works through. */
  async function listAwaiting(): Promise<Todo[]> {
    const rows = (await db
      .prepare(`SELECT * FROM todos WHERE state = 'open' AND awaits IS NOT NULL ORDER BY ${OLDEST_FILED}`)
      .all()) as TodoRow[];
    return rows.map(toTodo);
  }

  /**
   * Put an open todo in the icebox, or thaw it (AFK-201).
   *
   * Icing takes any day off, because a day is a plan
   * and a plan is not the icebox, and any Ready mark, because iced is not work
   * now (AFK-253). What the store refuses is what the CHECK
   * does: a closed todo, and one on Activity, which a human has started.
   * A thawed todo keeps its filing place, as every todo does (AFK-2910).
   */
  async function setTodoIced(by: TodoActor | null, id: string, on: boolean): Promise<Todo | null> {
    // One guarded UPDATE (AFK-727): what icing relies on is in its WHERE,
    // and the todo is read only where nothing was written, to say why.
    if (on) {
      // Unstarted at the write (AFK-654): a Start must not leave an iced
      // card on Activity.
      const row = (await db
        .prepare(
          `UPDATE todos SET iced_at = statement_timestamp(), surfaces_on = NULL
            WHERE ${BY_KEY} AND state = 'open' AND on_activity_at IS NULL AND iced_at IS NULL AND ${BY_SET}
            RETURNING *`,
        )
        .get(...byKey(id), byParam(by))) as TodoRow | undefined;
      if (row) return toTodo(row);
      const todo = await getTodo(id);
      if (!todo) return null;
      if (todo.state !== "open") throw new Error(`${todo.ref} is closed — only an open todo can be iced`);
      if (todo.onActivityAt !== null) throw new Error(`${todo.ref} is on Activity — take it off before icing it`);
      if (todo.icedAt !== null) return todo;
      throw new Error(startedMeanwhile(todo.ref, "iced"));
    }
    // Every thaw stamps: coming out is a human's hand.
    const row = (await db
      .prepare(
        `UPDATE todos SET iced_at = NULL, ${RANKED_NOW}
          WHERE ${BY_KEY} AND iced_at IS NOT NULL AND ${BY_SET} RETURNING *`,
      )
      .get(...byKey(id), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : getTodo(id);
  }

  /**
   * Lift a person's stop and nothing else (AFK-5674): Lift the stop, and
   * upkeep's Lift N stops. The filing place, `upkeep_position`, the row and
   * the needs stay, so the sweep starts it at its place in the order when its
   * turn and a slot come. Only while it is open, still stopped and no hold: a
   * Start or a close that won the race is never undone. Returns whether it
   * lifted.
   */
  async function liftTodoStop(by: TodoActor | null, id: string): Promise<boolean> {
    const row = (await db
      .prepare(
        `UPDATE todos SET stopped_at = NULL, stopped_by_person_id = NULL, stopped_by_person_name = NULL
          WHERE ${BY_KEY} AND state = 'open' AND stopped_at IS NOT NULL AND hold IS NULL AND ${BY_SET} RETURNING id`,
      )
      .get(...byKey(id), byParam(by))) as { id: string } | undefined;
    return row !== undefined;
  }

  /**
   * Make a fresh todo a hold (AFK-525): an ask, with its steps (AFK-684), its
   * due date and its done-check, or a trust todo. Written once, at filing, by `fileHold`; a
   * hold is never in the order.
   */
  async function setTodoHold(
    id: string,
    hold: TodoHold,
    action: string | null,
    check: AskCheck | null,
    working: AskWorking | null = null,
    steps: AskStep[] | null = null,
    due: string | null = null,
    clickOp: StoredClickOp | null = null,
  ): Promise<Todo | null> {
    // One guarded UPDATE (AFK-727): the hand-back the write relies on is
    // in its WHERE.
    const row = (await db
      .prepare(
        `UPDATE todos SET hold = ?, hold_action = ?, hold_check = ?,
                          ask_wall = ?, ask_platform = ?, ask_why = ?, ask_tried = ?, ask_steps = ?, ask_due = ?, click_op = ?
          WHERE ${BY_KEY} AND handed_back_at IS NULL RETURNING *`,
      )
      .get(
        hold,
        action,
        check === null ? null : JSON.stringify(check),
        working?.wall ?? null,
        working?.platform ?? null,
        working?.why ?? null,
        working?.tried ?? null,
        steps === null ? null : JSON.stringify(steps),
        due,
        clickOp === null ? null : JSON.stringify(clickOp),
        ...byKey(id),
      )) as TodoRow | undefined;
    if (row) return toTodo(row);
    const todo = await getTodo(id);
    // A handed-back ask is work for good (AFK-464, Decided 5); the CHECK
    // says the same, and this says it in words.
    if (todo?.handedBackAt) {
      throw new Error(`${todo.ref} was handed back as work — it can never be a hold again`);
    }
    return todo;
  }

  /**
   * A linked todo's claim whose filing's outcome afk can't know (AFK-2655):
   * its body says so, and it stays open, counted against the caps.
   */
  async function setClaimBody(by: TodoActor | null, id: string, body: string): Promise<Todo | null> {
    const row = (await db
      .prepare(`UPDATE todos SET body = ? WHERE ${BY_KEY} AND hold = 'issue' AND issue IS NULL AND ${BY_SET} RETURNING *`)
      .get(body, ...byKey(id), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * A linked todo's issue (AFK-2655), written once, when the tracker has
   * filed it, onto the claim the filing took first; with the body that
   * says where it went, where given.
   */
  async function setTodoIssue(by: TodoActor | null, id: string, issue: LinkedIssue, body?: string): Promise<Todo | null> {
    const row = (await db
      .prepare(`UPDATE todos SET issue = ?::jsonb, body = COALESCE(?, body) WHERE ${BY_KEY} AND hold = 'issue' AND issue IS NULL AND ${BY_SET} RETURNING *`)
      .get(JSON.stringify(issue), body ?? null, ...byKey(id), byParam(by))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * What the issue sweep learned of a linked todo's issue (AFK-2656), merged
   * into what it carries: its state in the tracker, when it last moved,
   * whether it is gone, and what afk has said or told about it.
   */
  async function patchTodoIssue(id: string, patch: Partial<LinkedIssue>): Promise<Todo | null> {
    const row = (await db
      .prepare(`UPDATE todos SET issue = issue || ?::jsonb WHERE ${BY_KEY} AND hold = 'issue' AND issue IS NOT NULL RETURNING *`)
      .get(JSON.stringify(patch), ...byKey(id))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * A product's linked todos that a tracker use follows, open or closed,
   * oldest first (AFK-2656): those filed through the use itself, wherever
   * *Change where…* has moved it since, and those whose issues are at its tool
   * and place, whichever connection afk filed each through, so a tracker moved
   * to another of its client's connections keeps following them (AFK-12404).
   */
  async function linkedTodosAt(productId: string, useId: string, tool: string, place: string): Promise<Todo[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM todos WHERE product_id = ? AND hold = 'issue'
            AND (issue->>'connectionId' = ? OR (issue->>'tool' = ? AND issue->>'place' = ?))
          ORDER BY ${OLDEST_FILED}`,
      )
      .all(productId, useId, tool, place)) as TodoRow[];
    return rows.map(toTodo);
  }


  /**
   * What afk has asked of an unmanaged product's team, as its Overview lists
   * it (AFK-2658): its linked todos with an issue still open, and those
   * closed done since `doneSince`, oldest first.
   */
  async function linkedTodosOn(productId: string, doneSince: string): Promise<Todo[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM todos WHERE product_id = ? AND hold = 'issue' AND issue IS NOT NULL
            AND (state = 'open' OR (outcome = 'done' AND closed_at >= ?::timestamptz))
          ORDER BY ${OLDEST_FILED}`,
      )
      .all(productId, doneSince)) as TodoRow[];
    return rows.map(toTodo);
  }

  /** Give an open ask its working (AFK-464, Decided 6): an ask filed before the gate, or one whose facts moved. */
  async function setAskWorking(id: string, working: AskWorking): Promise<Todo | null> {
    const row = (await db
      .prepare(
        `UPDATE todos SET ask_wall = ?, ask_platform = ?, ask_why = ?, ask_tried = ?
          WHERE ${BY_KEY} AND hold = 'ask' RETURNING *`,
      )
      .get(working.wall, working.platform, working.why, working.tried, ...byKey(id))) as TodoRow | undefined;
    return row ? toTodo(row) : getTodo(id);
  }

  /** Give an open ask another check (AFK-684): a credential check where its steps now end in a key afk keeps. */
  async function setAskCheck(id: string, check: AskCheck | null): Promise<Todo | null> {
    const row = (await db
      .prepare(`UPDATE todos SET hold_check = ? WHERE ${BY_KEY} AND hold = 'ask' RETURNING *`)
      .get(check === null ? null : JSON.stringify(check), ...byKey(id))) as TodoRow | undefined;
    return row ? toTodo(row) : getTodo(id);
  }

  /**
   * Give an open ask its steps (AFK-684), as `show_ask_working` does for one
   * filed before steps or whose facts moved: the one action it was filed
   * with goes, since the steps replace it. `due` is written where given; a
   * present null clears it. Where any step's words changed, the ticks of the
   * steps before the first changed one stand and the rest clear, and the
   * info line says which kept theirs (AFK-10866, `ticksAfterRewrite`), in
   * the same write, so a tick made meanwhile is never lost or kept wrongly.
   * A rewrite of an ask sent back writes the line whatever was ticked, with
   * who sent it back and when (AFK-10869).
   */
  async function setAskSteps(id: string, steps: AskStep[], due?: string | null): Promise<Todo | null> {
    return db.transaction(async () => {
      const was = (await db
        .prepare(
          `SELECT ask_steps, hold_action, ask_ticks, ask_ticks_rewrite, state, sent_back_at, sent_back_by, ask_raised_at
             FROM todos WHERE ${BY_KEY} AND hold = 'ask' FOR UPDATE`,
        )
        .get(...byKey(id))) as RewriteRead | undefined;
      if (!was) return getTodo(id);
      const ticks = ticksOfRewrite(was, steps);
      const row = (await db
        .prepare(
          `UPDATE todos SET ask_steps = ?, hold_action = NULL, ask_ticks = ?, ask_ticks_rewrite = ?${due !== undefined ? ", ask_due = ?" : ""}
            WHERE ${BY_KEY} AND hold = 'ask' RETURNING *`,
        )
        .get(JSON.stringify(steps), ticks.ticks, ticks.rewrite, ...(due !== undefined ? [due] : []), ...byKey(id))) as TodoRow | undefined;
      if (!row) return getTodo(id);
      // An output goes with the tick the rewrite cleared (AFK-10868), after the todo's row above.
      if (ticks.standing) await keepOutputs(row.id, ticks.standing, []);
      return toTodo(row);
    })();
  }

  /** Who sent an ask back and when, where it is sent back now: while `sent_back_at` is the later, as `isSentBack` reads it. */
  function sentBackOfRead(was: RewriteRead): { at: string; by: Actor | null } | null {
    if (was.state !== "open" || was.sent_back_at === null) return null;
    if (was.ask_raised_at !== null && was.ask_raised_at >= was.sent_back_at) return null;
    return { at: was.sent_back_at, by: parsedOrNull<Actor>(was.sent_back_by) };
  }

  /**
   * What a rewrite writes of an ask's ticks and its info line, as stored text
   * (`ticksAfterRewrite`), and the ticks left standing where it changed them.
   * Where no step's words changed, both are written back as they were, and
   * `standing` is null, so the outputs stay as they are.
   */
  function ticksOfRewrite(was: RewriteRead, steps: AskStep[]): { ticks: string | null; rewrite: string | null; standing: AskTick[] | null } {
    const before = stepsOf({ holdAction: was.hold_action, askSteps: was.ask_steps === null ? null : (JSON.parse(was.ask_steps) as AskStep[]) });
    const at = new Date().toISOString();
    const sentBack = sentBackOfRead(was);
    const rewritten = ticksAfterRewrite(was.ask_ticks === null ? null : (JSON.parse(was.ask_ticks) as AskTick[]), before, steps, sentBack ? { at, sentBack } : at);
    if (!rewritten) return { ticks: was.ask_ticks, rewrite: was.ask_ticks_rewrite, standing: null };
    return {
      ticks: rewritten.ticks === null ? null : JSON.stringify(rewritten.ticks),
      rewrite: rewritten.rewrite === null ? null : JSON.stringify(rewritten.rewrite),
      standing: rewritten.ticks ?? [],
    };
  }

  /**
   * Tick or untick one step of an open ask (AFK-10866), for a person: the
   * tick keeps the step's words as they stand, who and when. Where the step
   * takes answers (AFK-10867), a tick needs each of them, read against its
   * field (`readStepAnswers`), and keeps them; an untick takes them away
   * with it. Refused on anything but an open ask, on one sent back to its
   * asker (decision 11: its steps wait for the rewrite), on a step it
   * doesn't have, and on an answer its field refuses. Writes nothing else,
   * so no session hears of it.
   */
  async function tickAskStep(id: string, tick: { step: number; done: boolean; answers?: unknown }, by: Actor | null, opts: { rules?: Rules } = {}): Promise<Todo> {
    const { step, done, answers } = tick;
    return db.transaction(async () => {
      const { r, todo } = await tickableAsk(id);
      const steps = stepsOf(todo);
      if (!Number.isInteger(step) || step < 1 || step > steps.length) throw new AskTickRefused(`${todo.ref} has no step ${step}`, 400);
      const others = standingTicks(todo).filter((t) => t.step !== step);
      if (!done) return await writeTicks(r.id, others);
      const made = newTick(steps[step - 1], step, answers, { by, rules: opts.rules });
      return await writeTicks(r.id, [...others, made.tick].sort((a, b) => a.step - b.step), made.outputs);
    })();
  }

  /**
   * Save the answers a Done sends for steps not yet ticked (AFK-10867): each
   * such step whose answers the pane holds is read as a tick reads them and
   * recorded as ticked by the presser, in one write. `drafts` is by step
   * number. A step already ticked keeps the answers its tick saved. Refused,
   * saving nothing, where any answer is refused, naming its step. On a
   * sent-back ask it saves nothing new, since its steps can't be ticked.
   */
  async function answerAskSteps(id: string, drafts: Record<string, unknown>, by: Actor | null): Promise<Todo> {
    return db.transaction(async () => {
      const found = await tickableAsk(id).catch((err) => {
        if (err instanceof AskTickRefused && err.status === 409) return null;
        throw err;
      });
      if (!found) return (await getTodo(id))!;
      const standing = standingTicks(found.todo);
      const added = draftTicks(stepsOf(found.todo), new Set(standing.map((t) => t.step)), drafts, by);
      if (added.length === 0) return found.todo;
      return await writeTicks(found.r.id, [...standing, ...added].sort((a, b) => a.step - b.step));
    })();
  }

  /** A tick for each step not yet ticked whose answers a Done sent, or the first refusal, naming its step. */
  function draftTicks(steps: AskStep[], ticked: Set<number>, drafts: Record<string, unknown>, by: Actor | null): AskTick[] {
    const due = steps.map((step, i) => ({ step, n: i + 1 })).filter(({ step, n }) => !ticked.has(n) && fieldsOf(step).length > 0 && drafts[String(n)] !== undefined);
    return due.map(({ step, n }) => {
      // What a command printed comes in by its step's tick alone, whose route holds it to its cap (AFK-10868).
      const output = outputNames(step)[0];
      if (output) throw new AskTickRefused(`Step ${n}: tick it to save what it printed, then press Done.`, 400, output, n);
      try {
        return newTick(step, n, drafts[String(n)], { by }).tick;
      } catch (err) {
        if (err instanceof AskTickRefused) throw new AskTickRefused(`Step ${n}: ${err.message}`, err.status, err.field, n);
        throw err;
      }
    });
  }

  /** An open ask, locked for a tick: refused where it is gone, not an open ask, or sent back. */
  async function tickableAsk(id: string): Promise<{ r: TodoRow; todo: Todo }> {
    // Sent back while `sent_back_at` is the later, as `isSentBack` reads it and `sendBackAsk` guards.
    const r = (await db
      .prepare(
        `SELECT * FROM todos WHERE ${BY_KEY} AND hold = 'ask' AND state = 'open'
            AND (sent_back_at IS NULL OR (ask_raised_at IS NOT NULL AND ask_raised_at >= sent_back_at))
          FOR UPDATE`,
      )
      .get(...byKey(id))) as TodoRow | undefined;
    if (r) return { r, todo: toTodo(r) };
    const todo = await getTodo(id);
    if (!todo) throw new AskTickRefused(`no todo ${id}`, 404);
    if (todo.hold !== "ask" || todo.state !== "open") throw new AskTickRefused(`${todo.ref} is not an open ask`, 409);
    throw new AskTickRefused(`${todo.ref} is sent back — its steps can be ticked once the ops manager rewrites them`, 409);
  }

  /**
   * A tick of one step as it stands now, with the answers its fields take, or
   * the refusal of the first answer that fails. What a command printed
   * (AFK-10868) leaves the tick holding its line count, and comes back as an
   * output for `ask_outputs`, redacted here with `rules`, the last step
   * before it is written: refused where none were handed in.
   */
  function newTick(step: AskStep, n: number, sent: unknown, as: { by: Actor | null; rules?: Rules }): { tick: AskTick; outputs: AskOutput[] } {
    const { by } = as;
    const fields = fieldsOf(step);
    const read = fields.length > 0 ? readStepAnswers(fields, sent) : null;
    if (read && "error" in read) throw new AskTickRefused(read.error, 400, read.field);
    const { answers, outputs } = read ? takeOutputs(step, n, read.answers, as.rules) : { answers: null, outputs: [] };
    const tick: AskTick = {
      step: n,
      text: step.text,
      by,
      at: new Date().toISOString(),
      ...(step.fields?.length ? { fields: step.fields } : {}),
      ...(answers ? { answers } : {}),
    };
    return { tick, outputs };
  }

  /** A step's answers with each output taken out for `ask_outputs`, redacted with `rules`, and its line count left in its place (AFK-10868). */
  function takeOutputs(step: AskStep, n: number, read: Record<string, string>, rules?: Rules): { answers: Record<string, string>; outputs: AskOutput[] } {
    const answers = { ...read };
    const outputs = outputNames(step).map((name) => {
      if (!rules) throw new Error(`step ${n}'s ${name} is what a command printed, and is written only with redaction's rules`);
      const text = redactText(answers[name], rules).text;
      answers[name] = outputMark(text);
      return { step: n, name, text };
    });
    return { answers, outputs };
  }

  /** Write an ask's ticks, and keep the outputs they mark (`keepOutputs`), `written` among them. Called with the todo's row taken. */
  async function writeTicks(id: string, ticks: AskTick[], written: AskOutput[] = []): Promise<Todo> {
    const row = (await db.prepare(`UPDATE todos SET ask_ticks = ? WHERE id = ? RETURNING *`).get(ticks.length > 0 ? JSON.stringify(ticks) : null, id)) as TodoRow;
    await keepOutputs(id, ticks, written);
    return toTodo(row);
  }

  /**
   * Hold `ask_outputs` to the ticks a write leaves standing (AFK-10868):
   * upsert each output just written, and delete every row no standing tick
   * marks, so no output outlives its tick. Run in the write's transaction,
   * after it took the todo's row, and idempotent, since a transaction's
   * callback may run twice.
   */
  async function keepOutputs(todoId: string, ticks: AskTick[], written: AskOutput[]): Promise<void> {
    const marked = new Set(
      ticks.flatMap((t) => (t.fields ?? []).flatMap((f) => (f.kind === "output" && t.answers?.[f.name] !== undefined ? [`${t.step} ${f.name}`] : []))),
    );
    const held = (await db.prepare(`SELECT step, field FROM ask_outputs WHERE todo_id = ?`).all(todoId)) as { step: number; field: string }[];
    for (const o of held) {
      if (!marked.has(`${o.step} ${o.field}`)) await db.prepare(`DELETE FROM ask_outputs WHERE todo_id = ? AND step = ? AND field = ?`).run(todoId, o.step, o.field);
    }
    for (const o of written) {
      await db
        .prepare(`INSERT INTO ask_outputs (todo_id, step, field, text) VALUES (?, ?, ?, ?) ON CONFLICT (todo_id, step, field) DO UPDATE SET text = EXCLUDED.text`)
        .run(todoId, o.step, o.name, o.text);
    }
  }

  /**
   * What a command printed on each of an ask's steps (AFK-10868), redacted
   * again with `rules` as it is read, those of the rules now: the one read of
   * `ask_outputs`. Only outputs a standing tick marks, in step order. By the
   * todo's id alone, which every caller holds, so the read needs no join.
   */
  async function askOutputs(todoId: string, rules: Rules): Promise<AskOutput[]> {
    const rows = (await db
      .prepare(`SELECT step, field, text FROM ask_outputs WHERE todo_id = ? ORDER BY step, field`)
      .all(todoId)) as { step: number; field: string; text: string }[];
    return rows.map((o) => ({ step: o.step, name: o.field, text: redactText(o.text, rules).text }));
  }

  /**
   * What the command printed, as the user sent the ask back with it
   * (AFK-10869), redacted again with `rules` as it is read: the one read of
   * `ask_sent_back_outputs`. Null where the last send-back carried none.
   */
  async function sentBackOutput(todoId: string, rules: Rules): Promise<string | null> {
    const row = (await db.prepare(`SELECT text FROM ask_sent_back_outputs WHERE todo_id = ?`).get(todoId)) as { text: string } | undefined;
    return row ? redactText(row.text, rules).text : null;
  }

  /**
   * Rewrite an open ask's click op (AFK-10219), as `show_ask_working` does
   * once a person sent it back: the column is written whole, so an approval
   * given to what it was goes with it. Null makes it a plain ask again.
   */
  async function setClickOp(id: string, clickOp: Omit<StoredClickOp, "approved"> | null): Promise<Todo | null> {
    const row = (await db
      .prepare(`UPDATE todos SET click_op = ? WHERE ${BY_KEY} AND hold = 'ask' RETURNING *`)
      .get(clickOp === null ? null : JSON.stringify({ ...clickOp, approved: null }), ...byKey(id))) as TodoRow | undefined;
    return row ? toTodo(row) : getTodo(id);
  }

  /**
   * Record a click op's approval (AFK-10219), once its gate has what its
   * group needs: one guarded UPDATE, written only while the ask is open, not
   * yet approved and its click op, steps and check still hash to `hash`, so
   * an edit since the person drew it writes nothing. Returns the todo where
   * it wrote, or null.
   */
  async function approveClickOp(id: string, hash: string, approval: ClickOpApproval): Promise<Todo | null> {
    return db.transaction(async () => {
      const r = (await db
        .prepare(`SELECT click_op, ask_steps, hold_check FROM todos WHERE ${BY_KEY} AND state = 'open' AND hold = 'ask' FOR UPDATE`)
        .get(...byKey(id))) as Pick<TodoRow, "click_op" | "ask_steps" | "hold_check"> | undefined;
      const now = r ? clickOpOf(r) : null;
      if (!r || !now || now.approved || now.hash !== hash) return null;
      const { hash: _hash, ...stored } = now;
      void _hash;
      const row = (await db
        .prepare(`UPDATE todos SET click_op = ? WHERE ${BY_KEY} AND click_op = ? RETURNING *`)
        .get(JSON.stringify({ ...stored, approved: approval }), ...byKey(id), r.click_op)) as TodoRow | undefined;
      return row ? toTodo(row) : null;
    })();
  }

  /**
   * `todo` needs the ask `askId` from now on (AFK-654, for `wait_on_ask` and
   * `show_ask_working`'s \`for\`): the edge is written only while the ask is
   * still an open ask, in the INSERT itself, so an ask closed or handed back
   * after the caller looked holds nothing. Refuses a todo needing itself and
   * a loop, as `addTodoNeed` does; idempotent otherwise, an edge standing
   * keeping who added it (AFK-2904). Here rather than in
   * the needs module because the condition is the ask's own row.
   */
  async function addNeedOnOpenAsk(by: TodoActor | null, todoIdOrRef: string, askIdOrRef: string, sees?: Sees): Promise<void> {
    await db.transaction(async () => {
      const todo = await getTodo(todoIdOrRef);
      if (!todo) throw new Error(`no todo ${todoIdOrRef}`);
      const ask = await getTodo(askIdOrRef);
      if (!ask) throw new Error(`no todo ${askIdOrRef} — a need names a todo by its ref`);
      if (ask.id === todo.id) throw new Error(`${todo.ref} cannot need itself`);
      // Through needs and parked Dos' waits alike (AFK-2305), in the words every need write says.
      const back = (await loopsBack(db, [ask.id], todo.id)).get(ask.id);
      if (back) {
        const edge = { fromRef: todo.ref, fromProductId: todo.productId, toRef: ask.ref, toProductId: ask.productId };
        throw new Error(seenRefusal({ ...edge, kind: "need", label: null }, back, sees));
      }
      await db
        .prepare(
          `INSERT INTO todo_needs (todo_id, needs_todo_id, added_by_session_id, added_by_person_id, added_by_person_name)
           SELECT ?, id, ?, ?, ? FROM todos WHERE id = ? AND hold = 'ask' AND state = 'open' AND ${BY_SET}
          ON CONFLICT DO NOTHING`,
        )
        .run(todo.id, ...adderOf(adderOfActor(by)), ask.id, byParam(by));
      const edge = await db
        .prepare(
          `SELECT 1 FROM todo_needs n JOIN todos t ON t.id = n.needs_todo_id
            WHERE n.todo_id = ? AND n.needs_todo_id = ? AND t.hold = 'ask' AND t.state = 'open'`,
        )
        .get(todo.id, ask.id);
      if (edge === undefined) throw new Error(`${ask.ref} is not an open ask`);
    })();
  }

  /**
   * Hand an ask back as work (AFK-464, Decided 5): the hold comes off, the
   * stamp says when and by whom, and the dated line joins the body, in one
   * write. Ready and the readiness ask are the caller's (`ask-hand-back.ts`),
   * which reads the work's edges. Refuses anything but an open ask.
   */
  async function handBackAsk(actor: TodoActor | null, id: string, by: AskHandBackBy, line: string, person: Actor | null = null): Promise<Todo> {
    // One guarded UPDATE (AFK-727): the line is appended to the body as it
    // is at the write, and the todo is read only where nothing was written,
    // to say why.
    const row = (await db
      .prepare(
        `UPDATE todos SET hold = NULL, hold_action = NULL, hold_check = NULL, ask_steps = NULL, ask_due = NULL,
                          handed_back_at = statement_timestamp(), handed_back_by = ?,
                          handed_back_by_person_id = ?, handed_back_by_person_name = ?,
                          body = ${BODY_APPENDED}, updated_at = statement_timestamp()
          WHERE ${BY_KEY} AND hold = 'ask' AND state = 'open' AND ${BY_SET} RETURNING *`,
      )
      .get(by, person?.id ?? null, person?.name ?? null, line, line, ...byKey(id), byParam(actor))) as TodoRow | undefined;
    if (row) return toTodo(row);
    const todo = await getTodo(id);
    if (!todo) throw new Error(`no todo ${id}`);
    if (todo.hold !== "ask") throw new Error(`${todo.ref} is not an ask`);
    throw new Error(`${todo.ref} is closed — only an open ask is handed back`);
  }

  /**
   * Send an open ask back (AFK-864): "Can't do this…", with the user's
   * reason. The hold stays, so its work stays held; the stamp and the dated
   * line are written in one guarded UPDATE (AFK-727), and an ask already
   * sent back and not yet raised again is refused, as is anything but an
   * open ask. Telling the asker is the caller's (`ask-send-back.ts`).
   * `line` may come with the step it went wrong at and who sent it
   * (AFK-10869), and `output`, what the command printed, already redacted by the caller: its
   * row is written afresh, or deleted where none was given, in the same
   * transaction, so it is always the last send-back's.
   */
  async function sendBackAsk(
    by: TodoActor | null,
    id: string,
    reason: string,
    line: string | { line: string; step: number | null; person: Actor | null; output: string | null },
  ): Promise<Todo> {
    const at = typeof line === "string" ? { line, step: null, person: null, output: null } : line;
    const row = await db.transaction(async () => {
      const sent = (await db
        .prepare(
          `UPDATE todos SET sent_back_at = statement_timestamp(), sent_back_reason = ?, sent_back_step = ?, sent_back_by = ?,
                            body = ${BODY_APPENDED}, updated_at = statement_timestamp()
            WHERE ${BY_KEY} AND hold = 'ask' AND state = 'open'
              AND (sent_back_at IS NULL OR (ask_raised_at IS NOT NULL AND ask_raised_at >= sent_back_at))
              AND ${BY_SET}
            RETURNING *`,
        )
        .get(reason, at.step, at.person ? JSON.stringify(at.person) : null, at.line, at.line, ...byKey(id), byParam(by))) as TodoRow | undefined;
      if (!sent) return undefined;
      if (at.output === null) await db.prepare(`DELETE FROM ask_sent_back_outputs WHERE todo_id = ?`).run(sent.id);
      else {
        await db
          .prepare(`INSERT INTO ask_sent_back_outputs (todo_id, text) VALUES (?, ?) ON CONFLICT (todo_id) DO UPDATE SET text = EXCLUDED.text`)
          .run(sent.id, at.output);
      }
      return sent;
    })();
    if (row) return toTodo(row);
    const todo = await getTodo(id);
    if (!todo) throw new Error(`no todo ${id}`);
    if (todo.hold !== "ask") throw new Error(`${todo.ref} is not an ask`);
    if (todo.state !== "open") throw new Error(`${todo.ref} is closed — only an open ask is sent back`);
    throw new Error(`${todo.ref} is already sent back — it comes back once the ops manager rewrites the steps`);
  }

  /**
   * Raise a sent-back ask again (AFK-864): `show_ask_working` rewrote it,
   * so it returns to Needs you as a new arrival. Writes nothing on an ask
   * that is not sent back.
   */
  async function raiseAsk(id: string): Promise<Todo | null> {
    const row = (await db
      .prepare(
        `UPDATE todos SET ask_raised_at = statement_timestamp()
          WHERE ${BY_KEY} AND hold = 'ask' AND state = 'open' AND sent_back_at IS NOT NULL
            AND (ask_raised_at IS NULL OR ask_raised_at < sent_back_at)
          RETURNING *`,
      )
      .get(...byKey(id))) as TodoRow | undefined;
    return row ? toTodo(row) : await getTodo(id);
  }

  /**
   * Every ask filed, closed, handed back or sent back (AFK-864) inside
   * `[from, to)` (AFK-464, Decided 8), on any product — Metrics' read. An
   * ask handed back has lost its hold, so it is found by its stamp.
   */
  async function asksBetween(from: string, to: string): Promise<Todo[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM todos
          WHERE (hold = 'ask' OR handed_back_at IS NOT NULL)
            AND ((created_at >= ? AND created_at < ?)
              OR (closed_at >= ? AND closed_at < ?)
              OR (handed_back_at >= ? AND handed_back_at < ?)
              OR (sent_back_at >= ? AND sent_back_at < ?))`,
      )
      .all(from, to, from, to, from, to, from, to)) as TodoRow[];
    return rows.map(toTodo);
  }

  /**
   * The asks behind one wall filed on these products since a moment, open,
   * closed or handed back, newest first (AFK-7278): what file_ask matches a
   * platform against, so a second ask on one platform sees the first. An ask
   * handed back has lost its hold, so it is found by its stamp.
   */
  async function asksFiledSince(productIds: string[], wall: AskWorking["wall"], since: string): Promise<Todo[]> {
    if (productIds.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT * FROM todos
          WHERE product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            AND (hold = 'ask' OR handed_back_at IS NOT NULL)
            AND ask_wall = ? AND created_at >= ?
          ORDER BY created_at DESC`,
      )
      .all(JSON.stringify([...new Set(productIds)]), wall, since)) as TodoRow[];
    return rows.map(toTodo);
  }

  /** This product's open holds, asks and trust todos both, oldest filed first. */
  /** `listOpenHolds` for many products in one statement (AFK-721), oldest filed first across them. */
  async function listOpenHoldsIn(productIds: string[]): Promise<Todo[]> {
    if (productIds.length === 0) return [];
    const rows = (await db
      .prepare(
        `SELECT * FROM todos
          WHERE product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value)
            AND hold IS NOT NULL AND state = 'open'
          ORDER BY ${OLDEST_FILED}`,
      )
      .all(JSON.stringify([...new Set(productIds)]))) as TodoRow[];
    return rows.map(toTodo);
  }

  async function listOpenHolds(productId: string): Promise<Todo[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM todos WHERE product_id = ? AND hold IS NOT NULL AND state = 'open'
          ORDER BY ${OLDEST_FILED}`,
      )
      .all(productId)) as TodoRow[];
    return rows.map(toTodo);
  }

  /**
   * Every open ask on a live product whose done-check is one the ask-check
   * sweep runs itself (`key_vault_secret`, `credential`) — its read, oldest first.
   */
  async function listSweptAsks(): Promise<Todo[]> {
    const rows = (await db
      .prepare(
        `SELECT t.* FROM todos t JOIN products p ON p.id = t.product_id
          WHERE t.hold = 'ask' AND t.state = 'open' AND p.status = 'active'
            AND t.hold_check ->> 'kind' IN ('key_vault_secret', 'credential')
          ORDER BY t.created_at`,
      )
      .all()) as TodoRow[];
    return rows.map(toTodo);
  }

  /**
   * The steps and ticks a close decided from, as a clause of its WHERE and
   * its parameters (AFK-10867): nothing where none was held. Ticks are null
   * where none stands, as `writeTicks` stores them.
   */
  function heldWhere(held?: { steps: AskStep[] | null; ticks: AskTick[] | null }): { sql: string; params: (string | null)[] } {
    if (!held) return { sql: "", params: [] };
    const steps = held.steps === null ? null : JSON.stringify(held.steps);
    const ticks = held.ticks?.length ? JSON.stringify(held.ticks) : null;
    return { sql: " AND ask_steps::jsonb IS NOT DISTINCT FROM ?::jsonb AND ask_ticks::jsonb IS NOT DISTINCT FROM ?::jsonb", params: [steps, ticks] };
  }

  /**
   * Close an ask its platform check found done (AFK-525, AFK-654): the dated
   * line appended to its body and the close, done, in one UPDATE — and only
   * while it is still an open ask carrying the check that was run. An ask
   * closed by hand, handed back, or given another check while the check ran
   * is left as it is, and false says so. A body edited meanwhile keeps the
   * edit, since the line is appended to the body as it is at the write.
   * Closing takes what `setTodoState`'s close takes, `closedBy` ("check"
   * unless named) and the `person`. A null check is an ask
   * with none, as a plain slot's is (AFK-1173). `held`, where given, is the
   * steps and ticks a close decided from (AFK-10867, Done on an ask with
   * fields): a rewrite or a tick moved since leaves it open, and false says so.
   */
  async function closeAskByCheck(
    by: TodoActor | null,
    id: string,
    line: string,
    check: AskCheck | null,
    opts: { closedBy?: string | null; person?: Actor | null; held?: { steps: AskStep[] | null; ticks: AskTick[] | null } } = {},
  ): Promise<boolean> {
    const { closedBy = "check", person = null } = opts;
    const asHeld = heldWhere(opts.held);
    const { changes } = await db
      .prepare(
        `UPDATE todos SET body = ${BODY_APPENDED}, updated_at = statement_timestamp(),
                          state = 'closed', outcome = 'done', closed_by = ?, closed_by_person_id = ?, closed_by_person_name = ?,
                          surfaces_on = NULL, iced_at = NULL, awaits = NULL,
                          stopped_at = NULL, stopped_by_person_id = NULL, stopped_by_person_name = NULL, upkeep_position = NULL, ${NO_WAIT}, closed_at = statement_timestamp()
          WHERE ${BY_KEY} AND state = 'open' AND hold = 'ask' AND hold_check IS NOT DISTINCT FROM ?::jsonb${asHeld.sql} AND ${BY_SET}`,
      )
      .run(line, line, closedBy, person?.id ?? null, person?.name ?? null, ...byKey(id), check ? JSON.stringify(check) : null, ...asHeld.params, byParam(by));
    return changes > 0;
  }

  /**
   * The product manager asks for these todos' readiness checks before
   * readying them (AFK-527, `check_readiness`). A todo already asked keeps
   * its stamp; one already checked is not asked again.
   */
  async function askReadiness(ids: string[]): Promise<void> {
    // One statement for the set (AFK-727), as each stamp below is.
    if (ids.length === 0) return;
    await db.prepare(
      `UPDATE todos SET readiness_asked_at = statement_timestamp()
        WHERE ${IN_KEYS} AND readiness_asked_at IS NULL AND readiness_checked_at IS NULL`,
    ).run(...inKeys(ids));
  }

  /** The ops manager has checked these todos (AFK-527): the ready sweep may start them. A check ends any deferral (AFK-1677). */
  async function markReadinessChecked(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await db.prepare(`UPDATE todos SET readiness_checked_at = statement_timestamp() WHERE ${IN_KEYS}`).run(...inKeys(ids));
    await db.prepare(`DELETE FROM readiness_deferrals WHERE todo_id IN (SELECT id FROM todos WHERE ${IN_KEYS})`).run(...inKeys(ids));
  }

  /**
   * The ops manager defers this todo's readiness check until `untilId`, one
   * of its needs, closes (AFK-1677). Writing again replaces it.
   */
  async function deferReadiness(todoId: string, untilId: string, note: string | null): Promise<void> {
    await db.prepare(
      `INSERT INTO readiness_deferrals (todo_id, until_todo_id, note) VALUES (?, ?, ?)
       ON CONFLICT (todo_id) DO UPDATE SET until_todo_id = excluded.until_todo_id, note = excluded.note,
                                           created_at = statement_timestamp()`,
    ).run(todoId, untilId, note);
    // Due the moment it lapses, rather than up to three hours after its last ask.
    await db.prepare("UPDATE todos SET readiness_woken_at = NULL WHERE id = ?").run(todoId);
  }

  /**
   * This product's deferrals that still hold (AFK-1677): the todo is open
   * and unchecked, and what it waits on is open and still one of its needs.
   */
  async function listReadinessDeferred(productId: string): Promise<{ ref: string; until: string; note: string | null; at: string }[]> {
    return (await db
      .prepare(
        `SELECT t.ref, u.ref AS "until", d.note, d.created_at AS "at"
           FROM readiness_deferrals d
           JOIN todos t ON t.id = d.todo_id
           JOIN todos u ON u.id = d.until_todo_id
          WHERE t.product_id = ? AND ${DEFERRAL_HOLDS}
          ORDER BY ${T_OLDEST_FILED}`,
      )
      .all(productId)) as { ref: string; until: string; note: string | null; at: string }[];
  }

  /** The platform has just sent the ops manager these todos' checks (AFK-527). */
  async function markReadinessWoken(ids: string[], at: string): Promise<void> {
    if (ids.length === 0) return;
    await db.prepare(`UPDATE todos SET readiness_woken_at = ? WHERE ${IN_KEYS}`).run(at, ...inKeys(ids));
  }

  /**
   * Claim the readiness asks about to be sent (AFK-527, AFK-654): stamp
   * `at` on each todo still waiting on its check with the stamp it was read
   * with, which is what made it due. Returns the ids claimed; a todo checked,
   * closed, unreadied or claimed by another tick since the read is left out,
   * and is not sent. A send that fails puts the stamps back with
   * `restoreReadinessWake`.
   */
  async function claimReadinessWake(todos: { id: string; wokenAt: string | null }[], at: string): Promise<string[]> {
    // One statement for the set (AFK-727), each todo held to its own stamp.
    if (todos.length === 0) return [];
    const claimed = new Set(
      (await db
        .prepare(
          `UPDATE todos t SET readiness_woken_at = ?::timestamptz
             FROM json_to_recordset(?::json) AS c(id text, "wokenAt" text)
            WHERE t.id = c.id AND t.readiness_woken_at IS NOT DISTINCT FROM c."wokenAt"::timestamptz
              AND t.state = 'open' AND t.hold IS NULL AND t.readiness_checked_at IS NULL
              AND t.readiness_asked_at IS NOT NULL
            RETURNING t.id`,
        )
        .pluck()
        .all(at, JSON.stringify(todos.map(({ id, wokenAt }) => ({ id, wokenAt }))))) as string[],
    );
    return todos.map((t) => t.id).filter((id) => claimed.has(id));
  }

  /** Undo `claimReadinessWake` for a send that failed: each stamp back where it is still this claim's. */
  async function restoreReadinessWake(todos: { id: string; wokenAt: string | null }[], at: string): Promise<void> {
    if (todos.length === 0) return;
    await db
      .prepare(
        `UPDATE todos t SET readiness_woken_at = c."wokenAt"::timestamptz
           FROM json_to_recordset(?::json) AS c(id text, "wokenAt" text)
          WHERE t.id = c.id AND t.readiness_woken_at = ?::timestamptz`,
      )
      .run(JSON.stringify(todos.map(({ id, wokenAt }) => ({ id, wokenAt }))), at);
  }

  /**
   * This product's todos waiting on a readiness check (AFK-527): open work,
   * not a hold, Ready or asked for, and not yet checked, nor deferred while
   * a need is open (AFK-1677), nor filed by an exploration while no
   * criteria cover it, on it or on its epic, since its product manager
   * writes them once afk hands it the filing (AFK-10210) — oldest filed
   * first. Whether the product checks at all is `readiness.ts`'s to say.
   */
  async function listReadinessPending(productId: string): Promise<Todo[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM todos
          WHERE product_id = ? AND state = 'open' AND hold IS NULL AND readiness_checked_at IS NULL
            AND readiness_asked_at IS NOT NULL
            AND NOT (
              acceptance IS NULL
              AND NOT EXISTS (SELECT 1 FROM epics e WHERE e.id = todos.epic_id AND e.acceptance IS NOT NULL)
              AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = todos.creator_session_id AND ${explorationSql("s")})
            )
            AND NOT EXISTS (
              SELECT 1 FROM readiness_deferrals d JOIN todos u ON u.id = d.until_todo_id
               WHERE d.todo_id = todos.id AND ${DEFERRAL_HOLDS_ON("todos")}
            )
          ORDER BY ${OLDEST_FILED}`,
      )
      .all(productId)) as TodoRow[];
    return rows.map(toTodo);
  }

  /**
   * The open incidents nobody has started, on every live product, oldest
   * mark first (AFK-1181): what the sweep starts ahead of the Ready queue,
   * whether or not Ready. One on Activity is already in hand.
   */
  async function listIncidentTodos(): Promise<Todo[]> {
    const rows = (await db
      .prepare(
        `SELECT t.* FROM todos t JOIN products p ON p.id = t.product_id
          WHERE t.incident_at IS NOT NULL AND t.state = 'open' AND t.on_activity_at IS NULL AND p.status = 'active'
          ORDER BY t.incident_at, ${T_OLDEST_FILED}`,
      )
      .all()) as TodoRow[];
    return rows.map(toTodo);
  }

  /**
   * Every open todo on these live products, or on every live product, on
   * Activity or not, oldest filed first: what the order is derived from
   * (AFK-1184, `order.ts`). On Activity counts, since an epic with work under
   * way is not delivered.
   */
  async function listOpenWork(productIds?: string[]): Promise<ListedTodo[]> {
    const rows = (await db
      .prepare(
        `SELECT ${T_LISTED} FROM todos t JOIN products p ON p.id = t.product_id
          WHERE t.state = 'open' AND p.status = 'active'
            AND (?::json IS NULL OR t.product_id IN (SELECT json_array_elements_text(?::json)))
          ORDER BY ${T_OLDEST_FILED}`,
      )
      .all(productIds ? JSON.stringify(productIds) : null, productIds ? JSON.stringify(productIds) : null)) as TodoRow[];
    return rows.map(toListedTodo);
  }

  /**
   * Every open todo whose day has come by `today`, soonest first, across every
   * product — what the surface sweep works through. A day already past is
   * due too: the platform may simply have been down when it came.
   */
  async function listTodosDue(today: string): Promise<Todo[]> {
    const rows = (await db
      .prepare(
        `SELECT * FROM todos
          WHERE state = 'open' AND surfaces_on IS NOT NULL AND surfaces_on <= ?::date
          ORDER BY surfaces_on, ${OLDEST_FILED}`,
      )
      .all(today)) as TodoRow[];
    return rows.map(toTodo);
  }

  /**
   * Write what a model read of a todo's waits (AFK-3166). Leaves
   * `updated_at` alone, as a kind write does: a reading is no edit of its
   * words. Returns false where there is no such row.
   */
  async function setWaitReading(id: string, reading: WaitReading, model: string): Promise<boolean> {
    const row = await db
      .prepare(`UPDATE todos SET wait_reading = ?, wait_read_at = ?, wait_read_model = ? WHERE ${BY_KEY} RETURNING id`)
      .get(JSON.stringify(reading), new Date().toISOString(), model, ...byKey(id));
    return row !== undefined;
  }

  /**
   * Open todos never read for their waits, or read as waiting on an event
   * nothing offers any more (AFK-3576), oldest first (AFK-3166), each with
   * its product: what the boot's backfill reads.
   */
  async function todosUnreadForWaits(limit = 1000): Promise<{ id: string; productId: string }[]> {
    const rows = (await db
      .prepare(
        `SELECT id, product_id FROM todos WHERE state = 'open'
           AND (wait_read_at IS NULL OR wait_reading::json->>'event' IN (SELECT json_array_elements_text(?::json)))
         ORDER BY created_at LIMIT ?`,
      )
      .all(JSON.stringify(RETIRED_WAIT_EVENTS), limit)) as { id: string; product_id: string }[];
    return rows.map((r) => ({ id: r.id, productId: r.product_id }));
  }

  /**
   * Write what afk read of a todo (AFK-3404): its kind, size and whether it
   * lands a change, with the reader's line and model, in one write. Leaves
   * `updated_at` alone: a reading is no edit of its words. Nobody sets a
   * kind by hand any more, so there is no pin to honour. A closed todo gets
   * no lands-code answer, since its path shows what happened.
   *
   * Returns the todo as it now stands, or null if there is no such row.
   */
  async function setTodoReading(id: string, answer: TodoKindAnswer): Promise<Todo | null> {
    const row = (await db
      .prepare(
        `UPDATE todos SET kind = ?, size = ?, lands_code = CASE WHEN state = 'open' THEN ?::boolean END,
                          kind_at = ?, kind_reason = ?, kind_model = ?
          WHERE ${BY_KEY} RETURNING *`,
      )
      .get(answer.kind, answer.size, answer.landsCode, new Date().toISOString(), answer.reason, answer.model, ...byKey(id))) as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /**
   * The todos the kind backfill reads (AFK-3404), oldest first, each with
   * its product: those
   * missing an answer within its scope. The scope is every todo whose kind
   * AFK-3404's migration nulled, every open todo, every todo closed done on or after
   * 10 Oct 2026, and every todo closed on or after 24 Oct 2026 whatever its
   * outcome (the schedule's replays read those). Missing is no kind, no
   * size, or, open, no lands-code answer. Asks and trust todos are never
   * read, since each wears its hold's mark.
   */
  async function todosUnreadForKind(limit = 5000): Promise<{ id: string; productId: string }[]> {
    const rows = (await db
      .prepare(
        `SELECT id, product_id FROM todos
          WHERE hold IS NULL
            AND (kind IS NULL OR size IS NULL
                 OR (state = 'open' AND lands_code IS NULL))
            AND (state = 'open'
                 -- Nulled by AFK-3404's migration: a kind no longer held, its read's time kept.
                 OR (kind IS NULL AND kind_at IS NOT NULL)
                 OR (outcome = 'done' AND closed_at >= '2026-10-10')
                 OR closed_at >= '2026-10-24')
          ORDER BY created_at LIMIT ?`,
      )
      .all(limit)) as { id: string; product_id: string }[];
    return rows.map((r) => ({ id: r.id, productId: r.product_id }));
  }

  /**
   * A todo's title and body as its filer sent them (AFK-3404): the
   * `add_todo` call in its filing session's events whose result names the
   * todo's id, sought within 15 minutes of its filing so the read stays in
   * one partition and that session's index. Null where none is found: a
   * person filed it, the session is gone, or it was filed another way.
   */
  async function filedCall(sessionId: string, todoId: string, createdAt: string): Promise<{ title: string; body: string } | null> {
    const contents = "jsonb_array_elements(CASE WHEN jsonb_typeof(p -> 'message' -> 'content') = 'array' THEN p -> 'message' -> 'content' ELSE '[]'::jsonb END)";
    const row = (await db
      .prepare(
        `WITH ev AS (
           SELECT seq, payload::jsonb AS p FROM session_events
            WHERE session_id = ? AND type = 'sdk'
              AND created_at BETWEEN ?::timestamptz - interval '15 minutes' AND ?::timestamptz + interval '15 minutes'
         ), res AS (
           SELECT c ->> 'tool_use_id' AS use_id FROM ev, ${contents} AS c
            WHERE c ->> 'type' = 'tool_result' AND c::text LIKE ?
            ORDER BY ev.seq LIMIT 1
         )
         SELECT c -> 'input' ->> 'title' AS title, c -> 'input' ->> 'body' AS body
           FROM ev, ${contents} AS c, res
          WHERE c ->> 'type' = 'tool_use' AND c ->> 'id' = res.use_id AND c ->> 'name' LIKE '%add_todo'
          LIMIT 1`,
      )
      .get(sessionId, createdAt, createdAt, likeContains(todoId))) as { title: string | null; body: string | null } | undefined;
    return row?.title ? { title: row.title, body: row.body ?? "" } : null;
  }

  return {
    getProduct,
    productsByIds,
    listProductNames,
    todoCountsFor,
    clientSiblings,
    listProductBriefs,
    listProducts,
    listAllProducts,
    listProductsForClient,
    listProductsWithContext,
    createProduct,
    productsCreatedBy,
    updateProduct,
    setProductStatus,
    todoPrefixFor,
    listProductRepos,
    getProductRepo,
    createProductRepo,
    updateProductRepo,
    relocateProductRepo,
    setProductRepoArchived,
    recordArchPass,
    recordUxPass,
    recordSecurityPass,
    recordOperationsPass,
    lastAskCheckWakeAt,
    claimAskCheckWake,
    setProductRole,
    roleEnabledAt,
    getTodo,
    inFiling,
    todosByIds,
    listedTodosByIds,
    todosByRefs,
    productStamp,
    todosByKeys,
    listTodosForProduct,
    listOpenTodosForProduct,
    listDeliveryWaiting,
    closedTodoPage,
    closedTodoCounts,
    openTodoIdsMatching,
    epicMemberCounts,
    searchTodos,
    listTodosMentioning,
    createTodo,
    todosFiledBy,
    todoRefsFiledBy,
    todoStatesByIds,
    todosInEpics,
    updateTodo,
    writeTodoText,
    appendTodoBody,
    setTodoAcceptance,
    setTodoIncident,
    setTodoState,
    reopenHeldFinding,
    todoClosers,
    todoPeople,
    setTodoOwner,
    setTodoAccount,
    setTodoAccountModel,
    todoToolsByCommand,
    setTodoToolsByCommand,
    setTodoOnActivity,
    takeClosedOffActivity,
    setTodoRest,
    setTodoWait,
    setTodoHold,
    setTodoIssue,
    patchTodoIssue,
    linkedTodosAt,
    linkedTodosOn,
    setClaimBody,
    setAskWorking,
    setAskCheck,
    setAskSteps,
    tickAskStep,
    answerAskSteps,
    askOutputs,
    setClickOp,
    approveClickOp,
    addNeedOnOpenAsk,
    handBackAsk,
    sendBackAsk,
    sentBackOutput,
    raiseAsk,
    asksBetween,
    asksFiledSince,
    listOpenHolds,
    listOpenHoldsIn,
    listSweptAsks,
    closeAskByCheck,
    markWaitMet,
    stampLandingWait,
    stampCopyWait,
    stampVerifyWait,
    stampAcceptedWait,
    markWaitImpossible,
    markAwaitImpossible,
    noteGuardrailWait,
    parkAgesFor,
    markAnswersDue,
    markParkSurfaced,
    clearParkSurfaced,
    todoWaitOf,
    claimTodoWait,
    restoreTodoWait,
    recordStartFailure,
    recordLostStart,
    stampIncidentWait,
    clearIncidentWaits,
    incidentWaitOf,
    incidentWaitsOf,
    clearStartFailure,
    requeueStart,
    listStartFailedTodos,
    listDueRests,
    retellRests,
    listOpenOnActivity,
    askReadiness,
    markReadinessChecked,
    deferReadiness,
    listReadinessDeferred,
    markReadinessWoken,
    claimReadinessWake,
    restoreReadinessWake,
    listReadinessPending,
    listIncidentTodos,
    listTodosOnActivity,
    listOpenWork,
    setTodoSurfacesOn,
    setTodoAwait,
    redateTodoAwait,
    liftTodoAwait,
    listAwaiting,
    surfaceTodo,
    setTodoIced,
    liftTodoStop,
    listTodosDue,
    setTodoReading,
    setWaitReading,
    todosUnreadForWaits,
    todosUnreadForKind,
    filedCall,
  };
}

export type Products = ReturnType<typeof makeProducts>;
