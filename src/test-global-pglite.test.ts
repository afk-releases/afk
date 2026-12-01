import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import setup, { KEPT_POOL_ENV, poolFiles } from "./test-global-pglite";

const names = ["AFK_PGLITE_DATADIR", "AFK_PGLITE_POOL_ONE", "AFK_PGLITE_POOL_ALL", "AFK_PGLITE_POOL_COPY", KEPT_POOL_ENV] as const;
const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));
const made: string[] = [];
afterEach(() => {
  for (const n of names) {
    if (before[n] === undefined) delete process.env[n];
    else process.env[n] = before[n];
  }
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the suite's global setup, on a pool `pool` kept (AFK-4130)", () => {
  it("hands every worker the kept pool's files and leaves them in place, making none", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kept-pool-"));
    made.push(dir);
    mkdirSync(dir, { recursive: true });
    const files = poolFiles(dir);
    for (const f of Object.values(files)) writeFileSync(f, "kept");
    process.env[KEPT_POOL_ENV] = dir;
    const done = setup();
    expect([process.env.AFK_PGLITE_DATADIR, process.env.AFK_PGLITE_POOL_ONE, process.env.AFK_PGLITE_POOL_ALL, process.env.AFK_PGLITE_POOL_COPY]).toEqual([files.datadir, files.one, files.all, files.copy]);
    done();
    expect(Object.values(files).every((f) => existsSync(f))).toBe(true);
  });
});
