import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openStore } from "./store";
import { pgliteDriver } from "./store/driver";

// Apart from seed-tier.test.ts, which the guards check runs on one worker:
// these seeds run in the app project instead, so that check stays quick.
const repoRoot = path.resolve(__dirname, "../..");
// Without wasm code GC, as seed-tier.test.ts's seeds (AFK-2614).
const seedArgs = ["--no-wasm-code-gc", "--import", "tsx", "scripts/seed-tier.mts"];

/**
 * The file's one whole first seed (AFK-10149), a copy's, scripted, so both
 * describes read it: the first seeds it from tier A's home, and the second
 * reseeds that board and home as they stood before tier A wrote to them,
 * from a copy, as AFK-8441's seed-tier.test.ts reads quiet mode on a copy of
 * its board. Tier A's home is the file's, not the first describe's, since a
 * reseed carries back an account whose token isn't under its own home.
 */
const seeded = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-tier-seeded-")));
const homeA = path.join(seeded, "a");
const copied = { board: path.join(seeded, "board-copy"), home: path.join(seeded, "home-copy") };
afterAll(() => {
  rmSync(seeded, { recursive: true, force: true });
});

/**
 * A board another tier's home seeded is that tier's (AFK-2838): a rehearsal
 * tier's schema is named by its port alone, so a new home on a port another
 * session used must not wipe its board without telling it.
 */
describe("seed-tier over another tier's board", () => {
  let dir: string;
  const at = (name: string) => path.join(dir, name);
  const board = () => at("board");
  function seedFrom(from: string, env: Record<string, string> = {}): string {
    return execFileSync(process.execPath, seedArgs, {
      cwd: repoRoot,
      // A TMPDIR of its own: under the suite the seed's bare repos sit in
      // TMPDIR (GIT_ROOT, repo-path.ts), and seed-tier.test.ts seeds there at
      // the same time.
      env: seedEnv(from, env),
      stdio: "pipe",
      encoding: "utf8",
    });
  }
  function seedEnv(from: string, env: Record<string, string>): NodeJS.ProcessEnv {
    return { ...process.env, TMPDIR: at("tmp"), AFK_TIER_RESEED: "", AFK_OPENBAO: "", AFK_TIER_PORT: "", AFK_TIER_SCALE: "small", AFK_TIER_SCRIPTED: "", AFK_HOME: from, HARNESS_DB: `pglite:${board()}`, ...env };
  }
  /** What the seed said up to its line saying it seeds afresh, where it then stops: a seed's own steps are seed-tier.test.ts's to read. */
  function seedUntilAfresh(from: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, seedArgs, { cwd: repoRoot, env: seedEnv(from, {}), stdio: ["ignore", "pipe", "pipe"] });
      let said = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => {
        said += d;
        if (/seeding .* afresh/.test(said)) child.kill("SIGKILL");
      });
      child.stderr.on("data", (d: Buffer) => (err += d));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 || child.killed ? resolve(said) : reject(new Error(`the seed exited ${code}: ${err}`))));
    });
  }
  /** The seed's exit and what it said, where it refuses. */
  function refusal(from: string, env: Record<string, string> = {}): { status: number | null; said: string } {
    try {
      seedFrom(from, env);
    } catch (e) {
      const err = e as { status: number | null; stderr: string };
      return { status: err.status, said: err.stderr };
    }
    return { status: 0, said: "" };
  }
  async function todoTitles(): Promise<string[]> {
    const driver = await pgliteDriver(board());
    try {
      const store = openStore("pglite:", { driver });
      const fixture = (await store.listProducts()).find((p) => p.name === "Fixture")!;
      return (await store.listTodosForProduct(fixture.id)).map((t) => t.title);
    } finally {
      await driver.close();
    }
  }

  let refused: { status: number | null; said: string };
  let keptA: boolean;
  let keptAWorkspaces: boolean;
  let reseededByB: string;
  let wipedA: boolean;
  let seededOverGone: string;
  let sharedRefused: { status: number | null; said: string };
  let sharedUntouched: boolean;

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-tier-homes-")));
    mkdirSync(at("tmp"));
    seedFrom(homeA, { AFK_TIER_SCRIPTED: "1" });
    // The copy the second describe reseeds, before tier A's session writes to it.
    cpSync(board(), copied.board, { recursive: true });
    cpSync(homeA, copied.home, { recursive: true });
    // What tier A's session made on its board since.
    const driver = await pgliteDriver(board());
    const store = openStore("pglite:", { driver });
    const fixture = (await store.listProducts()).find((p) => p.name === "Fixture")!;
    await store.createTodo(fixture.id, "Prepared on tier A", { creator: "human" });
    await driver.close();
    // A tier with a home of its own, on the same schema, is refused.
    refused = refusal(at("b"));
    keptA = (await todoTitles()).includes("Prepared on tier A");
    keptAWorkspaces = existsSync(path.join(homeA, "products"));
    // Unless it asks to wipe.
    reseededByB = seedFrom(at("b"), { AFK_TIER_RESEED: "1" });
    wipedA = !(await todoTitles()).includes("Prepared on tier A");
    // A stamped home that is gone holds nothing: a third home seeds as ever.
    rmSync(at("b"), { recursive: true, force: true });
    seededOverGone = await seedUntilAfresh(at("c"));
    // A tier on another port whose home is the integration tier's is refused before anything is wiped.
    const shared = path.join(at("user"), ".afk-tier");
    mkdirSync(path.join(shared, "products", "kept"), { recursive: true });
    sharedRefused = refusal(shared, { HOME: at("user"), AFK_TIER_PORT: "2477", HARNESS_DB: `pglite:${at("shared-board")}` });
    sharedUntouched = existsSync(path.join(shared, "products", "kept")) && !existsSync(at("shared-board"));
  }, 300_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a seed from another home while that home exists, naming it, with its board intact", () => {
    expect(refused.status).toBe(3);
    expect(refused.said).toContain(homeA);
    expect(refused.said).toContain("AFK_TIER_RESEED=1");
    expect(keptA).toBe(true);
    expect(keptAWorkspaces).toBe(true);
  });

  it("seeds afresh over it when AFK_TIER_RESEED=1 asks", () => {
    expect(reseededByB).toContain("seeding");
    expect(wipedA).toBe(true);
  });

  it("seeds as ever where the stamped home is gone", () => {
    expect(seededOverGone).toMatch(/seed-tier: seeding .* afresh/);
  });

  it("refuses a tier on another port whose home is the integration tier's, before anything is wiped", () => {
    expect(sharedRefused.status).toBe(2);
    expect(sharedRefused.said).toContain("AFK_TIER_HOME");
    expect(sharedUntouched).toBe(true);
  });
});

/**
 * A copy's board seeded again over itself (AFK-4880): hub-seed seeds afresh a
 * schema whose seed began and never finished, in the same home, so the
 * reseed must not carry back the copy's scripted account it then makes again.
 */
describe("seed-tier again over a copy's own board", () => {
  let dir: string;
  let reseeded: string;
  let scripted: string[];

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-tier-copy-")));
    mkdirSync(path.join(dir, "tmp"));
    // The copy's board and home as the file's first seed left them, its scripted account made, the home where it was.
    cpSync(copied.board, path.join(dir, "board"), { recursive: true });
    rmSync(homeA, { recursive: true, force: true });
    cpSync(copied.home, homeA, { recursive: true });
    reseeded = execFileSync(process.execPath, seedArgs, {
      cwd: repoRoot,
      env: { ...process.env, TMPDIR: path.join(dir, "tmp"), AFK_TIER_RESEED: "1", AFK_OPENBAO: "", AFK_TIER_PORT: "", AFK_TIER_SCALE: "small", AFK_TIER_SCRIPTED: "1", AFK_HOME: homeA, HARNESS_DB: `pglite:${path.join(dir, "board")}` },
      stdio: "pipe",
      encoding: "utf8",
    });
    const driver = await pgliteDriver(path.join(dir, "board"));
    try {
      scripted = (await openStore("pglite:", { driver }).listAccounts()).filter((a) => a.name === "Copy scripted").map((a) => a.id);
    } finally {
      await driver.close();
    }
  }, 300_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("seeds afresh, making the copy's scripted account once", () => {
    expect(reseeded).toContain("AFK_TIER_SCRIPTED");
    expect(scripted).toHaveLength(1);
  });
});
