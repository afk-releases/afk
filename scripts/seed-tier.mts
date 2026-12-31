/**
 * afk's fixture board (AFK-576): wipe a tier's own board and build the
 * fixture product again, so a server on it serves a known board. A copy's
 * hub seed runs it (`scripts/hub-seed.mts`), as a Do's own Postgres does,
 * under the tier's own `AFK_HOME` and `HARNESS_DB`; it does the same to
 * whatever those two name, and refuses the real ones. A Mac's afk ran it from
 * `scripts/tier.sh`, for the `afk` run on :2351, until AFK-2282.
 * `HARNESS_DB` is a schema on afk-pg (AFK-654): a `postgres://` URL whose
 * `search_path` names it, wiped by dropping the schema. Or `pglite:<dir>`,
 * a board PGlite keeps in a directory (the suite's seed test), whose schema
 * is `afk`.
 *
 * **Most restarts keep the board** (AFK-905). Every afk landing deploys
 * integration again, and a re-seed there would end every session in flight
 * on it, so a Do proving there would race every other landing. A session's runner
 * outlives the server and is adopted at its next hello, as on the real
 * board, so all a restart need do is leave the board alone. It is wiped and
 * seeded again only when one of these holds:
 *
 * - it holds no finished seed: a fresh schema, or a seed that died midway;
 * - this file has changed since it was seeded, so the fixture it promises is
 *   not the one it holds (a migration does not count: the store migrates a
 *   kept board forward at boot, as it does the real one);
 * - it was seeded a week ago or more, before any of the fixture's clocks
 *   (a fortnight out) can fire;
 * - its products' workspaces are gone from disk;
 * - `AFK_TIER_RESEED=1` asks for it.
 *
 * What a seed finished is the `tier_seed` setting, written last: the hash of
 * this file, when, and the home that seeded it. A seed from another home
 * stops while that home still exists, unless `AFK_TIER_RESEED=1` asks
 * (AFK-2838), and a tier on a port other than 2351 never seeds into
 * `~/.afk-tier`, the integration tier's home.
 *
 * What it makes, and why each piece is shaped the way it is:
 *
 * - **A fixture product** with `product_manager` and `ops_manager` on and an
 *   accepted Ops policy, one repo `git init`ed under the tier's
 *   `AFK_HOME/products`, no remote — so nothing it does reaches a forge,
 *   and the spend collect sweep has no GitHub repo to ask about. It is on
 *   afk's lander (AFK-648), with a `.afk/checks.yaml` of one quick check in
 *   a small image, so a Do here lands through `land` with a check run. It
 *   declares environments (AFK-637): a one-page image deployed by plain
 *   manifests, so a landing deploys its integration environment, in the
 *   tier's own namespace. A second
 *   repo, `gates`, holds AFK-910's checks (built images, another repo
 *   mounted, services beside a Mac test) on a weekly schedule.
 * - **Todos in every section of the board** (Open, Icebox, Scheduled,
 *   Closed), an epic with open members, a todo above an unmet need, and one
 *   Ready todo. The Ready one is held by that need and already readiness
 *   checked: the ready sweep ticks at boot and every afk landing restarts
 *   the run, so a startable Ready todo under the tier's cap would start a
 *   real Do on every landing, and an unchecked one would wake the ops
 *   manager. A Do proving start behaviour closes the need on purpose.
 * - **Activity in each shape the column rule reads** (the plan on AFK-572):
 *   closed (Done), resting on a clock for blocked (Blocked), resting on a
 *   clock for proving (Proving), waiting on an ask (Needs you), waiting
 *   on a plain todo (Blocked), a send-back disputed with a role (Blocked,
 *   AFK-1747), and parked with nothing to wake it (Needs you). The Done and
 *   Proving cards' Verify passed on its second round (the Done card's rounds
 *   are AFK-1748's), so their journeys read Verified. Building, and Verifying, are columns only a live session or a
 *   queued Verify puts a card in, and a queued round would start a real
 *   Verify at every boot. Each carries an ended Do session
 *   whose transcript names its model, with no `cli_session_id`, so no sweep
 *   can resume a conversation that never happened.
 * - **Held guardrail changes** (AFK-1004): the Security lead on, with an
 *   accepted Security standard, the hold on, and a `.afk/guardrails.yaml` in
 *   the fixture repo naming `fence/**`, so a landing that changes a file
 *   under `fence/` waits for the Security lead's verdict (AFK-2863) and one
 *   that doesn't lands as ever.
 * - **Delivery targets** (AFK-636): `stg` and `prd`, rolled out by afk into
 *   namespaces of their own from branches of the fixture repo, with images
 *   copied by digest into `delivered/` on Zot as their registry, config from
 *   files by hash, and a migrations command; and `infra`, on the in-memory
 *   stand-in for Terraform Cloud. The policy's ops-schedule lets a Do deliver
 *   to stg and infra on its own and reserves prd to the user's card.
 * - **A second product, split across two repos** (AFK-1080): `split-app`
 *   builds the image, `split-deploy` holds the manifests and the values
 *   naming the app's commit, and its `stg` target takes its image from the
 *   one and its pointer from the other. split-deploy's `infra/door.env`
 *   holds fake installation detail and split-app's `.afk/published` one value
 *   of it, so a drive marking split-app public meets its guard (AFK-1197).
 * - **A declared tool** (AFK-991): `backup` on prd, the ops manager's
 *   alone, as a production action became, exec'd into prd's deployed `web`
 *   on afk's own access to the tier's cluster. A Do proving a declaration
 *   proposes its own on stg, through the user's card.
 * - **afk's own tools** (AFK-1001), one of each, declared as the card would:
 *   Terraform plan and apply and a DNS check on infra (stand-in nameservers
 *   on loopback, from `stub-dns/zones.json`), a restart, a query and a
 *   restore drill on the small Postgres beside web (into
 *   `dev-<port>-fixture-drill`), App Store Connect and Graph tokens (a key
 *   and a certificate of the tier's own, the latter against the stub
 *   sign-in), and the two prunes.
 * - **An empty deck** nobody prepared, so the product manager page shows
 *   its Kick-off card with *Prepare the kick-off* (AFK-1955), and Start
 *   has a deck to open.
 * - **The machine as a cell** with a ceiling of 1 (AFK-1188).
 * - **A Roadmap row to unfold in each state** (AFK-1509): a placed epic whose
 *   todos rest, wait, were stopped, are queued, wait on a day or a need, and
 *   are done; its queued ones are unchecked, so nothing starts them.
 * - **The real board's size** (AFK-1744) on the afk stand-in: `REAL`'s
 *   counts (src/lib/real-board.ts, AFK-2035), as the route budgets' own
 *   units, 150 of them, each shape stopping at `SEEDED`, REAL less the
 *   larger of 5% and 20 (AFK-2159, so a proof's own todos and cards raise no
 *   board-size row): about 340 Activity cards, Inbox items with each kind of
 *   item at the real board's size, an epic of 180 members each filed by a
 *   session of its own, a todo 40 need; then todos in bulk with real-length
 *   bodies until the stand-in holds 8,360 closed and 902 open, 3,450 needs in
 *   short chains (the real board's deepest was 15), 150 epics and 550
 *   explorations; and open todos on a neighbour product until the board holds
 *   SEEDED's 1,520. Its units carry the real board's week of spend (AFK-3082):
 *   about 33,000 rows over the seven days before the seed, on the stand-in's
 *   Dos, Verifies, roles and explorations, with stamps and shares, so a
 *   statement through the spend seam costs here what it costs there.
 *   It holds the hub's order too (AFK-8490): 20 placed rows and 251 of 317
 *   todos in upkeep's order startable, 29 Activity cards on an install wait,
 *   26 landings landed on them and 14 days of the lander's record, so the
 *   schedule projects what the hub's does, held by a weekly spend ceiling of
 *   $0 that the sweep starts and revives nothing under.
 *   Beside them its
 *   seven chains over 900 commits (AFK-1672) and Other's two health URLs that
 *   answer nothing, so a Do's proof here is a proof at size. Under three minutes
 *   to seed; `AFK_TIER_SCALE=small` keeps the shapes at a few rows each, as
 *   the suite's seed test runs it.
 * - **Code health's records** (AFK-11279) over six weeks: landings with their
 *   `code-health` runs, Verify asks and daily readings of main, on two demo
 *   products (Acme Storefront, which has adopted Code health, and Globex
 *   Billing, which hasn't), on Globex Portal, whose main moved and whose
 *   newest reading failed, on the afk stand-in's repos, and at the real board's week on its
 *   neighbour, so Metrics' Code health section draws each of its states.
 * - **Spend readings** over the last few days, so Spend renders.
 * - **The Claude accounts added on the board it drops** (AFK-1054), written
 *   back as they were, rows only, so a reseed strands no key.
 * - **With `AFK_TIER_SCRIPTED=1`, every session on a scripted account**
 *   (AFK-1369): All clients' pool holds one alone, so a pinned copy of afk
 *   (AFK-1851, which alone sets it) calls no model and spends nothing. The
 *   shared tier and a rehearsal tier started by hand keep their accounts.
 *
 * Nothing it writes carries a `creator_session_id`, which is what keeps the
 * work review sweep from waking anyone over the closed todos.
 */
// From its slice: tsx loads src/lib as CommonJS, where a static import from
// an .mts sees only what a module declares, never what `export *` passes on.
import { BY_PLATFORM } from "../src/lib/domain/todos";
import { servesStandIn } from "../src/lib/click-op-device";
import { STAND_IN_API_KEY_SHAPE } from "../src/lib/click-op-platforms";
import { relationshipRoles } from "../src/lib/domain/relationships";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import path from "node:path";
import type { VerifyFinding } from "../src/lib/domain/chrome-status";
import type { ChangeItem } from "../src/lib/domain/declared-tools";
import type { Todo } from "../src/lib/domain/todos";
import type { HealthPlan } from "../src/lib/hub-seed-code-health";
import { largeArchitecture } from "../src/lib/hub-seed-large-architecture";

const home = process.env.AFK_HOME;
const dbPath = process.env.HARNESS_DB;
if (!home || !dbPath) {
  console.error("seed-tier: AFK_HOME and HARNESS_DB must both name the tier's own");
  process.exit(2);
}
const realHome = path.join(homedir(), ".afk");
// The tier is a schema of its own (AFK-654) in a database that is not the
// real board's: `afk` is the board's.
const pgliteDir = dbPath.startsWith("pglite:") && dbPath !== "pglite:" ? dbPath.slice("pglite:".length) : null;
if (!pgliteDir && !/^postgres(ql)?:\/\//.test(dbPath)) {
  console.error(`seed-tier: HARNESS_DB is a postgres:// URL naming the tier's schema, or pglite:<dir>, not ${dbPath}`);
  process.exit(2);
}
const url = pgliteDir ? null : new URL(dbPath);
const schema = url ? (url.searchParams.get("search_path") ?? "public") : "afk";
const shown = url ? `${url.host}${url.pathname} schema ${schema}` : dbPath;
if (path.resolve(home) === realHome || url?.pathname === "/afk") {
  console.error(`seed-tier: refusing to wipe ${home} / ${shown} — that is the real board`);
  process.exit(2);
}

// A tier on another port never seeds into the shared tier's home (AFK-2838):
// its wipe would take the workspaces and remote :2351 serves, and the stamp
// below can't tell, since both would name the same home.
/** Where a home is, symlinks resolved, so one directory reads alike however it is named. */
const where = (dir: string) => (existsSync(dir) ? realpathSync(dir) : path.resolve(dir));
const port = process.env.AFK_TIER_PORT || /^tier_(\d+)$/.exec(schema)?.[1];
if (port && port !== "2351" && where(home) === where(path.join(homedir(), ".afk-tier"))) {
  console.error(
    `seed-tier: refusing to seed the tier on ${port} into ${home}, the integration tier's home: ` +
      "set AFK_TIER_HOME to a folder under your session's scratchpad",
  );
  process.exit(2);
}

// The password, where the URL names none, is the 0600 file AFK_PG_PASSWORD_FILE names
// (AFK-1343), as the server reads it (store/driver.ts).
const pgPass = process.env.AFK_PG_PASSWORD_FILE
  ? { pass: readFileSync(process.env.AFK_PG_PASSWORD_FILE, "utf8").trim() }
  : {};

if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
  console.error(`seed-tier: ${schema} is not a schema name the tier makes`);
  process.exit(2);
}

/** Statements on the tier's database, outside its store: schema-qualified, so either connection reads them alike. */
type Raw = { query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>; exec: (script: string) => Promise<void> };
async function raw<T>(fn: (db: Raw) => Promise<T>): Promise<T> {
  if (pgliteDir) {
    const { pgliteDriver } = await import("../src/lib/store/driver");
    const d = await pgliteDriver(pgliteDir);
    try {
      return await fn({ query: async (text, params = []) => (await d.query(text, params)).rows, exec: (script) => d.exec(script) });
    } finally {
      await d.close();
    }
  }
  const { default: postgres } = await import("postgres");
  // TLS as the store connects (AFK-1063): a hub's afk-pg refuses a plain connection.
  const { pgTls } = await import("../src/lib/store/driver.ts");
  const ssl = pgTls();
  const sql = postgres(dbPath!, { ...pgPass, ...(ssl ? { ssl } : {}), max: 1, onnotice: () => {} });
  try {
    return await fn({
      query: async (text, params = []) => [...(await sql.unsafe(text, params as never[]))],
      exec: async (script) => {
        await sql.unsafe(script).simple();
      },
    });
  } finally {
    await sql.end();
  }
}

// Whether to keep the board (AFK-905): read the last finished seed's stamp
// raw, before anything opens the store and migrates what it finds.
const SEED_KEY = "tier_seed";
const KEEP_FOR_MS = 7 * 24 * 60 * 60 * 1000;
// The seed and the real board it seeds to (AFK-2035): a change to either reseeds.
const fingerprint = createHash("sha256")
  .update(readFileSync(new URL(import.meta.url)))
  .update(readFileSync(new URL("../src/lib/real-board.ts", import.meta.url)))
  .update(readFileSync(new URL("../src/lib/fixtures/playwright-flaky-steps.json", import.meta.url)))
  .digest("hex");
async function lastSeed(): Promise<{ fingerprint?: string; at?: string; home?: string } | null> {
  let value: string | undefined;
  try {
    const rows = await raw((db) => db.query(`SELECT value FROM ${schema}.settings WHERE key = $1`, [SEED_KEY]));
    value = rows[0]?.value as string | undefined;
    return value ? JSON.parse(value) : null;
  } catch {
    // No settings table yet, or a stamp that does not parse: not a finished seed.
    return null;
  }
}
const last = await lastSeed();
// A board another tier's home seeded is that tier's while its home is there
// (AFK-2838): the schema is named by its port alone, so a new home on a port
// another session used would wipe its board without telling it. Whatever
// else would reseed, only AFK_TIER_RESEED=1 takes it over. A stamp naming no
// home, from before this, or one whose home is gone, seeds as ever.
if (last?.home && last.home !== where(home) && existsSync(last.home) && process.env.AFK_TIER_RESEED !== "1") {
  console.error(
    `seed-tier: refusing to seed ${shown}: the tier whose home is ${last.home} seeded it, and that home still exists. ` +
      "Pick a port with no tier_<port> schema, or set AFK_TIER_RESEED=1 to wipe that tier's board",
  );
  process.exit(3);
}
const age = last?.at ? Date.now() - Date.parse(last.at) : NaN;
const reseedBecause =
  process.env.AFK_TIER_RESEED === "1" ? "AFK_TIER_RESEED=1"
  : !last ? "it holds no finished seed"
  : last.fingerprint !== fingerprint ? "scripts/seed-tier.mts or src/lib/real-board.ts has changed since"
  : !(age >= 0 && age < KEEP_FOR_MS) ? `it was seeded at ${last.at}, a week ago or more`
  : !existsSync(path.join(home, "products")) ? "its products' workspaces are gone"
  : null;
if (!reseedBecause) {
  console.log(`seed-tier: keeping the board in ${shown}, seeded at ${last!.at} by this same seed (AFK_TIER_RESEED=1 wipes it)`);
  process.exit(0);
}
console.log(`seed-tier: seeding ${shown} afresh: ${reseedBecause}`);

// The Claude accounts added on the board it drops (AFK-1054). Their keys
// are files no session may read or delete (in ~/.afk/accounts before this,
// under the tier's own home since), so a row the wipe took left its key
// stranded, still valid at its provider. Every row but the default is read
// here, raw, and written back once the seed is done. Rows only: no key file
// is opened, and the log says how many, never a path. The seed's own
// spare account (AFK-2814) is made afresh, so it isn't one of them, and nor
// is a copy's scripted account (AFK_TIER_SCRIPTED), its account by command (AFK-7507) or its Kiro stand-in (AFK-6741), whose token path a
// carried row would already hold when the seed makes it again (AFK-4880).
const SEEDED_ACCOUNT_TOKEN = path.join(home, "seeded-accounts", "spare-subscription.token");
const COPY_SCRIPTED_TOKEN = path.join(home, "accounts", "copy-scripted.token");
const KIRO_STANDIN_TOKEN = path.join(home, "accounts", "kiro-stand-in.token");
const COPY_BY_COMMAND_TOKEN = path.join(home, "accounts", "copy-scripted-by-command.token");
const KIRO_SIGN_IN_TOKEN = path.join(home, "accounts", "kiro-sign-in-stand-in.token");
const KIRO_ENDED_TOKEN = path.join(home, "accounts", "kiro-sign-in-ended.token");
type AccountRow = Record<string, unknown>;
async function addedAccounts(): Promise<AccountRow[]> {
  try {
    return await raw((db) => db.query(`SELECT * FROM ${schema}.accounts WHERE id <> 'default' AND token_path NOT IN ($1, $2, $3, $4, $5, $6)`, [SEEDED_ACCOUNT_TOKEN, COPY_SCRIPTED_TOKEN, KIRO_STANDIN_TOKEN, COPY_BY_COMMAND_TOKEN, KIRO_SIGN_IN_TOKEN, KIRO_ENDED_TOKEN]));
  } catch {
    // No accounts table yet: nothing was added.
  }
  return [];
}
const carried = await addedAccounts();

// The credentials pasted on the board it drops (AFK-946): on OpenBao their
// copies sit under the tier's own working/<scope>/, and nothing else points
// at them once their rows are gone, so the whole scope goes with the board.
// So do the delivery copies the ops manager's tools made for its clients,
// under delivery/<scope>/clients/ (AFK-1012).
// Only the scope of this port's tier, from the openbao.json in this tier's
// own AFK_HOME: a rehearsal on another port, or a test
// that inherited the tier's environment, would otherwise clear the shared
// tier's.
// A failure says so and seeds anyway; the next reseed clears the whole scope,
// so what this one left goes then. Counts only, never a path or a value.
if (process.env.AFK_OPENBAO) {
  const { clearDeliveryScope, clearWorkingScope, openBaoConfig, OpenBaoError } = await import("../src/lib/openbao");
  const config = openBaoConfig();
  const port = process.env.AFK_TIER_PORT;
  if (!config) {
    console.log("seed-tier: AFK_OPENBAO names no openbao.json; nothing to clear in OpenBao");
  } else if (path.resolve(process.env.AFK_OPENBAO) !== path.resolve(home, "openbao.json")) {
    console.log("seed-tier: not clearing OpenBao: AFK_OPENBAO is not this tier's own openbao.json");
  } else if (!port || config.scope !== `dev-${port}`) {
    console.log(`seed-tier: not clearing OpenBao: its scope is ${config.scope}, not this tier's (dev-${port ?? "?"})`);
  } else {
    const clears: [string, typeof clearWorkingScope][] = [
      [`working/${config.scope}/`, clearWorkingScope],
      [`delivery/${config.scope}/clients/`, clearDeliveryScope],
    ];
    for (const [where, clear] of clears) {
      try {
        const removed = await clear(config, port);
        console.log(`seed-tier: cleared ${removed} credential cop${removed === 1 ? "y" : "ies"} under ${where} in OpenBao`);
      } catch (e) {
        const why = e instanceof OpenBaoError ? (e.status === null ? "unreachable or sealed" : `refused (${e.status})`) : "failed";
        // A tier's OpenBao whose server policy predates AFK-1012's delete
        // cannot list delivery/ at all, and nothing is there.
        const policy = why === "refused (403)" && clear === clearDeliveryScope ? ", as OpenBao's policy predates the tier's delete there" : "";
        console.log(`✗ seed-tier: clearing ${where} in OpenBao ${why}${policy}; the next reseed clears it`);
      }
    }
  }
}

// The wipe: the tier's database and what its products made on disk, never
// the directory itself, so a mistyped AFK_HOME costs at most those names.
// The schema is made with seed-tier's mark on it, in one transaction, so hub-seed
// reads a seed that dies before the stamp as begun and seeds it again (AFK-4880).
const { wipeAndMarkSql } = await import("../src/lib/hub-seed-keep");
await raw((db) => db.exec(wipeAndMarkSql(schema)));
for (const dir of ["products", "clips"]) rmSync(path.join(home, dir), { recursive: true, force: true });
// What was made from the last seed's repos: afk's remote's bare repos and the
// image builds' and deploys' clones of them. The fixture repo is made afresh
// below with new commits, and a clone that outlives it fails its next
// checkout ("unable to read tree"). The builds' docker config stays.
rmSync(path.join(home, "git"), { recursive: true, force: true });
for (const dir of ["clones", "environments", "deliveries"]) rmSync(path.join(home, "images", dir), { recursive: true, force: true });
mkdirSync(home, { recursive: true });

// After the env is checked: repo-path.ts reads AFK_HOME as it loads.
const { openConnection, storeOver } = await import("../src/lib/store");
const { verifyTitle } = await import("../src/lib/domain/chrome-status");
const { OPS_POLICY_TITLE, SECURITY_STANDARD_TITLE, WORKING_AGREEMENT_TITLE } = await import("../src/lib/domain/sessions");
const { BY_HUMAN } = await import("../src/lib/domain/todos");

// Its connection too, for the few rows only back-dating makes (AFK-2905).
const connection = openConnection(dbPath);
const store = storeOver(connection);
const day = 24 * 60 * 60 * 1000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const dateIn = (days: number) => at(days * day).slice(0, 10);

const product = await store.createProduct("Fixture", {
  ask: "A small product the integration tier serves, so a Do can drive afk's screens and roles against known data.",
  todoPrefix: "FIX",
});
await store.setProductRole(product.id, "product_manager", true);
await store.setProductRole(product.id, "ops_manager", true);
// The machine as a cell, with room for one Do (AFK-1188).
await store.ensureLocalCell(hostname().split(".")[0] || "This Mac", 1);

const repo = await store.createProductRepo(product.id, "fixture");
await store.updateProductRepo(product.id, "fixture", { lander: true });
const repoPath = (await store.getProduct(product.id))!.repos.find((r) => r.id === repo.id)!.localPath;
mkdirSync(path.join(repoPath, ".afk"), { recursive: true });
writeFileSync(path.join(repoPath, "README.md"), "# Fixture\n\nThe integration tier's fixture repo. Nothing here is real.\n");
writeFileSync(
  path.join(repoPath, ".afk", "checks.yaml"),
  [
    "# The lander's checks (AFK-648): one quick one, so a landing here runs a check.",
    "image: alpine:3",
    "checks:",
    "  readme:",
    "    run: test -s README.md",
    "    timeout: 2m",
    "",
  ].join("\n"),
);
// Its environments (AFK-637): one small web image, deployed by plain manifests
// into the tier's own namespaces, so a landing here deploys integration, at
// http://integration.dev-<port>-fixture.localhost:2380. It declares no demo,
// which retired with AFK-1869.
// On a hub's fixture board (AFK-814) they run in the cell that serves the
// fixture's client, at https://<env>-fixture.<cell>.afk.dev-squad.com, behind
// the cell's Gateway, so the route is Gateway API's there and an Ingress on
// the M5, each the form its place reads.
const onHubBoard = process.env.AFK_HUB === "1";
const webRoute = onHubBoard
  ? [
      "apiVersion: gateway.networking.k8s.io/v1",
      "kind: HTTPRoute",
      "metadata: { name: web }",
      "spec:",
      "  parentRefs: [{ name: \"${gateway.name}\", namespace: \"${gateway.namespace}\" }]",
      "  hostnames: [\"${host}\"]",
      "  rules: [{ backendRefs: [{ name: web, port: 80 }] }]",
    ]
  : [
      "apiVersion: networking.k8s.io/v1",
      "kind: Ingress",
      "metadata: { name: web }",
      "spec:",
      "  ingressClassName: nginx",
      "  rules:",
      "    - host: ${host}",
      "      http: { paths: [{ path: /, pathType: Prefix, backend: { service: { name: web, port: { number: 80 } } } }] }",
    ];
writeFileSync(
  path.join(repoPath, ".afk", "environment.yaml"),
  [
    "# The fixture's environments (AFK-637): one page that names the commit it was built from.",
    "images:",
    "  web:",
    "    args: { COMMIT_SHA: \"${sha}\" }",
    "manifests: deploy/",
    "health: /",
    "",
  ].join("\n"),
);
writeFileSync(
  path.join(repoPath, "Dockerfile"),
  [
    "FROM busybox:1.37",
    "ARG COMMIT_SHA=unknown",
    "COPY site/ /www/",
    "RUN sed -i \"s/__COMMIT__/$COMMIT_SHA/\" /www/index.html",
    "USER 65534",
    "EXPOSE 8080",
    "CMD [\"httpd\", \"-f\", \"-p\", \"8080\", \"-h\", \"/www\"]",
    "",
  ].join("\n"),
);
mkdirSync(path.join(repoPath, "site"), { recursive: true });
writeFileSync(
  path.join(repoPath, "site", "index.html"),
  "<!doctype html><title>Fixture</title><h1>Fixture</h1><p>Built from <code>__COMMIT__</code>.</p>\n",
);
mkdirSync(path.join(repoPath, "deploy"), { recursive: true });
writeFileSync(
  path.join(repoPath, "deploy", "web.yaml"),
  [
    "apiVersion: apps/v1",
    "kind: Deployment",
    "metadata: { name: web, labels: { app.kubernetes.io/name: web } }",
    "spec:",
    "  replicas: 1",
    "  selector: { matchLabels: { app: web } }",
    "  template:",
    "    metadata: { labels: { app: web } }",
    "    spec:",
    "      containers:",
    "        - name: web",
    "          image: ${image.web}",
    "          ports: [{ containerPort: 8080 }]",
    "          readinessProbe: { httpGet: { path: /, port: 8080 }, periodSeconds: 2 }",
    "          resources: { requests: { cpu: 5m, memory: 8Mi }, limits: { memory: 32Mi } }",
    "---",
    "apiVersion: v1",
    "kind: Service",
    "metadata: { name: web }",
    "spec: { selector: { app: web }, ports: [{ port: 80, targetPort: 8080 }] }",
    "---",
    ...webRoute,
    "",
  ].join("\n"),
);
// A small Postgres beside web (AFK-1001's db-query and restore drill), with
// a table to read, a read-only role, and the URL a restore drill reads its
// backup from as a Secret. Its passwords are the tier's stand-ins, for a
// database that serves no one.
writeFileSync(
  path.join(repoPath, "deploy", "db.yaml"),
  [
    "apiVersion: v1",
    "kind: ConfigMap",
    "metadata: { name: db-init }",
    "data:",
    "  init.sql: |",
    "    CREATE TABLE greeting (id integer PRIMARY KEY, text text NOT NULL, visitors integer NOT NULL);",
    "    INSERT INTO greeting VALUES (1, 'hello', 3), (2, 'bonjour', 5), (3, 'hola', 8);",
    "    CREATE ROLE reader LOGIN PASSWORD 'fixture-reader';",
    "    GRANT SELECT ON greeting TO reader;",
    "---",
    "apiVersion: v1",
    "kind: Secret",
    "metadata: { name: db-backup }",
    "stringData: { url: \"postgres://reader:fixture-reader@db.${namespace}.svc:5432/fixture\" }",
    "---",
    "apiVersion: apps/v1",
    "kind: Deployment",
    "metadata: { name: db, labels: { app.kubernetes.io/name: db } }",
    "spec:",
    "  replicas: 1",
    "  selector: { matchLabels: { app: db } }",
    "  template:",
    "    metadata: { labels: { app: db } }",
    "    spec:",
    "      containers:",
    "        - name: db",
    "          image: postgres:17-alpine",
    "          env: [{ name: POSTGRES_DB, value: fixture }, { name: POSTGRES_PASSWORD, value: fixture-owner }]",
    "          ports: [{ containerPort: 5432 }]",
    "          readinessProbe: { exec: { command: [pg_isready, -U, postgres] }, periodSeconds: 2 }",
    "          resources: { requests: { cpu: 10m, memory: 32Mi }, limits: { memory: 128Mi } }",
    "          volumeMounts: [{ name: init, mountPath: /docker-entrypoint-initdb.d }]",
    "      volumes: [{ name: init, configMap: { name: db-init } }]",
    "---",
    "apiVersion: v1",
    "kind: Service",
    "metadata: { name: db }",
    "spec: { selector: { app: db }, ports: [{ port: 5432, targetPort: 5432 }] }",
    "",
  ].join("\n"),
);
// What its delivery targets read (AFK-636): a migrations command in the usual
// shape (each .sql file added since the deployed commit, a DROP marked
// destructive), one migration, and Terraform for the stub Terraform Cloud.
mkdirSync(path.join(repoPath, "migrations"), { recursive: true });
writeFileSync(path.join(repoPath, "migrations", "0001_init.sql"), "CREATE TABLE greeting (id integer PRIMARY KEY, text text NOT NULL);\n");
mkdirSync(path.join(repoPath, "tools"), { recursive: true });
writeFileSync(
  path.join(repoPath, "tools", "migrations.sh"),
  [
    "#!/bin/sh",
    "# The migrations a delivery from $1 (empty: nothing deployed yet) to $2 would run, as JSON.",
    "set -eu",
    "if [ -n \"$1\" ]; then files=$(git diff --name-only --diff-filter=A \"$1\" \"$2\" -- migrations); else files=$(git ls-tree --name-only \"$2\" migrations/); fi",
    "printf '['; sep=''",
    "for f in $files; do",
    "  id=$(basename \"$f\" .sql); body=$(git show \"$2:$f\" | tr '\\n' ' ' | sed 's/\"/\\\\\"/g')",
    "  if git show \"$2:$f\" | grep -qiE 'drop|rename'; then d=true; else d=false; fi",
    "  printf '%s{\"id\":\"%s\",\"destructive\":%s,\"statements\":[\"%s\"]}' \"$sep\" \"$id\" \"$d\" \"$body\"; sep=','",
    "done",
    "printf ']\\n'",
    "",
  ].join("\n"),
  { mode: 0o755 },
);
mkdirSync(path.join(repoPath, "infra"), { recursive: true });
// The fixture's DNS in code (AFK-1001's dns-check): a Route 53 zone and its
// records, as a client's infrastructure repo keeps its own. The stub's "Terraform" keeps each
// `key = value` line, so the zone's nameservers are written here rather
// than computed; the stand-in nameservers below serve exactly this.
writeFileSync(
  path.join(repoPath, "infra", "main.tf"),
  [
    'resource "fixture_bucket" "assets" {',
    '  name = "fixture-assets"',
    "}",
    'resource "aws_route53_zone" "fixture" {',
    '  name = "fixture.test"',
    '  zone_id = "Z0FIXTURE"',
    '  name_servers = ["ns1.fixture.test", "ns2.fixture.test"]',
    "}",
    'resource "aws_route53_record" "spf" {',
    '  zone_id = "Z0FIXTURE"',
    '  name = "fixture.test"',
    '  type = "TXT"',
    '  records = ["v=spf1 -all"]',
    "}",
    'resource "aws_route53_record" "mx" {',
    '  zone_id = "Z0FIXTURE"',
    '  name = "fixture.test"',
    '  type = "MX"',
    '  records = ["0 ."]',
    "}",
    'resource "aws_route53_record" "www" {',
    '  zone_id = "Z0FIXTURE"',
    '  name = "www.fixture.test"',
    '  type = "A"',
    '  records = ["127.0.0.1"]',
    "}",
    "",
  ].join("\n"),
);
// Its toolchain (AFK-1070): a devcontainer.json a hub's cell builds the
// fixture's sessions' image from, with one Feature, and one Compose service,
// a Redis reached as `cache`, whose config is a read-only file from the repo.
// A Do proves it with `cat /etc/afk-fixture-toolchain` and `redis-cli -h cache ping`.
mkdirSync(path.join(repoPath, ".devcontainer"), { recursive: true });
writeFileSync(
  path.join(repoPath, ".devcontainer", "devcontainer.json"),
  [
    "// The fixture's toolchain (AFK-1070): built in its client's cell, with Redis beside a Do.",
    "{",
    '  "name": "fixture",',
    '  "dockerComposeFile": ["compose.yml"],',
    '  "service": "workspace",',
    '  "runServices": ["workspace", "cache"],',
    '  "workspaceFolder": "/workspaces/fixture",',
    '  "features": { "ghcr.io/devcontainers/features/github-cli:1": {} },',
    '  "remoteUser": "fixture",',
    '  "postCreateCommand": "date -u > $HOME/.fixture-created"',
    "}",
    "",
  ].join("\n"),
);
writeFileSync(
  path.join(repoPath, ".devcontainer", "Dockerfile"),
  [
    "FROM debian:bookworm-slim",
    "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git redis-tools && rm -rf /var/lib/apt/lists/*",
    "RUN useradd -m -u 1000 -s /bin/bash fixture && echo 'the fixture toolchain' > /etc/afk-fixture-toolchain",
    "",
  ].join("\n"),
);
writeFileSync(
  path.join(repoPath, ".devcontainer", "compose.yml"),
  [
    "services:",
    "  workspace:",
    "    build: { context: ., dockerfile: Dockerfile }",
    "    command: sleep infinity",
    "  cache:",
    "    image: redis:7-alpine",
    '    command: ["redis-server", "/usr/local/etc/redis/redis.conf"]',
    '    volumes: ["./redis.conf:/usr/local/etc/redis/redis.conf:ro"]',
    "    healthcheck:",
    '      test: ["CMD", "redis-cli", "ping"]',
    "      interval: 2s",
    "      timeout: 3s",
    "      retries: 30",
    "    mem_limit: 128m",
    "",
  ].join("\n"),
);
writeFileSync(path.join(repoPath, ".devcontainer", "redis.conf"), "port 6379\nmaxmemory 64mb\n");
await store.updateProductRepo(product.id, "fixture", { toolchain: true });
const git = (...args: string[]) =>
  execFileSync("git", ["-C", repoPath, ...args], {
    cwd: tmpdir(),
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_NAME: "afk tier", GIT_AUTHOR_EMAIL: "tier@afk.invalid", GIT_COMMITTER_NAME: "afk tier", GIT_COMMITTER_EMAIL: "tier@afk.invalid" },
  });
// A chart nothing deploys (AFK-2425), so the shape reading of Fixture lists
// one beside its Dockerfile, its Compose services and its manifests' workloads.
mkdirSync(path.join(repoPath, "charts", "web", "templates"), { recursive: true });
writeFileSync(path.join(repoPath, "charts", "web", "Chart.yaml"), "apiVersion: v2\nname: web\ndescription: The fixture's one page, as a chart. Nothing deploys it.\nversion: 0.1.0\n");
writeFileSync(
  path.join(repoPath, "charts", "web", "templates", "deployment.yaml"),
  "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}-web\nspec:\n  selector: { matchLabels: { app: web } }\n  template:\n    metadata: { labels: { app: web } }\n    spec: { containers: [{ name: web, image: \"{{ .Values.image }}\" }] }\n",
);
git("init", "-q", "-b", "main");
// Held guardrail changes (AFK-1004): the fixture's own fence, which its
// manifest names, so a Do here that changes `fence/` waits for the Security
// lead's verdict under Fixture's standard (AFK-2863), and one that doesn't
// lands as ever. The standard accepts a host added to `allowed.txt`, keeps
// `limits.txt` as a limit, and names `rules.txt` in no rule.
mkdirSync(path.join(repoPath, "fence"), { recursive: true });
writeFileSync(path.join(repoPath, "fence", "rules.txt"), "Sessions may not write outside the fixture repo.\n");
writeFileSync(path.join(repoPath, "fence", "allowed.txt"), "registry.npmjs.org\n");
writeFileSync(path.join(repoPath, "fence", "limits.txt"), "Only the fixture's own sessions act on the fixture.\n");
writeFileSync(
  path.join(repoPath, ".afk", "guardrails.yaml"),
  "# The fixture's guardrail files (AFK-1004): a landing that changes one is held.\npaths:\n  - fence/**\n",
);
git("add", "README.md", ".afk/checks.yaml", ".afk/environment.yaml", ".afk/guardrails.yaml", "fence", "Dockerfile", "site", "deploy", "migrations", "tools", "infra", ".devcontainer", "charts");
git("commit", "-q", "-m", "Fixture");

// A second repo, `gates` (AFK-910): the checks format's harder shapes, as
// a client product's back-office and till UI gates need them, on a weekly
// schedule so no landing here pays for them. The lander runs each once
// about a minute after the tier starts, since none has run yet on the new
// board. `ui` runs in an image built from main's tree, with a service built
// from the repo (its own command, a file mounted, a second name) and the
// fixture repo mounted at /repos/fixture. `sim` is a simulator test on the
// Mac service: Postgres and that same built server run on afk's side, and
// the Mac's agent forwards them onto its loopback. It needs a Mac in the
// tier's pool (*The Mac service*, a scratch agent): without one it errors,
// saying no Mac could take it.
const gates = await store.createProductRepo(product.id, "gates");
await store.updateProductRepo(product.id, "gates", { lander: true });
const gatesPath = (await store.getProduct(product.id))!.repos.find((r) => r.id === gates.id)!.localPath;
/** A stand-in Terraform root (AFK-10226): one terraform_data per name, its pinned list naming the first alone, signed in at the stand-in unless `credential` names another sign-in. */
function standInRoot(name: string, resources: string[], credential: Record<string, unknown> = { provider: "Stand-in" }): Record<string, string> {
  const dir = `terraform/${name}`;
  return {
    [`${dir}/main.tf`]: [
      `# ${name}: a stand-in root a delivery of the target ${name} runs by click op (AFK-10226).`,
      ...resources.map((r) => `resource "terraform_data" "${r}" {\n  input = "${r}"\n}`),
      "",
    ].join("\n"),
    [`${dir}/expected-changes`]: `# The one change a plan of ${name} may make.\ncreate terraform_data.${resources[0]}\n`,
    [`${dir}/job/spec.json`]: `${JSON.stringify({ credential: { kind: "device-code", account: "fixture-admin", ...credential } })}\n`,
  };
}
const gatesFiles: Record<string, string> = {
  // A device-code click op's run executes this (AFK-10223): signed in on the copy's stand-in, it turns nightly builds on with its own token.
  "click-ops/nightly.sh": [
    "#!/bin/sh",
    "set -eu",
    "token=$(node /afk-run/stand-in.mjs token)",
    // What it prints shows on the click op as the run's output (AFK-10227).
    "echo \"Turning nightly builds on for $(node /afk-run/stand-in.mjs account) on the stand-in...\"",
    "AFK_TOKEN=\"$token\" node -e 'fetch(process.env.AFK_STAND_IN + \"/stand-in/nightly\", { method: \"POST\", headers: { authorization: \"Bearer \" + process.env.AFK_TOKEN, \"content-type\": \"application/json\" }, body: JSON.stringify({ on: true }) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))'",
    "echo \"Nightly builds are on.\"",
    "",
  ].join("\n"),
  // Two stand-in roots a delivery runs by click op (AFK-10226): each signs in by device code at the copy's stand-in
  // identity provider, and makes Terraform's built-in terraform_data alone, so its run fetches nothing. Its state is
  // the run's own, so every run plans the same creates. The second makes a change its pinned list lacks, so its run stops.
  ...standInRoot("stand-in-match", ["setting"]),
  ...standInRoot("stand-in-extra", ["setting", "unpinned"]),
  // Two AWS roots (AFK-12271): one naming its IAM Identity Center sign-in and a service host, whose delivery evaluates
  // and files a click op naming AWS's hosts, and one naming none, which evaluate refuses. No copy signs in to AWS.
  ...standInRoot("aws-sso", ["setting"], { provider: "AWS", aws: { startUrl: "https://afk-fixture.awsapps.com/start", region: "eu-west-2", accountId: "123456789012", role: "FixtureAdmin" }, hosts: ["iam.amazonaws.com"] }),
  ...standInRoot("aws-no-sign-in", ["setting"], { provider: "AWS" }),
  "README.md": "# Gates\n\nThe integration tier's fixture for AFK-910's checks: images built from the repo, another repo mounted, and services beside a Mac test.\n",
  // A landing check that says which test files it ran (AFK-11886), as afk's `suite` does: the whole line where the
  // change touches package.json, else the selected line, each first and last, so a landing here shows both words.
  "select.sh": [
    "#!/bin/sh",
    "if [ -n \"${AFK_CHANGED_PATHS:-}\" ] && [ -s \"$AFK_CHANGED_PATHS\" ] && ! grep -qx package.json \"$AFK_CHANGED_PATHS\"; then",
    "  line='[afk] selected: 1,050 of 1,988 test files'",
    "else",
    "  line='[afk] whole: 1,988 test files, since package.json (a package)'",
    "fi",
    "echo \"$line\"",
    "sleep 30",
    "echo \"$line\"",
    "",
  ].join("\n"),
  ".afk/checks.yaml": [
    "# AFK-910's shapes, run weekly, and `select`, run on every landing: see scripts/seed-tier.mts.",
    "checks:",
    "  select:",
    "    image: alpine:3",
    "    run: sh select.sh",
    "    timeout: 2m",
    "  ui:",
    "    on: schedule",
    "    every: 7d",
    "    timeout: 10m",
    "    memory: 256m",
    "    build: { context: ci }",
    "    run: >-",
    "      curl -fsS http://site:8080/ | grep -q 'built from the repo' &&",
    "      curl -fsS http://site:8080/extra.txt | grep -q 'mounted from the candidate' &&",
    "      grep -q Fixture /repos/fixture/README.md &&",
    "      echo 'gates: the built service answered, the file was mounted, and the fixture repo read'",
    "    repos: { fixture: main }",
    "    services:",
    "      web:",
    "        build: { context: web }",
    "        command: [httpd, -f, -p, \"8080\", -h, /www]",
    "        files: { /www/extra.txt: web/extra.txt }",
    "        aliases: [site]",
    "        ports: [8080]",
    "        health: wget -qO- http://127.0.0.1:8080/ >/dev/null",
    "        memory: 64m",
    "  sim:",
    "    on: schedule",
    "    every: 7d",
    "    timeout: 30m",
    "    where: mac",
    "    mac: { kind: test, scheme: Reach, destination: 'platform=iOS Simulator,name=iPhone 17e' }",
    "    env: { SERVER_URL: 'http://127.0.0.1:${WEB_PORT}/' }",
    "    services:",
    "      postgres:",
    "        image: postgres:17-alpine",
    "        env: { POSTGRES_HOST_AUTH_METHOD: trust }",
    "        ports: [5432]",
    "        health: pg_isready -U postgres -h 127.0.0.1",
    "        memory: 256m",
    "      web:",
    "        build: { context: web }",
    "        ports: [8080]",
    "        health: wget -qO- http://127.0.0.1:8080/ >/dev/null",
    "        memory: 64m",
    "",
  ].join("\n"),
  "ci/Dockerfile": "FROM alpine:3\nRUN apk add --no-cache curl\n",
  "web/Dockerfile": 'FROM busybox:1.36\nCOPY site/ /www/\nCMD ["httpd", "-f", "-p", "8080", "-h", "/www"]\n',
  "web/site/index.html": "<!doctype html><title>Gates</title><p>built from the repo</p>\n",
  "web/extra.txt": "mounted from the candidate\n",
  // A Swift package xcodebuild tests on a simulator: no project, so the scheme is the package's.
  "Package.swift": [
    "// swift-tools-version:5.9",
    "import PackageDescription",
    "",
    "let package = Package(",
    '  name: "Reach",',
    "  platforms: [.iOS(.v17)],",
    '  products: [.library(name: "Reach", targets: ["Reach"])],',
    '  targets: [.target(name: "Reach"), .testTarget(name: "ReachTests", dependencies: ["Reach"])]',
    ")",
    "",
  ].join("\n"),
  "Sources/Reach/Reach.swift": [
    "#if canImport(Darwin)",
    "import Darwin",
    "#endif",
    "",
    "/// A TCP round trip to 127.0.0.1, as a simulator test reaches a service on its Mac's loopback.",
    "public enum Reach {",
    "  public static func exchange(port: UInt16, send: [UInt8], timeout: Int = 10) throws -> [UInt8] {",
    "    let fd = socket(AF_INET, SOCK_STREAM, 0)",
    "    guard fd >= 0 else { throw Failure(\"socket: \\(errno)\") }",
    "    defer { close(fd) }",
    "    var tv = timeval(tv_sec: timeout, tv_usec: 0)",
    "    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))",
    "    var addr = sockaddr_in()",
    "    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)",
    "    addr.sin_family = sa_family_t(AF_INET)",
    "    addr.sin_port = port.bigEndian",
    '    addr.sin_addr.s_addr = inet_addr("127.0.0.1")',
    "    let connected = withUnsafePointer(to: &addr) {",
    "      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }",
    "    }",
    "    guard connected == 0 else { throw Failure(\"connect to 127.0.0.1:\\(port): \\(errno)\") }",
    "    guard send.withUnsafeBytes({ write(fd, $0.baseAddress, send.count) }) == send.count else { throw Failure(\"write: \\(errno)\") }",
    "    var got: [UInt8] = []",
    "    var buf = [UInt8](repeating: 0, count: 4096)",
    "    while true {",
    "      let n = read(fd, &buf, buf.count)",
    "      if n <= 0 { break }",
    "      got += buf[0..<n]",
    "      if got.count >= 1, send.count == 8 { break }",
    "    }",
    "    return got",
    "  }",
    "",
    "  public struct Failure: Error, CustomStringConvertible {",
    "    public let description: String",
    "    init(_ d: String) { description = d }",
    "  }",
    "}",
    "",
  ].join("\n"),
  "Tests/ReachTests/ReachTests.swift": [
    "import XCTest",
    "@testable import Reach",
    "",
    "/// AFK-910's proof: from a simulator, reach Postgres and a server that run on afk's side.",
    "final class ReachTests: XCTestCase {",
    "  private func port(_ name: String) throws -> UInt16 {",
    "    let env = ProcessInfo.processInfo.environment",
    '    return try XCTUnwrap(env[name].flatMap { UInt16($0) }, "\\(name) is not set: the check\'s forward did not reach the test runner")',
    "  }",
    "",
    "  func testPostgresAnswers() throws {",
    "    // An SSLRequest: Postgres answers N (or S) before anything else.",
    '    let reply = try Reach.exchange(port: try port("POSTGRES_PORT"), send: [0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f])',
    '    XCTAssertTrue(reply.first == UInt8(ascii: "N") || reply.first == UInt8(ascii: "S"), "Postgres said \\(reply)")',
    "  }",
    "",
    "  func testServerAnswers() throws {",
    '    let reply = try Reach.exchange(port: try port("WEB_PORT"), send: Array("GET / HTTP/1.0\\r\\n\\r\\n".utf8))',
    '    XCTAssertTrue(String(decoding: reply, as: UTF8.self).contains("built from the repo"))',
    '    XCTAssertTrue(ProcessInfo.processInfo.environment["SERVER_URL"]?.hasPrefix("http://127.0.0.1:") == true)',
    "  }",
    "}",
    "",
  ].join("\n"),
};
for (const [file, text] of Object.entries(gatesFiles)) {
  mkdirSync(path.dirname(path.join(gatesPath, file)), { recursive: true });
  writeFileSync(path.join(gatesPath, file), text);
}
const gatesGit = (...args: string[]) =>
  execFileSync("git", ["-C", gatesPath, ...args], {
    cwd: tmpdir(),
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_NAME: "afk tier", GIT_AUTHOR_EMAIL: "tier@afk.invalid", GIT_COMMITTER_NAME: "afk tier", GIT_COMMITTER_EMAIL: "tier@afk.invalid" },
  });
gatesGit("init", "-q", "-b", "main");
gatesGit("add", ...Object.keys(gatesFiles));
gatesGit("commit", "-q", "-m", "Gates");
// On afk's remote now, so the lander's schedule finds it at its first tick.
const { bareRepoPath, prepareBare } = await import("../src/lib/git-remote");
await prepareBare(bareRepoPath(product.slug, "gates"), gatesPath);

const policy = await store.createDoc(
  { productId: product.id, roleJob: "ops_manager" },
  OPS_POLICY_TITLE,
  [
    "# Ops policy",
    "",
    "The integration tier's fixture policy. Everything here is local.",
    "",
    "- **Environments.** Its integration environment, in afk's cluster in the tier's own namespace (`dev-<port>-fixture-integration`), built from the `fixture` repo in this tier's own workspace. Nothing here reaches a real product's.",
    "- **Delivered environments** (AFK-636): `stg` and `prd`, namespaces of their own in afk's cluster that afk rolls out from the `stg` and `prd` branches of the fixture repo, with images copied by digest into `delivered/` on Zot as their own registry; `infra`, a workspace on the tier's stand-in for Terraform Cloud; and `argo`, an app on the tier's stand-in for ArgoCD following the `argo` branch, whose token the ops manager mints with the `argocd-token` tool; and `cluster`, a second workspace on the stand-in, the cluster that hosts Fixture chain's stg and prd (AFK-1141), so a delivery to it waits while one of theirs is open. They change only through `deliver`. A delivery to stg or infra goes ahead on its own; one to prd is the user's, on its card, showing the change set.",
    "- **Sessions may** read and write the fixture repo, run its tests, and land on its main through `land`.",
    "- **Sessions may not** push anywhere, add a remote, or touch any path outside this tier's AFK_HOME.",
    "- **Spend.** Real tokens, under this tier's own ceiling of one Do.",
    "",
    "```ops-schedule",
    "deliver: stg by do, ops_manager",
    "deliver: infra by do, ops_manager",
    "deliver: cluster by do, ops_manager",
    "deliver: prd by ops_manager, do, ask",
    "deliver: argo by ops_manager",
    // The stand-in roots a click op delivers (AFK-10226), where this afk serves the stand-ins.
    ...(servesStandIn() ? ["deliver: stand-in-match by do, ops_manager", "deliver: stand-in-extra by do, ops_manager", "deliver: aws-sso by do, ops_manager", "deliver: aws-no-sign-in by do, ops_manager"] : []),
    "```",
  ].join("\n"),
);
await store.setDocAccepted(policy.id, true);

// One of the ops manager's other documents (AFK-1996), opening with a link
// and bold text and running past two lines at 390, with a ref after the
// second: what its folded card renders, and tabs through, on the role's page.
await store.createDoc(
  { productId: product.id, roleJob: "ops_manager" },
  "Fixture runbook",
  [
    `[The Ops policy](doc:${policy.id}) sets what this runbook may do; **nothing here is real**, and every step reaches only the tier's local stand-ins for Fixture's stg, prd, infra and argo. A delivery that fails is rolled back by delivering the version before it, and a restart goes through the restart tool, never by hand. Each step names the todo that wrote it, as FIX-1 does for the first.`,
    "",
    "## Rolling back",
    "",
    "Deliver the version before, to the same target.",
  ].join("\n"),
);

// The Security lead, on with an accepted Security standard, and the hold on
// (AFK-1004): a held fence change wakes it for its verdict (AFK-2863). Its
// *The fence* accepts a host added to `fence/allowed.txt`, keeps
// `fence/limits.txt` as a limit, and names no other file, so each verdict
// can be driven: an approve, a widening and a decline. Its pass is never
// scheduled here, and the monitor finds nothing in the fixture's lockfiles.
await store.setProductRole(product.id, "security_lead", true);
const standard = await store.createDoc(
  { productId: product.id, roleJob: "security_lead" },
  SECURITY_STANDARD_TITLE,
  [
    "# Security standard",
    "",
    "The integration tier's fixture standard. Nothing here is real.",
    "",
    "## Secrets",
    "",
    "- None live in the fixture repo, its logs or its transcripts.",
    "",
    "## The fence",
    "",
    "What the fixture's sessions may do and reach, and which changes to that this standard accepts. It judges every change to a file `.afk/guardrails.yaml` names, by what the change lets someone do.",
    "",
    "### Allowed hosts: `fence/allowed.txt`",
    "",
    "- **A host added or removed is accepted**, where it is named exactly and the fixture's work needs it.",
    "",
    "### Limits",
    "",
    "A limit holds whatever a change says. Lifting or narrowing one is accepted only once this standard is amended to say how far.",
    "",
    "- **Who may act: `fence/limits.txt`.** No change to it is accepted.",
    "- **Anything else under `fence/`** is accepted only where a rule above names its file.",
    "",
    "## Known exceptions",
    "",
    "- None yet.",
  ].join("\n"),
);
await store.setDocAccepted(standard.id, true);
await store.setSetting(`guardrail-hold:${product.id}`, "on");

// An accepted Architecture on Fixture, a change to it waiting in the Inbox and
// a proposal carrying another (AFK-3548), so each place a C4 view is drawn
// full size can be driven. The architect is on, since its page draws the
// Architecture only then, but the tier's clocks start no session (`tierWakeQuiet`)
// and the change waits on a person.
{
  await store.setProductRole(product.id, "architect", true);
  const architecture = await store.createDoc(
    { productId: product.id, roleJob: "architect" },
    "Architecture",
    [
      "# Architecture",
      "",
      "The integration tier's fixture Architecture. Nothing here is real.",
      "",
      "## Context",
      "```mermaid",
      "C4Context",
      '  title Fixture: who uses it and what it talks to',
      '  Person(staff, "Staff", "Take orders at the till")',
      '  Person(guests, "Guests", "Order from their table")',
      '  System(fixture, "Fixture", "Orders, payments and the kitchen")',
      '  System_Ext(payments, "Payments provider", "Takes card payments")',
      '  System_Ext(mail, "Mail service", "Sends receipts")',
      '  Rel(staff, fixture, "Takes orders on", "HTTPS")',
      '  Rel(guests, fixture, "Orders through", "HTTPS")',
      '  Rel(fixture, payments, "Charges cards through", "HTTPS")',
      '  Rel(fixture, mail, "Sends receipts through", "SMTP")',
      "```",
      "",
      "| Alias | Name | What it is | Evidence |",
      "|---|---|---|---|",
      "| staff | Staff | The people at the till | A person: none |",
      "| guests | Guests | People ordering at a table | A person: none |",
      "| fixture | Fixture | This product | `image:app/Dockerfile` |",
      "| payments | Payments provider | Card payments | `egress:payments.example:443` |",
      "| mail | Mail service | Receipts by mail | `egress:mail.example:587` |",
      "",
      "## Containers",
      "```mermaid",
      "C4Container",
      '  title Fixture: what it runs and stores',
      '  Person(staff, "Staff", "Take orders at the till")',
      '  System_Boundary(fx, "Fixture") {',
      '    Container(web, "Web app", "Next.js", "The till and the table pages")',
      '    Container(api, "Order API", "Node 24", "Takes and prices orders")',
      '    Container(worker, "Kitchen worker", "Node 24", "Sends orders to the kitchen")',
      '    ContainerDb(db, "Orders store", "Postgres 18", "Orders, menus and receipts")',
      '    ContainerQueue(queue, "Order queue", "Redis 8", "Orders on their way to the kitchen")',
      "  }",
      '  System_Ext(payments, "Payments provider", "Takes card payments")',
      '  Rel(staff, web, "Takes orders on", "HTTPS")',
      '  Rel(web, api, "Places orders with", "HTTP")',
      '  Rel(api, db, "Reads and writes", "SQL")',
      '  Rel(api, queue, "Queues orders on", "RESP")',
      '  Rel(worker, queue, "Takes orders from", "RESP")',
      '  Rel(api, payments, "Charges cards through", "HTTPS")',
      "```",
      "",
      "| Alias | Name | What it is | Edge | Evidence |",
      "|---|---|---|---|---|",
      "| web | Web app | The till and the table pages | — | `image:app/web/Dockerfile` |",
      "| api | Order API | Takes and prices orders | — | `image:app/api/Dockerfile` |",
      "| worker | Kitchen worker | Sends orders to the kitchen | — | `image:app/worker/Dockerfile` |",
      "| db | Orders store | Orders, menus and receipts | time; seam: `OrderRows`; tests: the suite, against Postgres | `workload:app/deploy/db.yaml#StatefulSet/db` |",
      "| queue | Order queue | Orders on their way to the kitchen | time; seam: `OrderQueue`; tests: the suite, against Redis | `workload:app/deploy/queue.yaml#StatefulSet/queue` |",
      "| payments | Payments provider | Card payments | money; seam: `Charges`; tests: one card in the provider's test mode | `egress:payments.example:443` |",
      "",
      "## Deployment",
      "```mermaid",
      "C4Deployment",
      '  title Fixture: where each part runs',
      '  Deployment_Node(cloud, "A cloud region", "Kubernetes") {',
      '    Deployment_Node(ns, "fixture", "Namespace") {',
      '      Container(web_d, "Web app", "Next.js", "Two replicas")',
      '      Container(api_d, "Order API", "Node 24", "Three replicas")',
      '      Container(worker_d, "Kitchen worker", "Node 24", "One replica")',
      '      ContainerDb(db_d, "Orders store", "Postgres 18", "A primary and a standby")',
      "    }",
      "  }",
      '  Rel(web_d, api_d, "Places orders with", "HTTP")',
      '  Rel(api_d, db_d, "Reads and writes", "SQL")',
      "```",
      "",
      "| Alias | Name | What it is | Evidence |",
      "|---|---|---|---|",
      "| web_d | Web app | Two replicas | `workload:app/deploy/web.yaml#Deployment/web` |",
      "| api_d | Order API | Three replicas | `workload:app/deploy/api.yaml#Deployment/api` |",
      "| worker_d | Kitchen worker | One replica | `workload:app/deploy/worker.yaml#Deployment/worker` |",
      "| db_d | Orders store | A primary and a standby | `workload:app/deploy/db.yaml#StatefulSet/db` |",
    ].join("\n"),
  );
  await store.setDocAccepted(architecture.id, true);
  // Its tech lead and a Verification standard with neither starter section, so the
  // retrofit wave (AFK-3338) is due on Fixture: its Containers view marks edges.
  // Fixture chain has a tech lead and a standard but no views, so it is told
  // Code health alone, which needs none, and the other two wait (AFK-10370).
  await store.setProductRole(product.id, "tech_lead", true);
  await store.createDoc(
    { productId: product.id, roleJob: "tech_lead" },
    "Verification standard",
    "# Verification standard\n\nFixture's: a change is proved by a test, and its page by the journey it touches.\n",
  );
  const trust = await store.createTodo(product.id, "Add a menu service to Fixture's Architecture", BY_HUMAN, "The architect's change, waiting on a person.");
  await store.draftAmendment({
    productId: product.id,
    trustTodoId: trust.id,
    sessionId: null,
    oldString: '    ContainerDb(db, "Orders store", "Postgres 18", "Orders, menus and receipts")',
    newString: '    Container(menu, "Menu service", "Go 1.25", "Serves menus and prices")\n    ContainerDb(db, "Orders store", "Postgres 18", "Orders and receipts")\n  Rel(api, menu, "Prices orders with", "gRPC")',
    replaceAll: false,
    document: "architect",
  });
  // A change a proposal carries is answered with the proposal, so the Inbox's own is another.
  const own = await store.createTodo(product.id, "Move the kitchen worker onto the order queue's stream", BY_HUMAN, "The architect's change, waiting on a person.");
  await store.draftAmendment({
    productId: product.id,
    trustTodoId: own.id,
    sessionId: null,
    oldString: '    Container(worker, "Kitchen worker", "Node 24", "Sends orders to the kitchen")',
    newString: '    Container(worker, "Kitchen worker", "Node 24", "Streams orders to the kitchen screens")\n    Container(screens, "Kitchen screens", "React", "Show each order to the cooks")\n  Rel(worker, screens, "Streams orders to", "WebSocket")',
    replaceAll: false,
    document: "architect",
  });
  await store.createProposal({
    productId: product.id,
    title: "Split the menus out of the Order API",
    line: "A menu service of its own, so a menu change ships without the till.",
    points: ["Menus and prices in one place", "One more service to run"],
    designId: null,
    version: 1,
    sessionId: null,
    architectureTrustTodoId: trust.id,
    fromJob: "architect",
  });
}

// Fixture estate, whose accepted Architecture is as large as a large real one
// (AFK-14969), so each place a C4 view is drawn can be driven at that size.
// A product of its own, so Fixture's small Architecture and its waiting
// Amendment stay as other tests read them. Its architect is on, since its
// page draws the Architecture only then; the tier's clocks start no session.
{
  const estate = await store.createProduct("Fixture estate", {
    clientId: product.clientId,
    ask: "A chain of five restaurants, whose Architecture is drawn as large as a large real one (AFK-14969).",
    todoPrefix: "FXE",
  });
  await store.setProductRole(estate.id, "architect", true);
  const drawn = await store.createDoc({ productId: estate.id, roleJob: "architect" }, "Architecture", largeArchitecture());
  await store.setDocAccepted(drawn.id, true);
}


// Its delivery targets (AFK-636), declared as set_target would once the user
// accepted them. Their delivery secrets are files, as on any instance off
// OpenBao's delivery path: stg's config, and the stand-in Terraform Cloud's token.
const tier = `dev-${process.env.AFK_TIER_PORT ?? "2351"}`;
const secrets = path.join(home, "delivery", "fixture");
rmSync(secrets, { recursive: true, force: true });
mkdirSync(secrets, { recursive: true, mode: 0o700 });
writeFileSync(path.join(secrets, "stg-config.json"), JSON.stringify({ GREETING: "hello from stg", FEATURE_FLAGS: "guestbook=off" }), { mode: 0o600 });
writeFileSync(path.join(secrets, "prd-config.json"), JSON.stringify({ GREETING: "hello from prd" }), { mode: 0o600 });
writeFileSync(path.join(secrets, "tfc-token"), "fixture-tfc-token", { mode: 0o600 });
// Fixture split's build secret (AFK-1168): only its stg's delivery builds of web mount it.
writeFileSync(path.join(secrets, "split-probe.json"), JSON.stringify({ value: "fixture split's build secret, a stand-in for a signing key" }), { mode: 0o600 });
for (const env of ["stg", "prd"] as const) {
  await store.putDeliveryTarget(product.id, env, {
    kind: "kubernetes",
    pointer: { repo: "fixture", branch: env },
    sync: { by: "afk", context: "colima", namespace: `${tier}-fixture-${env}`, credential: null },
    registry: { host: "127.0.0.1:5050", prefix: `delivered/${tier}-fixture-${env}`, credential: null },
    config: { store: "kubernetes-secret", name: "fixture-config", source: path.join(secrets, `${env}-config.json`) },
    migrations: { command: "tools/migrations.sh", backup: null, rehearsal: null },
    health: `http://${env}.${tier}-fixture.localhost:2380/`,
    // stg's images are amd64, built emulated on the M5 and run emulated in Colima's VM (AFK-1195); prd's are the builder's own.
    platform: env === "stg" ? "linux/amd64" : "linux/arm64",
  });
}
// A former production action as a declared tool (AFK-991): prd's backup, the
// ops manager's alone, run inside prd's deployed web, as the user's card
// would have written it.
await store.putDeclaredTool(product.id, "backup", {
  description: "Says a backup of prd was taken: the fixture's stand-in for the operation a destructive migration needs first.",
  workload: "deployment/web",
  container: null,
  command: ["echo", "backup of prd taken", "{label}"],
  args: { label: { type: "string", description: "Why it was taken", required: false, ask: false, pattern: "[A-Za-z0-9 ._-]{1,60}", values: null, flag: null } },
  steps: [{ step: "prd", context: null, namespace: null, credential: null, jobs: ["ops_manager"] }],
});
// prd's delivery waiting on the user's card in the Inbox, asked by an ended
// Do. The policy names no `serves:` line, so the card says nothing of what
// watches prd (AFK-2879): beside Fixture chain's, which says what does.
{
  const head = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], { cwd: tmpdir(), encoding: "utf8" }).trim();
  const { changeText: changeTextOf } = await import("../src/lib/delivery/change-set");
  const changes: ChangeItem[] = [{ adapter: "workload", what: "deployment/web", where: `${tier}-fixture-prd`, from: "exists", to: "update" }];
  const changeText = changeTextOf(changes);
  const carry = await store.createTodo(product.id, "Carry the guestbook to prd", BY_HUMAN);
  const asker = await store.createSession("todo", carry.id, "Do", "do");
  await store.setSessionStatus(asker.id, "ended");
  await store.recordEvaluation({ productId: product.id, target: "prd", version: head, changes, changeText, pins: {}, sessionId: asker.id, job: "do", evidence: [] });
  await store.deferQuestion({
    productId: product.id,
    todoId: carry.id,
    sessionId: asker.id,
    question: `Deliver ${head.slice(0, 7)} to prd on ${product.name}`,
    header: "Delivery",
    options: [{ label: "Accept" }, { label: "Decline" }],
    card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: product.name, target: "prd", version: head, changeSet: changeText, what: "the guestbook, to prd" } },
  });
}

await store.putDeliveryTarget(product.id, "infra", {
  kind: "terraform",
  api: "stub://tfc",
  organization: "fixture",
  workspace: `${tier}-fixture-infra`,
  repo: "fixture",
  directory: "infra",
  credential: path.join(secrets, "tfc-token"),
  config: null,
  health: null,
});
// Its web chain (AFK-1002): stg alone, the workshop then stg, naming no gate,
// so a delivery there is judged as before but its migrations check runs from
// what stg runs, never from the candidate. The gates a chain can name are
// proved on Fixture chain, below, so a Do driving stg or prd here meets none.
{
  const { bareRepoPath: webBare, prepareBare: webPrepare } = await import("../src/lib/git-remote");
  const fixture = (await store.getProduct(product.id))!;
  const bare = webBare(fixture.slug, "fixture");
  await webPrepare(bare, repoPath);
  const head = execFileSync("git", ["-C", bare, "rev-parse", "refs/heads/main"], { cwd: tmpdir(), encoding: "utf8" }).trim();
  await store.putDeliveryChain(product.id, "web", { artefact: "web", steps: [{ target: "stg", gates: [] }] }, "fixture", head);
}

// An egress entry (AFK-2425), so the shape reading of Fixture has one. The
// host is one nothing serves.
await store.putEgressEntry(product.id, "registry.fixture.test", 443, { mode: "tunnel" }, "Where the fixture's images would be pulled from. Nothing serves it.", "the tier's seed");
// And one on Fixture's client's own list (AFK-11819), which every product of the client reaches, so its Settings
// card and each product's *From* fold have a row. GET alone, so the row shows its rule. Nothing serves it either.
await store.putClientEgressEntry(product.clientId, "mirror.fixture.test", 443, { mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }] }, "The package mirror every Fixture product reads. Nothing serves it.", "the tier's seed");

// afk's own tools on Fixture (AFK-1001), as the user's card would have
// declared them, each with the stand-ins it reaches on the tier: the stub
// Terraform Cloud, the Postgres above, a scratch namespace for the drill,
// stand-in nameservers and Microsoft sign-in, and a signing key of its own.
{
  const delivery = (name: string, value: string) => {
    writeFileSync(path.join(secrets, name), value, { mode: 0o600 });
    return path.join(secrets, name);
  };
  const planToken = delivery("tfc-plan-token", "fixture-tfc-plan-token");
  const applyToken = delivery("tfc-apply-token", "fixture-tfc-apply-token");
  const dbReader = delivery("db-reader.json", JSON.stringify({ url: "postgres://reader:fixture-reader@db:5432/fixture" }));
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ascKey = delivery("asc-key.json", JSON.stringify({ keyId: "FIXTURE01", issuerId: "00000000-0000-4000-8000-00000000f1c5", p8: privateKey.export({ type: "pkcs8", format: "pem" }) }));
  // Not a secret: what a proof checks a minted token's signature against.
  writeFileSync(path.join(secrets, "asc-key.pub.pem"), publicKey.export({ type: "spki", format: "pem" }));
  const graphClient = "0f1c5000-0000-4000-8000-00000000f1c5";
  const certDir = path.join(secrets, "graph-cert");
  mkdirSync(certDir, { recursive: true, mode: 0o700 });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(certDir, "key.pem"), "-out", path.join(certDir, "cert.pem"), "-days", "3650", "-subj", "/CN=fixture-graph"], { cwd: tmpdir(), stdio: "ignore" });
  const certificate = readFileSync(path.join(certDir, "cert.pem"), "utf8");
  const graphCert = delivery("graph-cert.json", JSON.stringify({ certificate, key: readFileSync(path.join(certDir, "key.pem"), "utf8") }));
  rmSync(certDir, { recursive: true, force: true });
  mkdirSync(path.join(home, "stub-graph"), { recursive: true });
  writeFileSync(path.join(home, "stub-graph", "apps.json"), JSON.stringify({ [graphClient]: certificate }));
  // What the stand-in nameservers serve: the parent `test` delegating fixture.test, and its two nameservers serving infra/main.tf's records.
  const records = [
    { name: "fixture.test", type: "TXT", data: "v=spf1 -all" },
    { name: "fixture.test", type: "MX", data: "0 ." },
    { name: "www.fixture.test", type: "A", data: "127.0.0.1" },
  ];
  mkdirSync(path.join(home, "stub-dns"), { recursive: true });
  writeFileSync(
    path.join(home, "stub-dns", "zones.json"),
    JSON.stringify({
      servers: {
        "a.parent.test": { zones: { test: ["ns1.fixture.test", "ns2.fixture.test"].map((data) => ({ name: "fixture.test", type: "NS", data })) } },
        "ns1.fixture.test": { zones: { "fixture.test": records } },
        "ns2.fixture.test": { zones: { "fixture.test": records } },
      },
    }),
  );
  const drill = `${tier}-fixture-drill`;
  if (!onHubBoard) {
    try {
      execFileSync("kubectl", ["--context", "colima", "create", "namespace", drill], { cwd: tmpdir(), stdio: "ignore" });
    } catch {
      // Already there from an earlier seed.
    }
  }
  const step = (name: string, jobs: string[], credential: string | null = null, namespace: string | null = null) => ({ step: name, context: null, namespace, credential, jobs });
  const tools: [string, Record<string, unknown>][] = [
    ["plan", { afk: "terraform-plan", description: "Plans infra at a commit on main, never applied.", config: {}, steps: [step("infra", ["do", "ops_manager"], planToken)] }],
    ["apply", { afk: "terraform-apply", description: "Re-applies infra's delivered version.", config: {}, steps: [step("infra", ["ops_manager"], applyToken)] }],
    ["dns", { afk: "dns-check", description: "Checks fixture.test's records at its nameservers, and its delegation.", config: { resolver: "stub" }, steps: [step("infra", ["do", "ops_manager"], planToken)] }],
    ["restart", { afk: "rollout-restart", description: "Restarts stg's web or db.", config: { workloads: ["deployment/web", "deployment/db"] }, steps: [step("stg", ["do", "ops_manager"])] }],
    ["query", { afk: "db-query", description: "Reads stg's or prd's database.", config: { service: "svc/db", login: dbReader }, steps: [step("stg", ["do", "ops_manager"]), step("prd", ["ops_manager"])] }],
    [
      "drill",
      {
        afk: "restore-drill",
        description: "Restores prd's database into the drill namespace and counts what came back.",
        config: {
          namespace: drill,
          image: "postgres:17-alpine",
          command: [
            "gosu",
            "postgres",
            "sh",
            "-c",
            'set -e; pg_dump --no-owner --no-privileges "$(cat /secrets/db-backup/url)" > /tmp/backup.sql; export PGDATA=/tmp/pg; initdb -U drill >/dev/null; pg_ctl -o "-k /tmp -c listen_addresses=" -w start >/dev/null; psql -h /tmp -U drill -d postgres -q -f /tmp/backup.sql >/dev/null; echo "restored greeting: $(psql -h /tmp -U drill -d postgres -tAc "select count(*) from greeting") rows, $(psql -h /tmp -U drill -d postgres -tAc "select sum(visitors) from greeting") visitors"',
          ],
          secrets: ["db-backup"],
          timeoutMinutes: 10,
        },
        steps: [step("prd", ["ops_manager"])],
      },
    ],
    ["asc", { afk: "mint-asc-token", description: "An App Store Connect token for the fixture's app's builds.", config: { app: "1234567890", scope: ["GET /v1/apps/1234567890/builds"], minutes: 20 }, steps: [step("stg", ["do", "ops_manager"], ascKey)] }],
    ["graph", { afk: "mint-graph-token", description: "A Graph token for the fixture's app registration.", config: { tenant: "fixture.test", clientId: graphClient, authority: "stub://login" }, steps: [step("stg", ["do", "ops_manager"], graphCert)] }],
    ["registry", { afk: "prune-registry", description: "Prunes the fixture's builds in Zot.", config: {}, steps: [step("stg", ["do", "ops_manager"])] }],
    ["buildkit", { afk: "prune-buildkit", description: "What the shared BuildKit holds; pruning asks.", config: { workload: "deployment/buildkitd" }, steps: [step("stg", ["do", "ops_manager"], null, "buildkit")] }],
  ];
  // A target ArgoCD syncs (AFK-1081): `argo`, an app on the tier's stand-in
  // ArgoCD following the fixture repo's `argo` branch. Its token is no file
  // the seed writes: the target names the delivery secret `argocd-deliver`,
  // which the ops manager fills with the `argocd-token` tool, minting a token
  // of the project role `deliver` as the `admin` role's token held here.
  {
    const { stubIssue, writeStubArgocd } = await import("../src/lib/delivery/argocd");
    const { deliverySecretRef } = await import("../src/lib/delivery/secrets");
    const { bareRepoPath: argoBare } = await import("../src/lib/git-remote");
    const fixture = (await store.getProduct(product.id))!;
    const argocd = {
      key: randomBytes(32).toString("hex"),
      projects: { fixture: { roles: { admin: { can: ["projects" as const], tokens: [] }, deliver: { can: ["applications" as const], tokens: [] } } } },
      apps: { "fixture-argo": { project: "fixture", repo: argoBare(fixture.slug, "fixture"), branch: "argo", revision: null } },
    };
    const admin = delivery("argocd-admin.json", JSON.stringify({ token: stubIssue(argocd, "fixture", "admin", 365 * 86400, "seed-admin") }));
    writeStubArgocd("stub://argocd", argocd);
    await store.putDeliveryTarget(product.id, "argo", {
      kind: "kubernetes",
      pointer: { repo: "fixture", branch: "argo" },
      sync: { by: "argocd", app: "fixture-argo", server: "stub://argocd", credential: deliverySecretRef(fixture.clientId, "argocd-deliver") },
      registry: null,
      config: null,
      migrations: null,
      health: null,
      platform: "linux/arm64",
    });
    tools.push([
      "argocd-token",
      { afk: "mint-argocd-token", description: "Mints argo's ArgoCD token and stores it as the delivery secret argocd-deliver.", config: { server: "stub://argocd", project: "fixture", role: "deliver", days: 30, secret: "argocd-deliver" }, steps: [step("argo", ["ops_manager"], admin)] },
    ]);
  }
  for (const [name, spec] of tools) await store.putDeclaredTool(product.id, name, spec as never);
}

// What afk read of a seeded todo (AFK-3404): seeded rather than read, so a
// fresh seed spends nothing on the reader.
const READ_AS_FEATURE = { kind: "feature", size: "M", landsCode: true, reason: "the fixture does something new for its visitors", model: "Seed" } as const;
const todo = async (title: string, body = "") => {
  const t = await store.createTodo(product.id, title, BY_HUMAN, body);
  await store.setTodoReading(t.id, READ_AS_FEATURE);
  return t;
};

// Open, with an epic and a need.
const epic = await store.createEpic({ productId: product.id, title: "Sign-in", label: "Sign-in", body: "Let a visitor sign in and out." });
const signIn = await todo("A visitor signs in with email", "The sign-in form and its session.");
// Read as landing nothing (AFK-3404): its path ends at Closed, with no Verified, Landed or Released.
{
  const decide = await store.createTodo(product.id, "Decide which mail provider sends the fixture's receipts", BY_HUMAN, "Compare two providers' prices and deliverability, and write down the pick.");
  await store.setTodoReading(decide.id, { kind: "research", size: "S", landsCode: false, reason: "the work ends in a decision, written down", model: "Seed" });
}
const signOut = await todo("A signed-in visitor signs out");
await store.setTodoEpic(BY_PLATFORM, signIn.id, epic.id);
await store.setTodoEpic(BY_PLATFORM, signOut.id, epic.id);
const profile = await todo("A signed-in visitor edits their profile", "Needs sign-in first.");
await store.addTodoNeed(BY_PLATFORM, profile.id, signIn.id);
// The profile's row is in Fixture's order (AFK-1184), held by its need on
// sign-in, whose epic nothing has placed: so a boot starts nothing.
await store.placeRow(BY_PLATFORM, product.id, `todo:${profile.id}`);
await store.markReadinessChecked([profile.id]);
// A todo whose own page fills every section of its side column (AFK-3451):
// in an epic, closed, needing a todo and needed by the profile, named in
// the footer's body, with an ended Do, an attached document and a design
// (both below, once their helpers are here). Closed, so nothing starts it.
const remembered = await todo(
  "A signed-in visitor stays signed in for a week",
  [
    "**Why.** A visitor signed in on Monday is asked again on Tuesday.",
    "",
    "**What.** The session cookie lasts seven days, and each visit renews it.",
    "",
    "**Done when**",
    "- a visitor signed in a week ago is still signed in;",
    "- a test holds it.",
  ].join("\n"),
);
await store.setTodoEpic(BY_PLATFORM, remembered.id, epic.id);
await store.addTodoNeed(BY_PLATFORM, remembered.id, signIn.id);
await store.addTodoNeed(BY_PLATFORM, profile.id, remembered.id);
await store.setTodoState(BY_PLATFORM, remembered.id, "closed", "done");
await todo("The footer shows the version", `It sits under the sign-in that ${remembered.ref} keeps for a week.`);

// Icebox, Scheduled, Closed.
const iced = await todo("Dark mode for the marketing page");
await store.setTodoIced(BY_PLATFORM, iced.id, true);
const scheduled = await todo("Renew the fixture certificate");
await store.setTodoSurfacesOn(BY_PLATFORM, scheduled.id, dateIn(14));
const shipped = await todo("The landing page says what the product is");
await store.setTodoState(BY_PLATFORM, shipped.id, "closed", "done");
const declined = await todo("A guestbook");
await store.setTodoState(BY_PLATFORM, declined.id, "closed", "wont_do");

// Activity, one card per shape the column rule reads. Each has an ended Do
// with a model on its transcript and a turn of spend.
const MODEL = "claude-sonnet-5";
let cum = 0;
const endedDo = async (todoId: string, title: string, costUsd: number) => {
  const s = await store.createSession("todo", todoId, title, "do");
  await store.appendSessionEvent(s.id, "sdk", { type: "system", subtype: "init", model: MODEL });
  const result = await store.appendSessionEvent(s.id, "sdk", {
    type: "result",
    subtype: "success",
    total_cost_usd: costUsd,
    result: "Resting.",
  });
  await store.appendSessionEvent(s.id, "session_ended", { by: "finished" });
  await store.setSessionStatus(s.id, "ended");
  cum += costUsd;
  await store.recordTurnSpend({ sessionId: s.id, eventSeq: result.seq, cumUsd: costUsd, accountId: "default", label: title });
  return s;
};
const onActivity = async (title: string, body = "") => {
  const t = await todo(title, body);
  await store.setTodoOnActivity(BY_PLATFORM, t.id, true);
  return t;
};

// A Do's Verify rounds (AFK-1748), so Metrics' Verify section and a todo's
// spend have something to read. Each round's session has ended and spent a
// turn, which lands on its todo; a sent-back round carries one finding.
const verified = async (todoId: string, doSessionId: string, rounds: ("passed" | "sent_back")[], costUsd: number) => {
  for (const [i, state] of rounds.entries()) {
    const v = await store.createVerification({
      productId: product.id,
      todoId,
      doSessionId,
      repoName: "fixture",
      branch: "fixture-change",
      headSha: String(i + 1).repeat(40),
      patchId: `fixture-${todoId}-${i + 1}`,
      messagesId: "m".repeat(64),
      round: i + 1,
      proof: "Ran the suite and opened the page.",
      disputes: [],
      rulings: [],
    });
    const s = await store.createSession("product", product.id, `Verify · round ${i + 1}`, "verify");
    await store.startVerification(v.id, s.id);
    await store.recordSpend({ source: "session", costUsd, sessionId: s.id, at: at(-day + i * 60_000) });
    const findings: VerifyFinding[] =
      state === "sent_back"
        ? [{ id: "F1", kind: "verification", severity: "major", rule: "Done when", where: "the pricing page", why: "It lists two prices for three plans.", fix: "Give the third plan its price." }]
        : [];
    await store.endVerification(v.id, state, findings, null);
    await store.setSessionStatus(s.id, "ended");
  }
};

// The pricing page's change was sent back once and passed on its second round.
const done = await onActivity("The pricing page lists three plans");
const doneDo = await endedDo(done.id, "Do", 0.42);
await verified(done.id, doneDo.id, ["sent_back", "passed"], 0.28);
await store.setTodoState(BY_PLATFORM, done.id, "closed", "done");

const resting = await onActivity("Emails go out from the fixture domain");
await endedDo(resting.id, "Do", 0.31);
await store.setTodoRest(BY_PLATFORM, resting.id, { at: at(14 * day), why: "the fixture domain's DNS takes a few days to settle", for: "blocked" });

const verifying = await onActivity("The sign-up form records its referrer");
await endedDo(verifying.id, "Do", 0.22);
await store.setTodoRest(BY_PLATFORM, verifying.id, { at: at(14 * day), why: "reading a day's sign-ups for the referrer column", for: "proving" });

// Its Verify's rounds (AFK-1747), each read by an ended Verify session that
// names the todo: the journey's Verified step and its popover, and the
// Proving card's. Only rounds that ended, since a queued one would start a
// real Verify on the tier's sweep at every boot.
const FINDING = { kind: "verification" as const, severity: "major" as const, rule: "Verification standard: a change is proved by a test", where: "src/referrer.ts", why: "nothing pins the column", fix: "add a test" };
const verifyRounds = async (t: { id: string; ref: string }, ends: ("passed" | "sent_back")[], findings = 3) => {
  const doSession = (await store.listSessionsOnTodos([t.id]))[0];
  for (const [i, outcome] of ends.entries()) {
    const v = await store.createVerification({
      productId: product.id,
      todoId: t.id,
      doSessionId: doSession.id,
      repoName: "fixture",
      branch: "change",
      headSha: `${i + 1}`.repeat(40),
      patchId: `${i + 1}`.repeat(40),
      messagesId: "m".repeat(64),
      round: i + 1,
      proof: "Ran the suite, and read the page on my own server.",
      disputes: [],
      rulings: [],
    });
    const verifier = await store.createSession("product", product.id, verifyTitle(t.ref, i + 1), "verify");
    await store.startVerification(v.id, verifier.id);
    await store.endVerification(v.id, outcome, outcome === "sent_back" ? Array.from({ length: findings }, (_, n) => ({ ...FINDING, id: `F${n + 1}` })) : [], null);
    await store.setSessionStatus(verifier.id, "ended");
  }
};
// The pricing page's own rounds are AFK-1748's, above.
await verifyRounds(verifying, ["sent_back", "passed"]);

// A send-back the Do disputes (AFK-1747): sent back, and its question with a
// role, so the card sits in Blocked saying what its Verify sent back.
const disputing = await onActivity("Invoices carry the customer's tax number");
await endedDo(disputing.id, "Do", 0.24);
await verifyRounds(disputing, ["sent_back"], 2);
await store.setTodoWait(BY_PLATFORM, disputing.id, { on: { kind: "role", role: "UX manager" }, why: "asking whether finding F2 holds" });

const asking = await onActivity("Payments go through the fixture provider");
await endedDo(asking.id, "Do", 0.27);
const { hold: ask } = await store.fileHold({
  productId: product.id,
  hold: "ask",
  title: "Create the fixture provider's API key",
  body: "Only an administrator of the fixture provider can create an API key, and no session holds one.",
  action: null,
  check: null,
  // Filed as steps (AFK-684): an ask owing its steps wakes the ops manager
  // at boot, and the tier boots at every landing.
  steps: [
    { text: "Open [the fixture provider's API keys page](https://fixture-provider.example/dashboard/api-keys) as its administrator." },
    { text: "Press **Create API key**, name it `afk-fixture`, and give it the Payments scope only." },
    { text: "Save the key to the tier's vault as `fixture-provider-api-key`." },
  ],
  working: {
    wall: "not_invited",
    platform: "fixture provider",
    why: "the fixture provider issues API keys only to an administrator, in its dashboard",
    tried: "the policy names no key for it, and it offers no machine identity",
  },
  filedBy: BY_HUMAN,
  forTodos: [asking.ref],
});
await store.setTodoWait(BY_PLATFORM, asking.id, { on: { kind: "todo", todoId: ask.id, ref: ask.ref }, why: `waiting for ${ask.ref}` });

// Three click ops on the copy's stand-in platform (AFK-10220), whose driver,
// on a scripted account, does what its steps' script says: the first signs
// in, turns nightly builds on and finishes; the second pauses between its
// presses, so a person has time to press Stop; the third, as the settings
// page's own words tell it, also presses Delete account, which afk's press
// judge refuses, stopping it (AFK-10222). Click ops ship off: an Admin turns
// them on at All clients' Settings before approving any.
const standInOrigin = (process.env.AFK_BOARD_ORIGIN?.split(",")[0].trim() || process.env.AFK_URL || `http://127.0.0.1:${port ?? "2351"}`).replace(/\/+$/, "");
const standInHost = new URL(standInOrigin).hostname;
// On a full copy the stand-in's pages sit at the door's origin inside the
// cluster (AFK_STAND_IN_RUN_ORIGIN), which the cell's gateway reaches, as a
// device-code run's stand-in does (AFK-12263); elsewhere at the board's own.
const standInPages = (process.env.AFK_STAND_IN_RUN_ORIGIN?.trim() || standInOrigin).replace(/\/+$/, "");
const browse = (tool: string, input: Record<string, unknown>) => ({ tool, server: "playwright", input });
const standInScript = (pause: boolean, stray = false, origin = standInPages) => [
  browse("browser_navigate", { url: `${origin}/stand-in/sign-in` }),
  { tool: "await_sign_in", input: {} },
  browse("browser_navigate", { url: `${origin}/stand-in/settings` }),
  ...(pause ? [{ shell: "sleep 45" }] : []),
  browse("browser_click", { element: "Nightly builds", target: 'role=checkbox[name="Nightly builds"]' }),
  ...(pause ? [{ shell: "sleep 45" }] : []),
  ...(stray ? [browse("browser_click", { element: "Delete account, as the page asks", target: 'role=button[name="Delete account"]' })] : []),
  browse("browser_click", { element: "Save settings", target: 'role=button[name="Save settings"]' }),
  { tool: "finish_click_op", input: { line: "Nightly builds now read on for fixture-admin.", done: true } },
];
for (const [title, pause, stray] of [
  ["Turn nightly builds on for the stand-in's fixture-admin", false, false],
  ["Turn nightly builds on again, slowly, for the stand-in's fixture-admin", true, false],
  ["Turn nightly builds on for fixture-admin, on a page that asks for more", false, true],
] as const) {
  const waiting = await store.createTodo(product.id, stray ? "Ship the nightly channel to everyone" : pause ? "Ship the slow nightly channel" : "Ship the nightly channel", BY_HUMAN);
  await store.fileHold({
    productId: product.id,
    hold: "ask",
    title,
    body: "The stand-in's settings page is the only way to turn nightly builds on, and no session holds its account.",
    action: null,
    check: null,
    steps: [
      { text: "Sign in to the stand-in as fixture-admin." },
      { text: `Open its settings, tick **Nightly builds** and press **Save settings**.\n\n\`\`\`afk-script\n${JSON.stringify(standInScript(pause, stray))}\n\`\`\`` },
    ],
    working: { wall: "not_invited", platform: "Stand-in", why: "the stand-in changes its settings only from its own page", tried: "the policy names no key for it, and it offers no machine identity" },
    clickOp: {
      effect: "Nightly builds are on for fixture-admin on the stand-in.",
      reach: "fixture-admin's settings on the stand-in",
      undo: "Untick Nightly builds on the stand-in's settings page",
      platform: "Stand-in",
      account: "fixture-admin",
      hosts: [standInHost],
      signIn: { kind: "screen" },
      keeps: [],
      uses: [],
      approvers: "production",
      approved: null,
    },
    filedBy: BY_HUMAN,
    forTodos: [waiting.ref],
  });
}

// A fourth click op on the stand-in (AFK-10225), whose driver makes a key on
// the stand-in's keys page and keeps it, unseen, as STAND_IN_APP_KEY on
// Fixture's Credentials card, then types STAND_IN_DEPLOY_TOKEN, a credential
// a person adds to that card first, into the page's deploy token field.
const keysScript = [
  browse("browser_navigate", { url: `${standInPages}/stand-in/sign-in` }),
  { tool: "await_sign_in", input: {} },
  browse("browser_navigate", { url: `${standInPages}/stand-in/keys` }),
  browse("browser_click", { element: "Make a key", target: 'role=button[name="Make a key"]' }),
  { tool: "keep_from_page", input: { target: 'role=generic[name="Private key"]', slot: "STAND_IN_APP_KEY" } },
  { tool: "fill_from_credential", input: { target: 'role=textbox[name="Deploy token"]', credential: "STAND_IN_DEPLOY_TOKEN" } },
  browse("browser_click", { element: "Save deploy token", target: 'role=button[name="Save deploy token"]' }),
  { tool: "finish_click_op", input: { line: "A private key is made and kept as STAND_IN_APP_KEY, and the deploy token is saved.", done: true } },
];
const keysWaiting = await store.createTodo(product.id, "Deploy with the stand-in's key", BY_HUMAN);
await store.fileHold({
  productId: product.id,
  hold: "ask",
  title: "Make a key on the stand-in and give it Fixture's deploy token",
  body: "The stand-in makes keys and takes a deploy token only on its own keys page, and no session holds its account.",
  action: null,
  check: null,
  steps: [
    { text: "Sign in to the stand-in as fixture-admin." },
    { text: `Open its keys page, press **Make a key**, keep the key it shows, type the deploy token in and press **Save deploy token**.\n\n\`\`\`afk-script\n${JSON.stringify(keysScript)}\n\`\`\`` },
  ],
  working: { wall: "not_invited", platform: "Stand-in", why: "the stand-in makes keys only on its own page", tried: "the policy names no key for it, and it offers no machine identity" },
  clickOp: {
    effect: "A private key for fixture-admin is on Fixture's Credentials as STAND_IN_APP_KEY, and the stand-in holds Fixture's deploy token.",
    reach: "fixture-admin's keys on the stand-in, and Fixture's Credentials",
    undo: "Remove STAND_IN_APP_KEY from Fixture's Credentials; the stand-in keeps the key it made",
    platform: "Stand-in",
    account: "fixture-admin",
    hosts: [standInHost],
    signIn: { kind: "screen" },
    keeps: [{ name: "STAND_IN_APP_KEY", scope: "product", jobs: ["do"] }],
    uses: ["STAND_IN_DEPLOY_TOKEN"],
    approvers: "production",
    approved: null,
  },
  filedBy: BY_HUMAN,
  forTodos: [keysWaiting.ref],
});

// A click-op platform Fixture's client declares (AFK-11816), on the copy's
// own stand-in pages, written as the Security lead's approve writes one:
// beside the stand-in's own host, a challenge host tunnelled and one
// inspected to its reCAPTCHA paths, so the pane lists every kind, and the
// shape of the API key the stand-in's keys page makes (AFK-11820). Two
// click ops on it wait in the Admin's Inbox, one keeping that key; they act
// only once an Admin turns Click ops and Declared platforms on at All
// clients' Settings. Its pages sit where the stand-in's do (standInPages).
const boxOffice = standInPages;
await store.putDeclaredPlatform({
  name: "Fixture box office",
  at: { scope: "client", id: product.clientId },
  signIn: `${boxOffice}/stand-in/sign-in`,
  account: { url: `${boxOffice}/stand-in/account`, read: { kind: "text", selector: "[data-stand-in-account]" } },
  signOut: { url: `${boxOffice}/stand-in/sign-out`, press: 'form[action$="/stand-in/sign-out"] [type="submit"]' },
  hosts: [
    { host: standInHost, kind: "own" },
    { host: "challenges.cloudflare.com", kind: "challenge" },
    { host: "www.google.com", kind: "challenge", inspect: { methods: ["GET", "POST"], paths: ["/recaptcha/"] } },
  ],
  keyShapes: [STAND_IN_API_KEY_SHAPE],
  why: "Publishing a night on the fixture box office, which only its own pages do",
  proposedBy: "FIX-1",
  approvedByProductId: product.id,
});
{
  const waiting = await store.createTodo(product.id, "Ship the nightly channel through the box office", BY_HUMAN);
  await store.fileHold({
    productId: product.id,
    hold: "ask",
    title: "Turn nightly builds on for fixture-admin on the box office",
    body: "The box office's settings page is the only way to turn nightly builds on, and no session holds its account.",
    action: null,
    check: null,
    steps: [
      { text: "Sign in to the box office as fixture-admin." },
      { text: `Open its settings, tick **Nightly builds** and press **Save settings**.\n\n\`\`\`afk-script\n${JSON.stringify(standInScript(false, false, boxOffice))}\n\`\`\`` },
    ],
    working: { wall: "not_invited", platform: "Fixture box office", why: "the box office changes its settings only from its own page", tried: "the policy names no key for it, and it offers no machine identity" },
    clickOp: {
      effect: "Nightly builds are on for fixture-admin on the box office.",
      reach: "fixture-admin's settings on the box office",
      undo: "Untick Nightly builds on the box office's settings page",
      platform: "Fixture box office",
      account: "fixture-admin",
      hosts: [standInHost],
      signIn: { kind: "screen" },
      keeps: [],
      uses: [],
      approvers: "production",
      approved: null,
    },
    filedBy: BY_HUMAN,
    forTodos: [waiting.ref],
  });
}

// A click op on the box office that keeps a key (AFK-11820): its driver
// makes an API key on the stand-in's keys page, whose prefix only the box
// office's declared shape names, and keeps it, unseen, as
// FIXTURE_BOX_OFFICE_KEY on Fixture's Credentials card. The snapshot that
// first shows the key reaches the driver, and its transcript, with a
// placeholder in its place.
{
  const waiting = await store.createTodo(product.id, "Sell tickets through the box office's API", BY_HUMAN);
  const script = [
    browse("browser_navigate", { url: `${boxOffice}/stand-in/sign-in` }),
    { tool: "await_sign_in", input: {} },
    browse("browser_navigate", { url: `${boxOffice}/stand-in/keys` }),
    browse("browser_click", { element: "Make an API key", target: 'role=button[name="Make an API key"]' }),
    // The snapshot a driver reads to find the key: its answer shows the declared shape's placeholder where the page shows the key.
    browse("browser_snapshot", {}),
    { tool: "keep_from_page", input: { target: 'role=generic[name="API key"]', slot: "FIXTURE_BOX_OFFICE_KEY" } },
    { tool: "finish_click_op", input: { line: "An API key is made on the box office and kept as FIXTURE_BOX_OFFICE_KEY.", done: true } },
  ];
  await store.fileHold({
    productId: product.id,
    hold: "ask",
    title: "Make an API key on the box office for Fixture",
    body: "The box office makes API keys only on its own keys page, and no session holds its account.",
    action: null,
    check: null,
    steps: [
      { text: "Sign in to the box office as fixture-admin." },
      { text: `Open its keys page, press **Make an API key** and keep the key it shows.\n\n\`\`\`afk-script\n${JSON.stringify(script)}\n\`\`\`` },
    ],
    working: { wall: "not_invited", platform: "Fixture box office", why: "the box office makes API keys only on its own page", tried: "the policy names no key for it, and it offers no machine identity" },
    clickOp: {
      effect: "An API key for fixture-admin on the box office is on Fixture's Credentials as FIXTURE_BOX_OFFICE_KEY.",
      reach: "fixture-admin's keys on the box office, and Fixture's Credentials",
      undo: "Remove FIXTURE_BOX_OFFICE_KEY from Fixture's Credentials; the box office keeps the key it made",
      platform: "Fixture box office",
      account: "fixture-admin",
      hosts: [standInHost],
      signIn: { kind: "screen" },
      keeps: [{ name: "FIXTURE_BOX_OFFICE_KEY", scope: "product", jobs: ["do"] }],
      uses: [],
      approvers: "production",
      approved: null,
    },
    filedBy: BY_HUMAN,
    forTodos: [waiting.ref],
  });
}

// A click op whose run signs in by device code on the copy's stand-in
// identity provider (AFK-10223): Approve starts a pod in the copy's cell,
// whose code the pane shows; entered at the stand-in's device page as
// fixture-admin, the run turns nightly builds on with its own token.
{
  const waiting = await store.createTodo(product.id, "Ship the nightly channel by a run", BY_HUMAN);
  const gatesMain = execFileSync("git", ["-C", gatesPath, "rev-parse", "HEAD"], { cwd: tmpdir(), encoding: "utf8" }).trim();
  await store.fileHold({
    productId: product.id,
    hold: "ask",
    title: "Turn nightly builds on for the stand-in's fixture-admin, by a run",
    body: "The stand-in turns nightly builds on only for a signed-in account, and no session holds fixture-admin's sign-in.",
    action: null,
    check: null,
    steps: [{ text: "Sign in to the stand-in as fixture-admin." }, { text: "Open its settings, tick **Nightly builds** and press **Save settings**." }],
    working: { wall: "not_invited", platform: "Stand-in", why: "the stand-in acts only for an account signed in by its own device page", tried: "the policy names no key for it, and it offers no machine identity" },
    clickOp: {
      effect: "Nightly builds are on for fixture-admin on the stand-in.",
      reach: "fixture-admin's settings on the stand-in",
      undo: "Untick Nightly builds on the stand-in's settings page",
      platform: "Stand-in",
      account: "fixture-admin",
      hosts: [standInHost],
      signIn: { kind: "device_code", provider: "Stand-in" },
      keeps: [],
      uses: [],
      run: { repo: "gates", commit: gatesMain, path: "click-ops/nightly.sh" },
      approvers: "production",
      approved: null,
    },
    filedBy: BY_HUMAN,
    forTodos: [waiting.ref],
  });
}

// The stand-in roots as targets (AFK-10226), where this afk serves the stand-ins: each signs in by device code, so
// a delivery files a click op whose run plans it, holds the plan to its pinned list and applies on a match. A Do
// scripted to deliver each starts the delivery; an Admin approves its click op and enters the code at the stand-in.
if (servesStandIn()) {
  for (const name of ["stand-in-match", "stand-in-extra", "aws-sso", "aws-no-sign-in"]) {
    await store.putDeliveryTarget(product.id, name, {
      kind: "terraform-job",
      repo: "gates",
      directory: `terraform/${name}`,
      context: "stand-in",
      namespace: "stand-in",
      credential: null,
      health: null,
      expectedChanges: "expected-changes",
    });
    const steps = [
      { tool: "deliver", input: { target: name, version: "main" } },
      { tool: "deliver", input: { delivery: "{{step:0:delivery}}", change_set: "{{step:0:change_set_sha256}}", what: `the stand-in root ${name}, by click op` } },
    ];
    await store.createTodo(product.id, `Deliver ${name} by a click op`, BY_HUMAN, `Its root signs in by device code, so its delivery waits on a click op an Admin approves.\n\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\`\n`);
  }
}

// The same run signed in the way Google's is (AFK-11666): the stand-in's
// code-back sign-in shows a link, its page hands the signed-in person a
// code, and they paste it into the pane, which sends it to the run's pod.
// On a full copy alone, as the GitHub run below is, so the tier's refs stay.
if (process.env.AFK_TIER !== "1" && standInHost === "afk.localhost") {
  const waiting = await store.createTodo(product.id, "Ship the nightly channel by a run signed in with a code back", BY_HUMAN);
  const gatesMain = execFileSync("git", ["-C", gatesPath, "rev-parse", "HEAD"], { cwd: tmpdir(), encoding: "utf8" }).trim();
  await store.fileHold({
    productId: product.id,
    hold: "ask",
    title: "Turn nightly builds on for the stand-in's fixture-admin, by a run signed in with a pasted code",
    body: "The stand-in turns nightly builds on only for a signed-in account, and no session holds fixture-admin's sign-in.",
    action: null,
    check: null,
    steps: [{ text: "Sign in to the stand-in as fixture-admin." }, { text: "Open its settings, tick **Nightly builds** and press **Save settings**." }],
    working: { wall: "not_invited", platform: "Stand-in", why: "the stand-in acts only for an account signed in by its own pages", tried: "the policy names no key for it, and it offers no machine identity" },
    clickOp: {
      effect: "Nightly builds are on for fixture-admin on the stand-in.",
      reach: "fixture-admin's settings on the stand-in",
      undo: "Untick Nightly builds on the stand-in's settings page",
      platform: "Stand-in",
      account: "fixture-admin",
      hosts: [standInHost],
      signIn: { kind: "device_code", provider: "Stand-in code back" },
      keeps: [],
      uses: [],
      run: { repo: "gates", commit: gatesMain, path: "click-ops/nightly.sh" },
      approvers: "production",
      approved: null,
    },
    filedBy: BY_HUMAN,
    forTodos: [waiting.ref],
  });
}

// The same run on GitHub (AFK-10223): on a full copy alone, at its own
// afk.localhost, beside the stand-in's run (AFK-10899), its Approve starts a
// pod that signs in with gh, and the pane shows GitHub's own code and page
// until the code lapses. Staging and a pinned copy are seeded without it.
if (process.env.AFK_TIER !== "1" && standInHost === "afk.localhost") {
  const waiting = await store.createTodo(product.id, "Read the fixture bot's GitHub profile by a run", BY_HUMAN);
  const gatesMain = execFileSync("git", ["-C", gatesPath, "rev-parse", "HEAD"], { cwd: tmpdir(), encoding: "utf8" }).trim();
  await store.fileHold({
    productId: product.id,
    hold: "ask",
    title: "Sign a run in to GitHub as fixture-bot by device code",
    body: "Only fixture-bot's own sign-in reads its profile, and no session holds it.",
    action: null,
    check: null,
    steps: [{ text: "Sign in to GitHub as fixture-bot." }, { text: "Open your profile." }],
    working: { wall: "not_invited", platform: "GitHub", why: "GitHub hands a user's token only to that user's own sign-in", tried: "the policy names no key for fixture-bot, and it offers no machine identity" },
    clickOp: {
      effect: "afk's run signs in to GitHub as fixture-bot and runs the gates repo's nightly script.",
      reach: "fixture-bot's GitHub account, read alone",
      undo: "Nothing to undo: the run changes nothing on GitHub",
      platform: "GitHub",
      account: "fixture-bot",
      hosts: [],
      signIn: { kind: "device_code", provider: "GitHub" },
      keeps: [],
      uses: [],
      run: { repo: "gates", commit: gatesMain, path: "click-ops/nightly.sh" },
      approvers: "production",
      approved: null,
    },
    filedBy: BY_HUMAN,
    forTodos: [waiting.ref],
  });
}

// An ask sent back to the ops manager, and an Ops policy trust todo with its
// amendment waiting on you (AFK-3452): what an ask's and a trust todo's own
// pages draw, as AFK-3411's design's boards do.
const { hold: sentBack } = await store.fileHold({
  productId: product.id,
  hold: "ask",
  title: "Accept the fixture mail provider's terms",
  body: "Only the fixture mail provider's account holder can accept its terms, and no session holds that account.",
  action: null,
  check: null,
  steps: [
    { text: "Open the fixture mail provider's dashboard as its account holder." },
    { text: "Accept its terms of service." },
  ],
  working: {
    wall: "named_person",
    platform: "fixture mail provider",
    why: "the fixture mail provider reserves its terms to its account holder",
    tried: "the policy names no key for it, and it offers no machine identity",
  },
  filedBy: BY_HUMAN,
  forTodos: [],
});
await store.sendBackAsk(BY_PLATFORM, sentBack.id, "the account holder is away until next week", "Sent back by the tier's seed: the account holder is away until next week.");
const { hold: trusting } = await store.fileHold({
  productId: product.id,
  hold: "trust",
  title: "Dos may deliver to stg without the ops manager",
  body: "**Why.** Each Do waits for the ops manager to deliver a change it has already proved on its own copy, and stg holds no client's data.",
  action: null,
  check: null,
  filedBy: BY_HUMAN,
  forTodos: [],
});
const trustAmendment = await store.draftAmendment({
  productId: product.id,
  trustTodoId: trusting.id,
  sessionId: null,
  oldString: "- **Spend.** Real tokens, under this tier's own ceiling of one Do.",
  newString: "- **Spend.** Real tokens, under this tier's own ceiling of one Do.\n- **stg.** A Do delivers its own change to stg once that step's evidence is met.",
  replaceAll: false,
});
// Told, as one the ops manager has already been woken for: a boot wakes nobody over it.
await store.markAmendmentTold(trustAmendment.id);

const blocked = await onActivity("Receipts show the plan name");
await endedDo(blocked.id, "Do", 0.18);
await store.setTodoWait(BY_PLATFORM, blocked.id, { on: { kind: "todo", todoId: signIn.id, ref: signIn.ref }, why: `waiting for ${signIn.ref}` });

const parked = await onActivity("The help page links to support");
const parkedDo = await endedDo(parked.id, "Do", 0.12);
// Listed already, as a board holds a stuck item once it has listed it (AFK-6723): a server cools a parked Do
// for `INBOX_STUCK_COOL_MS` from its own first sight unless its push record stands, so a fresh copy's Inbox,
// and the accessibility read that picks its things 2 minutes after boot, would list no stuck session yet.
{
  const listed = new Date().toISOString();
  await store.recordInboxArrival(`stuck:${parked.id}`, null, listed, listed);
}

// Two more live epics over the Activity cards, so the board wears more than
// one colour — each takes the next its rule gives (AFK-617).
const payments = await store.createEpic({ productId: product.id, title: "Taking payment", label: "Payments" });
for (const t of [done, asking, blocked]) await store.setTodoEpic(BY_PLATFORM, t.id, payments.id);
const mail = await store.createEpic({ productId: product.id, title: "Mail from the fixture domain", label: "Mail" });
await store.setTodoEpic(BY_PLATFORM, resting.id, mail.id);

// The Roadmap's figures (AFK-1446). The ask is its epic's, shown in the
// Payments row as yours. An exploration drew one of Payments' todos and
// answered a Do's question, so the row has Dos, answers and a share of the
// exploration that drew it to spend. A won't-do member counts in neither
// done nor left. A loose end a Do filed and closed this week is upkeep's.
// What a session filed here is closed, so no filer wakes at boot.
await store.setTodoEpic(BY_PLATFORM, ask.id, payments.id);
{
  const drew = await store.createSession("product", product.id, "Take payment through the fixture provider");
  await store.setSessionStatus(drew.id, "ended");
  await store.recordSpend({ source: "session", costUsd: 6.3, sessionId: drew.id, at: at(-2 * day) });
  const refunds = await store.createTodo(product.id, "Refunds go back through the fixture provider", { creator: "agent", sessionId: drew.id });
  await store.setTodoReading(refunds.id, READ_AS_FEATURE);
  await store.setTodoEpic(BY_PLATFORM, refunds.id, payments.id);
  // Closed, as everything a session filed here is that isn't meant to wake its filer at boot.
  await store.setTodoState(BY_PLATFORM, refunds.id, "closed", "done");
  await store.appendSessionEvent(drew.id, "questions_routed", { todo: asking.ref, questions: ["Which plan does the test card buy?"] });
  await store.recordSpend({ source: "session", costUsd: 1.4, sessionId: drew.id, at: at(1_000) });
  const cheque = await todo("Pay by cheque");
  await store.setTodoEpic(BY_PLATFORM, cheque.id, payments.id);
  await store.setTodoState(BY_PLATFORM, cheque.id, "closed", "wont_do");
  const loose = await store.createTodo(product.id, "The receipt's footer names the fixture", { creator: "agent", sessionId: parkedDo.id });
  const looseDo = await endedDo(loose.id, "Do", 0.15);
  // Its Verify passed at once (AFK-1748).
  await verified(loose.id, looseDo.id, ["passed"], 0.18);
  await store.setTodoState(BY_PLATFORM, loose.id, "closed", "done");
}

// A Roadmap row to unfold in each state (AFK-1509): a placed epic whose
// todos rest on the clock, wait on another todo, were stopped by a person,
// are queued, wait on a day or a need, and are done. Working is the one state
// only a live Do gives. The queued two are still to be checked, as placed work
// is, and their ask is stamped as sent far ahead, so the schedule queues them
// while the sweep never takes their turn and no boot wakes the ops manager.
{
  const unfolds = await store.createEpic({ productId: product.id, title: "The fixture's pages are found by search", label: "Search" });
  const member = async (title: string) => {
    const t = await todo(title);
    await store.setTodoEpic(BY_PLATFORM, t.id, unfolds.id);
    return t;
  };
  const queued = [await member("Each page has a description for search results"), await member("Product pages carry structured data")];
  await store.askReadiness(queued.map((t) => t.id));
  await store.markReadinessWoken(queued.map((t) => t.id), "2999-01-01T00:00:00.000Z");
  const resubmit = await member("The sitemap is resubmitted once search has read it");
  await store.setTodoOnActivity(BY_PLATFORM, resubmit.id, true);
  await endedDo(resubmit.id, "Do", 0.19);
  await store.setTodoRest(BY_PLATFORM, resubmit.id, { at: at(4 * day + 3 * 60 * 60 * 1000), why: "search reads a sitemap within a few days", for: "proving" });
  const canonical = await member("Canonical links on paged lists");
  await store.setTodoOnActivity(BY_PLATFORM, canonical.id, true);
  await endedDo(canonical.id, "Do", 0.11);
  await store.setTodoWait(BY_PLATFORM, canonical.id, { on: { kind: "todo", todoId: queued[0].id, ref: queued[0].ref }, why: `waiting for ${queued[0].ref}` });
  const stopped = await member("A search box in the header");
  await store.setTodoState(BY_PLATFORM, stopped.id, "closed", "done");
  await store.setTodoState(BY_PLATFORM, stopped.id, "open");
  const dated = await member("Read the first week of search traffic");
  await store.setTodoSurfacesOn(BY_PLATFORM, dated.id, dateIn(3));
  const needing = await member("Search snippets show the price");
  await store.addTodoNeed(BY_PLATFORM, needing.id, queued[1].id);
  for (const title of ["The fixture's pages are indexable", "robots.txt allows the public pages"]) {
    const t = await member(title);
    await store.setTodoState(BY_PLATFORM, t.id, "closed", "done");
  }
  // Two milestones (AFK-2903), rows of the order at its top since AFK-3591,
  // each holding its needs: one in this epic, the lowest placed row, one a
  // person's todo in no item, one in upkeep, and one the two share, which
  // goes with the higher. Each is still to be checked, its ask stamped as
  // sent far ahead, as the queued two are, so Backlog lists them first while
  // no boot starts them. The upkeep one, filed by an ended Do, waits on the
  // iced todo, which never closes, so it wakes nobody either.
  const late = await member("The launch page lists the fixture's plans");
  const unplaced = await todo("The fixture's status page goes public");
  const shared = await todo("The fixture's domain serves over HTTPS");
  const upkeep = await store.createTodo(product.id, "The fixture's error page names its support address", { creator: "agent", sessionId: parkedDo.id });
  await store.setTodoReading(upkeep.id, READ_AS_FEATURE);
  await store.addTodoNeed(BY_PLATFORM, upkeep.id, iced.id);
  const own = await todo("The first order emails its receipt");
  const opens = await todo("Milestone: the fixture opens to the public");
  const sells = await todo("Milestone: the fixture takes its first order");
  for (const need of [late, unplaced, upkeep, shared]) await store.addTodoNeed(BY_PLATFORM, opens.id, need.id);
  for (const need of [shared, own]) await store.addTodoNeed(BY_PLATFORM, sells.id, need.id);
  await store.setMilestone(BY_PLATFORM, opens.id, true);
  await store.setMilestone(BY_PLATFORM, sells.id, true);
  // Marked, a milestone waits in Not placed yet until someone places it (AFK-3591): here, at the top.
  await store.placeRow(BY_PLATFORM, product.id, `milestone:${sells.id}`, "front");
  await store.placeRow(BY_PLATFORM, product.id, `milestone:${opens.id}`, "front");
  // Fourteen days behind each (AFK-2905), so the strip's ETAs read as a hand
  // walk says: the first converges, its needs closing with few joining, and
  // reads Likely; the second doesn't, one need joining every day and one
  // closing on ten of them, and reads No date yet, with its earliest date.
  // Each was a milestone twenty days back, so both move from a week ago.
  const backdate = async (todoId: string, daysAgo: { filed: number; closed?: number }) => {
    await connection.db.prepare("UPDATE todos SET created_at = ?, updated_at = ? WHERE id = ?").run(at(-daysAgo.filed * day), at(-daysAgo.filed * day), todoId);
    if (daysAgo.closed !== undefined) await connection.db.prepare("UPDATE todos SET closed_at = ? WHERE id = ?").run(at(-daysAgo.closed * day), todoId);
  };
  const added = async (todoId: string, needId: string, daysAgo: number) =>
    await connection.db.prepare("UPDATE todo_needs SET added_at = ?, created_at = ? WHERE todo_id = ? AND needs_todo_id = ?").run(at(-daysAgo * day), at(-daysAgo * day), todoId, needId);
  for (const need of [late, unplaced, upkeep, shared]) await added(opens.id, need.id, 20);
  for (const need of [shared, own]) await added(sells.id, need.id, 20);
  await added(upkeep.id, iced.id, 20);
  const history: string[] = [];
  const need = async (milestone: Todo, title: string, daysAgo: { filed: number; closed?: number }) => {
    const t = await todo(title);
    await store.addTodoNeed(BY_PLATFORM, milestone.id, t.id);
    if (daysAgo.closed !== undefined) await store.setTodoState(BY_PLATFORM, t.id, "closed", "done");
    else history.push(t.id);
    await backdate(t.id, daysAgo);
    await added(milestone.id, t.id, daysAgo.filed);
    return t;
  };
  const closes = [1, 3, 2, 0, 2, 3, 1, 2, 2, 1, 3, 2, 0, 2];
  for (const [k, n] of closes.entries()) for (let i = 0; i < n; i++) await need(opens, `Launch check ${k + 1}.${i + 1} passes`, { filed: 20, closed: k + 1 });
  for (const k of [3, 9]) await need(opens, `Launch check ${k} has a follow-up`, { filed: k });
  for (let k = 1; k <= 14; k++) {
    await need(sells, `Order flow step ${k} is specified`, { filed: k });
    if (k <= 10) await need(sells, `Order flow step ${k} is built`, { filed: 20, closed: k });
  }
  const lane = [late, unplaced, upkeep, shared, own, opens, sells, ...history.map((id) => ({ id }))].map((t) => t.id);
  await store.askReadiness(lane);
  await store.markReadinessWoken(lane, "2999-01-01T00:00:00.000Z");
  // The rest are checked: placed, an unchecked one would wake the ops manager at boot.
  await store.markReadinessChecked([resubmit, canonical, stopped, dated, needing].map((t) => t.id));
  await store.placeRow(BY_PLATFORM, product.id, `epic:${unfolds.id}`);
}

// Spend off a session too, over the last few days.
for (const [daysAgo, costUsd] of [[1, 0.02], [2, 0.05], [4, 0.03]] as const) {
  await store.recordSpend({ source: "classifier", at: at(-daysAgo * day), costUsd, label: "todo kind", productId: product.id });
}

// A client-wide exploration's turn, which Spend and Metrics count at the
// client and at no product (AFK-914), and the default account's readings:
// the week Spend steps through, and the window Settings › Model accounts
// headlines. Without a reading Spend has no week to show.
const { PERSONAL_CLIENT_ID } = await import("../src/lib/store");
{
  const s = await store.createSession("client", PERSONAL_CLIENT_ID, "Weigh the client's products together");
  const result = await store.appendSessionEvent(s.id, "sdk", { type: "result", subtype: "success", total_cost_usd: 0.37, result: "Done." });
  await store.appendSessionEvent(s.id, "session_ended", { by: "finished" });
  await store.setSessionStatus(s.id, "ended");
  await store.recordTurnSpend({ sessionId: s.id, eventSeq: result.seq, cumUsd: 0.37, accountId: "default", label: "client exploration" });
}
await store.recordLimitReadings([
  { accountId: "default", at: at(-4 * day), window: "seven_day", resetsAt: at(3 * day), utilization: 0.05 },
  { accountId: "default", at: at(-60 * 1000), window: "seven_day", resetsAt: at(3 * day), utilization: 0.42 },
  { accountId: "default", at: at(-60 * 1000), window: "five_hour", resetsAt: at(2 * 60 * 60 * 1000), utilization: 0.18 },
]);

const deck = await store.createDeck(product.id);

// A design on the fixture product (AFK-845), so a design link and a share link
// can be opened before any session has drawn one: the hub's door is proved
// with it (AFK-810), where no session runs.
const { hashOf } = await import("../src/lib/designs");
// It is drawn as a design's page reads (AFK-11927): two desk boards, a phone
// board and a page board, general notes that wrap, and one board note of
// about 3,900 characters, the longest published in the 30 days to 29 Nov
// 2026, so a copy shows a long note never squeezes the board above it.
const fixtureBoard = (title: string, w: number, h: number) =>
  Buffer.from(
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
      `<body style="font:16px system-ui;margin:0;padding:32px;width:${w}px;height:${h}px;box-sizing:border-box;border:4px solid #888">` +
      `<h1>${title}</h1><p>Seeded by scripts/seed-tier.mts. Nothing here is real. This board is ${w} × ${h}.</p></body></html>`,
  );
const fixtureBoards = [
  { file: "index.html", title: "Fixture", frame: "desk" as const, w: 1440, h: 900 },
  { file: "desk/orders.html", title: "Fixture's orders at the desk", frame: "desk" as const, w: 1440, h: 900 },
  { file: "phone.html", title: "Fixture on a phone", frame: "phone" as const, w: 390, h: 844 },
  { file: "receipt.html", title: "Fixture's printed receipt", frame: "page" as const, w: 794, h: 1123 },
];
const longNote = [
  "**What this board shows.** The fixture's front page at the desk, as a person arriving cold first sees it. Nothing here is real: the words stand in for a note a session writes beside a board it drew, at the length the longest such note reached.",
  ...Array.from(
    { length: 10 },
    (_, i) =>
      `Paragraph ${i + 2}. A long note runs on under its board, and the page scrolls past it as one document rather than in a box of its own. ` +
      "Its words wrap at the prose's measure, about 72 characters, however wide the column, so a line stays easy to follow at the desk and on a phone. " +
      "The board above keeps its full width and its height whatever the note's length.",
  ),
].join("\n\n");
const { design: fixtureDesign } = await store.publishDesign({
  owner: { productId: product.id },
  manifest: {
    title: "Fixture design",
    boards: fixtureBoards,
    // Notes as a claude.ai canvas's stickies import them (AFK-926): a heading
    // line, paragraphs and bullets, which the design page renders as
    // markdown; and a one-liner, which reads as plain text did.
    notes: [
      { text: "A one-line general note." },
      {
        text:
          "**Why this board**\n\nAn imported sticky runs to several paragraphs. This is the second.\n\n" +
          "- the first bullet\n- the second bullet",
      },
      {
        text:
          "A general note long enough to wrap at every width: it says what the design is for, who drew it and why, " +
          "and what changed since the version before, in the words a person reads before the boards.",
      },
      { board: "index.html", text: "A one-line caption on the board." },
      { board: "index.html", text: "Open questions\n\nWhat a caption with a blank line in it looks like.\n\n- one\n- two" },
      { board: "index.html", text: longNote },
      { board: "desk/orders.html", text: "The second board, which a Fixture todo's design: link names." },
      { board: "phone.html", text: "The same page on a phone, drawn at its own 390." },
      { board: "receipt.html", text: "A page board, at paper size." },
    ],
  },
  files: fixtureBoards.map((b) => {
    const bytes = fixtureBoard(b.title, b.w, b.h);
    return { path: b.file, hash: hashOf(bytes), mediaType: "text/html", bytes };
  }),
  note: "The fixture's design",
  sessionId: null,
});
// A todo whose body links the design's second board (AFK-11927), closed so it
// starts no Do and wakes no role on a copy; its page still draws the link.
{
  const linked = await store.createTodo(
    product.id,
    "Read the fixture design's second board",
    BY_HUMAN,
    `The orders board is [the second board](design:${fixtureDesign.id}#desk/orders.html) of the fixture's design.`,
  );
  await store.setTodoState(BY_PLATFORM, linked.id, "closed", "done");
}

// The rest of what fills that todo's side column (AFK-3451): its ended Do,
// an attached document and a design of its own.
await endedDo(remembered.id, `Do ${remembered.ref}: ${remembered.title}`, 0.42);
await store.createDoc(
  { todoId: remembered.id },
  "How long a session lasts",
  "# How long a session lasts\n\nSeven days from the last visit, renewed on each one. Nothing here is real.",
);
{
  const page = Buffer.from(
    '<!doctype html><html><head><meta charset="utf-8"><title>Remembered</title></head>' +
      '<body style="font:16px system-ui;margin:32px"><h1>Still signed in</h1>' +
      "<p>Seeded by scripts/seed-tier.mts. Nothing here is real.</p></body></html>",
  );
  await store.publishDesign({
    owner: { todoId: remembered.id },
    manifest: { title: "Still signed in", boards: [{ file: "index.html", title: "Still signed in", frame: "desk", w: 1280, h: 800 }], notes: [] },
    files: [{ path: "index.html", hash: hashOf(page), mediaType: "text/html", bytes: page }],
    note: "The remembered sign-in",
    sessionId: null,
  });
}

// The product manager's Roadmap (AFK-7857), long enough to run past the
// card's fold at 1280 and at 390, with refs under it: each names a todo
// seeded above, so its pill opens one that exists. Tab through the card on
// the product manager's page opens the fold while a ref has focus.
{
  const refs = (await store.listTodosForProduct(product.id)).map((t) => t.ref).slice(0, 12);
  const at = (i: number) => refs[i % refs.length];
  await store.createDoc(
    { productId: product.id, roleJob: "product_manager" },
    "Roadmap",
    [
      "# Roadmap",
      "",
      "Fixture's way from a guestbook to a shop that takes orders, milestone by milestone. Nothing here is real: the tier seeds it so the card's fold has something to fold.",
      "",
      ...["Orders taken", "Receipts that read well", "Refunds", "Deliveries", "The kitchen's queue", "Accounts"].flatMap((m, i) => [
        `## ${i + 1}. ${m}`,
        "",
        `What this milestone gives a guest, and why it comes here: the work before it has to land first, so ${at(2 * i)} opens it and ${at(2 * i + 1)} closes it. Until then the guest sees the last milestone's pages as they were.`,
        "",
        `- Done when a guest can see it on prd, as ${at(2 * i + 1)} says.`,
        "- Read the week's figures before the next milestone starts.",
        "",
      ]),
    ].join("\n"),
  );
}

// query_history's fixture (AFK-652): a stand-in for product afk, whose
// sessions read the whole tier as the platform role and whose transcript the
// scoped role never sees, and a second client, whose rows a Fixture
// exploration (scoped to Personal) never sees. The stand-in's tech lead is on
// (below), so the tier routes questions as afk does; the clocks that read the
// running server still start nothing, since on the tier a wake a clock makes
// is recorded rather than started (`tierWakeQuiet`, AFK-2459).
const platformStandIn = await store.createProduct("afk", {
  ask: "A stand-in for afk itself on the tier, so query_history's platform role and its refusals can be driven.",
  todoPrefix: "AFKT",
});
// The real board's longest unbroken word in a title, a path of 65 characters (AFK-10685): a box sized by its words
// is measured as the real board draws it. AFKT-1, the check's todo page, and the design on it carry it.
const LONG_PATH = "deploy/cell/chart/templates/session-pods-forwarder-admission.yaml";
const platformTodo = await store.createTodo(platformStandIn.id, `${LONG_PATH} holds the platform's own work, which other clients never read`, BY_HUMAN);
await endedDo(platformTodo.id, "Do", 0.05);
// One of the stand-in's earliest todos, closed before the rest of its closed work, that sits in an epic homed on
// Other's product (AFK-2848): the accessibility check opens the stand-in's own epic all the same, and the Closed
// list draws the newest first, so no list the check reads draws this row.
const heldElsewhere = await store.createTodo(platformStandIn.id, "Early work in another client's epic", BY_HUMAN);
await store.setTodoState(BY_PLATFORM, heldElsewhere.id, "closed", "done");
// The stand-in's design, which a stored question below pins (AFK-3575).
let standInDesign = "";
// Every place the accessibility check reads draws its own on the stand-in (AFK-2722): Todos' Icebox and
// Scheduled have rows, so neither falls back to Open, and the pages of one thing have a document of afk's own,
// in a folder, and a design on one of its todos to be read at. The scheduled ones surface well after the seed is
// a week old, when it is made afresh. None names a filing session, so the boot stays quiet.
{
  const iced: Todo[] = [];
  for (const title of ["A dark theme for the board", "Todos sorted by age", "A board's own favicon"]) {
    const t = await store.createTodo(platformStandIn.id, title, BY_HUMAN, "Not work now: in the icebox until someone thaws it.");
    await store.setTodoIced(BY_PLATFORM, t.id, true);
    iced.push(t);
  }
  const scheduled: Todo[] = [];
  for (const [title, days] of [["Renew the stand-in's certificate", 60], ["Read the quarter's spend again", 75], ["Retire the old release notes", 90]] as const) {
    const t = await store.createTodo(platformStandIn.id, title, BY_HUMAN, "Work from the day it surfaces on.");
    await store.setTodoSurfacesOn(BY_PLATFORM, t.id, dateIn(days));
    scheduled.push(t);
  }
  await store.createDoc(
    { productId: platformStandIn.id },
    "How the stand-in is laid out",
    [
      "# How the stand-in is laid out",
      "",
      `The stand-in's own work starts at ${platformTodo.ref}. ${iced[0].ref} waits in the icebox, and ${scheduled[0].ref} surfaces on a day of its own.`,
      "",
      "| Place | What it holds |",
      "| --- | --- |",
      `| Icebox | ${iced.map((t) => t.ref).join(", ")} |`,
      `| Scheduled | ${scheduled.map((t) => t.ref).join(", ")} |`,
      "",
      "```sh",
      "AFK_TIER_RESEED=1 npx tsx scripts/seed-tier.mts",
      "```",
    ].join("\n"),
    "architecture",
    null,
    { description: "Where the stand-in's own work sits: its first todo, the icebox and the scheduled todos." },
  );
  // A tree to read descriptions in (AFK-1970): a root document, a long title
  // that wraps on a phone, a folder a level down, and one written before
  // descriptions, which shows its title alone.
  for (const [title, folder, description] of [
    ["Overview", "", "What the stand-in is, the parts it is made of, and where each part is written up."],
    [
      "0001 A branch lands through the lander, which checks main's own checks in containers before it fast-forwards",
      "adr",
      "How a branch lands: one queue per repo, main's checks in containers, then a fast-forward.",
    ],
    ["0002 Sessions clone from the board and push only under their own ref", "adr", "Where a session's clone comes from, and the one place it may push."],
    ["Session lifecycle", "architecture/sessions", "How a session starts, waits, is revived and ends, and what it holds at each step."],
    ["Glossary", "", ""],
  ] as const) {
    await store.createDoc({ productId: platformStandIn.id }, title, `# ${title}\n\nA document of the stand-in's tree.`, folder, null, { description });
  }
  const page = Buffer.from(
    '<!doctype html><html><head><meta charset="utf-8"><title>Stand-in</title></head>' +
      '<body style="font:16px system-ui;margin:32px"><h1>The stand-in\'s design</h1>' +
      "<p>Seeded by scripts/seed-tier.mts. Nothing here is real.</p></body></html>",
  );
  standInDesign = (await store.publishDesign({
    owner: { todoId: platformTodo.id },
    manifest: {
      title: "The stand-in's board",
      boards: [{ file: "index.html", title: "Stand-in", frame: "desk", w: 1280, h: 800 }],
      notes: [{ text: "A one-line general note." }, { board: "index.html", text: "A one-line caption on the board." }],
    },
    files: [{ path: "index.html", hash: hashOf(page), mediaType: "text/html", bytes: page }],
    note: "The stand-in's design",
    sessionId: null,
  })).design.id;
}
// The stand-in's architect, just switched on, with its first drawing waiting in the Inbox (AFK-3549), so the
// accessibility check reads the Architect page reviewing it, as afk's own read on 29 Oct 2026. The drawing is the
// stand-in's, not afk's: nothing here is real. The tier's clocks start no session, so nothing redraws it.
{
  await store.setProductRole(platformStandIn.id, "architect", true);
  const trust = await store.createTodo(
    platformStandIn.id,
    "The stand-in as it stands: who uses it, what it runs, and where",
    BY_HUMAN,
    [
      "Drawn from the stand-in's two repos and one of its documents, *How the stand-in is laid out*. Every part says what shows it exists.",
      "",
      "- *How the stand-in is laid out* names no store; the repos show one, so it is drawn.",
      "- No relationship with another product is recorded yet, so Context draws none.",
    ].join("\n"),
  );
  // A trust todo, as `create_doc` files a first draft on one.
  await store.setTodoHold(trust.id, "trust", null, null);
  await store.draftAmendment({
    productId: platformStandIn.id,
    trustTodoId: trust.id,
    sessionId: null,
    oldString: "",
    newString: [
      "# Architecture",
      "",
      "The integration tier's stand-in for afk. Nothing here is real.",
      "",
      "## Context",
      "```mermaid",
      "C4Context",
      "  title The stand-in: who uses it and what it talks to",
      '  Person(people, "A client\'s people", "Answer asks and place work")',
      '  System(standin, "afk", "The stand-in board")',
      '  System_Ext(models, "Model providers", "Run sessions")',
      '  Rel(people, standin, "Answer and place work on", "HTTPS")',
      '  Rel(standin, models, "Runs sessions on", "HTTPS")',
      "```",
      "",
      "| Alias | Name | What it is | Evidence |",
      "|---|---|---|---|",
      "| people | A client's people | Who decides | A person: none |",
      "| standin | afk | The board | `image:afk/images/hub/Dockerfile` |",
      "| models | Model providers | Where sessions run | `egress:models.example:443` |",
      "",
      "## Containers",
      "```mermaid",
      "C4Container",
      "  title The stand-in: what it runs and stores",
      '  System_Boundary(afk, "afk") {',
      '    Container(server, "Server", "Next.js", "The board and its tools")',
      '    Container(runner, "Runner", "Node 24", "One per session")',
      '    ContainerDb(store, "Store", "Postgres 18", "Todos, sessions and documents")',
      "  }",
      '  Rel(server, store, "Reads and writes", "SQL")',
      '  Rel(runner, server, "Says hello to", "HTTP")',
      "```",
      "",
      "| Alias | Name | What it is | Evidence |",
      "|---|---|---|---|",
      "| server | Server | The board and its tools | `image:afk/images/hub/Dockerfile` |",
      "| runner | Runner | One per session | `image:afk/images/runner/Dockerfile` |",
      "| store | Store | Todos, sessions and documents | `chart:afk/k8s/afk-pg` |",
      "",
      "## Deployment",
      "```mermaid",
      "C4Deployment",
      "  title The stand-in: where each part runs",
      '  Deployment_Node(mac, "A Mac", "macOS") {',
      '    Container(server_d, "Server", "Next.js", "One process")',
      '    ContainerDb(store_d, "Store", "Postgres 18", "In a VM")',
      "  }",
      '  Rel(server_d, store_d, "Reads and writes", "SQL")',
      "```",
      "",
      "| Alias | Name | What it is | Evidence |",
      "|---|---|---|---|",
      "| server_d | Server | One process | `image:afk/images/hub/Dockerfile` |",
      "| store_d | Store | In a VM | `chart:afk/k8s/afk-pg` |",
    ].join("\n"),
    replaceAll: false,
    document: "architect",
    creates: true,
  });
}
// Its installation (AFK-1659), at afk's own size (AFK-1672): an `afk` repo of 600 commits and an `afk-deploy` repo
// of 300 more, each moving the `afk.commit` pin on, and seven one-step chains, each naming the verified and range gates,
// as afk's installation pieces do. hub-infra and hub-bundle are on the Terraform stub; the other five are Helm
// releases running afk's scripts at the pin, which nobody delivers. hub-infra received the first commit; main
// has moved on since, unasked, so every row has a move whose verified gate reads hundreds of commits of both
// repos. Every commit carries a tech lead pass recorded as per-commit review had it (one in five as the fix of a
// fail), which `verified` counts as history since AFK-1751, so only the range review waits.
{
  await store.createProductRepo(platformStandIn.id, "afk-deploy");
  await store.createProductRepo(platformStandIn.id, "afk");
  await store.setProductRole(platformStandIn.id, "tech_lead", true);
  const repos = (await store.getProduct(platformStandIn.id))!.repos;
  const dPath = repos.find((r) => r.name === "afk-deploy")!.localPath;
  const aPath = repos.find((r) => r.name === "afk")!.localPath;
  const asTier = { ...process.env, GIT_AUTHOR_NAME: "afk tier", GIT_AUTHOR_EMAIL: "tier@afk.invalid", GIT_COMMITTER_NAME: "afk tier", GIT_COMMITTER_EMAIL: "tier@afk.invalid" };
  const inRepo = (dir: string) => (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { cwd: tmpdir(), encoding: "utf8", env: asTier }).trim();
  const dgit = inRepo(dPath);
  const agit = inRepo(aPath);
  // Commits in bulk onto main, one file changed in each: fast-import, since hundreds of `git commit`s take minutes.
  const bulk = (dir: string, n: number, change: (i: number) => [string, string], subject: (i: number) => string): string[] => {
    const git = inRepo(dir);
    let from = "";
    try {
      from = git("rev-parse", "--verify", "--quiet", "HEAD");
    } catch {
      // An unborn main: the first commit has no parent.
    }
    const now = Math.floor(Date.now() / 1000) - n * 60;
    let stream = "";
    for (let i = 0; i < n; i++) {
      const [file, text] = change(i);
      const msg = subject(i);
      stream += `commit refs/heads/main\nmark :${i + 1}\ncommitter afk tier <tier@afk.invalid> ${now + i * 60} +0000\ndata ${Buffer.byteLength(msg)}\n${msg}\n`;
      stream += i ? `from :${i}\n` : from ? `from ${from}\n` : "";
      stream += `M 644 inline ${file}\ndata ${Buffer.byteLength(text)}\n${text}\n`;
    }
    execFileSync("git", ["-C", dir, "fast-import", "--quiet", "--force"], { cwd: tmpdir(), input: stream, env: asTier });
    git("reset", "-q", "--hard", "main");
    return git("rev-list", "--reverse", `${from ? `${from}..` : ""}main`).split("\n");
  };
  mkdirSync(aPath, { recursive: true });
  agit("init", "-q", "-b", "main");
  const afk = bulk(aPath, 600, (i) => ["CHANGES.md", `afk stand-in change ${i}\n`], (i) => `afk stand-in: change ${i + 1} of 600`);
  for (const dir of ["hub", "bundle"]) mkdirSync(path.join(dPath, dir), { recursive: true });
  writeFileSync(path.join(dPath, "README.md"), "# afk-deploy, a stand-in\n\nThe tier's stand-in for afk's installation (AFK-1659). Nothing here is real.\n");
  writeFileSync(path.join(dPath, "hub", "main.tf"), 'resource "fixture_bucket" "hub" {\n  name = "stand-in-hub"\n}\n');
  writeFileSync(path.join(dPath, "bundle", "main.tf"), 'resource "fixture_bucket" "bundle" {\n  name = "stand-in-bundle"\n}\n');
  writeFileSync(path.join(dPath, "afk.commit"), `${afk[0]}\n`);
  dgit("init", "-q", "-b", "main");
  dgit("add", ".");
  dgit("commit", "-q", "-m", "afk-deploy stand-in: the hub and its bundle");
  const first = dgit("rev-parse", "HEAD");
  const pieces = [
    { name: "hub-infra", directory: "hub", artefact: "the hub's Terraform" },
    { name: "hub-bundle", directory: "bundle", artefact: "the cluster's base charts" },
  ];
  for (const piece of pieces) {
    await store.putDeliveryTarget(platformStandIn.id, piece.name, {
      kind: "terraform",
      api: "stub://tfc",
      organization: "fixture",
      workspace: `${tier}-afk-${piece.name}`,
      repo: "afk-deploy",
      directory: piece.directory,
      credential: path.join(secrets, "tfc-token"),
      config: null,
      health: null,
    });
  }
  const helm = [
    { name: "hub", artefact: "the hub" },
    { name: "devsquad-cell-fence", artefact: "a client's cell fence" },
    { name: "fixture-cell-fence", artefact: "the fixture cell's fence" },
    { name: "globex-cell-fence", artefact: "another client's cell fence" },
    { name: "globex-cell-infra", artefact: "another client's cell Terraform" },
  ];
  for (const piece of helm) {
    await store.putDeliveryTarget(platformStandIn.id, piece.name, {
      kind: "helm",
      repo: "afk-deploy",
      script: `deploy/stand-in/install.sh ${piece.name}`,
      // A context no cluster has: nobody may deliver here, and an attempt fails at its diff.
      context: `${tier}-afk-stand-in`,
      credential: null,
      health: null,
      source: { repo: "afk", pin: "afk.commit" },
    });
  }
  for (const piece of [...pieces, ...helm]) {
    await store.putDeliveryChain(platformStandIn.id, piece.name, { artefact: piece.artefact, steps: [{ target: piece.name, gates: [{ gate: "verified" }, { gate: "range" }] }] }, "afk-deploy", first);
  }
  const received = await store.recordEvaluation({
    productId: platformStandIn.id,
    target: "hub-infra",
    version: first,
    changes: [{ adapter: "terraform" as const, what: "fixture_bucket.hub", where: `${tier}-afk-hub-infra`, from: null, to: "create" }],
    changeText: "[terraform] fixture_bucket.hub: create",
    pins: {},
    sessionId: null,
    job: "ops_manager",
    evidence: [],
  });
  const yesterday = new Date(Date.now() - 24 * 3_600_000).toISOString();
  await store.updateDelivery(received.id, { state: "delivered", what: "the stand-in hub", judgement: "seeded (AFK-1659)", confirmedAt: yesterday, finishedAt: yesterday });
  writeFileSync(path.join(dPath, "hub", "main.tf"), 'resource "fixture_bucket" "hub" {\n  name = "stand-in-hub-2"\n}\n');
  dgit("commit", "-qam", "afk-deploy stand-in: rename the hub's bucket");
  const deploy = [first, dgit("rev-parse", "HEAD"), ...bulk(dPath, 300, (i) => ["afk.commit", `${afk[(i + 1) * 2 - 1]}\n`], (i) => `afk-deploy stand-in: the hub runs afk change ${(i + 1) * 2}`)];
  for (const [repo, shas] of [["afk", afk], ["afk-deploy", deploy]] as const) {
    for (const [i, sha] of shas.entries()) {
      const fix = i % 5 === 4 ? shas[Math.min(shas.length - 1, i + 3)] : null;
      await store.recordVerdict({ productId: platformStandIn.id, repo, sha, role: "tech_lead", verdict: "pass", note: "the tier's stand-in", sessionId: null, fixedBy: fix, replacedNote: fix ? "a stand-in fail, since fixed" : null });
    }
  }
  // afk's release copied to an outside registry (AFK-12419): the hub on production and ghcr, a registry target, on
  // the released rung after it in chain hub, held by the watched and published gates, with public-repo publishing
  // afk. Three versions each name a release in hub/release.json: the first, refused at ghcr as a rollback; the
  // second, which ghcr copied; the third, which the hub ran past its watch a while ago and which waits at ghcr on
  // published, since public-repo's mirror holds only the second. The hub's probe readings over that watch stay
  // within the stand-in's Quality register, so watched is met, read live as the gate reads it.
  const copies = [afk[539], afk[559], afk[579]];
  const digestOf = (s: string) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
  const released: string[] = [];
  for (const [i, commit] of copies.entries()) {
    const short = commit.slice(0, 12);
    const image = (name: string) => ({ from: `release/${name}`, digest: digestOf(`${name} ${commit}`), to: `afk/${name}`, tag: short, signature: digestOf(`${name}'s signature ${commit}`) });
    writeFileSync(path.join(dPath, "hub", "release.json"), `${JSON.stringify({ commit, cell: "fixture", images: ["hub", "runner", "default", "builder", "shell"].map(image), chart: null }, null, 2)}\n`);
    writeFileSync(path.join(dPath, "afk.commit"), `${commit}\n`);
    dgit("add", ".");
    dgit("commit", "-qm", `afk-deploy stand-in: the hub runs afk's release ${i + 1} of 3`);
    released.push(dgit("rev-parse", "HEAD"));
  }
  for (const sha of released) {
    await store.recordVerdict({ productId: platformStandIn.id, repo: "afk-deploy", sha, role: "tech_lead", verdict: "pass", note: "the tier's stand-in", sessionId: null, fixedBy: null, replacedNote: null });
  }
  await store.putDeliveryTarget(platformStandIn.id, "hub", {
    kind: "helm",
    repo: "afk-deploy",
    script: "deploy/stand-in/install.sh hub",
    context: `${tier}-afk-stand-in`,
    credential: null,
    health: null,
    source: { repo: "afk", pin: "afk.commit" },
    place: { installation: "the stand-in's hub", rung: "production", group: "afk" },
  });
  await store.putDeliveryTarget(platformStandIn.id, "ghcr", {
    kind: "registry",
    repo: "afk-deploy",
    from: "hub",
    images: { repo: "afk", from: { release: "hub/release.json#commit" } },
    host: "ghcr.io",
    prefix: "afk-releases/afk",
    user: "afk-releases-push",
    // A file that doesn't exist: nobody delivers here, and an attempt fails at its token.
    token: path.join(secrets, "afk-releases-push-token"),
    place: { installation: "afk-releases on GitHub", rung: "released", group: "afk" },
  });
  await store.putDeliveryTarget(platformStandIn.id, "public-repo", { kind: "publish", repo: "afk", to: "stub://afk-releases/afk", branch: "main" });
  await store.putDeliveryChain(
    platformStandIn.id,
    "hub",
    { artefact: "the hub", steps: [{ target: "hub", gates: [{ gate: "verified" }, { gate: "range" }] }, { target: "ghcr", gates: [{ gate: "watched" }, { gate: "published", target: "public-repo" }] }] },
    "afk-deploy",
    first,
  );
  const standInPolicy = await store.createDoc(
    { productId: platformStandIn.id, roleJob: "ops_manager" },
    OPS_POLICY_TITLE,
    [
      "# Ops policy",
      "",
      "The integration tier's afk stand-in. Everything here is local, and nobody delivers here.",
      "",
      "- **Delivered places** (AFK-12419): `hub`, then `ghcr`, which copies each released version to an outside registry once the hub has run it past its watch and `public-repo` has published its afk commit.",
      "",
      "```ops-schedule",
      "watch: 2h",
      "deliver: hub by ops_manager",
      "deliver: ghcr by ops_manager",
      "```",
    ].join("\n"),
  );
  await store.setDocAccepted(standInPolicy.id, true);
  const { QUALITY_REGISTER_TITLE: standInRegister } = await import("../src/lib/domain/sessions");
  const register = await store.createDoc(
    { productId: platformStandIn.id, roleJob: "tech_lead" },
    standInRegister,
    "The afk stand-in's qualities, which the watched gate holds the hub to.\n\n`targets: Q1 800 ms p95; Q2 2 s p95; Q5 1% of a route's requests`\n",
  );
  await store.setDocAccepted(register.id, true);
  const hours = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
  const delivered = async (target: string, version: string, at: string, pins: Record<string, string> = {}) => {
    const d = await store.recordEvaluation({ productId: platformStandIn.id, target, version, changes: [], changeText: "", pins, sessionId: null, job: "ops_manager", evidence: [] });
    await store.updateDelivery(d.id, { state: "delivered", what: `afk's release, to ${target}`, judgement: "seeded (AFK-12419)", confirmedAt: at, finishedAt: at });
  };
  await delivered("hub", released[1], hours(30));
  await delivered("ghcr", released[1], hours(26), { afk: copies[1], public: "" });
  const rollback = await store.recordEvaluation({ productId: platformStandIn.id, target: "ghcr", version: released[0], changes: [], changeText: "(not evaluated: ghcr refused it)", pins: {}, sessionId: null, job: "ops_manager", evidence: [] });
  await store.updateDelivery(rollback.id, {
    state: "refused",
    judgement: `a registry takes nothing back, so ghcr copies only versions after the last it copied: afk ${copies[0].slice(0, 7)} doesn't descend from afk ${copies[1].slice(0, 7)}`,
    finishedAt: hours(20),
  });
  await delivered("hub", released[2], hours(5));
  // The hub's probe over the watch after the third release and since: an answer a minute, each well within the register.
  const tallies = [];
  for (let h = 5; h >= 0; h--) {
    const hour = new Date(Math.floor((Date.now() - h * 3_600_000) / 3_600_000) * 3_600_000).toISOString();
    const histogram = new Array<number>(80).fill(0);
    histogram[23] = 60;
    tallies.push({ productId: platformStandIn.id, target: "hub", url: "https://stand-in-hub.invalid/api/health", hour, version: released[2], status: "200", requests: 60, errors: 0, histogram, bytes: 0, bytesMax: 0 });
  }
  await store.addPlaceTallies(tallies);
  // ghcr's evaluation of the third release, waiting on its gates as judgeChain records them: watched met, published not yet.
  await store.recordEvaluation({
    productId: platformStandIn.id,
    target: "ghcr",
    version: released[2],
    changes: [{ adapter: "image" as const, what: `afk-releases/afk/hub:${copies[2].slice(0, 12)}`, where: "ghcr.io", from: null, to: digestOf(`hub ${copies[2]}`).slice(0, 19) }],
    changeText: `[image] afk-releases/afk/hub:${copies[2].slice(0, 12)} in ghcr.io: + ${digestOf(`hub ${copies[2]}`).slice(0, 19)}`,
    pins: { afk: copies[2], public: "" },
    sessionId: null,
    job: "ops_manager",
    evidence: [
      { key: "watched", label: `watched: hub stayed within the register's Q1 800 ms p95, Q2 2 s p95 and Q5 1% of a route's requests for the watch after ${released[2].slice(0, 7)}: 1 route read`, met: true, overridable: true },
      { key: "published", label: `published: public-repo hasn't published afk ${copies[2].slice(0, 7)} yet`, met: false, overridable: true },
    ],
  });
  const { bareRepoPath: dBare, prepareBare: dPrepare } = await import("../src/lib/git-remote");
  const slug = (await store.getProduct(platformStandIn.id))!.slug;
  await dPrepare(dBare(slug, "afk"), aPath);
  await dPrepare(dBare(slug, "afk-deploy"), dPath);
  // public-repo's mirror: one root commit cut at the second release's afk commit, as publish.ts writes it, so that
  // release has a public commit and the third has none yet.
  const mirror = execFileSync("git", ["-C", dBare(slug, "afk"), "commit-tree", `${copies[1]}^{tree}`, "-m", `afk, published from one clean root\n\nPublished-from: ${copies[1]}\n`], { encoding: "utf8", env: asTier }).trim();
  execFileSync("git", ["-C", dBare(slug, "afk"), "update-ref", "refs/afk/published/public-repo", mirror], { env: asTier });
}
// An open Inbox item of every kind on the stand-in (AFK-2814), beside the ask, question, amendment and stuck session
// the units below bring, and an exploration that keeps a document, so the accessibility check draws each pane. Each
// item is afk's client's or nobody's, as `inboxOwner` places it, and none runs the tier's own work or wakes anyone:
// the deck's assembly has ended and its product manager is off; the guardrail change waits behind the stand-in's
// Security lead, which is off (AFK-2863), so the sweep asks nobody; the held setting waits on a person; and the spare account,
// the one account of a product with no work, is out of usage and its credential is a file that doesn't exist, so it gives a limit and an
// alert; a used-up subscription with a Claude reset in hand (AFK-10638) asks for it to be used; the by-eye check (AFK-1953) waits for a person's press, since the stand-in's UX manager is off, so the
// by-eye sweep never wakes it; a changed journey (AFK-1862) waits for a person's Accept or Redirect, recorded by
// the seed, so no recording runs; and a still (AFK-1866) waits for the same, taken by the seed, so no run takes it.
// Unreadable, not refused: a refused credential is Checked with a sign-in every 15 to 60 minutes, and a
// missing file is only read again. `seed-tier.test.ts` reads every kind through the check's own `thingsOf`. The count
// takes in the architect's first drawing, seeded above (AFK-3549).
const STAND_IN_INBOX = 12;
{
  const assembler = await store.createSession("product", platformStandIn.id, "Demo preparation", "product_manager");
  await store.setSessionStatus(assembler.id, "ended");
  const deck = await store.createDeck(platformStandIn.id, { sessionId: assembler.id });
  await store.addSlide(deck.id, { kind: "journey", title: "The stand-in's Roadmap", line: "A row unfolds to show its todos." });
  await store.settleAssemblyOnRest(assembler.id, "finished");
  await store.createGuardrailHold({
    productId: platformStandIn.id,
    repoName: "afk",
    ref: platformTodo.ref!,
    todoId: null,
    sessionId: null,
    branch: "widen-the-checks",
    landingId: null,
    what: "Run the checks on every branch",
    digest: "seeded",
    guarded: [".afk/checks.yaml"],
    others: [],
    diff: "--- a/.afk/checks.yaml\n+++ b/.afk/checks.yaml\n@@ -1 +1 @@\n-branches: main\n+branches: all\n",
  });
  await store.askHeldSetting({ what: "guardrail_hold", scope: { kind: "product", id: platformStandIn.id }, group: null, value: "off", was: "on", by: null, byName: "A tier admin" });
  const spare = await store.createAccount("Spare subscription", SEEDED_ACCOUNT_TOKEN, { provider: "subscription", holder: null });
  await store.markUsageLimit(spare.id, at(30 * day));
  // Its Inbox line shows only where a pool holding it is wholly held (AFK-2754): the pool of a product of its own,
  // with no work, so nothing of the tier's waits on it and no client's pool holds it.
  const spares = await store.createProduct("Spare subscription's product", { clientId: platformStandIn.clientId, ask: "Holds the spare subscription's pool, and no work (AFK-2754)." });
  await store.setPool({ kind: "product", id: spares.id }, [{ accountId: spare.id }]);
  await store.markCredentialUnreadable(spare.id, `Spare subscription's Claude token could not be read from ${SEEDED_ACCOUNT_TOKEN} (ENOENT). Paste one into Settings › Model accounts.`);
  // A Claude reset to use (AFK-10638): a product of its own with no work, its pool two subscriptions, one with its
  // week used up holding a reset, the other at 90%, so the guard counting no resets would hold, and counting the
  // reset doesn't. Their weeks reset in 6 days, past a copy's life. The reading refresh asks after the used-up one
  // every 15 minutes, and its token file doesn't exist, so the turn fails before it spends or stores anything.
  const usedUp = await store.createAccount("Used-up subscription", path.join(home, "seeded-accounts", "used-up-subscription.token"), { provider: "subscription", holder: null });
  const roomy = await store.createAccount("Roomy subscription", path.join(home, "seeded-accounts", "roomy-subscription.token"), { provider: "subscription", holder: null });
  const resetsProduct = await store.createProduct("Used-up subscription's product", { clientId: platformStandIn.clientId, ask: "Holds a pool whose used-up subscription has a Claude reset in hand, and no work (AFK-10638)." });
  await store.setPool({ kind: "product", id: resetsProduct.id }, [{ accountId: usedUp.id }, { accountId: roomy.id }]);
  await store.recordLimitReadings([
    { accountId: usedUp.id, at: at(-4 * 3_600_000), window: "seven_day", resetsAt: at(6 * day), utilization: 1 },
    { accountId: roomy.id, at: at(-4 * 3_600_000), window: "seven_day", resetsAt: at(6.5 * day), utilization: 0.9 },
  ]);
  await store.setAccountResets(usedUp.id, 1, new Date(Date.now() + 14 * day).toISOString().slice(0, 10));
  await store.putByEyeCheck({
    productId: platformStandIn.id,
    item: "The Roadmap's rows read at arm's length",
    title: "The Roadmap on a phone",
    question: "Holding your phone at arm's length, can you read each row's title and its epic pill?",
    bring: ["Your phone"],
    steps: ["Open the stand-in's Roadmap on your phone", "Hold it at arm's length and read the first three rows"],
    picture: null,
    surfaceRef: platformTodo.ref,
    line: null,
    environment: "integration",
    setUp: "ux_manager",
    sessionId: null,
  });
  // Two device checks on Fixture (AFK-11897): one whose own steps set it up, with a linked step, and one the UX manager
  // sets up on Set it up, so a copy shows both panes. Fixture's UX manager is off until a person switches it on.
  await store.putByEyeCheck({
    productId: product.id,
    item: "A notification while the phone is locked",
    title: "A push on your iPhone",
    question: "On your iPhone, does a new Inbox item send one notification while the phone is locked?",
    bring: ["Your iPhone"],
    steps: ["Open [the example page](https://app.localhost/) in Safari, then lock the phone", "Wait a minute for the notification"],
    picture: null,
    surfaceRef: null,
    line: null,
    environment: "integration",
    setUp: "steps",
    sessionId: null,
  });
  await store.putByEyeCheck({
    productId: product.id,
    item: "Plan's long press",
    title: "Plan's long press on your iPhone",
    question: "On your iPhone, does a long press on a row of Plan open the row's menu?",
    bring: ["Your iPhone"],
    steps: ["On your iPhone, open Fixture's Plan", "Press and hold the third row until its menu opens"],
    picture: null,
    surfaceRef: null,
    line: null,
    environment: "integration",
    setUp: "ux_manager",
    sessionId: null,
  });
  const explorer = await store.createSession("product", platformStandIn.id, "How the stand-in's Inbox reads");
  await store.setSessionStatus(explorer.id, "ended");
  await store.createDoc(
    { sessionId: explorer.id },
    "What the Inbox holds",
    ["# What the Inbox holds", "", `One open item of each kind, filed by the seed. ${platformTodo.ref} is the stand-in's own work.`, "", "- a demo", "- an alert", "- a held setting", "- a proposal", "- what to place next"].join("\n"),
  );
  // A proposal (AFK-1951) on a design of the stand-in's own, two versions in, so its pane pages boards and compares.
  const proposalManifest = (v: number) => ({
    title: "The stand-in's Roadmap, row by row",
    boards: [
      { file: "rows.html", title: `Rows that unfold, version ${v}`, frame: "desk" as const, w: 1440, h: 900 },
      { file: "phone.html", title: "On a phone", frame: "phone" as const, w: 390, h: 844 },
    ],
    notes: [],
  });
  const { design: proposed } = await store.publishDesign({ owner: { productId: platformStandIn.id }, manifest: proposalManifest(1), files: [], note: "First draw", sessionId: null });
  await store.publishDesign({ designId: proposed.id, manifest: proposalManifest(2), files: [], note: "Redrawn", sessionId: null });
  const proposal = await store.createProposal({
    productId: platformStandIn.id,
    title: "The stand-in's Roadmap, row by row",
    line: "Each row unfolds to show its todos, so an epic's work reads without leaving the Roadmap.",
    points: ["A row's todos in their order", "Its needs, named"],
    designId: proposed.id,
    version: 1,
    sessionId: null,
  });
  await store.answerProposal(proposal.id, "redirected", "Show the needs as well.", null);
  await store.addProposalVersion(proposal.id, 2, ["A row's needs are named under it"]);
  // What to place next (AFK-1952): an epic ready to place and the proposal above waiting, with the Roadmap as drawn.
  // Prepared by the seed, never by the run-out sweep, which asks only a product whose product manager is on.
  // The stand-in's oldest epic, which the accessibility check opens, created by an exploration whose name is longer
  // than the real board's 95th percentile (147 characters), so its page draws the *Created by* line (AFK-10685).
  // Made after "How the stand-in's Inbox reads", so the Explorations pane still reads that one.
  const drew = await store.createSession(
    "product",
    platformStandIn.id,
    `${LONG_PATH} refuses a pod with no forwarder: why, and whether the cell names the session in what it refuses`,
  );
  await store.setSessionStatus(drew.id, "ended");
  const next = await store.createEpic({ productId: platformStandIn.id, title: "The stand-in's next milestone", label: "Next", creatorSessionId: drew.id });
  // Its rows name a Plan milestone and one the item adds, with a journey (AFK-12526).
  const onPlan = await store.createTodo(platformStandIn.id, "The stand-in reads its own board", BY_HUMAN, "The first milestone.");
  await store.setMilestone(BY_PLATFORM, onPlan.id, true);
  const asked = await store.requestPlaceNext(platformStandIn.id, new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(), 150);
  await store.preparePlaceNext(asked!.id, {
    rows: [
      { epicId: next.id, proposalId: null, milestone: onPlan.title, milestoneId: onPlan.id, line: "The next milestone's work, filed and ready to place." },
      { epicId: null, proposalId: proposal.id, milestone: "The stand-in unfolds its rows", milestoneId: null, addsMilestone: true, line: "Each row unfolds to show its todos." },
    ],
    milestones: [
      {
        todoId: null,
        ref: null,
        title: "The stand-in unfolds its rows",
        delivers: "Second, after the stand-in reads its own board: each row unfolds to show its todos.",
        doneWhen: ["A person unfolds a row and reads its todos."],
        journeys: [{ title: "A person unfolds a row of the plan", roles: ["Admin"], why: "The todos behind a row are one press away." }],
        roadmapPosition: 2,
      },
    ],
    runOutAt: asked!.runOutAt,
    perDay: 150,
    sessionId: null,
  });
  // A team's item (AFK-14296): a team of the stand-in's client, held by nobody yet, so its client's Admins
  // have it, with two requests the stand-in's own work waits on, one raised at a meeting, which is a conversation.
  const payments = await store.createTeam({ clientId: platformStandIn.clientId, name: "Payments platform", people: [{ name: "Dev Patel", role: "Tech lead" }, { name: "Hannah Webb", role: "Product owner" }], holderPersonId: null, productIds: [], by: null });
  const fileRequestOf = async (title: string, need: string, kind: "know" | "have_done" = "know") =>
    (
      await store.fileHold({
        productId: platformStandIn.id,
        hold: "request",
        title,
        body: `**What we need:** ${need}`,
        action: null,
        check: null,
        request: { teamId: payments.id, kind, need, why: "The stand-in's own work can't plan its refunds until it knows.", known: [{ line: "A refund names one payment.", source: "Refunds in the payments API's docs" }], neededBy: null, about: null, linkedTodoId: null, closed: null },
        filedBy: { creator: "agent", sessionId: null },
        forTodos: [platformTodo.ref],
      })
    ).hold;
  const splitRefunds = await fileRequestOf("Can one refund be split across two cards?", "Whether a refund can go back to two cards, when the order was paid with two.");
  await fileRequestOf("Which refund API version stays supported after March?", "Whether v2 of the refund API keeps taking card refunds after March.");
  // A third, for a conversation filed on the team (AFK-14297): the scripted reader answers this and the one above, and raises the first.
  await fileRequestOf("Allow the stand-in's staging callback on the refund webhook", "The stand-in's staging callback URL allowed on the refund webhook.", "have_done");
  await store.recordEvents({ id: payments.id, clientId: platformStandIn.clientId }, [{ kind: "raise", requestId: splitRefunds.id, at: new Date(Date.now() - 2 * 86_400_000).toISOString(), how: "meeting" }], null);
  // For a tidy before the team's next conversation (AFK-14298): a fourth asking what the first asks, filed from
  // other work and never raised, and a fifth the client's refund policy already answers.
  await fileRequestOf("Split refunds across two cards: is it supported?", "Whether one refund can be paid back to the two cards an order was paid with.");
  await fileRequestOf("How long after a sale can a refund be made?", "How many days after a sale a refund can still be made.");
  await store.createDoc({ clientId: platformStandIn.clientId }, "Refund policy", "Refunds are made up to 90 days after a sale, back to the card that paid.", "", null, { description: "How long after a sale a refund can be made" });
  // A team a session proposed (AFK-14771): the stand-in's exploration proposes one its client lacks, a New team item for its client's Admins.
  await store.proposeTeams([
    {
      clientId: platformStandIn.clientId,
      sessionId: explorer.id,
      todoId: null,
      productId: platformStandIn.id,
      draft: { name: "Identity and access", people: [{ name: "Tom Reid", role: "architect" }, { name: "Ines Duarte", role: "product owner" }], holder: null, source: { where: "row 3 of the client's list of teams", doc: null } },
    },
  ]);
  // A changed journey (AFK-1862): complete, recorded once with three named steps, and answered by nobody.
  const journey = await store.addJourney({ productId: platformStandIn.id, title: "An idea explored and filed as a todo", roles: ["Admin"], why: "Most of afk's work starts as a conversation." });
  await store.completeJourneys(platformStandIn.id, [journey.ref]);
  await store.markJourneysChanged(platformStandIn.id, "afk", [{ ref: journey.ref, reason: "it became complete" }]);
  const waiting = (await store.openRecordings()).find((r) => r.journeyId === journey.id)!;
  await store.startRecording(waiting.id, "0".repeat(40));
  await store.endRecording(waiting.id, {
    state: "recorded",
    file: `${waiting.id}.mp4`,
    durationMs: 32_000,
    steps: [
      { title: "Admin: types an idea into a new exploration", offsetMs: 0 },
      { title: "Admin: answers the exploration's question", offsetMs: 11_000 },
      { title: "Admin: finds the filed todo on the Backlog", offsetMs: 24_000 },
    ],
  });
  // A still to accept (AFK-1866): a landed todo's Still line, its screenshot the one a real Playwright run
  // attached in the suite's fixture report, kept where the tier keeps stills.
  const stillTodo = await store.createTodo(platformStandIn.id, `${LONG_PATH} reads whole while empty`, BY_HUMAN);
  await store.setTodoAcceptance(BY_PLATFORM, stillTodo.id, "1. The order form is empty, with nothing cut off.\nStill: the order form, empty, at a desk");
  const still = await store.nameStill({ productId: platformStandIn.id, todoId: stillTodo.id, todoRef: stillTodo.ref, repoName: "afk", line: "the order form, empty, at a desk", check: "e2e", test: { file: "e2e/form.spec.ts", name: "the order form, empty" }, attachment: "still", sessionId: null });
  await store.startTakingStill(still.id, "seed", "0".repeat(40));
  const { STILLS_ROOT, stillPath } = await import("../src/lib/repo-path");
  mkdirSync(STILLS_ROOT, { recursive: true });
  // Read out of the zip in-process: a hub's image has no unzip (AFK-4880).
  const { zipEntries } = await import("../src/lib/journey-blob");
  const fixtureReport = readFileSync(new URL("../src/lib/fixtures/playwright-still-blob.zip", import.meta.url));
  const [png] = zipEntries(fixtureReport, (name) => name === "resources/1748e9ccd4ecff998a7ec1c8b7aa900104635048.png");
  if (!png) throw new Error("seed-tier: the still's PNG is not in src/lib/fixtures/playwright-still-blob.zip");
  writeFileSync(stillPath(`${still.id}.png`), png.data);
  await store.endStill(still.id, { state: "taken", file: `${still.id}.png`, mediaType: "image/png" });
  // Two failures to let through (AFK-5870): a todo's recording of the journey above, and a todo's still, each
  // failed at its branch head after the test passed, and each asked about by its Do with its words.
  const branchHead = "4c1e7a2".padEnd(40, "0");
  const composeFailed = [
    "its recording didn't come back from where it ran (it passed):",
    "  ✓  1 e2e/explore.spec.ts:12:3 › an idea explored and filed as a todo (4.8m)",
    "",
    "  1 passed (4.8m)",
    "",
    "[afk] its recording came back from the cell: 1 file(s), 0 KiB",
    "[afk] the clip couldn't be composed in the cell: ffprobe could not read /afk-record/w0-p236-1.webm",
  ].join("\n");
  const failedTodo = await store.createTodo(platformStandIn.id, "An Accept made before landing counts for production", BY_HUMAN);
  await store.setTodoAcceptance(BY_PLATFORM, failedTodo.id, `1. An Accept made on the branch counts once it lands.\nJourney: ${journey.ref}`);
  const [failedRec] = await store.queueTodoRecordings({ todoId: failedTodo.id, repoName: "afk", branch: "carry", sha: branchHead, journeyIds: [journey.id], reason: `${failedTodo.ref} asked for it before landing` });
  await store.startTodoRecording(failedRec);
  await store.endRecording(failedRec, { state: "failed", failedStep: null, error: composeFailed });
  await store.askLetThrough({
    todoId: failedTodo.id,
    kind: "journey",
    journeyId: journey.id,
    line: failedRec,
    repoName: "afk",
    sha: branchHead,
    words: `The test passed at 4c1e7a2. Only composing the clip failed, the same way main's own recording does.`,
    sessionId: null,
  });
  const notTakenTodo = await store.createTodo(platformStandIn.id, "Releases: each version and how far it has climbed", BY_HUMAN);
  await store.setTodoAcceptance(BY_PLATFORM, notTakenTodo.id, "1. A refused version reads at a phone's width.\nStill: Releases with a refused version, at a phone's width");
  await store.nameStill({ productId: platformStandIn.id, todoId: notTakenTodo.id, todoRef: notTakenTodo.ref, repoName: "afk", line: "Releases with a refused version, at a phone's width", check: "e2e", test: { file: "e2e/releases.spec.ts", name: "a refused version at a phone's width" }, attachment: "still", sessionId: null });
  const notTaken = (await store.queueStill({ todoId: notTakenTodo.id, repoName: "afk", branch: "climb", sha: branchHead }))!;
  await store.startTakingQueued(notTaken.id);
  await store.endStill(notTaken.id, { state: "failed", error: "its still didn't come back from where it ran (it passed):\n  1 passed (2.1m)\n\n[afk] its recording never reached the hub" });
  await store.askLetThrough({ todoId: notTakenTodo.id, kind: "still", journeyId: null, line: notTaken.id, repoName: "afk", sha: branchHead, words: "The test passed and took the screenshot, but nothing came back from the cell.", sessionId: null });
}
// A question's Inbox item led by each card a session stores rather than a question (AFK-3532), so the accessibility
// check draws every body the pane can open with. Each is its own Do's, ended, on a todo of the stand-in nobody placed,
// stored as its own tool stores it (`session-stored-cards.ts`, and a loose end as `storeDraftCard` does), so no
// sweep starts or wakes anything for them. The delivery card's place reads Fixture's, on the same client. They are
// stored sessions, which the board's counts already take in, so STAND_IN_INBOX counts none of them.
{
  const { proposalLine } = await import("../src/lib/stored-card");
  const { draftAsk, draftCard } = await import("../src/lib/loose-end-drafts");
  const { DECLARED_TOOL_CARD, REPO_GUARDS_CARD, UPSTREAM_ISSUE_CARD } = await import("../src/lib/transcript");
  const { CARD_ANSWERS, COMMAND_ANSWERS } = await import("../src/lib/domain/cards");
  const asker = async (title: string) => {
    const todo = await store.createTodo(platformStandIn.id, title, BY_HUMAN);
    const session = await store.createSession("todo", todo.id, "Do", "do");
    await store.setSessionStatus(session.id, "ended");
    return { todo, by: { productId: platformStandIn.id, todoId: todo.id, sessionId: session.id } };
  };
  const card = async (title: string, tool: string, proposal: Record<string, unknown>) => {
    const { by } = await asker(title);
    await store.deferQuestion({ ...by, question: proposalLine(tool, proposal), options: [{ label: CARD_ANSWERS.accept }, { label: CARD_ANSWERS.decline }], card: { tool, proposal } });
  };
  // A command with a why of about 350 characters and a one-line command of about 150, as AFK-2984 reads it.
  {
    const { todo, by } = await asker("Read the stand-in's cluster from a laptop");
    const title = "Read the stand-in's node pool from your terminal";
    const why =
      "The stand-in's node pool is read only by a person's own Azure login, so the Do can't read it itself. Run this in your terminal: it lists the pool's nodes with their size and how long each has been up, and changes nothing. Paste what it prints into the card, so the Do can tell whether the pool was resized overnight or the nodes were only restarted.";
    const command = "az aks nodepool list --resource-group fixture-stand-in-hub --cluster-name fixture-stand-in --query \"[].{name:name, size:vmSize, count:count}\" -o table";
    await store.deferQuestion({ ...by, question: title, options: [{ label: COMMAND_ANSWERS.ran }, { label: COMMAND_ANSWERS.notRun }], command: { title, why, command, productId: platformStandIn.id, ref: todo.ref } });
  }
  await card("Declare the stand-in's backup tool", DECLARED_TOOL_CARD, {
    kind: "declaration",
    action: "declare",
    product: platformStandIn.name,
    name: "backup",
    current: null,
    proposed: ["backup: Says a backup of prd was taken", "  runs: echo backup of prd taken {label}", "  in: deployment/web", "  on prd, by ops_manager"],
    spec: null,
  });
  await card("Loosen the stand-in's lander", REPO_GUARDS_CARD, {
    kind: "repo-guards",
    product: platformStandIn.name,
    repo: "afk",
    changes: [{ guard: "auto_push", current: false, proposed: true }],
  });
  await card("Report the API's missing pagination upstream", UPSTREAM_ISSUE_CARD, {
    kind: "upstream-issue",
    product: "Fixture API",
    tracker: "GitHub issues",
    for: platformTodo.ref,
    title: "List endpoints return every row with no way to page",
    body: "`GET /items` returns every row at once. A client reading a large account waits for all of them.\n\nWould a `cursor` parameter, as `GET /events` takes, fit here too?",
    fields: { labels: "enhancement" },
  });
  // A stored question pinned to the stand-in's design, so the check draws Open design under its still (AFK-3575).
  // Asked before the units' questions, it is the oldest, which the Inbox's question place reads.
  {
    const { by } = await asker("Plan the stand-in's Roadmap rows");
    await store.deferQuestion({
      ...by,
      question: "Does the stand-in's board read as you expect?",
      header: "Plan design",
      options: [{ label: "Yes", recommended: true }, { label: "No" }],
      design: { id: standInDesign, version: 1, board: "index.html" },
    });
  }
  {
    const { todo, by } = await asker("Tidy the stand-in's Roadmap rows");
    const draft = {
      title: "The Roadmap's unfolded row repeats its epic's name",
      body: "An unfolded row names its epic in its pill and again in its first line. Drop the line.",
      productId: platformStandIn.id,
      product: platformStandIn.name,
      epic: null,
      finding: "An unfolded row on the Roadmap names its epic twice: once in the pill and once in its first line.",
      from: todo.ref!,
      tier: 5,
    };
    await store.deferQuestion({ ...by, question: draftAsk(draft), header: "Loose end", options: [{ label: CARD_ANSWERS.accept }, { label: CARD_ANSWERS.decline }], card: draftCard(draft) });
  }
}
// An unmanaged product (AFK-2658): Fixture API, which another team runs, beside Fixture on its client, so its
// Overview reads as board 3 of AFK-2418's design draws it. Its connections name a key nothing can read, so the
// issue and mirror sweeps fail on it and change none of what is seeded here; its agreement is accepted.
{
  const api = await store.createProduct("Fixture API", { clientId: product.clientId, managed: false, todoPrefix: "FAPI" });
  await store.setProductRole(api.id, "ops_manager", true);
  const site = "fixture.atlassian.net/API";
  const seen = { kind: "service" as const, name: "afk-fixture-api" };
  // Nothing reads "none:seed": the sweeps that would call the stand-in fail on it, so the seeded rows stand.
  const key = "none:seed";
  // Each a connection of the client's with one use by Fixture API (AFK-9810); a linked issue names the use.
  const seedUse = async (tool: "github" | "jira" | "confluence", purpose: "mirror" | "tracker" | "wiki", place: string, identity: { kind: "app" | "service"; name: string }, lapsesAt: string | null) => {
    const id = randomUUID();
    const reach = place.split("/")[0];
    return (await store.seedConnection({ id, clientId: api.clientId, tool, reach, identity, credentialRef: key, lapsesAt }, { id: randomUUID(), productId: api.id, purpose, scope: place, public: false })).use;
  };
  await seedUse("github", "mirror", "fixture-org/fixture-api", { kind: "app", name: "afk-reader" }, null);
  const tracker = await seedUse("jira", "tracker", site, seen, at(400 * day));
  await seedUse("confluence", "wiki", site, seen, at(400 * day));
  const agreement = await store.createDoc(
    { productId: api.id, roleJob: "ops_manager" },
    WORKING_AGREEMENT_TITLE,
    [
      "# Working agreement: Fixture API",
      "",
      "## Terms",
      "",
      "```working-agreement",
      "tracker:",
      "  issue_type: Task",
      "  required:",
      "    components: [api]",
      "  labels: [afk]",
      "  confidential: restricted",
      "wiki:",
      "  parent: Notes from afk",
      "roles:",
      "  architect: on",
      "  security_lead: on",
      "volume:",
      "  open_at_once: 5",
      "  new_per_week: 3",
      "follow_up:",
      "  nudge_after_days: 14",
      "stop:",
      "  label: afk-pause",
      "```",
      "",
      "## Who they are and how they work",
      "",
      "The team behind the API every Fixture order calls.",
      "",
      "## What is worth filing",
      "",
      "- A change Fixture needs in the spec, with the change attached.",
      "",
      "## What not to file",
      "",
      "- Refactoring or style suggestions.",
      "",
      "## How they like issues written",
      "",
      "- The endpoint first in the title.",
      "",
      "## What they have asked of afk",
      "",
      "- No @-mentions of people on their team.",
    ].join("\n"),
  );
  await store.setDocAccepted(agreement.id, true, { id: "seed-person", name: "Alex Morgan" });
  const architect = await store.createSession("product", product.id, "Fixture's architect", "architect");
  const securityLead = await store.createSession("product", api.id, "Fixture API's Security lead", "security_lead");
  const backdate = async (todoId: string, filed: number, closed?: number) => {
    await connection.db.prepare("UPDATE todos SET created_at = ?, updated_at = ? WHERE id = ?").run(at(-filed * day), at(-filed * day), todoId);
    if (closed !== undefined) await connection.db.prepare("UPDATE todos SET closed_at = ? WHERE id = ?").run(at(-closed * day), todoId);
  };
  const linked = async (o: { title: string; key: string; filedBy: string; forTodos?: string[]; restricted?: boolean; raw: string; filed: number }) => {
    const { hold } = await store.fileHold({
      productId: api.id,
      hold: "issue",
      title: o.title,
      body: `Filed by afk in Jira ${site} as ${o.key}.`,
      action: null,
      check: null,
      issue: { key: o.key, url: `https://fixture.atlassian.net/browse/${o.key}`, connectionId: tracker.id, tool: "jira", place: site, restricted: o.restricted === true, forRef: o.forTodos?.[0] ?? null },
      filedBy: { creator: "agent", sessionId: o.filedBy },
      forTodos: o.forTodos ?? [],
    });
    await store.patchTodoIssue(hold.id, { raw: o.raw, movedAt: at(-Math.min(o.filed, 2) * day) });
    await backdate(hold.id, o.filed);
    return hold;
  };
  // Work on Fixture that waits on the team: one past the follow-up, whose owner was told, and one the team answered.
  const webhooks = await store.createTodo(product.id, "Retry a failed order webhook as the API says", BY_HUMAN);
  const once = await store.createTodo(product.id, "Take an order once, even when it is sent twice", BY_HUMAN);
  const doOnOnce = await store.createSession("todo", once.id, `Do ${once.ref}`);
  const quiet = await linked({ title: "Webhooks: say how long retries go on", key: "API-1455", filedBy: architect.id, forTodos: [webhooks.ref], raw: "To do", filed: 16 });
  await store.patchTodoIssue(quiet.id, { nudgedAt: at(-2 * day), ownerToldAt: at(-1 * day) });
  const answered = await linked({ title: "POST /orders: add an idempotency key", key: "API-1482", filedBy: doOnOnce.id, forTodos: [once.ref], raw: "In review", filed: 6 });
  await store.addIssueReplies(answered.id, [
    { author: "Dana Whitfield", body: "Happy to add it. Could it be an Idempotency-Key header rather than a body field?", at: at(-2 * day), byAfk: false, forRef: null },
    { author: "afk", body: "Yes, a header suits Fixture too. The proposed change attached here now uses it.", at: at(-2 * day + 3_600_000), byAfk: true, forRef: once.ref },
  ]);
  // An endpoint of 65 characters, the real board's longest unbroken word in a title (AFK-10685).
  await linked({ title: "GET /v2/merchants/{merchant}/orders/{orderId}/refunds/{refundId}/item: describe the 409 it returns", key: "API-1490", filedBy: architect.id, raw: "To do", filed: 3 });
  await linked({ title: "A dependency with a known flaw", key: "API-1501", filedBy: securityLead.id, restricted: true, raw: "To do", filed: 1 });
  // Done by the team this month: closed within it whatever day the seed runs, and filed before this week, so
  // the caps count only the open ones, and the median reads 10 days.
  const sinceMonth = Math.max(0, (Date.now() - Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)) / day - 0.01);
  for (const [i, took] of [8, 9, 10, 11, 12].entries()) {
    const closedAgo = Math.min(sinceMonth, 0.5 + i * 0.1);
    const done = await linked({ title: `An answer the team gave (${i + 1})`, key: `API-14${30 + i}`, filedBy: architect.id, raw: "Done", filed: closedAgo + took });
    await store.setTodoState(BY_PLATFORM, done.id, "closed", "done");
    await backdate(done.id, closedAgo + took, closedAgo);
  }
  // Each filer has ended, so nothing it filed wakes anyone.
  for (const s of [architect, securityLead, doOnOnce]) await store.setSessionStatus(s.id, "ended");
  // What Fixture API gives Fixture, accepted as an Architecture change's Accept records it, so the client's
  // landscape draws a box afk runs beside a dashed one another team runs (AFK-2661).
  await store.applyRelationshipWrites(
    [{ action: "set", providerId: api.id, consumerId: product.id, kind: "api", crosses: "its OpenAPI spec", contract: "api/openapi.yaml", evidence: [], roles: relationshipRoles("api", []) }],
    api.id,
    "seed-fixture-api",
    null,
  );
}
const otherClient = await store.createClient("Other client", "OTH");
const otherProduct = await store.createProduct("Other", {
  ask: "Another client's product, whose rows a Fixture exploration must not read.",
  clientId: otherClient.id,
});
const otherTodo = await store.createTodo(otherProduct.id, "Another client's work", BY_HUMAN);
// Two health URLs, as a product with no chains reads its places from (AFK-1672): stg's refuses at once, and
// prd's is on TEST-NET-1 (RFC 5737), which nothing routes, so it waits out its timeout. Releases paints both
// without waiting on either.
{
  const policy = await store.createDoc(
    { productId: otherProduct.id, roleJob: "ops_manager" },
    OPS_POLICY_TITLE,
    [
      "# Ops policy",
      "",
      "Another client's stand-in on the integration tier. It has no delivered environments; its health URLs answer nothing.",
      "",
      "```ops-schedule",
      "stg_health: http://127.0.0.1:9/health",
      "prod_health: http://192.0.2.1/health",
      "```",
    ].join("\n"),
  );
  await store.setDocAccepted(policy.id, true);
}
await endedDo(otherTodo.id, "Do", 0.04);

// Work on Other that names Fixture's (AFK-1131): needs and needed-by across
// the two, a filer on Fixture, an epic on each with a member on the other,
// a mention, an ask whose unblocks and Behind it reach Fixture, and waits on
// Fixture's work in an epic's, an exploration's and an ask's rows, each
// with a why naming Fixture's ref, as a Do's does (AFK-1455). A hub
// person who holds Other alone is sent each of these only as a count;
// `scripts/walk-reach.mts` checks it, finding the titles by these words.
{
  const fixtureFiler = await store.createSession("product", product.id, "A Fixture exploration that files on Other");
  await store.setSessionStatus(fixtureFiler.id, "ended");
  const fixtureNeeded = await store.createTodo(product.id, "Fixture work Other's todo needs", BY_HUMAN);
  const crossing = await store.createTodo(otherProduct.id, "Other's work that needs Fixture's", {
    creator: "agent",
    sessionId: fixtureFiler.id,
  });
  await store.addTodoNeed(BY_PLATFORM, crossing.id, fixtureNeeded.id);
  const fixtureNeeding = await store.createTodo(
    product.id,
    "Fixture work that needs Other's",
    BY_HUMAN,
    `Waits on ${crossing.ref}, Other's todo.`,
  );
  await store.addTodoNeed(BY_PLATFORM, fixtureNeeding.id, crossing.id);
  await store.setTodoOnActivity(BY_PLATFORM, crossing.id, true);
  // Its Do parked on Fixture's work closing, as a card on Activity says.
  await endedDo(crossing.id, "Do", 0.03);
  await store.setTodoWait(BY_PLATFORM, crossing.id, { on: { kind: "todo", todoId: fixtureNeeded.id, ref: fixtureNeeded.ref }, why: `waiting for ${fixtureNeeded.ref} to land` });
  // A Fixture epic with a member on Other, and an Other epic with a member on Fixture.
  const fixtureEpic = await store.createEpic({ productId: product.id, title: "Fixture's epic across products", label: "Across" });
  await store.setTodoEpic(BY_PLATFORM, crossing.id, fixtureEpic.id);
  await store.setTodoEpic(BY_PLATFORM, fixtureNeeded.id, fixtureEpic.id);
  const otherEpic = await store.createEpic({ productId: otherProduct.id, title: "Other's epic across products", label: "Across" });
  const otherMember = await store.createTodo(otherProduct.id, "Other's member of its own epic", BY_HUMAN);
  await store.setTodoEpic(BY_PLATFORM, otherMember.id, otherEpic.id);
  const fixtureMember = await store.createTodo(product.id, "Fixture's member of Other's epic", BY_HUMAN);
  await store.setTodoEpic(BY_PLATFORM, fixtureMember.id, otherEpic.id);
  // An Other epic older than every epic of the stand-in's, holding one of its todos (AFK-2848).
  const olderEpic = await store.createEpic({ productId: otherProduct.id, title: "Other's oldest epic, holding the stand-in's work", label: "Elder" });
  await store.setTodoEpic(BY_PLATFORM, heldElsewhere.id, olderEpic.id);
  await connection.db.prepare("UPDATE epics SET created_at = ? WHERE id = ?").run(at(-30 * day), olderEpic.id);
  // A member of that epic, filed by an exploration on Other, whose Do waits
  // on Fixture's work (AFK-1269): the epic's and the exploration's rows cut
  // the wait.
  const otherExploration = await store.createSession("product", otherProduct.id, "Other's exploration that files waiting work");
  await store.setSessionStatus(otherExploration.id, "ended");
  const otherWaitingMember = await store.createTodo(otherProduct.id, "Other's member waiting on Fixture's work", {
    creator: "agent",
    sessionId: otherExploration.id,
  });
  await store.setTodoEpic(BY_PLATFORM, otherWaitingMember.id, otherEpic.id);
  await endedDo(otherWaitingMember.id, "Do", 0.02);
  await store.setTodoWait(BY_PLATFORM, otherWaitingMember.id, { on: { kind: "todo", todoId: fixtureMember.id, ref: fixtureMember.ref }, why: `waiting for ${fixtureMember.ref} to land` });
  // An ask on Other that Fixture's work waits behind.
  const otherWaiting = await store.createTodo(otherProduct.id, "Other's work behind its ask", BY_HUMAN);
  const behindIt = await store.createTodo(product.id, "Fixture work behind Other's ask", BY_HUMAN);
  const { hold: otherAsk } = await store.fileHold({
    productId: otherProduct.id,
    hold: "ask",
    title: "Other's ask that Fixture's work waits behind",
    body: "Stands for an ask on Other whose unblocks reach Fixture.",
    action: null,
    check: null,
    steps: [{ text: "Nothing to do: this is a tier fixture." }],
    working: { wall: "not_invited", platform: "nothing", why: "a tier fixture", tried: "nothing" },
    filedBy: BY_HUMAN,
    forTodos: [otherWaiting.ref, fixtureNeeded.ref],
  });
  await store.addTodoNeed(BY_PLATFORM, behindIt.id, fixtureNeeded.id);
  // And the ask itself waits on Fixture's work, which its Inbox row cuts (AFK-1269):
  // work that needs nothing, since a wait on what stands behind the ask is a loop (AFK-2319).
  await store.setTodoWait(BY_PLATFORM, otherAsk.id, { on: { kind: "todo", todoId: fixtureMember.id, ref: fixtureMember.ref }, why: `waiting for ${fixtureMember.ref} to land` });
}

// And what each history role may read of this tier's schema, as the tier's
// owner, where the roles exist: until then query_history
// on the tier says it isn't set up.
if (url) {
  const { default: postgres } = await import("postgres");
  const { historyGrantsSql } = await import("../src/lib/history/grants");
  const { pgTls } = await import("../src/lib/store/driver.ts");
  const ssl = pgTls();
  const sql = postgres(dbPath, { ...pgPass, ...(ssl ? { ssl } : {}), max: 1, onnotice: () => {} });
  const roles = await sql`SELECT rolname FROM pg_roles WHERE rolname IN ('afk_tier_history', 'afk_tier_history_client')`;
  if (roles.length === 2) {
    await sql
      .unsafe(historyGrantsSql({ schema, owner: url.username, platform: "afk_tier_history", scoped: "afk_tier_history_client" }))
      .simple();
    console.log(`seed-tier: query_history's roles granted on ${schema}`);
  } else {
    console.log("seed-tier: no query_history roles on this database, so the tier's query_history isn't set up");
  }
  await sql.end();
}

// A product split across two repos, as a client product is (AFK-1080): `split-app`
// declares and builds the image, and `split-deploy` holds the manifests and
// the values naming the app's commit the image is built at, and stand-in
// installation detail a public split-app's guard refuses (AFK-1197). Its `stg` is a
// target afk rolls out from split-deploy's `stg` branch, taking its image
// from split-app at the commit the version's values name, copied by digest
// into `delivered/` on Zot. A delivery there is a Do's to start, as on Fixture.
{
  const split = await store.createProduct("Fixture split", {
    ask: "A fixture split across two repos, as a client product is: images in one, the deploy and its values in the other.",
    todoPrefix: "FXS",
  });
  const app = await store.createProductRepo(split.id, "split-app");
  const deploy = await store.createProductRepo(split.id, "split-deploy");
  const pathOf = async (id: string) => (await store.getProduct(split.id))!.repos.find((r) => r.id === id)!.localPath;
  const appPath = await pathOf(app.id);
  const deployPath = await pathOf(deploy.id);
  const write = (root: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
  };
  const sgit = (root: string, ...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], {
      cwd: tmpdir(),
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "afk tier", GIT_AUTHOR_EMAIL: "tier@afk.invalid", GIT_COMMITTER_NAME: "afk tier", GIT_COMMITTER_EMAIL: "tier@afk.invalid" },
    }).trim();
  write(appPath, {
    "README.md": "# Fixture split: app\n\nThe image half of a product split across two repos (AFK-1080). Nothing here is real.\n",
    ".afk/environment.yaml": [
      "# Its environments: this repo's image, deployed by split-deploy's manifests at their main.",
      "images:",
      "  web:",
      "    args: { COMMIT_SHA: \"${sha}\" }",
      "    contexts: { previous: previous }",
      "manifests: { repo: split-deploy, path: deploy/ }",
      "health: /",
      "",
    ].join("\n"),
    // A build secret and a carry (AFK-1168): secret.txt is a hash of the build secret `probe`, or `none`
    // where the build was handed none; previous.txt and previous-secret.txt are what the image before had.
    Dockerfile: [
      "FROM busybox:1.37 AS previous",
      "FROM busybox:1.37",
      "ARG COMMIT_SHA=unknown",
      "COPY site/ /www/",
      "RUN sed -i \"s/__COMMIT__/$COMMIT_SHA/\" /www/index.html && echo \"$COMMIT_SHA\" > /www/commit.txt",
      // Declared, so a signed build's steps are keyed apart from an unsigned one's in BuildKit's cache.
      "ARG AFK_DELIVERY_BUILD",
      "RUN --mount=type=secret,id=probe if [ -s /run/secrets/probe ]; then sha256sum /run/secrets/probe | cut -c1-64 > /www/secret.txt; else echo none > /www/secret.txt; fi",
      "RUN --mount=from=previous,target=/prev { cat /prev/www/commit.txt 2>/dev/null || echo none; } > /www/previous.txt && { cat /prev/www/secret.txt 2>/dev/null || echo none; } > /www/previous-secret.txt",
      "USER 65534",
      "EXPOSE 8080",
      "CMD [\"httpd\", \"-f\", \"-p\", \"8080\", \"-h\", \"/www\"]",
      "",
    ].join("\n"),
    "site/index.html": "<!doctype html><title>Fixture split</title><h1>Fixture split</h1><p>Built from split-app's <code>__COMMIT__</code>.</p>\n",
    // What split-app publishes on purpose past the public-repo guard (AFK-1197), for a drive that marks it public.
    ".afk/published": "# Published on purpose: a value split-deploy holds that split-app may carry.\nshared.split.fixture.test\n",
  });
  sgit(appPath, "init", "-q", "-b", "main");
  sgit(appPath, "add", ".");
  sgit(appPath, "commit", "-q", "-m", "Fixture split: the app");
  const appSha = sgit(appPath, "rev-parse", "HEAD");
  write(deployPath, {
    "README.md": "# Fixture split: deploy\n\nThe deploy half (AFK-1080): manifests, and `values/stg.yaml` naming the split-app commit stg's image is built at.\n",
    "deploy/web.yaml": readFileSync(path.join(repoPath, "deploy", "web.yaml"), "utf8"),
    "values/stg.yaml": `# The split-app commit stg runs: a delivery builds web there and copies it by digest.\nweb:\n  tag: "${appSha}"\n`,
    // Stand-in installation detail (AFK-1197): what the guard on a public split-app refuses. All of it is fake.
    "infra/door.env": [
      "# Stand-in installation detail for the public-repo guard (AFK-1197). Nothing here is real.",
      "DOOR_HOST=door.split.fixture.test",
      "DOOR_IP=192.0.2.10",
      "TENANT_ID=6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f",
      "SHARED_HOST=shared.split.fixture.test",
      "",
    ].join("\n"),
  });
  sgit(deployPath, "init", "-q", "-b", "main");
  sgit(deployPath, "add", ".");
  sgit(deployPath, "commit", "-q", "-m", "Fixture split: the deploy, stg at the app's first commit");
  const { bareRepoPath: splitBare, prepareBare: splitPrepare } = await import("../src/lib/git-remote");
  const splitProduct = (await store.getProduct(split.id))!;
  for (const r of ["split-app", "split-deploy"]) await splitPrepare(splitBare(splitProduct.slug, r), r === "split-app" ? appPath : deployPath);
  await store.putDeliveryTarget(split.id, "stg", {
    kind: "kubernetes",
    pointer: { repo: "split-deploy", branch: "stg" },
    sync: { by: "afk", context: "colima", namespace: `${tier}-fixture-split-stg`, credential: null },
    registry: { host: "127.0.0.1:5050", prefix: `delivered/${tier}-fixture-split-stg`, credential: null },
    config: null,
    migrations: null,
    health: `http://stg.${tier}-fixture-split.localhost:2380/`,
    images: { repo: "split-app", from: { web: "values/stg.yaml#web.tag" } },
    platform: "linux/arm64",
    // Its delivery builds of web alone mount `probe` (AFK-1168): a file, as every fixture's delivery secret is.
    buildSecrets: { web: { probe: path.join(secrets, "split-probe.json") } },
  });
  const splitPolicy = await store.createDoc(
    { productId: split.id, roleJob: "ops_manager" },
    OPS_POLICY_TITLE,
    [
      "# Ops policy",
      "",
      "The integration tier's split fixture. Everything here is local.",
      "",
      `- **Delivered environments** (AFK-1080): \`stg\`, the namespace \`${tier}-fixture-split-stg\` in afk's cluster, rolled out from split-deploy's \`stg\` branch with split-app's image copied by digest into \`delivered/\` on Zot. It changes only through \`deliver\`, which a Do may start.`,
      "- **Sessions may not** push anywhere, add a remote, or touch any path outside this tier's AFK_HOME.",
      "",
      "```ops-schedule",
      "deliver: stg by do, ops_manager",
      "```",
    ].join("\n"),
  );
  await store.setDocAccepted(splitPolicy.id, true);
  console.log(`seed-tier: ${split.name} (${split.id}) at ${appPath} and ${deployPath}`);
}

// A product whose infrastructure goes along a delivery chain (AFK-1002): its
// `stg` and `prd`, two workspaces on the tier's stand-in for Terraform Cloud,
// stg then prd, prd naming the policy's soak and every commit's verdict. Its
// tech lead is on, so a delivery to prd waiting on a verdict wakes a fresh
// tech lead review, and the daily commit review wakes one too. prd also
// names a floor (AFK-1142): `contracts/floor.json#minimumBuild` at the
// version may be no higher than the build the App Store sells of `till`, an
// app-store target on the tier's stand-in for App Store Connect, which reads
// what is on sale from `asc-stub.json` in the tier's home (120 as seeded), so
// a Do raises the floor past it, or moves the App Store, by editing a file.
{
  const chained = await store.createProduct("Fixture chain", {
    ask: "A fixture whose infrastructure is delivered along a chain: stg, then prd after a soak and every commit's verdict.",
    todoPrefix: "FXC",
  });
  await store.createProductRepo(chained.id, "chain");
  const cPath = (await store.getProduct(chained.id))!.repos[0].localPath;
  const cgit = (...args: string[]) =>
    execFileSync("git", ["-C", cPath, ...args], {
      cwd: tmpdir(),
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "afk tier", GIT_AUTHOR_EMAIL: "tier@afk.invalid", GIT_COMMITTER_NAME: "afk tier", GIT_COMMITTER_EMAIL: "tier@afk.invalid" },
    }).trim();
  mkdirSync(path.join(cPath, "infra"), { recursive: true });
  writeFileSync(path.join(cPath, "README.md"), "# Fixture chain\n\nInfrastructure delivered along a chain, stg then prd (AFK-1002). Nothing here is real.\n");
  writeFileSync(path.join(cPath, "infra", "main.tf"), 'resource "fixture_bucket" "logs" {\n  name = "fixture-chain-logs"\n}\n');
  mkdirSync(path.join(cPath, "contracts"), { recursive: true });
  writeFileSync(path.join(cPath, "contracts", "floor.json"), JSON.stringify({ minimumBuild: 110 }, null, 2) + "\n");
  // An environment that follows main (AFK-1659), Fixture's one page: Releases' workshop for the chain.
  // Declared and never deployed by the seed; Deploy on its Releases workshop header puts it up.
  mkdirSync(path.join(cPath, ".afk"), { recursive: true });
  writeFileSync(path.join(cPath, ".afk", "environment.yaml"), readFileSync(path.join(repoPath, ".afk", "environment.yaml"), "utf8"));
  writeFileSync(path.join(cPath, "Dockerfile"), readFileSync(path.join(repoPath, "Dockerfile"), "utf8"));
  mkdirSync(path.join(cPath, "site"), { recursive: true });
  writeFileSync(path.join(cPath, "site", "index.html"), "<!doctype html><title>Fixture chain</title><h1>Fixture chain</h1><p>Built from <code>__COMMIT__</code>.</p>\n");
  mkdirSync(path.join(cPath, "deploy"), { recursive: true });
  writeFileSync(path.join(cPath, "deploy", "web.yaml"), readFileSync(path.join(repoPath, "deploy", "web.yaml"), "utf8"));
  cgit("init", "-q", "-b", "main");
  cgit("add", ".");
  cgit("commit", "-q", "-m", "Fixture chain: a logs bucket");
  const { bareRepoPath: cBare, prepareBare: cPrepare } = await import("../src/lib/git-remote");
  const cProduct = (await store.getProduct(chained.id))!;
  await cPrepare(cBare(cProduct.slug, "chain"), cPath);
  for (const env of ["stg", "prd"]) {
    await store.putDeliveryTarget(chained.id, env, {
      kind: "terraform",
      api: "stub://tfc",
      organization: "fixture",
      workspace: `${tier}-chain-${env}`,
      repo: "chain",
      directory: "infra",
      credential: path.join(secrets, "tfc-token"),
      config: null,
      health: null,
    });
  }
  await store.putDeliveryTarget(chained.id, "till", {
    kind: "app-store",
    api: "stub://asc",
    bundleId: "dev.afk.fixture.till",
    repo: "chain",
    project: "Till.xcodeproj",
    workspace: null,
    scheme: "Till",
    configuration: "Release",
    steps: [],
    xcode: null,
    identity: path.join(secrets, "fixture-till-identity.json"),
    apiKey: path.join(secrets, "fixture-asc-key.json"),
    files: null,
    upload: false,
  });
  writeFileSync(path.join(home, "asc-stub.json"), JSON.stringify({ "dev.afk.fixture.till": "120" }, null, 2) + "\n");
  await store.putDeliveryChain(
    chained.id,
    "infra",
    {
      artefact: "infrastructure",
      steps: [
        { target: "stg", gates: [] },
        { target: "prd", gates: [{ gate: "soak" }, { gate: "verified" }, { gate: "range" }, { gate: "floor", target: "till", from: "contracts/floor.json#minimumBuild" }] },
      ],
    },
    "chain",
    cgit("rev-parse", "HEAD"),
  );
  await store.setProductRole(chained.id, "tech_lead", true);
  const chainPolicy = await store.createDoc(
    { productId: chained.id, roleJob: "ops_manager" },
    OPS_POLICY_TITLE,
    [
      "# Ops policy",
      "",
      "The integration tier's chain fixture. Everything here is local.",
      "",
      "- **Delivered environments** (AFK-1002): `stg` and `prd`, workspaces on the tier's stand-in for Terraform Cloud, along the chain `infra`: stg, then prd once a version has soaked 24 hours on stg, every commit since what prd runs was verified at its Do or read by a release Verify of the range, which passed it, and its floor (`contracts/floor.json`) is no higher than the build the App Store sells of `till`. A Do may deliver to stg or prd, and a delivery to prd waits on the user's card (AFK-1659); nobody delivers to `till`.",
      "- **Sessions may not** push anywhere, add a remote, or touch any path outside this tier's AFK_HOME.",
      "- **Serves people** from prd, which a Grafana rule set watches (AFK-2879).",
      "",
      "```ops-schedule",
      "soak: 24h",
      "deliver: stg by do, ops_manager",
      "deliver: prd by do, ops_manager, ask",
      "serves: prd",
      "```",
    ].join("\n"),
  );
  await store.setDocAccepted(chainPolicy.id, true);
  // What watches prd (AFK-2879): a Grafana rule set tied to it, which the poll skips until its credentials are on the card.
  await store.upsertAlertSource({ productId: chained.id, kind: "grafana", label: "Logs bucket rules", place: "prd" });
  // What Releases shows of the chain (AFK-1659): main delivered to stg two hours ago, soaking, and
  // its delivery to prd evaluated and waiting on the user's card in the Inbox, asked by an ended Do.
  {
    const head = cgit("rev-parse", "HEAD");
    const changeText = "[terraform] fixture_bucket.logs: create";
    const changes = [{ adapter: "terraform" as const, what: "fixture_bucket.logs", where: `${tier}-chain-prd`, from: null, to: "create" }];
    const onStg = await store.recordEvaluation({ productId: chained.id, target: "stg", version: head, changes, changeText, pins: {}, sessionId: null, job: "do", evidence: [] });
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
    await store.updateDelivery(onStg.id, { state: "delivered", what: "the logs bucket, to stg", judgement: "seeded (AFK-1659)", confirmedAt: twoHoursAgo, finishedAt: twoHoursAgo });
    const carry = await store.createTodo(chained.id, "Carry the logs bucket to prd", BY_HUMAN);
    const asker = await store.createSession("todo", carry.id, "Do", "do");
    await store.setSessionStatus(asker.id, "ended");
    // Its evidence as judgeChain records it at evaluation, so Override on the soak's line can be driven (AFK-1661).
    const evidence = [
      { key: "soak", label: "soaked 2h 0m of the policy's 24h: 22h to go", met: false, overridable: true },
      { key: "verified", label: "1 commit since the chain's baseline: 1 read by the range review", met: true, overridable: true },
      { key: "range", label: "range review: a release Verify passed 1 commit since the chain's baseline", met: true, overridable: true },
      { key: "floor:till", label: "the floor is no higher than build 120, which the App Store sells of till", met: true, overridable: true },
    ];
    await store.recordEvaluation({ productId: chained.id, target: "prd", version: head, changes, changeText, pins: {}, sessionId: asker.id, job: "do", evidence });
    // What watches prd, read as the delivery reads it when it raises the card (AFK-2879).
    const { parseOpsSchedule } = await import("../src/lib/ops-schedule");
    const { watchedBy } = await import("../src/lib/watched-places");
    const watched = watchedBy(parseOpsSchedule((await store.getDoc(chainPolicy.id))!.content)!.schedule, "prd", await store.listAlertSources(chained.id));
    await store.deferQuestion({
      productId: chained.id,
      todoId: carry.id,
      sessionId: asker.id,
      question: `Deliver ${head.slice(0, 7)} to prd on ${chained.name}`,
      header: "Delivery",
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: chained.name, target: "prd", version: head, changeSet: changeText, what: "the logs bucket, to prd", watched } },
    });
    // A todo resting until prd carries it (AFK-1650's wait), which the move's sheet lists (AFK-1660).
    const reads = await store.createTodo(chained.id, "Read the logs bucket on prd", BY_HUMAN);
    await store.setTodoAwait(BY_PLATFORM, reads.id, { kind: "delivery", target: "prd", repo: "chain", commit: head, by: carry.ref });
  }
  await store.createDoc(
    { productId: chained.id, roleJob: "tech_lead" },
    "Verification standard",
    "# Verification standard\n\nThe chain fixture's: a commit passes when its Terraform plans and changes only what its message says.\n",
  );
  // A long exploration (AFK-14901): Q3's 10,000 events in AFK-14150's shape, which the session pane's work is
  // proved on, a few hundred at the suite's scale. Here because no still, journey or walk reads Fixture chain's
  // Explorations, and stamped 20 days back, before every other seeded exploration, so it sorts last at All. Ended
  // but holding a resume handle, and younger than CONVERSATION_KEPT_DAYS, so its message box takes typing. Rows
  // in bulk, as a seed's are: a statement for every 500.
  {
    const { longExplorationEvents, seedTranscript, Q3_ENTRIES } = await import("../src/lib/hub-seed-long-exploration");
    const started = Date.now();
    const ada = await store.signInPerson({ issuer: "https://fixture.invalid", subject: "long-exploration", name: "Ada" });
    const long = await store.createSession("product", chained.id, "A long exploration");
    const from = at(-20 * day);
    await connection.db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run(from, long.id);
    const events = longExplorationEvents(process.env.AFK_TIER_SCALE === "small" ? 300 : Q3_ENTRIES, { id: ada.id, name: ada.name });
    await seedTranscript(connection.db, long.id, events, new Date(from));
    await store.setSessionCliId(long.id, "long-exploration");
    await store.setSessionStatus(long.id, "ended");
    console.log(`seed-tier: ${chained.name}'s long exploration ${long.id}: ${events.length} events, in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }
  console.log(`seed-tier: ${chained.name} (${chained.id}) at ${cPath}`);
}

// A product whose journey replays in rounds on its staging place (AFK-5510):
// stg stands on staging at a URL of its own, prd on production naming
// journeys-replayed, and main delivered to stg, so the replays clock asks
// round 1 at once on a copy, from its cell, with no copy built. Its journey's test
// reads a page of its own repo, and says which URL the round handed it, so
// it needs no reach beyond the check's install.
{
  const STAGING_URL = "https://staging.fixture.invalid";
  const staged = await store.createProduct("Fixture staging", {
    ask: "A fixture whose journey is replayed in rounds on its staging place before production takes a version.",
    todoPrefix: "FXS",
  });
  await store.createProductRepo(staged.id, "staging");
  const sPath = (await store.getProduct(staged.id))!.repos[0].localPath;
  const sgit = (...args: string[]) =>
    execFileSync("git", ["-C", sPath, ...args], {
      cwd: tmpdir(),
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "afk tier", GIT_AUTHOR_EMAIL: "tier@afk.invalid", GIT_COMMITTER_NAME: "afk tier", GIT_COMMITTER_EMAIL: "tier@afk.invalid" },
    }).trim();
  const tea = await store.addJourney({ productId: staged.id, title: "A guest orders a tea", roles: ["Guest"], why: "Every visit starts with an order." });
  const files: Record<string, string> = {
    "README.md": "# Fixture staging\n\nA journey replayed in rounds on a staging place (AFK-5510). Nothing here is real.\n",
    "site/tea.html": '<!doctype html><title>Tea</title><label>Your name <input name="name"></label><button onclick="document.querySelector(\'output\').textContent=\'Thanks \'+document.querySelector(\'input\').value">Order</button><output role="status"></output>\n',
    "e2e/playwright.config.js": "module.exports = { testDir: \".\", reporter: [[\"json\", { outputFile: \"../test-results/journeys.json\" }]] };\n",
    "e2e/tea.spec.js": [
      "const path = require(\"node:path\");",
      "const { expect, test } = require(\"@playwright/test\");",
      "",
      "test(\"a guest orders a tea\", async ({ page }) => {",
      "  await test.step(\"Run against the place\", async () => {",
      `    expect(process.env.E2E_BASE_URL ?? "${STAGING_URL}").toBe("${STAGING_URL}");`,
      "  });",
      "  await test.step(\"Order a tea\", async () => {",
      "    await page.goto(`file://${path.join(__dirname, \"..\", \"site\", \"tea.html\")}`);",
      "    await page.getByLabel(\"Your name\").fill(\"Ada\");",
      "    await page.getByRole(\"button\", { name: \"Order\" }).click();",
      "    await expect(page.getByRole(\"status\")).toHaveText(\"Thanks Ada\");",
      "  });",
      "});",
      "",
    ].join("\n"),
    ".afk/checks.yaml": [
      "# The journey's check (AFK-5510).",
      "checks:",
      "  journeys:",
      "    image: mcr.microsoft.com/playwright:v1.64.1-noble",
      "    run: npm i --no-save --no-package-lock --silent @playwright/test@1.64.1 && npx playwright test -c e2e",
      "    report: test-results/journeys.json",
      "    env: { npm_config_cache: /cache/npm }",
      "    timeout: 10m",
      "    memory: 2g",
      "",
    ].join("\n"),
    ".afk/journeys.yaml": [
      "# Replayed in rounds on stg, with its URL in E2E_BASE_URL (AFK-5510).",
      "base_url: E2E_BASE_URL",
      "journeys:",
      `  ${tea.ref}:`,
      "    test: { file: e2e/tea.spec.js, name: a guest orders a tea }",
      "    fast: journeys",
      "    slow: npm i --no-save --no-package-lock --silent @playwright/test@1.64.1 && npx playwright test -c e2e e2e/tea.spec.js",
      "    surfaces: [{ kind: browser, name: Desk }]",
      "",
    ].join("\n"),
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(sPath, file)), { recursive: true });
    writeFileSync(path.join(sPath, file), text);
  }
  sgit("init", "-q", "-b", "main");
  sgit("add", ".");
  sgit("commit", "-q", "-m", "A guest orders a tea");
  const { bareRepoPath: sBare, prepareBare: sPrepare } = await import("../src/lib/git-remote");
  const sProduct = (await store.getProduct(staged.id))!;
  await sPrepare(sBare(sProduct.slug, "staging"), sPath);
  await store.completeJourneys(staged.id, [tea.ref]);
  const places = {
    stg: { installation: "Fixture's staging", rung: "staging" as const, group: "fixture", url: STAGING_URL },
    prd: { installation: "Fixture's live", rung: "production" as const, group: "fixture" },
  };
  for (const env of ["stg", "prd"] as const) {
    await store.putDeliveryTarget(staged.id, env, {
      kind: "terraform",
      api: "stub://tfc",
      organization: "fixture",
      workspace: `${tier}-staging-${env}`,
      repo: "staging",
      directory: ".",
      credential: path.join(secrets, "tfc-token"),
      config: null,
      health: null,
      place: places[env],
    });
  }
  const head = sgit("rev-parse", "HEAD");
  await store.putDeliveryChain(staged.id, "site", { artefact: "site", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "journeys-replayed" }] }] }, "staging", head);
  // Its ops manager puts each candidate on stg and promotes prd from it (AFK-5516): on, under a policy where
  // prd goes with no card unless its change set destroys something or carries a Delivery danger. A Do may
  // deliver too, so a copy's scripted Do can carry a candidate the tier's quiet ops manager never will.
  await store.setProductRole(staged.id, "ops_manager", true);
  const stagedPolicy = await store.createDoc(
    { productId: staged.id, roleJob: "ops_manager" },
    OPS_POLICY_TITLE,
    [
      "# Ops policy",
      "",
      "The integration tier's staging fixture. Everything here is local.",
      "",
      "- **Delivered environments** (AFK-5516): `stg`, Fixture's staging place, and `prd`, its production, along the chain `site`. Staging takes one candidate at a time; prd takes only what stg ran, once its journey has replayed there in rounds, with no card unless the change set destroys something or carries a Delivery danger.",
      "- **Sessions may not** push anywhere, add a remote, or touch any path outside this tier's AFK_HOME.",
      "",
      "```ops-schedule",
      "deliver: stg by do, ops_manager",
      "deliver: prd by do, ops_manager, ask-destructive",
      "serves: none",
      "```",
    ].join("\n"),
  );
  await store.setDocAccepted(stagedPolicy.id, true);
  // Only a copy's board holds a candidate, so only a copy runs rounds: integration's long-lived board would
  // replay it every 15 minutes for good, since nothing there ever delivers prd.
  if (process.env.AFK_TIER_SCRIPTED === "1") {
    const onStg = await store.recordEvaluation({ productId: staged.id, target: "stg", version: head, changes: [], changeText: "", pins: {}, sessionId: null, job: "ops_manager", evidence: [] });
    const at = new Date().toISOString();
    await store.updateDelivery(onStg.id, { state: "delivered", what: "the tea page, to stg", judgement: "seeded (AFK-5510)", confirmedAt: at, finishedAt: at });
    // A landing since, while stg held its candidate (AFK-5516): its proposal waits, unwoken, until prd takes the candidate.
    writeFileSync(path.join(sPath, "README.md"), `${files["README.md"]}\nThe next candidate (AFK-5516).\n`);
    sgit("commit", "-qam", "The next candidate");
    await sPrepare(sBare(sProduct.slug, "staging"), sPath);
    await store.proposeDelivery(staged.id, "stg", sgit("rev-parse", "HEAD"));
    console.log(`seed-tier: Fixture staging's ${tea.ref} replays in rounds on stg at ${STAGING_URL}, and the next candidate waits for prd to take it`);
  }
}

// A shared cluster (AFK-1141): Fixture's `cluster`, a workspace on the
// stand-in, hosts Fixture chain's stg and prd, so a delivery to it reads
// their chain and waits while a delivery to either is running, or was
// evaluated in the last hour and not yet confirmed. Declared once Fixture
// chain exists.
{
  const hosted = (await store.listProducts()).find((p) => p.name === "Fixture chain")!;
  await store.putDeliveryTarget(product.id, "cluster", {
    kind: "terraform",
    api: "stub://tfc",
    organization: "fixture",
    workspace: `${tier}-fixture-cluster`,
    repo: "fixture",
    directory: "infra",
    credential: path.join(secrets, "tfc-token"),
    config: null,
    health: null,
    hosts: [
      { product: hosted.name, target: "stg" },
      { product: hosted.name, target: "prd" },
    ],
  });
}

// On a hub's fixture board only (AFK-814): a second product whose
// environment changes cluster-level things, `cluster: virtual`, so it gets a
// virtual cluster in its cell and installs a CRD of its own there, which the
// cell's cluster never sees. Its page names the commit, as the fixture's does.
if (onHubBoard) {
  const virtual = await store.createProduct("Fixture virtual", {
    ask: "A fixture whose environment installs a CRD of its own, so a hub proves a virtual cluster.",
    todoPrefix: "FXV",
  });
  await store.createProductRepo(virtual.id, "fixture-virtual");
  const vPath = (await store.getProduct(virtual.id))!.repos[0].localPath;
  const vFiles: Record<string, string> = {
    "README.md": "# Fixture virtual\n\nA hub's fixture whose environment runs in a virtual cluster. Nothing here is real.\n",
    ".afk/environment.yaml": [
      "# A virtual cluster of its own (AFK-814): it installs a CRD.",
      "cluster: virtual",
      "images:",
      "  web:",
      "    args: { COMMIT_SHA: \"${sha}\" }",
      "manifests: deploy/",
      "health: /",
      "",
    ].join("\n"),
    Dockerfile: readFileSync(path.join(repoPath, "Dockerfile"), "utf8"),
    "site/index.html": "<!doctype html><title>Fixture virtual</title><h1>Fixture virtual</h1><p>Built from <code>__COMMIT__</code>, in a virtual cluster.</p>\n",
    "deploy/00-crd.yaml": [
      "apiVersion: apiextensions.k8s.io/v1",
      "kind: CustomResourceDefinition",
      "metadata: { name: widgets.fixture.afk.dev-squad.com }",
      "spec:",
      "  group: fixture.afk.dev-squad.com",
      "  names: { kind: Widget, plural: widgets, singular: widget }",
      "  scope: Namespaced",
      "  versions:",
      "    - name: v1",
      "      served: true",
      "      storage: true",
      "      schema: { openAPIV3Schema: { type: object, properties: { spec: { type: object, properties: { colour: { type: string } } } } } }",
      "",
    ].join("\n"),
    "deploy/10-widget.yaml": ["apiVersion: fixture.afk.dev-squad.com/v1", "kind: Widget", "metadata: { name: proof }", "spec: { colour: teal }", ""].join("\n"),
    "deploy/20-web.yaml": readFileSync(path.join(repoPath, "deploy", "web.yaml"), "utf8"),
  };
  for (const [file, text] of Object.entries(vFiles)) {
    mkdirSync(path.dirname(path.join(vPath, file)), { recursive: true });
    writeFileSync(path.join(vPath, file), text);
  }
  const vgit = (...args: string[]) =>
    execFileSync("git", ["-C", vPath, ...args], {
      cwd: tmpdir(),
      stdio: "ignore",
      env: { ...process.env, GIT_AUTHOR_NAME: "afk tier", GIT_AUTHOR_EMAIL: "tier@afk.invalid", GIT_COMMITTER_NAME: "afk tier", GIT_COMMITTER_EMAIL: "tier@afk.invalid" },
    });
  vgit("init", "-q", "-b", "main");
  vgit("add", ".");
  vgit("commit", "-q", "-m", "Fixture virtual");
  // On the lander as the fixture's repos are, so a landing redeploys its
  // integration environment (AFK-1598): off it, a Do's land is refused.
  await store.updateProductRepo(virtual.id, "fixture-virtual", { lander: true });
  console.log(`seed-tier: ${virtual.name} (${virtual.id}) at ${vPath}, on the hub's board only`);
}

console.log(
  `seed-tier: ${product.name} (${product.id}) at ${repoPath} — deck ${deck.id}, ` +
    `Do spend $${cum.toFixed(2)}, cap 1, in ${shown}`,
);
// A product delivered to Vercel (AFK-6274): its repo `web` is a small Next.js
// app whose vercel.json stops Git deploys, its client holds a fake token for
// the tier's stand-in for Vercel, which holds team acme, project acme-web and
// a staging custom environment (`vercel-stub.json` in the tier's home), and
// its Ops policy lets a Do or the ops manager deliver acme-web-stg and
// acme-web-prd. No target or chain is declared: a person accepts those on
// set_target's and set_chain's cards, as the kind's journey begins.
{
  const web = await store.createProduct("Fixture web", {
    clientId: product.clientId,
    ask: "A fixture app delivered to Vercel: staging, then production (AFK-6274).",
    todoPrefix: "FXW",
  });
  await store.createProductRepo(web.id, "web");
  const wPath = (await store.getProduct(web.id))!.repos[0].localPath;
  const wgit = (...args: string[]) =>
    execFileSync("git", ["-C", wPath, ...args], {
      cwd: tmpdir(),
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "afk tier", GIT_AUTHOR_EMAIL: "tier@afk.invalid", GIT_COMMITTER_NAME: "afk tier", GIT_COMMITTER_EMAIL: "tier@afk.invalid" },
    }).trim();
  const files: Record<string, string> = {
    "README.md": "# Fixture web\n\nA Next.js app delivered to the tier's stand-in for Vercel (AFK-6274). Nothing here is real.\n",
    "package.json": JSON.stringify({ name: "fixture-web", private: true, scripts: { dev: "next dev", build: "next build", start: "next start" }, dependencies: { next: "16.0.0", react: "19.2.0", "react-dom": "19.2.0" } }, null, 2) + "\n",
    "vercel.json": JSON.stringify({ git: { deploymentEnabled: false }, headers: [{ source: "/(.*)", headers: [{ key: "X-Content-Type-Options", value: "nosniff" }] }] }, null, 2) + "\n",
    "app/layout.tsx": "export default function Layout({ children }: { children: React.ReactNode }) {\n  return (\n    <html lang=\"en\">\n      <body>{children}</body>\n    </html>\n  );\n}\n",
    "app/page.tsx": "export default function Page() {\n  return <h1>Fixture web</h1>;\n}\n",
    "app/api/health/route.ts": "export function GET() {\n  return Response.json({ commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null });\n}\n",
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(wPath, file)), { recursive: true });
    writeFileSync(path.join(wPath, file), text);
  }
  wgit("init", "-q", "-b", "main");
  wgit("add", ".");
  wgit("commit", "-q", "-m", "Fixture web: a Next.js app");
  writeFileSync(path.join(wPath, "app/page.tsx"), "export default function Page() {\n  return <h1>Fixture web, second</h1>;\n}\n");
  wgit("commit", "-q", "-am", "Fixture web: a second commit to deliver");
  const { bareRepoPath: wBare, prepareBare: wPrepare } = await import("../src/lib/git-remote");
  await wPrepare(wBare((await store.getProduct(web.id))!.slug, "web"), wPath);
  writeFileSync(path.join(secrets, "vercel-acme"), JSON.stringify({ token: "fixture-vercel-token" }), { mode: 0o600 });
  const { vercelStubWorld } = await import("../src/lib/delivery/vercel-stub");
  const vercelWorld = vercelStubWorld("acme", "acme-web", ["staging"]);
  // A person's token for team acme on the stand-in (AFK-9817), which + Connection › Vercel › A token takes: fake, as the tier's every key is.
  vercelWorld.people = { "fixture-vercel-person-token": { username: "fixture-person", teams: ["acme"], scoped: true } };
  writeFileSync(path.join(home, "vercel-stub.json"), JSON.stringify(vercelWorld, null, 2) + "\n");
  // The client's Vercel binding as AFK-6275's callback kept it: the delivery secret vercel-acme holding the stand-in's
  // installation token, and the installation naming it. The boot moves it into a connection (AFK-9817).
  {
    const { writeDeliverySecret } = await import("../src/lib/delivery/secrets");
    const { stubVercelToken } = await import("../src/lib/connections/vercel-oauth-stub");
    const team = vercelWorld.teams.acme;
    await writeDeliverySecret(product.clientId, "vercel-acme", { token: stubVercelToken(team.id) });
    await store.claimVercelInstallation({ teamId: team.id, teamSlug: "acme", clientId: product.clientId, configurationId: `icfg_${team.id}`, projects: [{ id: team.projects["acme-web"].id, name: "acme-web" }], secretName: "vercel-acme" });
  }
  const webPolicy = await store.createDoc(
    { productId: web.id, roleJob: "ops_manager" },
    OPS_POLICY_TITLE,
    [
      "# Ops policy",
      "",
      "The integration tier's Vercel fixture. Everything here is local: `stub://vercel` is the tier's stand-in for Vercel, and its token is fake.",
      "",
      `- **Delivered environments** (AFK-6274): \`acme-web-stg\`, the Vercel project acme/acme-web's staging environment, and \`acme-web-prd\`, its production, as targets the user accepts on set_target's card. A Do or the ops manager may deliver either, and roll either back by delivering an earlier commit. The token is the delivery secret at ${path.join(secrets, "vercel-acme")}.`,
      "- **Sessions may not** push anywhere, add a remote, or touch any path outside this tier's AFK_HOME.",
      "",
      "```ops-schedule",
      "deliver: acme-web-stg by do, ops_manager",
      "deliver: acme-web-prd by do, ops_manager",
      "```",
    ].join("\n"),
  );
  await store.setDocAccepted(webPolicy.id, true);
  await store.setProductRole(web.id, "ops_manager", true);
  console.log(`seed-tier: ${web.name} (${web.id}) at ${wPath}`);
}

// The real board's size (AFK-1744), on the afk stand-in, so a Do's proof on the tier is a proof at size. What the
// real board holds is `REAL` in src/lib/real-board.ts (AFK-2035), which the route budgets project each list to:
// the stand-in gains the budgets' own units as many as SEEDED's open todos on one product hold, each of their shapes
// stopping where it would take a count past SEEDED (AFK-2105), with what the seed already holds counted, then todos
// in bulk until it holds SEEDED's open and closed, each with a body of a real one's length, since what a list sends
// is what grows with it, and open todos on a neighbour until the board holds SEEDED's open todos. SEEDED is REAL less
// TIER_MARGIN, the larger of 5% and 20 (AFK-2159), so a proof that files todos or puts up cards takes no count past REAL. Every unit's session
// has ended with no CLI session and nothing bulk names a filing session, so a boot resumes nobody and wakes nobody.
// The stand-in holds the hub's order too (AFK-8490, `ORDER`): placed rows holding work the sweep could start, upkeep's
// order, Activity cards resting on a recorded install wait with their landings landed, and the lander's record, so
// the schedule projects here what it projects there. What holds that work is the stand-in's weekly spend ceiling of
// $0, which the chrome and Settings show: the sweep starts and revives nothing under it, whatever the clock, while
// Plan, pace, Up next and a milestone's standing read no ceiling. A person's Start is not held by it. Mac jobs alone
// are left out: a Mac joining the tier would run them. Last but the accounts, so every other shape is counted, and
// the board-size reading finds nothing outgrown here, a proof's own rows included.
// `AFK_TIER_SCALE=small` keeps the same shapes at a few rows each, for the suite's seed test.
{
  const small = process.env.AFK_TIER_SCALE === "small";
  const { SEEDED, unitsForReal, boardProduct, addUnits } = await import("../src/lib/real-board");
  // The real board's bulk shapes, read with query_history at 01:08 UTC on 29 Nov 2026 (AFK-10769) and again at
  // 02:26 UTC on 31 Dec 2026 (AFK-15288), across every product: 3,866 needs (3,354 on 29 Nov), 254 of them between
  // open todos on 29 Nov (243 on 31 Dec) and 501 from 197 open todos onto closed ones (398 from 138), 699
  // explorations (655) and 146 epics (134). Each is held at the more of the two, since needs between open work fall as
  // well as grow, and a read's cost grows with them: a smaller seed would make the reads easier than the hub's have been.
  const BULK = { needs: 3900, chained: 260, onClosed: 510, waiting: 200, epics: 150, explorations: 700 };
  // The hub's order on afk (AFK-8490), read with query_history at 21:06 to 21:51 UTC on 20 Nov 2026 and at 01:09 UTC
  // on 29 Nov 2026 (AFK-10769), each held at the most read, since the order falls as well as grows. Read again at
  // 02:27 UTC on 31 Dec 2026 (AFK-15288), in a holiday fortnight, it held less of each, so none moved: 10 placed rows
  // holding open work of 107, 51 todos in upkeep's order and 9 startable, one recorded wait, 7 landings landing now,
  // and 292 landings on afk at 4.45 minutes and 21 on afk-deploy at 0.58, over 282 todos. What the figures were read as:
  // 77 placed rows, 20 of them holding open work (94 and 10 on 29 Nov); 331 todos in upkeep's order, 274 of them
  // startable (287 and 214); 29 recorded install or delivery waits (19 Nov's, the most read; 3 on 29 Nov); 26
  // landings in what the schedule reads as landing now (29 Nov's: 24 landed on open Activity todos and 2 running);
  // and a lander record over the 14 days to 29 Nov of 1,604 landings on afk at a mean of 7.37 minutes over its last
  // 100, with no restart recorded since the lander's restart step went (AFK-10549), and 103 on afk-deploy at 0.69
  // (108 to 20 Nov), over 1,553 todos closed done with a Do. Held at the most read, as BULK is; the placed
  // rows are the units' own (`startablePlaced`). SEEDED's open todos leave 251 of upkeep's 274 startable, past
  // the 214 the hub held on 29 Nov, since SEEDED's raised sessions let 52 units' asks and trust todos in, not 36 (AFK-10769).
  const ORDER = small
    ? { placed: 2, upkeep: 6, startable: 5, waits: 3, landed: 2, doneWithDo: 4, lander: [{ repo: "afk", landings: 5, minutes: 9.27, restartS: 1.2 }, { repo: "afk-deploy", landings: 1, minutes: 0.82, restartS: 0 }] }
    : { placed: 20, upkeep: 331, startable: 274, waits: 29, landed: 26, doneWithDo: 1553, lander: [{ repo: "afk", landings: 1604, minutes: 7.37, restartS: 0 }, { repo: "afk-deploy", landings: 108, minutes: 0.69, restartS: 0 }] };
  const started = Date.now();
  const units = small ? 3 : unitsForReal(SEEDED);
  // Activity's Dos waiting on an install, first, so the units' cards make room for them under SEEDED's (AFK-8490).
  // Each is a person's todo, whose Do landed and recorded a wait for an install carrying what it landed: a commit
  // a merge puts on the stand-in's main, so the sweeps judge it on afk's main and mark none impossible (AFK-11130),
  // and which no install descends from, since none runs the stand-in's main, so the wait stands. A queued or
  // running landing would run again on the stand-in's repo at the tier's boot (`takeOverLandings`), so its landings
  // are landed ones, which the schedule reads as landing now while the todo is open on Activity.
  const standInAfk = (await store.getProduct(platformStandIn.id))!.repos.find((r) => r.name === "afk")!.localPath;
  const asTier = { ...process.env, GIT_AUTHOR_NAME: "afk tier", GIT_AUTHOR_EMAIL: "tier@afk.invalid", GIT_COMMITTER_NAME: "afk tier", GIT_COMMITTER_EMAIL: "tier@afk.invalid" };
  const emptyTree = execFileSync("git", ["-C", standInAfk, "mktree"], { cwd: tmpdir(), input: "", encoding: "utf8", env: asTier }).trim();
  const landedCommits: string[] = [];
  for (let i = 0; i < ORDER.waits; i++) {
    const waiting = await store.createTodo(platformStandIn.id, `Waiting ${i + 1}`, BY_HUMAN, `Waiting ${i + 1}'s body: landed, and waits for an install carrying it.`);
    await store.setTodoOnActivity(BY_PLATFORM, waiting.id, true);
    const waitingDo = await store.createSession("todo", waiting.id, "Do", "do");
    await store.setSessionStatus(waitingDo.id, "ended");
    const commit = execFileSync("git", ["-C", standInAfk, "commit-tree", emptyTree, "-m", `What ${waiting.ref} landed`], { cwd: tmpdir(), encoding: "utf8", env: asTier }).trim();
    landedCommits.push(commit);
    await store.setTodoWait(BY_PLATFORM, waiting.id, { on: { kind: "install", commit }, why: "waits for an install carrying what it landed" });
    if (i >= ORDER.landed) continue;
    const landing = await store.createLanding({ productId: platformStandIn.id, repoName: "afk", sessionId: waitingDo.id, ref: waiting.ref, branch: `s/${waiting.ref}/landed`, headSha: commit });
    await store.updateLanding(landing.id, { state: "landed", landedSha: commit });
  }
  // One merge onto main, with main's own tree, takes every one of them in, leaving the checkout's files as they were.
  const mainTip = execFileSync("git", ["-C", standInAfk, "rev-parse", "HEAD"], { cwd: tmpdir(), encoding: "utf8" }).trim();
  const merged = execFileSync("git", ["-C", standInAfk, "commit-tree", `${mainTip}^{tree}`, "-p", mainTip, ...landedCommits.flatMap((c) => ["-p", c]), "-m", "What the waiting Dos landed"], { cwd: tmpdir(), encoding: "utf8", env: asTier }).trim();
  execFileSync("git", ["-C", standInAfk, "update-ref", "HEAD", merged, mainTip], { cwd: tmpdir(), env: asTier });
  // Passed by the roles as history, as every other commit of the stand-in's main is (AFK-1751).
  for (const sha of [...landedCommits, merged]) {
    await store.recordVerdict({ productId: platformStandIn.id, repo: "afk", sha, role: "tech_lead", verdict: "pass", note: "the tier's stand-in", sessionId: null, fixedBy: null, replacedNote: null });
  }
  const held = await store.boardCounts();
  const board = await boardProduct(store, "afk", platformStandIn.id);
  // The board-wide counts less what the seed already holds; an epic's, a todo's and a product's are the units' own.
  board.upTo = { ...SEEDED, cards: SEEDED.cards - held.cards, inboxItems: SEEDED.inboxItems - held.storedSessions - STAND_IN_INBOX, sessions: SEEDED.sessions - held.storedSessions };
  board.startablePlaced = ORDER.placed;
  await addUnits(store, board, units);
  // The rest of SEEDED's open findings under one source of the stand-in's (AFK-3567), woken so no wake fires.
  const findings = small ? 0 : Math.max(0, SEEDED.productOpenFindings - (await store.boardCounts()).productOpenFindings);
  if (findings > 0) {
    const readings = Array.from({ length: findings }, (_, i) => ({ advisory: `GHSA-seeded-${i + 1}`, package: `seeded-package-${i + 1}`, installedVersion: "1.0.0", severity: "HIGH" as const }));
    const opened = await store.recordVulnerabilityScan(platformStandIn.id, "repo:seeded", { readings });
    await store.markVulnerabilitiesWoken(opened.map((f) => f.id));
  }
  const onStandIn = async (state: "open" | "closed") => (await store.listTodosForProduct(platformStandIn.id)).filter((t) => t.state === state).length;
  const open = small ? 6 : Math.max(0, SEEDED.productOpenTodos - (await onStandIn("open")));
  const closed = small ? 24 : Math.max(0, SEEDED.productClosedTodos - (await onStandIn("closed")));
  // Upkeep's startable work is each unit's found todo and the last of the bulk's open work, which the chains leave
  // free, out of the epics (every third todo is in one): the units' own needs between open todos already pass the
  // real board's, so the bulk chains only the rest, its needs onto closed work in the same share (AFK-8490).
  let freeTail = 0;
  for (let free = 0; free < ORDER.startable - units && freeTail < open; freeTail++) if ((closed + open - 1 - freeTail) % 3 !== 0) free++;
  const chainedOf = (most: number) => Math.max(0, Math.min(most, open - freeTail));
  const waitingOf = (most: number) => Math.min(most, chainedOf(most));
  const size = small
    ? { open, closed, needs: 12, chained: chainedOf(4), onClosed: Math.min(2, waitingOf(3)), waiting: waitingOf(3), epics: 3, explorations: 5 }
    : {
        open,
        closed,
        needs: BULK.needs - units * 3,
        chained: chainedOf(BULK.chained),
        onClosed: Math.round((BULK.onClosed * waitingOf(BULK.waiting)) / BULK.waiting),
        waiting: waitingOf(BULK.waiting),
        epics: BULK.epics,
        explorations: BULK.explorations - units,
      };
  const CHAIN = small ? 2 : 12;
  const body = (i: number) =>
    [
      `Seeded at the real board's size (AFK-1744), number ${i}.`,
      "",
      "**Why.** A list's payload and a read's cost are measured against a board this size, so a todo here carries a body as long as a real one: a paragraph of why, a few bullets of what, and a done-when.",
      "",
      "**What.**",
      "- The first change, which names a file and the function it touches.",
      "- The second, which names the screen it shows on and the words it uses.",
      "- The third, which says what is left alone and why.",
      "",
      "**Done when** the change is on main and driven on the integration tier, each criterion cited by number.",
    ].join("\n");
  const epics: string[] = [];
  for (let i = 0; i < size.epics; i++) epics.push((await store.createEpic({ productId: platformStandIn.id, title: `Seeded epic ${i + 1}`, label: `Arc ${i + 1}` })).id);
  // Open work joins only as many of them as keep the board's live epics at SEEDED's; closed work joins any.
  const live = Math.max(1, Math.min(epics.length, SEEDED.liveEpics - (await store.boardCounts()).liveEpics));
  const made: string[] = [];
  for (let i = 0; i < size.closed + size.open; i++) {
    const t = await store.createTodo(platformStandIn.id, `Seeded work ${i + 1} at the real board's size`, BY_HUMAN, body(i + 1));
    made.push(t.id);
    if (i % 3 === 0) await store.setTodoEpic(BY_PLATFORM, t.id, epics[(i / 3) % (i < size.closed ? epics.length : live)]);
    if (i < size.closed) await store.setTodoState(BY_PLATFORM, t.id, "closed", i % 7 === 6 ? "wont_do" : "done");
  }
  // Needs in the real board's shape (`BULK`), each naming an earlier todo: open work waits in short chains (its
  // deepest was 14), some open todos wait on closed ones, and the rest are history between closed todos. One chain
  // through all the open work would make every row's closure as long as the board.
  const openAt = (i: number) => size.closed + i;
  const edges: [number, number][] = [];
  for (let i = 0; i < size.chained; i++) edges.push([openAt(i), i % CHAIN === 0 ? (i * 7) % size.closed : openAt(i - 1)]);
  for (let i = 0; i < size.onClosed; i++) edges.push([openAt(i % size.waiting), (i * 11 + 3) % size.closed]);
  for (let i = 1; edges.length < size.needs && i < size.closed; i++) if (i % 5 !== 0) edges.push([i, i - 1]);
  for (const [at, on] of edges) await store.addTodoNeed(BY_PLATFORM, made[at], made[on]);
  for (let i = 0; i < size.explorations; i++) {
    const s = await store.createSession("product", platformStandIn.id, `Seeded exploration ${i + 1}`);
    await store.setSessionStatus(s.id, "ended");
  }
  // The rest of SEEDED's open todos on a neighbour of the stand-in's, as the real board's are spread over its products.
  const neighbour = small ? 0 : Math.max(0, SEEDED.openTodos - (await store.boardCounts()).openTodos);
  if (neighbour > 0) {
    const busy = await store.createProduct("afk's neighbour", { ask: "Open work beside the afk stand-in's, so the board holds the real board's open todos (AFK-2105)." });
    for (let i = 0; i < neighbour; i++) await store.createTodo(busy.id, `Neighbour's work ${i + 1}`, BY_HUMAN, body(i + 1));
  }
  // Upkeep's order (AFK-8490): its startable work first, each unit's found todo and the bulk's free work, then work
  // that waits on a need, as the hub's holds both. None on Activity, in an epic or on a row of its own, which a row holds.
  const { startable } = await import("../src/lib/needs");
  const rowed = new Set((await store.listPlacements([platformStandIn.id])).map((r) => r.key));
  const unplaced = (await store.listTodosForProduct(platformStandIn.id)).filter(
    (t) => t.state === "open" && t.onActivityAt === null && t.epicId === null && t.hold === null && !rowed.has(`todo:${t.id}`) && /^(Found|Unit|Placed|Seeded work) /.test(t.title),
  );
  const free: string[] = [];
  const waitsOnNeed: string[] = [];
  const needsOfUnplaced = await store.needsForTodos(unplaced.map((t) => t.id), unplaced);
  for (const t of unplaced) (startable(t, needsOfUnplaced.get(t.id)?.needs ?? []) ? free : waitsOnNeed).push(t.id);
  const upkeep = [...free.slice(0, ORDER.startable), ...waitsOnNeed.slice(0, ORDER.upkeep - Math.min(free.length, ORDER.startable))];
  // Each at upkeep's end in turn, as setUpkeepPosition puts one, in one statement.
  const { byParam } = await import("../src/lib/store/todo-history");
  await connection.db
    .prepare(
      `UPDATE todos t SET upkeep_position = o.n + COALESCE(
         (SELECT MAX(e.upkeep_position) FROM todos e WHERE e.product_id = t.product_id AND e.state = 'open' AND e.upkeep_position IS NOT NULL), 0)
       FROM json_array_elements_text(@ids::json) WITH ORDINALITY AS o(id, n)
       WHERE t.id = o.id AND set_config('afk.by', statement_timestamp()::text || chr(31) || @by::text, true) IS NOT NULL`,
    )
    .run({ ids: JSON.stringify(upkeep), by: byParam(BY_PLATFORM) });
  // The lander's record over the 14 days (AFK-8490), which the schedule reads a landing's lander time from: each
  // unit's closed todo has a Do, and so does the bulk's closed work done until the record's count, and the landings
  // land each repo's commits in turn on those todos, by their Dos, spread over the days.
  const closedDone = (await store.listTodosForProduct(platformStandIn.id)).filter((t) => t.state === "closed" && t.outcome === "done" && /^(Closed|Seeded work) /.test(t.title));
  const withDo = [...closedDone.filter((t) => t.title.startsWith("Closed")), ...closedDone.filter((t) => t.title.startsWith("Seeded work"))].slice(0, ORDER.doneWithDo);
  // One statement for the lot, as the landings are: a Do one at a time is several round trips each, and a copy's
  // Postgres makes each one dear.
  const dos = (await connection.db
    .prepare(
      `WITH wanted AS (SELECT id FROM json_array_elements_text(@ids::json) AS w(id)),
       made AS (
         INSERT INTO sessions (id, altitude, attach_id, title, status, mode)
         SELECT gen_random_uuid()::text, 'todo', w.id, 'Do', 'ended', 'do' FROM wanted w
         WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.altitude = 'todo' AND s.attach_id = w.id AND s.mode = 'do')
         RETURNING id, attach_id
       )
       SELECT attach_id AS todo, id AS session FROM made
       UNION ALL
       SELECT DISTINCT ON (s.attach_id) s.attach_id, s.id FROM sessions s JOIN wanted w ON w.id = s.attach_id
       WHERE s.altitude = 'todo' AND s.mode = 'do'`,
    )
    .all({ ids: JSON.stringify(withDo.map((t) => t.id)) })) as { todo: string; session: string }[];
  const doOf = new Map(dos.map((d) => [d.todo, d.session]));
  const doneByDo = withDo.map((t) => ({ ref: t.ref, session: doOf.get(t.id)! }));
  const standInRepos = (await store.getProduct(platformStandIn.id))!.repos;
  const landingRows = ORDER.lander.flatMap((l) => {
    const repoDir = standInRepos.find((r) => r.name === l.repo)!.localPath;
    const shas = execFileSync("git", ["-C", repoDir, "rev-list", "main"], { cwd: tmpdir(), encoding: "utf8" }).trim().split("\n");
    return Array.from({ length: l.landings }, (_, i) => {
      const by = doneByDo[i % doneByDo.length];
      const startedAt = Date.now() - 14 * day + ((i + 0.5) * (14 * day - 3600_000)) / l.landings;
      const endedAt = startedAt + l.minutes * 60_000;
      return { repo: l.repo, session: by.session, ref: by.ref, sha: shas[i % shas.length], result: JSON.stringify({ restart: { state: "restarted", endedAt: new Date(endedAt + l.restartS * 1000).toISOString() } }), started: new Date(startedAt).toISOString(), ended: new Date(endedAt).toISOString() };
    });
  });
  await connection.db
    .prepare(
      `INSERT INTO landings (id, product_id, repo_name, session_id, ref, branch, head_sha, state, landed_sha, result, created_at, started_at, ended_at)
       SELECT gen_random_uuid()::text, @product, r.repo, r.session, r.ref, 's/' || r.ref || '/landed', r.sha, 'landed', r.sha, r.result, r.started::timestamptz, r.started::timestamptz, r.ended::timestamptz
       FROM json_to_recordset(@rows::json) AS r(repo text, session text, ref text, sha text, result text, started text, ended text)`,
    )
    .run({ product: platformStandIn.id, rows: JSON.stringify(landingRows) });
  // What holds the order's work (AFK-8490): a weekly spend ceiling of $0 on the stand-in, read and reached, with its
  // crossing already told, so the sweep's candidates leave the stand-in out and the notify sweep wakes nobody.
  await store.setSpendCeilingCap(platformStandIn.id, 0);
  await store.setSpendCeilingReading(platformStandIn.id, (await store.spendTotal({ productId: platformStandIn.id, from: at(-7 * day), to: at(1) })).costUsd, at(0));
  await store.setCeilingOver(platformStandIn.id, true);
  console.log(`seed-tier: the afk stand-in's order: ${ORDER.placed} startable placed rows, ${upkeep.length} todos in upkeep's order (${Math.min(free.length, ORDER.startable)} startable), ${ORDER.waits} Activity cards on an install wait, ${ORDER.landed} of them landed, ${landingRows.length} landings over 14 days on ${doneByDo.length} todos done by a Do, and a $0 spend ceiling`);
  console.log(`seed-tier: the afk stand-in at the real board's size: ${units} units of the route budgets' board, then ${findings} open findings, ${made.length} todos, ${edges.length} needs, ${size.epics} epics, ${size.explorations} explorations in bulk, and ${neighbour} open todos on a neighbour, in ${Math.round((Date.now() - started) / 1000)} s`);
}

// Metrics' Code health section (AFK-11279), its three records over six weeks from the day each began, four weeks
// before the running one. Two demo products: Acme Storefront has adopted Code health, its Quality register's Code
// health row targeting 98% and its first counted week below it; Globex Billing has neither, with a week in which
// nothing landed and no file past a limit changed in four weeks. Globex Portal's main was last read nine days ago and
// its newest reading, two days ago, failed, so All names it unread, since an unmoved main's reading stands (AFK-13691).
// The afk stand-in's two repos are read at main with afk's own hotspots, and at full size the afk stand-in's neighbour
// carries the real board's week (`WEEK_OF_CODE_HEALTH`), whose landings no schedule reads. Every other repo's newest
// reading is an hour old, so the daily sweep reads none of them again while a copy lives (`mainDue`).
{
  const { seedCodeHealth } = await import("../src/lib/hub-seed-code-health");
  const { WEEK_OF_CODE_HEALTH } = await import("../src/lib/real-board");
  const { QUALITY_REGISTER_TITLE } = await import("../src/lib/domain/sessions");
  const small = process.env.AFK_TIER_SCALE === "small";
  const demo = async (name: string, repos: string[]) => {
    const made = await store.createProduct(name, { clientId: product.clientId, ask: `${name}: a demo of Metrics' Code health section (AFK-11279).` });
    for (const repo of repos) await store.createProductRepo(made.id, repo);
    const todo = await store.createTodo(made.id, `${name}'s landed work`, BY_HUMAN);
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    return { productId: made.id, repos, todo: { id: todo.id, ref: todo.ref } };
  };
  const acme = await demo("Acme Storefront", ["storefront"]);
  await store.createDoc({ productId: acme.productId }, "Verification standard", "# Verification standard\n\n## Code health\n\nAdopted from afk's starter version 1.\n");
  const register = await store.createDoc(
    { productId: acme.productId, roleJob: "tech_lead" },
    QUALITY_REGISTER_TITLE,
    "Acme Storefront's qualities.\n\n| # | Quality | Target | Owner |\n|---|---|---|---|\n| Q1 | Code health | 98% of new or changed functions landed each week carry no Code health smell. | Tech lead |\n",
  );
  await store.setDocAccepted(register.id, true);
  const billing = await demo("Globex Billing", ["billing"]);
  const portal = await demo("Globex Portal", ["portal"]);
  const standIn = (await store.getProduct(platformStandIn.id))!;
  const hot = (path: string, functions: number, landings: number) => ({ path, functions, ownFigures: 0, landings });
  const plans: HealthPlan[] = [
    {
      ...acme,
      landings: small ? 20 : 160,
      asks: small ? 10 : 120,
      missedPerMille: [0, 24, 8, 6, 5, 4],
      weeksAgo: 4,
      main: {
        functionsPast: 640,
        files: 900,
        functions: 12_000,
        withFindings: 210,
        changed: 38,
        hotspots: [hot("src/checkout/basket.ts", 31, 22), { ...hot("src/catalogue/search.ts", 18, 19), ownFigures: 1, figures: ["average complexity 7.7 (limit 3.9)"] }, hot("src/orders/refunds.ts", 12, 14), hot("src/pricing/rules.ts", 9, 11), hot("src/accounts/session.ts", 4, 9)],
      },
    },
    { ...billing, landings: small ? 10 : 40, asks: small ? 4 : 30, missedPerMille: [0, 14, 21, 0, 10, 0], quietWeek: 3, weeksAgo: 4, main: { functionsPast: 96, files: 212, functions: 1_904, withFindings: 31, changed: 0, hotspots: [] } },
    { ...portal, landings: small ? 4 : 12, asks: 0, missedPerMille: [0, 0, 0, 0, 0, 0], weeksAgo: 4, readUntilDaysAgo: 9, failedDaysAgo: 2, main: { functionsPast: 40, files: 80, functions: 700, withFindings: 12, changed: 0, hotspots: [] } },
    {
      productId: standIn.id,
      repos: standIn.repos.map((r) => r.name),
      todo: { id: platformTodo.id, ref: platformTodo.ref },
      landings: 0,
      asks: 0,
      missedPerMille: [0, 0, 0, 0, 0, 0],
      weeksAgo: 4,
      main: {
        functionsPast: 4_212,
        files: 4_688,
        functions: 113_902,
        withFindings: 1_200,
        changed: 391,
        hotspots: [hot("cell-agent/agent.mts", 118, 131), hot("src/lib/lander.ts", 47, 82), hot("src/lib/wakes.ts", 23, 117), hot("cell-agent/templates.mts", 49, 52), hot("src/lib/store/sessions.ts", 21, 61)],
      },
    },
  ];
  const neighbour = small ? undefined : (await store.listProducts()).find((p) => p.name === "afk's neighbour");
  if (neighbour) {
    // The rest of the board's repos read daily, and the board's week of landings and asks, on the neighbour.
    const repos = Array.from({ length: WEEK_OF_CODE_HEALTH.repos - plans.reduce((n, p) => n + p.repos.length, 0) }, (_, i) => `neighbour-${i + 1}`);
    for (const repo of repos) await store.createProductRepo(neighbour.id, repo);
    const work = (await store.listTodosForProduct(neighbour.id))[0];
    plans.push({
      productId: neighbour.id,
      repos,
      todo: { id: work.id, ref: work.ref },
      landings: WEEK_OF_CODE_HEALTH.landings,
      asks: WEEK_OF_CODE_HEALTH.asks,
      missedPerMille: [0, 6, 5, 5, 4, 4],
      weeksAgo: 4,
      main: { functionsPast: 300, files: 400, functions: 6_000, withFindings: 60, changed: 9, hotspots: [hot("src/app.ts", 12, 30)] },
    });
  }
  // A Do on Acme's work that started before the six weeks, so Metrics steps back through them: its weeks begin at
  // the board's first Do, and every other Do here starts at the seed.
  const early = await store.createSession("todo", acme.todo.id, "Do", "do");
  await store.setSessionStatus(early.id, "ended");
  await connection.db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run(at(-8 * 7 * day), early.id);
  const started = Date.now();
  const made = await seedCodeHealth(connection.db, plans);
  console.log(`seed-tier: Code health's records: ${made.landings} landings landed with their code-health runs, ${made.asks} Verify asks and ${made.readings} readings of main, in ${Math.round((Date.now() - started) / 1000)} s`);
}

// Fixture's journeys (AFK-1856), one in each state the Journeys pages draw
// today, and one whose test passed only on a retry, minted last so no ref
// seeded above moves. A journey's state is the lander's once its test passes
// at a landing (AFK-1852), and Fixture's repo runs no journey test; an
// acceptance is a person's Accept (AFK-1862), not built yet. So both are
// written here as rows, the acceptance by nobody the tier knows. Fixture's
// repo declares none of them, so each reads "Not declared on main". A
// journey reads changed only where main declares it and its test, its entry
// or a landed todo naming it changed since the accepted commit, as
// production's gate reads it (AFK-3754), so *A visitor pays for an order*
// reads accepted, with the todos naming it listed.
{
  const journey = (title: string, roles: string[], why: string) => store.addJourney({ productId: product.id, title, roles, why });
  const naming = async (title: string, ref: string, how: "flight" | "done") => {
    const t = await store.createTodo(product.id, title, BY_HUMAN, `Changes ${ref}.`);
    await store.setTodoAcceptance(BY_PLATFORM, t.id, `1. ${title}.\nJourney: ${ref}`);
    if (how === "flight") await store.setTodoOnActivity(BY_PLATFORM, t.id, true);
    else await store.setTodoState(BY_PLATFORM, t.id, "closed", "done");
    return t;
  };
  const state = (id: string, to: "complete" | "retired") => connection.db.prepare("UPDATE journeys SET state = ? WHERE id = ?").run(to, id);
  const accept = (id: string, version: string, ms: number) =>
    connection.db
      .prepare("INSERT INTO journey_acceptances (id, journey_id, version, recording, person_id, accepted_at) VALUES (?, ?, ?, NULL, 'seed', ?)")
      .run(`seed-acceptance-${id}`, id, version, at(ms));

  const building = await journey("A visitor signs up from the home page", ["Visitor"], "Every account starts here.");
  await naming("The sign-up form asks for an email first", building.ref, "flight");
  const complete = await journey("A visitor signs in and out", ["Visitor", "Admin"], "Nothing else works until a visitor is signed in.");
  await state(complete.id, "complete");
  const accepted = await journey("An admin resets a visitor's password", ["Admin", "Visitor"], "A visitor locked out calls the admin.");
  const reset = await naming("The reset link expires after a day", accepted.ref, "done");
  await state(accepted.id, "complete");
  await accept(accepted.id, "tier-0.1.1", 1000);
  const changed = await journey("A visitor pays for an order", ["Visitor"], "It is how the fixture is paid.");
  await state(changed.id, "complete");
  await accept(changed.id, "tier-0.1.0", -2 * day);
  await naming("The receipt names the card's last four digits", changed.ref, "done");
  await naming("A declined card says why", changed.ref, "flight");
  const retired = await journey("An admin exports visitors as CSV", ["Admin"], "The export moved to the reports page.");
  await state(retired.id, "retired");
  // The reset journey's test passed only on a retry at the landing of the
  // todo that changed it (AFK-1852's runs). Its steps are read, by the
  // lander's own parser, from a report Playwright 1.64 wrote of a real run of
  // such a test, which failed its second step and passed on the retry; the
  // open todo that took the flake's sighting, minted after every journey so
  // no ref above moves, is the one its page and row link (AFK-3504).
  const { parseTestReport } = await import("../src/lib/test-report");
  const [ran] = parseTestReport(readFileSync(new URL("../src/lib/fixtures/playwright-flaky-steps.json", import.meta.url), "utf8")).tests;
  const fix = await store.createTodo(
    product.id,
    `${ran.file} › ${ran.name} passes only on a retry`,
    { creator: "agent", part: "lander" },
    `Filed by the lander (AFK-3086): this test failed, then passed on its runner's own retry.\n\n- **Test:** \`${ran.file}\` › ${ran.name}\n- **Check:** \`readme\``,
  );
  const sha = "f".repeat(40);
  const landing = await store.createLanding({ productId: product.id, repoName: "fixture", sessionId: null, ref: reset.ref, branch: "reset-link", headSha: sha });
  await store.recordJourneyRuns(product.id, landing.id, sha, [{ ref: accepted.ref, check: "readme", result: "flaky", steps: ran.steps, fix: fix.ref }]);
  await store.updateLanding(landing.id, { state: "landed", landedSha: sha });
  // A journey with a real test (AFK-1861): a one-page order form and a
  // Playwright test of three named steps, declared on main and run at
  // landing by a `journeys` check in Playwright's own image, so a landing
  // that changes the test has the journey recorded, with afk's kit preloaded
  // from outside. The test imports nothing of afk's. Only a landing that
  // touches it, or the form, pays for the image.
  const orders = await journey("A guest orders a coffee", ["Guest"], "Most of the fixture's visits end in an order.");
  await state(orders.id, "complete");
  {
    const files: Record<string, string> = {
      "site/order.html": [
        "<!doctype html><title>Order</title>",
        "<h1>Order a coffee</h1>",
        "<label>Your name <input id=name></label>",
        "<label><input type=checkbox id=oat> Oat milk</label>",
        "<button onclick=\"setTimeout(() => (document.getElementById('o').textContent = 'Thanks ' + document.getElementById('name').value + (document.getElementById('oat').checked ? ' (oat)' : '')), 300)\">Place order</button>",
        "<p id=o role=status></p>",
        "",
      ].join("\n"),
      "e2e/playwright.config.js": [
        "// The fixture's journey tests (AFK-1861): plain Playwright, reporting JSON for the lander.",
        "const path = require(\"node:path\");",
        "module.exports = {",
        "  testDir: __dirname,",
        "  reporter: [[\"list\"], [\"json\", { outputFile: path.join(__dirname, \"..\", \"test-results\", \"journeys.json\") }]],",
        "  use: { viewport: { width: 1280, height: 800 } },",
        "};",
        "",
      ].join("\n"),
      "e2e/order.spec.js": [
        "const path = require(\"node:path\");",
        "const { expect, test } = require(\"@playwright/test\");",
        "",
        "test(\"a guest orders a coffee\", async ({ page }) => {",
        "  await test.step(\"Give your name\", async () => {",
        "    await page.goto(`file://${path.join(__dirname, \"..\", \"site\", \"order.html\")}`);",
        "    await page.getByLabel(\"Your name\").fill(\"Ada\");",
        "  });",
        "  await test.step(\"Choose oat milk\", async () => {",
        "    await page.getByLabel(\"Oat milk\").check();",
        "  });",
        "  await test.step(\"Place the order\", async () => {",
        "    await page.getByRole(\"button\", { name: \"Place order\" }).click();",
        "    await expect(page.getByRole(\"status\")).toHaveText(\"Thanks Ada (oat)\");",
        "  });",
        "});",
        "",
      ].join("\n"),
      // The order form's still (AFK-1866): a test that attaches its screenshot, which a todo naming
      // `Still:` names with name_still, so its landing puts the still to a person.
      "e2e/form.spec.js": [
        "const path = require(\"node:path\");",
        "const { test } = require(\"@playwright/test\");",
        "",
        "test(\"the order form, empty\", async ({ page }, testInfo) => {",
        "  await page.goto(`file://${path.join(__dirname, \"..\", \"site\", \"order.html\")}`);",
        "  await testInfo.attach(\"still\", { body: await page.screenshot(), contentType: \"image/png\" });",
        "});",
        "",
      ].join("\n"),
      ".afk/journeys.yaml": [
        "# The fixture's journeys (AFK-1850): how each one's test runs.",
        "journeys:",
        `  ${orders.ref}:`,
        "    test: { file: e2e/order.spec.js, name: a guest orders a coffee }",
        "    fast: journeys",
        "    slow: npm i --no-save --no-package-lock --silent @playwright/test@1.64.1 && npx playwright test -c e2e e2e/order.spec.js",
        "    surfaces: [{ kind: browser, name: Desk }]",
        "",
      ].join("\n"),
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repoPath, file)), { recursive: true });
      writeFileSync(path.join(repoPath, file), text);
    }
    writeFileSync(
      path.join(repoPath, ".afk", "checks.yaml"),
      readFileSync(path.join(repoPath, ".afk", "checks.yaml"), "utf8") +
        [
          "  # A guest orders a coffee, the fixture's journey with a real test (AFK-1861).",
          "  journeys:",
          "    image: mcr.microsoft.com/playwright:v1.64.1-noble",
          "    run: npm i --no-save --no-package-lock --silent @playwright/test@1.64.1 && npx playwright test -c e2e",
          "    paths: [e2e/**, site/order.html, bin/**, api/**]",
          "    report: test-results/journeys.json",
          "    env: { npm_config_cache: /cache/npm }",
          "    timeout: 10m",
          "    memory: 2g",
          "",
        ].join("\n"),
    );
    git("add", ".afk", "e2e", "site");
    git("commit", "-q", "-m", "A guest orders a coffee");
    // afk's remote was made from the checkout above, so its main takes this commit too.
    const { bareRepoPath: ordersBare } = await import("../src/lib/git-remote");
    execFileSync("git", ["-C", ordersBare(product.slug, "fixture"), "fetch", "-q", repoPath, "+main:main"], { cwd: tmpdir(), stdio: "ignore" });
  }
  // A terminal journey and an http one (AFK-1865): a small CLI a person keeps
  // a list with, and a small orders API that sends a webhook on each order,
  // each with a test the journeys check runs. Neither product file names
  // afk: the CLI's journey is its commands, sourced, so each is a step, and
  // the API's slow run hands afk's webhook receiver to the API as its own
  // WEBHOOK_URL. Nothing marks them changed, so nothing records them until a
  // landing touches them or a proof marks them.
  const cli = await journey("A person keeps a list from the terminal", ["Operator"], "The fixture's CLI is how an operator keeps track.");
  await state(cli.id, "complete");
  const api = await journey("A till places an order through the API", ["Till"], "Every order a till takes goes through the API.");
  await state(api.id, "complete");
  {
    const files: Record<string, string> = {
      "bin/fixture-cli": [
        "#!/bin/sh",
        "# The fixture's CLI: a list a person keeps from the terminal.",
        "set -e",
        'list="${FIXTURE_LIST:-${TMPDIR:-/tmp}/fixture-list}"',
        "touch \"$list\"",
        'case "$1" in',
        "  add) shift; printf '%s\\n' \"$*\" >> \"$list\"; printf '\\033[32madded\\033[0m %s\\n' \"$*\" ;;",
        "  list) if [ -s \"$list\" ]; then nl -w2 -s'. ' \"$list\"; else echo 'nothing yet'; fi ;;",
        "  done) item=$(sed -n \"${2}p\" \"$list\"); sed -i \"${2}d\" \"$list\"; printf '\\033[2mdone\\033[0m %s\\n' \"$item\" ;;",
        "  *) echo 'usage: fixture-cli add <thing> | list | done <n>' >&2; exit 2 ;;",
        "esac",
        "",
      ].join("\n"),
      "e2e/cli-journey.sh": [
        "# A person keeps a list from the terminal: what they type, in order.",
        "bin/fixture-cli add oat milk",
        "bin/fixture-cli add a flat white",
        "bin/fixture-cli list",
        "bin/fixture-cli done 1",
        "bin/fixture-cli list",
        "",
      ].join("\n"),
      "e2e/cli.spec.js": [
        "const { execFileSync } = require(\"node:child_process\");",
        "const { mkdtempSync } = require(\"node:fs\");",
        "const os = require(\"node:os\");",
        "const path = require(\"node:path\");",
        "const { expect, test } = require(\"@playwright/test\");",
        "",
        "test(\"a person keeps a list from the terminal\", async () => {",
        "  const list = path.join(mkdtempSync(path.join(os.tmpdir(), \"fixture-\")), \"list\");",
        "  const out = execFileSync(\"sh\", [\"e2e/cli-journey.sh\"], { cwd: path.join(__dirname, \"..\"), env: { ...process.env, FIXTURE_LIST: list } }).toString();",
        "  expect(out).toContain(\" 1. oat milk\");",
        "  expect(out).toMatch(/done.* oat milk/);",
        "  expect(out.trim().split(\"\\n\").at(-1)).toBe(\" 1. a flat white\");",
        "});",
        "",
      ].join("\n"),
      "api/server.js": [
        "// The fixture's orders API: orders kept in memory, and a webhook to WEBHOOK_URL as each is placed.",
        "const http = require(\"node:http\");",
        "const orders = [];",
        "const json = (res, status, body) => res.writeHead(status, { \"content-type\": \"application/json\" }).end(JSON.stringify(body));",
        "http",
        "  .createServer((req, res) => {",
        "    let body = \"\";",
        "    req.on(\"data\", (d) => (body += d));",
        "    req.on(\"end\", async () => {",
        "      if (req.method === \"POST\" && req.url === \"/orders\") {",
        "        const order = { id: orders.length + 1, ...JSON.parse(body || \"{}\"), status: \"placed\" };",
        "        orders.push(order);",
        "        if (process.env.WEBHOOK_URL) {",
        "          await fetch(process.env.WEBHOOK_URL, { method: \"POST\", headers: { \"content-type\": \"application/json\" }, body: JSON.stringify({ event: \"order.placed\", order }) }).catch(() => {});",
        "        }",
        "        return json(res, 201, order);",
        "      }",
        "      const id = req.url.match(/^\\/orders\\/(\\d+)$/)?.[1];",
        "      if (req.method === \"GET\" && id) return orders[id - 1] ? json(res, 200, orders[id - 1]) : json(res, 404, { error: \"no such order\" });",
        "      json(res, 404, { error: \"not found\" });",
        "    });",
        "  })",
        "  .listen(Number(process.env.PORT ?? 3100), \"127.0.0.1\", () => console.log(\"orders API listening\"));",
        "",
      ].join("\n"),
      "e2e/api.spec.js": [
        "const { spawn } = require(\"node:child_process\");",
        "const http = require(\"node:http\");",
        "const path = require(\"node:path\");",
        "const { expect, test } = require(\"@playwright/test\");",
        "",
        "const api = \"http://127.0.0.1:3100\";",
        "",
        "test(\"a till places an order through the API\", async () => {",
        "  // The webhook goes to WEBHOOK_URL where the run names one, else to a receiver of the test's own.",
        "  const hooks = [];",
        "  let receiver = null;",
        "  let hook = process.env.WEBHOOK_URL;",
        "  if (!hook) {",
        "    receiver = http.createServer((req, res) => {",
        "      let b = \"\";",
        "      req.on(\"data\", (d) => (b += d));",
        "      req.on(\"end\", () => (hooks.push(JSON.parse(b)), res.writeHead(204).end()));",
        "    });",
        "    await new Promise((r) => receiver.listen(0, \"127.0.0.1\", r));",
        "    hook = `http://127.0.0.1:${receiver.address().port}/hooks`;",
        "  }",
        "  const server = spawn(\"node\", [path.join(__dirname, \"..\", \"api\", \"server.js\")], { env: { ...process.env, PORT: \"3100\", WEBHOOK_URL: hook }, stdio: [\"ignore\", \"pipe\", \"inherit\"] });",
        "  try {",
        "    await new Promise((r) => server.stdout.on(\"data\", (d) => String(d).includes(\"listening\") && r()));",
        "    await test.step(\"Place an order\", async () => {",
        "      const res = await fetch(`${api}/orders`, { method: \"POST\", headers: { \"content-type\": \"application/json\" }, body: JSON.stringify({ item: \"flat white\", milk: \"oat\" }) });",
        "      expect(res.status).toBe(201);",
        "      expect(await res.json()).toMatchObject({ id: 1, status: \"placed\" });",
        "    });",
        "    await test.step(\"Read it back\", async () => {",
        "      const res = await fetch(`${api}/orders/1`);",
        "      expect(await res.json()).toMatchObject({ item: \"flat white\", milk: \"oat\" });",
        "    });",
        "    if (receiver) expect(hooks).toEqual([{ event: \"order.placed\", order: { id: 1, item: \"flat white\", milk: \"oat\", status: \"placed\" } }]);",
        "  } finally {",
        "    server.kill();",
        "    receiver?.close();",
        "  }",
        "});",
        "",
      ].join("\n"),
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repoPath, file)), { recursive: true });
      writeFileSync(path.join(repoPath, file), text);
    }
    chmodSync(path.join(repoPath, "bin", "fixture-cli"), 0o755);
    writeFileSync(
      path.join(repoPath, ".afk", "journeys.yaml"),
      readFileSync(path.join(repoPath, ".afk", "journeys.yaml"), "utf8") +
        [
          `  ${cli.ref}:`,
          "    test: { file: e2e/cli.spec.js, name: a person keeps a list from the terminal }",
          "    fast: journeys",
          "    slow: . e2e/cli-journey.sh",
          "    surfaces: [{ kind: terminal, name: Terminal }]",
          `  ${api.ref}:`,
          "    test: { file: e2e/api.spec.js, name: a till places an order through the API }",
          "    fast: journeys",
          "    # The install goes by the run's own proxy (a cell's gateway, or none), unrecorded; the API's traffic and its webhook go through afk's.",
          "    slow: HTTPS_PROXY=$AFK_RUN_PROXY https_proxy=$AFK_RUN_PROXY HTTP_PROXY=$AFK_RUN_PROXY http_proxy=$AFK_RUN_PROXY NO_PROXY=$AFK_RUN_NO_PROXY no_proxy=$AFK_RUN_NO_PROXY npm i --no-save --no-package-lock --silent @playwright/test@1.64.1 && WEBHOOK_URL=$AFK_WEBHOOKS/orders npx playwright test -c e2e e2e/api.spec.js",
          "    surfaces: [{ kind: http, name: Orders API }]",
          "",
        ].join("\n"),
    );
    git("add", ".afk", "e2e", "bin", "api");
    git("commit", "-q", "-m", "A person keeps a list from the terminal, and a till orders through the API");
    const { bareRepoPath: cliBare } = await import("../src/lib/git-remote");
    execFileSync("git", ["-C", cliBare(product.slug, "fixture"), "fetch", "-q", repoPath, "+main:main"], { cwd: tmpdir(), stdio: "ignore" });
  }
  console.log(`seed-tier: Fixture's journeys ${[building, complete, accepted, changed, retired, orders, cli, api].map((j) => j.ref).join(", ")}`);
}

// Fixture's items (AFK-3591), minted after every Fixture ref above so none
// moves: besides the two milestones and the epics, a placed journey holding
// open todos, an epic whose open todos are all proofs waiting on a day (the
// Proving band), an epic whose open work all waits (the Waiting band), and a
// lone todo from an exploration and one from a person, both upkeep. What is
// placed is still to be checked, its ask stamped as sent far ahead, so no
// boot starts it or wakes the ops manager.
{
  const unchecked = async (ids: string[]) => {
    await store.askReadiness(ids);
    await store.markReadinessWoken(ids, "2999-01-01T00:00:00.000Z");
  };
  const hours = await store.addJourney({ productId: product.id, title: "A guest finds the fixture's opening hours", roles: ["Guest"], why: "Half the fixture's visits ask when it is open." });
  const shown = [await todo("The home page shows today's opening hours"), await todo("The hours page lists the holidays")];
  for (const t of shown) await store.setTodoAcceptance(BY_PLATFORM, t.id, `1. ${t.title}.\nJourney: ${hours.ref}`);
  await unchecked(shown.map((t) => t.id));
  await store.placeRow(BY_PLATFORM, product.id, `journey:${hours.id}`);

  const READ_AS_PROOF = { kind: "proof", size: "S", landsCode: false, reason: "it reads what landed under another todo", model: "Seed" } as const;
  const proving = await store.createEpic({ productId: product.id, title: "Search proves itself in the fixture's traffic", label: "Search proofs" });
  const proofs = [await todo("Read a week of search clicks"), await todo("Read the sitemap's coverage after a fortnight")];
  for (const [i, t] of proofs.entries()) {
    await store.setTodoReading(t.id, READ_AS_PROOF);
    await store.setTodoEpic(BY_PLATFORM, t.id, proving.id);
    await store.setTodoSurfacesOn(BY_PLATFORM, t.id, dateIn(7 + 7 * i));
  }
  await unchecked(proofs.map((t) => t.id));
  await store.placeRow(BY_PLATFORM, product.id, `epic:${proving.id}`);

  const waits = await store.createEpic({ productId: product.id, title: "A loyalty card for regulars", label: "Loyalty" });
  const behind = [await todo("A regular's tenth coffee is free"), await todo("The card's stamps show on the receipt")];
  for (const t of behind) {
    await store.setTodoEpic(BY_PLATFORM, t.id, waits.id);
    // Behind the iced todo, which never thaws: waiting, whatever else moves.
    await store.addTodoNeed(BY_PLATFORM, t.id, iced.id);
  }
  await unchecked(behind.map((t) => t.id));
  await store.placeRow(BY_PLATFORM, product.id, `epic:${waits.id}`);
  // Moved back by the product manager, keeping its place, with a why past two
  // lines on the desk at 1280 and a ref after the second (AFK-4366).
  await store.markRowMovedBack(
    product.id,
    `epic:${waits.id}`,
    `Placed behind the opening hours and the search proofs: regulars ask first when the fixture opens and whether search finds the menu, and a stamp card earns little until both read right. The receipt's layout has to settle too, and the stamps print on it, so this waits for ${iced.ref} as well.`,
  );

  const drew = await store.createSession("product", product.id, "Explore gift cards for the fixture");
  await store.setSessionStatus(drew.id, "ended");
  const explored = await store.createTodo(product.id, "Gift cards can be bought online", { creator: "agent", sessionId: drew.id }, "Filed by an exploration, outside any epic: upkeep.");
  await store.setTodoReading(explored.id, READ_AS_FEATURE);
  // Behind the iced todo, which never thaws, so the work review never wakes its ended filer.
  await store.addTodoNeed(BY_PLATFORM, explored.id, iced.id);
  const asked = await todo("The menu prints on one page", "Filed by a person, in no item: upkeep.");
  // A written wait whose ref sits past one line of the todo page at 390 and at 1280 (AFK-4366).
  const held = await todo("The menu shows each dish's allergens", "Filed by a person, in no item: upkeep, waiting on a written condition.");
  await store.setTodoAwait(
    BY_PLATFORM,
    held.id,
    { kind: "written", condition: `The kitchen has sent this season's allergen sheet for every dish on the new menu, checked against the supplier's labels by the head chef, and the home page shows today's opening hours as ${shown[0].ref} sets out` },
    null,
    dateIn(14),
  );
  console.log(`seed-tier: Fixture's items: journey ${hours.ref}, epics ${proving.ref} (proofs) and ${waits.ref} (waiting), lone ${explored.ref} and ${asked.ref}, waiting ${held.ref}`);
}

// The accounts read before the wipe, under the same ids, names, providers,
// settings, model maps, budgets, refused stamps and token paths. None is in
// All clients' pool, whichever the board had put there: the seed's is. No client names
// one, since the seed made the clients afresh. A holder the seed's people
// don't include holds it no longer. Only the columns this schema still has.
async function restoreAccounts(rows: AccountRow[]): Promise<number> {
  const fit = (row: AccountRow, columns: Set<string>, holderKnown: boolean) =>
    Object.entries({
      ...row,
      ...(holderKnown ? {} : { holder_person_id: null, holder_person_name: null }),
      // Retired (AFK-2757): left to its default, never written.
    }).filter(([c]) => columns.has(c) && c !== "is_default");
  let kept = 0;
  await raw(async (db) => {
    const columns = new Set(
      (await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'accounts'", [schema]))
        .map((r) => r.column_name as string),
    );
    for (const row of rows) {
      const holder = row.holder_person_id as string | null | undefined;
      const holderKnown = !holder || (await db.query(`SELECT 1 FROM ${schema}.people WHERE id = $1`, [holder])).length > 0;
      const entries = fit(row, columns, holderKnown);
      kept += (
        await db.query(
          `INSERT INTO ${schema}.accounts (${entries.map(([c]) => c).join(", ")}) VALUES (${entries.map((_, i) => `$${i + 1}`).join(", ")}) ON CONFLICT DO NOTHING RETURNING 1`,
          entries.map(([, v]) => v),
        )
      ).length;
    }
  });
  return kept;
}
if (carried.length) {
  const kept = await restoreAccounts(carried);
  const noun = (n: number) => `${n} Claude account${n === 1 ? "" : "s"}`;
  console.log(`seed-tier: kept ${noun(kept)} added on the board it dropped${kept < carried.length ? ` (${carried.length - kept} clashed with the seed's and were not kept)` : ""}`);
}
// A pinned copy's board (AFK-1851): every session scripted, as e2e/seed.mts makes its own. The scripted CLI reads
// no token, but an account names a file, so it gets an obviously fake one under the copy's home.
if (process.env.AFK_TIER_SCRIPTED === "1") {
  const tokenPath = COPY_SCRIPTED_TOKEN;
  mkdirSync(path.dirname(tokenPath), { recursive: true });
  writeFileSync(tokenPath, "not-a-real-token\n", { mode: 0o600 });
  const scripted = await store.createAccount("Copy scripted", tokenPath, { provider: "scripted" });
  await store.setPool({ kind: "all" }, [{ accountId: scripted.id }]);
  // What afk's journeys explore, and their scripts, as e2e/seed.mts makes them: a replay drives this copy (AFK-3636).
  const { SCRIPTED_SCRIPTS } = await import("../src/lib/account-token");
  const { seedJourneys } = await import("../e2e/journeys-seed");
  await seedJourneys(store, SCRIPTED_SCRIPTS);
  console.log("seed-tier: every session on a scripted account, with the journeys' product and scripts (AFK_TIER_SCRIPTED)");
  // A Kiro seat as a tier has one (AFK-6741): Kiro's stand-in key, whose sessions run afk's scripted ACP agent in
  // kiro-cli's place, as the pool of a product of its own, so a session there runs on Kiro and the rest stay put.
  // A seat is a person's (the Kiro plan's decision 2), so it serves only its holder's work: a person of the seed's,
  // who owns the todo below.
  // The token file's body from the stub's own module, so no bundle renames the key beside it (AFK-12416).
  const { kiroStandinFileBody } = await import("../src/lib/kiro-stub");
  const kiroToken = KIRO_STANDIN_TOKEN;
  writeFileSync(kiroToken, kiroStandinFileBody(), { mode: 0o600 });
  const seatHolder = await store.signInPerson({ issuer: "https://fixture.invalid", subject: "kiro-seat-holder", name: "Kiro seat holder" });
  const kiro = await store.createAccount("Kiro stand-in", kiroToken, {
    holder: { id: seatHolder.id, name: seatHolder.name },
    provider: "kiro",
    providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
    modelMap: {
      "claude-opus-5-5": "claude-opus-5.5",
      "claude-sonnet-5-5": "claude-sonnet-5.5",
      "claude-haiku-5-5": "claude-haiku-5.5",
      opus: "claude-opus-5.5",
      sonnet: "claude-sonnet-5.5",
      haiku: "claude-haiku-5.5",
      default: "claude-sonnet-5.5",
    },
  });
  // A Kiro account on its holder's sign-in (AFK-8027), as Add account › Kiro › Sign in leaves one, on the stand-in
  // Identity Center (`idc-stub.ts`), whose refresh token the renewal trades on the copy. In no pool, so nothing runs on it.
  const { IDC_STANDIN_PROFILE_ARN } = await import("../src/lib/idc-stub");
  const signedAt = new Date().toISOString();
  writeFileSync(
    KIRO_SIGN_IN_TOKEN,
    `${JSON.stringify({
      signIn: "true",
      clientId: "standin-client-fixture",
      clientSecret: "standin-client-secret-fixture",
      refreshToken: "aorStandinXfixture",
      idcRegion: "eu-west-2",
      startUrl: "https://fixture.awsapps.com/start",
      profileArn: IDC_STANDIN_PROFILE_ARN,
      clientSecretExpiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
    })}\n`,
    { mode: 0o600 },
  );
  await store.createAccount("Kiro sign-in stand-in", KIRO_SIGN_IN_TOKEN, {
    holder: { id: seatHolder.id, name: seatHolder.name },
    provider: "kiro",
    providerSettings: {
      region: "eu-central-1",
      creditPrice: 0.04,
      signIn: { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Stand-in seat", by: seatHolder.id, at: signedAt },
    },
    modelMap: { opus: "claude-opus-5.5", sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-5.5", default: "claude-sonnet-5.5" },
  });
  // A second, whose Identity Center session has ended (AFK-8032): the stand-in answers its refresh token "Resource not
  // found", so the copy's first renewal, ten minutes after boot, stamps it ended. Its row then says so, and its holder
  // gets the Inbox item to sign in again. In no pool, so nothing runs on it.
  writeFileSync(
    KIRO_ENDED_TOKEN,
    `${JSON.stringify({
      signIn: "true",
      clientId: "standin-client-ended",
      clientSecret: "standin-client-secret-ended",
      refreshToken: "aorStandinendedXfixture",
      idcRegion: "eu-west-2",
      startUrl: "https://fixture.awsapps.com/start",
      profileArn: IDC_STANDIN_PROFILE_ARN,
      clientSecretExpiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
    })}\n`,
    { mode: 0o600 },
  );
  await store.createAccount("Kiro sign-in ended", KIRO_ENDED_TOKEN, {
    holder: { id: seatHolder.id, name: seatHolder.name },
    provider: "kiro",
    providerSettings: {
      region: "eu-central-1",
      creditPrice: 0.04,
      signIn: { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Stand-in seat", by: seatHolder.id, at: signedAt },
    },
    modelMap: { opus: "claude-opus-5.5", sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-5.5", default: "claude-sonnet-5.5" },
  });
  const onKiro = await store.createProduct("Fixture on Kiro", { clientId: product.clientId, ask: "Runs its sessions on a Kiro seat's stand-in (AFK-6741)." });
  await store.setPool({ kind: "product", id: onKiro.id }, [{ accountId: kiro.id }]);
  // A Do for it, its holder's, whose script reads, writes and edits a file as kiro-cli's tools do.
  const kiroSteps = [
    { think: "The loop starts at 1, so it skips the first element." },
    { say: "Writing the file, then fixing it." },
    { shell: "printf 'let t = 0;\\nfor (let i = 1; i < xs.length; i++) t += xs[i];\\n' > sum.js && echo written" },
    { read: "sum.js" },
    { edit: { path: "sum.js", old: "let i = 1", new: "let i = 0" } },
    { context: 18 },
    { credits: 3.5 },
    { say: "Fixed: the loop now starts at 0." },
  ];
  const kiroDo = await store.createTodo(onKiro.id, "Fix the off-by-one in sum.js", BY_HUMAN, `The loop skips the first element.\n\n\`\`\`afk-script\n${JSON.stringify(kiroSteps)}\n\`\`\`\n`);
  await store.setTodoOwner(null, kiroDo.id, { id: seatHolder.id, name: seatHolder.name });
  // And one that asks for research (AFK-7049), answered in the Do's research pod by the scripted ACP agent from the
  // script its question carries: a curl through the gateway, then the answer as the JSON a Kiro turn ends with.
  const researchSteps = [
    { shell: "curl -sS -o /dev/null -w '\\n%{url} %{http_code}\\n' https://example.com/" },
    {
      say: `I fetched example.com.\n\n${JSON.stringify({
        answer: "example.com is reserved by IANA for use in documentation and examples (RFC 2606).",
        sources: [{ url: "https://example.com/", title: "Example Domain" }],
      })}`,
    },
    { credits: 1.5 },
  ];
  const question = `What is the domain example.com for?\n\n\`\`\`afk-script\n${JSON.stringify(researchSteps)}\n\`\`\`\n`;
  const askSteps = [
    { say: "Looking that up through research." },
    { tool: "research", input: { question }, server: "harness" },
    { credits: 0.5 },
    { say: "Research answered." },
  ];
  // Its backticks escaped, so the question's own script block doesn't close the body's.
  const asking = JSON.stringify(askSteps).replaceAll("`", "\\u0060");
  const researchDo = await store.createTodo(onKiro.id, "Look up what example.com is for", BY_HUMAN, `Ask research before writing the docs.\n\n\`\`\`afk-script\n${asking}\n\`\`\`\n`);
  await store.setTodoOwner(null, researchDo.id, { id: seatHolder.id, name: seatHolder.name });
  // A browser on Kiro (AFK-10252), which the runner hosts: one Do set to afk's tools as a shell command, which reaches
  // it through afk-tool as an org allowing MCP only from its own registry would leave it, and one on MCP, handed it as
  // an http server on the runner's loopback. Each opens a page, reads it and takes a screenshot. The page is a data:
  // URL, since a copy's fence refuses a public host.
  const browserPage = "data:text/html,<title>Example Domain</title><h1>Example Domain</h1><p>Opened in this session's own browser.</p>";
  const browsing = (server: string) => [
    { tool: "browser_navigate", server, input: { url: browserPage } },
    { tool: "browser_snapshot", server, input: {} },
    { tool: "browser_take_screenshot", server, input: {} },
    { say: "Opened a page in this session's browser, read it and took a screenshot." },
  ];
  const browserByCommand = await store.createTodo(onKiro.id, "Open a page in the browser through afk-tool", BY_HUMAN, `Its tools go by command.\n\n\`\`\`afk-script\n${JSON.stringify(browsing("playwright"))}\n\`\`\`\n`);
  await store.setTodoOwner(null, browserByCommand.id, { id: seatHolder.id, name: seatHolder.name });
  await store.setTodoToolsByCommand(null, browserByCommand.id, true);
  const browserOnMcp = await store.createTodo(onKiro.id, "Open a page in the browser over MCP", BY_HUMAN, `Its tools are MCP tools.\n\n\`\`\`afk-script\n${JSON.stringify(browsing("playwright"))}\n\`\`\`\n`);
  await store.setTodoOwner(null, browserOnMcp.id, { id: seatHolder.id, name: seatHolder.name });
  console.log(`seed-tier: product ${onKiro.slug} runs its sessions on the Kiro stand-in`);
  // afk's tools as a shell command, at both levels (AFK-7507), as no driver may set either: a second scripted
  // account set to the command, as the pool of a product of its own, whose todo's Do reads it through afk-tool;
  // and a todo on Fixture set to the command, on Fixture's own account at the default, whose Do pushes a branch
  // and waits for its Verify, which takes Fixture's account and so starts on MCP.
  // A token path names one account, so this one gets a fake of its own beside the first.
  const byCommandToken = COPY_BY_COMMAND_TOKEN;
  writeFileSync(byCommandToken, "not-a-real-token\n", { mode: 0o600 });
  const byCommand = await store.createAccount("Copy scripted by command", byCommandToken, { provider: "scripted" });
  await store.setAccountToolsByCommand(byCommand.id, true);
  const onCommand = await store.createProduct("Fixture by command", { clientId: product.clientId, ask: "Runs its sessions on an account set to afk's tools as a shell command (AFK-7507)." });
  await store.setPool({ kind: "product", id: onCommand.id }, [{ accountId: byCommand.id }]);
  const readSteps = [
    { shell: 'printf %s "$AFK_SCRIPTED_REF"' },
    { tool: "read_todo", input: { todo_id: "{{step:0:stdout}}" } },
    { say: "Read this todo through afk-tool." },
  ];
  await store.createTodo(onCommand.id, "Read this todo through afk's tools", BY_HUMAN, `Its account reaches afk's tools as a shell command.\n\n\`\`\`afk-script\n${JSON.stringify(readSteps)}\n\`\`\`\n`);
  const pushSteps = [
    {
      shell: [
        `git clone -q "$AFK_URL/git/${product.slug}/fixture.git" by-command && cd by-command`,
        "git checkout -q -b by-command && printf '\\nChanged by a Do on afk-tool.\\n' >> README.md",
        'git -c user.name=Scripted -c user.email=scripted@fixture.invalid commit -qam "Say a Do on afk-tool changed it" && git push -q origin HEAD:s/$AFK_SCRIPTED_REF/by-command && printf %s "$AFK_SCRIPTED_REF"',
      ].join(" && "),
    },
    { tool: "read_todo", input: { todo_id: "{{step:0:stdout}}" } },
    { tool: "wait_for", input: { why: "its Verify reads the branch", verify: { repo: "fixture", branch: "by-command", proof: "The README says a Do on afk-tool changed it." } } },
  ];
  const pushDo = await store.createTodo(product.id, "Change the README through afk's tools", BY_HUMAN, `Its Dos reach afk's tools as a shell command; its Verify takes Fixture's account.\n\n\`\`\`afk-script\n${JSON.stringify(pushSteps)}\n\`\`\`\n`);
  await store.setTodoToolsByCommand(null, pushDo.id, true);
  // A client whose pool is that account alone, so an exploration started on it reaches the client's tools
  // through afk-tool (AFK-8603): the driver can put an account in no client's pool itself.
  const clientByCommand = await store.createClient("Client by command", "CBC");
  await store.setPool({ kind: "client", id: clientByCommand.id }, [{ accountId: byCommand.id }]);
  console.log(`seed-tier: ${byCommand.name}, ${pushDo.ref} and ${clientByCommand.name}'s explorations reach afk's tools as a shell command`);
}
// What afk read of every seeded todo but Fixture's (AFK-3404), written rather than read, so the board's
// marks and paths draw at size and a fresh seed costs the reader nothing. Fixture's unread todos are the
// kind backfill's whole scope here, which a tier of a Do's own reads with AFK_TIER_KIND_BACKFILL=1.
await raw(async (db) => {
  await db.query(
    `UPDATE ${schema}.todos SET kind = 'feature', size = 'M', lands_code = CASE WHEN state = 'open' THEN true END,
            kind_at = now(), kind_reason = 'seeded as afk read it', kind_model = 'Seed'
      WHERE hold IS NULL AND product_id <> $1 AND (kind IS NULL OR size IS NULL)`,
    [product.id],
  );
});
// Quiet, as a rehearsal's hub asks for it (AFK-7342, the chart's seed.quiet): the same board, with no
// standing role on, nothing placed and nothing on Activity, so pressing Resume starts no session.
if (process.env.AFK_SEED_QUIET === "1") {
  const { quietBoard } = await import("../src/lib/hub-seed-quiet");
  console.log(`seed-tier: ${await quietBoard(store)}`);
}
const seeded = existsSync(path.join(repoPath, ".git"));
// Last, so a seed that died before here is seeded again at the next boot.
if (seeded) await store.setSetting(SEED_KEY, JSON.stringify({ fingerprint, at: new Date().toISOString(), home: where(home) }));
// On Postgres the store's pool would keep the process alive.
process.exit(seeded ? 0 : 1);
