import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { draftAmendment } from "../store/bound/amendments";
import { createClient } from "../store/bound/clients";
import { listCredentials } from "../store/bound/credentials";
import { recordEvaluation } from "../store/bound/deliveries";
import { createDoc, setDocAccepted } from "../store/bound/docs";
import { noteEgressSuggestion } from "../store/bound/egress";
import { createEpic, setTodoEpic } from "../store/bound/epics";
import { createProduct, createProductRepo, getProduct, setProductRole } from "../store/bound/products";
import { placeRow, setMilestone, setRowIced } from "../store/bound/roadmap";
import { appendSessionEvent, createSession } from "../store/bound/sessions";
import { getSetting } from "../store/bound/settings";
import { createTodo, fileHold } from "../store/bound/todo-writes";
import { type RoleJob } from "../domain/jobs";
import { ARCHITECTURE_TITLE, OPS_POLICY_TITLE } from "../domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { PERSON_HEADER } from "../sign-in";
import { macPerson } from "../people";
import { holdKey } from "../guardrails/hold";
import { ciKey } from "../gateway/allow-list";
import { liveRoles } from "../role-sessions";
import { connectClient, useConnection } from "../connections/connect";
import { readerAppForBudgets } from "./clients";
import { callAction, type ActionBudget, type Board } from "./harness";

/*
 * A product's actions (AFK-3676): what its Overview, Settings, role tabs,
 * Roadmap, the Inbox's panes and the composers send.
 */

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=afk", "-c", "user.email=budget@afk.invalid", ...args], { cwd, encoding: "utf8" }).trim();

/** A checkout under the home with one commit, its upstream a bare repo beside it, as afk's remote is. */
async function repoWithRemote(productId: string, name: string, files: Record<string, string> = { "README.md": "A repo.\n" }) {
  const repo = await createProductRepo(productId, name);
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(/*turbopackIgnore: true*/ repo.localPath, file), text);
  git(repo.localPath, "add", "-A");
  git(repo.localPath, "commit", "-qm", "The first");
  const bare = path.join(/*turbopackIgnore: true*/ process.env.AFK_HOME!, "remotes", `${productId}-${name}.git`);
  mkdirSync(bare, { recursive: true });
  git(bare, "init", "-q", "--bare", "-b", "main");
  git(repo.localPath, "remote", "add", "origin", bare);
  git(repo.localPath, "push", "-q", "-u", "origin", "main");
  return repo;
}

/** The Mac's one person, as the proxy names them: every approver group is theirs. */
const by = async () => ({ [PERSON_HEADER]: `person:${(await macPerson()).id}` });

const VIEWS = [
  "## Containers",
  "```mermaid",
  "C4Container",
  '  Container(web, "Server", "Node", "the app")',
  "```",
  "| Alias | Name | What it is | Evidence |",
  "|---|---|---|---|",
  "| web | Server | The app | `image:app/Dockerfile` |",
].join("\n");

/**
 * What the arranges stand on, made once before the first step:
 * - on the first product: the security lead, tech lead and ops manager on,
 *   a repo whose upstream is a bare repo under the home, a run in it that
 *   sleeps, an accepted Ops policy amendments are answered against, and two
 *   milestones;
 * - a product of its own with the architect on and an accepted Architecture
 *   over a repo holding one Dockerfile, which Check now reads;
 * - a client, which a client's exploration starts at.
 */
export async function productSetup(b: Board) {
  const p = b.products[0];
  await setProductRole(p.id, "security_lead", true);
  await setProductRole(p.id, "tech_lead", true);
  // On, so an answered amendment is told to it, as on the real board, rather than piling up untold.
  await setProductRole(p.id, "ops_manager", true);
  b.kept.app = (await repoWithRemote(p.id, "app")).name;
  const policy = await createDoc({ productId: p.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "# Ops policy\n\n## Allowed\n\nOn stg: kubectl logs and get.\n");
  await setDocAccepted(policy.id, true);
  for (const n of [1, 2]) await setMilestone(BY_PLATFORM, (await createTodo(p.id, `Milestone ${n}`, BY_HUMAN, "A milestone on the strip.")).id, true);

  const drawn = await createProduct("Drawn product");
  await repoWithRemote(drawn.id, "app", { Dockerfile: "FROM node:22\n" });
  await setProductRole(drawn.id, "architect", true);
  const architecture = await createDoc({ productId: drawn.id, roleJob: "architect" }, ARCHITECTURE_TITLE, VIEWS);
  await setDocAccepted(architecture.id, true);
  b.kept.drawn = drawn.id;

  b.kept.client = (await createClient("Explored client")).id;

  // Place's product (AFK-3594): its own, so nothing a press places or marks grows the first product's Roadmap moves.
  const placed = await createProduct("Placing product");
  const epic = await createEpic({ productId: placed.id, title: "Placed epic" });
  const member = await createTodo(placed.id, "Placed epic's work", BY_HUMAN);
  await setTodoEpic(BY_PLATFORM, member.id, epic.id);
  await placeRow(BY_PLATFORM, placed.id, `epic:${epic.id}`, "end");
  const milestone = await createTodo(placed.id, "Milestone to place into", BY_HUMAN);
  await setMilestone(BY_PLATFORM, milestone.id, true);
  Object.assign(b.kept, { placeProduct: placed.id, placeEpic: epic.id, placeMilestone: milestone.id });
}

/**
 * The role's session on the first product ended, as the real board's roles
 * mostly are between their turns: one a call woke stays mid-turn on its quiet
 * CLI, so the next call's wake would find it live and be refused.
 */
async function roleAway(b: Board, job: RoleJob) {
  await (await liveRoles.liveRoleOf(b.products[0].id, job))?.endByHand();
}

/** A fresh open todo on the first product, filed by hand, so a Roadmap row of its own, not yet placed. */
async function heldRow(b: Board, what: string) {
  // An epic of one, not placed: a person's lone todo is upkeep since AFK-3591, and no row.
  const todo = await createTodo(b.products[0].id, `${what} ${b.step}`, BY_HUMAN, "A row a Roadmap move acts on.");
  const epic = await createEpic({ productId: b.products[0].id, title: `${what} ${b.step}` });
  await setTodoEpic(BY_PLATFORM, todo.id, epic.id);
  return `epic:${epic.id}`;
}

/** An Ops policy amendment pending on a trust todo of the first product's, against the accepted policy's `## Allowed`. */
async function pendingAmendment(b: Board) {
  const p = b.products[0];
  await roleAway(b, "ops_manager");
  const { hold } = await fileHold({
    productId: p.id,
    hold: "trust",
    title: `Trust ${b.step}`,
    body: "The Do needs one more command on stg.",
    action: null,
    check: null,
    filedBy: { creator: "agent", sessionId: p.hubSession },
    forTodos: [],
  });
  const amendment = await draftAmendment({
    productId: p.id,
    trustTodoId: hold.id,
    sessionId: p.hubSession,
    oldString: "## Allowed\n",
    newString: `## Allowed\n\nOn stg: kubectl get events (${b.step}).\n`,
    replaceAll: false,
  });
  return { id: p.id, amendmentId: amendment.id };
}

/** A credential on the first product, added as the Credentials card adds one. */
async function credential(b: Board) {
  const id = b.products[0].id;
  const envVar = `BUDGET_KEY_${b.step}`;
  await callAction("POST /api/products/[id]/credentials", { params: { id }, body: { envVar, jobs: ["do"], content: "budget-not-a-key" } });
  const made = (await listCredentials(id)).find((c) => c.envVar === envVar)!;
  return { id, credentialId: made.id };
}

const first = (b: Board) => ({ id: b.products[0].id });

/**
 * A product another team runs, made afresh for each measure so a use's write never replaces one (AFK-2649), on a
 * client of its own, so the connections each measure adds serve no other product (AFK-9810).
 */
async function unmanaged() {
  const tag = Math.random().toString(36).slice(2, 10);
  const client = await createClient(`Unmanaged ${tag}`);
  return (await getProduct((await createProduct(`Unmanaged ${tag}`, { managed: false, clientId: client.id })).id))!;
}

/** A Jira connection of the product's client, connected as the client's + Connection connects one: the test adapter plays the tool. */
async function jiraOf(clientId: string) {
  return connectClient(clientId, { tool: "jira", reach: "example.atlassian.net", credential: { value: "service: afk-budget" }, lapsesAt: "2027-02-03" }, { personId: null });
}

/** An unmanaged product's tracker, through a connection of its client's, used as the card uses one (AFK-9810). */
async function connection() {
  const product = await unmanaged();
  const made = await useConnection(product, (await jiraOf(product.clientId)).id, { kind: "tracker", place: "example.atlassian.net/FIX", public: false });
  return { id: product.id, connectionId: made.id };
}

/** Place's product (AFK-3594), made in the setup: an epic placed there, and a milestone. */
const placing = async (b: Board) => b.kept.placeProduct;

export const PRODUCT_ACTIONS: Record<string, ActionBudget> = {
  // Audit's record of changes (AFK-5444): the ask answers 202 and builds behind it, which products.test.ts holds never to end, so only the press is counted.
  "POST /api/audit/changes": { status: 202, arrange: async (b) => ({ params: {}, query: `product=${b.products[0].id}&month=2026-10&format=json` }) },
  // New product's dialog: a product and its workspace's scaffold, a `git init` under the home.
  "POST /api/products": {
    status: 201,
    arrange: async (b) => ({ params: {}, body: { name: `Budget product ${b.step}`, ask: "What it is for.", clientId: "personal" } }),
  },
  // The goals' editor on Overview; a pass's schedule (`PassCards`) is one field too.
  "PATCH /api/products/[id]#field": { arrange: async (b) => ({ params: first(b), body: { ask: `Goals as of ${b.step}.` } }) },
  // Archive on Settings, on a product of its own.
  "PATCH /api/products/[id]#archive": {
    arrange: async (b) => ({ params: { id: (await createProduct(`Archived ${b.step}`)).id }, body: { status: "archived" } }),
  },
  "PATCH /api/products/[id]/architect": { arrange: async (b) => ({ params: { id: b.kept.drawn }, body: { checkIntervalDays: 7 } }) },
  // Check now: the drawn product's reading at main against its accepted Architecture.
  "POST /api/products/[id]/architect": { arrange: async (b) => ({ params: { id: b.kept.drawn }, body: {} }) },
  // The hold's switch, each press the other way.
  "PATCH /api/products/[id]/guardrails": {
    arrange: async (b) => ({ params: first(b), body: { which: "hold", on: (await getSetting(holdKey(b.products[0].id))) !== "on" }, headers: await by() }),
  },
  // The repo chip's Push held, each press the other way.
  // Place on a todo's or an epic's pane (AFK-3594), on a product of its own, kept across measures, so nothing it
  // places or marks grows what the board's own product's Roadmap moves read: a lone todo made an item of its own
  // at the top, after an epic placed there, or into a milestone.
  "POST /api/products/[id]/place#top": {
    arrange: async (b) => {
      const id = await placing(b);
      return { params: { id }, body: { item: `todo:${(await createTodo(id, `Placed ${b.step}`, BY_HUMAN)).id}`, at: "top" } };
    },
  },
  "POST /api/products/[id]/place#after": {
    arrange: async (b) => {
      const id = await placing(b);
      const t = await createTodo(id, `Placed after ${b.step}`, BY_HUMAN);
      return { params: { id }, body: { item: `todo:${t.id}`, at: { after: `epic:${b.kept.placeEpic}` } } };
    },
  },
  "POST /api/products/[id]/place#milestone": {
    arrange: async (b) => {
      const id = await placing(b);
      const t = await createTodo(id, `Into ${b.step}`, BY_HUMAN);
      return { params: { id }, body: { item: `todo:${t.id}`, at: { milestone: b.kept.placeMilestone } } };
    },
  },
  "PATCH /api/products/[id]/repos": { arrange: async (b) => ({ params: first(b), body: { name: b.kept.app, autoPush: b.step % 2 === 0 } }) },
  // A role's switch on its tab; the Inbox's Switch it on sends the same body.
  "PATCH /api/products/[id]/roles": { arrange: async (b) => ({ params: first(b), body: { role: "ux_manager", on: b.step % 2 === 0 } }) },
  "PATCH /api/products/[id]/spend-ceiling": { arrange: async (b) => ({ params: first(b), body: { capUsd: 100_000 + b.step } }) },
  // Every stretch, so Pick now below picks the one it is given.
  "PATCH /api/products/[id]/transcript-review": { arrange: async (b) => ({ params: first(b), body: { samplePct: 100 } }) },
  // Pick now: the daily pick over the first product's stretches since the last, one Do's turn made for it, and the security lead woken on a quiet CLI.
  "POST /api/products/[id]/transcript-review": {
    arrange: async (b) => {
      const todo = await createTodo(b.products[0].id, `Reviewed ${b.step}`, BY_HUMAN, "A todo whose Do's turn is picked.");
      const session = await createSession("todo", todo.id, "Do", "do");
      await appendSessionEvent(session.id, "sdk", { type: "result", total_cost_usd: 1 });
      await roleAway(b, "security_lead");
      return { params: first(b), body: {} };
    },
  },
  // Accept, which writes the Ops policy; Decline… and Change it… record the user's line alone. Either wakes the ops manager with the answer.
  "POST /api/products/[id]/amendments/[amendmentId]#accept": {
    arrange: async (b) => ({ params: await pendingAmendment(b), body: { outcome: "accepted" }, headers: await by() }),
  },
  "POST /api/products/[id]/amendments/[amendmentId]#decline": {
    arrange: async (b) => ({ params: await pendingAmendment(b), body: { outcome: "rejected", note: "Not on stg." }, headers: await by() }),
  },
  // Override on a delivery's unmet soak, a version evaluated afresh each time.
  "POST /api/products/[id]/deliveries/[deliveryId]/override": {
    arrange: async (b) => {
      const p = b.products[0];
      const delivery = await recordEvaluation({
        productId: p.id,
        target: "stg",
        version: `${b.step}`.padStart(40, "0"),
        changes: [],
        changeText: "",
        pins: {},
        sessionId: null,
        job: "ops_manager",
        evidence: [{ key: "soak", label: "soaked 2h on integration (policy: 24h)", met: false, overridable: true }],
      });
      return { params: { id: p.id, deliveryId: delivery.id }, body: { gate: "soak", reason: "A hotfix." }, headers: await by() };
    },
  },
  // The allow-list card's Add…, a new host each time.
  "POST /api/products/[id]/egress#add": {
    arrange: async (b) => ({
      params: first(b),
      body: { action: "add", host: `h${b.step}.example.com`, port: 443, entry: { mode: "tunnel" }, why: "The docs it reads." },
      headers: await by(),
    }),
  },
  // Reading CI's switch, each press the other way.
  "POST /api/products/[id]/egress#ci": {
    arrange: async (b) => ({ params: first(b), body: { action: "ci", on: (await getSetting(ciKey(b.products[0].id))) !== "on" }, headers: await by() }),
  },
  // A suggested host's Dismiss.
  "POST /api/products/[id]/egress#dismiss": {
    arrange: async (b) => {
      const host = `s${b.step}.example.com`;
      await noteEgressSuggestion({ productId: b.products[0].id, host, fetches: 3, days: 2, lastAt: new Date().toISOString() });
      return { params: first(b), body: { action: "dismiss", host }, headers: await by() };
    },
  },
  "POST /api/products/[id]/credentials": {
    status: 201,
    arrange: async (b) => ({ params: first(b), body: { envVar: `ADDED_KEY_${b.step}`, jobs: ["do", "explore"], content: "budget-not-a-key" } }),
  },
  // Its jobs changed and its contents replaced.
  "PATCH /api/products/[id]/credentials/[credentialId]": {
    arrange: async (b) => ({ params: await credential(b), body: { jobs: ["do", "explore"], content: "another-not-a-key" } }),
  },
  "DELETE /api/products/[id]/credentials/[credentialId]": { arrange: async (b) => ({ params: await credential(b), body: {} }) },
  // Settings › Connections (AFK-2649, AFK-9810): Use a connection, Change where… and Stop using…, each on a product of its own.
  "POST /api/products/[id]/connections": {
    status: 201,
    arrange: async () => {
      const product = await unmanaged();
      return { params: { id: product.id }, body: { connectionId: (await jiraOf(product.clientId)).id, kind: "tracker", place: "example.atlassian.net/FIX" } };
    },
  },
  "PATCH /api/products/[id]/connections/[connectionId]": {
    arrange: async () => ({ params: await connection(), body: { place: "example.atlassian.net/OPS" } }),
  },
  "DELETE /api/products/[id]/connections/[connectionId]": { arrange: async () => ({ params: await connection(), body: {} }) },
  // The pace popover's Set, which works the Roadmap's kept reading out again before it answers.
  "PUT /api/products/[id]/pace": { arrange: async (b) => ({ params: first(b), body: { usdPerDay: 5000 + (b.step % 2) } }) },
  // People's Default owner (AFK-13838): the Mac's one person named, which moves the open work nobody owns on the first product to them in one transaction.
  "PUT /api/products/[id]/default-owner": { arrange: async (b) => ({ params: first(b), body: { personId: (await macPerson()).id } }) },
  // Push on a repo holding one new commit, to its bare upstream under the home.
  "POST /api/products/[id]/repos/push": {
    arrange: async (b) => {
      const p = (await getProduct(b.products[0].id))!;
      const checkout = p.repos.find((r) => r.name === b.kept.app)!.localPath;
      writeFileSync(path.join(/*turbopackIgnore: true*/ checkout, "CHANGES.md"), `change ${b.step}\n`);
      git(checkout, "add", "-A");
      git(checkout, "commit", "-qm", `Change ${b.step}`);
      return { params: first(b), body: { repo: b.kept.app } };
    },
  },
  // Plan's moves (`PlanView`, AFK-3592) on the first product, whose units' placed todos are its rows, each on a row made for it.
  // Place at end, a row not yet placed.
  "POST /api/products/[id]/plan#place": { most: { statements: 24 }, arrange: async (b) => ({ params: first(b), body: { place: [await heldRow(b, "Placed by hand")] } }) },
  // Move to top, a row already placed.
  "POST /api/products/[id]/plan#move": { most: { statements: 13 },
    arrange: async (b) => {
      const key = await heldRow(b, "Moved");
      await placeRow(BY_PLATFORM, b.products[0].id, key);
      return { params: first(b), body: { place: [key], before: "top" } };
    },
  },
  "POST /api/products/[id]/plan#unplace": { most: { statements: 11 },
    arrange: async (b) => {
      const key = await heldRow(b, "Unplaced");
      await placeRow(BY_PLATFORM, b.products[0].id, key);
      return { params: first(b), body: { unplace: [key] } };
    },
  },
  "POST /api/products/[id]/plan#ice": { most: { statements: 11 }, arrange: async (b) => ({ params: first(b), body: { ice: [await heldRow(b, "Iced")], on: true } }) },
  "POST /api/products/[id]/plan#thaw": { most: { statements: 11 },
    arrange: async (b) => {
      const key = await heldRow(b, "Thawed");
      await setRowIced(BY_PLATFORM, b.products[0].id, key, true);
      return { params: first(b), body: { ice: [key], on: false } };
    },
  },
  // Upkeep's share, each Save another percent.
  "POST /api/products/[id]/plan#share": { most: { statements: 3 }, arrange: async (b) => ({ params: first(b), body: { share: 10 + (b.step % 20) } }) },
  // The composer on Explorations, at a product and at a client, and a role's Start on its tab, each session on a quiet CLI.
  "POST /api/explorations#product": {
    status: 201,
    arrange: async (b) => ({ params: {}, body: { altitude: "product", attachId: b.products[0].id, prompt: `Look into ${b.step}.` } }),
  },
  "POST /api/explorations#client": {
    status: 201,
    arrange: async (b) => ({ params: {}, body: { altitude: "client", attachId: b.kept.client, prompt: `Look into ${b.step}.` } }),
  },
  "POST /api/explorations#role": {
    status: 201,
    arrange: async (b) => ({ params: {}, body: { altitude: "product", attachId: b.products[0].id, prompt: "Wake.", job: "tech_lead" } }),
  },
};

