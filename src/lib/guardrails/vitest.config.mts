import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The guards that keep .afk/guardrails.yaml honest (AFK-9262), in a config of
// their own on a listed path, so no edit to an unlisted file can stop them:
// the `guardrails` check in .afk/checks.yaml runs this config whole by
// `--config`, guarded-run.test.ts fails a branch whose checks.yaml no longer
// does, and the root vitest.config.mts only leaves these files out of `app`
// by importing GUARDRAIL_GUARDS. It imports nothing of the root config and
// runs no setup file, since none of these guards opens a store.
export const GUARDRAIL_GUARDS = [
  "src/lib/guardrails/imports.test.ts",
  // Its Helm half: what a listed chart template includes (AFK-6918).
  "src/lib/guardrails/helm-includes.test.ts",
  // And the values defaults those templates read (AFK-7748).
  "src/lib/guardrails/chart-values.test.ts",
  // And that a landing check still runs this config whole (AFK-9262).
  "src/lib/guardrails/guarded-run.test.ts",
  // That whom the cell agent's forwarders admit stays in a listed file (AFK-10583).
  "src/lib/guardrails/forwarder-admission.test.ts",
  // That every file granting RBAC, code included, is listed (AFK-10812, AFK-11017).
  "src/lib/guardrails/rbac-listed.test.ts",
  // That the cluster-base bundle still runs its RBAC checks in its check mode (AFK-10812).
  "src/lib/guardrails/bundle-checks.test.ts",
  // And that afk's verify still runs a script's check mode, and a failed check fails the delivery (AFK-11020).
  "src/lib/guardrails/verify-check.test.ts",
];

export default defineConfig({
  root: fileURLToPath(new URL("../../..", import.meta.url)),
  test: {
    include: GUARDRAIL_GUARDS,
    testTimeout: 15_000,
    retry: 1,
  },
});
