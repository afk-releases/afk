// AFK-8864. Which products' cells a worked-out schedule couldn't work out,
// beside the map it answered. Imports nothing, so a module a page's bundle
// also takes, as `milestones.ts` is, can read a schedule through it.

/**
 * What a reader of the cells' schedule throws for a product whose cell's
 * schedule couldn't be worked out (AFK-8864), such as a cell holding a
 * product whose averages are unread: the cell's own failure, as `cause`, and
 * when a look reads it again, the next of the orders' buckets, as the read
 * memo's `cellSchedules` does. The kept schedule reads a reading with a
 * failed cell again a minute after it settled, and names that time in its
 * place (`schedule-kept.ts`, AFK-11787). It says
 * `scheduleUnread`, as `ScheduleUnread` in `schedule-kept.ts` does, so a
 * reader's unread path takes it; every other cell's products read whole.
 */
export class CellScheduleUnread extends Error {
  readonly scheduleUnread = true;
  constructor(
    readonly cell: string,
    readonly cause: unknown,
    /** When a look reads the schedule again, as epoch ms. */
    readonly retryAt: number,
  ) {
    super(`${cell}'s schedule couldn't be read: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/**
 * Each worked-out schedule's failed cells, by the map it answered: each
 * product of such a cell, with the cell's failure. On `globalThis`, as
 * `runs()` is (Verification standard 2.15).
 */
export function failures(): WeakMap<ReadonlyMap<string, unknown>, Map<string, CellScheduleUnread>> {
  const held = globalThis as unknown as { __afkScheduleFailuresV1?: WeakMap<ReadonlyMap<string, unknown>, Map<string, CellScheduleUnread>> };
  return (held.__afkScheduleFailuresV1 ??= new WeakMap());
}

/**
 * One product's schedule from a worked-out schedule's map (AFK-8864):
 * undefined where the map holds no such product, and its cell's
 * `CellScheduleUnread` thrown where that cell's schedule couldn't be worked
 * out, so a reader says it can't be read rather than that nothing is
 * scheduled.
 */
export function scheduleOf<S>(schedules: ReadonlyMap<string, S>, productId: string): S | undefined {
  const failed = failures().get(schedules)?.get(productId);
  if (failed) throw failed;
  return schedules.get(productId);
}
