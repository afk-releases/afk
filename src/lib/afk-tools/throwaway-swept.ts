import type { ToolCall } from "../domain/declared-tools";

/**
 * What an apply of terraform-throwaway reads of the sandbox's sweep
 * (AFK-3162), kept apart from the tool so the `throwaway_sweep` alert
 * source (AFK-4830) reads the same terms the gate refuses by.
 */

/** How recently the sweep must have run for an apply: twice its clock's interval and more. */
export const SWEPT_WITHIN_MS = 2 * 3600_000;

/** Whether a call is a sweep of `step`. */
export const isSweepOn = (c: ToolCall, step: string): boolean => c.step === step && c.args.action === "sweep";

/** Whether a call is a sweep of `step` that ended ok: the only kind an apply counts. */
export const isOkSweepOn = (c: ToolCall, step: string): boolean => isSweepOn(c, step) && c.state === "ok";

/** When a sweep counts as having run, as the gate reads it. */
export const sweepAt = (c: ToolCall): number => Date.parse(c.endedAt ?? c.startedAt);
