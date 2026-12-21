import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createAccount, defaultAccount } from "../store/bound/accounts";
import { addCell } from "../store/bound/cells";
import { putDeliveryTarget, recordEvaluation } from "../store/bound/deliveries";
import { finishReleaseBuild, prepareReleaseBuild, startReleaseBuild } from "../store/bound/release-builds";
import { createClient } from "../store/bound/clients";
import { createDoc, deleteDoc } from "../store/bound/docs";
import { addMac } from "../store/bound/macs";
import { signInPerson } from "../store/bound/people";
import { setPool } from "../store/bound/pools";
import { createProduct, createProductRepo, getTodo, listTodosForProduct, markReadinessChecked } from "../store/bound/products";
import { endRangeReview, rangeReviewsFor } from "../store/bound/range-reviews";
import { placeRow } from "../store/bound/roadmap";
import { addGroupMapping, grantRole } from "../store/bound/roles";
import { getSession } from "../store/bound/sessions";
import { createTodo, setTodoState } from "../store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import type { HelmTargetSpec } from "../domain/releases";
import { PERSON_HEADER } from "../sign-in";
import { type ActionBudget, type Board, type Call } from "./harness";

/** The local cell's id (`capacity.ts`), which CapStepper writes to. */
const LOCAL = "local";

/** What only a hub does (a subscription's holder, a cell's drain, provider groups) runs on one; the rest on a Mac, as the board does. */
const HUB = { AFK_HUB: "1" };

/** The Admin at All clients `settingsSetup` signs in, as the proxy names a person. */
const asAdmin = (b: Board) => ({ [PERSON_HEADER]: `person:${b.kept.admin}` });

/** A fresh token file's path for an account named for this step. */
const tokenPath = (b: Board, what: string) => path.join(/*turbopackIgnore: true*/ process.env.AFK_HOME!, `settings-${what}-${b.step}.token`);

/** A Kiro sign-in by the board's Admin, at its profiles on the stand-in Identity Center (AFK-8027): its flow's id. */
async function signedInFlow(b: Board): Promise<string> {
  const { signInView, startSignIn } = await import("../kiro-signin");
  const person = { id: b.kept.admin, name: "Ada Admin" };
  const { id } = startSignIn({ person, idcRegion: "eu-west-2", startUrl: "https://fixture.awsapps.com/start" }, { sleep: async () => {} });
  for (let i = 0; i < 500 && signInView(id, person.id)?.state !== "profiles"; i++) await new Promise((r) => setTimeout(r, 2));
  return id;
}

/** A fresh Claude subscription, as Add account stores one. */
const subscription = (b: Board, what = "Subscription") => createAccount(`${what} ${b.step}`, tokenPath(b, what.toLowerCase()), { provider: "subscription" });

/** A fresh paid account, its key an Anthropic API key. */
const paid = (b: Board) => createAccount(`Paid ${b.step}`, tokenPath(b, "paid"), { provider: "anthropic" });

/** A fresh hosted cell, joined and never seen, as a cell is before its agent's first hello. */
const cell = (b: Board) => addCell(`budget-cell-${b.step}`, `Budget cell ${b.step}`);

/** A fresh Mac in the pool, joined and never seen. */
const mac = (b: Board) => addMac(`budget-mac-${b.step}`, `Budget Mac ${b.step}`);

/** What One more's todos are titled, so the next arrange finds the Dos they started. */
const QUEUED = "Started by One more";

/**
 * The Dos One more started, ended by hand, and their todos closed, so each
 * start opens room for its own todo alone and no tick after it pays for
 * more Dos than the last.
 */
async function endStarted(b: Board) {
  const { liveSessions } = await import("../live-sessions");
  for (const s of liveSessions.listLive()) {
    const row = await getSession(s.id);
    if (row?.altitude !== "todo" || row.mode !== "do") continue;
    if ((await getTodo(row.attachId))?.title.startsWith(QUEUED)) await liveSessions.get(s.id)?.endByHand();
  }
  for (const t of await listTodosForProduct(b.products[0].id)) {
    if (t.state === "open" && t.title.startsWith(QUEUED)) await setTodoState(BY_PLATFORM, t.id, "closed", "done");
  }
}

/** A placed, checked todo needing nothing, which a tick with room starts as a Do. */
async function queued(b: Board) {
  const { todoKey } = await import("../order");
  const todo = await createTodo(b.products[0].id, `${QUEUED} ${b.step}`, BY_HUMAN, "A placed todo a tick starts.");
  await markReadinessChecked([todo.id]);
  await placeRow(BY_PLATFORM, b.products[0].id, todoKey(todo.id));
  return todo;
}

/** One live Do, started as One more starts it, and the ceiling back at 0 so nothing else starts. */
async function liveDo(b: Board) {
  const { setLocalCeiling } = await import("../capacity");
  const { tick } = await import("../ready-sweep");
  await endStarted(b);
  await queued(b);
  await setLocalCeiling(1);
  await tick();
  await setLocalCeiling(0);
}

/**
 * Before the first step: an Admin at All clients, for what a hub lets only
 * one do, and the client and account the Shares cards weigh.
 */
export async function settingsSetup(b: Board) {
  const admin = await signInPerson({ issuer: "https://budget.invalid", subject: "settings-admin", name: "Ada Admin", email: null });
  await grantRole({ personId: admin.id, scope: { kind: "all" }, role: "admin", by: null });
  b.kept.admin = admin.id;
  b.kept.client = (await createClient("Weighed client")).id;
  b.kept.account = (await defaultAccount()).id;
  await releasedProduct(b);
}

const asTier = { ...process.env, GIT_AUTHOR_NAME: "afk", GIT_AUTHOR_EMAIL: "budget@afk.invalid", GIT_COMMITTER_NAME: "afk", GIT_COMMITTER_EMAIL: "budget@afk.invalid" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: asTier }).trim();

/**
 * A product of its own whose `afk` repo this server is a release of
 * (`releaseReviewRange`), its checkout one commit in, kept in `b.kept`. Its
 * name is drawn afresh, so its bare repo under the suite's shared GIT_ROOT is
 * this board's own, never one an earlier run left full of packs (AFK-5581).
 */
async function releasedProduct(b: Board) {
  const product = await createProduct(`Released here ${Math.random().toString(36).slice(2, 10)}`);
  const repo = await createProductRepo(product.id, "afk");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(/*turbopackIgnore: true*/ repo.localPath, "README.md"), "The release.\n");
  git(repo.localPath, "add", ".");
  git(repo.localPath, "commit", "-qm", "The first release");
  b.kept.released = product.id;
  b.kept.releasedSlug = product.slug;
  b.kept.releasedCheckout = repo.localPath;
}

/**
 * A hub's release prepared afresh for Install now (AFK-4610's arrange): a
 * built release of a commit of its own, and the hub delivery evaluated from
 * it, on a product of its own named the hub's release target. Its id.
 */
async function preparedHubRelease(b: Board): Promise<string> {
  if (!b.kept.hubRelease) {
    const approver = await signInPerson({ issuer: "https://budget.invalid", subject: "settings-approver", name: "Pat Approver", email: null });
    await grantRole({ personId: approver.id, scope: { kind: "all" }, role: "production", by: null });
    b.kept.approver = approver.id;
    const product = await createProduct(`Hub release ${Math.random().toString(36).slice(2, 10)}`);
    for (const name of ["afk", "afk-deploy"]) await createProductRepo(product.id, name);
    const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "hub", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };
    await putDeliveryTarget(product.id, "hub", spec);
    b.kept.hubRelease = product.id;
    b.kept.hubReleaseSlug = product.slug;
  }
  process.env.AFK_RELEASE_TARGET = `${b.kept.hubReleaseSlug}/hub`;
  const sha = b.step.toString(16).padStart(8, "0").padEnd(40, "a");
  const build = await startReleaseBuild({ productId: b.kept.hubRelease, sha, cellId: "budget-cell" });
  await finishReleaseBuild(build.id, { state: "built" });
  const deploy = b.step.toString(16).padStart(8, "0").padEnd(40, "d");
  const d = await recordEvaluation({ productId: b.kept.hubRelease, target: "hub", version: deploy, changes: [], changeText: "~ hub", pins: {}, sessionId: null, job: null });
  await prepareReleaseBuild(build.id, { deployCommit: deploy, deliveryId: d.id });
  return d.id;
}

/**
 * The next release on `releasedProduct`: the release Verify asked before
 * ended (lapsed) with its session, and one commit more on main, built in its
 * cell as a hub's train builds one, so Install now's range is that one
 * commit and no Verify covers it or is under way.
 */
async function nextRelease(b: Board): Promise<Call> {
  const { INSTALL_NOW_TARGET } = await import("../release-evidence");
  const { liveSessions } = await import("../live-sessions");
  for (const r of await rangeReviewsFor(b.kept.released, INSTALL_NOW_TARGET)) {
    if (r.state !== "queued" && r.state !== "running") continue;
    if (r.sessionId) await liveSessions.get(r.sessionId)?.endByHand();
    await endRangeReview(r.id, "lapsed", [], null);
  }
  // Each call's mirror adds a pack, and one past MOST_PACKS starts keepCompact's
  // repack, which nothing awaits, inside the measure (AFK-5581): so whatever
  // repack is running ends, and the bare goes into each call as one pack.
  const { bareRepoPath, packCount } = await import("../git-remote");
  await (globalThis as unknown as { __afkRepacking?: { queue: Promise<void> } }).__afkRepacking?.queue;
  const bare = bareRepoPath(b.kept.releasedSlug, "afk");
  if (existsSync(/*turbopackIgnore: true*/ bare) && (await packCount(bare)) > 1) git(bare, "repack", "-adq");
  const checkout = b.kept.releasedCheckout;
  const from = git(checkout, "rev-parse", "HEAD");
  writeFileSync(path.join(/*turbopackIgnore: true*/ checkout, "README.md"), `The release, step ${b.step}.\n`);
  git(checkout, "commit", "-qam", `Step ${b.step}`);
  const to = git(checkout, "rev-parse", "HEAD");
  process.env.NEXT_PUBLIC_AFK_VERSION = from;
  process.env.AFK_RELEASE_TARGET = `${b.kept.releasedSlug}/release`;
  // The newest build of the train, which Review now reads its range to.
  const build = await startReleaseBuild({ productId: b.kept.released, sha: to, cellId: "budget-cell" });
  await finishReleaseBuild(build.id, { state: "built" });
  return { params: {} };
}

/** Settings' actions (AFK-3676): All clients' cards, Cells and Macs, Models, the kill switch and Releases. */
export const SETTING_ACTIONS: Record<string, ActionBudget> = {
  // Add account, a subscription: its token stored, held by whoever adds it.
  "POST /api/accounts": {
    status: 201,
    arrange: async (b) => ({ params: {}, body: { name: `Added ${b.step}`, provider: "subscription", token: "sk-ant-oat01-budget-not-a-token" } }),
  },
  // Add account, a paid one: an API key, and no holder.
  "POST /api/accounts#paid": {
    status: 201,
    arrange: async (b) => ({ params: {}, body: { name: `Added paid ${b.step}`, provider: "anthropic", apiKey: "sk-ant-api03-budget-not-a-key" } }),
  },
  // Edit, from AccountDialog: a new name and its token replaced.
  "PATCH /api/accounts/[id]": {
    arrange: async (b) => ({ params: { id: (await subscription(b)).id }, body: { name: `Renamed ${b.step}`, token: "sk-ant-oat01-budget-replaced" } }),
  },
  // Budgets…, a paid account's three.
  "PATCH /api/accounts/[id]#budgets": {
    arrange: async (b) => ({ params: { id: (await paid(b)).id }, body: { budgets: { daily: 10, weekly: 50, monthly: 200 } } }),
  },
  // Tools…, an account's sessions moved to the shell command (AFK-7507).
  "PATCH /api/accounts/[id]#tools": {
    arrange: async (b) => ({ params: { id: (await subscription(b, "Tools")).id }, body: { toolsByCommand: true }, headers: asAdmin(b) }),
  },
  // Check, as a stored account's dialog opens: one turn on the stub CLI (`settings.test.ts`).
  "POST /api/accounts/[id]/check": {
    arrange: async (b) => ({ params: { id: (await subscription(b, "Checked")).id }, body: {} }),
  },
  // Check in Add account, before anything is stored: the same stub CLI.
  "POST /api/accounts/check": {
    arrange: async (b) => ({ params: {}, body: { name: `Draft ${b.step}`, provider: "subscription", token: "sk-ant-oat01-budget-draft" } }),
  },
  // Add account › Kiro › Sign in (AFK-8027): the device flow starts on the stand-in Identity Center, and the route answers at once.
  "POST /api/accounts/sign-in": {
    status: 202,
    arrange: async (b) => ({ params: {}, body: { idcRegion: "eu-west-2", startUrl: "https://fixture.awsapps.com/start" }, headers: asAdmin(b) }),
  },
  // Its Add, once the stand-in has listed the profile: the account stored, held by whoever signed in.
  "POST /api/accounts/sign-in/[id]": {
    status: 201,
    arrange: async (b) => {
      const { IDC_STANDIN_PROFILE_ARN } = await import("../idc-stub");
      return { params: { id: await signedInFlow(b) }, body: { profileArn: IDC_STANDIN_PROFILE_ARN, name: `Signed in ${b.step}` }, headers: asAdmin(b) };
    },
  },
  // A subscription's holder, named by an Admin at All clients: a hub's alone.
  "PUT /api/accounts/[id]/holder": {
    env: HUB,
    arrange: async (b) => ({ params: { id: (await subscription(b, "Held")).id }, body: { personId: b.kept.admin }, headers: asAdmin(b) }),
  },
  // The Shares card's weight of one client over one account: an upsert, so one pair serves every call.
  "PUT /api/accounts/shares": {
    arrange: async (b) => ({ params: {}, body: { accountId: b.kept.account, clientId: b.kept.client, weight: 1 + (b.step % 9) } }),
  },
  // A new client's own pool, as PoolCard writes it whole.
  "PUT /api/pools": {
    arrange: async (b) => {
      const client = await createClient(`Pooled ${b.step}`);
      const account = await subscription(b, "Pooled");
      return { params: {}, query: `scope=client:${client.id}`, body: { members: [{ accountId: account.id, stopAt: 80 }] } };
    },
  },
  // Same as All clients: a client's own pool given up.
  "PUT /api/pools#same": {
    arrange: async (b) => {
      const client = await createClient(`Unpooled ${b.step}`);
      await setPool({ kind: "client", id: client.id }, [{ accountId: (await defaultAccount()).id }]);
      return { params: {}, query: `scope=client:${client.id}`, body: { members: null } };
    },
  },
  // CapStepper's One more: the local cell's ceiling raised over a placed, checked todo, which the tick starts as a Do.
  "PATCH /api/cells/[id]#raise": { most: { statements: 3 },
    arrange: async (b) => {
      const { setLocalCeiling } = await import("../capacity");
      await endStarted(b);
      await setLocalCeiling(0);
      await queued(b);
      return { params: { id: LOCAL }, body: { ceiling: 1 } };
    },
  },
  // One fewer: the ceiling back to 0, under the Do One more started.
  "PATCH /api/cells/[id]": { most: { statements: 3 },
    arrange: async () => ({ params: { id: LOCAL }, body: { ceiling: 0 } }),
  },
  // The Cells card's Pause, after the current turn, of a fresh hosted cell, which runs no Do to rest:
  // one of its statements tells rests a resume retold that the cell is paused again (AFK-14619).
  "PATCH /api/cells/[id]#pause": { most: { statements: 5 },
    arrange: async (b) => ({ params: { id: (await cell(b)).id }, body: { pause: "turn" } }),
  },
  // The Cells card's Resume, one of whose statements tells the Dos its pause rested that it has resumed (AFK-14619).
  "PATCH /api/cells/[id]#resume": { most: { statements: 5 },
    arrange: async (b) => {
      const { pauseCell } = await import("../capacity");
      const c = await cell(b);
      await pauseCell(c.id, "todos", null);
      return { params: { id: c.id }, body: { pause: null } };
    },
  },
  "DELETE /api/cells/[id]": {
    arrange: async (b) => ({ params: { id: (await cell(b)).id } }),
  },
  // Remove namespaces, for a client a hosted cell holds unclaimed: a hub's alone.
  "POST /api/cells/[id]/release": {
    env: HUB,
    arrange: async (b) => ({ params: { id: (await cell(b)).id }, body: { clientId: (await createClient(`Unclaimed ${b.step}`)).id } }),
  },
  "POST /api/cells/join-tokens": { arrange: async () => ({ params: {} }) },
  // A client's weight in the local cell, which serves every client off a hub.
  "PUT /api/cells/[id]/shares": {
    arrange: async (b) => ({ params: { id: LOCAL }, body: { clientId: b.kept.client, weight: 1 + (b.step % 9) } }),
  },
  // Drain, from the Macs card.
  "PATCH /api/macs/[id]": {
    arrange: async (b) => ({ params: { id: (await mac(b)).id }, body: { draining: true } }),
  },
  "DELETE /api/macs/[id]": {
    arrange: async (b) => ({ params: { id: (await mac(b)).id } }),
  },
  // A Mac joins only a hub (AFK-2282), through its door's join and machines hostnames.
  "POST /api/macs/join-codes": {
    arrange: async (b) => ({ params: {}, headers: asAdmin(b) }),
    env: { ...HUB, AFK_URL: "https://machines.afk.example.test", AFK_JOIN_URL: "https://join.afk.example.test" },
  },
  // A client's model for Dos, checked against its pool's accounts; the catalogue is the stub CLI's.
  "PATCH /api/settings/models": {
    arrange: async (b) => ({ params: {}, body: { job: "do", model: "sonnet", client: b.kept.client } }),
  },
  // All clients' base effort: no pool read.
  "PATCH /api/settings/models#effort": {
    arrange: async () => ({ params: {}, body: { job: "base", effort: "high" } }),
  },
  // The Click ops switch (AFK-10220): one setting and its record.
  "POST /api/click-ops": {
    env: HUB,
    arrange: async (b) => ({ params: {}, body: { on: b.step % 2 === 0 }, headers: asAdmin(b) }),
  },
  "POST /api/provider-groups": {
    env: HUB,
    arrange: async (b) => ({ params: {}, body: { value: `budget-group-${b.step}`, role: "member", scope: "all" }, headers: asAdmin(b) }),
  },
  "DELETE /api/provider-groups/[id]": {
    env: HUB,
    arrange: async (b) => {
      const mapping = await addGroupMapping({ value: `budget-gone-${b.step}`, scope: { kind: "all" }, role: "viewer", by: null });
      return { params: { id: mapping.id }, headers: asAdmin(b) };
    },
  },
  // Engage: a live Do stopped and rested.
  "POST /api/kill-switch": {
    arrange: async (b) => {
      const { killSwitchEngaged, releaseKillSwitch } = await import("../kill-switch");
      if (await killSwitchEngaged()) await releaseKillSwitch({ person: null, why: "for the next measure" });
      await liveDo(b);
      return { params: {}, body: { act: "engage", why: "a budget's measure" } };
    },
  },
  // Release, of the engagement its arrange makes where none stands.
  "POST /api/kill-switch#release": {
    arrange: async () => {
      const { engageKillSwitch, killSwitchEngaged } = await import("../kill-switch");
      if (!(await killSwitchEngaged())) await engageKillSwitch({ person: null, why: "for the release's measure" });
      return { params: {}, body: { act: "release", why: "a budget's measure" } };
    },
  },
  // A drill, on a quiet board: one runs on no other.
  "POST /api/kill-switch#drill": {
    arrange: async (b) => {
      await endStarted(b);
      return { params: {}, body: { act: "drill" } };
    },
  },
  // Purge a deleted document: one of the board's product's, written and deleted.
  "POST /api/doc-purge": {
    arrange: async (b) => {
      const doc = await createDoc({ productId: b.products[0].id }, `Deleted ${b.step}`, "copied rows\n");
      await deleteDoc(doc.id);
      return { params: {}, body: { id: doc.id }, headers: asAdmin(b) };
    },
  },
  // Delete a secret file the move into OpenBao left (AFK-10955): one file the record names. No OpenBao answers a budget's board, so the read-back refuses it, as it refuses a file OpenBao holds another value of; a delete that reads back adds one Audit write.
  "POST /api/moved-files": {
    status: 409,
    arrange: async (b) => {
      const { SECRETS_DIR } = await import("../repo-path");
      const { movedRecordFile } = await import("../moved-files");
      const file = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "delivery", "budget", `left-${b.step}.json`);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ token: "bogus" }), { mode: 0o600 });
      const moved = [{ file, what: "a budget's secret", movedAt: "2026-11-26T22:24:38.000Z", to: { mount: "delivery", kvPath: `board/clients/budget/left-${b.step}`, reads: "fields" } }];
      writeFileSync(movedRecordFile(), JSON.stringify({ at: "2026-11-26T22:24:38.000Z", files: [file], failed: [], moved }), { mode: 0o600 });
      return { params: {}, body: { file }, headers: asAdmin(b) };
    },
  },
  // Install now on a hub, of a prepared release whose gates the test's stub judges never: it answers before they end (AFK-4610).
  "POST /api/release": {
    env: HUB,
    status: 202,
    arrange: async (b) => {
      const install = await preparedHubRelease(b);
      return { params: {}, body: { install }, headers: { [PERSON_HEADER]: `person:${b.kept.approver}` } };
    },
  },
  // Review now on a hub: a release Verify asked of the one commit Install now would install, started on the quiet CLI.
  "POST /api/release/review": { env: HUB, arrange: nextRelease },
};
