import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The runs' credential Secrets this lifetime holds are one set per process
 * (AFK-10304, Verification standard 2.15): the tool's bundle runs a copy's
 * phases and the clock's sweeps the Secrets a restart left, so a set per
 * bundle would read a Secret held here as left. Loading `full-copies.ts` twice
 * under `vi.resetModules` makes two such copies, which read one set. Its own
 * file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("a run's credential held here, across bundles (AFK-10304)", () => {
  it("is one set every copy of the module reads, on globalThis", async () => {
    vi.resetModules();
    const first = await import("./full-copies");
    vi.resetModules();
    const second = await import("./full-copies");
    expect(second.heldSecrets).not.toBe(first.heldSecrets);
    first.heldSecrets().add("copy-base-f-1-credential");
    try {
      expect(second.heldSecrets().has("copy-base-f-1-credential")).toBe(true);
    } finally {
      first.heldSecrets().clear();
    }
  });
});
