// First, so a module's own `promisify(execFile)` is of the counted one; then the home, before anything reads it.
import "../outside-count";
import "./home";
import { vi } from "vitest";
import { actionBudgets } from "./harness";
import { PRODUCT_ACTIONS, productSetup } from "./products";

// A secrets directory of the suite's own, so the reader App's record a measure makes (AFK-2650) is never read by another suite.
vi.hoisted(() => {
  const fs = require("node:fs");
  process.env.AFK_SECRETS_DIR = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "afk-action-budgets-secrets-"));
});

// A run's start reads the user's login shell, which only shell-env.test.ts probes for real.
vi.mock("../shell-env", async (importOriginal) => {
  const real = await importOriginal<typeof import("../shell-env")>();
  const env = async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" });
  return { ...real, shellEnv: env, recentShellEnv: env };
});

// The record of changes' build runs behind its ask (AFK-5444): held never to end, so the ask's budget counts the press alone.
vi.mock("../change-record", async (importOriginal) => {
  const real = await importOriginal<typeof import("../change-record")>();
  return { ...real, readChangeRecord: () => new Promise<never>(() => {}) };
});

actionBudgets("products", PRODUCT_ACTIONS, productSetup);
