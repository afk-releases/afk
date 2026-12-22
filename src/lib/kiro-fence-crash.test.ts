import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * A sign-in fence closing under a live TLS tunnel (AFK-10268): the fence holds
 * and destroys the TLS socket over each CONNECT socket, never the CONNECT
 * socket beneath it, so nothing writes TLS into a dead stream. A crash of that
 * kind kills the process outright, so the rounds run in a child of their own
 * (kiro-fence-crash-testing.mts) and the test reads how it ended.
 */

const CHILD = path.resolve(import.meta.dirname, "kiro-fence-crash-testing.mts");
/** tsx by its own path, so the child, and the esbuild tsx starts, run outside the repo (AFK-14727). */
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

describe("a sign-in fence closing under live tunnels", () => {
  for (const mode of ["destroy", "end", "none", "reset", "reset-late"]) {
    it(`survives kiro-cli hanging up (${mode}) as the fence closes, round after round, and hangs up its own side`, () => {
      const r = spawnSync(process.execPath, ["--import", TSX, CHILD, "100", mode], { cwd: tmpdir(), encoding: "utf8", timeout: 120_000 });
      expect({ signal: r.signal, status: r.status, stderr: r.stderr }).toEqual({ signal: null, status: 0, stderr: "" });
    }, 150_000);
  }
});
