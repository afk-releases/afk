/**
 * Three throwaway products for driving the architect's splits and merges on
 * a tier (AFK-2434), under the client of the tier's Fixture, so Fixture's own
 * figures stay its own:
 *
 * - **Lane split:** one repo whose lane is full (8 of 20 busy hours asked
 *   more than it could land), with an `agent/` image that no recent change
 *   crossed out of, and a `web/` image most changes cross;
 * - **Lane merge:** two repos, `app` and `ops`, that 12 of 17 recent todos
 *   changed together, with a quiet lane;
 * - **Lane tangled:** a full lane as Lane split's, where every change to
 *   `agent/` also changed `src/`, so nothing has a clean boundary.
 *
 * Each has the architect on and an Architecture accepted, its repos on the
 * tier's remote with real commits, and its landings back-dated over the last
 * week. Nothing is woken: a person's *Check now* on each architect page
 * (`POST /api/products/<id>/architect`) reads the lane and the pairs, as the
 * drive does.
 *
 * Run against a tier's store, from a clone of main:
 *
 *   env -u AFK_URL -u AFK_SESSION_ID HARNESS_DB=<the tier's URL> AFK_PG_PASSWORD_FILE=<a file of your own> \
 *     AFK_HOME=<a scratch home> LANE_TIER_HOME=<the tier's home> npx tsx scripts/fixture-lane.mts [--remove]
 *
 * `LANE_TIER_HOME` is where the tier's server keeps its products and remote
 * (`~/.afk-tier` for :2351): the repos are written there by explicit path.
 * `--remove` archives the three products, renames them out of the way, and
 * deletes their checkouts and bare repos; the store keeps no product delete,
 * so their rows go at the next reseed.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const dbUrl = process.env.HARNESS_DB;
const tierHome = process.env.LANE_TIER_HOME ?? process.env.AFK_HOME;
if (!dbUrl || !tierHome) {
  console.error("fixture-lane: HARNESS_DB and LANE_TIER_HOME (or AFK_HOME) must name the tier's store and home");
  process.exit(2);
}

const { openConnection, storeOver } = await import("../src/lib/store");
const { prepareBare } = await import("../src/lib/git-remote");
const { ARCHITECTURE_TITLE } = await import("../src/lib/domain/sessions");
const connection = openConnection(dbUrl);
const store = storeOver(connection);
const sql = (text: string, ...args: unknown[]) => connection.db.prepare(text).run(...args);

const NAMES = ["Lane split", "Lane merge", "Lane tangled"] as const;
const H = 3_600_000;
const M = 60_000;

const checkoutOf = (slug: string, repo: string) => path.join(tierHome, "products", slug, repo);
const bareOf = (slug: string, repo: string) => path.join(tierHome, "git", slug, `${repo}.git`);

if (process.argv.includes("--remove")) {
  for (const p of await store.listProducts()) {
    if (!(NAMES as readonly string[]).includes(p.name)) continue;
    for (const r of p.repos) {
      rmSync(checkoutOf(p.slug, r.name), { recursive: true, force: true });
      rmSync(bareOf(p.slug, r.name), { recursive: true, force: true });
    }
    await store.setProductStatus(p.id, "archived");
    // Names are unique, archived or not, so the next run can make its own.
    await store.updateProduct(p.id, { name: `${p.name} (removed ${p.id.slice(0, 8)})` });
    console.log(`archived ${p.name} (${p.id})`);
  }
  process.exit(0);
}

const fixture = (await store.listProducts()).find((p) => p.name === "Fixture");
if (!fixture) {
  console.error("fixture-lane: no Fixture product on this tier: seed it first");
  process.exit(2);
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=fixture@afk.invalid", "-c", "user.name=fixture", ...args], { cwd, encoding: "utf8" }).trim();

/** A commit of these files in a checkout, and its sha. */
function commit(cwd: string, files: Record<string, string>, message: string): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

/** The Architecture each product's architect has accepted: its containers, citing the images. */
function architecture(name: string, containers: { alias: string; label: string; key: string; what: string }[]): string {
  return [
    `# Architecture`,
    "",
    "## Context",
    "```mermaid",
    "C4Context",
    `  Person(staff, "Staff", "uses it")`,
    `  System(self, "${name}", "a fixture of the tier")`,
    `  Rel(staff, self, "uses")`,
    "```",
    "",
    "## Containers",
    "```mermaid",
    "C4Container",
    ...containers.map((c) => `  Container(${c.alias}, "${c.label}", "Node", "${c.what}")`),
    "```",
    "",
    "| Alias | Name | What it is | Evidence |",
    "|---|---|---|---|",
    ...containers.map((c) => `| ${c.alias} | ${c.label} | ${c.what} | \`${c.key}\` |`),
    "",
    "## Deployment",
    "```mermaid",
    "C4Deployment",
    `  Deployment_Node(mac, "The tier", "a Mac") {`,
    ...containers.map((c) => `    Container(${c.alias}_run, "${c.label}", "Node")`),
    "  }",
    "```",
  ].join("\n");
}

/** A product of the three, with its repos initialised and on the tier's remote. */
async function aProduct(name: string, repos: string[], containers: Parameters<typeof architecture>[1]) {
  const product = await store.createProduct(name, { clientId: fixture!.clientId, ask: `A fixture for the architect's splits and merges (AFK-2434): ${name}.` });
  for (const r of repos) {
    await store.createProductRepo(product.id, r);
    await store.updateProductRepo(product.id, r, { lander: true });
    const dir = checkoutOf(product.slug, r);
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
  }
  await store.setProductRole(product.id, "architect", true);
  const doc = await store.createDoc({ productId: product.id, roleJob: "architect" }, ARCHITECTURE_TITLE, architecture(name, containers));
  await store.setDocAccepted(doc.id, true);
  const session = await store.createSession("product", product.id, "Fixture landings", "do");
  await sql("UPDATE sessions SET status = 'ended' WHERE id = ?", session.id);
  return { product, session: session.id };
}

/**
 * A landing as the lander records one: asked at `asked`, held the lane for
 * `holdMs` after a minute's queue, landed at `sha` (null: failed, so it only
 * fills the lane).
 */
async function landing(productId: string, repo: string, sessionId: string | null, ref: string, sha: string | null, asked: Date, holdMs = 7 * M) {
  const started = new Date(asked.getTime() + M);
  await sql(
    `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, landed_sha, created_at, started_at, ended_at)
     VALUES (?, ?, ?, ?, ?, 'b', ?, ?, ?, ?, ?, ?)`,
    randomUUID(), productId, repo, sessionId, ref, sha ?? "0000000", sha ? "landed" : "failed", sha,
    asked.toISOString(), started.toISOString(), new Date(started.getTime() + holdMs).toISOString(),
  );
}

/** Each landed change, five minutes apart from `from`, landing in its repos in order. */
async function landAll(p: { product: { id: string; slug: string }; session: string }, changes: { ref: string; files: Record<string, Record<string, string>> }[], from: Date) {
  let at = from.getTime();
  for (const c of changes) {
    for (const [repo, files] of Object.entries(c.files)) {
      const sha = commit(checkoutOf(p.product.slug, repo), files, `${c.ref}: ${Object.keys(files).join(", ")}`);
      await landing(p.product.id, repo, p.session, `s/${c.ref}/`, sha, new Date(at));
      at += 5 * M;
    }
  }
}

/** A lane of 20 busy hours over the week before `now`, 8 of them asking 10 landings of 7 minutes each, the rest one. */
async function fillLane(productId: string, repo: string, session: string, now: number) {
  for (let h = 0; h < 20; h++) {
    // From the top of an hour, so its landings fall in one clock hour.
    const hour = Math.floor((now - (6 * 24 - h * 7) * H) / H) * H;
    const asked = h < 8 ? 10 : 1;
    for (let i = 0; i < asked; i++) await landing(productId, repo, session, `s/FILL-${h}/`, null, new Date(hour + i * 5 * M));
  }
}

const now = Date.now();
const start = new Date(now - 5 * 24 * H);
const base = (slug: string, repo: string, files: Record<string, string>, productId: string) => async () => {
  const sha = commit(checkoutOf(slug, repo), files, "The first commit");
  // The store's own landing, as the lander's of docs/store: it marks where the first counted landing begins.
  await landing(productId, repo, null, "store", sha, new Date(start.getTime() - H));
};
const IMAGE = "FROM node:22-alpine\nCOPY . .\nCMD [\"node\", \"index.js\"]\n";

// Lane split: agent/ is changed alone; web/ changes cross into src/.
{
  const p = await aProduct("Lane split", ["app"], [
    { alias: "agent", label: "Agent", key: "image:app/agent/Dockerfile", what: "the agent each machine runs" },
    { alias: "web", label: "Web", key: "image:app/web/Dockerfile", what: "the server" },
  ]);
  await base(p.product.slug, "app", { "agent/Dockerfile": IMAGE, "agent/index.js": "// agent\n", "web/Dockerfile": IMAGE, "web/index.js": "// web\n", "src/shared.js": "// shared\n" }, p.product.id)();
  await landAll(p, [
    ...Array.from({ length: 12 }, (_, i) => ({ ref: `LS-${i + 1}`, files: { app: { [`agent/step${i}.js`]: `// agent step ${i}\n` } } })),
    ...Array.from({ length: 15 }, (_, i) => ({ ref: `LS-${i + 13}`, files: { app: { [`web/page${i}.js`]: `// page ${i}\n`, [`src/model${i}.js`]: `// model ${i}\n` } } })),
  ], start);
  await prepareBare(bareOf(p.product.slug, "app"), checkoutOf(p.product.slug, "app"));
  await fillLane(p.product.id, "app", p.session, now);
  console.log(`Lane split: ${p.product.id}`);
}

// Lane merge: 12 of 17 todos change app and ops together.
{
  const p = await aProduct("Lane merge", ["app", "ops"], [
    { alias: "web", label: "Web", key: "image:app/web/Dockerfile", what: "the server" },
    { alias: "ops", label: "Ops", key: "image:ops/runner/Dockerfile", what: "the jobs it runs" },
  ]);
  await base(p.product.slug, "app", { "web/Dockerfile": IMAGE, "web/index.js": "// web\n" }, p.product.id)();
  await base(p.product.slug, "ops", { "runner/Dockerfile": IMAGE, "runner/index.js": "// runner\n" }, p.product.id)();
  await landAll(p, [
    ...Array.from({ length: 12 }, (_, i) => ({ ref: `LM-${i + 1}`, files: { app: { [`web/api${i}.js`]: `// api ${i}\n` }, ops: { [`runner/job${i}.js`]: `// job ${i}\n` } } })),
    ...Array.from({ length: 5 }, (_, i) => ({ ref: `LM-${i + 13}`, files: { app: { [`web/page${i}.js`]: `// page ${i}\n` } } })),
  ], start);
  for (const r of ["app", "ops"]) await prepareBare(bareOf(p.product.slug, r), checkoutOf(p.product.slug, r));
  console.log(`Lane merge: ${p.product.id}`);
}

// Lane tangled: a full lane, and every change to agent/ or web/ also changes src/.
{
  const p = await aProduct("Lane tangled", ["app"], [
    { alias: "agent", label: "Agent", key: "image:app/agent/Dockerfile", what: "the agent each machine runs" },
    { alias: "web", label: "Web", key: "image:app/web/Dockerfile", what: "the server" },
  ]);
  await base(p.product.slug, "app", { "agent/Dockerfile": IMAGE, "agent/index.js": "// agent\n", "web/Dockerfile": IMAGE, "web/index.js": "// web\n", "src/shared.js": "// shared\n" }, p.product.id)();
  await landAll(p, Array.from({ length: 24 }, (_, i) => ({
    ref: `LT-${i + 1}`,
    files: { app: { [`${i % 2 ? "web" : "agent"}/step${i}.js`]: `// step ${i}\n`, [`src/protocol${i}.js`]: `// protocol ${i}\n` } },
  })), start);
  await prepareBare(bareOf(p.product.slug, "app"), checkoutOf(p.product.slug, "app"));
  await fillLane(p.product.id, "app", p.session, now);
  console.log(`Lane tangled: ${p.product.id}`);
}

process.exit(0);
