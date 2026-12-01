<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Settings, which are not entities" (9689f72d-7c6e-480c-93ff-8f959fbed5bc); change it there. -->

# Settings, which are not entities

## Settings, which are not entities

One process-wide key/value table, owned by none of the three nouns — and the
other thing that changes what a session does. Two kinds of key live in it:
the push VAPID pair and the **twenty-six session defaults** (thirteen for the
model, AFK-118, and thirteen for the effort, AFK-116). The load line's
`do_load_multiple` (AFK-549) went with AFK-9801: a row a board stored before
then stays, and nothing reads it. The global
`do_session_cap` and products' own caps (AFK-338) retired with AFK-1188
([ADR 0087](../../adr/0087-room-for-dos-is-each-cells-the-m5-is-a-local-cell-a-cell-pauses-clients-share-it-by-weight.md)): room for Dos is a
cell's, below.

Each thirteen is a base and one per job, kept at All clients and again, under
keys suffixed with their level (`default_model.do@client:<id>`,
`…@product:<id>`), at any client or product that sets its own (AFK-982). They
resolve as one chain at every session start, scope first, the narrowest level
winning: **the product's job, then its base, then its client's job and base,
then All clients' job and base, else whatever the Claude Code CLI picks**, or
on a Kiro account its `default`, since kiro-cli sent no model runs Kiro's Auto
(AFK-8555). A
client's or a product's rung holds only what its model account pool can run
(AFK-2754): Settings refuses a model no account in the level's pool maps, and
resolution skips a stored model the account the pool's pick gives new work
now doesn't map (`leadAccountAt`), so the next level answers; its picker
offers only what that account maps. A spawn's own pick then passes over any
member that doesn't map the model it resolved. The jobs are the one a todo session is started for — `do` — and
eleven above a todo (AFK-149): `explore`, whatever is typed into
the Explorations composer, wherever the picker says it belongs;
`architecture`, a product's codebase pass; `ux`, a product's UX pass run
by hand where `ux_manager` is off (AFK-393); `verify`, the session that
reviews a Do's change before it lands (AFK-1746); seven standing roles at
product altitude (AFK-335, AFK-336; the security lead AFK-992, the Delivery lead AFK-1189, the architect AFK-2427) — `product_manager`, `ux_manager`,
`tech_lead`, `ops_manager`, `security_lead`, `delivery_lead`, `architect` — a role a product has switched on, started by
hand from its own page at product scope (AFK-701, AFK-832). Every role's rung falls one step further than the
others', rather than to whatever the CLI defaults to, when neither
it nor the base is set: to Fable where any member of the scope's pool serves
it, and otherwise to the strongest of Opus, Sonnet and Haiku a member serves
(AFK-7050), as a pool of only Kiro seats does. Every member is read, held or
not, as the pick reads them, never the lead account alone, so a Kiro seat
leading a pool with a Claude member behind it keeps its roles on Fable. All
clients alone reads All clients' own pool (AFK-8555), so a board on a Kiro
seat alone shows and runs the seat's Opus there too. So
every session has a job, read off its row, and none resolves on the base alone;
a todo session of a retired job (Chat, or one the line ran) is never revived,
so it resolves on nothing ([ADR 0014](../../adr/0014-the-line-is-retired-and-start-runs-do.md)).
They are deliberate, and that is the point of them: only the Settings page
writes them. A mid-session switch of either dial changes that one running
process and stores nothing; a pre-session picker choice starts that one
session. So a session's model is resolved from its job and never recorded on
the session row, a resume included
([ADR 0006](../../adr/0006-a-sessions-model-is-resolved-from-its-job-not-recorded-on-the-session.md)), and its effort is
resolved the same way.

**The two dials share a chain and nothing else.** Effort has its own keys, its
own resolution and its own clearing; they meet at exactly one point, where a
model that reports no effort levels is sent none whatever is stored. That is
also why unset effort is a real state rather than the bottom of the scale: no
effort parameter is sent at all and the CLI picks, so a session on *Auto* is
not a session on *Low*.

A stored model id the CLI's catalogue no longer offers is skipped — the chain
falls to the next rung and the Settings row says so — unless the catalogue
could not be read at all, in which case every stored value is trusted and
still runs. The same exemption governs the effort dial's levels, which are the
catalogue's too. A stored effort is checked against the vocabulary rather than
against the CLI, so it needs no such rule: a level this version of the app
cannot mean anything by reads as unset.

Not entities, because they hang off none of the three nouns: they are facts
about this installation, not about a client, a product or a todo. Anything
that ever has to differ *per product* does not belong in this table.
