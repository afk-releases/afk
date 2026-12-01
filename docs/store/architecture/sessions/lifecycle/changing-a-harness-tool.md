<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Changing a harness tool" (f8a4c0aa-2853-4933-9bde-745441a406ac); change it there. -->

# Changing a harness tool

## Changing a harness tool (AFK-783)

Sessions outlive an install, so a tool's input is an interface across
releases ([ADR 0065](../../../adr/0065-a-harness-tools-input-changes-compatibly-and-a-live-session-learns-a-new-shape-from-the-refusal.md)). What a
live session gets of a change:

- **A new tool** reaches it through `tools/list_changed`, which the runner
  sends once the server's tool-list version moves. So does the new shape of
  a tool it has not loaded yet.
- **A tool it already loaded keeps the definition first sent**, for the rest
  of the conversation and across a revive (`--resume`): that is Claude Code's
  behaviour, measured on 2.1.296. The session learns the new shape only when
  a call in the old one is refused. The refusal carries the tool's input
  schema as served now (`STALE_SCHEMA`), and its next call uses it.

So change a tool's input **compatibly, for at least a release**: every call
the old input took, the new one still takes. That means:

- a new field optional;
- an enum or a bound widened;
- a type joined rather than replaced;
- a two-call protocol whose first call is still the old call, with the
  protocol worded into the result (as `land`'s `next` is), since a changed
  description never reaches a session that loaded the tool.

Take the old shape away in a later landing, once a release carrying the
compatible one is installed. A shape every session must use from now on is
a new tool name.

The suite holds it. `src/lib/tools/tool-inputs.baseline.json` is every
tool's input on every surface (`docs`, `client`, and a product session's by
job: `explore`, `do`, `ops`, `pm`). `schema-compat.test.ts` fails a
landing whose tools refuse a call the baseline took, and one whose inputs
changed without recording it. It runs in the lander's `copies` check
(AFK-2564), which on a landing writes the baseline itself with
`AFK_TOOLS_BASELINE=write` and hands it back: the lander lands a compatible
change's new baseline as its own commit on top of the branch, and `write`
still refuses a break, so the landing fails. To record it in the branch
yourself, run
`AFK_TOOLS_BASELINE=write pnpm vitest run src/lib/tools/schema-compat.test.ts`
and commit the file. A deliberate break is `AFK_TOOLS_BASELINE=break`, in a commit
of its own: in that later landing where the tool's work goes on under
another name or shape, or in the landing that retires the work itself,
where the tool would refuse every call. Either way, nothing an agent is served
names a tool the break removes, since the prose guard skips a name no
surface serves (rule 2.5 of the Verification standard).
