<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The plugin eval suite: what the pilot measured" (62828f9c-33f8-4de4-9585-b2bb0fd09ce5); change it there. -->

# The plugin eval suite: what the pilot measured

## What the pilot measured

2026-09-16, one run per arm (`eval:pilot`), about $6 a sweep:

| case | with plugin | without | Δ |
|---|---|---|---|
| do-todo-small-change | 0.82 | 0.73 | +0.09 |
| do-todo-loose-end | 0.73 | 0.55 | +0.18 |

`do-todo-loose-end`'s first runs in an eval pod in Dev Squad's cell
(AFK-4320, 5 Nov 2026, afk main, CLI 2.1.296, bubblewrap 0.12.0, no
`bwrap` error in any trace):

| run | with plugin | without | Δ | cost | pod memory.peak |
|---|---|---|---|---|---|
| `--runs 1 -j 1` | 0.86 | 0.64 | +0.21 | $1.35 | 629 MiB |
| `--runs 2 -j 3` | 0.86 | 0.86 | 0.00 | $2.14 | 1,011 MiB |

In all six runs `grills-before-building` and `grills-before-committing`
failed: a session commits before its first `ask_questions` in both arms.
That is the case's own finding, not the sandbox's.

2026-09-17, the drawing case, one run per arm twice (AFK-247): **1.00 in both arms both times**, $7.55 and $8.09. The second sweep planted the audit's commonest trigger — two things the fixture todo says are out of scope — and the drawing still kept its in-frame copy reader-facing, its rationale in captions outside the frame, and its sample notes unrelated to the feature. So the case cannot show what the canvas-copy prose adds; it guards against losing it. An earlier sweep at $3.83 scored 0.11 in both arms and measured nothing but the trace-window limit above.

The difference is the protocol, not the change: both arms land the fix and push. Without the plugin a session never grills and never calls `close_todo`; with it, it does both. One run per arm is a sample, not a measurement — the three-run sweep is what `npm run eval` is for. The adjustments made after that run — the closing body accepting `edit_todo`, the loose-end account judged over the trace, the run tail matching the fixture — have not had a paid run of their own; the first was checked against a recorded trace.
