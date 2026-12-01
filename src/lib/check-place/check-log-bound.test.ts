import { describe, expect, it } from "vitest";
import { CHECK_LOG_READ_DEFAULT_MS } from "../../../cell-agent/agent.mts";
import { CHECK_LOG_READ_MS } from "./cell.ts";

/**
 * The hub sizes its waits on a check pod's answer to outlast the cell
 * agent's reads of that pod's log (AFK-8597). The agent decides the bound, so
 * the hub's copy is held to the agent's default here: raised there alone, the
 * hub would stop waiting while the agent still reads, and a scan would end
 * lost rather than with its findings.
 */
describe("the bound on a check pod's log reads", () => {
  it("is outlasted by the hub's wait on the pod's answer", () => {
    expect(CHECK_LOG_READ_MS).toBeGreaterThanOrEqual(CHECK_LOG_READ_DEFAULT_MS);
  });
});
