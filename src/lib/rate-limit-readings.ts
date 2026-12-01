import type { LimitReadingEntry } from "./store/limit-readings";

/**
 * The readings one `rate_limit_event` carries, a row per window it reports
 * (AFK-316, AFK-726). `unifiedWindows` is not in the SDK's own type yet, so
 * it is read off the message. A window without a reset or a utilisation is
 * no reading, and gives no row.
 */
export function rateLimitReadings(message: unknown, accountId: string, at: string): LimitReadingEntry[] {
  const windows = (
    message as {
      rate_limit_info?: { unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }> };
    }
  ).rate_limit_info?.unifiedWindows;
  return (["five_hour", "seven_day"] as const).flatMap((window) => {
    const reading = windows?.[window];
    if (reading?.resetsAt == null || reading.utilization == null) return [];
    return [{
      accountId,
      at,
      window,
      resetsAt: new Date(reading.resetsAt * 1000).toISOString(),
      utilization: reading.utilization,
    }];
  });
}
