<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0023 A pill is earned by filing todos, and granted by the user" (ba0b8f63-2b88-43e7-8405-8f1d3f37790f); change it there. -->

# 0023 A pill is earned by filing todos, and granted by the user

Status: superseded by 0025 (AFK-207). The pill is an epic's now, not a session's: `set_title` takes no `label`, `PILL_OFFER_RULE` became `EPIC_OFFER_RULE` (an epic is offered on the card that puts the todos to the user, a new one or an existing one against none), and the pill's editor is gone. The third of the three sentences it split out, `SESSION_FINISH_RULE`, is gone too: AFK-265 took it and `end_session` off every surface above a todo, so the pass hears neither ([0033](0033-the-platform-ends-a-finished-session-and-no-session-declares-its-own-finish.md)). What stands from this record: a group is granted by the user and never assumed, and the platform names the architecture pass by its date. Narrowed the label half of [0021](0021-an-exploration-names-itself-and-ends-itself.md). Landed as AFK-191.

## Why

AFK-185 gave an exploration a coloured pill and asked for its words in the same breath as its name: *"name this exploration with `set_title`, and give its pill a `label`."* It got exactly what it asked for. Of the first twelve labelled sessions in the store, **two had filed no todos at all and a third had filed one** — so a quarter of the pills on the board grouped nothing, or grouped a single todo whose own ref named it just as well.

A pill's whole purpose is to say at a glance which session a run of todos came from. One that groups nothing does not merely waste a row; it makes every other pill worth less, because the colour stops meaning *these belong together*.

## What was decided

- **A pill is earned by filing todos.** `EXPLORATION_FINISH_RULE` was one sentence doing three jobs and splits into three: `EXPLORATION_NAME_RULE` (name it on filing todos or writing a document), `PILL_OFFER_RULE` (the pill) and `SESSION_FINISH_RULE` (end it once yielded). An exploration that only answers, or only writes a document, is named and never chipped.
- **The words are the user's call, not the session's.** The offer rides the `ask_questions` card that authorises the todos — which the session is putting up anyway, so it costs no round trip of its own — and the label is written only on a yes. On a single todo the session recommends *no pill*.
- **The detail lives in `set_title`'s description**, not the briefing: how many words, what the cap is, what chipping a group of one costs. The briefing carries only the fact that the pill is asked for and never assumed, because a rule the briefing does not state is one no session follows (AFK-91, AFK-110). Thirty-seven words at the two exploration altitudes.
- **A declined pill records nothing.** `sessions.label` stays null; there is no `label_declined` column. The editor behind the pill is still there for a user who changes their mind, and a session that files more todos later asks again — which is right, because the group has grown.
- **The architecture pass hears the pill rule and the finish, and neither the naming rule nor `EXPLORATION_RULE`.** It files todos in quantity — the strongest case for a pill there is — and had been served `set_title`, `end_session` and `ask_questions` through the surface it shares with an exploration while no sentence anywhere named one of them.
- **The platform names the pass, by its date.** It is started from the Overview button's prefilled `ARCH_PASS_PROMPT`, so `titleFromPrompt` gave every pass in a product's history the same sixty characters, and what it is was never in doubt — its card already says `architecture`. `architecturePassTitle` writes `Architecture pass · 16 Sep 2026` at birth, and `promptBeneath` refuses to draw the boilerplate beneath it.
- **`set_title` takes either half, and at least one.** A pass with nothing to rename sends the label alone. Both writers report a missing row, and a call carrying neither is refused rather than swallowed as a no-op.

Nothing new is stored.

## Rejected

- **Never offering a pill below two todos.** It silently refuses one the user may want — an exploration that files one now and three after lunch is one worth chipping — and the recommendation says the same thing at no cost.
- **A `label_declined` column.** A migration and a new piece of state to save a question that costs one card, on a board where changing your mind is a click on the pill.
- **Letting the session keep deciding, and only narrowing the trigger to "filed at least one".** Whether the pill is worth having would stay the session's judgement, which is what diluted it.
- **Giving the pass a name of its own.** *"I'm not sure architecture passes can have meaningful names, other than the date"* — the user's call at the grilling, and the store agrees: every pass would be titled from the same prefilled prompt.
- **Keying the prompt-beneath refusal on the job rather than the prompt.** One surface has no job to hand, and keying on the prompt also gives a user who edited the prefill their own words back — because then they are theirs.

## Consequences

- Fewer pills exist, and the ones that do group something. Nothing backfills: the three pills that group nothing today stay until someone clears them from the editor.
- A session that files todos now spends one more question on the card it was already putting up.
- `stillUnnamed` exists because the pane needed a third shape. A null `promptBeneath` used to mean the title *was* the prompt; a session the platform named has neither a prompt to show nor a name it gave itself.
- No architecture pass has ever run at product altitude (`mode = 'architecture'` has no rows), so all of the pass's half is a rule for the next one rather than a correction of a habit.
