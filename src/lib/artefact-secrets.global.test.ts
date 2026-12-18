import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckOutcome } from "./check-place/shared";

/**
 * gitleaks' verdicts on artefact versions are one per process (AFK-14486,
 * Verification standard 2.15): the review route starts a scan in its
 * bundle's copy of `artefact-secrets.ts`, and the next press reads its
 * verdict through whichever copy serves it. Loading it twice under
 * `vi.resetModules` makes those two copies. Its own file, because it resets
 * the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("gitleaks' verdicts, across bundles", () => {
  it("are read by every copy, whichever started the scan", async () => {
    vi.resetModules();
    const one = await import("./artefact-secrets");
    vi.resetModules();
    const two = await import("./artefact-secrets");
    expect(two.secretsVerdict).not.toBe(one.secretsVerdict);
    let runs = 0;
    const run = async () => (runs++, { state: "passed", output: "" } as CheckOutcome);
    expect(one.secretsVerdict("k", run)).toEqual({ state: "running" });
    await new Promise((done) => setImmediate(done));
    expect(two.secretsVerdict("k", run)).toEqual({ state: "passed" });
    expect(runs).toBe(1);
    two.forgetScans();
  });
});
