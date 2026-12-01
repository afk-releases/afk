<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Refs" (ea279c41-0229-40dc-af0c-32afe116b9ce); change it there. -->

# Refs

## Refs

**A ref names a piece of intent: a todo, an epic, or the exploration that
drew one** (AFK-174, AFK-205), because those are the things anyone speaks the
name of. A journey, something a person does end to end with a product, takes
one too (AFK-1850). A product
is addressed by its id and named on disk and in the path (`/p/<slug>/…`) by a
slug frozen at creation (from the `hub` delivery that carried AFK-10741's change at 03:30 UTC on 27 Nov 2026, only a DNS label's characters, the grammar a cell takes, `productSlug`); a client has a slug, also unique and
frozen, which names it in `/c/<slug>/…` (`clients.slug`, AFK-829). A client,
a document, a run and an asset have no ref — a run is spoken of by its
name, which is unique only within its product, and an asset is spoken of only
by the reference that names it.

An exploration's ref is `sessions.ref`, minted in `createSession` for every
product and client session — codebase passes and managers' sessions
included, whose hover card names the role (AFK-1825) — from **the same
counter and prefix its todos take**, so `AFK-174` may be an exploration and
`AFK-175` the first todo it filed. It is minted at birth rather than on first
yield, so the peer name (`afk/explore/AFK-174`, `client/ACME-12`) and the briefing can
carry it. A todo session carries none: its todo's ref already speaks for it
(`afk/do/AFK-175`). The segment between slug and ref is the session's
job — `do`, `explore`, `pass` or `role` (`peerJob()` in `session-name.ts`,
AFK-416) — which is what the briefing's peer protocol routes by; `chat` names
only a todo Chat, a kind no session starts as (AFK-661). A Verify (AFK-1746) is minted no ref of
its own and is named by the todo whose change it reviews (`afk/verify/AFK-175`),
a family no briefing lists, since it hears no announcement. A plan Verify
(AFK-1750) is named the same way by the exploration whose draft it reads
(`afk/verify/AFK-1676`). From the `hub` delivery that carried AFK-10942's change at 09:06 UTC on 1 Dec 2026, afk's go-ahead check (job `go_ahead`) is minted no ref either (`REFLESS_JOBS`): it is named by the todo whose plan go-ahead it answers, under the segment `check` (`afk/check/AFK-175`).
An epic's ref is `epics.ref`, minted in `createEpic` on its home product's
prefix from the same counter, and a journey's is `journeys.ref`, minted in
`addJourney` from the same counter, under the prefix the todos on its product
take.
An exploration made with no ref, as the oldest were (AFK-174 minted none
for them), is minted one when it is next revived (AFK-177), by
`mintSessionRef` in `session-revives.ts`, before its spec is built — so only
the old explorations still in use spend a number. One
nobody opens again keeps none, and every reader falls back to its title. The shape is the one shape, so the linker, the
`/todos/[ref]` resolver (which draws a todo's page and an epic's own page,
`EpicAlone` (AFK-3453), and sends an exploration's ref to its session and
a journey's to its product's Journeys), the hover preview (a discriminated
`RefPreview`), `/api/refs` (what each ref on a page names, for its icon),
`scopeOfTodo` (the scope the proxy's gate checks a ref's page at) and
`read_todo` (which says what an exploration, an epic or a journey is) all take
any of the four. Of the other readers that take a todo, Place's `itemOfRef`
takes an epic or a journey too, a staged question's subject (`resolveSubject`)
an epic, and `read_session` a session's ref. The rest take a todo alone: where
the ref names an epic or an exploration their refusal says so, and a journey's
ref is refused as no todo.

A ref is unique across the whole store rather than within a product:
`idx_todos_ref`, `idx_sessions_ref`, `epics.ref` and `journeys.ref` are UNIQUE and `ref_counters` never
reuses a number, so there is no second `AFK-7` anywhere, whichever kind it
names. That is what lets `listTodosMentioning` search
every product for citations of one, and what lets a session read a ref
somebody handed it whichever list it was filed on
([ADR 0012](../../adr/0012-a-session-reads-every-todo-list-and-writes-only-its-own.md)). It is also why a ref
does not name a *product*: two of this board's products mint under `SP-`.

The prefix a ref mints under resolves down the chain: the product's own
override, else its client's, else the default `TODO`. A ref is fixed the
moment it is minted — rotating a prefix changes what the *next* todo is
called and leaves every existing ref alone.
