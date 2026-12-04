<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Journeys: what a person does, its ref, roles and record" (68b2f240-97ea-44f0-a9ba-f23c5f2297d6); change it there. -->

# Journeys: what a person does, its ref, roles and record

A **journey** is something a person does end to end in a product: *an idea explored and filed as a todo*, *a guest orders and pays from their table*. It is a thing of its own, which many todos change, and a deterministic test in the product's own repo plays it (epic AFK-1847; the record is AFK-1850's).

"Journey" means only this. The todo page's line from filing to production is the todo's *path* (its rename in code is AFK-3464), and a deck's journey slide is the retiring demo machinery's (AFK-1853).

## Its parts

What afk knows of journeys is in five parts, in `architecture/entities/journeys`, each holding whole sections in the order they read here:

1. [The record and its results at landing](journeys/journeys-the-record-and-its-results-at-landing.md): the `journeys` table, each field and who writes it, how a journey becomes complete or retired, and `journey_runs`, each journey's test result at a landing with its steps and fix todo.
2. [Its recordings, how they are marked, run and kept](journeys/journeys-its-recordings-how-they-are-marked-run-and-kept.md): `journey_recordings`, what marks a journey changed, the recordings sweep, *recorder changed* and *place changed*, the slow run's files, a failed recording and its fix todo, and how a recording runs in a cell.
3. [A todo's recordings and a person's acceptances](journeys/journeys-a-todos-recordings-and-a-persons-acceptances.md): a todo's journeys recorded at its Do's branch head and accepted before it lands (dropped lines, the landing gate, `wait_for` accepted, let-throughs, Redirects, stale on main, carrying through a landing), then `journey_acceptances` and `journey_redirects`.
4. [Production's journey gates and the Inbox](journeys/journeys-productions-journey-gates-and-the-inbox.md): the `journeys-accepted` and `journeys-replayed` gates, replays, staging rounds, Install now and the release train, then the Inbox items for a journey, a todo's recording and a let-through, and how a recording plays.
5. [Who adds one, where it shows, its pages and the todos naming it](journeys/journeys-who-adds-one-where-it-shows-its-pages-and-the-todos-naming-it.md): who adds a journey and on whose answer, where its ref resolves, the Journeys list and a journey's page, a todo's `Journey:` line, and how it runs.
