// First, so a module's own `promisify(execFile)` is of the counted one; then the home, before anything reads it.
import "../outside-count";
import "./home";
import { vi } from "vitest";
import { actionBudgets } from "./harness";
import { CLIENT_ACTIONS, clientsSetup } from "./clients";

// A secrets directory of the suite's own, so a delivery secret, a SIEM credential or an App key another suite left is never read here.
vi.hoisted(() => {
  const fs = require("node:fs");
  process.env.AFK_SECRETS_DIR = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "afk-action-budgets-secrets-"));
});

actionBudgets("clients", CLIENT_ACTIONS, clientsSetup);
