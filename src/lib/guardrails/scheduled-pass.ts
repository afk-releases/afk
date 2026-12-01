import type { ScheduledPassKind } from "../domain/sessions";
import { platformText, type PlatformText } from "../platform-text";

/**
 * Whether a session is a scheduled pass (AFK-747, AFK-1906), and so goes
 * without the tools that hand work to a subagent (`scheduledPassGuarded`,
 * `approval.ts`). Kept beside the wakes it matches (AFK-2214): the match is
 * by prefix, so a change to one of these texts changes which sessions are
 * guarded, and `.afk/guardrails.yaml` holds this file. `wakes.ts` registers
 * them beside every other wake, so `isPlatformPrompt` still knows them.
 */

/**
 * The task the pass schedule wakes the architecture and UX passes with,
 * unattended (AFK-1906), before `wakePrompt` adds the unattended clause:
 * the skill, as `PASS_TASK` names it, and that this pass runs on the
 * schedule — which is what the skill reads to take its unattended branch,
 * walking what changed since the pass's last stamp, and for the UX pass the
 * surfaces its rotation has due too (AFK-7266) — and that its stamp ends it.
 */
export const SCHEDULED_PASS_TASK: Record<ScheduledPassKind, PlatformText> = {
  architecture:
    platformText("Use the afk:improve-codebase-architecture skill to run a codebase pass on this product. This pass runs on the product's schedule: walk only what changed since its last stamp, and stamp it with record_architecture_pass as your last act, whatever it found."),
  ux:
    platformText("Use the afk:improve-ux skill to run a UX pass on this product. This pass runs on the product's schedule: walk what changed since its last stamp and the surfaces its rotation has due, and stamp it with record_ux_pass as your last act, whatever it found."),
};

/**
 * The tasks a demo's preparation started these passes with, before AFK-1906
 * took the passes off the deck: a session one of them started is still
 * guarded when an answer revives it, so they are matched too.
 */
const RETIRED_DEMO_PASS_TASKS: readonly string[] = [
  "Use the afk:improve-codebase-architecture skill to run an architecture pass on this product. This pass runs with the demo: the next deck's preparation waits for it, so stamp it with record_architecture_pass as your last act, whatever it found.",
  "Use the afk:improve-ux skill to run a UX pass on this product. This pass runs with the demo: the next deck's preparation waits for it, so stamp it with record_ux_pass as your last act, whatever it found.",
];

/**
 * Scheduled tasks a pass may have been started with before a change to its
 * text: a pass one started is still that pass, and still guarded, when an
 * answer revives it after the install. The architecture pass's before
 * AFK-2424 renamed it the codebase pass; the UX pass's before AFK-7266 added
 * the rotation.
 */
const RETIRED_SCHEDULED_PASS_TASKS: readonly [ScheduledPassKind, string][] = [
  ["architecture", "Use the afk:improve-codebase-architecture skill to run an architecture pass on this product. This pass runs on the product's schedule: walk only what changed since its last stamp, and stamp it with record_architecture_pass as your last act, whatever it found."],
  ["ux", "Use the afk:improve-ux skill to run a UX pass on this product. This pass runs on the product's schedule: walk only what changed since its last stamp, and stamp it with record_ux_pass as your last act, whatever it found."],
];

/**
 * Which scheduled pass a session's first prompt wakes (AFK-747, AFK-1906),
 * or null where it is none — the one durable mark a scheduled pass carries
 * from its first spawn to every revive its answers bring. Read by prefix:
 * `wakePrompt` adds the unattended clause after the task.
 */
export function scheduledPassOf(text: string | undefined): ScheduledPassKind | null {
  if (!text) return null;
  for (const [pass, task] of Object.entries(SCHEDULED_PASS_TASK) as [ScheduledPassKind, PlatformText][]) {
    if (text.startsWith(task)) return pass;
  }
  for (const [pass, task] of RETIRED_SCHEDULED_PASS_TASKS) {
    if (text.startsWith(task)) return pass;
  }
  return null;
}

/** Whether a session's first prompt is a scheduled pass's wake, or a demo pass's from before AFK-1906. */
export function isScheduledPassPrompt(text: string | undefined): boolean {
  return scheduledPassOf(text) !== null || (!!text && RETIRED_DEMO_PASS_TASKS.some((task) => text.startsWith(task)));
}
