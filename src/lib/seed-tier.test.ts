import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openStore, type Store } from "./store";
import { pgliteDriver } from "./store/driver";
import { startable } from "./needs";
import { type Account } from "./domain/clients";
import { INBOX_KINDS, INBOX_LEADS, type A11yThings } from "./domain/delivery-chains";
import { BY_PLATFORM } from "./domain/todos";
import { quietBoard } from "./hub-seed-quiet";
import { onAfkMain, readAfkMain } from "./install-decider";
import { adoptsCodeHealth, codeHealthTarget } from "./code-health/policies";
import { mainDue } from "./code-health/main-sweep";
import { bareRepoPath } from "./git-remote";

/**
 * The integration tier's seed (AFK-576), run as the `afk` run runs it, into
 * a home of its own. What it is checked for is what the tier promises a Do:
 * every shape it would otherwise have to fake, and nothing that makes a boot
 * spend tokens on its own. Nothing on the tier starts a session by itself:
 * the seed's rows wake and resume nobody, and a wake a clock makes there,
 * whichever role is on, is recorded rather than started (AFK-2459,
 * `session-manager-sitting.test.ts`).
 */
const repoRoot = path.resolve(__dirname, "../..");
let home: string;
let store: Store;

/** The tier's board, in a PGlite directory under its home. */
const boardDir = () => path.join(home, "board");
/** A copy of the board as the last seed left it, which the quiet mode is read on (AFK-8441). */
const quietDir = () => path.join(home, "quiet-board");
/** Another, which one tick of the ready sweep is run on (AFK-8490). */
const orderDir = () => path.join(home, "order-board");

/**
 * The board, opened here between seeds. PGlite holds a directory in one
 * process at a time, so it is closed again before the next seed opens it.
 */
async function openBoard(): Promise<{ store: Store; close: () => Promise<void> }> {
  const driver = await pgliteDriver(boardDir());
  return { store: openStore("pglite:", { driver }), close: () => driver.close() };
}

// tsx from this checkout's node_modules, loaded into node itself: `npx tsx`
// fetched tsx from the registry in the lander's check container, which keeps
// no npm cache, and spent a second npm start on every seed (AFK-869). Without
// wasm code GC, which aborts a PGlite process now and then on Node 24
// (AFK-2614, vitest.config.mts says why).
const seedArgs = ["--no-wasm-code-gc", "--import", "tsx", "scripts/seed-tier.mts"];

function seed(env: Record<string, string> = {}): string {
  return execFileSync(process.execPath, seedArgs, {
    cwd: repoRoot,
    // The real board's size takes half a minute to seed; the suite checks its shapes at a few rows each (AFK-1744).
    env: { ...process.env, AFK_TIER_RESEED: "", AFK_OPENBAO: "", AFK_TIER_SCALE: "small", AFK_HOME: home, HARNESS_DB: `pglite:${boardDir()}`, ...env },
    stdio: "pipe",
    encoding: "utf8",
  });
}

let seededFirst: string;
let kept: string;
let survivedRestart: boolean;
let survivedReseed: boolean;
let reseeded: string;
let accountBefore: Account | null;
let accountAfter: Account | null;
let keyRead: boolean;
let things: A11yThings;
let drawn: Drawn;

/**
 * What the accessibility check reads the stand-in's panes at (AFK-2814), as
 * the tier's server reads the board: in a process of its own, since PGlite
 * holds the board in one at a time, and in that process's first read of the
 * Inbox, as a fresh copy's read picks its things at its first tick. A parked
 * Do cools from when the server first saw it (AFK-3127), so only the push
 * record the seed keeps for its parked Do lists a stuck session then
 * (AFK-6723).
 */
function readThings(): { things: A11yThings; drawn: Drawn } {
  const script = [
    `const { readInbox } = await import(${JSON.stringify(path.join(repoRoot, "src/lib/inbox.ts"))});`,
    `const { boardThingsOf } = await import(${JSON.stringify(path.join(repoRoot, "src/lib/a11y-check.ts"))});`,
    `const { listProducts } = await import(${JSON.stringify(path.join(repoRoot, "src/lib/store/bound/products.ts"))});`,
    `const afk = (await listProducts()).find((p) => p.name === "afk");`,
    "const { items } = await readInbox();",
    "const things = await boardThingsOf(afk.id, items);",
    `console.log("things " + JSON.stringify(things));`,
    // The titles two of those places draw, as the pages read them (AFK-10685).
    `const { askedOfTeam } = await import(${JSON.stringify(path.join(repoRoot, "src/lib/asked-read.ts"))});`,
    "const team = (await listProducts()).find((p) => p.slug === things.unmanaged);",
    "const still = items.find((i) => i.key === things.inbox.still);",
    `console.log("drawn " + JSON.stringify({ still: still?.title ?? null, asked: (await askedOfTeam(team.id)).asked.map((r) => r.title) }));`,
    "process.exit(0);",
  ].join("\n");
  const out = execFileSync(process.execPath, ["--no-wasm-code-gc", "--import", "tsx", "--input-type=module", "-e", script], {
    cwd: repoRoot,
    env: { ...process.env, AFK_URL: "", AFK_SESSION_ID: "", AFK_HOME: home, HARNESS_DB: `pglite:${boardDir()}` },
    stdio: "pipe",
    encoding: "utf8",
  });
  const line = (tag: string) => JSON.parse(out.split("\n").find((l) => l.startsWith(`${tag} `))!.slice(tag.length + 1));
  return { things: line("things"), drawn: line("drawn") };
}

/** The titles the oldest Still's item in the Inbox and the unmanaged product's *Asked of them* draw. */
interface Drawn {
  still: string | null;
  asked: string[];
}

/**
 * The stand-in's order as the schedule and the sweep read it (AFK-8490), on
 * a copy of the board, since a tick writes: its placed rows' and upkeep's
 * todos the order reads as startable now, those the cell's schedule projects,
 * and what one tick of the ready sweep starts or revives, with nothing live.
 */
function readOrder(): { startable: string[]; scheduled: string[]; started: string[]; ceiling: { capUsd: number | null; readingUsd: number | null } | null } {
  const lib = (file: string) => JSON.stringify(path.join(repoRoot, "src/lib", file));
  const script = [
    // The schedule reads the Inbox's summary, which the boot wires (AFK-6495).
    `await import(${lib("inbox-wire.ts")});`,
    `const { readOrders } = await import(${lib("order-read.ts")});`,
    `const { cellSchedules } = await import(${lib("order-horizon.ts")});`,
    `const { startableNow } = await import(${lib("start-order.ts")});`,
    `const { sweep } = await import(${lib("ready-sweep.ts")});`,
    `const { listProducts, getTodo } = await import(${lib("store/bound/products.ts")});`,
    `const { getSpendCeiling } = await import(${lib("store/bound/spend-ceilings.ts")});`,
    `const afk = (await listProducts()).find((p) => p.name === "afk");`,
    "const orders = await readOrders();",
    "const order = orders.byProduct.get(afk.id);",
    "const now = Date.now();",
    `const startable = [...order.rows.filter((r) => r.state === "placed").flatMap((r) => r.todos), ...order.upkeep.ordered].filter((t) => startableNow(order, t, now)).map((t) => t.ref);`,
    "const todos = (await cellSchedules(orders, now)).get(afk.id).projection.todos;",
    "const scheduled = startable.filter((ref) => todos[ref]);",
    "const started = [];",
    "const world = { startFailed: async () => [], retryAnswers: async () => false, load: () => ({ average: 0, cores: 12 }), liveSessions: () => [], startDo: async (id) => { started.push(id); }, reviveRest: async (id) => { started.push(id); return null; } };",
    "await sweep(world, now);",
    "const refs = await Promise.all(started.map(async (id) => (await getTodo(id))?.ref ?? id));",
    `console.log("order " + JSON.stringify({ startable, scheduled, started: refs, ceiling: await getSpendCeiling(afk.id) }));`,
    "process.exit(0);",
  ].join("\n");
  const out = execFileSync(process.execPath, ["--no-wasm-code-gc", "--import", "tsx", "--input-type=module", "-e", script], {
    cwd: repoRoot,
    env: { ...process.env, AFK_URL: "", AFK_SESSION_ID: "", AFK_HOME: home, HARNESS_DB: `pglite:${orderDir()}` },
    stdio: "pipe",
    encoding: "utf8",
  });
  return JSON.parse(out.split("\n").find((l) => l.startsWith("order "))!.slice("order ".length));
}

let order: ReturnType<typeof readOrder>;

beforeAll(async () => {
  home = mkdtempSync(path.join(tmpdir(), "afk-tier-"));
  // The board starts as initdb leaves a directory, from the one initdb the
  // suite's global setup ran (AFK-12880): the first seed then opens a made
  // directory, about a second sooner than a new one, and seeds it as the
  // tier's first seed does, since every seed drops and remakes its schema.
  if (process.env.AFK_PGLITE_DATADIR) {
    mkdirSync(boardDir());
    execFileSync("tar", ["-xf", process.env.AFK_PGLITE_DATADIR, "-C", boardDir()], { stdio: "pipe" });
  }
  seededFirst = seed();
  // A restart keeps the board, and what was made on it since (AFK-905).
  const opened = await openBoard();
  const before = opened.store;
  const fixture = (await before.listProducts()).find((p) => p.name === "Fixture")!;
  const made = await before.createTodo(fixture.id, "Made on the tier between two restarts", { creator: "human" });
  // A Claude account added on it, whose key the reseed must not read: its
  // file does not exist, so a seed that opened it would fail (AFK-1054).
  const keyless = path.join(home, "accounts", "tier-api-key.token");
  const added = await before.createAccount("Tier API key", keyless, {
    provider: "anthropic",
    providerSettings: {},
    modelMap: { "claude-opus-5-5": "claude-opus-5-5-20261001" },
    holder: null,
  });
  await before.markTokenRefused(added.id);
  await before.setAccountBudgets(added.id, { daily: 2, weekly: null, monthly: 30 });
  accountBefore = await before.getAccount(added.id);
  // A client names it, and is made afresh by the reseed.
  await before.setPool({ kind: "client", id: (await before.listClients())[0].id }, [{ accountId: added.id }]);
  await opened.close();
  kept = seed();
  const after = await openBoard();
  survivedRestart = Boolean(await after.store.getTodo(made.id));
  await after.close();
  // Asked for, it seeds again over what the last one made.
  reseeded = seed({ AFK_TIER_RESEED: "1" });
  ({ things, drawn } = readThings());
  // Copied while no process holds it, before this one opens it again.
  cpSync(boardDir(), quietDir(), { recursive: true });
  cpSync(boardDir(), orderDir(), { recursive: true });
  order = readOrder();
  store = (await openBoard()).store;
  accountAfter = await store.getAccount(added.id);
  keyRead = existsSync(keyless);
  survivedReseed = Boolean(await store.getTodo(made.id));
  // Three seeds, each a tsx start and a store's migrations: seconds apiece on
  // the Mac, many times that in a check container beside a loaded VM.
}, 300_000);

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("seed-tier", () => {
  it("keeps the board across a restart unless asked to seed it again", () => {
    expect(seededFirst).toContain("afresh: it holds no finished seed");
    expect(kept).toContain("keeping the board");
    expect(survivedRestart).toBe(true);
    expect(survivedReseed).toBe(false);
  });

  it("keeps the Claude accounts added on the board it drops, rows only (AFK-1054)", async () => {
    expect(accountBefore?.tokenRefusedAt).toBeTruthy();
    expect(accountAfter).toEqual(accountBefore);
    // Its key was never opened, nor made.
    expect(keyRead).toBe(false);
    expect(reseeded).toContain("kept 1 Claude account added on the board it dropped");
    expect(reseeded).not.toContain(path.join(home, "accounts"));
    // The seed's default is the one default; a client made afresh names none.
    expect((await store.listAccounts()).filter((a) => a.isDefault).map((a) => a.id)).toEqual(["default"]);
    expect((await store.listClients()).every((c) => c.accountId === null)).toBe(true);
  });

  it("makes one fixture product, with both roles on, an accepted Ops policy and a git workspace", async () => {
    const products = await store.listProducts();
    // Beside it, query_history's stand-ins (AFK-652): product afk, and another client's product.
    // And the spare subscription's product, which holds its pool and no work (AFK-2754).
    // And Fixture API, a product afk doesn't manage, beside Fixture on its client, its ops manager on (AFK-2658).
    // And Metrics' Code health section's three demo products (AFK-11279).
    // And Fixture estate, its architect on, whose large Architecture is accepted (AFK-14969).
    expect(products.map((p) => p.name).sort()).toEqual(["Acme Storefront", "Fixture", "Fixture API", "Fixture chain", "Fixture estate", "Fixture split", "Fixture staging", "Fixture web", "Globex Billing", "Globex Portal", "Other", "Spare subscription's product", "Used-up subscription's product", "afk"]);
    const product = products.find((p) => p.name === "Fixture")!;
    const other = products.find((p) => p.name === "Other")!;
    expect(products.find((p) => p.name === "afk")!.slug).toBe("afk");
    expect(other.clientId).not.toBe(product.clientId);
    // Fixture chain's tech lead is on (AFK-1002), and afk's stand-in's passed all of its commits before per-commit review retired (AFK-1672, AFK-1751).
    // The stand-in's architect is on too, its first drawing waiting in the Inbox (AFK-3549).
    // Fixture staging's ops manager is on, to put candidates on its staging place (AFK-5516).
    expect(products.every((p) => p === product || p.rolesOn.length === (p.name === "Fixture chain" || p.name === "Fixture staging" || p.name === "Fixture API" || p.name === "Fixture web" || p.name === "Fixture estate" ? 1 : p.name === "afk" ? 2 : 0))).toBe(true);
    const standIn = products.find((p) => p.name === "afk")!;
    expect(standIn.rolesOn).toEqual(expect.arrayContaining(["tech_lead", "architect"]));
    const first = await store.openFirstDraftFor(standIn.id, "architect");
    expect(first?.outcome).toBeNull();
    expect(first?.newString).toContain("C4Deployment");
    const estate = products.find((p) => p.name === "Fixture estate")!;
    expect(estate.rolesOn).toEqual(["architect"]);
    expect(estate.clientId).toBe(product.clientId);
    expect((await store.signedDocFor(estate.id, "architect"))?.acceptedAt).toBeTruthy();
    expect(product.rolesOn).toEqual(expect.arrayContaining(["product_manager", "ops_manager"]));
    expect((await store.opsPolicyFor(product.id))?.acceptedAt).toBeTruthy();
    // The fixture repo, and `gates`, AFK-910's checks on a schedule.
    expect(product.repos.map((r) => [r.name, r.lander])).toEqual([
      ["fixture", true],
      ["gates", true],
    ]);
    expect(product.repos.every((r) => r.remoteUrl === null)).toBe(true);
    // Read under the seed's AFK_HOME, not this process's, which `localPath` follows.
    for (const r of product.repos) expect(existsSync(path.join(home, "products", product.slug, r.name, ".git"))).toBe(true);
    expect((await store.currentDeckForProduct(product.id))?.heldAt).toBeNull();
    expect((await store.getLocalCell())?.sessionBudget).toBe(1);
  });

  it("gives the shape reading one of each kind on Fixture: a chart, an image, Compose services, workloads, a target, a chain and an egress entry (AFK-2425)", async () => {
    const { readRepoShape } = await import("./shape");
    const product = (await store.listProducts()).find((p) => p.name === "Fixture")!;
    const { reading, items } = await readRepoShape(path.join(home, "products", product.slug, "fixture"), "fixture");
    expect(reading.unread).toEqual([]);
    expect(items.map((i) => i.key)).toEqual(
      expect.arrayContaining(["chart:fixture/charts/web", "image:fixture/Dockerfile", "compose:fixture/.devcontainer/compose.yml#cache", "workload:fixture/deploy/db.yaml#Deployment/db"]),
    );
    expect(items.some((i) => i.key.includes("charts/web/templates"))).toBe(false);
    expect((await store.listDeliveryTargets(product.id)).length).toBeGreaterThan(0);
    expect((await store.listDeliveryChains(product.id)).map((c) => c.name)).toContain("web");
    expect((await store.listEgressEntries(product.id)).map((e) => `${e.host}:${e.port}`)).toEqual(["registry.fixture.test:443"]);
  });

  it("makes a product split across two repos, whose stg takes its image from the one and its pointer from the other (AFK-1080)", async () => {
    const split = (await store.listProducts()).find((p) => p.name === "Fixture split")!;
    expect(split.repos.map((r) => r.name)).toEqual(["split-app", "split-deploy"]);
    const stg = (await store.listDeliveryTargets(split.id)).find((t) => t.name === "stg")!;
    expect(stg.spec).toMatchObject({ kind: "kubernetes", pointer: { repo: "split-deploy", branch: "stg" }, images: { repo: "split-app", from: { web: "values/stg.yaml#web.tag" } } });
    expect((await store.opsPolicyFor(split.id))?.acceptedAt).toBeTruthy();
    // The values name split-app's commit, which is on its main.
    const values = readFileSync(path.join(home, "products", split.slug, "split-deploy", "values", "stg.yaml"), "utf8");
    const head = execFileSync("git", ["-C", path.join(home, "products", split.slug, "split-app"), "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    expect(values).toContain(`tag: "${head}"`);
  });

  it("covers every section of the board", async () => {
    const todos = (await Promise.all((await store.listProducts()).map(async (p) => await store.listTodosForProduct(p.id)))).flat();
    expect(todos.some((t) => t.state === "open" && !t.icedAt && !t.surfacesOn && !t.onActivityAt)).toBe(true);
    expect(todos.some((t) => t.icedAt)).toBe(true);
    expect(todos.some((t) => t.surfacesOn)).toBe(true);
    expect(todos.some((t) => t.state === "closed" && !t.onActivityAt)).toBe(true);
    expect(todos.some((t) => t.epicId && t.state === "open")).toBe(true);
  });

  it("seeds a todo whose own page fills every section of its side column (AFK-3451)", async () => {
    const fixture = (await store.listProducts()).find((p) => p.name === "Fixture")!;
    const todos = await store.listTodosForProduct(fixture.id);
    const t = todos.find((x) => x.title === "A signed-in visitor stays signed in for a week")!;
    expect([t.state, t.outcome, t.epicId !== null]).toEqual(["closed", "done", true]);
    const { needs, neededBy } = await store.needsOf(t.id);
    expect(needs.length).toBe(1);
    expect(neededBy.length).toBe(1);
    const footer = (await store.getTodo(todos.find((x) => x.title === "The footer shows the version")!.id))!;
    expect(footer.body).toContain(t.ref);
    expect((await store.listSessionsFor("todo", t.id)).some((s) => s.mode === "do" && s.status === "ended")).toBe(true);
    expect(await store.listDocsFor({ todoId: t.id })).toHaveLength(1);
    expect(await store.listDesignsFor({ todoId: t.id })).toHaveLength(1);
  });

  it("holds a sent-back ask and an Ops policy trust todo waiting on its amendment, for their pages (AFK-3452)", async () => {
    const fixture = (await store.listProducts()).find((p) => p.name === "Fixture")!;
    const todos = await store.listTodosForProduct(fixture.id);
    expect(todos.some((t) => t.hold === "ask" && t.state === "open" && t.sentBackAt !== null)).toBe(true);
    const pending = await store.listPendingAmendments(fixture.id);
    const trust = todos.find((t) => t.hold === "trust" && pending.some((a) => a.trustTodoId === t.id && a.document === "ops_manager"));
    expect(trust?.state).toBe("open");
  });

  it("puts a card on Activity in each shape the column rule reads", async () => {
    const todos = (await Promise.all((await store.listProducts()).map(async (p) => await store.listTodosForProduct(p.id)))).flat();
    const onActivity = todos.filter((t) => t.onActivityAt);
    const holds = new Map(todos.map((t) => [t.id, t.hold]));
    const waitsOn = (t: (typeof todos)[number]) => (t.waitOn?.kind === "todo" ? holds.get(t.waitOn.todoId) : undefined);
    expect(onActivity.some((t) => t.state === "closed")).toBe(true);
    expect(onActivity.some((t) => t.restAt && Date.parse(t.restAt) > Date.now() && t.restFor === "blocked")).toBe(true);
    expect(onActivity.some((t) => t.restAt && Date.parse(t.restAt) > Date.now() && t.restFor === "proving")).toBe(true);
    expect(onActivity.some((t) => waitsOn(t) === "ask")).toBe(true);
    // Filed as steps, so no boot wakes the ops manager to rewrite it (AFK-684).
    expect(todos.every((t) => t.hold !== "ask" || t.askSteps !== null)).toBe(true);
    expect(onActivity.some((t) => t.waitOn?.kind === "todo" && waitsOn(t) === null)).toBe(true);
    expect(onActivity.some((t) => t.state === "open" && !t.restAt && !t.waitOn)).toBe(true);
  });

  it("places one row whose todo waits on a need, an epic to unfold and Fixture's items, so a boot starts nothing and wakes nobody", async () => {
    // The afk stand-in's units (AFK-2035) are held to the same rules apart, in the test after this.
    const standIn = (await store.listProducts()).find((p) => p.name === "afk")!;
    const products = (await store.listProducts()).filter((p) => p.id !== standIn.id);
    const todos = (await Promise.all(products.map(async (p) => await store.listTodosForProduct(p.id)))).flat();
    const placed = (await store.listPlacements()).filter((p) => p.productId !== standIn.id);
    // Fixture's items (AFK-3591): two milestones, the epic to unfold, a proofs-only epic, an all-waiting epic and a journey.
    expect(placed.map((p) => p.key.split(":")[0]).sort()).toEqual(["epic", "epic", "epic", "journey", "milestone", "milestone", "todo"]);
    const profile = todos.find((t) => placed.some((p) => p.key === `todo:${t.id}`))!;
    // The epics' work (AFK-1509) and the journey's: each open todo is under way, waits, or is
    // still to be checked with its ask already sent, so the sweep takes none of it.
    const epicIds = placed.filter((p) => p.key.startsWith("epic:")).map((p) => p.key.slice("epic:".length));
    const epicId = epicIds.find((id) => todos.filter((t) => t.epicId === id && t.state === "open").length >= 6)!;
    const named = (await store.orderItems(products.map((p) => p.id))).naming.map((n) => n.todoId);
    // A journey's todos on Activity are its in-flight ones (AFK-1856), under way already.
    const members = todos.filter((t) => t.state === "open" && ((t.epicId && epicIds.includes(t.epicId)) || (named.includes(t.id) && t.onActivityAt === null)));
    expect(members.filter((t) => t.epicId === epicId).length).toBeGreaterThanOrEqual(6);
    for (const t of members) {
      // Checked, or its ask stamped as sent far ahead: an unchecked placed todo wakes the ops manager.
      const asked = t.readinessCheckedAt === null && t.readinessAskedAt !== null && Date.parse(t.readinessWokenAt ?? "") > Date.now();
      expect(t.readinessCheckedAt !== null || asked, t.title).toBe(true);
      const waits = t.onActivityAt !== null || t.surfacesOn !== null || t.stoppedAt !== null || !startable(t, (await store.needsOf(t.id)).needs);
      expect(waits || asked, t.title).toBe(true);
    }
    expect(todos.some((t) => t.epicId === epicId && t.state === "closed" && t.outcome === "done")).toBe(true);
    expect(profile.readinessCheckedAt).toBeTruthy();
    expect(startable(profile, (await store.needsOf(profile.id)).needs)).toBe(false);
    expect(todos.filter((t) => t.upkeepPosition !== null)).toEqual([]);
    // The work review sweep and every revive need a filer or a CLI session to wake.
    // One open todo on Other is filed by an ended Fixture session (AFK-1131),
    // whose filer the walk needs to see cut, and one by an ended Other
    // exploration, whose yield the walk reads for a cut wait (AFK-1269). Both
    // wait on Fixture work that never closes, so neither wakes anyone.
    // The Roadmap's exploration and loose end (AFK-1446) are closed, so they wake nobody either.
    // A milestone's upkeep need (AFK-2903) waits on the iced todo, which never closes,
    // and so does the exploration's lone todo in upkeep (AFK-3591).
    // Fixture API's linked todos (AFK-2658) are filed by ended sessions, and wait on a team the tier never hears from.
    const filed = todos.filter((t) => t.creatorSessionId !== null && t.hold !== "issue");
    expect(todos.filter((t) => t.hold === "issue" && t.state === "open").length).toBe(4);
    expect(filed.map((t) => [t.title, t.state]).sort()).toEqual([
      ["Gift cards can be bought online", "open"],
      ["Other's member waiting on Fixture's work", "open"],
      ["Other's work that needs Fixture's", "open"],
      ["Refunds go back through the fixture provider", "closed"],
      ["The fixture's error page names its support address", "open"],
      ["The receipt's footer names the fixture", "closed"],
    ]);
  });

  it("seeds no wait that closes a loop, across products included (AFK-2319)", async () => {
    // The stuck check lists any loop as stuck, so one in the seed meets every tier proof of that check.
    expect(await store.standingWaitLoops()).toEqual([]);
  });

  it("holds the real board's units on the afk stand-in, each quiet at boot (AFK-2035)", async () => {
    const standIn = (await store.listProducts()).find((p) => p.name === "afk")!;
    const todos = await store.listTodosForProduct(standIn.id);
    const units = 3;
    const titled = (prefix: string) => todos.filter((t) => new RegExp(`^${prefix} \\d+$`).test(t.title));
    // Each of the unit's shapes, once a unit: a placed todo nobody has started, an Activity card, a stored
    // card on its Do and on its open exploration, and a week of spend.
    expect(titled("Unit").length).toBe(units);
    expect(titled("Active").every((t) => t.onActivityAt !== null && t.state === "open")).toBe(true);
    expect(titled("Active").length).toBe(units);
    const placed = (await store.listPlacements([standIn.id])).map((p) => p.key);
    expect(placed.length).toBe(units);
    for (const t of titled("Placed")) {
      expect(placed).toContain(`todo:${t.id}`);
      // Checked, and either held by its need or, for the first two, startable out of the epic, as the hub's
      // placed rows hold (AFK-8490): the spend ceiling holds those, in the test after the next.
      const free = Number(t.title.split(" ")[1]) <= 2;
      expect(t.readinessCheckedAt, t.title).toBeTruthy();
      expect(startable(t, (await store.needsOf(t.id)).needs), t.title).toBe(free);
      expect(t.epicId === null, t.title).toBe(free);
      expect(await store.listSessionsFor("todo", t.id)).toEqual([]);
    }
    const questions = await store.listOpenDeferredQuestions(standIn.id);
    expect(questions.filter((q) => q.todoId === null).length).toBe(units);
    const unitIds = new Set(titled("Unit").map((t) => t.id));
    expect(questions.filter((q) => q.todoId !== null && unitIds.has(q.todoId)).length).toBe(units);
    // Every session of the stand-in has ended with no CLI session, so a boot resumes nobody; what one filed is still open.
    const sessions = [
      ...(await store.listSessionsFor("product", standIn.id)),
      ...(await Promise.all(todos.map((t) => store.listSessionsFor("todo", t.id)))).flat(),
    ];
    expect(sessions.length).toBeGreaterThan(units * 6);
    for (const s of sessions) expect([s.title, s.status, s.cliSessionId]).toEqual([s.title, "ended", null]);
    expect(todos.filter((t) => t.creatorSessionId !== null).every((t) => t.state === "open")).toBe(true);
  });

  it("holds the hub's order on the stand-in, scheduled but held by a $0 spend ceiling, so a tick starts nothing (AFK-8490)", async () => {
    const standIn = (await store.listProducts()).find((p) => p.name === "afk")!;
    const todos = await store.listTodosForProduct(standIn.id);
    // Two placed todos and five in upkeep's order are startable now, as the order reads them, and the schedule projects each.
    expect(order.startable.length).toBe(7);
    expect(order.scheduled).toEqual(order.startable);
    // Upkeep's order holds work that waits on a need too.
    expect(todos.filter((t) => t.upkeepPosition !== null).length).toBe(6);
    // The ceiling the chrome and Settings show is what holds them: a tick of the sweep starts and revives nothing.
    expect(order.ceiling).toMatchObject({ capUsd: 0 });
    expect(order.ceiling!.readingUsd).toBeGreaterThanOrEqual(0);
    expect(order.started).toEqual([]);
    // Activity's Dos waiting on an install, filed by a person, two with their landing landed and none queued or running.
    const waiting = todos.filter((t) => /^Waiting \d+$/.test(t.title));
    expect(waiting.map((t) => [t.state, t.onActivityAt !== null, t.creatorSessionId, t.waitOn?.kind, t.waitMetAt])).toEqual(waiting.map(() => ["open", true, null, "install", null]));
    expect(waiting.length).toBe(3);
    const now = (await store.landingsNow()).filter((l) => l.productId === standIn.id);
    expect(now.map((l) => l.state)).toEqual(["landed", "landed"]);
    // Each wait names a commit on the stand-in's main, which no install descends from, since none runs it: so
    // the park sweep, reading it through the decider against afk's main, finds no sure no and marks none
    // impossible (AFK-11130), and the waits stand.
    const repo = path.join(home, "products", standIn.slug, "afk");
    const main = await readAfkMain({ bare: path.join(mkdtempSync(path.join(tmpdir(), "afk-seed-bare-")), "afk.git"), checkout: repo });
    expect(main).not.toBeNull();
    for (const t of waiting) {
      const commit = (t.waitOn as { commit: string }).commit;
      expect(execFileSync("git", ["-C", repo, "cat-file", "-t", commit], { encoding: "utf8" }).trim()).toBe("commit");
      expect(execFileSync("git", ["-C", repo, "branch", "--contains", commit], { encoding: "utf8" }).trim()).toBe("* main");
      expect(await onAfkMain(main!, commit)).toEqual({ on: true, sha: commit });
    }
    // The lander's record the schedule reads a landing's time from: each repo landed over the 14 days.
    expect((await store.landerRows([standIn.id], new Date().toISOString())).map((r) => [r.repo, r.landings > 0, r.todos > 0, r.landingMs !== null])).toEqual([
      ["afk", true, true, true],
      ["afk-deploy", true, true, true],
    ]);
  });

  it("draws every pane the accessibility check reads on the stand-in: an Inbox item of each kind and each card's, and a kept document (AFK-2814, AFK-3532)", async () => {
    expect(INBOX_KINDS.filter((k) => !things.inbox[k]), "seed an open item of each, afk's client's or nobody's").toEqual([]);
    // And a question's item led by each card the pane can open with (AFK-3532).
    expect(INBOX_LEADS.filter((l) => !things.inbox[l]), "seed a question's item each card leads, afk's client's or nobody's").toEqual([]);
    expect(things.kept).toBeTruthy();
    expect(things.keptBy).toBeTruthy();
    // An epic homed on Other client's product, older than the stand-in's own, holds one of its todos, and the
    // check opens the stand-in's oldest epic all the same (AFK-2848).
    const standIn = (await store.listProducts()).find((p) => p.name === "afk")!;
    const other = (await store.listProducts()).find((p) => p.name === "Other")!;
    const [oldest, ...rest] = await store.epicsOnProduct(standIn.id);
    expect(oldest.productId).toBe(other.id);
    expect(things.epic).toBe(rest.find((e) => e.productId === standIn.id)!.ref);
    // The spare account is the seed's own, made afresh rather than carried, and no client runs on it.
    const spare = (await store.listAccounts()).filter((a) => a.name === "Spare subscription");
    expect(spare.length).toBe(1);
    expect(spare[0].usageLimit && spare[0].credentialUnreadable).toBeTruthy();
    expect((await store.listClients()).some((c) => c.accountId === spare[0].id)).toBe(false);
  });

  it("gives the places the accessibility check reads the real board's longest words, where a page sizes a box by them (AFK-10685)", async () => {
    // The real board's on 26 Nov 2026: a session's name at the 95th percentile, and its longest unbroken word in a title.
    const longName = 147;
    const longWord = /\S{65,}/;
    const epic = (await store.getEpic(things.epic!))!;
    const creator = epic.creatorSessionId ? await store.getSession(epic.creatorSessionId) : null;
    expect(creator && creator.mode === null, "an exploration creates the stand-in's oldest epic, so its page draws Created by").toBe(true);
    expect(creator!.title.length).toBeGreaterThanOrEqual(longName);
    expect(drawn.still).toMatch(longWord);
    expect(drawn.asked.some((title) => longWord.test(title)), "a row under Asked of them").toBe(true);
    const design = (await store.getDesign(things.design!))!;
    expect((await store.getTodo(design.todoId!))?.title).toMatch(longWord);
  });

  it("seeds a stored delivery card saying what watches prd, and one to a prd that serves nobody (AFK-2879)", async () => {
    const products = await store.listProducts();
    const proposal = async (name: string) => {
      const p = products.find((x) => x.name === name)!;
      const card = (await store.listOpenDeferredQuestions(p.id)).find((q) => q.card?.tool === "mcp__harness__delivery")?.card;
      return card?.proposal as Record<string, unknown> | undefined;
    };
    expect((await proposal("Fixture chain"))?.watched).toEqual(["Grafana · Logs bucket rules"]);
    const fixture = await proposal("Fixture");
    expect(fixture).toMatchObject({ kind: "delivery", target: "prd" });
    expect(fixture).not.toHaveProperty("watched");
  });

  it("refuses the real board", () => {
    expect(() =>
      execFileSync(process.execPath, seedArgs, {
        cwd: repoRoot,
        env: { ...process.env, AFK_HOME: path.join(homedir(), ".afk"), HARNESS_DB: `pglite:${path.join(home, "x")}` },
        stdio: "pipe",
      }),
    ).toThrow();
    // A tsx start under a loaded suite takes seconds of its own.
  }, 30_000);
});

describe("afk's stand-in at afk's size (AFK-1672)", () => {
  it("has seven verified and range chains over hundreds of commits of two repos, every one passed by the roles as history (AFK-1751)", async () => {
    const afk = (await store.listProducts()).find((p) => p.name === "afk")!;
    const chains = await store.listDeliveryChains(afk.id);
    expect(chains).toHaveLength(7);
    // Chain hub's second step, ghcr, copies afk's release out (AFK-12419); every first step is a verified and range one.
    expect(chains.every((c) => c.repo === "afk-deploy" && c.spec.steps.length === (c.name === "hub" ? 2 : 1) && c.spec.steps[0].gates.map((g) => g.gate).join() === "verified,range")).toBe(true);
    for (const [repo, least] of [["afk", 600], ["afk-deploy", 300]] as const) {
      const shas = execFileSync("git", ["rev-list", "main"], { cwd: path.join(home, "products", afk.slug, repo), encoding: "utf8" }).trim().split("\n");
      expect(shas.length).toBeGreaterThanOrEqual(least);
      const verdicts = await store.verdictsFor(afk.id, repo, shas);
      expect(verdicts.filter((v) => v.verdict === "pass")).toHaveLength(shas.length);
    }
  });

  it("copies afk's releases to ghcr after the hub, holding the newest at published, with one copied and one refused as a rollback (AFK-12419)", async () => {
    const afk = (await store.listProducts()).find((p) => p.name === "afk")!;
    const targets = await store.listDeliveryTargets(afk.id);
    expect(targets.find((t) => t.name === "hub")!.spec.place).toEqual({ installation: "the stand-in's hub", rung: "production", group: "afk" });
    const ghcr = targets.find((t) => t.name === "ghcr")!.spec;
    expect(ghcr).toMatchObject({ kind: "registry", repo: "afk-deploy", from: "hub", host: "ghcr.io", prefix: "afk-releases/afk", place: { installation: "afk-releases on GitHub", rung: "released", group: "afk" } });
    expect(targets.find((t) => t.name === "public-repo")!.spec).toMatchObject({ kind: "publish", repo: "afk" });
    const hub = (await store.listDeliveryChains(afk.id)).find((c) => c.name === "hub")!;
    expect(hub.spec.steps.map((s) => [s.target, s.gates.map((g) => g.gate).join()])).toEqual([["hub", "verified,range"], ["ghcr", "watched,published"]]);
    // Three releases on afk-deploy's main, each naming its afk commit in hub/release.json and the pin.
    const deploy = path.join(home, "products", afk.slug, "afk-deploy");
    const released = execFileSync("git", ["log", "--format=%H", "-3", "main"], { cwd: deploy, encoding: "utf8" }).trim().split("\n").reverse();
    const commitAt = (v: string) => JSON.parse(execFileSync("git", ["show", `${v}:hub/release.json`], { cwd: deploy, encoding: "utf8" })).commit as string;
    const copies = released.map(commitAt);
    expect(released.map((v) => execFileSync("git", ["show", `${v}:afk.commit`], { cwd: deploy, encoding: "utf8" }).trim())).toEqual(copies);
    const ofGhcr = await store.listDeliveries(afk.id, { target: "ghcr" });
    expect(ofGhcr.map((d) => [d.version, d.state])).toEqual([[released[2], "evaluated"], [released[0], "refused"], [released[1], "delivered"]]);
    expect(ofGhcr[0].evidence.map((e) => [e.key, e.met])).toEqual([["watched", true], ["published", false]]);
    expect(ofGhcr[1].judgement).toMatch(/^a registry takes nothing back, so ghcr copies only versions after the last it copied/);
    expect(ofGhcr[2].pins.afk).toBe(copies[1]);
    // The hub ran the third release five hours ago, past the policy's two-hour watch, with its probe within the register.
    const ofHub = await store.listDeliveries(afk.id, { target: "hub" });
    expect(ofHub.map((d) => [d.version, d.state])).toEqual([[released[2], "delivered"], [released[1], "delivered"]]);
    const policy = (await store.getDoc((await store.opsPolicyFor(afk.id))!.id))!;
    expect(policy.acceptedAt).toBeTruthy();
    expect(policy.content).toContain("watch: 2h");
    const readings = await store.placeReadingsBetween(afk.id, "hub", ofHub[0].finishedAt!, new Date().toISOString());
    expect(readings?.reduce((n, r) => n + r.requests, 0)).toBeGreaterThanOrEqual(300);
    expect(readings?.every((r) => r.errors === 0)).toBe(true);
    // public-repo's mirror published the second release's afk commit, and not the third's.
    const bare = bareRepoPath(afk.slug, "afk");
    const mirror = execFileSync("git", ["log", "--format=%(trailers:key=Published-from,valueonly)", "refs/afk/published/public-repo"], { cwd: bare, encoding: "utf8" });
    expect(mirror).toContain(copies[1]);
    expect(mirror).not.toContain(copies[2]);
  });

  it("carries the real board's shapes, scaled down here: open and closed work with long bodies, needs, epics and explorations (AFK-1744)", async () => {
    const afk = (await store.listProducts()).find((p) => p.name === "afk")!;
    const seeded = (await store.listTodosForProduct(afk.id)).filter((t) => t.title.startsWith("Seeded work"));
    expect(seeded.filter((t) => t.state === "open")).toHaveLength(6);
    expect(seeded.filter((t) => t.state === "closed")).toHaveLength(24);
    const whole = await Promise.all(seeded.map(async (t) => (await store.getTodo(t.id))!));
    expect(whole.every((t) => t.body.length > 500 && t.creatorSessionId === null)).toBe(true);
    expect(seeded.filter((t) => t.epicId).length).toBeGreaterThan(0);
    const needs = await store.needsForTodos(seeded.map((t) => t.id));
    expect([...needs.values()].flatMap((n) => n.needs).length).toBeGreaterThanOrEqual(11);
    const explorations = (await store.listSessionsFor("product", afk.id)).filter((s) => s.title.startsWith("Seeded exploration"));
    expect(explorations).toHaveLength(5);
    expect(explorations.every((s) => s.status === "ended" && s.cliSessionId === null)).toBe(true);
  });

  it("gives Fixture staging a chain whose stg stands on staging at a URL, before prd's journeys-replayed, and no candidate outside a copy (AFK-5510)", async () => {
    const staged = (await store.listProducts()).find((p) => p.name === "Fixture staging")!;
    const targets = await store.listDeliveryTargets(staged.id);
    expect(targets.find((t) => t.name === "stg")!.spec.place).toMatchObject({ rung: "staging", url: "https://staging.fixture.invalid" });
    expect(targets.find((t) => t.name === "prd")!.spec.place).toMatchObject({ rung: "production" });
    const [chain] = await store.listDeliveryChains(staged.id);
    expect(chain.spec.steps).toEqual([{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "journeys-replayed" }] }]);
    expect((await store.journeysOnProduct(staged.id)).map((j) => j.state)).toEqual(["complete"]);
    // This board isn't a copy's, so nothing was delivered to stg, and no round runs.
    expect(await store.listDeliveries(staged.id)).toEqual([]);
    // Its ops manager promotes prd with no card unless the change set destroys or widens (AFK-5516), and no candidate waits outside a copy.
    expect(staged.rolesOn).toEqual(["ops_manager"]);
    const policy = (await store.getDoc((await store.opsPolicyFor(staged.id))!.id))!;
    expect(policy.acceptedAt).toBeTruthy();
    expect(policy.content).toContain("deliver: prd by do, ops_manager, ask-destructive");
    expect(await store.listDeliveryProposals(staged.id)).toEqual([]);
  });

  it("gives Fixture chain a long exploration, ended, a few hundred of its events here, stamped before every other session (AFK-14901)", async () => {
    const chained = (await store.listProducts()).find((p) => p.name === "Fixture chain")!;
    const sessions = await store.listExplorationSessions();
    const long = sessions.filter((s) => s.title === "A long exploration");
    // Ended, but holding a resume handle, so its message box takes typing.
    expect(long.map((s) => [s.attachId, s.status, s.cliSessionId])).toEqual([[chained.id, "ended", "long-exploration"]]);
    expect(sessions[0].id).toBe(long[0].id);
    const events = await store.listSessionEvents(long[0].id);
    const seeded = events.filter((e) => e.type === "sdk" || e.type === "user_input");
    expect(seeded.length).toBeGreaterThan(250);
    expect(seeded.length).toBeLessThanOrEqual(300);
    expect(seeded.some((e) => e.type === "user_input" && (e.payload as { person?: { name: string } }).person?.name === "Ada")).toBe(true);
  });

  it("gives Other two health URLs, neither answering", async () => {
    const other = (await store.listProducts()).find((p) => p.name === "Other")!;
    const policy = await store.opsPolicyFor(other.id);
    expect(policy?.acceptedAt).toBeTruthy();
    const content = (await store.getDoc(policy!.id))!.content;
    expect(content).toContain("stg_health: http://127.0.0.1:9/health");
    expect(content).toContain("prod_health: http://192.0.2.1/health");
  });
});

describe("Metrics' Code health section's records (AFK-11279)", () => {
  it("seeds a product that has adopted Code health, one that hasn't with a week nothing landed in, and one whose main moved and wasn't read", async () => {
    const named = async (name: string) => (await store.listProducts()).find((p) => p.name === name)!;
    const [acme, billing, portal, standIn] = await Promise.all(["Acme Storefront", "Globex Billing", "Globex Portal", "afk"].map(named));
    const policies = await store.codeHealthPolicyReadings(adoptsCodeHealth, codeHealthTarget);
    expect(policies[acme.id]).toEqual({ standard: true, register: { parsed: 0.98, accepted: true } });
    expect(policies[billing.id]).toBeUndefined();
    // Each record began four weeks before the running one, on the same day for each product.
    const began = await store.codeHealthBegan();
    const of = (id: string) => began.find((b) => b.productId === id)!;
    expect(of(acme.id).counts).not.toBeNull();
    expect(of(acme.id).asks).not.toBeNull();
    expect(of(standIn.id).readings).not.toBeNull();
    const now = Date.now();
    const sixWeeks = new Date(now - 42 * 24 * 3_600_000).toISOString();
    const landed = await store.codeHealthLandedBetween(sixWeeks, new Date(now).toISOString());
    expect(landed.some((l) => l.productId === acme.id && l.counts !== null)).toBe(true);
    expect(landed.filter((l) => l.productId === billing.id).length).toBeGreaterThan(0);
    // Globex Portal's main was last read nine days ago, and its newest reading, two days ago, failed, so Metrics names it unread (AFK-13691);
    // every other repo's newest reading is an hour old, so the sweep reads none again while a copy lives.
    const readings = await store.mainReadingsBetween(sixWeeks, new Date(now).toISOString());
    const newest = (id: string) => readings.filter((r) => r.productId === id).at(-1)!;
    const lastRead = (id: string) => readings.filter((r) => r.productId === id && r.state === "read").at(-1)!;
    expect(newest(portal.id)).toMatchObject({ state: "failed" });
    // The seed is a process of its own, on the real clock, so its newest readings are read against their own time: an
    // hour old at the seed, and not due again until a day after them, however far a test's clock is moved.
    for (const id of [acme.id, billing.id, standIn.id]) {
      const at = Date.parse(newest(id).startedAt);
      expect(Date.parse(lastRead(portal.id).startedAt)).toBeLessThan(at - 8 * 24 * 3_600_000);
      expect(mainDue(newest(id), "moved", new Date(at + 23 * 3_600_000))).toBeNull();
    }
    const acmeNewest = newest(acme.id);
    expect(acmeNewest.state === "read" ? acmeNewest.counts.hotspots : []).toHaveLength(5);
  });
});

describe("a quiet seed, as a rehearsal's hub asks for it (AFK-7342)", () => {
  let quiet: Store;
  let close: () => Promise<void>;
  let said: string;
  let given: { upkeep: number; incidents: number };

  /** What on a board starts a session by itself: roles on, placed rows and upkeep places, Activity cards and open incidents. */
  const starters = async (board: Store) => {
    const products = await board.listProducts();
    const todos = (await Promise.all(products.map((p) => board.listTodosForProduct(p.id)))).flat();
    return {
      products: products.map((p) => p.name).sort(),
      todos: todos.length,
      roles: products.flatMap((p) => p.rolesOn.map((r) => `${p.name}: ${r}`)),
      placed: (await board.listPlacements()).filter((r) => r.position !== null).length,
      upkeep: todos.filter((t) => t.upkeepPosition !== null).length,
      onActivity: todos.filter((t) => t.onActivityAt !== null).length,
      incidents: todos.filter((t) => t.state === "open" && t.incident !== null).length,
    };
  };

  // The quiet step run on a copy of the tier's board rather than in a seed of
  // its own, which cost every guards run a second whole seed (AFK-8441).
  beforeAll(async () => {
    const driver = await pgliteDriver(quietDir());
    quiet = openStore("pglite:", { driver });
    close = () => driver.close();
    // The copy is given one more upkeep place and an incident, the tier's seed
    // marking none, on todos it already holds, for the step to clear.
    const products = await quiet.listProducts();
    const open = (await Promise.all(products.map((p) => quiet.listTodosForProduct(p.id)))).flat().filter((t) => t.state === "open" && t.onActivityAt === null && t.upkeepPosition === null);
    await quiet.setUpkeepPosition(BY_PLATFORM, open[0].id, "end");
    await quiet.setTodoIncident(BY_PLATFORM, open[1].id, "Seeded incident for the quiet step to clear");
    given = await starters(quiet);
    said = await quietBoard(quiet);
  });

  afterAll(async () => {
    await close?.();
  });

  it("seeds the same board with no standing role on, nothing placed and nothing on Activity, where the tier's own seed keeps each", async () => {
    expect(said).toMatch(/^quiet: \d+ standing roles off/);
    const loud = await starters(store);
    const hushed = await starters(quiet);
    // The tier's own seed, unchanged: roles on, rows placed, cards on Activity.
    expect(loud.roles.length).toBeGreaterThan(0);
    expect(loud.placed).toBeGreaterThan(0);
    expect(loud.onActivity).toBeGreaterThan(0);
    // The upkeep place and incident given to the copy were there to clear.
    expect(given).toMatchObject({ upkeep: loud.upkeep + 1, incidents: loud.incidents + 1 });
    // The quiet one is the same board otherwise.
    expect(hushed.products).toEqual(loud.products);
    expect(hushed.todos).toBe(loud.todos);
    expect({ ...hushed, products: [], todos: 0 }).toEqual({ products: [], todos: 0, roles: [], placed: 0, upkeep: 0, onActivity: 0, incidents: 0 });
  });

  it("is the seed's last step, run where AFK_SEED_QUIET is 1, with nothing after it but the seeded stamp", () => {
    const source = readFileSync(path.join(repoRoot, "scripts/seed-tier.mts"), "utf8");
    const branch = source.indexOf(`if (process.env.AFK_SEED_QUIET === "1") {`);
    expect(branch).toBeGreaterThan(0);
    const end = source.indexOf("\n}\n", branch);
    expect(source.slice(branch, end)).toContain("await quietBoard(store)");
    // A step after it that turns a role on or places a row would undo the quiet one.
    const after = source.slice(end);
    expect(after.match(/\bstore\.\w+/g)).toEqual(["store.setSetting"]);
    expect(after).toContain("store.setSetting(SEED_KEY,");
    expect(after).not.toMatch(/\braw\(/);
  });
});
