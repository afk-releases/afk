import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * `next build` collects page data in a worker that imports the server's
 * modules, and so the store's bindings (AFK-4381). With NEXT_PHASE set, as
 * Next sets it before it starts that worker, the platform's connection opens
 * nothing until a statement is sent, and nor does it under the suite, with
 * VITEST set (AFK-7068); a server opens it as the first binding loads. Each case points the store at a `pglite:<dir>` board, whose directory
 * `pgliteDriver` makes before its first await, so whether it exists once the
 * imports return says whether the store opened.
 *
 * Nothing in this file may import the store at its top: the connection is
 * made as the first binding loads, under each case's environment.
 */
const g = globalThis as unknown as { __afkConnection?: unknown };
const bindings = readdirSync(__dirname).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
const root = mkdtempSync(path.join(tmpdir(), "afk-build-phase-"));

type Conn = { db: { ready: Promise<void>; driver: Promise<{ close(): Promise<void> }> } };

/** Wait for the open a case started, then close it, so nothing runs on in a directory afterAll removes. */
async function closeConnection(): Promise<void> {
  const { db } = g.__afkConnection as Conn;
  await db.ready;
  await (await db.driver).close();
}

async function importBindings(phase: string | undefined, testing = false): Promise<string> {
  const board = path.join(root, phase ?? (testing ? "suite" : "server"));
  vi.stubEnv("HARNESS_DB", `pglite:${board}`);
  vi.stubEnv("NEXT_PHASE", phase);
  vi.stubEnv("VITEST", testing ? "true" : undefined);
  delete g.__afkConnection;
  vi.resetModules();
  for (const f of bindings) await import(/* @vite-ignore */ path.join(__dirname, f));
  return board;
}

describe.runIf(process.env.HARNESS_DB === "pglite:")("the platform's connection", () => {
  afterEach(() => vi.unstubAllEnvs());
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("opens no store while next build imports every binding, and opens it migrated at a first statement", async () => {
    const board = await importBindings("phase-production-build");
    expect(existsSync(board)).toBe(false);
    const { listProducts } = await import("./products");
    expect(await listProducts()).toEqual([]);
    expect(existsSync(board)).toBe(true);
    await closeConnection();
  }, 60_000);

  it("opens no store under the suite while a file imports every binding, and opens it migrated at a first statement", async () => {
    const board = await importBindings(undefined, true);
    expect(existsSync(board)).toBe(false);
    const { listProducts } = await import("./products");
    expect(await listProducts()).toEqual([]);
    expect(existsSync(board)).toBe(true);
    await closeConnection();
  }, 60_000);

  it("opens the store as a server's first binding loads", async () => {
    const board = await importBindings(undefined);
    expect(existsSync(board)).toBe(true);
    // Migrated by the open the import began, before any statement of the case's.
    await (g.__afkConnection as Conn).db.ready;
    const { listProducts } = await import("./products");
    expect(await listProducts()).toEqual([]);
    await closeConnection();
  }, 60_000);
});
