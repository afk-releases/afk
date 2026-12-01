/**
 * When a clock's first tick runs after boot (AFK-726): somewhere in the first
 * `BOOT_JITTER_MS`, at random, unless its spec says otherwise (`clock.ts`). A
 * dozen sweeps used to tick at once as the server came up, each a burst of
 * reads on a ten-connection pool, at the moment the restart's runners say
 * hello and its tabs reconnect. Spread out, no two land together, and none
 * holds `register()` — which the server awaits before it takes a request —
 * for its own first look.
 */
export const BOOT_JITTER_MS = 5_000;
