// First, so a module's own `promisify(execFile)` is of the counted one; then the home, before anything reads it.
import "../outside-count";
import "./home";
import { vi } from "vitest";
import { actionBudgets } from "./harness";
import { SETTING_ACTIONS, settingsSetup } from "./settings";

/*
 * Check and the model catalogue each start a Claude CLI through the SDK: a
 * stub stands in for it, answering the catalogue, an init and a turn that
 * signs in, so what is counted is the routes' own work and no process starts.
 */
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({
    supportedModels: async () => [
      { value: "sonnet", resolvedModel: "claude-sonnet-4-5", displayName: "Sonnet", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
      { value: "haiku", resolvedModel: "claude-haiku-4-5", displayName: "Haiku", description: "", supportsEffort: false },
    ],
    close: () => {},
    async *[Symbol.asyncIterator]() {
      yield { type: "system", subtype: "init", apiKeySource: "none" };
      yield { type: "result", subtype: "success", is_error: false, result: "OK" };
    },
  }),
}));

// A launch reads the user's login shell, which only shell-env.test.ts probes for real.
vi.mock("../shell-env", async (importOriginal) => {
  const real = await importOriginal<typeof import("../shell-env")>();
  const env = async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" });
  return { ...real, shellEnv: env, recentShellEnv: env };
});

/*
 * Install now's slow half, faked (AFK-4644): the judging and confirming a
 * hub's press runs behind its answer, which never end here, so a press that
 * waited on them would never answer. What is counted is the press.
 */
vi.mock("../delivery/deliver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../delivery/deliver")>()),
  evidenceItemsNow: () => new Promise(() => {}),
  confirmDelivery: () => new Promise(() => {}),
}));

actionBudgets("settings", SETTING_ACTIONS, settingsSetup);
