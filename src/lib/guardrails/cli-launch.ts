/**
 * What afk sets on every Claude Code a session runs, whatever its account,
 * and the models its first-party aliases resolve to (AFK-15171). A leaf, so
 * the launches (`account-token.ts`, `session-launch.ts`, `cells/pod-boot.ts`,
 * `gateway/launch.ts`) and the settings (`approval.ts`) read one copy.
 */

/**
 * What every session's CLI is spawned with whatever its account, on a host
 * (`sessionLaunch`) and in a cell pod (`podLaunch`). `CLAUDE_CODE_ENTRYPOINT`
 * says the host is VS Code, as session-launch.ts says why. From Claude Code
 * 2.1.332, `CLAUDE_CODE_FIZZY_GROVE` has the CLI itself say "Nothing refused
 * it; re-run it if still needed" of a tool call an `interrupt` cancelled,
 * beside afk's own correction in phantom-cancel.ts.
 * `CLAUDE_CODE_FORK_SUBAGENT=0` keeps fork subagents off, as they were
 * before 2.1.302 turned them on for an SDK or VS Code host.
 */
export const CLI_HOST_ENV = { CLAUDE_CODE_ENTRYPOINT: "claude-vscode", CLAUDE_CODE_FIZZY_GROVE: "1", CLAUDE_CODE_FORK_SUBAGENT: "0" } as const;

/**
 * Where a first-party account's aliases resolve: to the models afk ran
 * before Claude Code 2.1.354 moved `opus` and `sonnet` to the 5.6 models and
 * 2.1.321 moved `fable` to Fable 5.2. A subscription or API key maps no
 * model, so without these an alias is the CLI's own default. Moving to the
 * newer models is AFK-15175's call. `sessionSettings` keeps each of these
 * compacting at its whole window.
 */
export const FIRST_PARTY_PINS = {
  ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
  ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-1",
} as const;

/** A model ID without its context-window tag: `claude-fable-5-1[1m]` is `claude-fable-5-1`. */
export const withoutTag = (model: string) => model.replace(/\[[^\]]*\]$/, "");
