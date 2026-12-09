<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Writing for agents: how preambles and skills are written" (7b29a826-c9d6-4327-9c9e-4c0a9fc020f1); change it there. -->

# Writing for agents: how preambles and skills are written

The platform's agent-facing prose — `src/lib/preambles.ts`, the skills under
`plugin/afk/skills/`, and the description of every tool it serves — is one body
of writing in three packaging formats. This is the standard it is held to.

It is guidance, not a record. Where a rule below was learned the hard way the
todo is named in parentheses; `search_todos` reaches the episode, and this
document carries only what came out of it.

Source: [writing-for-agents](https://github.com/mattpocock/skills/tree/main/skills/productivity/writing-for-agents)
(`SKILL.md` + `SKILL-MECHANICS.md`).

## The organising cut

**A preamble states what is true of the session; a skill states what to do.**

This follows from the cost asymmetry:

| | Preamble | Skill |
|---|---|---|
| Loaded | unconditionally, every session, every turn | its description always; its body when it fires |
| Unloadable | never | n/a |
| Cost of a wasted word | every turn of every session at that altitude | one description line |

A preamble is therefore the *most* expensive prose in the system and earns
**harder** pruning than a skill body, not the same treatment. What does transfer
from skill-writing is the step/reference split and explicit completion criteria
— `do-todo`'s "Done when…" register is the model.

So: a procedure only some sessions run belongs in the skill that runs it. The
preamble carries the altitude, the routing, and the invariants that hold whether
or not any skill is ever invoked.

A Do session's card is the worked example of the cut falling both ways. That
the session owns a card, and how it waits places the card, has to survive every
step, so `DO_ON_THE_BOARD_RULE` states it in the preamble. Which wait fits a
moment (proof on a clock, an event, the outside world) names that moment, so
`afk:do-todo` says it, at step 5, where waiting happens. Until AFK-574 the
cut fell the same way for `set_stage`: the preamble said the card was where the
session said it was, and the skill said when to send `design` and `implement`.

### The test that catches a mis-filing

A sentence can be phrased as a fact and still be a step. **If it names a moment
and an obligation at that moment, it is a procedure**, and it belongs in the
skill that reaches the moment — however factual its grammar.

The instance: an altitude rule carrying *"you sweep those into todos before you
finish"* read as a fact and behaved as an end-of-session instruction, so every
session arrived at the close holding an obligation to produce a list — and
filled it (TODO-135).

### A bar the session sets for itself is not a bar

Sharpening the wording of a self-assessed test does not change the assessor. A
rule that says *"file only what you genuinely want done"*, or *"search before
you file"*, is satisfied by the session believing it has — with nothing checking
what the search returned.

The repair is to put someone on the other side of the gate. The loose-ends rule
now makes a session name, beside each thing it held, the nearest existing todo
`search_todos` turned up or an explicit "nothing near", and put them to the user
one at a time. That clause is what does the work: it converts a step into
evidence, so the search has a reader (AFK-89).

Split the ownership when a rule spans a moment. `LOOSE_ENDS_RULE` owns *what*
and *whether*; `do-todo` owns *when*, in one pointing sentence. A meaning spread
thin across three sites, none of them wrong, is the extraction lever failing in
its other direction.

### The mention is not the mandate

Naming a destination for follow-up work does make a model more likely to
produce some. Three effects converge on prose of this shape, each measured
outside this corpus:

- **Overcorrection.** Handed correct code and asked whether it conforms, adding
  an explanation step and a *propose-a-fix* step collapses accuracy — opening a
  repair channel makes a model manufacture defects to send down it
  ([arXiv 2508.12358](https://arxiv.org/html/2508.12358v1)). `add_todo` is a
  repair channel.
- **Intrinsic over-calling.** Unnecessary tool invocation is driven by models
  underestimating that their own output is already sufficient
  ([arXiv 2605.18882](https://arxiv.org/html/2605.18882v1),
  [arXiv 2604.19749](https://arxiv.org/html/2604.19749v1)). The tool's presence
  drives the call, not the sentence naming it — which is why deleting the
  sentence would not delete the behaviour.
- **Presupposition compliance.** Models answer a question's premise rather than
  challenge it ([arXiv 2504.06438](https://arxiv.org/html/2504.06438)). *"The
  loose ends you held come out here"* presupposes a non-empty list.

**Silence is not the remedy**, because the model's prior is to close a task with
next steps: remove the destination and they land in prose, a code comment, or a
`TODO.md` — the failure the rule exists to stop. What earns deletion is a
sentence that *schedules* a review of loose ends; never the guardrail naming
where intent may not live (AFK-90).

## The levers

- **Every sentence beats the default.** An instruction the model already obeys
  pays context to say nothing. When a sentence fails, delete the whole sentence
  rather than trim words from it.

- **One meaning, one place.** Shared blocks are named consts — `PLATFORM_MODEL`,
  `PRODUCT_ALTITUDE`, `LOOSE_ENDS_RULE`, `PRODUCT_DOCS_RULE`, `DOC_REACH_RULE`,
  `DOC_FOLDER_RULE`, `DOC_MARKDOWN_RULE`, `DOC_WRITING_RULE`, `ON_ACTIVITY_RULE`,
  `INTENT_ON_TODOS_RULE`.
  The same rule stated at two altitudes is a const waiting to be extracted.

- **Deletion is not the inverse of extraction.** Before deleting a sentence as
  already-stated-elsewhere, read the sentence it defers to and check it carries
  the same bar. *One meaning, one place* is a rule about duplication; it is not
  a licence to delete the stronger of two statements and keep the weaker. Note
  what cannot catch this: the standing bar asserts structure, never wording, so
  a rewrite that drops a load-bearing sentence passes every guard. The defence
  is this document being read.

- **Prompt the positive.** A prohibition drags the forbidden behaviour into
  context and makes it *more* available. State the target behaviour instead. A
  ban earns its place only as a guardrail with no positive phrasing, and then it
  is paired with the target it protects ("unfinished intent lives on the todo
  list and nowhere else — never a `TODO.md`").

- **A number stated to an agent is a target, and a norm beside it did not stop
  that.** A cap answers "how much may I write?" and nothing answers "how much
  should I?", so the cap answers both. AFK-126 measured the anchoring and
  predicted a norm beside the number would lift it; AFK-389 measured that it
  did not — the share of bodies at the cap nearly tripled after the norm
  landed. Measured, below.

  So where a field needs a bound, keep the bound **unstated**: state what the
  field is *for*, and let a guard far above any real write refuse only the
  accident (a document pasted whole) with the arithmetic rejection
  `cappedText` defined. `todoBodySchema` is the worked example since AFK-389:
  the hint carries no number, the served schema carries no `maxLength`
  (`guardedText` is a refinement, which JSON Schema cannot express), and the
  20,000 lives only in `TODO_BODY_MAX` and its rejection.

  A product's `askSchema` is the other way this resolves: AFK-373 dropped its
  cap entirely once the field's real norm turned out to be "markdown, at any
  length". Not every number earns a guard; some earn deletion.

  A norm, where one is stated, is qualitative on purpose. A number in the norm
  is a second target, lower down.

  **Titles grew another way, and the lever was the same.** Agent-written todo
  titles doubled in a month: a weekly median of 80 characters in early
  September, then 150 by October, against about 40 for titles a person filed.
  This time they weren't piling up at the cap of 200, the way bodies had at
  theirs. Most sat between 130 and 170. Sessions write the next title like the
  ones they've just read in listings and briefings, and they never see one
  truncated on a row. Nothing told them otherwise, because the hint said only
  "the line the board shows" and `add_todo` called one line the norm. So
  growth by imitation has the same fix as growth by anchoring: each title field
  says what a title is for, the headline its row shows, and leaves the how,
  the where and the done-when to the body. Since AFK-1353 the todo, epic,
  exploration and draft titles are served that way, bounded by `guardedText`
  with no `maxLength`. Since AFK-1359 so are `create_doc`'s and `update_doc`'s
  (`docTitleSchema`, the Docs tree, guarded at 120), though doc titles had
  never bunched near that number. `catalogue.test.ts` checks each of them for
  that. A field's words fade against the titles a session reads all day, so
  the tools that write a title answer with what the row that shows it cuts
  (`title-cut.ts`, AFK-5950). Since AFK-9452 that answer asks for an act:
  where Plan's row on a laptop cuts the title over the two lines it wraps a
  title to (AFK-5951), `add_todo`, `update_todo`, `create_epic` and
  `update_epic` lead their answer with `retitle`, one sentence that shows the
  title cut with "…" and asks for a headline with `update_todo` or
  `update_epic` before the filer goes on; `set_title` does the same where the
  Explorations list cuts a name. A title that shows whole gets no `retitle`,
  and nothing else is said of it: the cut alone read as a result to note, and
  a desk's "shows whole" as approval. It never says a number, which would
  become the target.
  Beside it, since AFK-6489, the tools that write prose a person reads answer
  with the possessive chains they were handed (`voice`, from `tools/voice.ts`):
  each chain in the words around it, and one line naming the tool that
  rewrites it, with no count.

- **A habit of style shows more in what agents write than in what they are
  briefed with, and a rule in the briefing alone did not change it.** Possessive
  chains ("its Inbox row's subject", "the cell's Zot's mirrors") were what
  Laurence found grated most (AFK-1701). Against technical writing by people,
  at about 0.04 chains per 1,000 words, afk's prompts carried 0.46, its screens
  0.17 and the documents agents wrote 1.32. Agents wrote more chains than they
  were shown. Todo titles packed in the most, because a possessive is the
  cheapest way to save a word. So the brief states the behaviour in words
  (`CHAIN_RULE`, every altitude, AFK-1712), with no number, and gives two
  before-and-after pairs that restructure the phrase, so a session doesn't
  trade a chain of 's for a chain of "of". The prompts and screens were held
  to it too, because sessions imitate what they read. `possessive-chains.ts`
  is the one detector, and `scripts/possessive-count.mts` counts what agents
  wrote in a window. Its before, over 7–20 Oct 2026: 0.76 chains and 45
  possessives per 1,000 words across todo titles, bodies, documents and stored
  questions (titles 1.56 chains). AFK-1713 read it back over 23 Oct–5 Nov:
  0.77 chains, with chains per 100 possessives at 1.68 in both windows, and
  titles, which copy nothing old, rose most (1.99). A rule read once at the
  start of a long briefing doesn't reach the moment of writing, as AFK-5950
  found for title length. The briefing rule stands, and since AFK-6489 the
  feedback at write time that AFK-5950 gave titles reaches chains too. Every
  tool that writes text a person reads (`add_todo`, `update_todo`,
  `edit_todo`, `create_doc`, `update_doc`, `edit_doc`, `ask_questions`,
  `create_epic`, `update_epic`, `set_title`, `file_ask`,
  `show_ask_working`, `file_trust`, `draft_amendment`, `propose`,
  `add_slide`, `edit_slide`, `add_journey`, `update_journey`,
  `set_acceptance`, `comment_on_issue`) answers with a `voice` field, named for the voice so
  AFK-3589 can add things written as people: each chain the call added, in the
  words around it, and a `rewrite` line naming the tool that rewrites it. The
  call always succeeds. Only the writer's own chains count: an edit reads its
  `new_string` less what `old_string` had, a replacement only what the old text
  lacked, and code spans, fenced blocks, block quotes and double-quoted text are
  skipped (`proseOnly`). `ask_questions` warns of a text only the first time a
  session sends it, since a refill must repeat its questions word for word.
  Where that first answer is the hand-back before storing, nothing is stored
  yet, so its line (`unstored`) says to reword before sending the batch
  again, and the reworded text is warned in its turn (AFK-10442); every other
  answer says not to reword. Text that has left afk
  (`comment_on_issue`, `add_todo` on an unmanaged product) is told not to be
  sent again. AFK-6490 read it back over 11–25 Nov 2026: chains that stand fell
  from 0.64 to 0.15 per 1,000 words, by four fifths or more in titles, bodies
  and documents. Chains as first written barely moved (0.75 to 0.63), so the
  warning works because agents act on it, not because it changes how they
  draft. 93% of todo and document warnings were followed by an edit, at an
  estimated $7 to $8 a day. Stored questions fell least (0.50 to 0.43), since
  at the hand-back before storing the warning said not to reword, until
  AFK-10442.
  Since AFK-7231 the same field names an item for a person called a card
  (rule 5 of the voice): `cards`, each in the words around it, and a
  `cardRewrite` line giving the labels the Inbox shows (a Question, a
  Command, an Amendment, an Ask, a Delivery, a Still, a Journey, a First
  draft, a Loose end) and the tool that rewrites it (`CARD_REWRITES`).
  Laurence read "your card" as a bank card. A card stays silent after a
  capitalised name ("the Credentials card", "its Activity card"), in a
  sentence naming Activity, Settings, Overview, Kick-off or Plan, and as a
  bank card. `request_command` carries the field too, over its title, why,
  `why_yours` and `tried`. No tool carries a reply to a person, so every
  briefing also hears `INBOX_LABEL_RULE` beside `THING_RULE`.
  The third rule, things written as things (`THING_RULE`, every altitude,
  AFK-3588, widened by AFK-3601), is stated the same way. What first grated
  was "its"; AFK-3601 traced it to anthropomorphism, todos, cards and rows
  written as people who own, keep, say and wait, since a thing written as an
  actor is soon written as an owner. A rule on "its" alone would have taken the
  word out and kept the habit, as the first example pairs did ("Each item keeps
  the same place"). So the brief keeps verbs of people for people and the
  agents who act, gives pairs that rewrite the sentence, and names the passive
  as the over-correction. No test holds text to it, since the line is a
  reading. `possessive-count.mts` counts things written as people beside "its"
  (a word not a person's, then a verb of people), and `--source` counts afk's
  own text in the tree, for a before and after around a rewrite. AFK-3589
  reads it back.

- **A checklist of things to state produces a section per item.** Name three
  things a body must carry and it comes back with three headings; grill down
  four angles and the headings become four. A report then fills whatever budget
  it has, because a heading with two lines under it reads unfinished. Learned
  on the hand-off contract the line's passes kept, which went with the line
  (AFK-126, AFK-154).

- **Cache nothing the environment states.** Tool schemas are already in context.
  A roster of tool names restates them and goes stale. Name a tool where the
  routing needs it; leave the catalogue to the catalogue.

  **The store is that environment too, and a listing is the same cache.** A
  block of rows the tools can produce on demand — the open todos, a doc tree —
  is a copy of a lookup one tool call away, paid for on every turn whether or
  not the session looks. State the *count*, which is the fact that the list
  exists and cannot be got cheaper, and route to the tool for the rows.
  `assembleProductContext` is the worked example: `Todos: N open, M closed.`
  plus one clause in the preamble, where a full listing had been kilobytes
  (TODO-112). A clause for scheduled todos joins the count only when there are
  some (AFK-153). A count moves, though, and a briefing that moves is written to
  the prompt cache afresh by every session. So a Verify, started about six times
  an hour on one product, gets no counts at all (`counts: false`, AFK-8821), and
  its briefing names nothing of its own round; its brief does.

  What makes this safe is that the routing sits beside the action that needs it
  — the pointer to `search_todos` lives inside the loose-ends rule, at the
  moment a session files one, not in a preamble-wide catalogue. The
  counter-argument, that an agent which cannot see a list will not think to
  search it, is answered by that placement rather than by carrying the list.

- **Where two tools do the same job at different grain, the coarse one names
  the fine one.** The cache lever says to leave the catalogue to the
  catalogue, and it holds — but a session that has found one complete
  description does not go looking for a second. `edit_doc` had been served for
  a week when a session with a one-paragraph correction for a 63,000-character
  document held `update_doc`'s schema, read an honest and complete account of
  wholesale replacement, judged reproducing all of it too risky, and filed the
  correction as a todo instead. `edit_doc`'s own description said "reach for
  this first", which reaches only a session that already found `edit_doc`.

  So the pointer sits on the tool being *replaced*, where the session that
  needs it is already reading — and it is a routing sentence, not a catalogue:
  one clause naming the sibling, with the sibling's schema saying the rest.
  This is the second capability nothing pointed at that went undiscovered
  (AFK-19 was the first, and cost seventeen documents relocated by hand), so
  the pairing is a guard rather than a habit (AFK-140).

- **A tool description is a preamble you cannot unload.** It is unscopable to a
  mode, and once loaded it **outranks the preamble by construction** — the
  schema is prose somebody wrote, and the agent reads it in the same context. So
  a pass that moves a rule through `preambles.ts` and the skills has not finished
  until it has read the schemas that state the same rule.

  **But "once loaded" is doing work: a harness tool's description is not always
  in context.** The SDK defers MCP tools behind ToolSearch, so a session holds
  only the name until it loads the schema. A rule a session needs at a moment
  it is not already holding the tool belongs in the preamble. The measured
  instance: "card answers can authorise a blocked action" went into
  `ask_questions`' description first. A live session that hit a classifier
  block mid-task had never loaded the tool, and told the user to add a Bash
  permission rule. The rule now lives in `CARD_CONSENT_RULE` (AFK-162).

  A description cannot simply defer to the preamble, either: a session that has
  loaded the tool is about to call it, and should read the bar where it acts. So
  `add_todo` states where unfinished intent lives (AFK-91), and so does every
  surface that serves it, from `INTENT_ON_TODOS_RULE`: `LOOSE_ENDS_RULE` for a
  product's sessions, `clientDocsPreamble` for a client's, and
  `FRONT_DOOR_PREAMBLE` for the HTTP front door, which has no briefing. That
  surface's preamble is the MCP `instructions` its `initialize` answers with:
  Claude Code loads a server's instructions at session start while it defers
  the tools, and caps them at 4,096 characters (`mcp-rpc.ts`, AFK-166).

  **Which rules move, and which stay.** AFK-166 read every description afk
  serves for a rule whose trigger is a situation rather than the call itself.
  Most stay where they are, for one of two reasons. A rule that matters only
  while calling is read at the right moment. And a capability is found by its
  name or by ToolSearch, which matches descriptions: `research` when web
  search fails, `read_session` for what another session asked or did (AFK-425),
  `query_history` for another session's raw record, `request_command`
  for a secret only the user holds. What moves is what a session would never
  search for: a prohibition (never a TODO.md), a consent (`CARD_CONSENT_RULE`),
  and an obligation that falls due while it holds a different tool. The worked
  example of the last is `export_docs`, due right after an `edit_doc`. From 18
  Oct to 19 Oct 2026, 16 of 51 Dos that edited an exported document and landed
  ran it, so a repo whose checkout carries `docs/store/` said so in its
  briefing (`context.ts`). Since AFK-1463 the obligation is gone, not moved:
  the lander re-exports and lands the copy itself, and the briefing's line
  says to leave it alone. One candidate was measured and declined.
  `SCREEN_RULE` and `SIMULATOR_RULE` reach only a Do, through `HAND_RULE`. Over
  the transcripts from 8 to 19 Oct, outside the Dos, `open -a Simulator`,
  `xcodebuild` or a headed browser showed up in about one session in a
  hundred. That is too few to pay roughly 400 words on every turn of every
  exploration and role.

- **A nested argument's prose never arrives.** The bar reads an argument's own
  `describe` because it is prose an agent reads too — and that holds only for a
  *top-level* argument. An array element's field metadata does not survive the
  SDK's zod-to-JSON-Schema conversion: the `.describe()` is gone and the `.max()`
  with it. So a hint or a cap on a nested field is written for the code reader
  only. Put it in the tool's own description, which does reach the agent, keep
  whatever the server enforces on the field, and make the rejection carry the
  number. Whoever adds the surface's second nested schema should check what the
  agent actually receives rather than what zod was told — the guard cannot tell
  the difference (AFK-93).

  **And a top-level argument's prose goes the same way if a wrapper is applied
  after it.** `.optional()` returns a fresh schema inheriting no description,
  so `z.string().describe(hint).optional()` publishes an argument with no prose
  at all — which is how `update_todo`'s title shipped silent for the length of
  one commit. Describe last, as `todoBodySchema` does. Nothing about it shows
  in the source: the types check, every other test passes, and only the
  `.description` on the field the surface actually publishes says so.
  `catalogue.test.ts` reads exactly that, for every tool that takes a todo
  title (AFK-133).

- **Disclose behind a pointer what only some branches need.** Inline what every
  branch needs. `domain-modeling/ADR-FORMAT.md` and `design/REVIEW.md` are the shape: a `SKILL.md` names
  the file, and only a session that reaches the moment of writing one pays for
  the format.

- **Leading words.** The corpus is strong here and it is worth protecting —
  *altitude*, *walk-up*, *ball of mud*, *loose end*. A repeated token accumulates
  a distributed definition; a repeated *meaning* is duplication. They are
  opposites, not the same move.

  **And a token is only worth protecting while its meaning holds.** "Loose ends
  drain into todos" was on this list and was retired when a loose end became
  something triaged *before* it becomes a todo: a familiar token carrying a
  meaning it no longer has is worse than a new phrase, because it reads as
  settled. When one is retired, every site carrying it moves with it — comments
  and user-facing hints included.

## The standing bar

`src/lib/agent-prose.test.ts` guards what a machine can check across the whole
corpus. It asserts structure, never wording — a deliberate rewrite passes.

- every skill named resolves on disk. No built-in is excepted: every skill a
  session is given is afk's own. Claude Code's `design` left with AFK-822, when
  it became the user's command alone, and `artifact-design` and
  `artifact-capabilities` left with the Artifact tool (AFK-850); sessions draw
  with afk's own `afk:design` since AFK-847
- every relative markdown link resolves
- nothing an agent is told chains possessives, and neither does any string
  or JSX text in `src/components` and `src/app` (`possessiveChains`, AFK-1712);
  `CHAIN_RULE` alone is skipped, since it quotes the chains it names
- every backticked `snake_case` token is a tool the platform serves, with
  non-tools listed explicitly (`NOT_A_TOOL`) so a new one is a decision rather
  than a silent pass. A wake names its tools bare ("call catch_up_main"), so in
  the wake and guardrail texts every *bare* `snake_case` word is held to the
  same, with a short second list (`NOT_A_TOOL_BARE`) for Playwright's tools and
  the arguments they spell (AFK-1795). Literal types (union keys such as
  `mid_turn`) are not read, nor `RETIRED_WAKE_TASKS`, which no agent is sent
  again. "Serves" is what `everySurface()` and the seats serve, not a regex
  over `defTool`, so a defined tool no surface hands out does not count
- each seat names only tools it is served (AFK-2019). A tool its own words name
  — its composed briefing, the skills its profile offers and the wakes it
  hears, backticked or bare — is one that seat is served, or a mention listed
  in `SAID_OF_ANOTHER` by the words around it, a sentence that names another
  seat's tool and says so ("Where you are the Security lead, …"). Descriptions
  are held only to the catalogue, since a tool is described alike on every seat
  that holds it. And a seat's briefing or wakes point only at skills its profile
  offers
- every wake declaration that names a tool says which seats hear it
  (`WAKE_HEARERS`, beside the corpus, since `wakes.ts` keeps only words); one
  with no entry fails rather than defaulting to every seat
- any paragraph appearing in two builders must be one of the exported shared
  consts
- a word ceiling per seat, measured on its composed briefing, a 260-character description per skill,
  and a word ceiling per skill document (each raise and its reason in the comment above its test) — every `.md` in a skill's folder,
  so `afk:design` discloses its review behind `REVIEW.md` rather than carrying
  it in `SKILL.md`
- every tool that replaces a whole text names the surgical one beside it
  (`update_doc`/`edit_doc`, `update_todo`/`edit_todo`) and serves it on the
  same surface, so the pointer never names a tool the surface does not have
- the corpus carries every seat and every format, so no guard above can pass on nothing —
  the tool descriptions reach the file through factory calls rather than a
  directory listing, which is the way that empties silently, and because a
  description is *assembled* (`add_todo` alone reaches an agent in two wordings,
  only one of them a string literal you could have grepped)

Each guard was verified to fail against an injected fault rather than trusted to
pass. Add one the same way.

**What the corpus reaches, and what it doesn't.** It is one list,
`corpus()` in `agent-prose.corpus.ts` (AFK-2019), each text with the seat that
hears it. A seat's own words come from `seat-briefings.ts`, which composes every
seat's briefing with the builders the specs call on a fixture product: the
front door, a client exploration, an exploration, both passes, a Do with the
Click ops switch off and one with it on (`do`, `do-click-ops`, AFK-10228), a Do on afk with the go-ahead check and `staging_steps` (`do-afk`, AFK-13477), a
Verify of each kind as a seat of its own (`verify` for a change, `plan-verify`,
`range-verify`), each on the tools its kind is served, with its one skill and
its own wake (AFK-8470), each role, and the ops manager with the switch on
(`ops-click-ops`), with its readiness wake. That briefing carries `ROLE_COPY` and its served set,
the real `assembleProductContext`, who's who and the role extras. Beside it come
the seat's skills, every `.md` in each skill's folder, and its wakes. Heard by
no one seat: every served description, its arguments walked through
`z.toJSONSchema` to any depth, and the literals of `preambles.ts`, `walls.ts`
and `context.ts`, every branch of them. The chain guard reads the literals of
`session-manager.ts` and the modules split out of it besides
(`SESSION_MANAGER_FILES`). Its tool half (`toolProse()`)
reads `everySurface()` (`tools/whole-catalogue.ts`, AFK-1110): the store-wide
front door, a client session's surface, and every product seat in `PROBES` —
an exploration, a Do and each standing role with its role on, with every
channel wired. So the channel-gated tools (`ask_questions`, `request_command`,
`rest_until`, `wait_for`, `answer_questions`) and every role's own tools are
read too. Its wake half (`wakeProse()`, AFK-1100, AFK-1635) reads every text
`src/lib/wakes.ts` exports — the platform's wakes and other platform turns, the
`*_TASK`, `*_RULE` and `*_PROMPT` constants — as the agent receives it, and
every string and template literal in the file through TypeScript's AST
(`literalProse()`), so a builder that takes the moment's specifics
(`amendmentsAnsweredTask`, `driftTask`, `sittingAnswersMessage`) is read whole,
each substitution standing as "…". It never reads the file's comments, which
name tables and columns no agent is shown. `wakes.test.ts` holds the other
half: every fixed task the module exports is registered, because `defineWake`
is the only way one is declared.

Every platform turn is written in `wakes.ts` or `preambles.ts`, apart from the
guardrail file's (AFK-1635). `guardrails/hold.ts`'s verdict task and
settled messages stay where `.afk/guardrails.yaml` holds them, and the
corpus reads only their task builders' literals, by name (`GUARDRAIL_TEXTS`).
`delivery/verdicts.ts` wrote the commit review wake until AFK-1751 retired it.
Nothing can be written anywhere else. `sendPlatformMessage`'s text and
`wakeRole`'s task take a `PlatformText` (`platform-text.ts`), and
`wakes.test.ts` fails on any `platformText(` or `as PlatformText` outside
those three files, so a turn
written in another module fails the typecheck. A builder whose facts need the
store takes them as arguments, since client components import `wakes.ts`.
`driftTask` takes `lander.ts`'s `driftError`, and the sitting's messages take
slide numbers. A Do's first prompt (`doFirstPrompt`) and `HANDED_BACK_MESSAGE`
live there too, though they reach a session by the user-message route, which
isn't branded, since it carries people's words.

The skill check in `job-profiles.test.ts` reads the registered tasks, plus
the Do kickoff, which it names by hand.

The words a tool's answer gives back, its refusals and `next` hints, are read
as kind `handler` (`handlerProse()`, AFK-2577): every string and template
literal inside each `defTool` handler under `src/lib/tools/`, and inside each
function and top-level constant of the same file the handler names, followed
through the names those use: `POLICY_DECLINED` in `tools/docs.ts` and
`NO_STOP_LINE` in `tools/rest.ts` among them. A name the handler imports from
another module under `src/lib/tools/`, such as `EPIC_RETIRED` from
`epic-retired.ts`, is followed into that module the same way, re-exports
included, and its words are read where that module writes them (AFK-8186).
A name a module under `src/lib/tools/` imports from any other module under
`src/` is followed one hop into that module, with the names that module
declares or re-exports, as `wikiAddress` in `connections/confluence-url.ts`
is for `read_wiki_page` (AFK-10460). It is followed through a named, default
or namespace import, a re-export, `export *`, `(await import("…")).name`, a
destructured `await import("…")` and a module awaited whole into a name; a
log line's words are left out. Words an answer takes from further away, a
second module out or a method called on an injected object (`deps.read` in
`tools/code-health.ts`), are read only where `SOURCE_FILES` names the module,
as it does `command-outcome.ts` and `close-live-check.ts`, or
`SOURCE_DECLARATIONS` names the declaration, as it does the code-health
finding lines.

The ceilings measure each seat's briefing as composed on a near-empty fixture
board, so a listing assembled in `context.ts` grows with the data and not with
an edit — which is how a todo listing once grew to kilobytes under a ceiling
that never saw it. The assembled block
is guarded by its growth instead (`context.test.ts`, *the briefing's growth
with the store*, AFK-115): one board gains N of each kind of row in turn, and a
todo or document must cost the briefing nothing, a sibling product or an epic
one line held to a length. A ceiling on the total would be a ceiling on the
data, failing on a busy board rather than a bad edit. Repos, runs, targets and
tools are configuration and are listed in full, outside it.

`preambles.test.ts` keeps a narrower job: the structure of one file — which
paragraph appears at which altitude, which conditional branch is reachable, and
that every mode in `TODO_SESSION_MODES` hears the rules a mode must hear.

**Neither reaches the norm lever.** "Does this hint carry a norm beside its
number?" is a question about wording, and the bar may not ask one. What holds it
is the measurement below, re-run.

## Caveat on the method

writing-for-agents settles the no-op test "by running the document, not by
debate". The one harness for that is the plugin eval suite
([The plugin eval suite](the-plugin-eval-suite.md)): its
ablation measures what the skills add over the preamble, on fixtures. The
preamble sits in both of its arms, so A/B-ing a preamble wording means two
sweeps and a comparison, inside run-to-run noise — which is why most no-op
calls here are still judgement rather than evidence. The word
ceilings guard against drift; they are not proof the remaining words earn their
place.

**One class of rule escapes that, retroactively and for free.** Where a rule
asks for a *tool call*, the transcripts say whether sessions make it. Those
transcripts are `session_events` in afk-pg, since sessions run in cell
Sandboxes and Claude Code deletes its own after about 30 days. Group assistant
content by `message.id`: the SDK writes one event per content block, so
counting per event reads every call as solo. Then compare the sessions either
side of the commit that added the rule. `ACTIVITY_RULE`, retired with its tool's words in AFK-188, is the worked example —
76 of 76 sessions never called `set_activity` in the week the tool sat on the
surface without it, and compliance was 100% the day it landed. The same corpus
prices the rule: what fraction of the calls arrive in a model turn carrying
nothing else, and what that costs in wall clock (AFK-110).

`src/lib/rule-compliance.ts` does this for Do sessions (AFK-81). Each rule in
`RULES` is SQL over one session's counts. `cellsSql` folds the sessions of a
window into a cell per rule and day, either side of the rule's commit, and
prices the rule in the messages its calls took. A session reads it through
`query_history` a day at a time: the Ops policy closes database `afk` to
sessions, and only aggregates leave the statement. `scripts/rule-compliance.mts
--sql --from <day>` prints the statement, and `--cells <file>` folds the saved
results into a table per rule and week. A new tool-call rule is one more entry
in `RULES`.

Its first run, over 1,499 Do sessions from 24 Aug to 18 Oct 2026:

| rule | before its commit | after |
|---|---|---|
| `close_todo` is the last call | 21% (4/19) | 93% |
| no Write/Edit of `TODO.md` or a `// TODO` line | 100% | 100% (one slip) |
| `add_todo` calls per closed session | 1.24 | 0.23, 0.07–0.16 a week since October |
| questions through `ask_questions`, not prose at a turn's end | 76% | 98%, 100% the last week |
| each overlapping session messaged before the confirming `land` | – | 57% (57/100) |

`permission_denials` ran 0.15 to 0.84 per session a week, with no rule to split
on. The overlap rule is the weak one, and it is a floor: a reply sent to a
`uds:` address can't be matched to a ref.

Most of that 57% was overlaps with nobody live to message. Since AFK-1405,
`land` marks each overlap's live `session` (or null), the count asks a message
only where one is live, and the overlap rule's before/after splits at that
install (19 Oct 2026, 13:43 UTC). AFK-1462's re-run over the Dos started from
then to 21 Oct 02:00 counted 101 of 110 such landings messaging every live
peer (92%). Two of the nine misses were replies to a `uds:` address. Two
were docs/store re-export overlaps the lander now owns. Five were re-lands after
a conflict that met a peer the first attempt hadn't named. Since AFK-1696
(3c7bb9e, 21 Oct 2026) each live overlap also carries `messaged`, read from the
caller's own `SendMessage` calls, and `land`'s `next` names every live peer that
hasn't heard from it, on every call. Replayed against those five calls, it named
exactly the peers each one missed. AFK-1698's re-run split at its install
(21 Oct 2026, 05:55 UTC), over the confirming landings from then to 24 Oct
06:00, counted 105 of 105 messaging every live peer (100%), re-lands included.

What this does **not** reach is the larger half of the corpus — a rule that asks
for a manner, a judgement or a restraint, where the outcome is the shape of a
whole session and nothing counts it. No scoring function exists for those yet,
and one is a question for an exploration rather than this count.

The plugin suite was tried on one such rule and could not price it. AFK-247 built
a case around what a canvas says inside its mocked frame — the failure AFK-246
had just audited across 24 real canvases — and the fixture session drew
cleanly, unprompted, at 1.00 in both arms, twice, the second time with the
audit's commonest trigger planted. A fixture is a fresh session on an invented
product; the audited failures came from sessions steeped in a real one, drawing
its own board, beside something unfinished. So a case that fails today is a
precondition a manner rule may simply not be able to meet, and the case that
comes out of the attempt is a regression guard.

One thing narrows it. `creator` and `creator_session_id` on a todo make the
*outcome* of agent-written prose countable after the fact, so a rule's effect
can be measured by altitude and by mode even where its wording cannot be
tested. That is a measurement of effect, not of cause — a mode split is
confounded by what the modes are for. Treat it as the strongest evidence
available here, and do not rewrite the same rule twice before the first rewrite
has been read back off the store.

### The body-length measurement

The worked example of that second class, and the baseline the norm lever is to
be judged against. Run against `~/.afk/afk.db` open read-only.

**Baseline, 7 September 2026, before the norm landed.** 405 todos carry a body.

```sql
-- the shape of the distribution near the cap
select (length(body)/50)*50 as bucket, count(*)
from todos where length(body) >= 3600 group by 1 order by 1;

-- who wrote them, and whether a body was ever edited
select coalesce(creator,'?'), count(*), round(avg(length(body))),
       sum(length(body) >= 3900)
from todos where body != '' group by 1;

-- the attachment split
select case when exists(select 1 from documents d where d.todo_id = t.id)
            then 'attached' else 'none' end,
       count(*), round(avg(length(body))), sum(length(body) >= 3900)
from todos t where body != '' group by 1;
```

Three numbers came out of it:

- **The cap is aimed at.** Density either side of 3600 runs about five bodies
  per fifty characters. The 3950–3999 bucket holds **27** — five times the
  neighbouring rate, in the last 1.25% of the range.
- **Only edits do it.** All 39 bodies at 3900 or above carry an `updated_at`.
  Not one is a body as filed, and at the baseline date `update_todo` was the
  only tool that edits. A re-run has to count `edit_todo` (AFK-140) too.
- **Attachments made bodies longer, not shorter.** A todo carrying documents
  averages **3478** characters of body against **2077** for one carrying none,
  and 15 of 35 sit within a hundred characters of the cap — backwards, since
  the attachment route (AFK-43) exists so the detail lives outside the body.

At the baseline date, `askSchema` was the control that made this a diagnosis
rather than an observation: it carried the identical cap sentence for a
product's ask, and the longest ask in the store was 1225. What it had that
`update_todo` did not was a norm beside the number.

Re-run it against a later store to see whether the norm held. The comparison is
the 3950–3999 bucket and the attached-todo average, on bodies edited after the
baseline date. Nothing was retro-trimmed, deliberately — rewriting the existing
39 would have destroyed the baseline.

**`askSchema` stopped being available as that control on 23 September 2026**
(AFK-373): a product's ask grew into markdown goals at any length, and its
cap was dropped rather than restated. A re-run after that date has only
`ADD_TODO_DESC` left as a norm-carrying comparison, or reads `askSchema`'s
absence of a cap as the same lesson at its limit.

**The re-run, 23 September 2026 (AFK-388, AFK-389): the norm did not hold.**
Closed todos, split by last write either side of AFK-126 landing on 7
September:

| | bodies | median | within 100 of 4000 |
|---|---|---|---|
| before | 267 | 2,568 | 10% |
| after | 390 | 3,537 | 29% |

The single commonest body length on the closed board was **3,999**, and the
rejection `… characters, max 4000 — trim N` appears 989 times across 236
session transcripts — about one session in three paying at least one refused
round trip, mostly at close. So the control failed to transfer: `askSchema`
was a *filing*, written once; a todo body is *edited*, repeatedly and last at
close, which is where the cap bit and where the record of what was absorbed,
declined and verified got cut. Number-plus-norm anchors an editing session.

AFK-389 removed the number from everything an agent reads (above). What to
re-run a month on: the distribution of closing bodies by last write after 23
September. If they grow with content — what was verified, what was declined —
that is the change working. If they grow with pasted context, the fix is the
body's description, not a number.

```sql
-- closed bodies by last write, with the share near the old cap
select case when coalesce(updated_at, created_at) < '2026-09-23' then 'before' else 'after' end,
       count(*), sum(length(body) between 3900 and 4000), max(length(body))
from todos where state = 'closed' and body != '' group by 1;
```
