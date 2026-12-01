<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0007 Do is on the board, and places its own card" (616413a8-5fcc-4d2e-8cf1-b4b18166b377); change it there. -->

# 0007 Do is on the board, and places its own card

Status: **superseded** by AFK-573 and AFK-574 (see *Superseded*, at the end). Was accepted, amended by [0014](0014-the-line-is-retired-and-start-runs-do.md), by AFK-188 and by AFK-356. The first half stands: pressing Start puts the todo on Activity. The second, a Do placing its own card, does not.

Pressing **Do** puts its todo on Activity, and the `do` session says which column its card sits in. Two mechanisms now place a card, and which one applies is read off the session's mode:

- a **stage** session's column *is* its mode — a Refine session is the card being refined, and there is nothing else it could be;
- a **`do`** session carries its own column on its row, `sessions.stage`, born as `refine` and rewritten as the sitting moves.

`chat` places nothing, and leaves a card exactly where it found it.

## Why

The board claimed to show what is in flight and showed only half of it. Do and the line are two registers of the same work — Do for the small and well-defined, where the model is trusted to decide; the line for feature work that wants careful planning — and only one of them was drawn. A Do session grills, draws, builds, lands and closes, which is as in-flight as anything the line runs, and it was invisible to the one surface whose whole job is to say so.

The obvious alternative was to leave the mark alone and union a second source into the endpoint — *any todo with a live Do session*. It was refused because the card would then vanish the instant the session ended: no Done column, no unpushed nag, nothing parked. Every rule Activity already has is keyed on the mark, and a second kind of card obeying different rules is two boards drawn on top of each other.

So the mark widened instead. `todos.on_activity_at` means **in flight** — a human has this todo moving — rather than *a human opted this one into a sequence of passes*.

## The column a Do session is in

`set_activity` takes an optional `stage` beside the words. One call, because they are one act: a session that has moved on says so once, and the line under the title and the column on the board cannot then drift apart. A stage session passing one is ignored rather than refused — its column is its mode, and there is nothing there worth failing a call over.

**Persisted, where the activity line is not.** The words are present tense about a running process and must die with it (AFK-54); a column is how far the work got and must survive a recompile, an end and a revival. A card that reached Implement does not slide back to Refine because the dev server restarted.

`stage_at` rides beside it, because "longest in this column first" is the sort inside a column and a Do session's `created_at` is when the *sitting* began, not when the card arrived.

**Born in Refine**, at `createSession`, rather than left null until the agent remembers to speak. A Do pressed on a todo the line had already architected would otherwise sit in Architect while it grilled, which is a lie about what is happening now — and the fallback would depend on a model call that may not come.

`placingSession` then takes the newest claim by *when it was claimed*, which is the same as `created_at` for a stage session and not for a Do: a Do that started before the last Refine and has since declared Implement has placed the card more recently than that Refine did.

## The badge

Two different promises now share a column, so the card says which: a line card in Implement will finish that pass and hand the todo on, a Do card in Implement is one sitting that will close it. One outline `Do` badge on the band, in the same idiom as `Won't do`, drawn from `placedBy` — the mode of the session that placed the card.

This is the narrowest possible re-opening of a decision the card made deliberately: the mode-pill strip was taken off because *the column already says which pass a card is on*. That stopped being true when two modes could reach the same column. The strip stays gone.

## The ceiling

A Do card counts against `ACTIVITY_CAP`, which follows from the mark rather than being decided separately — `runningOnActivity` counts cards, and a Do card is one. Four hand-pressed Do sessions therefore hold the line's queue until one ends.

That is the honest reading of a number measured against what this box can carry (AFK-67, and one load average of 430). Nothing is *refused*: a press starts whatever the count, exactly as before. What the ceiling holds back is the queue's drain, which nobody is watching a button for. It also keeps the header's `N of 4 running` matching the todo cards on screen, since the board derives that number from them. Exploration cards are on the board too and never counted: the header says them beside the cap, `· K exploring` ([0013](0013-explorations-are-on-activity-and-leave-it-at-read.md)).

## Consequences

- A Do session that ends without closing its todo leaves a **parked** card in whatever column it last declared — an errored or abandoned sitting is now visible instead of silent. Ordinary Do sessions close their own todo, so the card goes to Done and picks up the unpushed nag and the twenty-four-hour hold like any other.
- Every Do session's todo is on Activity, so every Do session now reads `ON_ACTIVITY_RULE` — a paragraph written for the line, which advances on its own. `DO_ON_THE_BOARD_RULE` sits beside it to say the part that is false of Do: nothing runs after you, and the card is yours until you close it.
- `advanceTo` is untouched. A `do` ending still starts nothing, because there is no next pass — the sitting was all four.
- [0002 Activity is one nullable column on todos](0002-activity-is-one-nullable-column-on-todos.md) said "nothing else is stored". One thing is now: `sessions.stage`. Its actual rule survives — the column is derived from the todo's own sessions, and a `do` session simply carries one where a `refine` session has always carried it in `mode`. There is still no stage on the todo and still no queue position in the database. That document now says so.

## Amendment (0014)

The line is gone, so the half of this that was about sharing the board with it is gone too. There is one mechanism now, not two: only a `do` session places a card, and a session of a retired stage places nothing. **The badge is gone** — every todo card is a Do's, so it said nothing. **The ceiling is gone**, with the queue it held back, and the header reads `N running`. `ON_ACTIVITY_RULE` no longer describes a line, and `DO_ON_THE_BOARD_RULE` no longer says nothing runs after a Do, because nothing runs after anything. Born in Refine, `sessions.stage`, `stage_at` and the parked card all stand as written; Start is the press now, and Do the session it starts. See [0014](0014-the-line-is-retired-and-start-runs-do.md).

## Amendment (AFK-188)

The words went, and the column stayed. `set_activity` became `set_stage({ stage })`. Nobody read the activity line once AFK-186 took it off the row, the card and the hover card, and the rule asking a session to keep it current cost a turn of wall clock a sitting (AFK-110). So *one call, because they are one act* no longer holds: there is one act.

The column is still persisted on `sessions.stage` with `stage_at` beside it and still born in Refine, and moving past Refine still releases the exploration that filed the todo. Two things changed about it. Naming the column the card is already in writes nothing, so `stage_at` stays when the card entered it. And a Chat is handed its finish alone, with no tool to pass a stage from, where before it could pass one that was ignored. `DO_ON_THE_BOARD_RULE` names `set_stage`, and `ACTIVITY_RULE` is gone.

## Amendment (AFK-356)

Born in Refine turned out to cut both ways: a `do` session that never once called `set_stage` was also born in Refine, and stayed there for its whole life — invisibly, since closing a todo sends the card straight to Done regardless of column. Measured: 23% of ended `do` sessions on sonnet-5, against 4.7% on opus-5 — a real regression in which model volunteers a tool a sentence merely asks for, not a one-off.

Placement is now two mechanisms, not one, and `sessions.stage` alone can no longer answer "did this session ever say". `stage_explicit` is the missing bit: false on the row `createSession` writes, true only where `setSessionStage` is — which is only ever a genuine `set_stage`. Where it is true, `sessions.stage` stands exactly as this ADR always described. Where it is false, `placementOf` falls back to `sessions.derived_stage` — a column `session-manager.ts`'s `recordTurn` stamps the moment it sees the Do's own evidence go by in the live stream, monotonic and one-way (`design` cannot follow `implement`): a `git … commit` in Bash, or a published canvas. Never read from `session_events` at render time, so `activity.ts` stays what this ADR always required — a policy module with no database.

The evidence had to be chosen carefully. `Edit`/`Write` misses roughly half of implementing sessions, because auto mode routes most file changes through Bash; and bare `git -C` fires on the isolated-checkout setup nearly every Do now runs at birth (AFK-150), which would have traded "stuck in Refine" for "always Implement" — a harder defect to see, since a card that is always in the right column looks like the board working. `git … commit` (the two words, not adjacent-only) is what actually landed: 98% sensitivity, timed at landing rather than at setup.

An explicit call still outranks any derived evidence seen after it — a session that declares `design` and then writes the canvas file it is about to publish must not bounce to `implement` on that write. `placingSession`'s newest-claim rule is unchanged and still the tiebreak across sessions on the same todo; what changed is only what counts as a claim in the first place.

## Superseded (AFK-573, AFK-574)

A Do no longer places its card. Activity's columns are Waiting on people · Blocked · Building · Verifying · Proving · Done (Proving and the present Verifying since AFK-1747), worked out by `activity.ts`'s `columnFor` from who the card waits on: whether a session is live and what its card says, and what a resting Do waits on (the plan). A live Do is in Building whatever it has got to. AFK-573 stopped the board reading the stage, and a card inside a column sorts by `on_activity_at`. AFK-574 removed the rest:

- `set_stage`, `DoSessionHooks.setStage`, `setSessionStage`, `markDerivedProgress`, `placementOf`/`placingSession`, and `ACTIVITY_STAGES`/`DerivedStage`. `DO_ON_THE_BOARD_RULE` and the do-todo skill ask for no column.
- `sessions.stage`, `stage_at`, `stage_explicit`, `derived_stage` and `derived_stage_at` stay, since migrations only go forward. Nothing writes them, and old rows keep what they last held.
- Two things `set_stage` did had to move. The wait tools (`rest_until`, `wait_for`) and AFK-453's reopen re-mark are gated on `DoSessionHooks.holdsCard`, which marks a Do's surface. Releasing the origins a Do's questions woke now happens on its first Edit, Write or `git … commit` (`startsBuilding`, the AFK-369 signal), as well as when it comes to rest.

A stored `set_stage` call in an old transcript still reads as its column (`transcript.ts`).
