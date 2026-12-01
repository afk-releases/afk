import type { PreparedStaging, StagingAt } from "./domain/releases";

/** Where the staging delivery has got to, in one sentence. */
const AT: Record<StagingAt, (target: string) => string> = {
  waiting: (t) => `afk wakes the ops manager for it once nothing else holds ${t}.`,
  woken: () => "The ops manager has been woken to deliver it.",
  evaluating: () => "The ops manager is evaluating that delivery.",
  delivering: (t) => `${t} is installing it now.`,
  delivered: (t) => `${t} has it, so this line clears once the hub's gates are read again.`,
  failed: (t) => `That delivery to ${t} failed: Deployments shows why, and the ops manager's next prepare wakes it again.`,
  refused: (t) => `The gate refused that delivery to ${t}: Deployments shows why, and the ops manager's next prepare wakes it again.`,
  declined: (t) => `A person declined that delivery to ${t} in the Inbox: the ops manager's next prepare wakes it again.`,
  interrupted: (t) => `afk restarted while ${t} was installing it: the ops manager's next prepare wakes it again.`,
};

/** The same, where afk prepared the release and delivers the staging step itself (AFK-9441). */
const BY_AFK: Record<StagingAt, (target: string) => string> = {
  waiting: (t) => `afk delivers it once nothing else holds ${t}.`,
  woken: (t) => `afk delivers it once nothing else holds ${t}.`,
  evaluating: () => "afk is evaluating that delivery.",
  delivering: AT.delivering,
  delivered: AT.delivered,
  failed: (t) => `That delivery to ${t} failed: Deployments shows why. afk tries it again, and wakes the ops manager after the third try.`,
  refused: (t) => `The gate refused that delivery to ${t}: Deployments shows why. afk tries it again, and wakes the ops manager after the third try.`,
  declined: (t) => `A person declined that delivery to ${t} in the Inbox: the next build afk prepares goes to ${t} again.`,
  interrupted: (t) => `afk restarted while ${t} was installing it: afk tries it again, and wakes the ops manager after the third try.`,
};

/**
 * What a prepared release's chain step waits on, which no override lifts
 * (AFK-6850): staging takes the release first, the ops manager delivers it,
 * and where that delivery has got to. Install now's pop-out shows it in the
 * button's place, and the 409 of a press from elsewhere says the same.
 */
export function stagingStepLine(s: PreparedStaging): string {
  const who = s.byAfk ? "afk" : "the ops manager";
  return `Staging takes this release first: ${who} delivers ${s.target} at ${s.commit.slice(0, 7)}, and Install now comes back once ${s.target} has it. ${(s.byAfk ? BY_AFK : AT)[s.at](s.target)}`;
}
