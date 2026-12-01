<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Measuring what a session's first call holds" (c1468ed7-d5e8-47ff-bbbd-a2f8c786f4d2); change it there. -->

# Measuring what a session's first call holds

A session's first call is everything the CLI sends before the model's first answer. It holds:
- Claude Code's built-in tool schemas and preset system prompt;
- afk's briefing, the `systemPrompt.append` that `session-specs.ts` builds;
- the reminders the CLI adds: the deferred tool names, the agent types, the skill listing, the environment and the date;
- MEMORY.md, as the `instructions` attachment;
- the first `user_input`.

## The total, exact

The first `sdk` event of type `assistant` with no `parent_tool_use_id` gives the total. Add its `usage.input_tokens`, `cache_creation_input_tokens` and `cache_read_input_tokens`. Read it with `query_history` by `session_id`, never by payload text. The cache read on a first call is the prefix shared with an earlier session (the base, where nothing before it differs). Everything after the first line that differs between sessions is written afresh.

## The texts, as the CLI sent them

A session's own CLI transcript is `~/.claude/projects/<cwd with / as ->/<cli id>.jsonl` in its home. Its first lines are `attachment` records:
- `prompt_snapshot`: `systemPrompt`, a list of blocks. The last block is afk's briefing.
- `instructions`: MEMORY.md.
- `deferred_tools_delta`, `agent_listing_delta`, `skill_listing` and `environment`.

Each `rendered` field is the text as sent. A session can read only its own transcript, since another session's is in that session's pod. A Do's product context is the same `assembleProductContext` that a Verify's and a role's briefing carry, except that a Verify's leaves out the counts that move (`counts: false`, AFK-8821). Another seat's own lines render with its builder in `preambles.ts` through `node_modules/.bin/tsx` in a clone.

## Real token counts without an API key

The Do pod's CLI isn't signed in. `claude -p "/context"` runs there, but it estimates at about 3 characters a token for any text, so it can't split parts. Count instead with the session's own calls:
1. Print one text alone with `cat` in a turn of its own, under about 28 KB, since a bigger result is saved to a file.
2. Read the session's next first-call input from `session_events`. The rise is the text's real count, give or take about 50 tokens for the call around it.
3. Check that the parts add up to a real round's total.

Text density varies. Prose runs about 0.42 tokens a character, path lists about 0.56 and UUID lists about 0.6. So a single characters-to-tokens ratio misplaces several thousand tokens on a briefing like afk's.

AFK-8808's record, attached to it, applies this method to a change Verify on 21 Nov 2026.
