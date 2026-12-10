import type { AlertReading } from "./store/alert-poll";
import { newestServerReadings, uncleanServerEnds } from "./store/bound/server-readings";
import { repackStates, UPLOAD_PACK_WAIT_MS, uploadPacks } from "./git-remote";
import { leaseOn, leadership } from "./leader";
import { firstRepackLog, gitSlotsReading, hubServerReadings, linesRedacted, readingsStarted, repackReading, UNCLEAN_MS } from "./server-readings";
import { currentRules } from "./redaction-rules";
import { processRole } from "./stall-log";
import { nodeDiskReadings } from "./node-disk";
import { homeDiskReadings } from "./home-disk";
import { log } from "./log";
import { gatewaySweepReading } from "./gateway/sweep";

/**
 * The hub's server readings as the alert poll collects them (AFK-3957),
 * above `server-readings.ts`, which afk's remote and the lease both write
 * to as they run, so it loads neither (AFK-5214).
 */

/** The collector: read where the alert poll runs, from the store. */
export async function collectHubServer(now = new Date()): Promise<AlertReading[]> {
  const roles = leaseOn() ? ["leader", "standby"] : [await processRole()];
  const upSince = leadership()?.since() ?? Date.parse(readingsStarted());
  const newest = await newestServerReadings(new Date(now.getTime() - 24 * 3_600_000).toISOString());
  const unclean = linesRedacted(await uncleanServerEnds(new Date(now.getTime() - UNCLEAN_MS).toISOString()), await currentRules());
  const repacks = await repackStates();
  if (firstRepackLog()) {
    log.info("server-readings", `afk's remote at boot: ${repacks.length ? JSON.stringify(repacks) : "every repo at 8 packs or fewer, none locked or held"}`);
  }
  return [...hubServerReadings(newest, unclean, roles, now, upSince), repackReading(repacks), gitSlotsReading(uploadPacks(), now, UPLOAD_PACK_WAIT_MS), ...nodeDiskReadings(undefined, now), ...homeDiskReadings(undefined, now), ...[gatewaySweepReading()].filter((r) => r !== null)];
}
