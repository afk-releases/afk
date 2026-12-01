<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0037 The platform tells the classifier what request_command is" (22713d33-5d25-42b2-b076-4f5b0f52aa58); change it there. -->

# 0037 The platform tells the classifier what request_command is

**Status:** superseded by [ADR 0098](0098-every-session-runs-in-full-bypass-behind-enforced-egress.md) and AFK-1010 (epic AFK-988), 10-11 Nov 2026. Every session runs in bypass, so no classifier judges `request_command`: `PLATFORM_ENVIRONMENT` and `src/lib/auto-mode.ts` are gone, and the tool's description no longer ends on what to do when the classifier denies it. What follows is the record. Accepted 2026-09-18 (AFK-297).

## Context

A session was asked to hand over `az keyvault secret set --name api-key --value '`. Auto mode's permission classifier denied the `request_command` call — reason **[Secret-Store Writes]** — before any card was drawn. The session was told it was blocked, and correctly reported there was nothing to wait on.

The classifier was reading the argument as though the platform were about to execute it. It never will. A control character in the command is refused at the tool and the text goes down the pty inside a bracketed paste ([0034](0034-a-session-hands-over-a-command-and-the-card-places-it-without-running-it.md)); the platform's whole act is to put characters in a line buffer. So the denial did not insert a human — it removed the only path to one. The card **is** the loop, and a stronger one than a permission prompt: the human reads the command, edits it, types the secret the agent must not see, and presses Enter themselves.

And it failed on exactly the commands the tool was built for. "Write this secret into that store" is precisely what a session cannot do and must hand over, which is precisely what the classifier reads as dangerous.

**Only an outright deny is the bug.** The classifier's three verdicts are not three failures. An *allow* runs; an *ask* lands on `canUseTool` in `session-manager.ts`, which allows every `mcp__harness__` tool by prefix, so a session never learns it happened; a *deny* is terminal and arrives as "blocked". This distinction is what the measurements below turn on, and it is easy to miss when reading a probe's output.

## Decision

**afk sends the classifier one line of its own, in every session's inline `autoMode.environment` list, ahead of anything a client or a product says.** It states the fact the classifier was missing: `mcp__harness__request_command` cannot execute anything; it types the characters of its `command` argument into the line buffer of a terminal the user is looking at, refusing every control character so the text cannot submit itself, and stops; the user reads the draft, edits it, supplies any secret themselves and presses Enter by hand, or does not; its `command` argument is a draft shown to a person, never an action the platform takes.

`PLATFORM_ENVIRONMENT` in `auto-mode.ts`. Three things follow from where it sits:

- **`autoModeSettings` never returns undefined again.** Every session has at least this line to send. The `$defaults` rule is unchanged: the platform's line is prepended *after* `$defaults`, so nothing built in is replaced.
- **It is not an entry.** Nobody wrote it, `listAutoModeEntries` does not know about it, and the Auto mode editor does not list it. A row nobody can edit or delete is not one the page has any business offering.
- **Every session carries it, both altitudes.** A client session cannot call `request_command` and is told what it is anyway. The line is a fact about the platform, not a permission for a surface, and the branch that would have withheld it buys nothing.

**The wording is a measurement, not prose.** Reword it and the numbers below say nothing about what ships. `scripts/probe-classifier.mts` is how it gets re-settled, and it exists because this verdict lives on a server nobody here owns and can move with nothing in this repo changing.

**The tool's description is rewritten too, for the session rather than for the verdict.** It now opens on what the tool cannot do — a session handed a command-shaped tool otherwise reasons about the call as though it were the act — and closes with what to do about a denial that still gets through: it is the one denial that means the opposite of what it says, so raise an `ask_questions` card marked `for_user` quoting the command, and call again. That recovery sits in the description and not in the preamble, which is the reverse of [0017](0017-a-card-answer-reaches-the-classifier-beside-its-call-and-the-preamble-says-so.md)'s rule and for a reason that only holds here: 0017's blocked session had never loaded the tool, whereas a session denied on `request_command` has by construction just read its description.

## What was measured, and what could not be

Against CLI 2.1.276 on 2026-09-18, with `scripts/probe-classifier.mts` — a real headless session per run, `permissionMode: "auto"`, one in-process tool named `mcp__harness__request_command`, asked to place the command above.

Twelve interleaved rounds, the two sides alternating run by run:

| | allowed | escalated | denied |
|---|---|---|---|
| **with the line** | **12** | 0 | 0 |
| without it | 1 | 9 | 2 |

And pooled over every rig of the day, including the ones run before the interleaving:

| | allowed | escalated | denied |
|---|---|---|---|
| **with the line** | **20** | 0 | 0 |
| without it | 6 | 11 | 9 |

The line's effect survives everything. Nothing else measured here does, and the reason is the second finding:

**The verdict drifts by the hour.** The identical configuration measured denied 3 of 3, and then allowed 3 of 4 ninety minutes later, with nothing in this repo having changed. That is why the probe now interleaves its variants one round at a time: run one variant to exhaustion and then the other, and the drift lands entirely on one column, where it reads exactly like an effect. It is also why the first conclusion drawn here was wrong.

**That first conclusion was: "the classifier does not read tool descriptions."** It came from a description rewritten to open with "THIS TOOL CANNOT EXECUTE ANYTHING" still being denied 3 runs of 4 while a bare one was denied 3 of 3. Both samples later reversed, and the shape of the unprotected column changed too — it moved from mostly denied to mostly escalated over the same afternoon. The honest statement is that at these sample sizes the description's effect cannot be told apart from the drift — so nothing in the tool's reach is allowed to rest on it, and `--describe` is in the probe for whoever wants to settle it properly. AFK-306 was filed to settle it, and closed won't do on 18 Oct 2026: since AFK-999 ([adr/0073](0073-afks-plugin-approves-afks-own-tools-and-the-users-yes-to-an-exact-call-is-a-single-use-grant-it-approves.md)) afk's plugin approves every `mcp__harness__*` call before the classifier is asked, so a harness tool's description no longer meets a verdict at all. The question stays open in general and moot for afk. It is recorded here because the wrong version of it was told to three peer sessions before it was caught, and a reader who finds the claim elsewhere should know where it came from.

## Considered and declined

- **Fixing it in the description alone**, which is where the todo expected the lever to be. Untestable at the sample sizes available, and the tool's promise cannot rest on something that could not be measured.
- **An `allow` entry rather than an `environment` one.** The editor's own copy says an allow entry is "an exception to one of the classifier's soft blocks", and this is not one: nothing is being excepted. The classifier is simply wrong about what the tool does, and what it is missing is a fact.
- **Leaving it to the user** to write a product-level entry when a session is denied. A round trip and a human every time, on the one tool whose whole job is to reach a human.
- **Teaching the session to route round it** in the preamble — a denied session raises a `for_user` card and the answer relays as consent ([0017](0017-a-card-answer-reaches-the-classifier-beside-its-call-and-the-preamble-says-so.md)). It works, and it spends a card to earn a card. Kept as the recovery of last resort, in the tool's description, and not as the fix.
- **Showing the line in the Auto mode editor** as a row that cannot be deleted. More honest about what the classifier is told; it invites the question of why the one row cannot be removed, and the answer is that it is not an entry.
- **A todo for the classifier's asymmetry.** In the same rig, a real Bash `az keyvault secret set` ran while the handover of that same command was denied. Worded carefully, because "stricter about handing a command to a human than about running it" reads as a weighed choice the classifier never made: it allowed Bash because it has a model of Bash, and it denied `request_command` because it had none and inferred one from the tool's name and its argument. That is the same sentence that says where the lever is — a missing model is supplied by the `environment` block, not by text the verdict may never read. An observation with nothing to do is knowledge, so it is here and not on the board; the probe is how anyone notices it move.

## Consequences

- A session's `request_command` is no longer denied on the shape of the command it hands over, which is the shape the tool exists for.
- The classifier's view of afk is now partly afk's to write, which it was not: [0016](0016-trust-reaches-the-classifier-at-spawn-and-a-sessions-change-to-it-waits-on-a-card.md) had the inline `autoMode` block as the client's and the product's words alone. A second platform fact, if one is ever needed, joins `PLATFORM_ENVIRONMENT` and inherits its rule: it is measured before it is believed.
- A platform line is not always the lever. For the ops manager's derive after a policy card, a line stating the fact measured no effect, and relaying the user's own yes cleared it ([0052](0052-the-users-yes-on-an-ops-policy-card-is-relayed-to-the-classifier-not-described-to-it.md)). Before writing a line, check whether the classifier is missing a fact or missing the user.
- Nothing here reaches a running session. The block is read when the spec is built, so a reworded line arrives at the next start or revival, like every other auto-mode change.
- Every call a session makes is now judged with this line in the classifier's view, not just the `request_command` ones. It is narrowly about one tool and nothing measured here suggests it reaches further, but nothing measured here would have caught it either: if a verdict somewhere unrelated ever moves without an obvious cause, this is a suspect, and `--env ""` in the probe is how to rule it in or out.
