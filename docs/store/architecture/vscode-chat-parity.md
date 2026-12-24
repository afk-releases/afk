<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "VSCode chat parity" (2a0e49e1-213e-4f4b-84cc-9aa3d46d99fb); change it there. -->

# VSCode chat parity

How the Claude Code VSCode extension chat panel works, and what afk's session
UI took from it.

Extracted 2026-08-24 from the installed extension
`~/.vscode/extensions/anthropic.claude-code-2.1.241-darwin-arm64/`
(`webview/index.js` ~5MB minified React, `webview/index.css` ~380KB CSS
Modules, `extension.js`, `package.json`). Everything below is read from that
bundle, not from memory or screenshots. It drives the parity work on
`src/components/SessionPanel.tsx` and the cards it draws from
`QuestionCard.tsx` and `PermissionBody.tsx` (AFK-1099); the ledger at the end records what this
repo adopts, adapts, or skips.

The **Attachments** sections were read later, 2026-09-01, from
`anthropic.claude-code-2.1.252-darwin-arm64` — the bundle installed by then.
Nothing else below was re-checked against it, so where the two could have
drifted, the rest of this document is 2.1.241.

## Which CLI this repo runs, and what was re-checked at 2.1.261

afk runs the CLI that `@anthropic-ai/claude-agent-sdk` ships as a platform
binary (`optionalDependencies`, one per OS/arch), **not** whatever `claude` is
on `PATH`. The npm version is the CLI version — `0.3.241` is CLI `2.1.241`,
`0.3.261` is `2.1.261`, `0.3.280` is `2.1.280` — so upgrading the CLI is a
`package.json` bump and nothing else. `package.json` is the answer to "which
CLI does a session run?".

AFK-75 moved it from `^0.3.241` to `^0.3.261` and re-checked the parts of this
document that the codebase actually depends on:

- **The deny strings are unchanged.** Both are byte-identical in
  2.1.261's `webview/index.js` to the constants in `card-slot.ts`
  (`DENY_MESSAGE`, `DENY_REASON_PREFIX`) and to the assertion in
  `session-manager-lifecycle.test.ts`. Nothing to do.
- **The SDK surface afk calls is unchanged.** `CanUseTool`'s options object
  is identical between the two `sdk.d.ts`, and so are `Query.interrupt`,
  `setModel`, `supportedModels` and `close`. `getContextUsage` gained an
  optional `{detail}` argument whose default is the old behaviour. The whole
  0.3.241 → 0.3.261 type diff is additive; `tsc` and the suite were both
  clean on the bump alone. AFK-115 has since removed afk's only call to
  `getContextUsage` — see the pie, below.
- **The model catalogue is CLI-derived, and that is what carried Fable.**
  2.1.241 offered `claude-fable-5[1m]` → `claude-fable-5`; 2.1.261 offers
  `claude-fable-5-1[1m]` → `claude-fable-5-1`. afk's picker was never missing
  Fable, it was serving the older one, because `fetchModels` renders whatever
  the CLI hands back. A CLI upgrade therefore reaches the picker on its own,
  within the hour-long memo TTL — no code change per model.

AFK-386 (2026-09-23) moved it from `^0.3.273` to `^0.3.280` (CLI 2.1.273 →
2.1.280) and re-checked the same three things:

- **The deny strings are unchanged** — but checked against the newest
  *installed VS Code extension* bundle, 2.1.274, rather than 2.1.280. The
  extension is versioned independently of the SDK's npm/CLI number, so
  there is no 2.1.280 webview bundle to diff against; checking the newest
  one on disk (`ls ~/.vscode/extensions/`) and recording which version was
  checked is the right substitute. Both strings are still byte-identical
  in that bundle's `webview/index.js`.
- **The SDK surface afk calls is unchanged.** The 0.3.273 → 0.3.280
  `sdk.d.ts`/`sdk-tools.d.ts` diff is additive throughout — a new
  `mcpServer` provenance field on the permission-request type, an
  additional union member on `setMaxThinkingTokens`'s `thinkingDisplay`,
  `updateSettings`'s `source` widened from `'localSettings'` alone to
  `'localSettings' | 'userSettings'`, plus new control-request/response
  types (`SDKStartupFailureReason`, background-task and REPL tool
  schemas). None of the changed or added identifiers are referenced
  anywhere in afk's source (`grep` came back empty), so the diff cost
  nothing here.
- **The model catalogue carried Opus 5.5, the same way it carried Fable.**
  0.3.273 offered `default`/`opus[1m]` → `claude-opus-5[1m]`; 0.3.280
  offers the same two aliases → `claude-opus-5-5[1m]`. Opus 5.5 replaces
  the resolved id under the existing rows rather than adding a new one —
  five rows before and after, same display names — so no stored
  `default_model*` rung needed re-picking (each stores an alias like
  `opus[1m]`, never a resolved id). Verified end-to-end: a session started
  on `opus[1m]` against a scratch dev server reported `claude-opus-5-5` on
  its assistant events.

AFK-822 (2026-10-12) moved it from `^0.3.280` to `^0.3.296` (CLI 2.1.280 →
2.1.296) so sessions could draw again, and that bump changed behaviour, not
just types. 2.1.296 withholds the Artifact tool from an SDK host unless
`CLAUDE_CODE_ARTIFACT` is set (`sdk_default_off`), so `sessionEnv` sets it. It
also makes `/design` the user's command alone, so a session draws from the
Design Artifact type that `Artifact` `quickstart` (`intent: "design"`) names.
`tsc` and both suites were clean on the bump. The deny strings were not
re-diffed against an extension bundle this time. Re-checked live on a scratch
server, on the default account (Dev Squad Ltd): `init` reported 2.1.296 in
`auto`, the Artifact tool was there and quickstart found the Design type,
`rate_limit_event` arrived, the catalogue served Opus 5.5 as before, and one
session's `SendMessage` reached a peer, which answered.

AFK-850 (2026-10-13) took the Artifact tool away again, on purpose: sessions
draw with `afk:design` and publish to afk, so nothing a session makes lands on
claude.ai. `CLAUDE_CODE_ARTIFACT` left `sessionEnv`, and `sessionSettings`
sends `enableArtifact: false` to every session. Leaving the setting out was
not enough: probed on 2.1.296 at the `claude-vscode` entrypoint, the CLI lists
Artifact, ArtifactComments, ArtifactData and the `artifact-diagramming` skill
without the variable, and `false` takes all four away. The entrypoint spoof
stays, for the reasons `sessionEnv`'s comment gives, none of them the Artifact
tool.

One thing this bump surfaced that the CLI-upgrade mechanism above doesn't
cover: the picker reaching *this repo's dev run* (`localhost:2351`, restarted
after landing) is not the same as the bump reaching a live session anywhere
else on the platform. Every session the deployed instance spawns runs the CLI
out of `~/.afk/releases/<release>/node_modules`, a snapshot cut independently
of `main` — restarting the dev run has no effect on it. See *Working in an
isolated checkout*'s note (via AFK-353's decision doc) that "on this product a
session runs from a release, not from main" — a CLI bump is the same case as
that doc's guard: the change is real on `main` the moment it lands, but it
only reaches sessions at the next release cut.

Unadopted new surface goes on the board rather than here; this section records
only what is true of the codebase today. The three the bump turned up have all
since landed — AFK-114 system-prompt recording, AFK-115 context usage from the
stream, AFK-116 effort levels — and what each adopted is written where it
belongs below.

One piece of that surface is deliberately **not** adopted: `ultracode`, the
notch past Max on the extension's own effort slider (`Settings.ultracode`,
session-scoped through `applyFlagSettings`, offered only when the model takes
`xhigh` and workflows are enabled). It is a second thing wearing effort's
clothes — xhigh *plus* standing dynamic-workflow orchestration — and afk has
never made a spend decision of that order, let alone from a slider. AFK-116
built the dial without it.

Carried into the doc store from `VSCODE-CHAT-PARITY.md` when afk's prose
documents left the repo (AFK-29). It is the authority three live code
comments cite — the deny strings in `card-slot.ts` mirror the extension
verbatim, and the assertion in `session-manager-lifecycle.test.ts` is that they still
do.

---

## Visual system

### Design tokens

The webview defines an `--app-*` token layer over VSCode theme tokens:

| App token | VSCode token |
|---|---|
| `--app-primary-foreground` | `--vscode-foreground` |
| `--app-primary-background` | `--vscode-sideBar-background` |
| `--app-secondary-background` | `--vscode-editor-background` |
| `--app-secondary-foreground` | `--vscode-descriptionForeground` |
| `--app-input-background` | `--vscode-input-background` |
| `--app-tool-background` | `--vscode-editor-background` |
| `--app-error-foreground` | `--vscode-errorForeground` |

Brand constants: `--app-claude-orange:#d97757` (afk's `--accent` already
matches), clay button orange `#c6613f`, ivory `#faf9f5`, slate `#141413`.
Spacing scale 4/8/12/16. Radii in practice: **8px** composer/permission
card/popups, **6px** user message, **5px** tool body + 26px buttons,
**4px** menu items/code blocks, **3px** mention chips.

Fonts: body `--vscode-chat-font-family` @ 13px, `line-height:1.5`;
monospace `--vscode-editor-font-family` at `.85em`–`.9em` inside tool
bodies. Message list: 20px side padding, 40px bottom runway, `8px 0` per
row, and a 150px bottom gradient under the floating composer.

### The timeline (no `⏺`/`⎿` glyphs)

The webview does **not** use the terminal glyph vocabulary — grep finds no
`⏺` or `⎿` anywhere. Assistant/tool rows are timeline rows: `padding-left:
30px`, a `::before` 7px dot at `left:9px; top:15px`, and a `::after` 1px
connector line at `left:12px` joining consecutive rows (suppressed for
isolated rows, clipped at group edges). Dot colors are hardcoded:

- success `#74c991`, failure `#c74e39`, warning `#e1c08d` (user rows)
- pending/progress: default dot blinking, `1s linear infinite` opacity 1→0
- a tool with **no result that is no longer live renders as failure**

### User messages

Left-aligned `inline-block` (not a right-aligned bubble): 1px
`--app-input-border`, 6px radius, `--app-input-background`, `padding:4px
6px`, `white-space:pre-wrap`. Slash commands render monospace at `.9em`.
Interrupt markers map to friendly italic labels:
`"[Request interrupted by user]"` → *Interrupted*,
`"[Request interrupted by user for tool use]"` → *Tool interrupted*.

### Tool calls

- Header: **bold tool name span** + `.85em` monospace secondary span,
  2-line clamp. Per tool: `Read basename (lines N-M)`, `Bash` +
  *description* (not the command), `Edit basename`, MCP →
  `humanizedServer [toolName]`, `Agent:` + description, TodoWrite →
  literally `Update Todos`.
- Body: `.5px` border, 5px radius, `margin:8px 0`, a
  `grid-template-columns:max-content 1fr` grid with literal **`IN`** /
  **`OUT`** row labels (`.85em`, `opacity:.5`, monospace).
- Truncation: no chevron — content is clipped to `max-height:60px` with a
  `mask-image` fade from 50→60px; clicking opens the full content in an
  editor tab. Long content threshold: >250 chars or >3 lines.
- Edits show a summary line (`Added N lines, removed M lines` /
  `Modified` / `Edit failed`) and an embedded Monaco diff capped at 200px.
  Diff stats use `--vscode-gitDecoration-{added,deleted}ResourceForeground`.
- Denial reasons render under the call as `**Reason:** <text>`.
- Todos: `✽` = in-progress (indeterminate checkbox), `✓` = done,
  completed items line-through. VSCode draws them at 70% opacity; afk's are
  struck and muted, with no opacity, and its `IN`/`OUT` labels are muted
  rather than at `.5` (AFK-2085, WCAG 1.4.3).
- Consecutive tool-only messages can fold into a header row: label +
  count (`Explored 7 tool calls · 1 failed`, `Thought for 12s`,
  `Running Bash…`) with a chevron.

### Thinking blocks

`<details>` with a marker-less summary: label + token count + a 16px
chevron rotating 90° over 150ms. Current (V2) style is **not italic**;
summary and content in `--app-secondary-foreground`, summary at 80%
opacity until hover/open (afk's summary is muted, turning to the foreground
on hover, with no opacity: AFK-2085). Labels: `Thinking...` while live, `Thought for
Ns` when finished. Collapsed by default; Ctrl+O toggles all.

### Working indicator

A spinner row after the last message (only when busy and no permission
pending), faded in over 300ms:

- 12-frame ping-pong at **120ms/frame**: `· ✢ * ✶ ✻ ✽ ✽ ✻ ✶ * ✢ ·`,
  `1.5em` monospace, claude orange (recolors per permission mode).
- A rotating gerund from a ~95-word list (Simmering, Pondering,
  Clauding, Reticulating, Flibbertigibbeting, …) + `...`, right-padded to
  the longest verb so the row never reflows. Rotation at 2s, 3s, 5s, then
  every 5s. Forced to `Compacting` while compacting.
- **No** "esc to interrupt" hint, no elapsed seconds, no token counter.

### Composer

- 680px max width, centered; 8px radius; floats over a 150px gradient.
- Focus ring: accent-colored border + `0 0 0 3px` glow at 12% opacity;
  ring color changes per permission mode (orange default, foreground
  acceptEdits, focusBorder plan, error red bypass/auto).
- Input is `contentEditable="plaintext-only"` with a mirror layer for
  mention chips; placeholder via `data-placeholder`.
- Footer bar (`.5px` top border, 26px square controls): `+` attach menu,
  command-menu button, context-usage pie, selection chip, spacer,
  permission-mode picker, send button.
- Send button: 26px, 5px radius, ivory `#faf9f5` icon on clay `#c6613f`;
  becomes a **stop button when busy and the input is empty**; with text
  typed while busy it stays a send button.

### Permission prompt

Card above the composer (`max-width:680px`), 8px radius, up to three
**full-width, left-aligned, stacked** buttons each prefixed with a dimmed
number, plus a reject-reason input and an `Esc to cancel` hint. Unselected
buttons are transparent with a 1px inset hairline; the focused one fills
with `--vscode-button-background`.

While a card is up the composer is hidden — unless the user had already
typed, in which case it stays with the hint `Waiting for permission…`.

### Chrome

No persistent status footer. Header holds only an editable session title.
Errors are a dismissible banner at the top of the chat. Context usage is a
pie button in the composer footer that **only appears below 50% remaining**
(usable window = `contextWindow − maxOutputTokens − 13000`). The button is
**icon-only**: the % lives in the tooltip (`N% context used — click to
compact`) and a **hover** popup (`N% of context remaining until
auto-compact.` / `Click to compact now.`); clicking sends `/compact`. The
arc is quantized into three severity steps by used-% (**<62.5% → half arc,
<87% → three-quarter, ≥87% → near-full**), clay orange over a 15%-opacity
track — the low-context hint escalates at those thresholds. No dollar cost
is displayed anywhere.

**The pie never calls `get_context_usage`.** Read at 2.1.261 (AFK-115), and
worth stating plainly because the opposite is the obvious guess. The webview
keeps a `usageData` signal — `{totalTokens, totalCost, contextWindow,
maxOutputTokens}` — fed entirely from messages it is already being sent:

- every **assistant** message with a `usage` block and no `parent_tool_use_id`
  sets `totalTokens = input + cache_creation + cache_read + output`. Each
  message carries the running total, so it assigns rather than accumulates,
  and a subagent's own usage is excluded by that guard.
- every **result** takes `contextWindow` and `maxOutputTokens` from
  `modelUsage[currentMainLoopModel]`, each half falling back to what it
  already held. This is the only message that says how big the window is.
- **`compact_boundary`** zeroes `totalTokens`; a conversation reset zeroes
  the cost too.

`get_context_usage` is reserved for the separate per-category **"Context
usage" dialog**, fetched once when that dialog opens — and called bare, i.e.
`detail: 'full'`, because a category breakdown is exactly what the dialog
renders. 2.1.261 added `detail: 'summary'`; the extension does not use it.

---

## Behaviour

### Input

- **Enter sends; Shift+Enter and Ctrl+J insert a newline.** Optional
  setting flips to Cmd/Ctrl+Enter-to-send. IME composition respected.
- 50,000-char cap, truncated with an appended
  `[Message truncated - exceeded 50,000 character limit]` marker.
- **Sending while busy is allowed** — placeholder becomes
  `Queue another message…`, the message is appended to the transcript
  immediately, and the CLI's stream-json input does the queueing. There is
  no client-side queue UI or un-queue affordance.
- **ArrowUp/ArrowDown cycle prompt history** — only when the caret is at
  the very start/end of the input; the in-progress draft is stashed and
  restored when cycling past the newest entry; history resets on submit.
- `@`-mentions (files, folders, terminals, browser tabs) and `/`-command
  autocomplete are regex-triggered at the caret; file paths are sent
  **verbatim** (`@src/foo.ts#L10-20`) and resolved by the CLI. Slash commands
  come from the CLI config, not a hardcoded list.

### Attachments

Three ways in: a paste of any `clipboardData` item with `kind === "file"`
(`preventDefault`; a text paste falls through to the input); a drop on the
panel; and the `+` menu's first row, *Upload from computer*, which is an
`<input type="file" accept="*/*" multiple>`. Files are read as data URLs and
held as chips until the message is sent.

The classifier (`kK1`/`SX0` in `webview/index.js`) sorts each file into one of
four:

- **image** — one of `image/jpeg|png|gif|webp`. `image/svg+xml` is *not* in
  that list; an `.svg` reaches the text branch by its extension instead.
- **pdf** — `application/pdf`.
- **text** — `text/*`, or one of 14 `application/*` types (`json`, `xml`,
  `javascript`, `typescript`, `x-javascript`, `x-typescript`, `x-yaml`,
  `yaml`, `x-sh`, `x-shellscript`, `sql`, `graphql`, `toml`, `x-toml`), or a
  filename whose extension is in a 125-entry set, or whose whole lowercased
  name is in that set or is one of `license`, `readme`, `changelog`,
  `authors`, `contributors`, `copying`. The extension list carries the common
  case: a browser reports `""` for `.log`, `.ts`, `.rs` and most of what a
  developer drags in.
- **unsupported** — everything else, refused with the composer error
  *"Unsupported file type(s): X. Supported types: images (PNG, JPG, GIF,
  WebP), text files, and PDFs. To reference unsupported files, please include
  its absolute file path in your prompt…"*

Blocks, in this order, with the typed text pushed **last**:

    {type:"image",    source:{type:"base64", media_type, data}}
    {type:"document", source:{type:"base64", media_type:"application/pdf", data}, title:<filename>}
    {type:"document", source:{type:"text",   media_type:"text/plain", data:<decoded>}, title:<filename>}

There is **no size cap anywhere in the webview**. Sending is still gated on
non-empty text (`if(!t1)return`) — a message of attachments alone cannot be
sent.

Chips are a 24px pill, 4px radius, max-width 180px: a 12px thumbnail (images)
or a kind glyph, the filename at 11px/500, a muted `W×H` meta for
images, and a hover-revealed ✕ over a gradient. They sit above the input while
composing (with a bottom hairline) and inside the sent user bubble above its
text. Clicking an image chip opens a fixed full-screen preview (`#000000d9`
backdrop, 90vw/90vh contained image, a 28px close button at `-12px/-12px`,
Esc closes); clicking a document chip downloads it.

One limitation worth knowing: the sent-message renderer reads the API content
blocks back, and an `image` block has no `title` — so the extension labels
every sent image `image.<subtype>`. Documents keep their name through `title`.
- Shift+Tab cycles permission mode. Tab accepts a proactive prompt
  suggestion. Ctrl/Cmd+D dictation.

### Interrupt

Three paths: the stop button; **plain Escape** anywhere (unless a
permission card is on screen — then Escape rejects); and rejecting a
permission without a reason. The CLI echoes synthetic user text
(`[Request interrupted by user]`) which is rendered as an italic
*Interrupted* label. In-flight tool calls simply never receive a result
and their dot falls back to failure.

**Claude Code's own cancel is not an interrupt** (AFK-1497). When the CLI
ends a tool batch to deliver a queued message (a background task's
notification, a peer's `SendMessage`), the call it skips gets the text *"The
user doesn't want to take this action right now. STOP what you are doing and
wait for the user to tell you how to proceed."*, with
`tool_result_meta[].non_execution_kind: "cancelled"` and no
`permission_decision`. No person did anything. Read in 2.1.296's binary, one
function picks the text: `permission-stop` has its own, and `interrupt` says
"Nothing refused it" only behind the server-side flag `tengu_fizzy_grove`.
Every other cause gets that sentence, and the cancel is written on an
already-aborted turn, so no PostToolUse(Failure) hook runs and PostToolBatch
hooks are cancelled. So `phantom-cancel.ts` recognises that exact text and kind
on a main-thread result. Unless afk interrupted the turn itself (Stop, End, a
cell's pause `now`, a reap), the session manager sends the session a platform
message straight away, saying nobody declined, naming the call and the time,
and telling it to re-run the call and carry on. It records each one as a
`phantom_cancel` event (`tools`, `toolUseIds`, `turn`, `at`). AFK-1498 removes
all of this once the sentence stops appearing.

### Permission flow

Response payload: `accept({updatedInput}, updatedPermissions)` /
`reject(message, interrupt)`. Exact deny strings:

- No reason typed → `interrupt:true` with message:
  > The user doesn't want to proceed with this tool use. The tool use was
  > rejected (eg. if it was a file edit, the new_string was NOT written to
  > the file). STOP what you are doing and wait for the user to tell you
  > how to proceed.
- Reason typed → `interrupt:false`, same prefix ending
  `…The user provided the following reason for the rejection: <reason>`.

Buttons: `1 Yes` / `2 Yes, and don't ask again` (variants:
`Yes, allow all edits this session`, `Yes, allow <rule> for <destination>`)
/ `3 No` + `Tell Claude what to do instead` textarea. Number keys 1–3,
arrows move focus, Enter activates, Esc rejects. The "don't ask again"
destination cycles `this session / this project (just you) / all projects /
this project (shared)` and is persisted by the CLI via
`updatedPermissions`, not by the webview.

Per-tool headers: `Make this edit to <path>?`, `Allow write to <path>?`,
`Allow reading from <path>?`, `Allow this Bash command?` (the command is
**editable** before approval), `Allow fetching this url?`, generic
fallback `Do you want to proceed with <toolName>?` + collapsible JSON.
Edit/Write in sidebar mode open a real VSCode diff editor instead; the
user can hand-edit the proposal before accepting (accepted edits are
returned as `updatedInput`).

Permission modes: `default` (Manual), `acceptEdits`, `plan`, `auto`
("approve actions that pass a safety check, pause for anything risky"),
`bypassPermissions`, `dontAsk`. Unfocused panels raise an OS notification
`Claude is requesting permission to use <tool>` with a View button.

### Plan mode

The plan opens as a markdown preview beside the chat; selecting text in
the preview adds comments that are folded into the accept payload
(`userFeedback`) or the reject message. Buttons: `Yes, and auto-accept` /
`Yes, and manually approve edits` / `No, keep planning`.

### Rewind / checkpoints

Esc-Esc within 800ms on an empty input opens "Rewind to…" (list of past
prompts); per-message hover menu offers fork/rewind/both. A dry-run shows
`N line(s) will be removed and M added across K file(s)` with the caveat
`Rewinding does not affect files edited manually or via bash.` Wire:
control requests `rewind_files {user_message_id, dry_run}` and
`fork_conversation`.

### Session lifecycle

- Title auto-generated from the first message (`generate_session_title`),
  kept unless the user renamed.
- Session state broadcast as `waiting_input | running | idle`; tab icon
  variants (pending/done logos) + activity-bar badge for unseen
  completions and pending permissions while unfocused.
- Compaction: live status verb `Compacting`; transcript boundary rendered
  as `<details>`: `Compacted chat · manual|auto · Nk tokens freed`.
- Subagent progress: `tool_progress` events carry a rolling window of the
  last 3 tool names + tokens/tool-uses/duration per task.
- Message rating (thumbs) per assistant message; `/btw` side-question
  panel; proactive prompt suggestions accepted with Tab.

### Transport (for reference)

Webview ↔ host is RPC over `postMessage` (`launch_claude`, `io_message`,
`interrupt_claude`, plus ~100 typed `request` subtypes). Host ↔ CLI is the
stream-JSON control protocol (`can_use_tool`, `set_permission_mode`,
`set_model`, `get_context_usage`, `rewind_files`, …) — the same surface
the Agent SDK's `Query` exposes (`interrupt()`, `setPermissionMode()`,
`setModel()`, `supportedModels()`, `getContextUsage()`,
`applyFlagSettings()`). afk drives four of those: the three `LiveSession`
has always held, plus `applyFlagSettings` for the effort dial.

---

## Parity ledger for this repo

Status as of 2026-08-24. Everything browser-verified against a live
session unless noted.

### Done

**Visual (`SessionPanel.tsx` and, at a commit carrying AFK-7847, `Session{Tool,Timeline}Rows.tsx`; `cc-*` in `globals.css`):**
- Timeline transcript: 30px gutter, 7px status dots (success `#74c991`,
  failure `#c74e39`, warning `#e1c08d`, blinking while pending), 1px
  connector lines clipped at group edges
- Tool calls: bold name + mono secondary per the extension's per-tool
  rules; IN/OUT body grid; 60px mask-fade clip with click-to-expand;
  Edit diffs as +N/−M stats with old/new blocks; TodoWrite `✓`/`✽`
  checklist; auto-mode denials under the call's header (AFK-164). The reason
  is the SDK's `permission_denied` frame, folded onto the call by
  `tool_use_id`. Where a classifier judged the call (not a rule, the mode or
  an outage: "Classifier unavailable", or a reason starting "Stage 2
  classifier error", which blocked on stage 1 alone and tells the model to
  retry, AFK-583), the line adds **Authorise**, which the
  extension does not have. It sends consent to the exact action as an
  ordinary message, worded as a false-positive confirmation too because the
  frame never names the rule, and the row reads "Authorised" once that
  message is in the transcript. The line stays visible on a collapsed
  phone row. An **Artifact** row's secondary is its page, as a link: the
  `url` the call was handed, or the one its publish came back with on the
  result's first line. It opens in a new tab without toggling the row, and
  only `https:` is linked. A pending publish names its file (AFK-165). The
  extension has no such rule, because a Claude Code host shows the published
  page itself. So sessions ask about "the link above", and here that link
  was dead text in the collapsed OUT body.
- Thinking as chevron-rotating `<details>` (V2 style, non-italic)
- Left-aligned bordered user messages; slash commands monospace; italic
  *Interrupted* markers; meta lines; error styling
- Spinner row: 12-frame `· ✢ * ✶ ✻ ✽` ping-pong @120ms in Claude orange
  with rotating padded gerunds (2s/3s/5s schedule)
- Composer: 680px, 8px radius, orange focus glow, footer bar with 26px
  controls, clay `#c6613f` send button, bottom fade gradient
- Context pie: icon-only, quantized clay arc (<62.5 / <87 / ≥87 used-%),
  appears below 50% remaining, hover popup, click sends `/compact` over
  stream input, as the platform's own compactions do (*Compacting a
  session*)

**Behaviour:**
- Enter sends; Shift+Enter and Ctrl+J newline; IME-safe
- Send-while-busy queueing ("Queue another message…"); ArrowUp/Down
  prompt history with draft stash
- Send ⇄ Stop button on busy+empty; plain Escape interrupts (permission
  card takes precedence)
- Permission card: per-tool headers, stacked numbered buttons,
  "Tell Claude what to do instead" reason input, 1/2/arrow/Enter/Esc
  keys, composer hidden while pending ("Waiting for permission…").
  afk's own addition (AFK-1566), on it and on the command card: a press
  reads "Sending…" and locks every control and key until the card leaves
  its slot; a press that fails says so under the card and unlocks it
  (`CardPress`, `src/lib/card-press.ts`)
- Deny semantics with the extension's exact strings (backend
  `LiveSession.resolvePermission`): bare deny → `interrupt:true`; typed
  reason → `interrupt:false`, Claude continues — verified both ways
- **AskUserQuestion renders as the question form**, not a generic
  proceed? prompt: header chips, radio/checkbox options with
  descriptions, an always-present "Other" with `Type your answer…`,
  primary button relabelled **Submit answers** (disabled until every
  question is answered, "1" key gated the same way). Answers return in
  the permission response as `updatedInput = {questions, answers}` with
  answers keyed by question text, multi-selects comma-joined, "Other"
  replaced by the typed text — the extension's exact shape
  (`resolvePermission` now takes an `updatedInput` override). The question
  renders as markdown in full through `Markdown`, since sessions write
  backticks, bold and links there. Option labels and descriptions render
  through `InlineMarkdown`, which is phrasing only, because each option is a
  `<button>`: a link there is coloured text, and the click picks the option
  (AFK-146). The same `QuestionBlock` (`QuestionCard.tsx`) draws the `ask_questions` card. Verified
  end-to-end: single-select, multi-select, and Other all came back to
  the model verbatim. Note: this needs the card answered before the
  CLI's `askUserQuestionTimeout` (default 60s) resolves the tool itself.
- Dead pending tool → failure dot; streaming flags cleared on `result`
- **The context pie is derived from the stream, as the extension's is**
  (AFK-115). `Transcript` carries a `usage` field and a `contextRemaining`
  getter reducing the three messages listed under Chrome above, including the
  `compact_boundary` reset; `useLiveSession` reads it the way it reads
  `model`, and hands the raw `usage` on as well, for the Explorations
  details pane's context bar (AFK-231). The extension's denominator is used verbatim —
  `contextWindow − maxOutputTokens − 13000`.

  afk briefly did this the other way, asking `getContextUsage` over
  `/api/sessions/[id]/context` on every turn boundary. Both are gone. The
  call's default counts each context category through the token-count API,
  one round trip per category per call — measured at 531ms against 4ms for
  the `summary` mode 2.1.261 added — to feed an arc with three steps that
  only renders below 50% remaining. Deriving it costs nothing, tracks a turn
  in progress rather than only its end, and works on a **detached** session,
  where the route used to 410 and the pie simply vanished.

  Verified end-to-end: a real CLI session's persisted events replayed through
  `Transcript` gave `contextWindow` 1,000,000, `maxOutputTokens` 64,000 and
  40,520 used — 96% remaining against the 923,000 usable window — and a
  seeded high-usage transcript rendered the pie at 24% in the browser with no
  request to `/context`. One trap it caught: `modelUsage` is keyed
  `claude-opus-5[1m]`, which matches the model `init` reports but **not** the
  `claude-opus-5` every assistant message carries. Keying off the latter finds
  nothing and the pie silently never draws.

  When the per-category breakdown dialog is built, it wants
  `getContextUsage` back — bare, `full`, once per open, as the extension has
  it. The wire was deleted rather than left dead.
- **Detached sessions read as detached in every list.** Dots used to
  reflect the stored status, so a dead-but-idle session showed green.
  `SessionManager.withLiveStatus` now maps rows through the live map
  before any surface renders them: a row this process does not own
  reports `ended`, because nothing here can stream, interrupt or answer
  it. The rows themselves are reconciled at the next boot (TODO-56) —
  see [Session lifecycle](sessions/lifecycle/how-a-session-ends-and-what-a-restart-corrects.md).

**Session chrome (`SessionChrome.tsx` — its `SessionComposer`, `SessionHeader`
and `SessionStrip` are mounted by `Explorations`, which the global
`/explorations` screen renders (AFK-323; it was a tab on each product and
client page until then); `SessionHeader` and `SessionStrip` also by
Activity's session region, and `SessionHeader` by a session's own page,
`/sessions/<id>` (AFK-831). `AttachedSessions`, the pane beside the
Todos tab, went with AFK-833):**
- **Activity's session region picks what is doing the work (AFK-2289).**
  `ActivitySession` shows a `?session=` the person picked; otherwise, for a
  card whose Do waits on its Verify, that round's Verify session
  (`regionVerifySession` in `verify-words.ts`): live, or ended and kept until
  the Do wakes and clears its verify wait. While the round waits for a slot,
  and once the Do is back at work, it shows the newest Do session. The
  default is worked out on every read, not fixed at selection. The todo's
  session list (`GET /api/todos/[id]/sessions`, `todoSessionsPage`) carries
  each round's Verify session on its latest page with a `verify` field (the
  round it read), so the header's picker lists them among the Do's, newest
  first, as "Verify · round N" with how each ended: "passed Sat 00:15",
  "sent back 2 findings", "reading" (`verifyPickerWords`).
- **A card whose Do sleeps on its landing shows the landing (AFK-2291).**
  Ahead of the Verify rule above, and with no `?session=` picked, the region
  shows `LandingRegion` (AFK-4953) for a card whose todo waits on a `landing` wait: its
  card's `landing` on the board. It keeps the landing once the landing ends,
  until the Do wakes and its wait goes; then it falls back to the rules
  above. `?session=landing` (`LANDING_SESSION` in `landing-words.ts`) still
  names it.
- **From the `hub` delivery that carried AFK-10697's change at 22:24 UTC on 26 Nov 2026, the picker
  lists every landing the todo has had.** Until then it listed a landing only
  while the Do slept on it, first, as a pinned row (`SessionHeader`'s
  `pinned`), and the path's steps opened their own pages. From that delivery,
  the todo's latest page of sessions carries its landings too (`landings`,
  read in one statement by `landingPicksOfRef`, with only a row's fields),
  and the header's picker, headed Work on Activity (Sessions elsewhere),
  lists them among the Do and its Verify rounds, newest first by when each
  began (`SessionHeader`'s `others`, `interleaved`). From that delivery a
  landing's row names it as the todo page's Work section does
  (`landingTitle`: "Landing on afk as c87fb2d", "Main on afk already
  contained it", "Landing on afk"), then its state word and when it ended
  ("conflict 05:48") and its age; the card's own landing, while queued or
  running, keeps its place or step instead (`landingRows` in
  `ActivitySession.tsx`). From that delivery picking one shows it with
  `LandingRegion` at `?session=landing:<id>` (`landingSession`), whatever
  became of its Do, and an address naming a landing the todo doesn't have
  is replaced by the default once the list loads, with no history step.
  From that delivery the list spans the header's row below `lg`, at 44pt
  rows. From that delivery, on Activity, the path's Started, Do, Verify
  round, Landing and Landed steps open what they name in the pane, as links
  to the page with `session` set (`JourneyInPane`, which `TodoDetail` wraps
  itself in where `sessionBeside`; `inPaneSession` in `journey-steps.ts`),
  so below `lg` they open it full screen with a back named for the card's
  ref. The
  region reads the landing by its id, `GET /api/landings/[id]` (`landingView`
  in `landing-read.ts`, the landing page's read), polled every 5 s only
  while it is shown, so the board's poll never carries a check's output. It
  lists the steps as `LandingList` draws them, with Open the landing and the
  selected step's output under them. A running check's tail
  (`check_run_tails`) and a failed check's `check_runs.output`, and the
  landing's error, pass through the current redaction rules on that read
  (`redactValue` with `currentRules()`), as a transcript's do.
- **One stream per session, held by the host where two things read it
  (AFK-231).** `SessionPanel` opens its own `useLiveSession` unless handed
  one as `live`; `Explorations` opens the selected session's once and hands
  it to both the panel and its details pane, whose toggle rides
  `SessionHeader`'s `actions` slot, before End.
- **The extension's empty state is gone (AFK-148).** It was a hint above the
  same bottom composer; now a session is typed in exactly one place, the
  composer at the head of an explorations column, which stays mounted after a
  start and is remounted empty. The hint sits where the transcript would when
  there is nothing to show
- The new-session composer carries the full footer including a **model
  picker** — the prime moment to choose a model. Models come from
  `/api/models`, which mirrors the extension's mechanism: the catalogue
  arrives in the CLI's init handshake (`supportedModels()` merely reads
  it), so the server spawns a promptless throwaway `query()`, reads the
  list, and `close()`s it — no tokens, ~a second — memoised in-process. A
  look answers what is held, however old, and one past its hour is fetched
  again behind the look (`model-list.ts`, AFK-4109), so CLI upgrades surface
  within about an hour of use without a restart; a server, a hub's leader
  among them, fetches it once after its warm-up, so only a look that finds nothing held waits for
  the spawn. A failed fetch is tried again no sooner than a minute later. The
  catalogue itself never persists. The picker degrades to a disabled fallback
  label only while a cold fetch is in flight or failed, or once every refresh
  has failed for two hours since the last good fetch. The chosen value is passed through the
  start routes into `query({ options: { model } })` — verified end-to-end
  (picked Haiku pre-start; init reported `claude-haiku-4-5-…`)

  **What persists is the nine model defaults, and only the Settings page
  writes them (AFK-118).** Picking here starts *this* session on that model
  and stores nothing; the picker seeds from the Explore rung (AFK-149), resolved
  for the place the where-picker names (AFK-982) — its own value, else the base — which is what anything typed into Explorations
  runs on. This is a deliberate divergence from
  the extension, which has no equivalent of a per-job default and no such
  page — see the [Entity model](entities/settings-which-are-not-entities.md) for
  the chain, and [ADR 0006](../adr/0006-a-sessions-model-is-resolved-from-its-job-not-recorded-on-the-session.md) for why
  a resume resolves it again rather than reading a column.

  The picker itself is the app's `DropdownMenu` since AFK-118, not the
  hand-rolled popup this section originally described: it serves three
  surfaces (composer, mid-session switch, nine settings rows), and the
  keyboard navigation and focus management come with the primitive. The
  mid-session menu carries one line the extension has no need of — *"This
  conversation only — the defaults in Settings stay put."*
- **The effort dial, rehomed from the permission-mode popup** (AFK-116). The
  extension puts it at the foot of the popup afk deliberately does not have —
  the harness is pinned to `permissionMode:"auto"`, see *Won't do* below — so
  it sits at the foot of the model popup instead, which is the only other
  place the two dials are read together. Effort is meaningless without a
  model: the levels on offer are the model's own
  (`supportsEffort` / `supportedEffortLevels` off the same catalogue rows),
  and on a model with none — Haiku, alone among what the CLI offers — the
  rule and the row are simply absent rather than disabled.

  Its anatomy is read from the bundle and copied: a divider, a row of
  `⚡ Effort (High)` with the level dimmed, and a **76×18 track** with a 14px
  thumb on a 2px inset, notches 4px and evenly spaced, the fill running to the
  thumb's trailing edge. Press or drag to any notch. Labels are the
  extension's own — Low / Medium / High / **Extra high** / Max.

  **Auto is where this diverges, and it is the interesting half.** The
  extension has no such state: effort always has a value there, and an unset
  one puts the thumb at Low. Here nothing is a real answer — no effort
  parameter is sent and the CLI picks — so it must not read as a level
  somebody chose: unset paints the notches alone, no fill and no thumb, and
  pressing the notch the thumb is on returns to it. The row is a menu item
  that cycles (Auto → Low → … → Max → Auto), which is the whole keyboard
  story and reaches Auto without inventing a focus stop the menu primitive
  does not manage.

  The consequence to hold on to: **null is a value the dial genuinely holds**,
  so nothing may infer "not asked yet" from it. The pre-session composer seeds
  from `defaultEffort` behind a one-shot flag rather than an `=== null` test,
  and `useLiveSession` applies a change when an `effort_changed` event
  *arrives* rather than when the transcript's value is non-null — the latter
  silently dropped a replay whose last change was a return to Auto.

  Storage and mid-session behaviour are the model's, exactly: eighteen
  settings keys rather than nine, one chain, written only by the Settings
  page. A mid-session change goes through `applyFlagSettings({effortLevel})`
  — the flag layer, which is the only layer `max` is allowed in — and leaves
  an `effort changed · Max` info row, `model changed`'s twin. Verified against
  a real CLI: started on Sonnet at `low`, turned to `max` mid-turn and back to
  Auto, with every notch, a drag and the row's cycle agreeing with the server
  at each step.
- Session history: header dropdown of rows (status dot · title ·
  relative time, newest first), modeled on the resume list. No "+" beside
  it since AFK-148: the composer heads the explorations column, and a todo's
  sessions start by mode from the todo

**Attachments (`Attachments.tsx`, both composers — AFK-49):**
- All three ways in: paste of any `kind === "file"` clipboard item, drop
  anywhere on the panel, and the `+` footer menu. Both composers have
  them — the live one in `SessionPanel` and the new-session one in
  `SessionChrome` (`SessionComposer`), so a session can be *started* from a
  screenshot.
- The extension's classifier ported verbatim into `src/lib/attachments.ts`
  (`classifyAttachment`), same media-type lists and same 125-entry
  extension set, and the same three block shapes with the typed text
  pushed last. No size cap on the extension's kinds, and text still required to send — both the
  extension's own behaviour; since 09:27 UTC on 23 Dec 2026 (AFK-14763), a Word, Excel or PowerPoint file past 32 MB is refused (`OFFICE_MAX_BYTES` in `attachments.ts`). Until AFK-14763, unsupported files raised its
  exact sentence; since 09:27 UTC on 23 Dec 2026 (AFK-14763),
  the classifier has a fourth kind and the sentence is adapted (below).
- Chips per the pill above: thumbnail, filename, `W×H` on images,
  hover ✕; above the input while composing, inside the sent bubble after.
  Image click opens the full-screen preview (Esc closes, in the capture
  phase so it doesn't also interrupt the turn); document click downloads.
- Verified end-to-end against a live CLI: an image, a `.log` and a PDF
  attached in one message all came back answered correctly
  ("Magenta; bramblewick; quinceflax"), through both composers and all
  three entry points, and a dropped `.mov` was refused. The three block
  shapes were also probed directly against `query({prompt: <iterable>})`
  first — the extension proves they reach the model, but it hands them to
  the CLI by a different path than afk's.

**Adapted rather than copied:** "open in editor tab" → inline
expand-on-click; Monaco diffs → colored old/new blocks + summary;
contenteditable+mirror → plain textarea (no mention chips yet); model
picker is a footer popup instead of living in a command menu.

Attachments diverge in four deliberate places, all recorded here because
they are the parts a future reader would otherwise "correct" back:

- **Word, Excel and PowerPoint files go as their text** (AFK-14763). From
  09:27 UTC on 23 Dec 2026 (AFK-14763), `classifyAttachment`
  has an `office` kind for `.docx`, `.xlsx` and `.pptx`, which the
  extension refuses. Both send routes read each in the wiki tools' worker
  first (`office-read.ts`, 6 s a message), and it goes as a text
  `document`, kept in `session_attachments.text` for a held message. The
  refusal sentence drops the path clause and names them (*"…text files,
  PDFs, and Word, Excel and PowerPoint files (DOCX, XLSX, PPTX)."*), one
  string for the composer and `add_asset`.

- **Bytes live in a `session_attachments` table**, not in the transcript.
  The extension holds data URLs in webview memory and re-sends them
  through `postMessage`; afk's transcript is an SSE replay of persisted
  events, so base64 in a `user_input` payload would ship every screenshot
  again, 4/3 inflated and uncacheable, on every reload. The event carries
  `{id, name, mediaType, size}` and the panel fetches
  `/api/sessions/[id]/attachments/[attachmentId]`, served `immutable`.

  AFK-122 built a **second** store on this pattern and not on this table:
  `assets`, owned by the todo or document whose markdown points at it. The
  two answer different questions — what was said in a conversation, against
  what a piece of prose points at — and the split is argued in the
  [Entity model](entities/assets-designs-and-the-switches-on-a-repo.md). Composer
  attachments are untouched by it. What the two do share is this module:
  `classifyAttachment` and `AttachmentUpload` decide what may enter either
  store. `ImagePreview` opens a transcript attachment, and an `asset:` image
  opens in `ImageViewer`, the image viewer outside the transcript (AFK-4966).
- **From the `hub` delivery that carried AFK-13833's change at 19:41 UTC on 15 Dec 2026, a document sent mid-turn waits for the turn's end** (AFK-13833). Claude
  Code 2.1.296 folds a message queued mid-turn (`queued_command`) into the
  running turn from its text and image blocks alone, so a PDF or text file
  sent then never reached the model, though its words did. From the `hub`
  delivery that carried AFK-13833's change at 19:41 UTC on 15 Dec 2026, `sendUserMessage` holds a
  person's message whose blocks hold a `document` while the CLI is in a turn
  (or starting with something already said): its `user_input` is marked
  `held`, a `held_messages` row names it, and it goes as one message of its
  own when the turn ends, words, files and a note of when it was written
  together. Text and images still go in mid-turn. *A batch left unanswered
  parks the Do, and how a tell is heard* says how the hold is claimed,
  heard and put back.
- **Chips show the real filename.** The extension's `image.png` label is a
  consequence of reading the API blocks back — an `image` block has no
  `title` — not a decision. Reading from our own event costs nothing and
  keeps `login-error.png`.
- **The `+` menu has one row** (*Upload from computer*) until item 8
  lands, rather than being a button that skips the menu. Structural
  parity: the popup exists and gains rows.

### To do

Feasible, in rough value order (reorder freely):

1. **Tool-call folding / Focus view** — collapse consecutive tool rows
   into "Explored N tool calls · M failed" headers with live status
   ("Running Bash…"). Pure frontend; biggest remaining delta on long
   transcripts.
2. **Thinking duration + Ctrl+O** — "Thought for Ns" (client-side timing
   from event timestamps); toggle-all-thinking shortcut.
3. **Subagent/Task progress** — rolling last-3 tool names + token/
   duration per task from `tool_progress` events (already persisted in
   the event stream; renderer only).
4. **Compaction boundary** — "Compacted chat · manual|auto · Nk tokens
   freed" details block. (The spinner verb already reads "Compacting"
   while one runs.) A compaction afk makes of its own accord draws its
   own row under the UX standard's *A line afk writes for its own act
   reads true however the act ends*, so the block would draw no second
   row for it.
5. **Session title generation** — the control protocol supports
   `generate_session_title`; we truncate the first prompt today.
6. **Unseen-completion signals** — web equivalent of the extension's tab
   icon/badge: document.title / favicon change when a session finishes
   or needs permission while unfocused.
7. **@-file mentions + slash autocomplete** — needs a file-list endpoint
   and command registry; the extension's mechanics (regex at caret,
   chips, CLI-resolved `@path#Ln-m`) are documented above. When it lands,
   the `+` menu gains its second and third rows (see Attachments, below).

### Won't do (deliberate)

- **Permission-mode picker + Shift+Tab cycling** — the harness is pinned
  to `permissionMode:"auto"` with human-only escalation; a mode UI would
  fight that founding decision. It is the reason the effort dial lives under
  the model picker here: this is the popup the extension hangs it under, and
  afk has no such popup to hang anything under.
- **"Always allow" persistence** — `updatedPermissions` destinations
  write to settings files; harness policy lives in `AUTO_ALLOWED` and
  per-spec prefixes by design.
- **Rewind/checkpoints and fork** — needs checkpoint bookkeeping the
  harness doesn't do; Esc-Esc also collides with Escape-to-interrupt.
- **Plan-mode preview with selection comments** — no plan-mode sessions
  in this harness.
- **Editable-before-approval Bash commands; VSCode-diff-editor
  approval** — editor-host affordances with no web equivalent worth
  building in a proving ground.
- **Dictation, message rating, /btw side questions, account-usage
  dialogs, OS notifications** — extension chrome, not chat-panel
  substance.
