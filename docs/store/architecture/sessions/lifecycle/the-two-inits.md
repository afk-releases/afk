<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The two inits" (7bda027e-b770-4c1f-8f6c-f1fd0af139e6); change it there. -->

# The two inits

## The two `init`s

The CLI says "init" twice, over two channels, and they answer at different
moments. The **stream message** — `system/init`, the one the status machine
reads — waits until there is a turn to run. The **control-protocol
handshake** answers from the spawn. Reading the first as "the process is up"
is the mistake; concluding from it that a never-prompted session cannot be
asked anything is the over-correction, and both have been made here.

### The stream message is not a boot signal

Every status but one comes off the SDK stream: `init` means running, `result`
means idle. It is tempting to read `init` as "the process is up", and it is
not. **The CLI runs its SessionStart hooks, goes quiet, and does not announce
itself until it has a turn to run.** Verified against CLI 2.1.241 (AFK-48): a
session started with no first prompt sat at `starting` for four minutes and
reached `running` the instant a message arrived.

That is invisible while every session is born with a prompt already queued —
the turn is there before anyone looks. It stops being invisible the moment one
isn't, as a todo Chat once was (AFK-661). So a session with nothing queued comes to rest
on `idle` in `start()`, straight after `pump()` is kicked off: the process is
up, the briefing and the tools are loaded, and the platform has done everything
it is going to do unprompted.

The guard is `spoken`, not "was there a first prompt". A session is in the live
map before `start()` is called, so a human can type while the spec is still
being built — and resting on `idle` there would park a session with a message
already in flight.

### It is also the only announcement of a turn beginning (AFK-131)

`init` is emitted **once per turn**, not once per process. Usually nothing
depends on that, because `send` has already moved the session to `running`
before the CLI answers — the two land twenty to two hundred and fifty
milliseconds apart, in that order.

**But not every turn is started by `send`.** A peer's `SendMessage`, a
`ScheduleWakeup`, a background task finishing: the CLI wakes itself, the
platform never touches the input queue, and `init` is the only thing that says
so. A `ScheduleWakeup` wakes it only while no background task runs: Claude Code
2.1.296 holds the wake until the task ends or the CLI's input closes, and afk
keeps a live session's input open, so the task's own end wakes it first
(AFK-12951's probe, 4 Dec 2026). From the `hub` delivery that carried
AFK-12951's change at 03:38 UTC on 5 Dec 2026, a Do is spawned without `ScheduleWakeup`
(`DO_DISALLOWED_TOOLS` in `domain/sessions.ts`) and waits on a clock with
`rest_until`, while every other seat keeps it. Left alone, the status stays at `idle` from the turn before for the whole
of such a turn, and two readers acted on that lie before the fix (AFK-131):

- **`needsYou` counts `idle`**, so the bell rang, the tab badged and a phone
  buzzed for a session that was working.
- **`endAfterTurn` reads `idle` as "no result is coming"** and closes the
  prompt stream immediately. That stream was then also the channel the in-process
  MCP servers rode on (they are HTTP through the session's runner now, AFK-659), so a `close_todo` in such a turn tore the surface down
  from inside its own tool call: the close landed on the server, its result
  never came back, and every harness call after it returned "The tool call was
  interrupted before a result was received". Observed on a client's product — three
  read-only calls refused in a row, leaving the session unable to confirm its
  own close or write its sign-off — and reproduced live on a scratch product
  before the fix.

So `pump` moves a session to `running` on `init` from `starting` **and** from
`idle`, and that is what makes `endAfterTurn`'s immediate-close branches safe
to keep. They are now unreachable from production — both callers are tool
calls, so both are mid-turn by definition — and they stay as the insurance
against a session stuck `finishing` for four hours holding a todo it was
already released from.

### The handshake answers from the spawn

**A session nobody has ever spoken to is fully interrogable.** "No `init` yet"
means the CLI has not *told* us anything; it does not mean the CLI cannot
*answer*. Verified against CLI 2.1.241 (AFK-51):

- `q.supportedModels()` resolves on a never-prompted query. The wait is the
  process spawn (about five seconds cold), not a turn.
- `q.setModel()` pre-turn resolves, **validates** — a bogus id throws "not a
  recognized model id" — and is honoured. A query spawned on `sonnet` and
  switched to `opus[1m]` before any prompt reported `claude-opus-5[1m]` in the
  first turn's `init`, and the CLI acknowledged the switch inline with
  `<local-command-stdout>Set model to …</local-command-stdout>`.

The codebase already leans on this in three places. `fetchModels` spawns a
query on `noInput()` — an input stream that never yields — purely to read
`supportedModels()`, and that is where `listModels()` gets the catalogue for
pre-session pickers, for the cost of a spawn and no tokens. For a Kiro
account the catalogue comes from ListAvailableModels on the seat instead
(AFK-8555), since it runs no Claude Code. `start()` refreshes
the same memo off the live session's Query, which has answered since its own
handshake. And `setModel` on the manager goes straight through to the Query
with no check that a turn has run, because none is needed.

**The window that is genuinely closed is narrower than it looks: it is before
the spawn, not before the first turn.** Until `start()` assigns `this.q` there
is no Query to ask — `supportedModels()` answers `[]` and `setModel` throws
`NotRunningYet` ("The session is still starting: pick again once it's running."), which the model route answers 409 with those words (from the `hub` delivery that carried AFK-10827's change at 06:58 UTC on 27 Nov 2026; before it, "session is not running"). That, and not the arrival of `init`, is what the
client's `catalogueReady` gate keys on (`status !== "starting"`, plus `error`
for the paths that never get a Query at all).

Worth stating because designing around the wrong limit has cost two todos.
AFK-51 was filed believing a waiting session could not be asked for its
catalogue, and proposed an `/api/models` fallback that turned out to be
unnecessary — the whole defect was a client-side gate keyed on `model`, which
comes from `init`, instead of on the spawn. AFK-49 hit the same assumption
while landing its attachments work.
