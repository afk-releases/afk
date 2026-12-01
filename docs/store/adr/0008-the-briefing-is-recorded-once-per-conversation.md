<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0008 The briefing is recorded once per conversation" (dfbce998-9fe0-45b6-a710-82c0dd7b6e88); change it there. -->

# 0008 The briefing is recorded once per conversation

Status: accepted

Every session is started with `systemPrompt: { type: "preset", preset:
"claude_code", append: <the briefing>, snapshot: true }`. The `snapshot` flag
is the decision: the CLI renders the prompt once, at the conversation's first
launch, records it, and sends that recording verbatim for every later request
and every `resume()` — until a compaction re-renders it.

Passing an `append` used to opt out of that recording by default, which is
what afk did until AFK-114. As of SDK 0.3.273 the default is the other way
round — recording is what the CLI does unasked — and afk states the flag
anyway (AFK-194): what it governs is this decision rather than a detail, and a
default that has flipped once under the call site can flip back. The briefing
is rebuilt by the spec factory on every start,
so a revived session handed the CLI a *different* system prompt than the one
its transcript was written under: a newer CLI's own dynamic sections, a
briefing whose todo counts or doc list had moved, a preamble edited in the
meantime. Changing the prefix mid-conversation invalidates the prompt cache and,
with extended thinking, discards the reasoning already behind it.

**The consequence, stated plainly: a fact added to `preambles.ts` reaches new
conversations, not live ones.** A session revived a week later still reads the
todo body, the doc list and the protocol text it was born with.

That is safe because of what the briefing is. It is boot context, not live
state — every fact in it that can move has a harness tool that answers current
(`read_todo`, `list_docs`, `list_todos`), and a revived session is resuming
into a transcript that already describes the older world, so the frozen
briefing agrees with the conversation above it rather than silently
contradicting it.

## Considered options

- **Leave it rendering fresh.** A revived session picks up the current todo
  body and the current protocol without being told to look. Rejected: it buys
  freshness nobody reads from the prompt, and pays for it in a re-cache and
  lost reasoning every time anything under a live session shifts.
- **Move the volatile facts out of the append** — todo body and product counts
  fetched by tool rather than interpolated — so nothing in the prompt can go
  stale. This is the honest fix if the staleness ever bites, and it is a
  rewrite of the preambles' whole shape. Not paid for a cost nobody has felt.
- **Re-state what moved as the first message on revive.** More machinery,
  duplicating what `read_todo` already answers.

## Consequences

- This is the mirror image of
  [0006 A session's model is resolved from its job](0006-a-sessions-model-is-resolved-from-its-job-not-recorded-on-the-session.md),
  and deliberately so. The model is a *preference*, so a revived session should
  come back on the current one; the briefing is *context the conversation was
  written under*, so a revived session should come back on the one it had. Two
  opposite answers to "what does a resume pick up?", cut by which kind of thing
  is being carried.
- Nothing else in the query options is frozen. The cwd, the MCP servers, the
  skill allowlist and the session name are all rebuilt by the spec on revive
  and all still apply — only the prompt text is recorded.
- Recording rolled out account by account, and is absent on Bedrock / Vertex /
  Foundry; where it is off the flag is accepted and does nothing. It was
  inert here for a while: measured at `a8e0d1e`, a real session spawned and
  replied with the flag set and its CLI transcript carried no recorded-prompt
  entry, so the behaviour above was what afk had asked for rather than what it
  was getting.

  **It is live now.** Re-measured at `176702f` on CLI 2.1.273 (AFK-194): a real
  session against a dev server wrote a `prompt_snapshot` attachment into its
  CLI transcript on the first request, carrying afk's briefing — the product
  preamble and the product's own ask — in 12 parts and 16147 characters, and
  no later turn wrote another. So the freezing this ADR describes is what a
  session on this account actually gets, and the consequence stated plainly
  above is now load-bearing rather than aspirational.
