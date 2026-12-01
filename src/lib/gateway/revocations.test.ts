import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * AFK-7672: an eval's tokens are revoked under a key of their own, beside the
 * session's. A run's end is stamped at its token's issue, never lowering a
 * time the key holds, and the session's end for good revokes the eval live
 * then, if any.
 */

const setting = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("../store/bound/settings", () => ({
  getSetting: async () => setting.value,
  setSettingQuietly: async (_k: string, v: string) => void (setting.value = v),
}));

const { EVAL_REVOCATION, evalEnded, evalEndsWithSession, evalTokenIssued, gatewayRevocations, revokeEvalTokens, revokeGatewayTokens } = await import("./revocations");

const NOW = Date.UTC(2026, 10, 17, 1, 0, 0);
const sec = Math.floor(NOW / 1000);

describe("an eval's revocation", () => {
  beforeEach(() => {
    setting.value = null;
  });

  it("is kept apart from its session's: a suspension revokes the session's alone", async () => {
    evalTokenIssued("s1", sec - 600);
    await revokeGatewayTokens("s1", NOW);
    expect(await gatewayRevocations(NOW)).toEqual({ s1: sec });
  });

  it("is stamped at its run's token's issue when the run ends, and no later write lowers it", async () => {
    evalTokenIssued("s1", sec - 600);
    await evalEnded("s1", sec - 600, NOW);
    expect(await gatewayRevocations(NOW)).toEqual({ [`${EVAL_REVOCATION}s1`]: sec - 600 });
    // An older run's end, landing late, takes nothing back.
    await revokeEvalTokens("s1", sec - 900, NOW);
    expect(await gatewayRevocations(NOW)).toEqual({ [`${EVAL_REVOCATION}s1`]: sec - 600 });
    // Ended, it is no longer live: the session's end revokes nothing more.
    await evalEndsWithSession("s1", NOW);
    expect(await gatewayRevocations(NOW)).toEqual({ [`${EVAL_REVOCATION}s1`]: sec - 600 });
  });

  it("goes with its session's end for good while its run is live, and not where none is", async () => {
    await evalEndsWithSession("s-none", NOW);
    expect(await gatewayRevocations(NOW)).toEqual({});
    evalTokenIssued("s2", sec - 60);
    await evalEndsWithSession("s2", NOW);
    expect(await gatewayRevocations(NOW)).toEqual({ [`${EVAL_REVOCATION}s2`]: sec - 60 });
  });

  it("leaves a newer run's token live when an earlier run's end lands after it was issued", async () => {
    evalTokenIssued("s3", sec - 600);
    evalTokenIssued("s3", sec - 30);
    await evalEnded("s3", sec - 600, NOW);
    expect(await gatewayRevocations(NOW)).toEqual({ [`${EVAL_REVOCATION}s3`]: sec - 600 });
    // The newer run is still live, so the session's end revokes it.
    await evalEndsWithSession("s3", NOW);
    expect(await gatewayRevocations(NOW)).toEqual({ [`${EVAL_REVOCATION}s3`]: sec - 30 });
  });
});
