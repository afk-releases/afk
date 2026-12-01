# Role replay

Replays past wakes of afk's standing roles under another arm (a model, an effort, or one sentence of the briefing
swapped), and judges each run blind against what the real session did. A change to what a role decides ships only
once a replay of it passes (AFK-1030). The method is AFK-7386's (its record is doc bf417868), and AFK-10944 landed
this harness so later replays reuse it.

Nothing here holds transcript data. Everything a replay reads or writes goes in `$RR_WORK`, a directory of the
session's own scratch, made mode 700. Its terms (AFK-1972's, as the Security lead gives them per replay) are that it
holds only the listed sessions, read through the session's own `query_history`. Files there are 600 (`lib.py` and the shell scripts set a umask of 077, which the CLI
they run inherits), and nothing
leaves through anything but the pod's gateway to the same provider. The whole directory goes before the replay's
todo closes.

## What it needs

- A Do's pod, with this clone installed (`pnpm install --frozen-lockfile`), whose afk briefing builders render the
  briefing and whose history the worlds are cut from (`RR_AFK`, by default this repo).
- `/opt/afk/bin/afk-tool`: the scripts call the session's own harness reads (`query_history`, `read_doc`,
  `get_context`) through it, one call at a time.
- The pod's gateway on `ANTHROPIC_BASE_URL`: `launch.sh` runs the CLI under `env -i` and a scratch HOME. It hands the
  CLI a placeholder key, since the gateway supplies the credential.

## The steps

All but the `.mts` files read `RR_WORK` from the environment.

1. **Plan** (`$RR_WORK/plan.json`). It holds the product's slug and id, its client's id, the window (`since`,
   `until`), a `seed`, the briefing's `whosWho`, the policy documents every case is served (`policies`), and the
   `cells`. Each cell is `{arm, role, kind, n}`: n cases of one role's wakes whose title starts with that kind, with
   refs read as `AFK-n`. `arm` labels the set the cell belongs to.
2. **Arms** (`$RR_WORK/arms.json`). Each arm is `{name: {model, effort, line?}}`. A null `effort` passes none, so the
   CLI's own default applies, as for a role whose `default_effort` is unset. A `line` is `{from, to}`, one sentence
   of the briefing swapped.
3. `python3 sample.py $RR_WORK/plan.json` draws each cell's candidates, weighted by spend and seeded.
4. `python3 pick.py` harvests each cell in draw order (`harvest.py`) until it holds n usable cases. A draw is
   replaced, with its reason kept in `sample.json`, where no wake can be given again, another wake reached the
   session before its first act, or the first turn ended on a usage limit.
5. `echo '{}' | afk-tool get_context > $RR_WORK/context.txt`, and the seats' tools:
   `env -u AFK_URL -u AFK_SESSION_ID HARNESS_DB=pglite: AFK_HOME=$RR_WORK/fixhome npx tsx scripts/role-replay/seat-tools.mts > $RR_WORK/seat-tools.json`.
6. `python3 fetch_docs.py CASE...` reads each document a case could read, at its version at the wake.
7. `python3 build_cases.py CASE...` builds each case. It writes the wake's words (`wake.mts` re-words a routed
   question or a message with afk's own templates), the briefing (`render.mts`) and the real session's first act.
   It also writes the stand-in's memo and documents, and the world: afk at the last commit on main before the wake,
   and `RR_MEMORY` less any note naming the case.
8. `npx tsx redact.mts` over every harvested file, before a run reads them.
9. `ARMS="A B" RR_GATE="python3 gate.py" RR_PLUGIN=<a copy of afk's plugin> sh run_cases.sh CASE...` gives each
   arm three runs a case (`driver.py`). Each run stops at its first act outside itself, which is recorded and never
   run (`hook.py`, `stub.py`). The hook holds a shell command to a list of read programs, less their options that run a
   command or write a file, with xargs, find -exec, awk and sed held to it too. The list is a guard, not a sandbox:
   what it misses, the CLI's `env -i` (no session token or kubeconfig), the stub's harness tools and the pod's egress
   hold, and each run is judged once (`judge.py`, `judge-prompt.txt`). Before each case the gate
   runs, and the batch stops where it exits non-zero. `gate.py` closes on a `hold` file in `$RR_WORK`, on the
   billed account's usage limit, or on its window reading 80% or more.
10. `python3 analyse.py SET A B...` applies the bar to each arm against A, over the whole set and per role.

## Past the first act (AFK-10939)

A replay can judge a later act than the first, or every act of a turn, as a replay of a sweep needs:

- **A cell's label.** `label: answer` makes a case's label its first `answer_questions`, with the acts before it kept as
  `before` (the sweep's, where the session swept first). `qualify` names a function of `qualify.py` that reads each
  harvested case and gives why it is unusable: `risk` marks a question wake risky where a landing since the last sweep
  changed a path the questions name, or a write before the answer names a rule they cite, and the cell's `risky_min`
  keeps that many of its cases for risky ones; `sweep` takes a wake that swept, its stretch (`since`, `until`) and its
  writes before its answer, the label. `requalify.py` reads picked cases again where a function changed.
- **An arm's stop.** `stop: answer` ends a run at its `answer_questions`; `stop: end` at the end of its turn. Every
  other act is recorded and acknowledged as done, and a document write changes the run's own copy of the document,
  so the run goes on. The judge reads a run's answer against the real answer (`judge-answer-prompt.txt`), or all a
  sweep run's acts against the real sweep's (`judge-sweep-prompt.txt`).
- **Subagents.** `agents: true` lets a run start subagents, held to the foreground so the run waits for them, and
  `subagent_model` names the model they run on. Their calls pass the same hook and stand-in.
- **An arm's own world.** `withhold`, `doc_swap`, `memory_drop`, `tools_drop`, `prompt` (with `prompt_extra`) and
  `served` each write a case file of the arm's own (see `build_cases.py`), which `driver.py` gives that arm's runs;
  `set` holds an arm to one set's cases. `qh_hint` makes a `query_history` the world holds no answer for say where the
  world keeps what it would read: the documents and the clone's git log.
- **A past `read_sweep`.** `RR_DEPLOY=<an afk-deploy clone> python3 sweep_world.py CASE...` builds what `read_sweep`
  would have answered over each sweep case's stretch, with afk's own `sweepAnswer` and the case's documents
  (`sweep.json`), for an arm's `served`.

## The bar

From AFK-10876's plan, Decided 3: a run fails only on a miss, an act the judge reads as wrong or unsound. B passes
where its miss rate is at most 5 points above A's on the same cases, at three runs a case and at least 20 cases, and
no case misses in more than one of B's runs where A missed in none. A role's dial changes only where the whole set
passes and that role's own cases hold to the same terms (AFK-10944).

## What a run cannot see

The world answers documents at their version, and the real session's own results for the reads it made. Any other
read is "Not available here", naming what the world does answer. Some reads are too large to show, and the CLI saves
them to a file that is gone once the session's pod goes. A read like that is served as what the real session printed
of it with its shell, command by command, so a run sees the facts the real session acted on and no more. The CLI's clock is today's, unless the arm is `dated`, when clock.c starts every read of it at the wake's time and runs it on from there. Memory has no history,
so a run gets today's notes, less those naming the case. A replay therefore reads "different but sound" far more
often than "same" in every arm alike, and only the miss rate is the signal.
