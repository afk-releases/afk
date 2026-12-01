import { describe, expect, it } from "vitest";
import { BOOT_LIFE_MS, POD_HELLO_WAIT_MS } from "../runner-protocol";
import { NEVER_HEARD_MS, UNHEARD_MS } from "../runner-channel";
import { ADMIT_WAIT_MS } from "./session-room";
import { installAskMs } from "./environments";
import { INSTALL_WAIT_MAX, INSTALL_WAIT_MINUTES } from "./types";

/**
 * The waits on a hub, a pod's boot and an install that must keep in order
 * (AFK-8996), each worked out from what it waits on beside its value.
 */
describe("the waits that must keep in order", () => {
  it("keep a boot ticket past the hub's wait for its hello, and room's wait keeps it that long", () => {
    expect(BOOT_LIFE_MS).toBeGreaterThan(POD_HELLO_WAIT_MS);
    // keepBootTicket caps a ticket at the room wait from its issue.
    expect(ADMIT_WAIT_MS).toBeGreaterThanOrEqual(BOOT_LIFE_MS);
  });

  it("leave a runner never heard before one adopted", () => {
    expect(NEVER_HEARD_MS).toBeLessThan(UNHEARD_MS);
  });

  it("have the hub ask for an install for longer than the cell agent waits on it", () => {
    expect(INSTALL_WAIT_MINUTES).toBeLessThanOrEqual(INSTALL_WAIT_MAX);
    for (const wait of [1, INSTALL_WAIT_MINUTES, INSTALL_WAIT_MAX]) {
      // The agent's own command runs the chart's wait and 10 minutes (envInstall).
      expect(installAskMs(wait), String(wait)).toBeGreaterThan((wait + 10) * 60_000);
    }
  });
});
