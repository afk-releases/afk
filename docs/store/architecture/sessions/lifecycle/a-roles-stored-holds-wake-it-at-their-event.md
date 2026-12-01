<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "A role's stored holds wake it at their event" (503f7d9e-5303-4bc7-b255-dde9b7ea704f); change it there. -->

# A role's stored holds wake it at their event

A standing role keeps each act it owes at an event afk records as a stored hold, in place of a line every wake reads in its documents (AFK-11121, from the `hub` delivery at 02:30 UTC on 28 Nov 2026). Until that delivery the ops manager kept them as lines in *Ops standing holds* and its parts.

## What a hold is

A hold is a row of `role_holds` (`store/role-holds.ts`): the product and role that stored it, its line (what the wake should do, read with nothing else), its event, an optional cut day, and once told, `told_at` and `told_as` (`due` or `lapsed`). The events are those afk already records:

| Event | Comes when | Can no longer come when |
|---|---|---|
| `closes` | the todo closes done | it closes won't do |
| `lands` | a landing of the todo reaches main (`landedOfRef`) | it closes without one |
| `ask_closes` | the ask closes, whatever its outcome | never |
| `delivery` | the newest delivery to the target carries the repo's commit, read as a delivery wait reads it (`readDeliveryWait`) | the target or repo can no longer be read |
| `date` | that UTC day begins | never |
| `question` | that todo's Do puts a question to this role | the todo closes first |

A cut day, on any event but `date`, lapses a hold whose event never came once that UTC day has passed.

## The tools

`store_hold`, `list_holds` and `drop_hold` (`tools/role-holds.ts`) are served to a standing role's own session with its role on (the `role-holds` group in `harness-mcp.ts`), never to a Do, a Verify, a pass or an exploration. `store_hold` takes only an open todo on the role's own product, an ask for `ask_closes`, a delivery `deliveryWaitFor` accepts and doesn't find already met, and a day or cut not yet past. Each answer shows the title its wake will take (`wakesAs`).

## How a hold is told

The stored-holds sweep (`role-holds.ts`, a clock every minute that carries acts on a tier) reads each hold not yet told against its event. Where the event came, or can no longer come, `fireRoleHold` marks the hold told and saves its words for the role in `do_messages` under the key `stored-hold:<id>`, in one transaction, then says them through the door `tellRole` uses (`sayRoleWords` in `role-words.ts`): told to a live session of the role, otherwise woken with them. From there they are a role's saved words: a wake that never came up saves them again, the lost-tells sweep puts back a `role-words` stamp (types `hold_due` and `hold_lapsed` in `ROLE_WORDS_EVENTS`), and the owed words sweep says them again. The hold itself is never told twice (Verification standard rule 2.17).

The words (`holdDueTask`, `holdLapsedTask` in `wakes.ts`) carry the line alone, quoted as the role stored it, with why it lapsed where it did.

**A question hold** is no clock's. `reachRole` in `question-routes.ts` says a batch through `sayWithQuestionHolds` (`role-holds.ts`), which claims the role's holds keyed to that todo's questions where the asker is the Do on that todo (`questionHoldsFor`), and puts their lines in front of the batch (`withQuestionHolds`), whether the batch wakes the role or tells a live session. Where the batch reaches nobody, or saying it throws, it puts them back. A question that goes to another role leaves them standing.

## The wake's title

A hold's wake is titled by its event, as the UX manager gave it (`stored-hold-words.ts`), followed by `wakeTitle`'s day: *Owed when AFK-12 is done*, *Owed when AFK-12 lands*, *Owed when AFK-12 closes* (an ask), *Owed when hub carries afk d7b2a2e*, *Owed on 1 Dec 2026*; and where the event can no longer come, *Lapsed: owed when AFK-12 lands*, *Lapsed: owed when AFK-12 asks*. A role's sessions list on its tab shows it so.

## What stays in the documents

Only a line that owes an act at an event becomes a stored hold. A line telling every wake to leave something alone until an event stays in the role's documents, where every wake reads it, since AFK-7386's misses were wakes acting over exactly such lines.
