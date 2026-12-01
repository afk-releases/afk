import { describe, expect, it } from "vitest";
import { admit, parseProductSizes, podResources, sizeFor, SESSION_SIZES, warmPoolFor, warmPoolSize, GiB } from "./sessions.fixture";

/**
 * Sessions in cells (AFK-639), off-cluster: what each job is sized at in a
 * cell (AFK-739), and an installation's own sizes (AFK-1051). The agent's
 * side is `cell-agent/agent.test.ts`, and the mocks and values these files
 * share are `sessions.fixture.ts`, imported first.
 */

describe("sizes, from AFK-739's record", () => {
  it("make a Do the largest and every conversation small, memory requested at its limit", () => {
    expect(sizeFor("do", "afk")).toEqual(SESSION_SIZES.do);
    for (const job of ["explore", "ux", "architecture", "ops_manager", "product_manager"] as const) expect(sizeFor(job, "afk")).toEqual(SESSION_SIZES.conversation);
    expect(SESSION_SIZES.do.memoryBytes).toBeGreaterThan(SESSION_SIZES.conversation.memoryBytes);
    const r = podResources(SESSION_SIZES.do);
    expect(r.requests.memory).toBe(r.limits.memory);
    // A CPU limit, so vitest's workers follow the pod's cpu.max (AFK-693).
    expect(r.limits.cpu).toBe("2000m");
    expect(r.requests.cpu).toBe("250m");
  });

  it("give a Verify a Do's size and no warm pod, since it runs the change's tests as its Do did (AFK-3977)", () => {
    expect(sizeFor("verify", "afk")).toEqual(SESSION_SIZES.do);
    expect(sizeFor("verify", "acme-shop").memoryBytes).toBe(12 * GiB);
    expect(warmPoolFor("verify", "afk")).toBeNull();
    expect(warmPoolFor("verify", "acme-shop")).toBeNull();
  });

  it("give a product its own only where its record needs one", () => {
    expect(sizeFor("do", "acme-shop").memoryBytes).toBe(12 * GiB);
    expect(sizeFor("do", null)).toEqual(SESSION_SIZES.do);
  });

  it("admit a size whose limit is above its request at its limit, as the cell's quota counts it (AFK-4339)", () => {
    const size = sizeFor("explore", "split-shop");
    expect(size.memoryBytes).toBe(4.5 * GiB);
    expect(size.memoryLimitBytes).toBeUndefined();
    const r = podResources(size);
    expect(r.requests.memory).toBe(r.limits.memory);
    expect(warmPoolSize("warm-conversation-split-shop").memoryBytes).toBe(4.5 * GiB);
  });

  it("take a product's own from the installation, and none from what doesn't read", () => {
    expect(parseProductSizes(undefined)).toEqual({});
    expect(parseProductSizes("not json")).toEqual({});
    expect(parseProductSizes('{"x": {"do": {"cpuRequestMillis": 1}}}')).toEqual({});
    expect(parseProductSizes('{"x": {"do": {"cpuRequestMillis": 1, "cpuLimitMillis": 2, "memoryBytes": 3}}}')).toEqual({
      x: { do: { cpuRequestMillis: 1, cpuLimitMillis: 2, memoryBytes: 3 } },
    });
  });
});
