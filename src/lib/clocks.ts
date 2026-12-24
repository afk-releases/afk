/**
 * Every background clock the server starts (AFK-1102), as `clock.ts`'s
 * specs: `instrumentation.ts` starts each once this server leads. A new
 * clock is a spec exported beside its tick and one line here.
 *
 * Each is loaded on its own, so one module failing to load never stops the
 * others, and boot says loudly which didn't start: a clock that never started
 * is otherwise silent until what it watches is missed (AFK-1451's ask).
 */
import { clockStarted, runsHere, startClock, type ClockSpec } from "./clock";
import { log } from "./log";

export const CLOCKS: ReadonlyArray<{ from: string; load: () => Promise<ClockSpec> }> = [
  { from: "surface-sweep", load: async () => (await import("./surface-sweep")).surfaceClock },
  { from: "await-sweep", load: async () => (await import("./await-sweep")).awaitClock },
  { from: "work-review-sweep", load: async () => (await import("./work-review-sweep")).workReviewClock },
  { from: "epic-claim-sweep", load: async () => (await import("./epic-claim-sweep")).epicClaimClock },
  { from: "delivery-lead-sweep", load: async () => (await import("./delivery-lead-sweep")).deliveryLeadClock },
  { from: "architect-sweep", load: async () => (await import("./architect-sweep")).architectClock },
  { from: "release-review-sweep", load: async () => (await import("./release-review-sweep")).releaseReviewClock },
  { from: "range-review-sweep", load: async () => (await import("./range-review-sweep")).rangeReviewClock },
  { from: "runner-calls-sweep", load: async () => (await import("./runner-calls-sweep")).runnerCallsClock },
  { from: "kick-off", load: async () => (await import("./kick-off")).kickOffClock },
  { from: "park-sweep", load: async () => (await import("./park-sweep")).parkClock },
  { from: "pass-schedule-sweep", load: async () => (await import("./pass-schedule-sweep")).passScheduleClock },
  { from: "place-next", load: async () => (await import("./place-next")).placeNextClock },
  { from: "by-eye-sweep", load: async () => (await import("./by-eye-sweep")).byEyeSweepClock },
  { from: "landings-sweep", load: async () => (await import("./landings-sweep")).landingsSweepClock },
  { from: "transcript-review-sweep", load: async () => (await import("./transcript-review-sweep")).transcriptReviewClock },
  { from: "ops-reference-sweep", load: async () => (await import("./ops-reference-sweep")).opsReferenceClock },
  { from: "vuln-monitor-sweep", load: async () => (await import("./vuln-monitor-sweep")).vulnMonitorClock },
  { from: "alert-poll-sweep", load: async () => (await import("./alert-poll-sweep")).alertPollClock },
  { from: "ops-wake-sweep", load: async () => (await import("./ops-wake-sweep")).opsWakeClock },
  { from: "promote-sweep", load: async () => (await import("./promote-sweep")).promoteClock },
  { from: "lost-tells-sweep", load: async () => (await import("./lost-tells-sweep")).lostTellsClock },
  { from: "role-words", load: async () => (await import("./role-words")).roleWordsClock },
  { from: "ceiling-notify-sweep", load: async () => (await import("./ceiling-notify-sweep")).ceilingNotifyClock },
  { from: "openbao-watch", load: async () => (await import("./openbao-watch")).openBaoWatchClock },
  { from: "cells/start-watch", load: async () => (await import("./cells/start-watch")).cellStartWatchClock },
  { from: "openbao-boot", load: async () => (await import("./openbao-boot")).sessionSecretsClock },
  { from: "environments/own", load: async () => (await import("./environments/own")).ownEnvironmentsClock },
  { from: "environments/copies", load: async () => (await import("./environments/copies")).copiesClock },
  { from: "environments/copies", load: async () => (await import("./environments/copies")).followClock },
  { from: "environments/full-copies", load: async () => (await import("./environments/full-copies")).fullCopiesClock },
  { from: "environments/copy-moves", load: async () => (await import("./environments/copy-moves")).copyMovesClock },
  { from: "environments/stuck-sweep", load: async () => (await import("./environments/stuck-sweep")).stuckEnvironmentsClock },
  { from: "environments/left-copies-sweep", load: async () => (await import("./environments/left-copies-sweep")).leftCopiesClock },
  { from: "environments/held-images-sweep", load: async () => (await import("./environments/held-images-sweep")).heldImagesClock },
  { from: "afk-tools/throwaway", load: async () => (await import("./afk-tools/throwaway")).throwawaySweepClock },
  { from: "journey-record", load: async () => (await import("./journey-record")).journeyRecordingsClock },
  { from: "journey-replay-sweep", load: async () => (await import("./journey-replay-sweep")).replaysClock },
  { from: "still-take", load: async () => (await import("./still-take")).stillsClock },
  { from: "artefact-redrafts", load: async () => (await import("./artefact-redrafts")).artefactCheckClock },
  { from: "amendment-retry-sweep", load: async () => (await import("./amendment-retry-sweep")).amendmentRetryClock },
  { from: "origin-answers-sweep", load: async () => (await import("./origin-answers-sweep")).originAnswersClock },
  { from: "held-delivery", load: async () => (await import("./held-delivery")).heldMessagesClock },
  { from: "ask-check-sweep", load: async () => (await import("./ask-check-sweep")).askCheckClock },
  { from: "design-pdf-backfill", load: async () => (await import("./design-pdf-backfill")).designPdfBackfillClock },
  { from: "todo-filing-backfill", load: async () => (await import("./todo-filing-backfill")).todoFilingBackfillClock },
  { from: "connections/same-installation", load: async () => (await import("./connections/same-installation")).sameInstallationsClock },
  { from: "clip-retention-sweep", load: async () => (await import("./clip-retention-sweep")).clipRetentionClock },
  { from: "teams", load: async () => (await import("./teams")).teamsMadeClock },
  { from: "requests/stall-check", load: async () => (await import("./requests/stall-check")).teamStallClock },
  { from: "requests/tidy-wake", load: async () => (await import("./requests/tidy-wake")).tidyClock },
  { from: "browser-errors-sweep", load: async () => (await import("./browser-errors-sweep")).browserErrorsClock },
  { from: "gateway/sweep", load: async () => (await import("./gateway/sweep")).gatewayLogClock },
  { from: "gateway/sweep", load: async () => (await import("./gateway/sweep")).egressClock },
  { from: "spend-meter", load: async () => (await import("./spend-meter")).spendMeterClock },
  { from: "siem-export", load: async () => (await import("./siem-export")).siemExportClock },
  { from: "retention", load: async () => (await import("./retention")).recordRetentionClock },
  { from: "session-scratch", load: async () => (await import("./session-scratch")).sessionScratchClock },
  { from: "mac-service/coordinator", load: async () => (await import("./mac-service/coordinator")).macServiceClock },
  { from: "lander-sweep", load: async () => (await import("./lander-sweep")).landerClock },
  { from: "pull-requests/watch", load: async () => (await import("./pull-requests/watch")).pullRequestsClock },
  { from: "git-of-record-sweep", load: async () => (await import("./git-of-record-sweep")).gitOfRecordClock },
  { from: "cells/registry-disk", load: async () => (await import("./cells/registry-disk")).hubZotDiskClock },
  { from: "hub-pg-disk", load: async () => (await import("./hub-pg-disk")).hubPgDiskClock },
  { from: "node-disk", load: async () => (await import("./node-disk")).nodeDiskClock },
  { from: "home-disk", load: async () => (await import("./home-disk")).homeDiskClock },
  { from: "hub-backups", load: async () => (await import("./hub-backups")).hubBackupsClock },
  { from: "event-compaction", load: async () => (await import("./event-compaction")).eventCompactionClock },
  { from: "activity", load: async () => (await import("./activity")).doneCardsClock },
  { from: "resource-sweep", load: async () => (await import("./resource-sweep")).resourceRollupClock },
  { from: "environments/hub", load: async () => (await import("./environments/hub")).hubEnvironmentsClock },
  { from: "release-proof", load: async () => (await import("./release-proof")).releaseProofClock() },
  { from: "soak-build", load: async () => (await import("./soak-build")).soakBuildClock() },
  { from: "soak-setup", load: async () => (await import("./soak-setup")).soakSetupClock() },
  { from: "environment-report", load: async () => (await import("./environment-report")).doorReportClock },
  { from: "cells/release", load: async () => (await import("./cells/release")).releaseTrainClock },
  { from: "cells/toolchains-clock", load: async () => (await import("./cells/toolchains-clock")).cellToolchainsClock },
  { from: "shell-pods/sweep", load: async () => (await import("./shell-pods/sweep")).shellPodClock },
  { from: "ready-sweep", load: async () => (await import("./ready-sweep")).readyClock },
  { from: "inbox-push", load: async () => (await import("./inbox-push")).inboxPushClock },
  { from: "route-check-sweep", load: async () => (await import("./route-check-sweep")).routeCheckClock },
  { from: "a11y-check", load: async () => (await import("./a11y-check")).a11yCheckClock },
  { from: "board-size", load: async () => (await import("./board-size")).boardSizeClock },
  { from: "browser-check", load: async () => (await import("./browser-check")).browserCheckClock },
  { from: "starter-wave", load: async () => (await import("./starter-wave")).starterWaveClock },
  { from: "landing-speed", load: async () => (await import("./landing-speed")).landingSpeedClock },
  { from: "metrics-fill", load: async () => (await import("./metrics-fill")).metricsFillClock },
  { from: "stall-check", load: async () => (await import("./stall-check")).stallCheckClock },
  { from: "held-wake-check", load: async () => (await import("./held-wake-check")).heldWakeCheckClock },
  { from: "probes", load: async () => (await import("./probes")).probeClock },
  { from: "mirror-sweep", load: async () => (await import("./mirror-sweep")).mirrorClock },
  { from: "contract-sweep", load: async () => (await import("./contract-sweep")).contractClock },
  { from: "issue-sweep", load: async () => (await import("./issue-sweep")).issueClock },
  { from: "code-health/main-sweep", load: async () => (await import("./code-health/main-sweep")).mainCodeHealthClock },
  // Last, so the jitter each clock before it draws stays as it was (AFK-2342's spacing test reads them in order).
  { from: "hand-on-sweep", load: async () => (await import("./hand-on-sweep")).handOnClock },
  // After it for the same reason (AFK-11121).
  { from: "role-holds", load: async () => (await import("./role-holds")).roleHoldsClock },
  // After it for the same reason (AFK-11878).
  { from: "delivery/release-check-sweep", load: async () => (await import("./delivery/release-check-sweep")).releaseCheckClock },
  // After it for the same reason (AFK-12149).
  { from: "role-start-watch", load: async () => (await import("./role-start-watch")).roleStartWatchClock },
  // After it for the same reason (AFK-12488).
  { from: "stretch-costs", load: async () => (await import("./stretch-costs")).stretchCostsClock },
  // After it for the same reason (AFK-12591).
  { from: "credential-changes-sweep", load: async () => (await import("./credential-changes-sweep")).credentialChangesClock },
  // After it for the same reason (AFK-12491).
  { from: "room-reading", load: async () => (await import("./room-reading")).roomClock },
  // After it for the same reason (AFK-14304).
  { from: "guests", load: async () => (await import("./guests")).pendingGuestsClock },
  // After it for the same reason (AFK-15076).
  { from: "dial-out/identity", load: async () => (await import("./dial-out/identity")).forgottenClock },
];

/** Start every clock this kind of server runs; returns the names of any that should have started and didn't. */
export async function startClocks(): Promise<string[]> {
  const missed: string[] = [];
  for (const { from, load } of CLOCKS) {
    let spec: ClockSpec;
    try {
      spec = await load();
    } catch (e) {
      log.error("clocks", `✗ the clock in ${from} did not load, so it is not running`, e);
      missed.push(from);
      continue;
    }
    if (!runsHere(spec)) continue;
    try {
      startClock(spec);
    } catch (e) {
      log.error("clocks", `✗ the ${spec.name} did not start`, e);
    }
    if (!clockStarted(spec.name)) missed.push(spec.name);
  }
  if (missed.length > 0) log.error("clocks", `✗ ${missed.length} clock(s) are not running: ${missed.join(", ")}`);
  return missed;
}
