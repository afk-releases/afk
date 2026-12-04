import { makeReleaseRuns } from "../release-runs";
import { connection } from "./connection";

/** `makeReleaseRuns` over the platform's one connection, built once in a bundle (AFK-11878): the release gate's runs. Only the store's bindings import it. */
export const releaseRunsArea = makeReleaseRuns(connection.db);

export const { releaseRunsAt, releaseRunsOf, recordReleaseFailures, claimReleaseIncident, dropReleaseIncidentClaim, markReleaseIncident, releaseIncidentOf, claimReleaseTell, untoldRedReleaseRuns, markReleaseProbe, releaseProbesOf, markReleaseSearched, unsearchedRedReleaseRuns } = releaseRunsArea;
