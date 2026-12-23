// First, so a module's own `promisify(execFile)` is of the counted one.
import "./outside-count";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { API_ROUTES, decide, type Rule } from "./route-manifest";
import { SIGHT_HEADER } from "./access";
import { loadRoleWorld, sightIn } from "./roles";
import { clientOfProduct, homeOf, scopeOfThing } from "./scope-of";
import { seesOwner, seesProduct, type Sight } from "./sight";
import { macPerson } from "./people";
import { localCell } from "./capacity";
import { createAccount, listAccounts, setAccountBudgets, defaultAccount } from "./store/bound/accounts";
import { listPendingAmendments } from "./store/bound/amendments";
import { addAsset } from "./store/bound/assets";
import { putByEyeCheck } from "./store/bound/by-eye";
import { putDeliveryChain, recordVerdict } from "./store/bound/chains";
import { createClient, listClients } from "./store/bound/clients";
import { addCell } from "./store/bound/cells";
import { answerDeferredQuestion, deferQuestion } from "./store/bound/deferred-questions";
import { putDeliveryTarget, recordEvaluation, updateDelivery } from "./store/bound/deliveries";
import { publishDesign } from "./store/bound/designs";
import { sendForReview } from "./store/bound/artefact-reviews";
import { createDoc, setDocAccepted } from "./store/bound/docs";
import { createEpic, getEpicWithMembers, listEpicsForProduct, setTodoEpic } from "./store/bound/epics";
import { addJourney } from "./store/bound/journeys";
import { checkRunOutput, createLanding, startCheckRun, updateLanding } from "./store/bound/landings";
import { limitWindows, recordLimitReading } from "./store/bound/limit-readings";
import { addMac, createMacJob } from "./store/bound/macs";
import { addTodoNeed, removeTodoNeed } from "./store/bound/needs";
import { signInPerson } from "./store/bound/people";
import { requestPlaceNext, preparePlaceNext } from "./store/bound/place-next";
import { setPool } from "./store/bound/pools";
import { recordForeignCommits } from "./store/bound/foreign-commits";
import { CHECKS_BY_REBASE } from "./pull-requests/setting";
import { createProduct, createProductRepo, updateProductRepo, getProduct, patchTodoIssue, listTodosOnActivity, listTodosForProduct, listProducts, markReadinessChecked, setTodoOnActivity, setTodoWait, setProductRole, markWaitMet, setTodoAcceptance, setTodoRest } from "./store/bound/products";
import { createProposal, addProposalVersion } from "./store/bound/proposals";
import { setMilestone, setPace, placeRow } from "./store/bound/roadmap";
import { grantRole } from "./store/bound/roles";
import { appendSessionEvent, setSessionStatus, createSession, getSession, listSessionsFor, listSessionsInProduct, setSessionRunner } from "./store/bound/sessions";
import { recordSpend } from "./store/bound/spend";
import { seedConnection } from "./store/bound/connections";
import { connection } from "./store/bound/connection";
import { addIssueReplies } from "./store/bound/upstream";
import { nameStill, startTakingStill, endStill, queueStill, startTakingQueued } from "./store/bound/stills";
import { askLetThrough, letThroughsOf } from "./store/bound/journey-answers";
import { createTodo, fileHold, setTodoState } from "./store/bound/todo-writes";
import { putDeclaredPlatform } from "./store/bound/click-op-platforms";
import { PERSONAL_CLIENT_ID } from "./store/clients";
import { writeDeliverySecret } from "./delivery/secrets";
import { addTeamNote, createTeam, listTeams, recordEvents } from "./store/bound/teams";
import { bareRepoPath, prepareBare } from "./git-remote";
import { REF_KINDS_MAX } from "./domain/journeys";
import { ACTIVITY_COLUMN_CAP, ACTIVITY_URL, PRODUCT_DETAIL_LEAN } from "./domain/route-contracts";
import { ACTIVITY_COLUMNS } from "./activity-order";
import { OPS_POLICY_TITLE, WORKING_AGREEMENT_TITLE } from "./domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { macToken } from "./mac-service/tokens";
import { PERSON_HEADER, hashToken } from "./sign-in";
import { PRESSED_BY_HEADER, PROOF_SESSION_ISSUER, PROOF_SESSION_NAME, PROOF_SESSION_SUBJECT } from "./proof-session";
import { deleteSetting, setSetting } from "./store/bound/settings";
import { SEED_STAMP_KEY } from "./hub-seed-keep";
import { PER_UNIT, Q3, REAL } from "./real-board";
import { freshenInboxSummary } from "./inbox";
import { recordInboxArrival, recordInboxGone } from "./store/bound/inbox-pushes";
import type { InboxStayRow } from "./domain/activity";
import { freshenPlan, planAfterWrite } from "./plan-kept";
import { forgetPlanTodos } from "./plan-read";
import { localCeiling, setLocalCeiling } from "./capacity";
import { holdMacSubscriptions } from "./account-holder";
import { epicKey, todoKey } from "./order";
import { addUnits, boardProduct, expectChain, expectGrowth, forgetHeld, grewBy, jumped, measure, measuresDiffer, medianMeasure, warmOverview, type BoardProduct, type Measure } from "./statement-budget";

// A home of its own, before anything reads AFK_HOME as it loads: the fixture's repos are made under it.
// In /tmp, never tmpdir(): the payloads carry paths under it, such as each product's workspace, so a home
// under tmpdir() made the bytes a unit read the length of TMPDIR (AFK-9069). Removed once the file ends.
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync("/tmp/afk-route-budgets-");
  // Its own secrets directory, under that home: a delivery secret it holds is never another file's, since the shared one serves the whole run.
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});
afterAll(() => rmSync(process.env.AFK_HOME!, { recursive: true, force: true }));

// Delivery's commands run in the user's shell environment, which only shell-env.test.ts probes for real.
vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

// A Metrics look waits on its parts for 3 s, then answers that it is still reading (rule 2.33): on a host too busy to read them
// that fast, the measure counted that answer rather than the read (AFK-9395), so here a look waits for its read.
vi.mock("./metrics-kept", async (importOriginal) => ({ ...(await importOriginal<typeof import("./metrics-kept")>()), METRICS_COLD_WAIT_MS: 300_000 }));

/**
 * Every GET route's budget (AFK-1744, T3 of
 * [the plan](doc:6e3a1247-de96-4272-8e8c-c05334d50fd3)), as AFK-720 began
 * for some twenty named reads. Each route in the manifest that answers GET
 * is called on a board of N units per product and again at 2N, and what it
 * costs must not grow with the board:
 *
 * - **statements**, as `statement-budget.ts` counts them;
 * - **subprocesses** and **outside fetches** (`outside-count.ts`), which is
 *   where Releases' cost was (AFK-1672);
 * - **payload**: a single thing's read answers the same within 2%, a list
 *   grows by at most its recorded bytes per unit, and nothing reaches 1 MB.
 *
 * A list is measured at 3N too (AFK-1769). Its growth from 2N to 3N may not
 * exceed its growth from N to 2N, so a list that grows faster than its rows,
 * as one carrying each row's chain of needs did, fails on a small board.
 * Then its size is projected to the board at Q3's size (`Q3`, in
 * `real-board.ts`, beside `REAL`, which the tier's seed holds): its bytes
 * at 3N, plus its ceiling for each item that board holds beyond the test
 * board's, must stay under 1 MB. A ceiling bounds a list's growth, never its
 * size, and Backlog was 1.15 MB on the real board while its 2N board passed.
 *
 * Counts, not timings, which flake on the lander's shared VM. A route that
 * grows today records the growth as its ceiling with `by`, the todo that
 * lowers it, and is held there exactly. A route with no entry fails, so a
 * new GET route arrives with its budget. Only a stream, the git remote, a
 * passthrough of stored bytes and a sign-in's or GitHub's redirect may be exempt, each
 * saying why; a machine's poll that reads the store is measured like any
 * other.
 */
const N = 2;
const PRODUCTS = 2;
/** The units the board gains between two measures. */
const ADDED = N * PRODUCTS;
/** The units on the board at its last measure, 3N. */
const UNITS = 3 * ADDED;
/**
 * What else the board gains between two measures (AFK-2105), so a read that
 * awaits something once per client, product, epic or filer grows with it: a
 * client with a product of its own, and an epic with an open member on each
 * of the units' products and on that new one. Each unit's open todo is filed
 * by its own exploration (`addUnit`), so an epic's filers grow with its
 * members. And two Claude accounts, a subscription and a paid one, each
 * with spend (`accountsOn`, AFK-2126), so a read awaited once per account
 * grows too.
 */
const GROWN = { clients: 1, products: 1, epics: PRODUCTS + 2, accounts: 2 };

const ONE_MB = 1024 * 1024;
/** A done todo in a Plan fold (AFK-3814): its ref, title and closing, 136 to 153 bytes on afk on 10 Nov 2026. */
const DONE_BYTES = 170;
/**
 * Plan's folded answer for each open todo on its product (AFK-4525): a folded
 * row carries its counts, bar and waits, not its todos, so it grows little
 * with them. On the real board (`route_readings`, 14 to 20 Nov 2026) afk's
 * folded Plan answered 22 to 26 KB a look on average, and at most 31,043
 * bytes, on 16 Nov at about 640 open todos (23,025 at 471 on 20 Nov): under
 * 50 bytes an open todo. Held at 100 (AFK-4526), which projects under 1 MB at
 * Q3's open todos on one product.
 */
const FOLDED_PLAN_BYTES = 100;
/** The Roadmap's own order, which only a read of the Roadmap names (AFK-2203). */
const ROADMAP_READ = /\broadmap_rows\b/;

/**
 * The most statements pace may make at N (AFK-1814). Before it, pace made
 * 86 on this board, reading the Inbox whole for the cells' schedule and
 * working its schedule out twice. Its two more since AFK-2754 are the one
 * read of every pool, for the account its product's new work goes to. Its one more since AFK-3144
 * is its schedule's read of every open tier-1 upkeep todo, and its one more
 * since AFK-3145 the read of since when each resting Do's recorded install
 * or delivery wait has run, made once where any stands.
 */
const PACE_MOST = 35;

/**
 * What a list's payload grows with: `each` of the real board's `of` for
 * every unit the test board gains, and the page it is cut to, or the most a
 * window it lists holds at Q3's size, where it is.
 * `faster` names the todo that makes a list grow no faster than its rows,
 * where it grows faster today, and holds it to that until the todo lands.
 * `by` names the todo that lowers a list projected over 1 MB at Q3's size
 * (Verification standard 2.26): it passes over, and fails once it projects
 * under, so the `by` comes off as its todo lands (`expectProjected`).
 */
type Grows = { bytes: number; by?: string; of: keyof typeof REAL; each: number; page?: number; faster?: string };

/** A list's projected bytes at Q3's size: what it answers at 3N, and its ceiling for each item beyond. */
function projected(at3N: number, grows: Grows): { bytes: number; items: number } {
  const items = Math.min(Q3[grows.of], grows.page ?? Infinity);
  const beyond = Math.max(0, items - grows.each * UNITS);
  return { bytes: at3N + Math.ceil((grows.bytes / grows.each) * beyond), items };
}

/** A list's projection held under 1 MB, or held over it while `by` names the todo that lowers it (AFK-3805). */
function expectProjected(said: string, bytes: number, by?: string): void {
  if (by) {
    expect(bytes, `${said}, under 1 MB: take off its \`by\` (${by})`).toBeGreaterThanOrEqual(ONE_MB);
    return;
  }
  expect(bytes, said).toBeLessThan(ONE_MB);
}

/** What a route's growth is held to: 0, or a recorded ceiling and the todo that lowers it. */
type Ceiling = { growth: number; by?: string };

type Board = {
  products: BoardProduct[];
  /** Two Activity cards resting a year out, which `/api/activity#due` makes due, one of them held by a need (AFK-3341). */
  due: DueCards;
  /** The products of the clients the board gains, each with a scaffold and no units. */
  grown: BoardProduct[];
  design: string;
  asset: string;
  question: string;
  /** The first unit's amendment, as its Inbox pane reads it (AFK-2116). */
  amendment: string;
  /** A by-eye check on the first product (AFK-1953): its pane's read. */
  byEye: string;
  /** A proposal on the design (AFK-1951): its pane's read. */
  proposal: string;
  /** What to place next on the first product (AFK-1952), listing the proposal and an epic: its pane's read. */
  placeNext: string;
  /** A Mac in the pool, as its agent calls. */
  mac: string;
  /** The hub's Do's runner token, as its Mac tools call. */
  runner: string;
  /** The newest of the Mac jobs the hub's Do holds, one a unit. */
  job: string;
  /** A running landing a card's Do sleeps on, by its id: its page's and Activity's region's read (AFK-4951, AFK-4953). */
  landingId: string;
  releases: Releases;
  /**
   * A milestone on the first product whose closure spans products and grows
   * (AFK-2752): each step it needs every product's newest unit, so the
   * strip's read is measured over more todos, on more than one order.
   */
  milestone: string;
  /** Its ref, which its page's *Where it stands* names (AFK-2905). */
  milestoneRef: string;
  /** Work that crosses the board's two products once (`crossOn`), for the leak walk alone (AFK-2033). */
  cross: Cross;
  /** An open ask on the first product, holding its hub: Start never starts one, so its journey reads no Roadmap (AFK-2203). */
  ask: string;
  /** An open todo on the first product that nobody has started and the Roadmap queues (AFK-1832): its journey reads the kept reading's start. */
  queued: string;
  /** An artefact on the first product, sent for review once (AFK-14486): its Review row's read. */
  artefact: string;
  /** A journey on the first product, its hub todo's criteria naming it (AFK-1856): its page's read. */
  journey: string;
  /** A taken still of the first product's hub todo (AFK-1866): its pane's read. */
  still: string;
  /** A Do's ask to let the hub todo's still through, not taken at its branch head (AFK-5870): its pane's read. */
  letThrough: string;
  /** A Do on the first product parked with answers owed (AFK-2957): its stored cards read the queued lines. */
  queuedSession: string;
  /** A Do on the first product parked on a stored card nobody has answered (AFK-8532): its stored cards read no queued lines. */
  unansweredSession: string;
  /** That Do's todo, whose journey reads whom its question waits on (AFK-13961). */
  unansweredTodo: string;
  /** An exploration on the first product that each step gives a document, a design and an entry (`touchedOn`): its details pane's read (AFK-2242). */
  toucher: string;
  /** An unmanaged product beside the first, with an accepted Working agreement and what afk asked of its team (AFK-2658): its Overview's read. */
  unmanaged: string;
  /** A todo on the first product gaining a Do and an unlanded landing each step (`workedOn`, AFK-10697): its sessions' read. */
  worked: { id: string; ref: string };
};

/**
 * Releases at size, as afk's own installation is (AFK-1672): a product whose
 * two one-step chains each name the verified and range gates over one repo, delivered
 * at its first commit, whose main gains commits with every unit, each passed
 * by the tech lead, so each chain's move reads a range that doubles with the
 * board, and a todo landed at that first commit, whose journey's Released
 * step reads both chains' rows (AFK-2270). The board's other product has no chains, and an Ops schedule naming
 * two health URLs that refuse at once, which Releases fetches. Neither may
 * cost more git calls or fetches as the board grows.
 */
type Releases = { productId: string; checkout: string; bare: string; commits: number; landed: string; first: string };

const COMMITS_A_UNIT = 5;
const CHAINS = ["hub", "cell"];

const asTier = { ...process.env, GIT_AUTHOR_NAME: "afk", GIT_AUTHOR_EMAIL: "budget@afk.invalid", GIT_COMMITTER_NAME: "afk", GIT_COMMITTER_EMAIL: "budget@afk.invalid" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: asTier }).trim();

async function releasesProduct(products: BoardProduct[]): Promise<Releases> {
  const p = products[0];
  // A repo landing through pull requests beside it (AFK-10413), whose commits afk didn't land the Overview's GET lists (`notLandedOn`).
  await createProductRepo(p.id, "shop");
  await updateProductRepo(p.id, "shop", { pullRequests: CHECKS_BY_REBASE });
  // Two steps' worth from the start, so the newest five are full before the board's first measure.
  for (const step of [100, 101]) await notLandedOn(p.id, step);
  const repo = await createProductRepo(p.id, "deploy");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo.localPath, "main.tf"), 'resource "fixture_bucket" "hub" {}\n');
  git(repo.localPath, "add", ".");
  git(repo.localPath, "commit", "-qm", "The first bucket");
  const first = git(repo.localPath, "rev-parse", "HEAD");
  const bare = bareRepoPath((await getProduct(p.id))!.slug, "deploy");
  await prepareBare(bare, repo.localPath);
  const token = path.join(mkdtempSync(path.join(tmpdir(), "afk-route-budget-")), "tfc-token");
  writeFileSync(token, "a-tfc-token-for-the-stub");
  await setProductRole(p.id, "tech_lead", true);
  for (const name of CHAINS) {
    await putDeliveryTarget(p.id, name, {
      kind: "terraform",
      api: "stub://tfc",
      organization: "budget",
      workspace: `route-budget-${name}`,
      repo: "deploy",
      directory: ".",
      credential: token,
      config: null,
      health: "http://127.0.0.1:9/health",
      // Placed (AFK-5506), so Releases by version (AFK-5513) lists what they took.
      place: { installation: "budget", rung: name === "hub" ? "staging" : "production", group: "deploy" },
    });
    await putDeliveryChain(p.id, name, { artefact: `the ${name}`, steps: [{ target: name, gates: [{ gate: "verified" }, { gate: "range" }] }] }, "deploy", first);
    const received = await recordEvaluation({
      productId: p.id,
      target: name,
      version: first,
      changes: [],
      changeText: "",
      pins: {},
      sessionId: null,
      job: "ops_manager",
      evidence: [],
    });
    const at = new Date(Date.now() - 24 * 3_600_000).toISOString();
    await updateDelivery(received.id, { state: "delivered", what: `the ${name}`, judgement: "seeded", confirmedAt: at, finishedAt: at });
  }
  await recordVerdict({ productId: p.id, repo: "deploy", sha: first, role: "tech_lead", verdict: "pass", note: "the first", sessionId: null, fixedBy: null, replacedNote: null });
  // The other product has no chains: its places are the health URLs its Ops schedule names, both refusing.
  const policy = await createDoc(
    { productId: products[1].id, roleJob: "ops_manager" },
    OPS_POLICY_TITLE,
    "# Ops policy\n\n```ops-schedule\nstg_health: http://127.0.0.1:9/health\nprod_health: http://127.0.0.1:9/prd/health\n```\n",
  );
  await setDocAccepted(policy.id, true);
  const landed = await createTodo(p.id, "Landed in deploy", BY_HUMAN);
  const landing = await createLanding({ productId: p.id, repoName: "deploy", sessionId: null, ref: landed.ref, branch: "b", headSha: first });
  await updateLanding(landing.id, { state: "landed", landedSha: first });
  return { productId: p.id, checkout: repo.localPath, bare, commits: 1, landed: landed.id, first };
}

/** An artefact with a diagram, sent for review once by link (AFK-14486). */
async function artefactSentOn(productId: string): Promise<string> {
  const doc = await createDoc({ productId, artefact: true }, "High-level design", "# Flow\n\n```mermaid\nflowchart LR\n  a --> b\n```\n");
  await sendForReview({ documentId: doc.id, version: 1, how: "link", lastsMs: 86_400_000, diagrams: [], by: null });
  return doc.id;
}

/** Main gains a unit's commits, each passed, and afk's remote fetches them. */
async function addCommits(r: Releases, units: number) {
  for (let i = 0; i < units * COMMITS_A_UNIT; i++) {
    writeFileSync(path.join(r.checkout, "CHANGES.md"), `change ${++r.commits}\n`);
    git(r.checkout, "add", ".");
    git(r.checkout, "commit", "-qm", `Change ${r.commits}`);
    const sha = git(r.checkout, "rev-parse", "HEAD");
    await recordVerdict({ productId: r.productId, repo: "deploy", sha, role: "tech_lead", verdict: "pass", note: "passed", sessionId: null, fixedBy: null, replacedNote: null });
  }
  // Through prepareBare's queue, so no fetch the code under test starts into
  // this bare runs beside it (AFK-3206, AFK-3442).
  await prepareBare(r.bare, r.checkout);
}

/**
 * Done members of the product's epic, one a unit (AFK-3814): what Plan's
 * fold for the epic's row lists, so its GET is measured over a history that
 * grows, as a long-lived epic's does.
 */
async function doneInEpic(p: BoardProduct) {
  for (let i = 0; i < N; i++) {
    const t = await createTodo(p.id, `Done in its epic ${p.units}.${i}`, BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, t.id, p.epic);
    await setTodoState(BY_PLATFORM, t.id, "closed", "done");
  }
}

/**
 * A Plan read as the look after a nudge meets it (AFK-1832, AFK-3814): its
 * kept reading caught up with the board, and the product's todos read
 * afresh, as they are once the minute `plan-read.ts` keeps them for is up.
 * The reading is one begun after the todos are forgotten (`planAfterWrite`,
 * AFK-10005): `freshenPlan` there joined the refresh the call had already
 * begun, which could read the todos kept before the grow's last writes.
 */
async function warmPlan(b: Board, key: string): Promise<void> {
  await call(b, key);
  forgetPlanTodos();
  await planAfterWrite(b.products[0].id);
}

/**
 * The board's journey, with the roadmap's milestones on the product manager's tab (AFK-12522): the board's milestone
 * names the journey on its `Journey:` line, so the tab reads Journeys' standings, and one reached, so it reads a
 * reached one's closure.
 */
async function journeyWithMilestones(productId: string, milestoneId: string) {
  const journey = await addJourney({ productId, title: "An idea explored and filed", roles: ["Admin"], why: "Most work starts as a conversation." });
  await setTodoAcceptance(BY_PLATFORM, milestoneId, `1. Its work is done.\nJourney: ${journey.ref}`);
  const reached = await createTodo(productId, "The board's reached milestone", BY_HUMAN);
  await setMilestone(BY_PLATFORM, reached.id, true);
  const reachedWork = await createTodo(productId, "The reached milestone's work", BY_HUMAN);
  await addTodoNeed(BY_PLATFORM, reached.id, reachedWork.id);
  await setTodoState(BY_PLATFORM, reachedWork.id, "closed", "done");
  await setTodoState(BY_PLATFORM, reached.id, "closed", "done");
  return journey;
}

/** An epic with one open member on `p`, as a product gains one with its work. */
async function epicOn(p: BoardProduct) {
  const epic = await createEpic({ productId: p.id, title: `Epic ${p.units} of ${p.id.slice(0, 8)}` });
  const member = await createTodo(p.id, `Member of epic ${epic.ref}`, BY_HUMAN, "An epic's open member.");
  await setTodoEpic(BY_PLATFORM, member.id, epic.id);
}

/**
 * What crosses the board's two products, made once before the measures, so
 * no budget's growth moves (AFK-2033): the leak walk calls the cut routes on
 * it, so each has something on the second product to cut. A todo on the
 * first product filed by the second's exploration, in an epic homed on the
 * second; a todo on the second filed by the first's exploration, in an epic
 * homed on the first, naming the first's todo in its body; a document on the
 * first written by the second's exploration; and a todo on the second filed
 * by the first's tech lead. The first epic's row is placed on the first
 * product's order, so its pace names it.
 */
type Cross = { todo: string; epic: string; doc: string; origin: string; clickOp: string };

async function crossOn([p, q]: BoardProduct[]): Promise<Cross> {
  const there = await createEpic({ productId: q.id, title: "An epic homed elsewhere" });
  const todo = await createTodo(p.id, "Filed from elsewhere", { creator: "agent", sessionId: q.origin });
  await setTodoEpic(BY_PLATFORM, todo.id, there.id);
  // Placed on the first product's order, so its row is named on its pace and Roadmap too.
  await placeRow(BY_PLATFORM, p.id, epicKey(there.id));
  const here = await createEpic({ productId: p.id, title: "An epic with a member elsewhere" });
  const member = await createTodo(q.id, "Filed from here", { creator: "agent", sessionId: p.origin }, `Follows ${todo.ref}.`);
  await setTodoEpic(BY_PLATFORM, member.id, here.id);
  const doc = await createDoc({ productId: p.id }, "Written from elsewhere", "A document.", "", q.origin);
  // The first product's tech lead, on which `setProductRole` is switched on, files on the second, so its role sessions' rows name it.
  const lead = await createSession("product", p.id, "Tech lead", "tech_lead");
  await setSessionStatus(lead.id, "ended");
  await createTodo(q.id, "Filed by a role", { creator: "agent", sessionId: lead.id });
  // Its product manager files on the second and places the epic homed there, so the Managers tab's lines name both (AFK-3786).
  const pm = await createSession("product", p.id, "Product manager", "product_manager");
  await setSessionStatus(pm.id, "ended");
  await createTodo(q.id, "Filed by the product manager", { creator: "agent", sessionId: pm.id });
  await appendSessionEvent(pm.id, "epic_placed", { epicId: there.id, at: "end", back: false });
  // A client's click-op platform proposed and approved on the second product, and a click op on the first in afk's browser on it (AFK-12454).
  const clickOp = await clickOpCrossing(p, q);
  return { todo: todo.ref, epic: here.id, doc: doc.id, origin: p.origin, clickOp };
}

/** A click op on `p` on a platform its client declared, approved on `q`: the platforms card and the click op's pane name `q` and its session. */
async function clickOpCrossing(p: BoardProduct, q: BoardProduct): Promise<string> {
  const clientId = (await clientOfProduct(p.id))!;
  const platform = "Crossing tickets";
  await putDeclaredPlatform({
    name: platform,
    at: { scope: "client", id: clientId },
    signIn: "https://tickets.example.test/sign-in",
    account: { url: "https://tickets.example.test/account", read: { kind: "text", selector: "[data-account]" } },
    signOut: { url: "https://tickets.example.test/sign-out" },
    hosts: [{ host: "tickets.example.test", kind: "own" }],
    why: "The box office",
    proposedBy: (await getSession(q.origin))!.ref!,
    approvedByProductId: q.id,
  });
  const { hold } = await fileHold({
    productId: p.id,
    hold: "ask",
    title: "Open the box office",
    body: "",
    action: null,
    check: null,
    working: { wall: "not_invited", platform, why: "only a person's sign-in reaches it", tried: "https://tickets.example.test/api/" },
    steps: [{ text: "Open it." }],
    clickOp: {
      effect: "The box office opens.",
      reach: "The box office",
      undo: "Close it again",
      platform,
      account: "box@fixture.example.test",
      hosts: ["tickets.example.test"],
      signIn: { kind: "screen" },
      keeps: [],
      uses: [],
      approvers: "production",
      approved: null,
    },
    filedBy: BY_HUMAN,
    forTodos: [],
  });
  return hold.ref;
}

/** Each product's chained card (`chainedOn`), by product id. */
const chained = new Map<string, string>();

/**
 * A card on Activity whose Do is parked on a message from the Do on `p`'s
 * newest unit's todo, which needs the unit before it, and so on down its
 * chain of `CHAIN` (AFK-1923). One card a product, re-parked each step, so
 * its chain lengthens with the board while the board's lists don't: Activity
 * follows it to where it ends, in the same statements however long it runs.
 * A placed todo needs it (AFK-10663), so every look that walks a queued
 * todo's closure meets a parked need, and reads its parks and its chain.
 */
async function chainedOn(p: BoardProduct) {
  let id = chained.get(p.id);
  if (!id) {
    id = (await createTodo(p.id, "Chained card", BY_HUMAN)).id;
    await setTodoOnActivity(BY_PLATFORM, id, true);
    chained.set(p.id, id);
    const behind = await createTodo(p.id, "Needs the chained card", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, behind.id, id);
    await placeRow(BY_PLATFORM, p.id, todoKey(behind.id));
  }
  await setTodoWait(BY_PLATFORM, id, { on: { kind: "session", name: `${(await getProduct(p.id))!.slug}/do/${p.last.ref}` }, why: "Its word." });
}

/**
 * Two cards on Activity parked on a delivery (AFK-2356), on the product
 * each step grows: one on its own landed commit, stamped `own` as `wait_for`
 * stamps it from the landing (which Releases would list, so none is made
 * here), and one on another todo's. Which is which is on the
 * wait, so Activity reads nothing more for them however many there are. On a
 * grown product, whose roadmap and releases no route here reads, and on a
 * target it doesn't have, so only the board's lists see them.
 */
async function deliveryCardsOn(p: BoardProduct, step: number) {
  const sha = step.toString(16).padStart(40, "0");
  for (const own of [true, false]) {
    const card = await createTodo(p.id, own ? "Proving its own change" : "Waiting on another's change", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, card.id, true);
    await setTodoWait(BY_PLATFORM, card.id, { on: { kind: "delivery", target: "stg", repo: "app", commit: sha, ...(own ? { own: true as const } : {}) }, why: "Its delivery." });
  }
}

/** The landings the board has gained. */
let landings = 0;

/** A card on `p` whose Do sleeps on a landing of `repoName`. */
async function landingCard(p: BoardProduct, repoName: string, title: string) {
  const todo = await createTodo(p.id, title, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const landing = await createLanding({ productId: p.id, repoName, sessionId: null, ref: todo.ref, branch: "b", headSha: "a".repeat(40) });
  await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "landing", landingId: landing.id, repo: repoName, branch: "b" }, why: "Its landing." });
  return { todo, landing };
}

/**
 * A card whose Do sleeps on its running landing (AFK-2291), its suite's tail
 * kept: the one the landing's read is measured on. A repo runs one landing at a
 * time, so the board gains queued ones (`landingOn`), never running ones.
 */
async function runningLanding(p: BoardProduct): Promise<{ landing: string }> {
  const running = await landingCard(p, "app", "Landing");
  await updateLanding(running.landing.id, { state: "running", step: "checking: suite" });
  const suite = await startCheckRun({ productId: p.id, repoName: "app", landingId: running.landing.id, name: "suite", trigger: "land", sha: "b" });
  await checkRunOutput(suite.id, "✓ src/lib/a.test.ts (3 tests)\n".repeat(20));
  return { landing: running.landing.id };
}

/**
 * The unit's card on Activity, its Do now asleep on a landing queued on a
 * repo of its own (AFK-2291), so the measured pane's queue stays its size
 * and the board gains no todo beyond its units': Activity reads every
 * card's place and repo's week in the same statements however many wait.
 */
async function landingOn(p: BoardProduct): Promise<void> {
  const card = (await listTodosOnActivity()).find((t) => t.productId === p.id && t.title === `Active ${p.units}`);
  if (!card) throw new Error(`no Active ${p.units} on Activity`);
  const repoName = `repo-${++landings}`;
  const landing = await createLanding({ productId: p.id, repoName, sessionId: null, ref: card.ref, branch: "b", headSha: "a".repeat(40) });
  await setTodoWait(BY_PLATFORM, card.id, { on: { kind: "landing", landingId: landing.id, repo: repoName, branch: "b" }, why: "Its landing." });
}

/**
 * A todo on the first product that gains a Do and a landing each step, the
 * landing ended without landing, a conflict or a failed check (AFK-10697):
 * what Activity's picker lists of a todo that landed after a few tries, and
 * its sessions' route is measured on. The hub, which the todo page's
 * Work section is measured on, gains none, as its references hold mentions.
 */
async function workedOn(p: BoardProduct, worked: { id: string; ref: string }, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const session = await createSession("todo", worked.id, "Do", "do");
    await setSessionStatus(session.id, "ended");
    const landing = await createLanding({ productId: p.id, repoName: "app", sessionId: session.id, ref: worked.ref, branch: `worked-${++landings}`, headSha: "c".repeat(40) });
    await updateLanding(landing.id, { state: i % 2 ? "failed" : "conflict" });
  }
}

/**
 * The Claude accounts the board gains each step (AFK-2126): a subscription
 * with both windows read this week, and a paid account with budgets, each
 * with spend on the first product's hub todo, its hub Do and its epic's
 * member, which the spend lines, an exploration's details, the meters and
 * the pools' budgets read. So a read awaited once per account grows.
 */
async function accountsOn(b: Board, step: number) {
  const p = b.products[0];
  const now = Date.now();
  const iso = (ms: number) => new Date(now + ms).toISOString();
  // Under a fixed root no machine chooses: nothing reads these files, and the route only sends each path
  // back, so a path under tmpdir() made the bytes an account read the length of TMPDIR (AFK-9069).
  const token = (name: string) => `/afk-budgets/accounts/grown-${name}-${step}.token`;
  const sub = await createAccount(`Grown subscription ${step}`, token("subscription"));
  const resetsAt = iso(2 * 24 * 3_600_000);
  await recordLimitReading({ accountId: sub.id, at: iso(-2 * 3_600_000), window: "seven_day", resetsAt, utilization: 0.2 });
  await recordLimitReading({ accountId: sub.id, at: iso(-3_600_000), window: "seven_day", resetsAt, utilization: 0.3 });
  await recordLimitReading({ accountId: sub.id, at: iso(-3_600_000), window: "five_hour", resetsAt: iso(3_600_000), utilization: 0.4 });
  const paid = await createAccount(`Grown paid ${step}`, token("paid"), { provider: "anthropic" });
  await setAccountBudgets(paid.id, { daily: 100, weekly: 500, monthly: 1000 });
  const member = (await getEpicWithMembers(p.epic))!.members[0];
  if (!member) throw new Error("the first product's epic has no member to spend on");
  for (const accountId of [sub.id, paid.id]) {
    await recordSpend({ source: "session", accountId, sessionId: p.hubSession, todoId: p.hub.id, costUsd: 1, at: iso(-90 * 60_000) });
    await recordSpend({ source: "session", accountId, todoId: member.id, costUsd: 1, at: iso(-90 * 60_000) });
  }
}

/**
 * Commits on main on GitHub that afk didn't land, grown each step on the
 * first product's repo landing through pull requests (AFK-10413): the
 * Overview's GET counts a month of them and sends the newest five, so its
 * statements and bytes stay as they were however many the record holds.
 */
async function notLandedOn(productId: string, step: number) {
  const now = Date.now();
  const commits = Array.from({ length: ADDED }, (_, i) => ({
    sha: `${step}`.padStart(4, "0") + `${i}`.padStart(36, "0"),
    author: `Person ${i} <p${i}@acme.example>`,
    committedAt: new Date(now - (step * ADDED + i) * 60_000).toISOString(),
    subject: `A change pushed straight to main, ${step}.${i}`,
  }));
  await recordForeignCommits(productId, "shop", commits);
}

/**
 * What one session touched, grown each step (AFK-2242): a document it wrote
 * on each of a todo, a product and a client, and a design it drew, each on
 * the step's grown product or client, so
 * no other route's item gains a row. So the details pane, which names each
 * one's owner and scope, shows a read awaited once per row.
 */
async function touchedOn(b: Board, clientId: string, product: BoardProduct) {
  const step = b.grown.length;
  for (const owner of [{ todoId: product.hub.id }, { productId: product.id }, { clientId }]) {
    await createDoc(owner, `Touched ${step}`, "A document it wrote.", "", b.toucher);
  }
  await publishDesign({
    owner: { productId: product.id },
    manifest: { title: `Drawn ${step}`, boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }], notes: [] },
    files: [],
    note: "The first.",
    sessionId: b.toucher,
  });
}

/**
 * A read of every repo under a GitHub owner for every session of Personal
 * (AFK-10360), so the Connections GET reads what its row's "reads nothing
 * now" needs: every product's fence, kept, and the client's listeners.
 */
async function codeReadOn(clientId: string): Promise<void> {
  await seedConnection(
    { id: "conn-code-read", clientId, tool: "git", reach: "https://github.com/budget-agency", identity: { kind: "user", name: "budget-user" }, credentialRef: "none", lapsesAt: null },
    { id: "use-code-read", productId: null, purpose: "read", scope: "*", public: false },
  );
}

/** What the board gains with each unit beyond `addUnit`'s: a live Mac job on the hub's Do; and, each step, what `GROWN` says, a card parked on a chain, two on a delivery, and a unit's card asleep on a queued landing. */
/**
 * An unmanaged product on the first product's client (AFK-2658): a tracker
 * connection, an accepted Working agreement, and three linked todos, one
 * that the hub todo needs and afk followed up with no reply, one the team
 * answered, and one closed done. Made once, since what afk asks of a team is
 * capped by its agreement, never grown with the board.
 */
async function unmanagedBeside(productId: string, workRef: string): Promise<string> {
  const clientId = (await getProduct(productId))!.clientId;
  const api = await createProduct("Unmanaged API", { clientId, managed: false });
  heldTeam = (await listTeams(clientId))[0].id;
  const place = "example.atlassian.net/API";
  const conn = await seedConnection(
    { id: `conn-${api.id}`, clientId, tool: "jira", reach: "example.atlassian.net", identity: { kind: "service", name: "afk-api" }, credentialRef: "none", lapsesAt: null },
    { id: `use-${api.id}`, productId: api.id, purpose: "tracker", scope: place, public: false },
  );
  const agreement = await createDoc(
    { productId: api.id, roleJob: "ops_manager" },
    WORKING_AGREEMENT_TITLE,
    "# Working agreement\n\n## Terms\n\n```working-agreement\ntracker:\n  issue_type: Task\n  labels: [afk]\n```\n",
  );
  await setDocAccepted(agreement.id, true);
  const linked = async (title: string, key: string, forTodos: string[]) => {
    const issue = { key, url: `https://example.atlassian.net/browse/${key}`, connectionId: conn.use.id, tool: "jira", place, restricted: false, forRef: null };
    return (await fileHold({ productId: api.id, hold: "issue", title, body: "Filed by afk.", action: null, check: null, issue, filedBy: BY_HUMAN, forTodos })).hold;
  };
  const quiet = await linked("A field the work needs", "API-1", [workRef]);
  await patchTodoIssue(quiet.id, { nudgedAt: new Date(Date.now() - 2 * 86_400_000).toISOString() });
  const answered = await linked("A status code to describe", "API-2", []);
  await addIssueReplies(answered.id, [{ author: "Dana", body: "On it.", at: new Date().toISOString(), byAfk: false, forRef: null }]);
  const done = await linked("A header to accept", "API-3", []);
  await setTodoState(BY_PLATFORM, done.id, "closed", "done");
  // A request to the team that the hub todo waits on (AFK-14296), raised at a meeting, so the team has an Inbox item and its brief a request and a conversation.
  const request = { teamId: heldTeam, kind: "know" as const, need: "Whether a refund can go to two cards.", why: "The work needs it.", known: [{ line: "A refund names one payment.", source: "the API's docs" }], neededBy: null, about: null, linkedTodoId: null, closed: null };
  const asked = (await fileHold({ productId, hold: "request", title: "Can one refund be split across two cards?", body: "", action: null, check: null, request, filedBy: BY_HUMAN, forTodos: [workRef] })).hold;
  await recordEvents({ id: heldTeam, clientId }, [{ kind: "raise", requestId: asked.id, at: new Date(Date.now() - 86_400_000).toISOString(), how: "meeting" }], null);
  return api.id;
}

async function grow(b: Board) {
  const client = await createClient(`Grown client ${b.grown.length + 1}`);
  // A pool of its own (AFK-2754), so the pools grow with the clients and a route that reads them one at a time shows it.
  await setPool({ kind: "client", id: client.id }, [{ accountId: (await defaultAccount()).id }]);
  const product = await boardProduct(`Grown product ${b.grown.length + 1}`, client.id);
  b.grown.push(product);
  // An accepted Ops policy of its own, naming no place, so a read once per policy shows and the rows stay as they were (AFK-2129).
  const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "# Ops policy\n\n```ops-schedule\nsoak: 24h\n```\n");
  await setDocAccepted(policy.id, true);
  await touchedOn(b, client.id, product);
  for (const p of [...b.products, product]) await epicOn(p);
  for (const p of b.products) {
    for (let i = 0; i < N; i++) {
      const job = await createMacJob({ kind: "simulator", sessionId: p.hubSession, todoRef: p.hub.ref, label: `Unit job ${i}`, needs: {}, spec: {} });
      if (p === b.products[0]) b.job = job.id;
    }
    await addUnits(p, N);
    await doneInEpic(p);
    await chainedOn(p);
    await landingOn(p);
  }
  for (const p of b.products) await addTodoNeed(BY_PLATFORM, b.milestone, p.last.id);
  await deliveryCardsOn(product, b.grown.length);
  await accountsOn(b, b.grown.length);
  await notLandedOn(b.products[0].id, b.grown.length);
  await workedOn(b.products[0], b.worked, N);
  // A Mac's one person holds every subscription, as its boot and any pick give them (AFK-1053), so a
  // schedule worked out with a free slot, as the queued todo's journey's is (AFK-1832), changes no holder.
  await holdMacSubscriptions();
  await addCommits(b.releases, N);
  await notedTeamOn();
}

/** A team of Personal's that gains notes as the board grows (AFK-14294), so the Teams list, which reads none, shows it if it starts to. */
let notedTeam = "";
async function notedTeamOn(): Promise<void> {
  notedTeam ||= (await createTeam({ clientId: PERSONAL_CLIENT_ID, name: "Noted team", people: [], holderPersonId: null, productIds: [], by: null })).id;
  for (let i = 0; i < N; i++) await addTeamNote(notedTeam, `How they like requests, ${i}.`, null);
}

/**
 * A Do parked on a stored card, its answer given and untold, so its answers
 * are queued for a slot (AFK-626): the session whose stored cards take the
 * queued lines' read (AFK-2957).
 */
async function parkedWithAnswers(productId: string, step: number): Promise<{ todo: string; session: string }> {
  const todo = await createTodo(productId, `Parked with answers ${step}`, BY_HUMAN);
  const session = await createSession("todo", todo.id, "Do", "do");
  const q = await deferQuestion({ productId, todoId: todo.id, sessionId: session.id, question: `Go on, ${step}?`, options: [{ label: "Yes" }, { label: "No" }] });
  await answerDeferredQuestion(q.id, ["Yes"], null);
  await queueAnswers(todo.id);
  return { todo: todo.id, session: session.id };
}

/** A Do on Activity parked on a stored card not yet answered, so its wait isn't met (AFK-8532). */
async function parkedUnanswered(productId: string): Promise<{ session: string; todo: string }> {
  const todo = await createTodo(productId, "Parked on an unanswered card", BY_HUMAN);
  const session = await createSession("todo", todo.id, "Do", "do");
  await deferQuestion({ productId, todoId: todo.id, sessionId: session.id, question: "Go on?", options: [{ label: "Yes" }, { label: "No" }] });
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "the user's answer" });
  return { session: session.id, todo: todo.id };
}

/** On Activity, parked on its card and the wait met: its answers queued for a slot. */
async function queueAnswers(todoId: string): Promise<void> {
  await setTodoOnActivity(BY_PLATFORM, todoId, true);
  await setTodoWait(BY_PLATFORM, todoId, { on: { kind: "card" }, why: "the user's answer" });
  await markWaitMet(todoId);
}

/**
 * The Dos parked with answers owed on the products the board gains, one
 * each (AFK-2957): queued only while the stored cards' queued item is
 * measured, and taken off Activity after it, since other reads on the
 * board loop over queued cards' products today and would grow with them.
 */
const grownParked = new Map<string, string>();

/** `grownParked`, made the first time and its answers queued again each time after. */
async function parkGrown(b: Board): Promise<void> {
  for (const [i, p] of b.grown.entries()) {
    const todo = grownParked.get(p.id);
    if (todo) await queueAnswers(todo);
    else grownParked.set(p.id, (await parkedWithAnswers(p.id, i + 1)).todo);
  }
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

type DueCards = { due: string; held: string; holder: string };

const YEAR_OUT = () => ({ at: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(), why: "Waits on the world.", for: "blocked" as const });

/** Two cards on Activity resting a year out, as the unit's card does, each its Do's session ended, and an open todo to hold one by. */
async function dueCardsOn(p: BoardProduct): Promise<DueCards> {
  const [due, held, holder] = [await createTodo(p.id, "Due on Activity", BY_HUMAN), await createTodo(p.id, "Due, held by a need", BY_HUMAN), await createTodo(p.id, "Holds a due card", BY_HUMAN)];
  for (const t of [due, held]) {
    await setTodoOnActivity(BY_PLATFORM, t.id, true);
    await setSessionStatus((await createSession("todo", t.id, "Do", "do")).id, "ended");
    await setTodoRest(BY_PLATFORM, t.id, YEAR_OUT());
  }
  return { due: due.id, held: held.id, holder: holder.id };
}

/**
 * Both cards' rests over, and the second held by a need written since its
 * Start (AFK-2787): only that one sends `restsOver`'s needs and the held
 * card's wait chain, AFK-2869's two links where a card is held.
 */
async function makeDue(c: DueCards): Promise<void> {
  const past = { at: new Date(Date.now() - 60_000).toISOString(), why: "Waited an hour.", for: "proving" as const };
  await setTodoRest(BY_PLATFORM, c.due, past);
  await setTodoRest(BY_PLATFORM, c.held, past);
  await addTodoNeed(BY_PLATFORM, c.held, c.holder);
}

/** Both cards resting a year out again, the need gone. */
async function undoDue(c: DueCards): Promise<void> {
  await removeTodoNeed(BY_PLATFORM, c.held, c.holder);
  await setTodoRest(BY_PLATFORM, c.due, YEAR_OUT());
  await setTodoRest(BY_PLATFORM, c.held, YEAR_OUT());
}

type Measured = {
  /** The path and query, params filled in; defaults to the pattern with each `[param]` filled from the board. Its path is the params' own, or `call()` refuses it (AFK-2874). */
  url?: (b: Board) => string;
  /** Params beyond what the manifest's scope names. */
  params?: (b: Board) => Record<string, string | string[]>;
  headers?: (b: Board) => Record<string, string>;
  /** The status it answers with; 200 unless named. */
  status?: number;
  statements?: Ceiling;
  /**
   * Its longest chain of statements, each waiting for the one before to
   * answer (AFK-3341), held exactly at N, 2N and 3N: for the reads a page
   * makes on every nudge, whose links each pay the board's holds.
   */
  chain?: number;
  spawned?: Ceiling;
  fetched?: Ceiling;
  /** A list's bytes per unit the board gains, and what it grows with; absent, the answer is a single thing's and holds within 2%. */
  perUnit?: Grows;
  /**
   * What a poll would find already done, run before each measure and not
   * counted: by default the route called once, so what a process does once
   * (a probe, a row made the first time it is asked for) is not the read's.
   * `again` where a measure at this size came before it (AFK-10053).
   */
  warm?: (b: Board, again: boolean) => Promise<void>;
  /**
   * Whether the route is also called once counted after its `warm`, as the
   * measure calls it (AFK-9395): by default only where it has no `warm` of
   * its own, since one such leaves the measure cold on purpose.
   */
  rehearse?: boolean;
  /** What undoes, after the measure, what `warm` made for this item alone, so no other route's measure meets it. */
  after?: (b: Board) => Promise<void>;
};

type Exempt = { exempt: "stream" | "git" | "passthrough" | "redirect"; why: string };

type Budget = Measured | Exempt;

const isExempt = (b: Budget): b is Exempt => "exempt" in b;

/** The start the queued todo's journey gave at each size, read as its warm-up left it (AFK-1832). */
const queuedStarts: (string | null)[] = [];

/** The most cards one look at Activity sends (AFK-11914): each column's cap, seven times. */
const ACTIVITY_PAGE = ACTIVITY_COLUMNS.length * ACTIVITY_COLUMN_CAP;

/** Proof session's id, which the board makes before any measure, so `/api/people` meets it at every size. */
let proofSessionId = "";

const BUDGETS: Record<string, Budget> = {
  // Each lists every account, which the board gains two of a step (AFK-2126).
  "/api/accounts": { perUnit: { bytes: 300, of: "accounts", each: GROWN.accounts / ADDED } },
  "/api/accounts/check": {},
  // An account's check as the dialog reads it back while it runs (AFK-4711): kept in memory, one account's at most.
  "/api/accounts/[id]/check": { params: () => ({ id: "default" }) },
  // A Kiro sign-in as its person reads it back while it runs (AFK-8027): kept in memory, one flow's at most, and none for anyone else.
  "/api/accounts/sign-in/[id]": { params: () => ({ id: "none" }), status: 404 },
  "/api/accounts/holds": { url: (b) => `/api/accounts/holds?scope=product:${b.products[0].id}`, perUnit: { bytes: 60, of: "accounts", each: GROWN.accounts / ADDED } },
  "/api/pools": { url: (b) => `/api/pools?scope=product:${b.products[0].id}`, perUnit: { bytes: 60, of: "accounts", each: GROWN.accounts / ADDED } },
  // A Mac has no installation CA for IAM Roles Anywhere (AFK-2634): its 404 is the whole of the route there.
  "/api/accounts/roles-anywhere-ca": { status: 404 },
  // Each account with its provider and every client a pool or a share ties to it, and every client once (AFK-7488): 108 bytes a unit.
  "/api/accounts/shares": { perUnit: { bytes: 130, of: "accounts", each: GROWN.accounts / ADDED } },
  // 2,250 bytes a card (AFK-8801), which projected about 1,019,000 bytes at Q3's 450 cards, and about 1,667,000 at its 750
  // since Q3 counts 300 sessions working in an hour (AFK-11826). Since AFK-11914 a look sends at most ACTIVITY_COLUMN_CAP cards
  // a column, so the projection stops at seven columns of it, wherever Q3's cards sit. Here a card adds 1,099 since
  // AFK-8801 (2,197 a unit of two, 29 Nov 2026). On the real board a card weighed 3,144 bytes a look before it: 697,915 bytes
  // at 222 cards at 23:00 UTC on 28 Nov (`route_readings`, and `todos.on_activity_at` read with `query_history` on 29 Nov),
  // at most 1,008,790 at about 300 at 22:00 on 26 Nov, 3,363 a card. Of that, the 222 todos' rows read 770 bytes a card of
  // null fields and 329 of the fields Activity no longer sends, so a card weighs about 2,050 there and 2,260 at that peak,
  // less its idle fields: `placing` alone, NO_PLACING on every started todo, is 96.
  // Measured as this release's page asks, with lean cards; a bare GET, a tab on the release before, answers them whole.
  "/api/activity": { chain: 6, url: () => ACTIVITY_URL, perUnit: { bytes: 4500, of: "cards", each: 2, page: ACTIVITY_PAGE } },
  // With cards due, one of them held by a need (AFK-3341): the branch where AFK-2869 found Activity's costly chain.
  "/api/activity#due": { chain: 8,
    perUnit: { bytes: 4500, of: "cards", each: 2, page: ACTIVITY_PAGE },
    url: () => ACTIVITY_URL,
    warm: async (b) => {
      await makeDue(b.due);
      await call(b, "/api/activity#due");
    },
    after: (b) => undoDue(b.due),
  },
  "/api/alert-sources": { url: (b) => `/api/alert-sources?product=${b.products[0].id}` },
  "/api/approvals-needed": { url: () => "/api/approvals-needed?scope=all" },
  "/api/assets/[id]": { exempt: "passthrough", why: "an attachment's stored bytes, read by its id: nothing in it grows with the board" },
  "/api/assets/[id]/meta": {},
  "/api/audit": {},
  "/api/audit/changes": { exempt: "passthrough", why: "an Admin's own build of a month's record of changes (AFK-5444): its step, read from this server's memory, or its built file, recorded as a decision each time it is taken; nothing in the step grows with the board" },
  "/api/auth/callback": { exempt: "redirect", why: "the identity provider's redirect back, once per sign-in, before anyone is a person" },
  "/api/auth/sign-in": { exempt: "redirect", why: "a redirect to the identity provider, once per sign-in" },
  // A by-eye check's pane (AFK-1953): the check, its environment's last arrival and its item's earlier answers, none of which grows with the board.
  "/api/by-eye/[id]": {},
  "/api/cells": { perUnit: { bytes: 60, of: "clients", each: GROWN.clients / ADDED } },
  "/api/cells/agent/tree/[token]": { exempt: "passthrough", why: "a git tree's tar, streamed to a cell agent once per offered tree" },
  // Real: 67,656 bytes for 4 clients, 17 KB a client (23 Oct 2026, AFK-2105).
  "/api/clients": { statements: { growth: 1, by: "AFK-2130" }, perUnit: { bytes: 4250, of: "clients", each: GROWN.clients / ADDED } },
  // Its accounts list every account (AFK-2126).
  "/api/clients/[id]": { perUnit: { bytes: 270, of: "accounts", each: GROWN.accounts / ADDED } },
  // A client's connections and their uses (AFK-9810), which grow with its own connections, never with the board.
  "/api/clients/[id]/connections": {},
  "/api/clients/[id]/connections/github": {},
  "/api/clients/[id]/credentials": {},
  "/api/clients/[id]/delivery-secrets": {},
  // The Remove dialog's read (AFK-8310), on a dialog's open: a secret held as a file, its holders read across every product's targets and tools.
  "/api/clients/[id]/delivery-secrets/[name]": { params: () => ({ id: PERSONAL_CLIENT_ID, name: HELD_DELIVERY_SECRET }) },
  // A client's own allow-list (AFK-11819), which grows with its own entries, never with the board.
  "/api/clients/[id]/egress": {},
  "/api/clients/[id]/landscape": {},
  "/api/clients/[id]/reach": { perUnit: { bytes: 40, of: "clients", each: GROWN.clients / ADDED } },
  "/api/clients/[id]/siem-export": {},
  // A client's teams (AFK-14294), which grow with its own teams, never with the board, nor with the notes a team gains each grow (`notedTeamOn`).
  "/api/clients/[id]/teams": {},
  // What a team's dialogs choose from, as one opens: who may hold a team, and an Admin's unmanaged products.
  "/api/clients/[id]/teams/choices": {},
  "/api/connections/github/callback": { exempt: "redirect", why: "GitHub's redirect back once a person installs afk's reader App, once per press of Install" },
  "/api/connections/github-app/callback": { exempt: "redirect", why: "GitHub's redirect back once a person installs afk's GitHub App, once per press of Install" },
  "/api/designs": { url: (b) => `/api/designs?product=${b.products[0].id}` },
  "/api/designs/[id]": {},
  "/api/designs/[id]/pdf/[version]": { exempt: "passthrough", why: "a design version's stored PDF, by id and version" },
  "/api/designs/[id]/shares": {},
  "/api/designs/[id]/stills/[version]/[...board]": { exempt: "passthrough", why: "a board's stored still, by id, version and file" },
  // Purge a deleted document (AFK-6802): one id looked up, a document that still exists.
  "/api/doc-purge": { url: (b) => `/api/doc-purge?id=${b.products[0].lastDoc}` },
  // The secret files the move into OpenBao left (AFK-10955): a handful on any board, none on a seeded one.
  "/api/moved-files": {},
  "/api/docs/doc": { url: (b) => `/api/docs/doc?id=${b.products[0].lastDoc}` },
  // An artefact's review (AFK-14486), a person's read alone: its newest version's diagrams, its live links and its newest send, none growing with the board.
  "/api/docs/[id]/reviews": { params: (b) => ({ id: b.artefact }), headers: () => ({ [PERSON_HEADER]: "loopback" }) },
  // An artefact's Confluence row (AFK-14487): its newest place, its publish use, its newest version with that version's stored diagram hashes (AFK-14935), its page and its two newest presses, none growing with the board.
  "/api/docs/[id]/publish": { params: (b) => ({ id: b.artefact }) },
  // An artefact's edit made in Confluence (AFK-14492): its newest refused press holding one, and the published version it is read against, none growing with the board.
  "/api/docs/[id]/confluence-edit": { params: (b) => ({ id: b.artefact }) },
  // A document's History (AFK-1974): one page of 20 versions, and one version's diff, neither growing with the board.
  "/api/docs/history": { url: (b) => `/api/docs/history?id=${b.products[0].lastDoc}` },
  "/api/docs/version": { url: (b) => `/api/docs/version?id=${b.products[0].lastDoc}&version=1` },
  // Real: AFK-805's pane, about 2.4 KB a member (23 Oct 2026, AFK-2117). Over 1 MB at Q3's epic members until AFK-8802 lowers it.
  "/api/epics/[id]": { perUnit: { bytes: 4800, of: "epicMembers", each: 2, by: "AFK-8802" } },
  "/api/epics/[id]/spend": {},
  "/api/explorations": { chain: 4, perUnit: { bytes: 850, of: "liveExplorations", each: 1 } },
  "/api/gates": { url: () => "/api/gates?key=release:0123456789abcdef0123456789abcdef01234567" },
  // The clients an installation may be given to (AFK-9812), one short row each.
  "/api/git-of-record": { perUnit: { bytes: 80, of: "clients", each: GROWN.clients / ADDED } },
  "/api/git-of-record/github/created": { exempt: "redirect", why: "GitHub's redirect back once afk's App is made, once per install" },
  "/api/git-of-record/github-reader": {},
  "/api/git-of-record/github-fixture-writer": {},
  "/api/git-of-record/github-fixture-writer/created": { exempt: "redirect", why: "GitHub's redirect back once afk's fixture writer App is made, once per install" },
  "/api/git-of-record/github-reader/created": { exempt: "redirect", why: "GitHub's redirect back once afk's reader App is made, once per install" },
  "/api/in-flight": {},
  // The page asks for lean items, which leave an ask's todo and an amendment's edit to their panes (AFK-2116).
  // Real, lean: 91,641 bytes for 47 items, 1.9 KB an item, asks 1.1 KB, amendments 1.2 KB and questions 3.6 KB
  // (25 Oct 2026), against 292,523 whole. A unit's four measure 9,227 bytes; 9,636 since each names who it waits on
  // and where it sits for the reader (`to.who`, `place`, AFK-13843), about 100 bytes an item on this board.
  "/api/inbox": { chain: 8, url: () => "/api/inbox?items=lean", perUnit: { bytes: 9900, of: "inboxItems", each: 4 } },
  // Assign…'s menu on an ask (AFK-13841).
  "/api/inbox/assigned": { url: (b) => `/api/inbox/assigned?scope=product:${b.products[0].id}&key=ask:${b.ask}` },
  "/api/inbox/asker": { url: (b) => `/api/inbox/asker?question=${b.question}` },
  "/api/inbox/history": {},
  // A Mac issues no tokens: its 404 is the whole of the route there.
  "/api/issuer": { status: 404 },
  "/api/issuer/jwks": { status: 404 },
  "/api/issuer/openid-configuration": { status: 404 },
  "/api/kill-switch": {},
  "/api/macs": { perUnit: { bytes: 250, of: "macJobs", each: 1 } },
  "/api/macs/agent-source": { exempt: "passthrough", why: "the Mac agent's source, a file of the release, fetched once per agent start" },
  "/api/macs/agent/whoami": { headers: (b) => bearer(macToken(b.mac)) },
  "/api/macs/jobs": { headers: (b) => bearer(b.runner), perUnit: { bytes: 150, of: "macJobs", each: 0.5 } },
  "/api/macs/jobs/[id]": { headers: (b) => bearer(b.runner), params: (b) => ({ id: b.job }) },
  "/api/macs/jobs/[id]/appium/[[...path]]": { exempt: "passthrough", why: "a proxy to the Appium server on a job's Mac" },
  "/api/macs/jobs/[id]/files/[what]": { exempt: "passthrough", why: "a job's build output or log, stored bytes on the Mac's side" },
  "/api/macs/jobs/[id]/screenshot": { exempt: "passthrough", why: "a simulator's screenshot, taken on its Mac" },
  "/api/macs/mac.mjs": { exempt: "passthrough", why: "the Mac agent's bundle, a file of the release" },
  "/api/macs/setup.sh": { exempt: "passthrough", why: "the Mac join script, a file of the release" },
  // The MCP front door is POST; its GET says so.
  "/api/mcp": { status: 405 },
  "/api/metrics": {},
  "/api/metrics-export": {},
  "/api/models": {},
  /* Overview's read (AFK-979, AFK-981), at each scope, with This week kept. Its chains hold a
     queued todo's parked need, whose wait chain the closure reads (AFK-10663). */
  "/api/overview": { chain: 26,
    // Each product's row carries its week's spend, which the units now have (AFK-3082).
    perUnit: { bytes: 120, of: "products", each: GROWN.products / ADDED },
    warm: (b) => warmOverview(() => call(b, "/api/overview")),
    rehearse: true,
  },
  "/api/overview#client": { chain: 28,
    url: () => `/api/overview?client=${PERSONAL_CLIENT_ID}`,
    warm: (b) => warmOverview(() => call(b, "/api/overview#client")),
    rehearse: true,
  },
  "/api/overview#product": { chain: 27,
    // Lists no epics (AFK-6134), so nothing in it grows with them.
    url: (b) => `/api/overview?product=${b.products[0].id}`,
    warm: (b) => warmOverview(() => call(b, "/api/overview#product")),
    rehearse: true,
  },
  "/api/people": {},
  "/api/page-waits": {},
  // Proof session's read of its steps' own rows (AFK-13874), on a board with the fixture seed's stamp, taken off again after.
  "/api/proof-session/records": {
    headers: () => ({ [PERSON_HEADER]: `person:${proofSessionId}`, [PRESSED_BY_HEADER]: "AFK-1" }),
    warm: async () => {
      await setSetting(SEED_STAMP_KEY, "seeded");
    },
    rehearse: true,
    after: () => deleteSetting(SEED_STAMP_KEY),
  },
  "/api/products": { perUnit: { bytes: 250, of: "products", each: GROWN.products / ADDED } },
  // A product's detail as this release's pages ask for it (AFK-2962).
  "/api/products/[id]": { url: (b) => `/api/products/${b.products[0].id}?${PRODUCT_DETAIL_LEAN}` },
  // The bare GET, as a tab on the release before asks: the same answer, since auto-mode entries are retired (AFK-1010).
  "/api/products/[id]#whole": {},
  "/api/products/[id]/amendments/[amendmentId]": { params: (b) => ({ amendmentId: b.amendment }) },
  "/api/products/[id]/architect": {},
  // An unmanaged product's Overview (AFK-2658): what afk asked of its team is capped by its agreement, so nothing here grows with the board.
  "/api/products/[id]/asked": { params: (b) => ({ id: b.unmanaged }) },
  "/api/products/[id]/connections": {},
  "/api/products/[id]/credentials": {},
  "/api/products/[id]/decks": {},
  "/api/products/[id]/delivery-lead": {},
  "/api/products/[id]/docs": {},
  "/api/products/[id]/egress": {},
  "/api/products/[id]/environments": {},
  // The Security lead's guardrail card (AFK-3567): its 5 newest settled holds, which each unit's 3 keep at 5 from N.
  "/api/products/[id]/guardrails": {},
  // Each role's tab names its role (AFK-2566): its documents in one statement, the Roadmap and what the
  // product manager did since only on its tab, and with no role, as the release before asks, the whole answer.
  "/api/products/[id]/managers": { url: (b) => `/api/products/${b.products[0].id}/managers?role=tech_lead` },
  "/api/products/[id]/managers#product_manager": { url: (b) => `/api/products/${b.products[0].id}/managers?role=product_manager` },
  "/api/products/[id]/managers#whole": { url: (b) => `/api/products/${b.products[0].id}/managers` },
  // The ops manager's tab (AFK-2566): the second product, with the ops manager on; its entries beside the policy are retired (AFK-1010).
  "/api/products/[id]/managers#ops_manager": {
    url: (b) => `/api/products/${b.products[1].id}/managers?role=ops_manager`,
    params: (b) => ({ id: b.products[1].id }),
  },
  // What watches each place (AFK-2877): the policy, the product's sources, their groups and its probed URLs, each one statement.
  "/api/products/[id]/watched": {},
  // On the product with an accepted Ops policy, so its acceptances and Woke you rows are read at all (AFK-5363).
  "/api/products/[id]/managers/ops": {
    url: (b) => `/api/products/${b.products[1].id}/managers/ops`,
    params: (b) => ({ id: b.products[1].id }),
  },
  // Each role's latest page of 20 (AFK-724), which the units' roles fill as they spend (AFK-3082).
  "/api/products/[id]/managers/sessions": { perUnit: { bytes: 900, of: "roleSessions", each: PER_UNIT.roleSessions, page: 20 } },
  "/api/products/[id]/money-wait": {},
  // A product's journeys and one journey's page (AFK-1856): its journeys, the todos naming them and
  // their acceptances, each one statement however many there are. Main's declarations are kept.
  "/api/products/[id]/journeys": {},
  "/api/products/[id]/journeys/[ref]": { params: (b) => ({ ref: b.journey }) },
  "/api/products/[id]/journeys/[ref]/recordings/[recordingId]": { exempt: "passthrough", why: "a journey recording's stored clip, by id (AFK-1861)" },
  // A todo's still (AFK-1866): the still, its todo and its answer, by id, and its stored screenshot.
  "/api/products/[id]/stills/[stillId]": { params: (b) => ({ stillId: b.still }) },
  "/api/products/[id]/let-throughs/[letThroughId]": { params: (b) => ({ letThroughId: b.letThrough }) },
  "/api/products/[id]/stills/[stillId]/image": { exempt: "passthrough", why: "a still's stored screenshot, by id (AFK-1866)" },
  "/api/products/[id]/pace": {},
  "/api/products/[id]/default-owner": {},
  "/api/products/[id]/proposals/[proposalId]": { params: (b) => ({ proposalId: b.proposal }) },
  "/api/products/[id]/place-next/[placeNextId]": { params: (b) => ({ placeNextId: b.placeNext }) },
  // Place's menu (AFK-3594), read when it opens: the placed items, named, and the open milestones, from the order's one read.
  "/api/products/[id]/place": { perUnit: { bytes: 200, of: "roadmapRows", each: 0.5 } },
  "/api/products/[id]/releases": {},
  // Deployments (AFK-5512): Releases' kept reading, the targets and chains, and the product's last moves, capped at HISTORY_MOVES unless the look asks for more (`moves`).
  "/api/products/[id]/deployments": { url: (b) => `/api/products/${b.releases.productId}/deployments`, params: (b) => ({ id: b.releases.productId }) },
  "/api/products/[id]/releases#health": { url: (b) => `/api/products/${b.products[1].id}/releases`, params: (b) => ({ id: b.products[1].id }) },
  // Releases by version (AFK-5513): kept, walking main by its first parents back to the day the oldest version's landings are read from, only when main or that day moves, so flat as main grows.
  // Each group's newest VERSIONS_PAGE versions under the chip asked, so flat as the window's builds grow (AFK-9410).
  "/api/products/[id]/releases#versions": { url: (b) => `/api/products/${b.releases.productId}/releases?versions=1`, params: (b) => ({ id: b.releases.productId }) },
  // The move sheet names each commit it carries (AFK-1660), so it grows with the range.
  "/api/products/[id]/releases/move": { perUnit: { bytes: 700, of: "rangeCommits", each: (N * COMMITS_A_UNIT) / ADDED }, url: (b) => `/api/products/${b.releases.productId}/releases/move?row=chain:${CHAINS[0]}&index=0` },
  // Flat since the schedule reads the Inbox's summary and every product's cell at once (AFK-1814).
  // Plan (AFK-3592): the reading kept for the product (AFK-1832), caught up with the board before the measure, as the look
  // after a nudge reads it. Its counts by status and its bands are the kept order's (`RowCounts`), worked out once per reading.
  // Its bytes grow with the product's open todos, which every row and upkeep list, not with its rows (the tech lead, AFK-3802).
  // Lean rows (AFK-3814) carry each fold's count, not its done todos: afk's Plan answered 427,752 bytes at 11:00 UTC on
  // 10 Nov 2026 for 634 open todos, 130,731 of them the done todos of its 21 epics' rows and upkeep's week, so about 470 a
  // todo without them. Folded rows (AFK-4525), which the page and Up next ask for, carry no row's open todos either.
  "/api/products/[id]/plan": {
    url: (b) => `/api/products/${b.products[0].id}/plan?rows=folded`,
    perUnit: { bytes: FOLDED_PLAN_BYTES * 6, of: "productOpenTodos", each: 6 },
    warm: (b) => warmPlan(b, "/api/products/[id]/plan"),
  },
  // Lean rows, each row's open todos and all, for a tab on the build before AFK-4525 (rule 2.5): held at 500 a todo, over
  // 1 MB at Q3's open todos on one product until AFK-6544 stops them sending each row's open todos.
  "/api/products/[id]/plan#lean": {
    url: (b) => `/api/products/${b.products[0].id}/plan?rows=lean`,
    perUnit: { bytes: 500 * 6, of: "productOpenTodos", each: 6, by: "AFK-6544" },
    warm: (b) => warmPlan(b, "/api/products/[id]/plan"),
  },
  // Whole rows, done todos and all, for a tab on the build before AFK-3814 (rule 2.5): about 675 a todo on afk then, over
  // 1 MB at Q3's open todos on one product until AFK-6450 takes the whole shape away.
  "/api/products/[id]/plan#whole": {
    perUnit: { bytes: 900 * 6, of: "productOpenTodos", each: 6, by: "AFK-6450" },
    warm: (b) => warmPlan(b, "/api/products/[id]/plan"),
  },
  // At a tried pace Plan is worked out in the request (AFK-1832): what the kept reading costs each time it is worked out.
  "/api/products/[id]/plan#pace": {
    url: (b) => `/api/products/${b.products[0].id}/plan?rows=folded&pace=75`,
    perUnit: { bytes: FOLDED_PLAN_BYTES * 6, of: "productOpenTodos", each: 6 },
    warm: async () => forgetPlanTodos(),
  },
  // A Plan row as it unfolds (AFK-4525): read from Plan's kept reading, caught up before the measure as Plan's is, so it
  // makes no statement of its own. Upkeep's lists most of a product's open todos (580 of afk's 637 at 02:53 UTC on
  // 11 Nov 2026, the tech lead's reading), each as the lean answer sends it.
  // At Q3's open todos on one product, upkeep unfolded projects over 1 MB: AFK-6519 pages it.
  "/api/products/[id]/plan/todos": {
    url: (b) => `/api/products/${b.products[0].id}/plan/todos?row=upkeep`,
    perUnit: { bytes: 500 * 6, of: "productOpenTodos", each: 6, by: "AFK-6519" },
    warm: (b) => warmPlan(b, "/api/products/[id]/plan/todos"),
  },
  // At a tried pace a row's todos are drawn at it, so Plan is worked out in the request, cold, as `#pace` is.
  "/api/products/[id]/plan/todos#pace": {
    url: (b) => `/api/products/${b.products[0].id}/plan/todos?row=upkeep&pace=75`,
    perUnit: { bytes: 500 * 6, of: "productOpenTodos", each: 6, by: "AFK-6519" },
    warm: async () => forgetPlanTodos(),
  },
  // A Plan fold as it opens (AFK-3814): read from Plan's kept reading, caught up before the measure as Plan's is, so it makes
  // no statement of its own. Upkeep's grows with the week's closed todos, each unit's closed one, and an epic's with its done
  // members (`doneInEpic`). afk's were 136 and 153 bytes a todo on 10 Nov 2026, held at DONE_BYTES. Upkeep's is projected
  // at its 7 days' window sized at Q3, not a page the route cuts to (AFK-4526): afk closed 656 done todos with no epic in
  // the 7 days to 19 Nov 2026, its busiest week, and 623 in the 7 days to 23:40 UTC on 20 Nov, so 1,200 at 150 sessions
  // working in an hour to the 82 of the busiest hour then.
  "/api/products/[id]/plan/done": {
    url: (b) => `/api/products/${b.products[0].id}/plan/done?row=upkeep`,
    perUnit: { bytes: DONE_BYTES, of: "productClosedTodos", each: 1, page: 1200 },
    warm: (b) => warmPlan(b, "/api/products/[id]/plan/done"),
  },
  "/api/products/[id]/plan/done#epic": {
    url: (b) => `/api/products/${b.products[0].id}/plan/done?row=epic:${b.products[0].epic}`,
    perUnit: { bytes: DONE_BYTES * (N / ADDED), of: "epicMembers", each: N / ADDED },
    warm: (b) => warmPlan(b, "/api/products/[id]/plan/done#epic"),
  },
  // A milestone's page (AFK-2905, AFK-3592): its line, and the needs that joined this week, each with who added it, which grow with the board.
  "/api/products/[id]/plan#standing": {
    url: (b) => `/api/products/${b.products[0].id}/plan?milestones&standing=${b.milestoneRef}`,
    perUnit: { bytes: 900, of: "roadmapRows", each: 1 },
  },
  // Real, its null fields left off the rows (AFK-2160): afk's 363,109 bytes for 252 open todos on 23 Oct 2026,
  // 26,097 of them fixed (the epics) and 1,337 a row with its maps, so 0.66 MiB at 500. Held at 1,400 a row.
  // At Q3's open todos on one product, as at REAL's, the open half's three answers project over 1 MB: AFK-3806 lowers them.
  "/api/products/[id]/todos": { perUnit: { bytes: 8400, of: "productOpenTodos", each: 6, by: "AFK-3806" }, url: (b) => `/api/products/${b.products[0].id}/todos?rows=lean` },
  // Whole rows, for a tab still on the release before AFK-2160's: afk's 530,022 bytes for those 252, 2,000 a row.
  "/api/products/[id]/todos#whole": { perUnit: { bytes: 12000, of: "productOpenTodos", each: 6, by: "AFK-3806" } },
  /* The product page's Todos (AFK-724): the closed half, and its search and epic cut (AFK-833), on both halves. */
  "/api/products/[id]/todos#closed": {
    url: (b) => `/api/products/${b.products[0].id}/todos?half=closed&kind=feature,none&by=agent`,
    perUnit: { bytes: 3950, of: "productClosedTodos", each: 0.5, page: 50 },
  },
  "/api/products/[id]/todos#search": {
    url: (b) => `/api/products/${b.products[0].id}/todos?q=budget%20unit&epics=none&rows=lean`,
    perUnit: { bytes: 8400, of: "productOpenTodos", each: 6, by: "AFK-3806" },
  },
  "/api/products/[id]/todos#closed-search": {
    url: (b) => `/api/products/${b.products[0].id}/todos?half=closed&q=budget&epics=none`,
    perUnit: { bytes: 3950, of: "productClosedTodos", each: 0.5, page: 50 },
  },
  "/api/products/[id]/tools": {},
  "/api/products/[id]/transcript-review": {},
  // The Security lead's vulnerability card (AFK-3567): the open count, the worst 8 and the scans summed up, from N.
  "/api/products/[id]/vulnerabilities": { url: (b) => `/api/products/${b.products[0].id}/vulnerabilities?view=card` },
  // Whole rows and every scan, for a tab still on the release before AFK-3567's, the findings cut to the worst 200:
  // afk's whole answer was about 3.6 MB for 4,050 on 2 Nov 2026, 900 bytes a finding.
  "/api/products/[id]/vulnerabilities#whole": { perUnit: { bytes: 4500, of: "productOpenFindings", each: 5, page: 200 } },
  "/api/provider-groups": { perUnit: { bytes: 60, of: "clients", each: GROWN.clients / ADDED } },
  "/api/push": {},
  "/api/questions/[id]/image": { exempt: "passthrough", why: "a stored question's image, by id" },
  // A page's refs (AFK-1835): every unit's todo and exploration and every epic, so the three reads are held to three as the refs grow.
  "/api/refs": {
    url: () => `/api/refs?refs=${boardRefs.join(",")}`,
    warm: async (b) => {
      boardRefs = await refsOf(b);
      await call(b, "/api/refs");
    },
    perUnit: { bytes: 300, of: "mentions", each: 2, page: REF_KINDS_MAX },
  },
  "/api/record-retention": {},
  "/api/release": {},
  "/api/revive-hold": {},
  // A row per product (AFK-5513), about 220 bytes for one that places none of its targets.
  "/api/releases": { perUnit: { bytes: 250, of: "products", each: GROWN.products / ADDED } },
  // Deployments across products (AFK-5512): the store alone, every target's newest deliveries in one statement; a row per product.
  "/api/deployments": { perUnit: { bytes: 250, of: "products", each: GROWN.products / ADDED } },
  "/api/runner/[id]/transcript": { exempt: "passthrough", why: "a session's kept transcript file, handed to its runner once on a revive" },
  "/api/sessions": { perUnit: { bytes: 650, of: "sessions", each: 2 } },
  "/api/sessions/[id]": {},
  // What of a round's test waited for room (AFK-8193): the sessions made in a window of at most 6 hours, at most 20.
  "/api/sessions/room-waits": { url: () => `/api/sessions/room-waits?since=${new Date(Date.now() - 6 * 3_600_000 + 60_000).toISOString()}&until=${new Date().toISOString()}` },
  "/api/sessions/[id]/attachments/[attachmentId]": { exempt: "passthrough", why: "a message's stored attachment, by id" },
  // Measured on a session that touches a document, a design and an entry each step (AFK-2242).
  "/api/sessions/[id]/details": { params: (b) => ({ id: b.toucher }), perUnit: { bytes: 800, of: "sessionTouches", each: 5 / ADDED } },
  // A session's model is its job's (ADR 0006): the route says it is gone.
  "/api/sessions/[id]/model": { status: 410 },
  // Assign…'s menu on a session's work (AFK-13841): who steers at its scope, read once.
  "/api/sessions/[id]/owner": {},
  "/api/sessions/[id]/question-image": { exempt: "passthrough", why: "a live card's image, by the session's id" },
  "/api/sessions/[id]/screens": {},
  "/api/sessions/[id]/screens/till/[lease]": { exempt: "passthrough", why: "a till's screenshot, taken on its Mac" },
  "/api/sessions/[id]/stored-questions": {},
  // A Do parked with answers owed (AFK-2957): its line from the queued lines' read, over every due row,
  // with one more parked Do on each product the board gains.
  "/api/sessions/[id]/stored-questions#queued": {
    params: (b) => ({ id: b.queuedSession }),
    warm: async (b) => {
      await parkGrown(b);
      await call(b, "/api/sessions/[id]/stored-questions#queued");
    },
    after: async () => {
      for (const todo of grownParked.values()) await setTodoOnActivity(BY_PLATFORM, todo, false);
    },
  },
  // A Do parked on a question nobody has answered (AFK-8532): its wait unmet, so it reads no queued lines,
  // however many parked Dos the board gains with answers queued.
  "/api/sessions/[id]/stored-questions#unanswered": {
    params: (b) => ({ id: b.unansweredSession }),
    warm: async (b) => {
      await parkGrown(b);
      await call(b, "/api/sessions/[id]/stored-questions#unanswered");
    },
    after: async () => {
      for (const todo of grownParked.values()) await setTodoOnActivity(BY_PLATFORM, todo, false);
    },
  },
  "/api/sessions/[id]/stream": { exempt: "stream", why: "a session's event stream, held open: it has no one call to count" },
  "/api/settings/models": {},
  "/api/siem-export": {},
  "/api/sign-in-lock": {},
  // The Click ops switch (AFK-10220): one setting.
  "/api/click-ops": {},
  // The Click-op platforms cards (AFK-11817): a product's or a client's declarations, a few at most.
  "/api/click-ops/products/[id]/platforms": {},
  "/api/click-ops/clients/[id]/platforms": {},
  "/api/slides/[id]/clip": { exempt: "passthrough", why: "a slide's stored clip, by id" },
  // Every todo spent on in the window, and every exploration, unpaged (AFK-3082). Every unit's week is in the window it reads, 3,727 to 3,728 bytes a unit at any hour (AFK-3199), its role sessions 17 since the week was read again on 29 Nov 2026 (AFK-10769), 2,192 to 2,196 at six.
  "/api/spend": { chain: 6, perUnit: { bytes: 3800, of: "spentTodos", each: 6 } },
  // The first look after a boot (AFK-3558): the closed windows' rates forgotten, so its one book reads every window again.
  "/api/spend#cold": { chain: 6, perUnit: { bytes: 3800, of: "spentTodos", each: 6 }, url: () => "/api/spend", warm: async (b) => (await call(b, "/api/spend"), connection.closedRates.forgetAll()) },
  // A Mac's one person is made at boot, and the local cell the first time anything asks (AFK-1040, AFK-1188).
  // Its items, and the meter, pool and budget of each account the board gains (AFK-2126), some 640 bytes an account.
  "/api/status": { chain: 27,
    perUnit: { bytes: 800, of: "inboxItems", each: 4 },
    // As the chrome asks for it, with only what the chrome draws of the release (AFK-3924).
    url: () => "/api/status?release=chrome",
    // The Inbox's summary caught up with the board, so the keys it answers are the board's (AFK-1806).
    warm: async (b) => {
      await macPerson();
      await localCell();
      await call(b, "/api/status");
      await freshenInboxSummary();
    },
  },
  "/api/status/clocks": {},
  "/api/status/routes": {},
  "/api/status/soak": {},
  "/api/status/working": {},
  // Off a hub there is no terminal (AFK-2282).
  // A team's record (AFK-14294): the team Personal's unmanaged product runs under.
  "/api/teams/[id]": { params: () => ({ id: heldTeam }) },
  // The same team's Inbox item's brief (AFK-14296), with its request the hub todo waits on.
  "/api/teams/[id]/brief": { params: () => ({ id: heldTeam }) },
  "/api/terminal": { status: 409 },
  "/api/todos/[id]": { perUnit: { bytes: 150, of: "neededBy", each: 0.5 } },
  "/api/todos/[id]/account": {},
  // An Ask as the Guest it is assigned to reads it (AFK-14304): 404 to anyone who reads it by a role, as every reader here does.
  "/api/todos/[id]/guest": { params: (b) => ({ id: b.ask }), status: 404 },
  "/api/todos/[id]/tools": {},
  "/api/todos/[id]/journey": {},
  // An open ask's, as the Inbox's ask pane reads it (AFK-2203).
  "/api/todos/[id]/journey#ask": { params: (b) => ({ id: b.ask }) },
  // The same ask read for a person, which reads whether its Admins reach them (AFK-13961).
  "/api/todos/[id]/journey#ask-read": { params: (b) => ({ id: b.ask }), headers: () => ({ [PERSON_HEADER]: `person:${proofSessionId}` }) },
  // A Do parked on its stored question, whose journey reads whom the question waits on (AFK-13961).
  "/api/todos/[id]/journey#card": { params: (b) => ({ id: b.unansweredTodo }) },
  // An open todo the Roadmap queues and nobody has started (AFK-1832): its start from the reading kept for its
  // product. That reading is worked out with the local cell running Dos, so the schedule gives it a start, and
  // the cell is put back before the measure, so no other route's schedule moves: the look reads it as it stands.
  "/api/todos/[id]/journey#queued": {
    params: (b) => ({ id: b.queued }),
    warm: async (b, again) => {
      const was = await localCeiling();
      await setLocalCeiling(4);
      try {
        await call(b, "/api/todos/[id]/journey#queued");
        await freshenPlan(b.products[0].id);
        const start = ((await (await call(b, "/api/todos/[id]/journey#queued")).json()) as { projectedStart: string | null }).projectedStart;
        // One start a size, however many measures it takes.
        if (!again) queuedStarts.push(start);
      } finally {
        await setLocalCeiling(was);
      }
    },
  },
  // A card asleep on its running landing, its suite's tail kept (AFK-2291, AFK-2874).
  "/api/landings/[id]": { params: (b) => ({ id: b.landingId }) },
  "/api/todos/[id]/journey/released": {},
  // A todo landed in a repo two chains release (AFK-2270): Releases read whole, cold, and each place asked whether it carries the commit.
  "/api/todos/[id]/journey/released#chained": { url: (b) => `/api/todos/${b.releases.landed}/journey/released`, params: (b) => ({ id: b.releases.landed }) },
  "/api/todos/[id]/needs": { perUnit: { bytes: 150, of: "neededBy", each: 0.5 } },
  // Assign…'s menu on a todo (AFK-13841).
  "/api/todos/[id]/owner": {},
  "/api/todos/[id]/preview": {},
  // A click op's newest runs, five at most, each with its lines (AFK-10220); none for any other todo.
  "/api/todos/[id]/click-op": {},
  // As the todo page asks, with its landings (AFK-4952).
  "/api/todos/[id]/references": { url: (b) => `/api/todos/${b.products[0].hub.ref}/references?landings=1`, perUnit: { bytes: 450, of: "mentions", each: 1 } },
  // On a todo that gains a landing with each Do (`workedOn`), since its latest page carries every landing of the
  // todo beside the sessions (AFK-10697): read in one statement, so the count holds flat however many. 240 a
  // unit, from 200, for a picker row's six fields beside each session's: 223 measured on 26 Nov 2026.
  "/api/todos/[id]/sessions": { params: (b) => ({ id: b.worked.ref }), url: (b) => `/api/todos/${b.worked.ref}/sessions`, perUnit: { bytes: 240, of: "sessions", each: 0.5, page: 20 } },
  "/api/todos/[id]/spend": {},
  "/api/usage": {},
  "/api/version": {},
  // The Vercel card (AFK-6275): its installations' projects, read again through Vercel only past five minutes, none on the measured board.
  "/api/vercel/integration": {},
  // All clients › Connections (AFK-9810): every client's connections and their uses, a handful a client, read on the card's open.
  "/api/connections": {},
  "/api/vercel/callback": { exempt: "redirect", why: "Vercel's redirect back once a team installs afk's integration, once per press of Connect Vercel" },
  "/git/[...path]": { exempt: "git", why: "afk's git remote: git's smart HTTP, whose cost is the pack it sends" },
};

/** The GET routes the manifest names. */
const GETS = Object.entries(API_ROUTES)
  .filter(([, methods]) => methods.GET)
  .map(([pattern, methods]) => ({ pattern, rule: methods.GET! }));

/** The param a route's scope names, filled from the board. */
function scopeParam(rule: Rule, b: Board): Record<string, string> {
  const w = rule.where;
  if (!("param" in w) || w.at === "settings") return {};
  const p = b.products[0];
  const value: Record<string, string> = {
    product: p.id,
    client: PERSONAL_CLIENT_ID,
    todo: p.hub.ref,
    session: p.hubSession,
    epic: p.epic,
    design: b.design,
    asset: b.asset,
    question: b.question,
    byEye: b.byEye,
    doc: p.lastDoc,
  };
  return w.at in value ? { [w.param]: value[w.at] } : {};
}

/** A delivery secret of Personal's, held from the board's making on as a file in the suite's own secrets directory, for the Remove dialog's read to find. */
const HELD_DELIVERY_SECRET = "budget-held";

/** The team Personal's unmanaged product was given at its making (AFK-14294), for a team's record's read. */
let heldTeam = "";

function fill(pattern: string, params: Record<string, string | string[]>): string {
  return pattern.replace(/\[\[?(?:\.\.\.)?(\w+)\]?\]/g, (_, name: string) => {
    const v = params[name];
    return Array.isArray(v) ? v.map(encodeURIComponent).join("/") : encodeURIComponent(v ?? "");
  });
}

/**
 * The URL a budget asks for: its own `url`, whose path must be the one its
 * params fill in, since the handler reads its params and never the URL, so a
 * `url` naming another item would leave the measure on the scope's (AFK-2874).
 */
function urlOf(key: string, url: string | undefined, params: Record<string, string | string[]>): string {
  const filled = fill(routeOf(key), params);
  if (url === undefined) return filled;
  const path = new URL(url, "http://x").pathname;
  if (path !== filled) throw new Error(`${key}'s url asks for ${path}, but its handler's params fill in ${filled}: give it the params its url names`);
  return url;
}

/** The refs `/api/refs` is asked for: the board's as it stands, gathered before each measure. */
let boardRefs: string[] = [];

async function refsOf(b: Board): Promise<string[]> {
  const refs: string[] = [];
  for (const p of b.products) {
    refs.push(...(await listTodosForProduct(p.id)).filter((t) => t.title.startsWith("Unit ")).map((t) => t.ref));
    refs.push(...(await listEpicsForProduct(p.id)).map((e) => e.epic.ref));
    // Its explorations, not the roles and Verifies its spend runs on (AFK-3082), so the refs stay under one request's.
    refs.push(...(await listSessionsFor("product", p.id)).flatMap((s) => (s.ref && s.job === "explore" ? [s.ref] : [])));
  }
  return refs;
}

const handlers = new Map<string, (req: Request, ctx: { params: Promise<Record<string, unknown>> }) => Promise<Response>>();

/** A budget's route: its key, less any `#shape` that names a second measure of the same route. */
const routeOf = (key: string) => key.split("#")[0];

/** The path and query a budget calls, and the params its handler is handed. */
function requestOf(b: Board, key: string): { url: string; params: Record<string, string | string[]> } {
  const budget = BUDGETS[key] as Measured;
  const rule = API_ROUTES[routeOf(key)].GET!;
  const params = { ...scopeParam(rule, b), ...budget.params?.(b) };
  return { url: urlOf(key, budget.url?.(b), params), params };
}

/** Call a route's GET as Next would: its module's handler, a Request, and its params; as a person where `as` gives the proxy's headers. */
async function call(b: Board, key: string, as?: { url: string; headers: Record<string, string>; params?: Record<string, string | string[]> }): Promise<Response> {
  const budget = BUDGETS[key] as Measured;
  const pattern = routeOf(key);
  const { url, params: own } = requestOf(b, key);
  const params = as?.params ?? own;
  let get = handlers.get(pattern);
  if (!get) {
    const mod = (await import(/* @vite-ignore */ `@/app${pattern}/route`)) as { GET: typeof get };
    get = mod.GET!;
    handlers.set(pattern, get);
  }
  const headers = { ...budget.headers?.(b), ...as?.headers };
  return await get(new Request(`http://x${as?.url ?? url}`, { headers }), { params: Promise.resolve(params) });
}

describe("route budgets: every GET route has one", () => {
  it("names every GET route the manifest has, and nothing else", () => {
    const named = new Set(Object.keys(BUDGETS).map(routeOf));
    const missing = GETS.map((g) => g.pattern).filter((p) => !named.has(p));
    expect(missing, "a GET route with no budget: add it to BUDGETS, measured at N and 2N").toEqual([]);
    const extra = Object.keys(BUDGETS).filter((p) => !API_ROUTES[routeOf(p)]?.GET);
    expect(extra, "a budget for a route the manifest has no GET for").toEqual([]);
  });

  it("refuses a url whose path isn't its params' own (AFK-2874)", () => {
    expect(() => urlOf("/api/landings/[id]", "/api/landings/a", { id: "b" })).toThrow(/\/api\/landings\/\[id\]'s url asks for \/api\/landings\/a/);
    expect(urlOf("/api/landings/[id]#x", "/api/landings/a?y=1", { id: "a" })).toBe("/api/landings/a?y=1");
    expect(urlOf("/api/landings/[id]", undefined, { id: "a" })).toBe("/api/landings/a");
  });

  it("exempts only streams, the git remote, passthroughs of stored bytes and redirects, each saying why", () => {
    for (const [pattern, b] of Object.entries(BUDGETS)) {
      if (!isExempt(b)) continue;
      expect(b.why.trim().length, `${pattern}'s exemption says why`).toBeGreaterThan(10);
    }
  });
});

const isWrite = (sql: string) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);

type Taken = { measure: Measure; status: number };

describe("route budgets: the board grows", () => {
  const small = new Map<string, Taken>();
  const large = new Map<string, Taken>();
  /** At 3N (AFK-1769): what tells a list growing with its rows from one growing faster. */
  const larger = new Map<string, Taken>();
  /** The loops the grown board must catch (AFK-2105), measured on it as a route is: one await per epic, and per filer. */
  const loops = { perEpic: [] as Measure[], perFiler: [] as Measure[], perAccount: [] as Measure[] };
  const measured = Object.entries(BUDGETS).filter((e): e is [string, Measured] => !isExempt(e[1]));
  /** The board `beforeAll` built, which the leak walk reads once the measures are taken. */
  let board: Board;

  /**
   * One measure of a route at the board's size. `again` where one was taken
   * at this size already (AFK-10053): its own warm runs again, with its
   * rehearsal where `rehearse` is set, so it meets the state the first met;
   * a route with no warm of its own has the measure before as its warm and
   * rehearsal. Each measure takes its own clock, never the first's.
   */
  async function takeOnce(b: Board, pattern: string, budget: Measured, again: boolean): Promise<Taken> {
    if (budget.warm) await budget.warm(b, again);
    else if (!again) await call(b, pattern);
    // A refresh of the Inbox's summary the warm call began, as a schedule's does (AFK-1814), ends before the measure.
    await freshenInboxSummary();
    // Then, where the route has no warm of its own that leaves the measure cold, it is called counted, as the measure calls it
    // (AFK-9395), so the holds on the measure's own path are filled: a counted call reads past the read memo and the other keeps,
    // so an uncounted one, served from them, never met the holds behind them. The holds kept for a time (the pace's spend 30 s,
    // the Mac's person and the sign-ins 60 s) are forgotten first, so this call fills each afresh.
    const rehearse = budget.rehearse ?? !budget.warm;
    if (rehearse && (budget.warm || !again)) {
      forgetHeld();
      await measure(() => call(b, pattern), { turns: true });
      // And the Mac's person, which a route whose own read never asks for it still meets in the Inbox summary's refresh it
      // starts behind its answer: left forgotten, that refresh named them inside the measure, forking `tailscale status`.
      await macPerson();
    }
    // And the measure is taken on the clock as that call left it, so none of those holds can lapse before it on a slow host, nor
    // be stamped later than the measure's clock reads, which the pace's spend refuses as a memo from its future.
    const at = Date.now();
    let status = 0;
    // `AFK_BUDGET_LAPSE=<ms>` moves the clock on that far from the warm call to the measure, as a host that slow would, to show no hold lapses.
    const m = await jumped(Number(process.env.AFK_BUDGET_LAPSE ?? 0), () =>
      jumped(at - Date.now(), async () => {
        // And one the rehearsal began, on that clock too, so a hold it fills is never stamped later than the measure's clock reads.
        await freshenInboxSummary();
        // Each answer a turn later, so a chain reads as a round trip would make it (AFK-3341).
        return await measure(
          async () => {
            const res = await call(b, pattern);
            status = res.status;
            return res;
          },
          { turns: true },
        );
      }),
    );
    await budget.after?.(b);
    return { measure: m, status };
  }

  /**
   * Each route measured twice at the board's size, and where the two differ
   * in what a budget holds, a third, each figure the median of the three
   * (AFK-10053): a refresh begun beside a measure, or a hold lapsed before
   * it, can add a statement to one measure or serve one from a cache, and
   * one measure alone then failed a landing on both of its tries.
   */
  async function take(b: Board, into: Map<string, Taken>, size: string) {
    for (const [pattern, budget] of measured) {
      const first = await takeOnce(b, pattern, budget, false);
      const second = await takeOnce(b, pattern, budget, true);
      let m = first.measure;
      if (measuresDiffer(first.measure, second.measure)) {
        const third = await takeOnce(b, pattern, budget, true);
        const three = [first.measure, second.measure, third.measure] as const;
        m = medianMeasure([...three]);
        // `AFK_BUDGET_DEBUG=1` names what each measure made that the median didn't, and what it lacked, to find what ran beside it.
        if (process.env.AFK_BUDGET_DEBUG) {
          const lines = three.flatMap((x, i) => [
            `  measure ${i + 1}: ${x.count} statements (${x.clocked ?? 0} clocked), chain ${x.chain.length}, ${x.spawned.length} subprocesses, ${x.fetched.length} fetches`,
            ...grewBy(m.statements.slice(0, m.count), x.statements.slice(0, x.count)).map(([text, n]) => `    ${n > 0 ? "+" : ""}${n}  ${text.replace(/\s+/g, " ").slice(0, 200)}`),
            ...x.statements.slice(x.count).map((text) => `    late  ${text.replace(/\s+/g, " ").slice(0, 200)}`),
          ]);
          process.stderr.write(`DIFFER ${pattern} at ${size}\n${lines.join("\n")}\n`);
        }
      }
      into.set(pattern, { measure: m, status: first.status });
      if (process.env.AFK_BUDGET_CHAIN === pattern || (process.env.AFK_BUDGET_CHAIN === "all" && budget.chain !== undefined)) process.stderr.write(`CHAIN ${pattern}\n${m.chain.map((t, i) => `  ${i + 1}. ${t.replace(/\s+/g, " ").slice(0, 200)}`).join("\n")}\n`);
      // `AFK_BUDGET_DEBUG=1` prints what each measure took, to see where a route's counts come from.
      if (process.env.AFK_BUDGET_DEBUG) process.stderr.write(["BUDGET", pattern, size, m.count, m.spawned.length, m.fetched.length, m.bytes, m.spawned.slice(0, 3).join(" | "), m.fetched.slice(0, 2).join(" | "), "chain", m.chain.length].join(" ") + "\n");
    }
    loops.perEpic.push(
      await measure(async () => {
        for (const p of await listProducts("active")) for (const e of await listEpicsForProduct(p.id)) await getEpicWithMembers(e.epic.id);
      }),
    );
    loops.perFiler.push(
      await measure(async () => {
        const epic = (await getEpicWithMembers(b.products[0].epic))!;
        const filers = new Set(epic.members.flatMap((m) => (m.creatorSessionId ? [m.creatorSessionId] : [])));
        for (const id of filers) await getSession(id);
      }),
    );
    loops.perAccount.push(
      await measure(async () => {
        for (const a of await listAccounts()) await limitWindows({ accountId: a.id });
      }),
    );
  }

  // Proof session, before any measure, so /api/people meets it at every size (AFK-13874).
  beforeAll(async () => {
    proofSessionId = (await signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME })).id;
  });

  beforeAll(async () => {
    const products: BoardProduct[] = [];
    for (let i = 0; i < PRODUCTS; i++) products.push(await boardProduct(`Route budget ${i + 1}`));
    const p = products[0];
    // The ops manager on the second product, so its tab lists the entries its units add (AFK-2962).
    await setProductRole(products[1].id, "ops_manager", true);
    const { design } = await publishDesign({
      owner: { productId: p.id },
      manifest: { title: "A design", boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }], notes: [] },
      files: [],
      note: "The first.",
      sessionId: null,
    });
    const asset = await addAsset({ todoId: p.hub.id }, { name: "a.png", mediaType: "image/png", bytes: Buffer.from("png") });
    const question = await deferQuestion({
      productId: p.id,
      todoId: p.hub.id,
      sessionId: p.hubSession,
      question: "The hub's question?",
      options: [{ label: "Yes" }, { label: "No" }],
    });
    const byEye = (await putByEyeCheck({
      productId: p.id,
      item: "The hub's look",
      title: "The hub at arm's length",
      question: "Does the hub read at arm's length?",
      bring: ["Your phone"],
      steps: ["Open the hub"],
      picture: null,
      surfaceRef: p.hub.ref,
      line: null,
      environment: "integration",
      sessionId: null,
    }))!.id;
    const proposal = await createProposal({ productId: p.id, title: "A proposal", line: "Its line.", points: [], designId: design.id, version: 1, sessionId: null });
    // Redrawn twice, so its pane reads three versions' boards as one does at real size.
    for (const v of [2, 3]) {
      await publishDesign({ designId: design.id, manifest: { title: "A design", boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }], notes: [] }, files: [], note: `Version ${v}.`, sessionId: null });
      await addProposalVersion(proposal.id, v, [`What changed in ${v}.`]);
    }
    const asked = (await requestPlaceNext(p.id, null, null))!;
    // A Plan milestone a row names, beside one it adds, so its pane reads the roadmap's list (AFK-12526).
    const listedMilestone = await createTodo(p.id, "The first", BY_HUMAN);
    await setMilestone(BY_PLATFORM, listedMilestone.id, true);
    const placeNext = (await preparePlaceNext(asked.id, {
      rows: [
        { epicId: null, proposalId: proposal.id, milestone: "The second", milestoneId: null, addsMilestone: true, line: "The proposal's work." },
        { epicId: (await createEpic({ productId: p.id, title: "Listed next" })).id, proposalId: null, milestone: "The first", milestoneId: listedMilestone.id, line: "An epic to place." },
      ],
      milestones: [{ todoId: null, ref: null, title: "The second", delivers: "What it delivers.", doneWhen: ["It is live."], journeys: [{ title: "A person does it", roles: ["Member"], why: "It matters." }], roadmapPosition: 2 }], runOutAt: null,
      perDay: null,
      sessionId: null,
    }))!.id;
    const mac = (await addMac("route-budget-mac", "A Mac")).id;
    const runner = "route-budget-runner-token";
    await setSessionRunner(p.hubSession, hashToken(runner));
    // Each product runs at a chosen pace, as afk does, so Backlog, pace and the
    // Roadmap read the cells' schedule, the branch the board's reads take (AFK-1814).
    // One the units' week of spend never reaches at N or 2N (AFK-3595): the pace
    // counts seven days, so at $50 a day the larger board would hold its starts
    // where the smaller doesn't, and Overview's holds would read as its growth.
    for (const bp of products) await setPace(bp.id, 5000);
    const releases = await releasesProduct(products);
    const milestone = await createTodo(p.id, "The board's milestone", BY_HUMAN);
    await setMilestone(BY_PLATFORM, milestone.id, true);
    const ask = await fileHold({
      productId: p.id,
      hold: "ask",
      title: "Make the key",
      body: "Its steps are the user's.",
      action: null,
      steps: [{ text: "Make the key and leave it on the Credentials card" }],
      check: null,
      working: null,
      filedBy: BY_HUMAN,
      forTodos: [p.hub.ref],
    });
    // Placed, checked and needing nothing, so the schedule queues it (AFK-1832).
    const queued = await createTodo(p.id, "Queued, never started", BY_HUMAN);
    await markReadinessChecked([queued.id]);
    await placeRow(BY_PLATFORM, p.id, todoKey(queued.id));
    // A journey the hub todo changes (AFK-1856): the Journeys pages read every
    // todo naming the product's journeys in one statement, and its acceptances in another.
    const journey = await journeyWithMilestones(p.id, milestone.id);
    await setTodoAcceptance(BY_PLATFORM, p.hub.id, `1. It works.\nJourney: ${journey.ref}\nStill: the board, empty`);
    // A still the hub todo's landing left (AFK-1866): its pane reads the still, its todo and its answer.
    const named = await nameStill({ productId: p.id, todoId: p.hub.id, todoRef: p.hub.ref, repoName: "app", line: "the board, empty", check: "e2e", test: { file: "e2e/board.spec.ts", name: "the board, empty" }, attachment: "still", sessionId: null });
    await startTakingStill(named.id, "landing", "a".repeat(40));
    await endStill(named.id, { state: "taken", file: `${named.id}.png`, mediaType: "image/png" });
    // A Do's ask to let a still through (AFK-5870), its still not taken at a branch head: its pane reads the ask, the still, the journey and the product's chains.
    await nameStill({ productId: p.id, todoId: p.hub.id, todoRef: p.hub.ref, repoName: "web", line: "the board, empty", check: "e2e", test: { file: "e2e/board.spec.ts", name: "the board, empty" }, attachment: "still", sessionId: null });
    const notTaken = (await queueStill({ todoId: p.hub.id, repoName: "web", branch: "board", sha: "b".repeat(40) }))!;
    await startTakingQueued(notTaken.id);
    await endStill(notTaken.id, { state: "failed", error: "[afk] its still never reached the hub" });
    await askLetThrough({ todoId: p.hub.id, kind: "still", journeyId: null, line: notTaken.id, repoName: "web", sha: "b".repeat(40), words: "Nothing came back from the cell.", sessionId: null });
    const letThrough = (await letThroughsOf([p.hub.id]))[0].id;
    const cross = await crossOn(products);
    const unmanaged = await unmanagedBeside(p.id, p.hub.ref);
    await codeReadOn(PERSONAL_CLIENT_ID);
    const due = await dueCardsOn(p);
    const b: Board = { artefact: await artefactSentOn(p.id), due, cross, products, grown: [], design: design.id, asset: asset.id, question: question.id, amendment: "", byEye, proposal: proposal.id, placeNext, mac, runner, job: "", releases, ...(await runningLanding(p).then((r) => ({ landingId: r.landing }))), milestone: milestone.id, milestoneRef: milestone.ref, ask: ask.hold.id, queued: queued.id, journey: journey.ref, still: named.id, letThrough, queuedSession: (await parkedWithAnswers(p.id, 0)).session, ...(await parkedUnanswered(p.id).then((u) => ({ unansweredSession: u.session, unansweredTodo: u.todo }))), toucher: (await createSession("product", p.id, "Touches things")).id, unmanaged, worked: await createTodo(p.id, "Landed after a conflict", BY_HUMAN) };
    await grow(b);
    b.amendment = (await listPendingAmendments(p.id))[0].id;
    await writeDeliverySecret(PERSONAL_CLIENT_ID, HELD_DELIVERY_SECRET, { value: "apiVersion: v1" });
    await take(b, small, "N");
    await grow(b);
    await take(b, large, "2N");
    await grow(b);
    await take(b, larger, "3N");
    board = b;
    // As the action budgets' board allows: each route is called a third time before its measure (AFK-9395), and on a host this
    // busy the three sizes took past 300 s. Two measures a size (AFK-10053) took them from 101 s to 131 s under 4 busy loops.
  }, 600_000);

  for (const [pattern, budget] of measured) {
    describe(pattern, () => {
      const both = () => [small.get(pattern)!, large.get(pattern)!] as const;
      const all = () => [small.get(pattern)!, large.get(pattern)!, larger.get(pattern)!] as const;

      it(`answers ${budget.status ?? 200}`, () => {
        for (const t of all()) expect(t.status, `${pattern} answered ${t.status}`).toBe(budget.status ?? 200);
      });

      it("makes as many statements at 2N as at N, and at 3N as at 2N", () => {
        const [s, l, h] = all();
        expectGrowth(pattern, s.measure, l.measure, budget.statements ?? { growth: 0 });
        expectGrowth(pattern, l.measure, h.measure, budget.statements ?? { growth: 0 });
      });

      if (budget.chain !== undefined) {
        const chain = budget.chain;
        it(`waits on a chain of ${chain} statements at N, 2N and 3N`, () => {
          const [s, l, h] = all();
          // A held chain never meets the clock (AFK-9248): its warm keeps what the hour or the day would cut.
          for (const [size, t] of [["N", s], ["2N", l], ["3N", h]] as const) {
            expect(t.measure.clocked ?? 0, `${pattern} makes ${t.measure.clocked} statements the clock set at ${size}: hold them still in its warm, or its chain moves as the clock turns`).toBe(0);
          }
          expectChain(pattern, [["N", s.measure], ["2N", l.measure], ["3N", h.measure]], chain);
        });
      }

      it("starts as many subprocesses and makes as many fetches at 2N as at N", () => {
        const [s, l] = both();
        expectOutside(pattern, "subprocesses", s.measure.spawned, l.measure.spawned, budget.spawned ?? { growth: 0 });
        expectOutside(pattern, "fetches", s.measure.fetched, l.measure.fetched, budget.fetched ?? { growth: 0 });
      });

      it("holds its payload, under 1 MB", () => {
        const [s, l, h] = all();
        const [a, z] = [s.measure.bytes ?? 0, l.measure.bytes ?? 0];
        expect(h.measure.bytes ?? 0, `${pattern} answers ${h.measure.bytes} bytes on the 3N board`).toBeLessThan(ONE_MB);
        if (budget.perUnit) {
          const per = Math.ceil((z - a) / ADDED);
          expect(per, `${pattern} grows by ${per} bytes a unit; its ceiling is ${budget.perUnit.bytes}`).toBeLessThanOrEqual(
            budget.perUnit.bytes,
          );
        } else {
          expect(Math.abs(z - a), `${pattern} answers ${a} bytes at N and ${z} at 2N: a list names its perUnit`).toBeLessThanOrEqual(
            Math.max(64, a * 0.02),
          );
        }
      });

      if (budget.perUnit) {
        const grows = budget.perUnit;
        // A list carrying more for each row as the board grows, as each row's whole chain of needs did, grows faster with every step.
        it("grows no faster from 2N to 3N than from N to 2N", () => {
          const [a, z, h] = all().map((t) => t.measure.bytes ?? 0);
          const [first, second] = [z - a, h - z];
          const slack = Math.max(256, first * 0.05);
          if (grows.faster) {
            expect(
              second,
              `${pattern} grows by ${first} bytes from N to 2N and ${second} from 2N to 3N, no faster than the board: take off its \`faster\` (${grows.faster})`,
            ).toBeGreaterThan(first + slack);
            return;
          }
          expect(
            second,
            `${pattern} grows by ${first} bytes from N to 2N and ${second} from 2N to 3N: something in it grows faster than the board`,
          ).toBeLessThanOrEqual(first + slack);
        });

        it(grows.by ? `projects over 1 MB at Q3's ${grows.of} until ${grows.by} lowers it` : `stays under 1 MB at Q3's ${grows.of}`, () => {
          const at3N = larger.get(pattern)!.measure.bytes ?? 0;
          const { bytes, items } = projected(at3N, grows);
          expectProjected(
            `${pattern} answers ${at3N} bytes at 3N, and at ${grows.bytes} bytes for every ${grows.each} of ${grows.of} would answer ${bytes} at Q3's ${items}`,
            bytes,
            grows.by,
          );
        });
      }

      // A GET reads (AFK-721): a write behind one would nudge every tab into
      // refetching it, and the refetch would write again.
      it("writes nothing", () => {
        expect(larger.get(pattern)!.measure.statements.filter(isWrite)).toEqual([]);
      });
    });
  }

  // The board grows epics and filers as well as units (AFK-2105), so a read
  // that awaits one per epic, or per session that filed an epic's member,
  // fails its budget as a route would.
  // A `by` holds a list over 1 MB only until its todo lowers it (AFK-3805), as `faster` holds a growth.
  it("passes a list projected over 1 MB that names its todo in `by`, and fails one with a `by` projected under", () => {
    expect(() => expectProjected("over", ONE_MB + 1, "AFK-3806")).not.toThrow();
    expect(() => expectProjected("over", ONE_MB + 1)).toThrow();
    expect(() => expectProjected("under", ONE_MB - 1)).not.toThrow();
    expect(() => expectProjected("under", ONE_MB - 1, "AFK-3806")).toThrow(/take off its `by` \(AFK-3806\)/);
  });

  // Q3's size holds the board the budgets project to, never looser than the real board's (AFK-4526).
  it("projects to no count under the real board's", () => {
    for (const [count, n] of Object.entries(REAL)) expect(Q3[count as keyof typeof REAL], `Q3's ${count}`).toBeGreaterThanOrEqual(n);
  });

  it("fails a read awaited once per epic, once per filer, and once per Claude account", () => {
    for (const [name, [s, l, h]] of Object.entries(loops)) {
      expect(() => expectGrowth(name, s, l, { growth: 0 }), `${name} measured flat`).toThrow(/grows by/);
      expect(() => expectGrowth(name, l, h, { growth: 0 }), `${name} measured flat`).toThrow(/grows by/);
    }
  });

  // Pace reads the shared orders, and schedules the cells from the Inbox's
  // summary, never the Inbox (AFK-1814): its own statements only, fewer than
  // before, the Inbox's pushes a table only the Inbox's read names.
  it("pace makes none of the Inbox's statements, and no more than its reads need", () => {
    for (const taken of [small, large, larger]) {
      const route = "/api/products/[id]/pace";
      expect(taken.get(route)!.measure.statements.filter((t) => /inbox_push/i.test(t)), route).toEqual([]);
    }
    expect(small.get("/api/products/[id]/pace")!.measure.count).toBeLessThanOrEqual(PACE_MOST);
  });

  // A hold never starts (AFK-2203), so an open ask's journey is the hub's
  // own reads less its Do's, and none of the Roadmap's: no pace, no order.
  it("/api/todos/[id]/journey reads no Roadmap for an open ask", () => {
    for (const taken of [small, large, larger]) {
      const ask = taken.get("/api/todos/[id]/journey#ask")!.measure;
      expect(ask.statements.filter((t) => ROADMAP_READ.test(t))).toEqual([]);
      expect(ask.count).toBeLessThanOrEqual(taken.get("/api/todos/[id]/journey")!.measure.count);
    }
  });

  // An unstarted todo's journey reads its start from the Roadmap's kept
  // reading (AFK-1832): a start, and no statement a started todo's journey,
  // which asks the Roadmap nothing, doesn't make too. Both read the orders
  // for where the todo stands (AFK-2011), so `ROADMAP_READ` can't tell them
  // apart.
  it("/api/todos/[id]/journey reads no Roadmap for an unstarted todo the Roadmap queues", () => {
    expect(queuedStarts, "the Roadmap queues it with a start at every size").toHaveLength(3);
    for (const start of queuedStarts) expect(start).not.toBeNull();
    for (const taken of [small, large, larger]) {
      const queued = taken.get("/api/todos/[id]/journey#queued")!.measure;
      const started = taken.get("/api/todos/[id]/journey")!.measure;
      expect(queued.statements.filter((t) => !started.statements.includes(t))).toEqual([]);
      expect(queued.count).toBeLessThanOrEqual(started.count);
      // The tried pace's page still works Plan out, so its read stays on a budget.
      expect(taken.get("/api/products/[id]/plan#pace")!.measure.count).toBeGreaterThan(queued.count);
    }
  });

  // A landing's budget reads the running landing (AFK-2874), never an empty
  // one: its suite's tail is read at every size.
  it("/api/landings/[id] reads the running check's tail", () => {
    for (const taken of [small, large, larger]) {
      expect(taken.get("/api/landings/[id]")!.measure.statements.some((t) => /check_run_tails/i.test(t))).toBe(true);
    }
  });

  // A landing's page reads its running check's tail too (AFK-4951), and the usual times' read is measured, never kept.
  it("/api/landings/[id] reads the running check's tail and the usual times", () => {
    for (const taken of [small, large, larger]) {
      const statements = taken.get("/api/landings/[id]")!.measure.statements;
      expect(statements.some((t) => /check_run_tails/i.test(t))).toBe(true);
      // The usual times judge the week's check runs, one row a run (AFK-8511).
      expect(statements.some((t) => /AS "ownLimit"/.test(t))).toBe(true);
    }
  });

  // The chrome's read is its own statements, not the Inbox's (AFK-1806): it
  // reads the Inbox's summary as the chrome keeps it, and the Inbox's pushes
  // are a table only the Inbox's read names.
  it("/api/status makes none of the Inbox's statements", () => {
    for (const taken of [small, large, larger]) {
      expect(taken.get("/api/status")!.measure.statements.filter((t) => /inbox_push/i.test(t))).toEqual([]);
    }
    expect(small.get("/api/inbox")!.measure.statements.some((t) => /inbox_push/i.test(t))).toBe(true);
  });

  // Last, once every measure is taken, so no measure counts its calls, and
  // what it adds to the board (two people and their roles) reaches no test
  // after it.
  it("sends a person of one product, or of its client, nothing of what they can't see (AFK-2033)", async () => {
    const walked = await walkForLeaks(board);
    expect(walked.leaks, "a read names what its reader can't see: cut it, or say why it's AFK-2032's kind").toEqual([]);
    expect(walked.blind, "the cut routes the walk can't see fail: shorten BLIND by giving the board something they cut").toEqual(Object.keys(BLIND).sort());
    expect(walked.unwalked, "a person-facing GET neither reader reaches, short of one gated at All clients").toEqual([]);
    expect(walked.called).toBeGreaterThan(150);
  }, 300_000);
});

/* ---------------------------------------------------------------------------
 * The leak walk (AFK-2033): every GET the gate lets a person reach, called
 * as that person on the budgets' board, and its answer scanned for what
 * names a product or a client they can't see. The board holds two products
 * on one client and, at each step, a client of its own with a product, so
 * each reader has products and clients they can't see.
 *
 * - An Admin of the first product alone, and an Admin of its client alone,
 *   so the routes gated at a client are walked too. A cut goes by which
 *   scopes a sight holds, never by the role held there, so an Admin reads no
 *   more rows than a Viewer, and reaches every GET a Member's or an Admin's
 *   need gates (Spend, Audit, Metrics, credentials, reach).
 *
 * Each request carries what the proxy sends a person on a hub: their sight
 * (`sightIn`, as the proxy works it out) and who they are. The walk runs off
 * a hub, as the budgets do, so a branch only a hub takes isn't walked here;
 * `walk-reach.mts` on a rehearsal hub is its proof. Prose a person writes
 * stays uncut (ADR 0077), so the board plants no marker in prose.
 * ------------------------------------------------------------------------- */

/**
 * The cut routes whose answer, uncut, names nothing the readers can't see on
 * this board: where the walk is blind, as the budgets' exemptions say where
 * it can't call. Shorten it by giving the board, once in `beforeAll` and
 * never per unit, a link one of them would cut.
 */
const BLIND: Record<string, string> = {
  "/api/sessions/room-waits": "the board's sessions record no wait for room in a cell; room-waits/route.test.ts holds the cut",
  "/api/clients/[id]/landscape": "it cuts relationships between products, and the board has none",
  "/api/clients/[id]/teams/choices": "it cuts only the client's unmanaged products, sent to an Admin of the client: the walk's client reader is that Admin, and its product reader doesn't steer at the client, so can't reach the route; teams/route.test.ts holds the cut",
  "/api/products/[id]/architect": "it cuts relationships between products, and the board has none",
  "/api/products/[id]/asked": "its unmanaged product's linked todo is needed only by work on its own client, which the client's reader sees whole, and the first product's reader can't reach the route; asked-read.test.ts holds the cut",
  "/api/todos/[id]/account": "it reads the sight only to list the accounts to choose from to an Admin at All clients, and names no product but its todo's",
  "/api/products/[id]/releases": "a release's chains are its own product's, and the board's chains cross none",
  "/api/products/[id]/deployments": "it cuts only afk's hub target, which a board off a hub has none of",
  "/api/products/[id]/releases/move": "a release's chains are its own product's, and the board's chains cross none",
  "/api/todos/[id]/journey/released": "a release's chains are its own product's, and the board's chains cross none",
  "/api/products/[id]/plan/done": "a fold lists only its own product's done todos, so nothing in it is cut: it reads the sight only to reach Plan's reading kept for that sight (AFK-3814)",
  "/api/status/soak": "its figures are the install's and name no product: it reads the sight only to blank them for a reader holding no role (AFK-5517)",
  "/api/spend": "a Member's Spend is at their product, which names no other; at a client it is a Member's, past a client Viewer",
  "/api/products/[id]/amendments/[amendmentId]": "it cuts only a decision an amendment names on another product or at its client, and the board's amendments name none; amendment-sets.test.ts holds the cut (AFK-13045)",
  "/api/products/[id]/connections": "it cuts its client's connections to pick from to an Admin of the product, and names no other client's or product's; connections.test.ts holds the cut (AFK-9810)",
};

/**
 * Where the walk calls a cut route on the board's crossing work rather than
 * on its budget's item, which crosses nothing: by route, the params its
 * handler is handed, and its query where it names its item there.
 */
const WALK_ON: Record<string, (b: Board) => { params: Record<string, string>; query?: string }> = {
  "/api/todos/[id]": (b) => ({ params: { id: b.cross.todo } }),
  "/api/todos/[id]/preview": (b) => ({ params: { id: b.cross.todo } }),
  "/api/todos/[id]/references": (b) => ({ params: { id: b.cross.todo } }),
  "/api/todos/[id]/click-op": (b) => ({ params: { id: b.cross.clickOp } }),
  // The milestone needs each product's newest unit.
  "/api/todos/[id]/needs": (b) => ({ params: { id: b.milestoneRef } }),
  "/api/epics/[id]": (b) => ({ params: { id: b.cross.epic } }),
  "/api/sessions/[id]/details": (b) => ({ params: { id: b.cross.origin } }),
  "/api/sessions/[id]": (b) => ({ params: { id: b.cross.origin } }),
  "/api/docs/doc": (b) => ({ params: {}, query: `?id=${b.cross.doc}` }),
  "/api/docs/history": (b) => ({ params: {}, query: `?id=${b.cross.doc}` }),
  "/api/docs/version": (b) => ({ params: {}, query: `?id=${b.cross.doc}&version=1` }),
  // The milestone's row: its todo needs each product's newest unit, the second product's among them (AFK-4525).
  "/api/products/[id]/plan/todos": (b) => ({ params: { id: b.products[0].id }, query: `?row=${encodeURIComponent(`milestone:${b.milestone}`)}` }),
};

type Reader = { name: string; personId: string; sight: Sight; own: { kind: "product" | "client"; id: string } };

/** Who walks, as the store holds them: two people, each with one role. */
async function readers(b: Board): Promise<Reader[]> {
  const p = b.products[0];
  const clientId = (await clientOfProduct(p.id))!;
  const ofProduct = await signInPerson({ issuer: "https://walk.invalid", subject: "product", name: "A product's Admin" });
  const ofClient = await signInPerson({ issuer: "https://walk.invalid", subject: "client", name: "A client's Admin" });
  await grantRole({ personId: ofProduct.id, scope: { kind: "product", id: p.id }, role: "admin", by: null });
  await grantRole({ personId: ofClient.id, scope: { kind: "client", id: clientId }, role: "admin", by: null });
  const world = await loadRoleWorld(true, {});
  return [
    { name: "the product's Admin", personId: ofProduct.id, sight: sightIn(world, ofProduct.id), own: { kind: "product", id: p.id } },
    { name: "the client's Admin", personId: ofClient.id, sight: sightIn(world, ofClient.id), own: { kind: "client", id: clientId } },
  ];
}

/** A budget's request at the reader's own scope, where its query names one: `approvals-needed?scope=all` is asked at theirs. */
function atOwnScope(url: string, rule: Rule, own: Reader["own"]): string {
  const u = new URL(url, "http://x");
  const w = rule.where;
  if (w.at === "query") {
    u.searchParams.delete("product");
    u.searchParams.delete("client");
    u.searchParams.set(own.kind, own.id);
  } else if (w.at === "queryScope") {
    u.searchParams.set(w.query, `${own.kind}:${own.id}`);
  } else if (w.at === "queryOwner" && !["todo", "epic", "session", "product", "client"].some((k) => u.searchParams.has(k))) {
    u.searchParams.set(own.kind, own.id);
  }
  return u.pathname + u.search;
}

/** One thing a reader can't see, as an answer might name it: a ref matches only as a whole word. */
type Marker = { value: string; what: string; ref?: true };

/** What names work a reader can't see: each such product's id, name and slug, and its todos', epics' and sessions' refs and ids; each such client's id and name. */
async function markersOf(reader: Reader, ownClient: string): Promise<Marker[]> {
  const out: Marker[] = [];
  for (const product of await listProducts()) {
    if (seesProduct(reader.sight, product.id)) continue;
    const of = ` of ${product.name}`;
    for (const [value, what] of [[product.id, "id"], [product.name, "name"], [product.slug, "slug"]]) out.push({ value, what: `${product.name}'s ${what}` });
    for (const t of await listTodosForProduct(product.id)) out.push({ value: t.id, what: `todo "${t.title}"${of}` }, { value: t.ref, what: `todo "${t.title}"${of}`, ref: true });
    // An epic lists under every product its members are on; it is its home's.
    for (const { epic } of (await listEpicsForProduct(product.id)).filter((e) => e.epic.productId === product.id)) {
      out.push({ value: epic.id, what: `epic "${epic.title}"${of}` }, { value: epic.ref, what: `epic "${epic.title}"${of}`, ref: true });
    }
    for (const x of await listSessionsInProduct(product.id)) {
      out.push({ value: x.id, what: `session "${x.title}"${of}` });
      if (x.ref) out.push({ value: x.ref, what: `session "${x.title}"${of}`, ref: true });
    }
  }
  // The reader's own client travels with its product's name, so it is no marker.
  for (const client of await listClients()) {
    if (client.id === ownClient || seesOwner(reader.sight, { kind: "client", id: client.id })) continue;
    out.push({ value: client.id, what: `${client.name}'s id` }, { value: client.name, what: `${client.name}'s name` });
  }
  return out.filter((m) => m.value.length > 0);
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function names(text: string, m: Marker): boolean {
  return m.ref ? new RegExp(`(?<![\\w-])${escaped(m.value)}(?![\\w-])`).test(text) : text.includes(m.value);
}

/** Each place in an answer that names a marker: its JSON path, the key it sits at, and what it names. */
type Hit = { path: string; key: string; marker: Marker };

function hitsIn(body: string, markers: Marker[]): Hit[] {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return markers.filter((m) => names(body, m)).map((marker) => ({ path: "$", key: "", marker }));
  }
  const walk = (v: unknown, path: string, key: string): Hit[] => {
    if (typeof v === "string") return markers.filter((m) => names(v, m)).map((marker) => ({ path, key, marker }));
    if (Array.isArray(v)) return v.flatMap((x, i) => walk(x, `${path}[${i}]`, key));
    if (v && typeof v === "object") {
      return Object.entries(v).flatMap(([k, x]) => [...markers.filter((m) => names(k, m)).map((marker) => ({ path: `${path} key`, key: k, marker })), ...walk(x, `${path}.${k}`, k)]);
    }
    return [];
  };
  return walk(value, "$", "");
}

/**
 * What only a reader at All clients sees, named after a grown client neither
 * reader can see (AFK-2032): a subscription nobody holds, in no pool and
 * shared with none, whose warning on Holds and place on `/api/pools`'s
 * `usable` name it, a History stay no product owns, and one a client-level
 * session left at that client (AFK-2031), and a cell named after it, which
 * only an Admin at All clients is sent beside a client's own (AFK-8378). Made
 * once the grows are done, since a grow gives every unheld subscription its holder.
 */
async function nobodysOn(b: Board) {
  const there = (await getProduct(b.grown[0].id))!;
  const name = (await listClients()).find((c) => c.id === there.clientId)!.name;
  await createAccount(`${name}'s spare subscription`, path.join(process.env.AFK_HOME!, "walk-spare.token"));
  await addCell("walk-cell", `${name}'s cell`);
  const at = new Date().toISOString();
  const row: InboxStayRow = {
    kind: "held",
    ref: null,
    title: `Send ${name}'s record to the SIEM`,
    product: null,
    from: { lead: "A held setting", trail: null },
    subject: `Send ${name}'s record to the SIEM`,
    snippet: "",
    count: 1,
    settled: null,
  };
  await recordInboxArrival("held:walk", null, at, null, JSON.stringify(row));
  await recordInboxGone("held:walk", at, JSON.stringify(row));
  // A client-level session's stay is its client's (AFK-2031): History cuts it by the client, which neither reader holds.
  const stuck: InboxStayRow = {
    kind: "stuck",
    ref: null,
    title: `${name}'s exploration`,
    product: null,
    client: { id: there.clientId, name },
    from: { lead: `${name} exploration`, trail: null },
    subject: "Asking you",
    snippet: "",
    count: 1,
    settled: null,
  };
  await recordInboxArrival("stuck:walk", null, at, null, JSON.stringify(stuck));
  await recordInboxGone("stuck:walk", at, JSON.stringify(stuck));
}

/**
 * What a team's record names by the Security standard's *Scopes* (AFK-14291):
 * anyone with a role at the client, or at any of its products, reads each of
 * its teams whole, the unmanaged products it runs by name included, so a
 * team's name and a product's name in it are read by a reader who can't open
 * that product (AFK-14294). Its id and slug never are.
 */
const TEAM_RECORD: Record<string, RegExp> = {
  "/api/clients/[id]/teams": /^\$\.teams\[\d+\]\.(name|products\[\d+\]\.name)$/,
  "/api/teams/[id]": /^\$\.team\.(name|products\[\d+\]\.name|conversations\[\d+\]\.teams\[\d+\]\.name)$/,
  // The team's Inbox item's brief (AFK-14296), which names the team as its record does.
  "/api/teams/[id]/brief": /^\$\.team\.(name|products\[\d+\]\.name)$/,
};

/**
 * A team's Inbox item names its team (AFK-14296), which anyone with a role
 * under its client reads by *Scopes*, as its record does: the item's title
 * and its From, and nothing else, on an item whose kind is `team`.
 */
function teamItemName(pattern: string, at: string, body: string): boolean {
  const m = pattern === "/api/inbox" ? /^\$\.items\[(\d+)\]\.(title|from\.lead)$/.exec(at) : null;
  return m !== null && (JSON.parse(body) as { items: { kind: string }[] }).items[Number(m[1])]?.kind === "team";
}

/**
 * Where a request a wait ends at stands names its team (AFK-14299), which
 * anyone with a role under its client reads by *Scopes*, as its record and
 * its item do: a Plan todo's state of kind `team`, a row's lead's `team`,
 * and a request's signal's `team` wherever a need or a chain carries one.
 */
function teamWaitName(at: string, body: string): boolean {
  if (/\.request\.team$/.test(at) || /\.lead\.team\.words$/.test(at)) return true;
  if (!/\.state\.words$/.test(at)) return false;
  const steps = at.slice(2, -".words".length).split(/\.|\[(\d+)\]/).filter(Boolean);
  let node: unknown = JSON.parse(body);
  for (const step of steps) node = (node as Record<string, unknown>)?.[step];
  return (node as { kind?: string } | undefined)?.kind === "team";
}

async function walkForLeaks(b: Board): Promise<{ leaks: string[]; blind: string[]; unwalked: string[]; called: number }> {
  const lookups = { scopeOf: scopeOfThing, home: homeOf, clientOf: clientOfProduct };
  const ownClient = (await clientOfProduct(b.products[0].id))!;
  await nobodysOn(b);
  const leaks: string[] = [];
  const reached = new Set<string>();
  /** Each cut route's answer, uncut, holds a marker for some reader: proof the walk could see it leak. */
  const seen = new Set<string>();
  let called = 0;
  for (const reader of await readers(b)) {
    const markers = await markersOf(reader, ownClient);
    const headers = { [SIGHT_HEADER]: JSON.stringify(reader.sight), [PERSON_HEADER]: `person:${reader.personId}` };
    for (const [key, budget] of Object.entries(BUDGETS)) {
      if (isExempt(budget)) continue;
      const pattern = routeOf(key);
      const rule = API_ROUTES[pattern].GET!;
      if (rule.where.at === "machine") continue;
      const on = key === pattern ? WALK_ON[pattern]?.(b) : undefined;
      const params = on ? { ...requestOf(b, key).params, ...on.params } : undefined;
      const url = atOwnScope(on ? `${fill(pattern, params!)}${on.query ?? ""}` : requestOf(b, key).url, rule, reader.own);
      if (!(await decide("GET", new URL(url, "http://x"), reader.sight, lookups)).ok) continue;
      reached.add(pattern);
      called++;
      const text = await (await call(b, key, { url, headers, params })).text();
      const hits = hitsIn(text, markers);
      // A route marked `{ leaks }` names its todo's fields, which are that todo's until it lands; the rest of its answer is walked.
      const marked = typeof rule.rows === "object" ? rule.rows.at : [];
      const leaked = hits.filter((h) => !marked.some((field) => h.path === `$.${field}` || h.path.startsWith(`$.${field}.`) || h.path.startsWith(`$.${field}[`)) && !TEAM_RECORD[pattern]?.test(h.path) && !teamItemName(pattern, h.path, text) && !teamWaitName(h.path, text));
      if (leaked.length > 0) {
        leaks.push(`${key} as ${reader.name}: ${leaked.map((h) => `${h.path} names ${h.marker.what} (${h.marker.value})`).join("; ")}`);
      }
      if (rule.rows === "cut" && hitsIn(await (await call(b, key, { url, headers: {}, params })).text(), markers).length > 0) seen.add(pattern);
    }
  }
  const cut = Object.entries(API_ROUTES).flatMap(([pattern, m]) => (m.GET?.rows === "cut" && reached.has(pattern) ? [pattern] : []));
  const blind = cut.filter((pattern) => !seen.has(pattern)).sort();
  const exempt = new Set(Object.entries(BUDGETS).flatMap(([key, budget]) => (isExempt(budget) ? [routeOf(key)] : [])));
  const unwalked = GETS.filter(({ pattern, rule }) => rule.where.at !== "machine" && rule.where.at !== "all" && rule.need !== "adminAll" && !exempt.has(pattern) && !reached.has(pattern)).map((g) => g.pattern);
  return { leaks, blind, unwalked, called };
}

function expectOutside(name: string, what: string, small: string[], large: string[], ceiling: Ceiling) {
  const growth = large.length - small.length;
  if (growth === ceiling.growth) return;
  const extra = large.filter((x, i) => small[i] !== x).slice(0, 10);
  expect.fail(
    [
      `${name} makes ${small.length} ${what} at N and ${large.length} at 2N: it grows by ${growth}, and its recorded ceiling is ${ceiling.growth}${ceiling.by ? ` (${ceiling.by} lowers it)` : ""}.`,
      ...extra.map((x) => `  ${x}`),
    ].join("\n"),
  );
}
