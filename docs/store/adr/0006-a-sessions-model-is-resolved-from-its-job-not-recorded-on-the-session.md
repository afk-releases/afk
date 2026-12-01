<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0006 A session's model is resolved from its job, not recorded on the session" (e07177b1-a08d-41fc-b753-912c72c6e8ad); change it there. -->

# 0006 A session's model is resolved from its job, not recorded on the session

Status: accepted

A session's model is not stored on the session row. It is resolved at every
start — including a `resume()` of a dead session — from the job that session
is doing and the scope it is on: scope first, the narrowest level winning —
the product's job, then its base, then its client's job and base, then All
clients' job and base, else whatever the CLI picks (a standing role's falls
to Fable, AFK-336). The effort dial walks the same levels on its own. The
`sessions` table gains no `model` column, and the job and the owner already
on the row are the whole of what a revived session needs to know.

**Amended by AFK-982 (14 Oct 2026):** from its job *and its scope*. Before,
the chain was All clients' alone; now a client and a product each have a
base and a rung per job, kept as settings keys suffixed with their level
(`default_model.do@product:<id>`), read in one statement with All clients'.
A client's or a product's rung holds only what the client's Claude account
can run (`providerModelId`): one it can't is skipped there, and the next level
answers. The chain lives in `model-dials.ts` (AFK-1112): `readChain(scope)`
reads it once, the pure `resolveDials(chain, job)` walks both dials and
clamps the effort to the model, and `dialsFor(job, scope, asked?)` is what
launch and revive call, with only launch passing what a pre-session picker
asked for. The scope is read off the session row by `modelScopeOf`; the
account Check (`afkModels`) resolves every scope the account serves. A
running session keeps the model it started with, as before; a revived one
comes back on its scope's current chain.

**Amended by AFK-1112 (19 Oct 2026):** each spawn records its dials as a
`dials` event `{ model, effort }`, which the transcript draws nothing for.
An adoption after a restart spawns nothing, so it reads the running CLI's
dials back from the log — the last `dials` and every `model_changed` and
`effort_changed` since — rather than resolving a chain Settings may since
have moved; a runner spawned before that reads the chain, as adoption did.
The row still carries no model.

The consequence is deliberate and worth stating plainly: a session revived
after the defaults changed comes back on the new model, not the one it died
on. That is the point. The model is a preference about how work should be
done, not a fact about the conversation, and a preference you have since
changed should reach the next process rather than being pinned by an accident
of when a session happened to start.

## Considered options

- **A `model` column on `sessions`.** A migration, written on every start and
  every mid-session switch, read back by `resume()`. It makes revival exact,
  and it is the answer if you ever want a session to be reproducible. It was
  rejected because it re-creates in miniature the problem AFK-118 exists to
  solve: a mid-session switch would once again write durable state that later
  starts read, and a Settings change would fail to reach the very sessions you
  changed it for. It also costs a schema change to record something derivable.
- **Resume on the platform's single global**, which is what the code did
  before AFK-118. Harmless while the global was "the last model anyone chose";
  with per-job defaults it means an Implement session reviving on the Refine
  model.

## Consequences

- A mid-session switch is a fact about one running CLI process and nothing
  else. It survives until that process dies and no longer.
- Provenance is not lost, only unindexed. What a session was spawned with and
  every mid-session switch are already persisted as transcript events, and the
  session pane reads them back on replay — so "what did this session run on"
  is answerable for any past session. What no column means is that the answer
  is not a queryable field: you cannot list or filter sessions by model
  without replaying transcripts. That is the point at which the column would
  earn itself, and this ADR is what should be revisited then.
