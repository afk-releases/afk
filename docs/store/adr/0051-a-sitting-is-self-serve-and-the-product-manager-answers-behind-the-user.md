<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0051 A sitting is self-serve, and the product manager answers behind the user" (66bbaad1-f240-40c7-80e2-9b7167332e8d); change it there. -->

# 0051 A sitting is self-serve, and the product manager answers behind the user

Status: accepted, 2026-10-05 (AFK-521, part E of AFK-516's plan, Recorded demos: the plan).

*Note, 29 Oct 2026 (AFK-1955, P5 of AFK-1909's plan):* the self-serve sitting now runs only as a **kick-off**. The recurring deck retired into the Inbox, so a deck is prepared only when the product manager is first switched on for a product that has never held one, or when a person presses *Hold a kick-off*. Everything decided below still holds of a kick-off. *Start demo* is now *Start the kick-off*, a person-only route that opens only a kick-off already open and never makes a deck, and nothing carries from one deck to the next. See [Finishing, the kick-off and the sitting](../architecture/sessions/lifecycle/finishing-the-kick-off-and-the-sitting.md).

## Context

Until now a sitting was presented. The product manager called `present` to move the stage, and the stage capped the user's forward arrow at the presenter's slide. Journeys were driven live by a `drive` subagent while the user watched. On 4 Oct, 41 of the drives' 63 minutes passed before the first step or after the last. The product manager's own turnaround, from an answer to the next slide, was 2–5 s. Once every journey is recorded at assembly ([ADR 0050](0050-a-demo-clip-is-a-file-under-afk-home-and-the-slide-names-it.md), AFK-519), nothing at a sitting needs to wait on a presenter.

## Decision

**The user moves through the deck at their own pace, and the product manager works through their inputs behind them.**

- **The stage moves the user.** Its arrows and numbered slide strip write the deck's `current_slide_id`, which is now the user's place (`placeInSitting`, `POST /api/products/[id]/sittings/place`). Forward is uncapped. Leaving an unanswered note records it `noted`. `present`, `presentSlide`, its presence gate (`isViewed`), `current_step`, the `drive` agent, `JOURNEY_DRIVE_RULE` and "See it live next time" (`carrySlide`) are retired. `presenterPlaywright` stays, for rehearsal.
- **Every input is stored first, then delivered.** Answers, feedback and reaching the end go through product-scoped routes (`sitting.ts`) that need no live session. They are written to the store and then delivered: as a platform message to the live product manager, or by waking one, attended, with the input as its task.
- **Start demo wakes nobody.** It ensures an open deck, places the user on the first unanswered slide, and notes `sitting_opened` on a live product manager's transcript. It sends no turn. The stage, at `?session=sitting`, follows whichever product manager is live. With none live, its conversation side is a message box whose words wake one.
- **The rules reach each session once, tracked on the deck.** `presenting_session_id` names the session that has been told the sitting is on. An input reaching any other session carries the sitting's rules and every answer so far ahead of it. That covers a fresh wake, a revived session, and one woken for something else. Words typed into the conversation get the rules first too (`briefBeforeMessage`). Where an earlier session was told, the answers so far are marked as already handled, so the new session searches before it files.
- **Reaching the end is an input.** Since AFK-541 the end is the user's act, not their arrival: Finish on a last slide that asks nothing (recording an open note `noted`), or the answer to a last slide that asks something, stamps `end_reached_at` and tells the product manager once. A slide that asks nothing shows Next where the outcome controls would sit. The closing work then runs: readying, then `ROADMAP_FOLD_RULE`.
- **Follow-ups are marked on the slide.** The user is usually several slides ahead. `ask_about_slide` stamps `asked_at`, and the stage shows a bar and a dot on that slide's chip until the product manager settles it. Holding the deck clears the marks standing at that moment. A held deck that is still current takes a new mark, because a wordless Reject on the last open slide holds the deck before the question is asked.
- **Nothing is driven at a sitting.** Setup for by-eye slides is assembly's last act, left up for the sitting. *(Since AFK-1953 decks take no by-eye slides: a by-eye check is an Inbox item, set up when the person presses Set it up, or, from the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026, a device check put with `set_up: steps` by its own first step; see [Device checks in the Inbox](../architecture/inbox/device-checks-in-the-inbox.md).)* A fix for an owed journey shows at the next deck. The at-Mac and remote sitting tasks became one, since the only difference between them was the live drive.

## Why the rules ride on the deck, not in memory

The plan left the mechanism open: "for example a preface held on the live session until its next input". A preface held in memory would be lost on a restart. The 06:00 Install now restarts every session, so the morning's sitting would then start with an unbriefed product manager. It would also miss a product manager woken mid-sitting for a Do's question. The deck already had a column naming the session at the sitting, and reusing it makes the check one read.

## Consequences

- A platform message sent while a session is still spawning now waits behind its first prompt (`LiveSession.heldBehindFirst`). Without that, a second answer given while the first answer's wake was coming up reached the model ahead of the rules.
- The stage no longer needs a session to exist. End with nobody live holds the deck through `POST .../sittings/end`. With a product manager live, End still ends that session, and `endByHand` holds the deck.
- A sitting's wake is not one fixed string, since it carries the answers so far. `promptBeneath` recognises it by its opening (`SITTING_OPENING`), and that also covers the retired at-Mac and remote wordings.
- If assembly's recording fails, `finish_assembly` withdraws those journeys as owed, and with no live drive that sitting shows none of them. Recovery is the next deck.
