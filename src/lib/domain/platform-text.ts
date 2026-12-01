declare const PLATFORM: unique symbol;

/**
 * Words the platform says to a session as a turn of its own (AFK-1635): a
 * wake's task, or a platform message to a live session. `sendPlatformMessage`
 * and `wakeRole` take nothing else, and only `wakes.ts`, `preambles.ts` and
 * the guardrail files whose texts stay beside what reads them
 * (`guardrails/hold.ts`, `guardrails/scheduled-pass.ts`) mint one — `wakes.test.ts`
 * scans for it — so a platform turn written anywhere else fails the
 * typecheck, and every one is where the prose corpus reads it.
 *
 * In the model (AFK-8887), so `findings.ts`, which the store loads, names it
 * without reaching above itself; `platform-text.ts` mints it.
 */
export type PlatformText = string & { readonly [PLATFORM]: true };
