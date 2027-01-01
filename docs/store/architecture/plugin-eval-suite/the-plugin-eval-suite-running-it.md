<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite: running it" (82d9cd72-627e-4717-8ef0-0f9d101dbb96); change it there. -->

# The plugin eval suite: running it

## Running it

    npm run eval:gen                              # rewrite the generated half from the code
    npm run eval -- --claude-token NAME           # the full suite: every case x 3 runs x 2 arms, ceiling $150
    npm run eval:pilot -- --claude-token NAME     # one run per arm, ceiling $20, sandboxes kept

**Which account a run draws on** (AFK-3195). Exactly the one its run names.
`--claude-token NAME` names a variable whose value is the path of a file
holding a Claude setup-token. The wrapper reads it, drops every provider
variable from the CLI's environment (`withoutProviderEnv`, as a session's
spawn does), an inherited `CLAUDE_CODE_OAUTH_TOKEN` included, and hands the
CLI that token alone as `CLAUDE_CODE_OAUTH_TOKEN`. The CLI's own children
inherit it. With no flag, an unset or empty variable, or a missing,
unreadable or empty file, the wrapper refuses before anything runs, exits
**3** and says how to get one; no CLI starts and nothing is spent. A run
never draws on the Mac's own claude.ai login, a file under `~/.afk/accounts`
or a Tier key. In an afk session the token comes by asking the ops manager
(kind ops): a setup-token on the Credentials card whose row reaches your
todo, arriving at your next start as a variable naming a file (the LH (1)
eval token has been `AFK3314_EVAL_CLAUDE_TOKEN`). Outside afk, run `claude
setup-token`, save it to a mode-600 file and export a variable naming it.
The ledger row's label ends `· on NAME`, the credential's variable, never
its value; the row's account is still the session's own, so the label is
what says which credential paid. On 30 Oct 2026 a run on a made-up token
failed every run `401 OAuth access token is invalid` at $0, so nothing
falls back to the Keychain login.

**In a cell pod** (AFK-4069), where every afk session runs since 30 Oct
2026, there is no flag to name: `npm run eval:pilot -- --case NAME`. A pod
reaches Claude only through its cell's egress gateway, which refuses
api.anthropic.com, and the gateway's model listener takes only the
session's own gateway token. Since the `hub` delivery at 09:22 UTC on 25 Nov 2026, which carries afk
93fb33b (AFK-9773), a session's pod holds none: its `ANTHROPIC_BASE_URL`
and proxy name the forwarder in its runner on loopback, with no
credential, and the forwarder puts the token on. Since the `hub` delivery
at 11:40 UTC on 25 Nov 2026 (AFK-9774), an eval's pod holds none either:
its `ANTHROPIC_BASE_URL` and proxy name the pod's own forwarder at
127.0.0.1:23180 and :23128. So where both name loopback with no credential
in the proxy URL (`cellGatewayToken` in `src/lib/eval-token.ts`), the
wrapper keeps `ANTHROPIC_BASE_URL`, drops the other provider variables and
hands the CLI a placeholder as `CLAUDE_CODE_OAUTH_TOKEN`, which the
forwarder replaces, with `ENABLE_TOOL_SEARCH=true` as a session's
launch sets it (AFK-5589); the gateway swaps in the session's own account
(AFK-2758). The run draws on that account's slot, inside its pool and
meter, and nothing real sits in the pod. `--claude-token` is refused there
(exit 3), since a token of its own would only be refused at the gateway.
Any other pod reads as no cell and refuses with no flag, one whose proxy
URL holds a gateway token as its password included, the form cell agents
made before AFK-9774 (taken out in AFK-10193). The token goes as an OAuth
token, which suits a subscription account; an Anthropic API-key account
behind the gateway is unproved. The cost goes to the session's own runner
route, `POST /api/runner/<session>/eval-spend`, with the session's runner
token from the git config afk writes (`AFK_GIT_CONFIG`), since the cell
agent forwards a pod none of the hub's other routes; the hub reads the
todo, product and account from the session row, never the body, and refuses
a figure that is not positive and finite or is over $1,000. The label ends
`· on the session's own account`.

**In a cell, an eval runs in a pod of its own: `run_eval`** (AFK-4320).
`claude plugin eval` runs every child's Bash in bubblewrap, writing each
child's settings with the sandbox on, `failIfUnavailable` and no
unsandboxed commands, and no setting gets round it. A session's own pod
can't start it: the pod's seccomp filter and the node's AppArmor
(`apparmor_restrict_unprivileged_userns`) refuse the user namespace it
needs, and so every Bash would fail with `bwrap: No permissions to create
new namespace` (AFK-4069's pilot on 2 Nov 2026 scored 0.38 and 0.46, all of
it that failure). So a Do calls the harness tool `run_eval` with its pushed
branch (or `main`) and the eval's arguments (`case`, `tag`, `runs`,
`concurrency`, `ablation`, `max_cost_usd`, required). `ablation: "none"`
runs the with-plugin arm alone, as a sweep comparing two commits needs;
unnamed, both arms run (AFK-5359). The cell runs one **eval pod**:
- **Where:** in the client's sessions namespace, labelled `app=afk-eval` and
  task `eval`, on the cell's eval pool under its RuntimeClass. In Dev
  Squad's cell that is `evaldevsquad`, an x86 Standard_D4s_v6 under AKS's
  Kata, 0 to 1 node. The pool is named by the fence's `evals` values.
- **Privileged inside its VM alone, as uid 1000** (the Security standard's
  *A privileged eval pod under Kata*). A Kata guest drops seccomp and
  AppArmor, but bwrap still needs a fresh `/proc`, which the runtime's /proc
  masks refuse to any container but a privileged one. The cell chart's
  admission `eval-grant` refuses privilege in a sessions or checks
  namespace to every other pod, and to every pod where a cell names no eval
  pool.
- **What it runs:** the commit's tree, fetched as a check's is, in the
  repo's `.afk/checks.yaml` image. Setup is the file's own, then
  bubblewrap, ripgrep, socat and libwrap0 unpacked from Debian without
  root, and the Claude Code CLI at the version the Agent SDK names. Then
  `scripts/eval.ts` with the Do's arguments, and the pod's `memory.peak`.
- **What text it scores:** the case files as the generator writes them from
  the commit it runs (AFK-5365). A case reads its briefing from its
  `case.yaml` and the tools' descriptions from `mocks/harness/_tools.json`,
  whose committed copies are the lander's, regenerated by `copies` only at
  landing, so a Do's branch still commits main's text there. `scripts/eval.ts`
  runs the generator before the CLI, so the run scores the branch's own
  briefings and tool descriptions, and the tail of what `run_eval` returns
  names each file it rewrote. A skill is read live from `plugin/afk/skills/`.
  On 18 Nov 2026 a branch changing one word of the Do briefing's preamble,
  with the case files as committed, ran `do-todo-small-change` with
  `ablation: "none"` and `runs: 1` and its tail named 21 rewritten
  `case.yaml`s and the two command-mode twins; the pod's memory peaked at
  1.72 GB, against the container's 4 GiB.
- **The model:** it reaches it through the gateway on a token of its own,
  job `eval`, minted for the Do's session and account and living only as
  long as the run may. Since the `hub` delivery at 11:40 UTC on 25 Nov 2026 that carries AFK-9774, only the pod's forwarder holds that token,
  a native sidecar that alone reads the run's Secret, and the proxy reaches
  only afk's base list. The gateway checks it against a revocation of the
  eval's own (`eval:<session>`, AFK-7672), never the session's, so the run
  goes on while its Do is suspended or preempted. The hub revokes it at the
  run's end, stamped at the second the token was issued, and when the Do's
  Sandbox is deleted with the run still live; the kill switch refuses it as
  it does every token. The hub keeps which run is live in memory, so after
  a hub restart the token lasts to its own expiry, the run's deadline.
- **What comes back:** `aggregate-result.json` as the tool's report, and
  its cost recorded as the session's spend. A report past 200,000
  characters comes back as a summary that parses (`fitEvalReport` in
  `src/lib/eval-summary.ts`, AFK-6026, on Dev Squad's hub since the `hub`
  delivery at 21:38 UTC on 12 Nov 2026; a hub before that cut the report at 200,000 characters): every case, arm and run, each
  run's graders without their `evidence`, and the run's harness calls by
  tool and input, read once from a `mock_calls` grader's evidence, so a
  run none of whose graders judged `mock_calls` shows no calls. What still
  overflows is trimmed in every run alike, call outputs first. One run per
  arm of `do-todo-loose-end` wrote 194,464 characters on 12 Nov 2026, and
  three per arm about 564,000, which the summary carries in about 56,000. A call waits 20 minutes, then
  hands back `running` with an id to keep waiting on. A run that ends while
  no call of the Do's life now waits on it, such as one whose call a
  preemption cut, comes back to the Do's next `branch` call, marked
  `unread`, and no new run starts until it has (AFK-7673).
- **Room:** the pool runs one node at most, and a 4-vCPU node on
  afk-devsquad leaves 3.86 CPUs to pods. The eval's container gets 4 GiB
  and 1 CPU, and 1.5 GiB and 1 CPU more for each child past the first
  (`evalSize`), so one `-j 3` eval (7 GiB, 3 CPUs) fills the node, and
  another eval's pod stays pending until it ends. A `-j 4` pod asks 3.56
  CPUs since the forwarder joined it (AFK-9774), more than the node leaves
  it: 36 were placed from 16 to 22 Nov 2026, while one asked 3.55, and none
  of the three since, which `run_eval` answered only `running` until a hub
  install dropped each (AFK-10847). From the `hub` delivery that carried
  AFK-10847's change at 03:30 UTC on 27 Nov 2026, `run_eval` takes `concurrency` 3 at most
  (`EVAL_TOP_CONCURRENCY` in `src/lib/tools/evals.ts`) and refuses 4 before
  a run starts. The top is held to `EVAL_NODE_ROOM`, what an empty eval
  node leaves a pod: 3,550m and 10,489,792Ki, read at 21:30 UTC on 26 Nov
  2026 on the pool's Standard_D4s_v6 (allocatable 3,860m and 11,694,016Ki,
  less its DaemonSets' 310m and 576Mi and Kata's 600Mi). At 3 the pod asks
  3,060m and 7,296Mi, every container and sidecar counted
  (`src/lib/tools/eval-room.test.ts`, which fails where a container added
  to the pod takes the top past the room). From the same delivery, a
  `running` answer whose eval hasn't printed yet carries `pod`, where its
  pod stands in a landing check's words (`podNote`), such as `[afk] the pod
  waits for room no node of the cell's pool can make (since …)`, and its
  `tail` carries the same line.
- **Not adopted:** a hub or cell-agent restart loses a running eval, and
  its cost goes unrecorded, since its report never comes back.

**Afk's tools as a command: `--tag by-command`** (AFK-7506). A case whose
definition in `cases.ts` sets `byCommand` has a twin in
`plugin/afk/evals-by-command/`, the same case with its note (`AFK_TOOL_NOTE`,
the one a moved session reads, AFK-7507) added to its briefing and handed no harness server.
`--tag by-command` runs the twins: the wrapper points the CLI at
`--eval-dir evals-by-command` and copies the fake `afk-tool`
(`scripts/eval-afk-tool.mjs`), `runner/afk-tool.mjs`, the harness mocks and
`evals-by-command/afk-tool/agents.json` into `~/.afk-eval-tool/<stamp>/`,
put first on the CLI's PATH and removed after. It sits under the home
because the Bash sandbox reads a PATH directory there, and nothing under the
plugin, its suite or the temp directory. Through `run_eval` that is
`case: "<name>", tag: "by-command"`, and leaving the tag out runs the MCP
case of the same name. Only do-todo-small-change has a twin, with the
note, and beside it a control twin with none,
`do-todo-small-change-no-note` (`byCommand: { note, control: true }`,
AFK-7507): rule 1.2.1's case for the note. How its graders are written is in
[why it is generated](the-plugin-eval-suite-why-it-is-generated.md).

`npm run eval` in a session's own pod still probes bubblewrap first
(`bwrap --unshare-all --ro-bind / / --dev /dev --proc /proc true`). Where
that fails it refuses before anything is spent, exiting **4** with a line
naming AFK-4320. `--no-sandbox-check` runs it anyway for a run that proves
only the account or the spend row: the wrapper says the scores mean
nothing, writes `SCORES-VOID.txt` beside the report, and the label ends
`· scores void, no sandbox`. A cell with no eval pool refuses `run_eval`.
Where the hub holds no report from the cell at all, as in the seconds after
the hub starts and before the cell agent polls again, `run_eval` refuses
apart from that: the hub has heard nothing from the cell since it started,
so try again in a minute (AFK-7349).

How the eval pod's design was settled is the probe record
doc e114a357 and design
doc 5c3d0376, on AFK-4320.

`eval` and `eval:pilot` are `scripts/eval.ts`, a thin wrapper around the same
`claude plugin eval` with the same flags (AFK-320). Apart from
`--claude-token`, which it takes out, anything you add reaches the CLI
unchanged, a `--max-cost-usd` of yours replaces the preset ceiling
rather than following it, and an `--ablation` of yours (`none`, either
spelling) replaces the wrapper's `with-without` the same way
(`withoutOwnAblation`, AFK-5359) — `npm run eval -- --case do-todo-small-change -j 4` — the
CLI's own output is inherited rather than captured, and the wrapper exits with
the CLI's own code, so `--threshold`'s exit 1 and the ceiling's exit 2 both
still mean what they meant, or with its own 3, 4 or 5 where it refused before
anything was spent. **Recording what a run cost must not change how a run is
run**, or people route around the wrapper and the ledger goes blind again.
Two things do change what a run reads, on purpose: the account it draws on,
above, and the suite it scores.

**The wrapper writes the suite from the tree before it runs** (AFK-5365).
After the credential and sandbox checks, and before the by-command twins'
mocks are copied out, it runs `scripts/gen-eval-suite.mts`
(`node --no-wasm-code-gc --import tsx`, the flag every node that opens PGlite carries). A failed generation exits **5**
(`GENERATE_EXIT`) before the CLI starts, and nothing is spent or posted. The
generator prints one line a root, `[afk] generated plugin/afk/evals: rewrote
N: <paths>` (relative to the root, with `removed N:` for orphans), or
`rewrote nothing`, and the wrapper says those lines again after the run,
where the tail of a long run still holds them. Where any file was rewritten
its last line says those files are now changed in the working tree: a local
`npm run eval` leaves the regenerated case files and twins modified there,
and they are the lander's to commit (Verification standard 1.2), so a Do
leaves them out of its commits, or puts one back file by file with `git
checkout -- <file>`, never a checkout of `plugin/afk/evals/` as a whole,
which would drop graders written by hand. `npm run eval:gen` prints the same
lines.

At the end the wrapper posts the run's cost. It names its own
`--output-dir` — still under `evals/results/`, still gitignored — reads
`aggregate-result.json` when the CLI exits, and posts the run's cost to the
afk that started it, which writes one `eval` row in the spend ledger
([ADR 0039](../../adr/0039-spend-is-a-ledger-of-deltas-written-at-the-turn-boundary.md)). A run a session
started counts towards that session's todo as well as sitting under *Other*.

    [afk] recorded $23.66 — afk · 6 cases, 36 runs · with-without

At a commit carrying AFK-12226's change (the wrapper runs from the commit a
run takes, whatever the hub runs), the wrapper also takes the digest of each case once the generator has written the suite and
before the CLI starts (`caseDigests` in `src/lib/eval-suite/digest.ts`: one
sha256 over the case's directory, its command-mode twin, `evals/mocks/` and
`skills/`, each `results/` and the case's assembled `mocks/harness/_tools.json`
left out, since git ignores it and the digest reads the shared catalogue and
the case's `tools-overlay.json` it is assembled from), and writes the digests of the cases the
report holds into `aggregate-result.json` as `afkCaseDigests` before it posts.
From the `hub` delivery that carried AFK-12226's change at 03:38 UTC on 5 Dec 2026, `run_eval` then
writes an `eval_ended` event on the session for a run that
ends with a report and no error: the run, its repo and commit, its state, and
each case the report held with its digest. A Verify ask reads those events
for the eval-cases gate ([ADR 0095](../../adr/0095-a-dos-change-lands-only-on-its-verifys-pass-a-session-of-its-own-that-names-the-todo.md)),
and the generator's `--cases-read <file>` mode computes the same digests at
the head the ask reads.

It reaches afk through `AFK_URL` and `AFK_SESSION_ID`, which `sessionEnv()`
puts in every session's environment; a dev afk hands out its own origin, so an
eval run from a worktree session posts to that worktree's database and never
to the real board. Run from a terminal outside afk there is no `AFK_URL`, and
the line says the run was not recorded and why. A failed post never changes
the exit code — it prints the report's path instead, so the figure survives
the scrollback.

**Take the top-level `costUsd` and nothing else.** Measured on two real runs
(AFK-302, 2026-09-19): it equals the sum of the per-run `costUsd` exactly, and
`judgeCostUsd` is *inside* each run's figure rather than beside it — 1.07 of a
pilot's 23.66, 3.15 of a sweep's 76.11. Adding it counts the judge twice.
`run.costUsd − run.judgeCostUsd` is the agent's own cost if it is ever shown
split: a breakdown, never an addition.

**Exit 2 is not "nothing was spent"** — see the ceiling note below — and the
wrapper records a partial run's cost rather than discarding it. A run that
cost exactly $0 writes no row and says so — three of the seven pilot reports
on disk on 2026-09-16 were exactly that, every run having errored before it
spent anything.

Measured 2026-09-19 (AFK-302): a run costs about **$2**, so the full sweep is
**$76 in 48 minutes at `-j 4`** and a six-case pilot is **$24 in 16 minutes**.
The ceiling is $150 because it is a cap, not a budget — an abort at 80% wastes
everything spent up to it. `-j 4` is not in the committed script: four full
`claude` children share one rate limit, which is a choice about the machine
rather than about the suite. At `-j 1` the same sweep is about six hours.

**The runs' workspaces sit under the home, never `/tmp`** (AFK-15357). At a
commit carrying AFK-15357, the wrapper makes `~/.afk-eval-<random>` and hands
it to the CLI as `TMPDIR`, where the CLI puts each run's workspace, and
removes it after. The CLI's sandbox denies writes to `/tmp`, and by 2.1.309
that denial covers a workspace inside `/tmp` too: on 1 Jan 2027, on 2.1.309,
2.1.323, 2.1.326, 2.1.345, 2.1.346 and 2.1.358, a run under `/tmp` could write
nothing, while on 2.1.358 one under the home, `/work` or `/cache` could, and
on 2.1.296 a whole case under `/tmp` passed. A session that can't write can't
clone, so it writes that on its todo and ends its turn, and its report reads
`error: null`.

**Each run's ending is printed.** At a commit carrying AFK-15357, the wrapper
passes `--keep-temp` on every run and, once the cost is posted, prints one
line a run from its trace (`src/lib/eval-endings.ts`): the model, the turns,
how it stopped, how many results said the file system is read-only, the last
three calls and the last message. Failed runs come first, and the lines are
bounded to fit the tail `run_eval` hands back. Where a case scores low on
every grader past the clone, read these first.

**An eval runs the CLI's own default model,** never the one afk's sessions are
pinned to: the wrapper drops the provider variables and no case names a model,
so on 2.1.358 a run's model is `claude-sonnet-5-6`. `--model` names another.

**Keep the sandboxes when you may need to explain a score.** `eval:pilot`, or
`--keep-temp` of your own, leaves them after the run, and the wrapper says
where; a full sweep's whole traces are gone when it finishes. Every diagnosis in the section above came from a pilot's kept
`out/trace.jsonl`; a grader that fails 0/3 in a sweep cannot be told from a
rubric that is too strict without one.

**`--max-cost-usd` is not a dry run.** The ceiling is checked *before each run
launches*, not before the first, so a ceiling below the price of one run still
launches one and reports it as interrupted. Passing `0.001` to parse-check the
case files cost $0.74 (AFK-308). What it does buy for that is a real
validation pass: every case and grader is loaded and resolved against the
granted tools before anything runs, and the warnings it prints name each grader
that cannot pass with the tools the case was given.

Both grant `Edit Write Bash ListAgents SendMessage` and run each case's `scaffold.sh`, which builds a real git repo and a local bare remote under the case's own cwd. No grader depends on which writing tool a session picks — the pilots saw every combination — so "grilling comes first" is graded two ways. `grills-before-committing` is a `tool_order` from the first `ask_questions` to a Bash `commit`. `grills-before-building` is a `regex` over the trace, `not_contains`: it fails when an `Edit`, a `Write` or a Bash `git … commit` call comes before the first `ask_questions` call (AFK-574). It anchored on `set_stage implement` until that tool was retired. The regex passes when neither appears, unlike `tool_order`, and `grills-before-committing` catches a run that never grills.
