<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The runner: spawn, tools, adoption after a restart and the protocol" (67c19a8a-dff6-4ec5-ac2c-440b426cf5fa); change it there. -->

# The runner: spawn, tools, adoption after a restart and the protocol

## The runner: a session outlives its server (AFK-659)

A session's SDK `query()` loop and its CLI run in a **runner**
(`runner/runner.mts`), a process outside the server's tree, not in the
server ([ADR 0054](../../../../adr/0054-a-session-runs-in-a-runner-outside-the-server-and-a-restarted-server-adopts-it.md)). To
`LiveSession` it is just another `QueryFn` adapter (`runnerQuery`):
`spawnRunner` in `runner-link.ts` hands back a `RunnerLink` that plays the
SDK's `Query`. Since AFK-2282's part 4 (afk 5301557, 10 Nov 2026),
`runnerQuery` serves only a scripted account off a hub (the dev server): a
real account's start there fails with "a session needs a cell"
(`scriptedOnlyOffHub`). On a hub every session's runner runs in its
client's cell (`cellQuery`), so *Spawn* below is the dev server's alone.
Everything above this section is unchanged by it. The spec,
the hooks, `canUseTool`, the harness tools, the transcript and every
status are still the server's. The runner sends their calls over HTTP and
waits for the answers.

- **Spawn.** The server mints the session's token, stores its hash, and
  spawns the runner detached with its boot on stdin: the options that
  survive JSON, the session's environment, and the names of the hooks and MCP
  servers the server answers. `start` waits for the runner's first hello (up
  to 60 s; a runner that exits first fails the start with its log's tail).
  A link the session still has is retired *before* the new hash is stored
  (`takeOver`, AFK-819), and a link clears only its own token's hash
  (`clearSessionRunner`). Retired after, an old link wiped the new runner's
  hash, and afk's remote, the end-of-life memory sync and adoption all
  refused its token. The old link's store in flight isn't waited for:
  `appendRunnerDelivery` stores a delivery only under the token hash the
  session still holds, read from its row under a lock (AFK-3188), so one
  that commits after the new hash is stored writes nothing and leaves the
  new runner's `runner_seq` at 0.
- **Tools.** The CLI is given each in-process server as an HTTP MCP server
  on the runner's own port. The runner proxies each message to
  `/api/runner/<id>/mcp/<server>`, which serves the same `HarnessTool`s that
  `serve()` put behind it (`servedTools`), through the same stateless handler
  as `/api/mcp` (`mcp-rpc.ts`). Each answer, and each hello reply, names the
  version of the tool list (`x-afk-tools`, AFK-783). Where the server's
  differs from the one the CLI last listed (an install changed a tool under
  a live session), the runner sends the CLI `tools/list_changed` on its
  listen stream, or ahead of the next call's answer. See *Changing a harness
  tool*, below.
- **The same tools from a shell** (AFK-7502). `afk-tool`
  (`runner/afk-tool.mjs`, `/opt/afk/bin/afk-tool` in the runner image, on
  every pod session's PATH) reaches the runner's loopback as the CLI's own
  MCP client does: `afk-tool list`, `afk-tool help <tool>`, and
  `afk-tool <tool>` with one JSON object on stdin, exiting 0 when done, 1
  when the tool refused and 2 on usage or transport. A result's text block
  prints as text. An `image` block, or a `resource` carrying a `blob` (a
  PDF from `read_asset` or `read_design`), is written to a file under
  `$AFK_SCRATCH/afk-tool` (mode 600, the directory 700), or a directory of
  the call's own under the system's temp where the session has no scratch,
  and printed as `image:` or `file:` with its path, type, size and any uri,
  for the session's own read tool to open; any other block prints as one
  line of JSON (AFK-10001). `help` marks each
  field required or optional, with its type and every bound the served
  schema states (lengths, counts, ranges, patterns), nested objects and
  arrays' items beneath it; a bound the schema leaves unserved, a title's
  (AFK-1353), stays unsaid there as on MCP (AFK-8207). An empty stdin
  is sent as `{}` only to a tool with no required field; for any other,
  usually an unterminated heredoc, the command exits 2 naming the
  heredoc and sends no call (AFK-8207). It reads the URL and
  the token from `runner-<spawn>.afk-tool.json` in the session's secrets
  directory, which the runner writes at mode 600 once its port listens and
  removes as it exits, and which the boot's environment names as
  `AFK_TOOL_CONFIG` on both engines (`cli-secret-files.ts`). It refuses a
  URL that isn't a port on 127.0.0.1, and posts only to `/mcp/<server>`
  (`harness`, which every session's afk tools are served as, a client
  session's too since AFK-8603, or another server `AFK_TOOL_SERVER` names),
  never `/input`, `/control` or the hub
  (AFK-7477's terms). A pulling runner's port refuses `/input` and
  `/control` from anyone with 403, since its server sends both through the
  inbox, and the token any process in the pod can read would otherwise let
  a test push a person's turn or change the session's settings
  (`portRefuses` in `runner-protocol.ts`, AFK-7480). A dialled runner, as
  on a Mac, still takes both on its port. Each call sends an id of its own as `x-afk-call-id`,
  the same on every retry after a transport error for up to 30 s, and
  `x-afk-via: afk-tool`. `proxyMcp` takes a well-formed client id in place
  of its own (`clientCall` in `runner-protocol.ts`) and passes the mark on
  to the hub, so a retried call runs once and is kept once in
  `runner_calls`. A call from the CLI's client carries neither and goes as
  before.
- **Which sessions reach their tools by the command** (AFK-7507,
  `tools-by-command.ts`). Two settings move a session, each off by default
  and set only by an Admin at All clients: an account's
  (`accounts.tools_by_command`, Tools… on its row in Settings › Claude
  accounts), which moves every session that starts on it, whatever its
  job; and a todo's (`todos.tools_by_command`, the todo page's Tools row,
  `PATCH /api/todos/<id>/tools`), which moves only that todo's Dos, on any
  account, never its Verify. A session takes its way at its first spawn,
  after its account is picked, and records it (`sessions.tools_by_command`);
  every revive reads the record, so a change reaches the next session
  started, and a session no spawn recorded revives on MCP. A moved session's
  spec carries `toolsByCommand`: the runner still serves `harness` on its
  loopback, for `afk-tool`, but the boot names it in `unhanded`, so the
  runner leaves it out of the engine's MCP servers (`handedMcp` in
  `runner-protocol.ts`), on Claude Code and Kiro alike, and its mend never
  reconnects it. Its briefing ends with `AFK_TOOL_NOTE` (`afk-tool-note.ts`).
  A runner from before the field hands every server, so such a session has
  MCP beside the note. Every other session meets its tools as MCP.
- **A call through the command never waits past a shell call** (AFK-7504).
  Claude Code stops a Bash command at 10 minutes at most, so the runner
  route (`/api/runner/<id>/mcp/<name>`) reads the mark, and `runner-link.ts`
  runs a marked call through `answerCommand` (`mcp-rpc.ts`), inside
  `viaCommand` (`call-via.ts`), an AsyncLocalStorage the call's own work
  reads. Inside it, `livePresence.userPresent` reads false, so
  `ask_questions`, `request_command` and the four storable cards
  (deliveries, repo guards, declared tools, upstream issues) are stored as
  for a person who is away, even while one watches, who answers in the
  panel's foot. A batch routed to the filer or a role is held for its holder
  at once (`routeOut.bound` 0) rather than after `ROUTE_PARK_MS`, from any
  session: a Do through `HeldAnswers.holdWith`, keyed on its todo, and an
  exploration, a pass or a role through `HeldAnswers.holdForSession`
  (AFK-7627), keyed on the session alone (`todo_id` null), whose spec marks
  its `holdWith` `holdsOnlyByCommand`, so its unmarked batch waits on the
  route as before. What the holder settles reaches such a session as a
  message (`deliverSessionHeldAnswers`), live or revived, and the origin
  answers sweep tells what that left untold. A signed document's change
  (`policyCardRefusal`) is refused on every session, a Do's too, saying a
  call through afk-tool can't hold its live card. `research` runs in the
  background (`researchThenTell`), its result told as a platform message
  through `sessionTells.tellAsker`: live where the session is, saved for a
  parked Do's revive. Waits on machines and slots hold at most 8 minutes
  (`commandHold`, `AFK_COMMAND_HOLD_MS` on a scratch server), then hand back
  the state each already gives when its own bound runs out: `pinned_copy`
  and `own_environment` (deploy and room), `land` for a non-Do, `deliver`'s
  confirming call, `mac_build`, `mac_test`, `mac_job`, `open_till`,
  `open_printer`, `open_simulator`, `run_eval`, `call_tool`, `run_in_copy`
  (`runCommand` in `environments/command.ts`), `put_in_copy` (`putInCopy` in
  `environments/copy-secret.ts`), and
  `catch_up_main`, which keeps its place in the repo's queue and answers
  `queued`. The same call again resumes that wait and does the act once.
  AsyncLocalStorage follows every promise and timer the call makes, so work
  it starts and doesn't hold on itself runs `outsideCall`: the lander's
  turn (`requestLanding`, `catchUpMain`, a full copy, a step of a move between two full copies), a delivery's queued
  work, whose card alone is taken back `inCall`, a copy's deploy, a declared
  tool's run, an eval's run, Mac and lease submits, a route's reach, and, from the `hub` delivery that carried AFK-11878's change at 10:29 UTC on 30 Nov 2026, a release gate's whole run (`startReleaseRun` in `delivery/release-check-run.ts`). The
  mark also closes once the call answers (`open`), so work it left running
  reads unmarked from then on.
  Where a marked call stored or handed something off, its result leads with
  `STORED_LINE` (`stored-line.ts`), which the transcript row draws under
  the call. A call from the engine's own client is untouched by all of it.
  The hooks that read a Bash command let an `afk-tool` call through unread
  (AFK-7505): the deny list, memory's sync, the kube refusal note, the
  simulator's Bash hook and `startsBuilding`. A call counts only as
  `src/lib/guardrails/afk-tool-call.ts` reads one: `afk-tool <word>
  [<word>]` with at most one quoted heredoc and nothing after its closing
  line. Anything chained, piped or redirected to it is judged as any Bash
  call is.
  A call in that shape whose words are one tool, neither `list` nor `help`,
  with one JSON object in its heredoc, is recorded as the harness call it
  stands for (AFK-7503, `src/lib/guardrails/afk-tool-harness.ts`):
  `mcp__harness__<tool>` with that object as its input, and `via:
  "afk-tool"` on the `tool_use` block. `mapKiroTool` maps a Kiro session's
  `run_command` so in the runner, `RunnerLink.deliver` maps a Claude Code
  message before it is stored or handed to the pump (the pump maps an
  in-process query's), and the fold maps an event stored before. So the
  stored events, the session screen, turn ends, the rest verdict, rule
  compliance, the store's reads by tool name and the SIEM export read it as
  the same call made over MCP. `afk-tool list`, `afk-tool help <tool>` and
  any other shape stay Bash calls.
- **afk-tool calls inside a compound command** (AFK-8206). A command in any
  other shape (`cd … &&`, a pipe, a redirect, a loop, several calls) stays
  one Bash call, judged by the hooks as Bash, and each `afk-tool` call it
  makes is recorded by the hub as it serves it: `RunnerLink.mcp`, on a call
  marked `x-afk-via: afk-tool`, writes an `sdk` assistant message holding
  its `tool_use` (`mcp__harness__<tool>`, the call's real arguments, `via:
  "afk-tool"`, id `afk-tool-<call id>` so a resend is one row, and `shell`,
  the Bash call's id) before it runs, then a `tool_result` with its answer.
  The link notes each shell call stored until its result (`noteShells`), and
  a call waits up to 3 s (`SHELL_WAIT`) for one naming `afk-tool` before it
  takes the latest open one, or none. A lone call, which the store already
  maps, is not recorded again; one recorded under no shell
  before its lone shell call arrived leaves that call a Bash call
  (`unplacedKept`). The session stores each record redacted and passes it
  to turn ends (`onShellCall`, set in `SessionRunner.attach`), and the fold
  draws the row inside its Bash row (`cc-in-shell`).
- **A server the CLI lost** (AFK-7271). Claude Code connects each MCP
  server once, as it starts, and never tries one again that failed then, so
  a CLI whose `initialize` timed out (15 Nov 2026's stall, AFK-7287) would
  have no harness tools for the life of its runner. Before passing the CLI
  each message from the hub, and at each turn's end, the runner reads
  `mcpServerStatus()` and reconnects each server it relays that reads
  `failed` (`McpMend` in `mcp-mend.ts`). The message waits for that mend for
  30 s at most, then goes on whatever came of it, and the input keeps its
  order behind it (`InputOrder`): a step that fails is logged, and the
  message after it still goes to the CLI (AFK-7566). Each attempt goes in the session's events as a `system`
  message of subtype `afk_mcp_mend`, naming the server and its status before
  and after. From the `hub` delivery at 12:12 UTC on 26 Nov 2026, which carried afk 717540f, whose runner image a cell's sessions take, a Kiro session is mended the same way (AFK-10257): its engine
  keeps each server's status as kiro-cli last pushed it (`_kiro/mcp/status`)
  and reconnects one by `_kiro/mcp/resetServer`, waiting up to 5 s for
  kiro-cli to report it again, since kiro-cli too never tries a server that
  failed to connect again by itself. A runner
  started before this change keeps its old code, and the same tools, until
  its session ends.
- **What it uses** (AFK-739). Every 10 s the runner samples its own process
  and its CLI's tree (resident memory, CPU time since the last sample) and
  once a minute posts them to `/api/runner/<id>/usage` under a run id minted
  at its start, keeping what a server did not take for the next report. Its
  last sample is taken before the reap, and the last report is handed over
  before it exits. See [Session resource use](../../session-resource-use.md).
- **A restart.** While the server is away, the outbox queues and every call
  is retried under its own id. The first hello a new server hears from a
  runner it does not know is adopted (`sessionStarts.adopt` →
  `LiveSession.adopt`). A Do's runner is not adopted where another Do on
  its todo is already live here (AFK-800). It is sent away, which shuts it
  down, and its row gets a `do_refused` event. Only a hello adopts (AFK-658). An `events`, `call`
  or `mcp` request from a runner the server has no link for is answered 409,
  which the runner waits out until its hello. That is because only the hello
  says whether a turn is under way: adopted from the outbox, a Do mid-Bash-call
  came back `idle`. A runner started from the `hub` delivery that carried AFK-11118's change at 08:12 UTC on 30 Nov 2026 says hello at most 10 s apart (`HELLO_MS`), where it said one every 2 s: it looks every 2 s (`HELLO_LOOK_MS`) and says one at that look where what it says has changed (its `seq` aside), the last wasn't taken, or any other route answered it 409 since (`helloDue` in `runner-channel.ts`), so such a 409, which a pulling runner's inbox poll meets at once from a server with no link for it, brings its hello within about two seconds. From that delivery its outbox also waits 100 ms after waking on an empty outbox before it posts (`OUTBOX_GATHER_MS`), so a burst the CLI writes goes in one batch. From the `hub` delivery that carried AFK-12558's change at 05:47 UTC on 2 Dec 2026, the CLI's `thinking_tokens` and `tool_progress` messages, which nothing in afk reads, wake no post of their own: each waits up to 5 s (`OUTBOX_WAIT_MS`, `waitsForCompany` in `runner-channel.ts`) and goes with the next entry that wakes the sender, in order. From the `hub` delivery that carried AFK-13190's change at 18:33 UTC on 8 Dec 2026, the server's answer to each outbox post also says whether a browser has the session on screen (`watched` in `EventsReply`, from `answerEvents` in `runner-events.ts`), and a runner started from that delivery, while the last answer said nobody does and everything it holds only streams (stream deltas and those counts), posts no sooner than 2 s after the oldest of it was queued (`OUTBOX_UNWATCHED_MS`); anything else it queues ends that wait, and an answer that doesn't say reads as watched. From the `hub` delivery that carried AFK-13779's change at 19:41 UTC on 15 Dec 2026, a runner started from that delivery, while the last answer said nobody watches, gathers everything it queues, not only what streams: it posts no sooner than 5 s after the oldest entry was queued (`OUTBOX_UNWATCHED_MS`), unless the outbox holds a turn's `result` or the stream's `end` (`endsGather`), or an MCP call carrying `afk-tool`'s mark comes (`hurry`, in `ServerChannel.mcp`), so the Bash call that made it is stored within `SHELL_WAIT` and the call is placed under it; each of those posts after `OUTBOX_GATHER_MS`. From the same AFK-13190 delivery the board's server answers those posts itself, ahead of Next's handling, through the hook `body-caps.ts` takes (`runner-events-before-next.ts`), where `runner-events-gate.ts` finds that the proxy would pass the post as that session's runner, by the same `whoIs` lookups (`gate-lookups.ts`); any other post goes on to Next as before. A turn adopted mid-way has its user line set to a note
  that afk restarted partway, so its rest verdict does not read the tail as a
  turn with no input. Its spec is built as a revive's is, while its
  runner's `mcp` requests still name the servers its CLI was spawned with:
  a client session's runner spawned before AFK-8603 asks for `docs`, and
  `RunnerLink.servedName` answers it from `harness`, the tool list's
  version with it, where the session serves no `docs`. Its screen state
  is put back from its config (`reopenScreen`), its Claude account is the
  one its spawn stored (`sessions.spawn_account_id`, AFK-1133), never its
  client's account now, so the provider guard, the spend and readings stamps,
  the refused-account stamp, the classifiers and the outbox's backfill all
  use the account the process runs on (a row from before resolves afresh; a
  revive always does). While the two differ the session view says "Running
  on X; its next start uses Y", from an `account` frame on the stream that
  is checked at each attach and each heartbeat, its status is the runner's
  (`busy` → `running`, else `idle`), and the outbox resumes after
  `sessions.runner_seq` (or after a gap the runner can no longer fill, said
  in the transcript as messages lost, where the board was put back behind
  it: AFK-711). Memory-only state is not carried and fails toward
  asking again, with three exceptions. The third is an idle session's
  end-of-turn reading (AFK-752): `adopt` reads it back from the newest
  `rest` event that no non-idle `status` follows (`lastRest`), with its read
  flag from `sessions.rest_read_seq` (written by `noteRestRead` as it turns
  true), and who read it from `sessions.rest_read_people` (AFK-1132). Nothing the reading armed is armed again but the finished hold:
  no push or close nudge. A reading of `finished` is held for what is left
  of the hold since the rest, and one past it ends at once (AFK-1088); where
  Dos had routed questions to it, `reclaimRoute` arms it instead, once it
  knows nothing still asks. The ask nudge is the one thing it does arm, worked out
  from the log so it is neither dropped nor sent twice (AFK-862, under
  the ask nudge above). A session adopted mid-turn is judged at that turn's end,
  as before. Its live background tasks are read back too (`lastTaskLevel`), by
  the CLI process each stored `init` names: the runner mints a key at each CLI
  spawn and stamps it on every `init` it forwards as `afk_cli_process`
  (AFK-9520), since Claude Code's `init` in a cell pod carries no
  `messaging_socket_path` ([The rest verdict](../states-and-the-rest-verdict/the-rest-verdict-why-a-session-stopped.md)). One is presence (AFK-741): whether the
  user is in the turn (`presentFor`, `typedIntoTurn`, `lastTurnUsers`) is
  written to `sessions.presence_*` at every change and at each start
  (`TurnPresence`, AFK-1107, the one writer of presence, chained so writes
  land in order), and `adopt` reads it
  back first, before the runner is bound and can retry. The other is the
  route hold (AFK-673). Every wake
  that sets `wokenByRoute` (`wakeForRoute`) writes a `route_woken` event, and
  `adopt` reads the flag back with `routeHoldOf`, so an origin or role woken
  to answer is still only answering on the new server. `reviveLost`, for a
  session whose runner did not survive, reads it before its revive and wakes
  for the route again. Once the restart's
  runners have said hello (`ADOPT_SETTLE_MS`),
  `reclaimRoute` rebuilds `revivedBy`. It takes the live, non-idle Dos on the
  todos whose `questions_routed` batches reached it since the user
  last spoke, but, since 06:58 UTC on 27 Nov 2026 (AFK-10854), no Do
  `starting`. It then ends the origin, through `endIfReleased`, if
  nothing holds it. A card on screen is posed again when the runner retries its
  call. The card the last server held is closed in the log first: `adopt`
  writes `permission_resolved` with `replaced: true` (neither a yes nor a
  no) for the session's newest unanswered request (`openPermissionRequest`),
  and the transcript draws it as asked again after afk restarted (AFK-703).
  The fold also marks any unanswered request replaced when a later one
  arrives, since a session has one card slot. A card never outlives the
  process that asked it (AFK-817): at a session's end (End, or its process
  ending on its own) and as `start` brings a new process up, the session
  writes `permission_resolved` with `gone: true` for a request still open
  (the card slot's `retire`), and the fold closes any card still open at a `status`
  of `ended`, `error` or `starting`, so a log from before heals too. A gone
  card is neither a yes nor a no, is never drawn as pending, and reads
  "went unanswered, and can't be answered now". A `canUseTool` card whose
  call the CLI cancels (an interrupt, a runner gone) closes as gone the same
  way. Every one of these ends goes through one close path, the card slot's
  (`CardSlot` in `card-slot.ts`, one per `LiveSession`, AFK-1109), which is
  the only writer of `permission_resolved`: an answer, or a stepped-away
  store, is written before the slot lets go, so a press while the store is
  down fails and leaves the card answerable; an interrupt, an End or a drop
  lets the call go whatever the store says. Which cards an interrupt turns
  down (`inProcess`), which run the card clock, and how each is stored are
  the tool's row (`cardRowOf`), so a new card kind is a row. The composer's
  Stop shows while a card waits too, wherever the composer is on screen. A runner's link falls back to the
  last entry it stored when a delivery's store fails (`stored`), so the
  resend is taken rather than skipped and waited on forever. Metrics' `waitsOf` closes
  a card's wait at the session's next card. A question card is closed the
  same way: where the log's last `grill` event still draws one
  (`openGrill`), `adopt` writes `grill: null` before the retry, which draws
  it again. A re-posed `ask_questions` goes back on the slot in a turn the
  user is in, and is stored as a card (the Do parking on it) in a turn they
  are not, as it would have been before the restart. From the `hub` delivery
  that carried AFK-13834's change at 19:41 UTC on 15 Dec 2026, a question never outlives its process
  either: as its process ends (`endWithProcess`, beside the card slot's
  `retire`) the session empties its queue, so a press on the dead life is
  refused, and writes `grill: null` where the log still draws one, unless a
  revive already holds the id in the live map; and `start` writes it before
  the new process can ask (`closeDeadGrill`). A press the server answers 409
  or 410 takes that question down in the browser, which says the card's gone
  in afk's words (`CARD_GONE`), and a person whose live answer the queue
  takes joins the turn (`TurnPresence.answeredLive`), so the questions after
  it reach them live.
- **End.** End, `close_todo`'s finish and a park close the prompt stream as
  before, and the runner passes that on. The CLI exits, the runner reaps,
  sends its end, and exits. Applying the end clears the token, so a runner
  still saying hello is refused and goes. A closed link whose end has not
  been applied within a minute (`CLOSE_GRACE_MS`) is retired anyway: a
  session ended by hand stops reading its stream, and a link left registered
  is what a revive used to trip over (AFK-819).
- **The protocol.** Both ends speak `RUNNER_PROTOCOL` (`runner-protocol.ts`; 1 today).
  - Every `/api/runner/<id>/…` route answers 400 to any other number (`runner-routes.ts`).
  - A runner keeps running the release that started its session for as long as it lives. So raising the number would refuse every live runner's calls at once. Its hellos would then go unheard until it leaves, half an hour later (`UNHEARD_MS`).
  - So far every change has been additive instead: an optional field, with a fallback for a server from before (`HelloReply.tools`, `MemoryExchange.since`, `hello.pull`, `hello.server`: a pulling runner's `AFK_SERVER`, which `get_context` moves afk's origin to for its session, AFK-6160).
  - Only comments say an older runner is still adopted; no test checks it.
- **A runner that dies** (killed, crashed, or gone after half an hour of
  unanswered hellos) is noticed by the link's pid check within two seconds
  (`RunnerLink.died`), and the session reads `error` ("its runner died").
  A pod's runner has no pid here, so it is lost once it goes 90 s unheard
  (`PULL_SILENT_MS`). Silence while the agent in its cell is away doesn't
  count, for up to 10 minutes, and the runner has its 90 s again from the
  agent's return (AFK-7770). `session-wire.ts` wires the excuse from
  `cells/agent-gap.ts` at boot (`wireRunnerSilence`); from the `hub`
  delivery that carried AFK-11079's change at 08:12 UTC on 30 Nov 2026 it does so through
  `session-core-wire.ts`, which it loads, and which the session manager's
  tests load without the tool catalogue. It is kept on
  globalThis, since the hello route's bundle has its own copy of
  `runner-link.ts`, whose links adopt every runner across a restart.
  One that dies while the server is down is revived at the next boot (above).
  One that dies while the server runs, with work in hand (mid-turn, or idle
  waiting on a real background task), is revived too (AFK-2837): its pump
  hands it to `sessionRevives.reviveDied`, which waits until a session can
  start (the store answering, OpenBao holding afk's own secrets, the kill
  switch released), trying at most a minute apart for 12 hours, and revives
  it under its own row through `reviveLost`'s reach, with a `runner_lost`
  event (`cause: "runner_died"`) and words saying its runner exited while afk
  kept running (`RUNNER_DIED_MESSAGE`). Before each try it reads what happened
  since the death (`sessionEndedSince`), and leaves the session as it stands
  where a person ended it, it is live again, another Do holds its todo or
  the todo closed. A session so revived whose runner dies again within ten
  minutes is left `error`, so a runner that cannot stay up is not revived in
  a loop. From the `hub` delivery that carried AFK-11809's change at 08:12 UTC on 30 Nov 2026, such a
  death is left only once `RUNNER_REVIVE.moveHeldMs` (2 minutes) has passed
  since it with no word of a move from the session's cell: `quietMove` looks
  for the move every `firstMs` (5 s), and a move found revives the session as
  a move. The wait stops at once, leaving the session as it stands, where a
  person ended it, it lives again or a later death of it has tries of its
  own (`runnerDeaths`). From the `hub` delivery that carried AFK-12911's
  change at 18:25 UTC on 4 Dec 2026, that wait is `awaitedMove`, and a runner stopped by a signal
  (the link's `podGone`, passed to `reviveDied`) with no move held at its
  first try waits the same way before that try, ahead of its stall and
  full-disk reads: a move found revives it as the move, at what the move
  asks, a window with none as a plain death, and a stop revives nothing. Meanwhile its row reads `error`, so the Inbox's stuck
  item says it died again after its revive for up to those 2 minutes. An End, a rest, a take or a replace never reaches it: each sets the
  session's state before the runner goes.
- **A store outage** (afk-pg failing over, Colima's VM gone). A runner
  leaves once no server has taken a hello for half an hour (`UNHEARD_MS` in
  `runner-channel.ts`), as all 17 live sessions did on 26 Oct 2026, when the
  gate needed the store. Now a hello from a
  runner this server holds a link for passes the gate on that match alone
  (AFK-2837): `whoIs` asks the proxy's `heldRunner`, runner-auth's
  constant-time compare against the held-links map (`heldLinks`), before the
  Mac's person or the token's hash is read. The route's `authorise` matches
  the live link in memory too, and `heard` writes only when a pid or port
  changes, so the hello answers through the outage and the runner stays.
  Its events, calls and MCP still fail meanwhile, which it waits out, and
  its turn carries on once the store answers. Only the hello passes so. On a
  hub, a runner must also come from the cell that serves its client
  (`runnerInCell`, a store read). So there the hello passes without the store
  only with the cell token `runnerInCell` last verified for that link
  (AFK-2960): the proxy's `heldInCell`, on the door's `machines` route. The
  record is runner-auth's WeakMap, keyed by the held link, so it retires
  with the link. `forgetSessionCells`, run when a client moves, and a cell's
  `forgetIdentity` each void every record, and a check that a forget
  overtook reads again. A hub's sessions
  therefore stay through an outage as a Mac's do. Only a hello from a link
  whose cell was never verified, or was voided by a move during the outage,
  still leaves at half an hour. A runner that leaves, or dies, is seen gone by its link's
  watcher, but the link's own writes wait on the store, so its session ends
  and is revived (above) once the store answers, under its own row.
- No session runs in the server's own process (AFK-667).
