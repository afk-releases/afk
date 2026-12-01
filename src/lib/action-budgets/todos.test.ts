// First, so a module's own `promisify(execFile)` is of the counted one; then the home, before anything reads it.
import "../outside-count";
import "./home";
import { vi } from "vitest";
import { actionBudgets } from "./harness";
import { TODO_ACTIONS, todoSetup } from "./todos";

// An ask's Key Vault check runs `az`: here it is signed out, so the check can't run and Close anyway is what closes the ask.
vi.mock("../ask-check-sweep", async (importOriginal) => {
  const real = await importOriginal<typeof import("../ask-check-sweep")>();
  return {
    ...real,
    runFixedCheck: async (...args: Parameters<typeof real.runFixedCheck>) =>
      args[1].kind === "key_vault_secret" ? { error: "az is signed out" } : await real.runFixedCheck(...args),
  };
});

actionBudgets("todos", TODO_ACTIONS, todoSetup);
