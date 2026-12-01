<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0065 A harness tool's input changes compatibly, and a live session learns a new shape from the refusal" (a6f243a4-93bd-4b7a-8457-6d7fa28fc32e); change it there. -->

# 0065 A harness tool's input changes compatibly, and a live session learns a new shape from the refusal

**Accepted**, AFK-783, 2026-10-12. Builds on [ADR 0054](0054-a-session-runs-in-a-runner-outside-the-server-and-a-restarted-server-adopts-it.md): sessions run in runners and outlive an install.

## Context

A session outlives an *Install now*, so a harness tool can change under a live conversation. On 11 Oct, AFK-742 gave `land` a confirming call with `what`, `paths` and `diff`. Every Do started before that install failed to land. AFK-737's sent `paths` as a JSON string, since the schema it held had no `paths`, and got "expected array, received string". A rest and revive did not help.

AFK-783 measured what Claude Code 2.1.296 does, against a stub MCP server and a logging proxy in front of the API:

- **It acts on `notifications/tools/list_changed` only where `initialize` declared `tools.listChanged`.** afk's had declared `tools: {}`. Declared, the CLI lists the tools again, whether the notification comes on its GET listen stream or ahead of a tool call's answer, and between turns as well as within one.
- **What a refresh brings is a tool it did not have, and the new shape of one it has not yet loaded.** A tool the conversation already loaded (through ToolSearch, or any tool once tool search is off) keeps the definition first sent: the API requests carry the old `input_schema` after the refresh.
- **`--resume` keeps it too.** A resumed CLI lists the new tools and still sends the old definition of one loaded before. So no revive brings a loaded tool's new shape: only a fresh conversation would.
- **The CLI passes a tool call's arguments through unchecked,** even a field its schema lacks or a type it contradicts. The server's validation is the only one.

## Decision

1. **A live session is told its tools changed.** `initialize` declares `listChanged`. Each `mcp/<server>` answer names the version of that tool list in `x-afk-tools`, and each hello reply names every server's version. The runner keeps the version its CLI last listed. Where the server's differs, it sends `tools/list_changed` once per version: on the CLI's listen stream (a GET the runner now holds open), or else ahead of the next tool call's answer (`tool-list-news.ts`). New tools reach a live session this way, with no revive.
2. **A call refused for its shape carries the tool's input schema as served now** (`STALE_SCHEMA`, `mcp-rpc.ts`), with a line saying the session may hold an older one. This is how a session that loaded a tool before an install learns the new shape, and its next call uses it. AFK-783 drove that on a rehearsal tier, across an adoption with no revive.
3. **A harness tool's input changes compatibly, for at least a release.** Every call the old input took, the new one takes: a new field optional, an enum or a bound widened, a type joined rather than replaced, and a two-call protocol whose first call is still the old call. The old shape goes only in a later landing, once a release carrying the compatible one is installed. A new shape a session must use rather than may use is a new tool name, which (1) delivers.
4. **The suite holds this.** `src/lib/tools/tool-inputs.baseline.json` holds every tool's input on every surface (`docs`, `client`, and a product session's by job: `explore`, `do`, and one per standing role, each probed as a seat with that role on — `PROBES` and `ROLE_SURFACE` in `whole-catalogue.ts`, since AFK-1119 and AFK-1110), prose taken out. `schema-compat.test.ts` fails a landing whose tools refuse a call the baseline took, naming the tool, its surfaces and the break. It also asks a compatible change to be recorded: `AFK_TOOLS_BASELINE=write pnpm vitest run src/lib/tools/schema-compat.test.ts`, which refuses to write a break. A deliberate break is recorded with `AFK_TOOLS_BASELINE=break`, in its own landing.

## Consequences

- A session started before this landing's install keeps what its CLI was given at start (no `listChanged`, no refusal schema until the server is new). Once the release is installed, a refused call carries the schema in every session, old runners included, since the server writes it.
- The baseline compares against main, not literally the installed release: stricter, since a field added and removed between two releases also counts. Refreshing it is part of any landing that changes a tool's input: since AFK-2564 the lander's `copies` check writes it with `write` and hands it back, so a compatible change lands with its new baseline as the lander's own commit, and a break still fails the landing.
- The refusal grows by the tool's schema (a few KB for `ask_questions`), which is read only when a call was wrong anyway.
- A changed *description* of a loaded tool never reaches a live session. Wording a tool's protocol into its result, as `land`'s first call does with `next`, is what reaches it.
