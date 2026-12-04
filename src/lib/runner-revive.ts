/**
 * The revive after a runner's death (AFK-2837), which tests shorten:
 * `firstMs`, its first try, once the dead session's pump has settled;
 * `retryMs`, its longest wait between tries; `forMs`, how long it waits for
 * a session to be able to start; and `quietMs`, how soon after its revive a
 * runner's second death is left as it is; and `moveHeldMs`, how far either
 * side of a death the cell's word of a move counts as its cause, which a
 * second death waits out before it is left (AFK-11809), and a runner stopped
 * by a signal before its first try revives it as a plain death (AFK-12911). Apart from
 * `session-revives.ts`, so the Inbox reads it without loading the revives
 * (AFK-8853).
 */
export const RUNNER_REVIVE = { firstMs: 5_000, retryMs: 60_000, forMs: 12 * 3_600_000, quietMs: 10 * 60_000, moveHeldMs: 2 * 60_000 };
