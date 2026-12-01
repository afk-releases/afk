<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0021 An exploration names itself and ends itself" (409935ec-bfb5-4634-a1fb-6b8ec67b45db); change it there. -->

# 0021 An exploration names itself and ends itself

Status: **half superseded** by [0033](0033-the-platform-ends-a-finished-session-and-no-session-declares-its-own-finish.md) (AFK-265). The name still holds and is still the session's own; the finish does not — a session declares none, and the platform ends a `finished` one from the rest verdict. Read the *Consequences* at the end for what that leaves. Narrows what an idle exploration's card means under [0013](0013-explorations-are-on-activity-and-leave-it-at-read.md). Landed as AFK-175, piece 2 of the exploration design Explorations as containers.

## Why

An exploration's card read *needs you* by `needsYou(idle)` whether the session had stopped to ask a question or had finished a kickoff with nothing left to say. It could not tell the difference, because it had no way to finish: `end_session` was served only on a todo session's surface, and the only exit was a human pressing End. And its title was its prompt's first sixty characters for ever, because nothing renamed a session.

Do already ends itself after closing its todo. This is the same shape one altitude up.

## What was decided

- **The session ends itself.** `end_session` joins both surfaces an exploration runs on — the product surface without a todo, which an architecture pass shares, and the client surface with a session — without `stop`, since there is no mark on Activity to clear. `EXPLORATION_FINISH_RULE` tells both altitudes to end once they have yielded and are waiting on nothing. So a live exploration at idle is again one that stopped mid-conversation, and *needs you* is true of it.
- **The session names itself.** `set_title` rewrites `sessions.title`, capped as a todo's title is (`todoTitleSchema`). The same rule says when: on filing todos or writing a document. The prompt stays whole in the first `user_input` event, and the Activity card, its detail and the Explorations row show it beneath the name — once renamed only (`promptBeneath`), so an exploration that never names itself reads exactly as it always did.
- **The hooks split.** `SessionHooks` is the finish any surface can be handed; `TodoSessionHooks` extended it with the activity line, which stayed a todo session's because it was a line under a todo's title. Since AFK-188 the line is gone, and `DoSessionHooks` extends it with the column a Do's card is in; a Chat holds the finish alone. Both tools live in `src/lib/tools/exploration.ts`, which the two surfaces share.

Nothing new is stored: the title column was always there.

## Rejected

- **Suppressing *needs you* by heuristic** — idle, having yielded. A kickoff that filed five todos and stopped to ask about the sixth needs you, and the heuristic would say otherwise. A declared finish is the fact; a heuristic guesses at it.
- **A human rename control.** TODO-73's principle. A session that forgets to name itself costs nothing new, since the fallback is exactly the old title.
- **A headless model call to title an exploration**, in the kind classifier's manner. The session knows what it has become better than a second model reading its transcript, and naming itself costs one tool call.
- **A length of its own for the name.** Chosen at the grilling: the name takes `add_todo`'s title schema, so the two caps cannot drift apart.

## Consequences

- **The finish is reversed, and AFK-265 is what did it** ([0033](0033-the-platform-ends-a-finished-session-and-no-session-declares-its-own-finish.md)). AFK-266 narrowed the premise first: a card and a row read the **rest verdict** (AFK-267), so an exploration that had delivered read `finished` rather than *needs you* and was not counted on the bell. Then AFK-265 replayed the declaration against the verdict over every `end_session` in the log — 104 of them on these surfaces — and found them agreeing 94 times, with eight of the ten disagreements being the classifier catching an ask the session had ended on. So the tool went, `SESSION_FINISH_RULE` went with it, and the platform ends a `finished` session itself ten minutes on.
- **The rejection below still stands, and reads better for the reversal.** "Idle, having yielded" would still mislabel a kickoff that filed five todos and stopped to ask about the sixth — and that is the exact case the verdict gets right, because it reads the sentence asking about the sixth. What replaced the declaration is not a heuristic.
- An exploration the classifier never answers for — a turn with nothing to read, a parse failure, a call that never came back — still runs until a human ends it, which is the state this ADR was written to fix and the one it falls back to.
- An architecture pass holds both tools by sharing the product surface, and hears no rule about them. Until AFK-191, which gave it the pill rule and the finish, and named it by its date so it needs no rule about the title ([0023](0023-a-pill-is-earned-by-filing-todos-and-granted-by-the-user.md)).
- The explore and client briefings are each 41 words longer. `EXPLORATION_FINISH_RULE` itself is gone: [0023](0023-a-pill-is-earned-by-filing-todos-and-granted-by-the-user.md) split it into `EXPLORATION_NAME_RULE`, `PILL_OFFER_RULE` and `SESSION_FINISH_RULE`, because the pass hears the last two and neither of the others.

**Amended by AFK-661 (9 Oct 2026):** todo Chat is gone, so no Chat is handed `SessionHooks`; an exploration is the only session that is.

**Amended by AFK-101 (19 Oct 2026):** the split now runs the other way. With nothing but a Do able to reach the finish, `finish` moved off `SessionHooks` onto `DoSessionHooks`. `SessionHooks` carries only the answering every session has (`answerQuestions`, `answerStale`), and `end_session` is served only with a Do's hooks.
