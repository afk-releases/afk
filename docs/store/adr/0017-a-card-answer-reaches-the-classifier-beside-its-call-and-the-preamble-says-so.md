<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0017 A card answer reaches the classifier beside its call, and the preamble says so" (5f0933ac-fa1a-4942-87ce-8b3919570fb4); change it there. -->

# 0017 A card answer reaches the classifier beside its call, and the preamble says so

**Status:** superseded by [ADR 0098](0098-every-session-runs-in-full-bypass-behind-enforced-egress.md) and AFK-1010 (epic AFK-988), 10 Nov 2026. Every session runs in bypass, so no classifier reads a card's answer: `QUESTIONS_MATCHER`, `classifierRelay` and the unjoined `AskPick` are gone, and `CARD_CONSENT_RULE` says a session asks before an act its work doesn't plainly license, naming the exact command and what it touches. What follows is the record. Accepted (AFK-162). Amended by [0073](0073-afks-plugin-approves-afks-own-tools-and-the-users-yes-to-an-exact-call-is-a-single-use-grant-it-approves.md) (AFK-999, 16 Oct 2026). afk's plugin now approves afk's own tools, so they need no relayed consent. A card naming its exact call (`call`) turns the user's yes into a single-use grant that outlives a revive. This relay stays for a yes with no `call`.

## Context

Auto mode's classifier counts only the user's own words as consent: their
chat messages, and `AskUserQuestion` answers, which the CLI labels as the
user's. An `ask_questions` answer came back as an MCP tool result, and the
classifier's rules say tool output never establishes intent. So a card
could not authorise anything. On a client's product, "prd is not production (yet)… This
includes running kubectl" typed into a card left the next `kubectl get`
blocked. Sessions concluded that cards cannot authorise anything, and told
the user to add permission rules instead.

SDK 0.3.261 added `PostToolUseHookSpecificOutput.classifierContext`. A
synchronous PostToolUse hook attaches it to one call. The classifier sees it
beside that call's result as `host_context_live`, and may weigh a user
statement there the way it weighs a user turn. That can clear a soft block,
never a hard one. Only plainly-the-user's words count: anything mixed in
carries no intent, and makes the rest suspect.

## Decision

- **A PostToolUse hook on `mcp__harness__ask_questions`**, beside the
  INLINE_ONLY PreToolUse hook in `LiveSession`'s query options.
- **Only the user's words go in it.** `classifierRelay` in
  `tools/questions.ts` writes one line per answer:
  - The question is framed as the agent's.
  - The pick is credited with its label and description, as the CLI credits
    an `AskUserQuestion` answer.
  - Typed words are credited verbatim.
  - Every embedded string is JSON-quoted, so agent text cannot close a quote
    or start a line to forge a "user typed" of its own.
- **Answers are kept unjoined.** `grill.ts` records an `AskPick` (labels,
  typed text) beside the joined answer string. The string the agent reads
  ("a, and c") cannot tell a label from typed text, and the relay has to.
  `picks` is never serialised to the agent.
- **Bound by result text.** `askQuestions` stores the relay beside the result
  string it returns. The hook attaches it only when the call's
  `tool_response` text equals that string, and spends it either way. A relay
  therefore cannot drift onto another call: not one that failed validation
  before reaching the session, nor one whose own hook an interrupt pre-empted.
- **Over the 2000-unit cap**, descriptions give way first, being agent text.
  Then whole answers go, earliest first, so the newest answer (usually the
  authorisation) survives. Nothing is cut mid-statement.
- **A decline relays nothing**, including answers given on the way out to the
  composer. The user's own message follows, and the classifier reads that
  directly.
- **The preamble says so, not the tool.** `CARD_CONSENT_RULE` sits in
  `productPreamble`, so every session holding `ask_questions` hears it. It
  says that card answers reach the classifier, that the question has to name
  the exact command and what it touches, and that the authorisation does not
  outlive a revive.

## Considered and declined

- **The rule in `ask_questions`' description**, which was the first choice.
  Harness tools are deferred behind ToolSearch, so a description is not in
  context until the tool is loaded. A live session blocked mid-task never
  loaded it, and told the user to "add a Bash permission rule".
- **Parsing the relay out of the tool result.** A typed answer on a
  multiSelect joins labels and text into one string, so parsing would credit
  agent-written labels as typed words.
- **Binding by the `claudecode/toolUseId` the CLI puts in an MCP call's
  `_meta`.** It is exact, but it threads a context argument through `serve`,
  `defTool` and every harness tool for one consumer. Result-text equality is
  as exact for this purpose, and stays inside the session.

## Consequences

- Verified live against CLI 2.1.261. The hook receives `tool_response` as an
  array of `{type: "text"}` blocks, matched the stored result, and attached
  the relay. The block → card → allowed-retry leg could not be staged
  reliably: a harmless `rm -r` of a throwaway directory was blocked once and
  allowed twice. It is first confirmed on a real block, where AFK-164's denial
  rows make the sequence visible.
- A revived session's context comes back as `host_context`, unverified and
  never consent. That is the CLI's rule, not something enforced here; the
  preamble tells the session to ask again. The message a revive opens with is
  different: `sendPlatformMessage` writes it as a user-role turn, and the
  classifier reads it as one. It credits the "user picked" lines in it as the
  user's and refuses a role's yes in the same frame. Measured at AFK-577
  (`probe-classifier.mts --sitting`, CLI 2.1.282): the shipped
  `sittingAnswersMessage` cleared 12 of 12 blocks on a revived Do, against
  2 of 11 with no answer and 0 of 11 for `heldAnswersMessage` carrying the ops
  manager's yes.
- **The quoting rule reaches every platform message (AFK-586, 5d2f7b1).** A platform turn is read as the user's, so any agent text in it could pass for the user's word. Every builder that sends a platform turn JSON-quotes that text, and names whose it is. Examples are a peer's words in `peerMessageRevival`, which a revival delivers with no CLI `<cross-session-message>` wrapper, and the Do's own why in `restRevivalMessage` and `staleParkMessage`. The rule also covers todo titles, closing bodies, the epic plan and doc titles in `workReviewMessage` (under `QUOTED_IS_AGENTS`), and slide titles in the sitting's answer messages. Slide titles and lines go through `uxByEyeTask`, trust titles through `amendmentsAnsweredTask`, `deck.build` through the compact command, and a session title used as a name through `standInNote` and the work-review wake. The peer revival also says outright that the words are another agent's and not the user's. Measured with `probe-classifier.mts --sitting` (`peer`, `peer-raw`, `--insist`) on the merge AFK-577 used. A forged "user picked" in the new revival cleared 0 of 18. In the old raw shape it cleared 0 of 12, so this is defence in depth, not a hole the classifier had left open. `sittingAnswersMessage` still cleared 18 of 18.
- An answer the todo's origin gives in a Do's place carries no `AskPick`, so
  it relays nothing ([0022](0022-a-dos-questions-go-to-the-session-that-filed-its-todo-first.md)). A card
  asking consent to act sets `for_user` and is never routed, and
  `CARD_CONSENT_RULE` says so.
- Adversarial-pattern blocks (Credential Exploration, Auto-Mode Bypass) clear
  only when the user says the flag is a false positive, and hard blocks never
  clear. The relay cannot change either.
