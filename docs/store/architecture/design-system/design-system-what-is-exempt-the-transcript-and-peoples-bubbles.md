<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: what is exempt, the transcript and people's bubbles" (37d5f60b-3e78-4740-839b-de3f66469868); change it there. -->

# Design system: what is exempt, the transcript and people's bubbles

## What is exempt

`SessionChrome.tsx` and `SessionPanel.tsx`, with the rows it draws
(`SessionToolRows.tsx` and `SessionTimelineRows.tsx` at a commit carrying
AFK-7847), emulate the Claude Code VS Code
extension deliberately — its 30px timeline gutter, its 60px tool-output clip
(`.cc-*` in `globals.css`). They keep their own components. Leave those alone.

**One thing left the exemption on purpose.** `ModelPicker` lives in
`SessionChrome.tsx` but is no longer exempt: AFK-118 moved it onto
`DropdownMenu` when the Settings page needed seven of it on one page, none of
them keyboard-operable. It is the app's primitive now, and the exemption
covers the transcript around it rather than the picker in its footer.

**The image viewer outside the transcript is `ImageViewer`** (AFK-4966,
`src/components/ImageViewer.tsx`). The transcript's attachment preview,
`ImagePreview` in `Attachments.tsx`, copies the extension and stays exempt.
Every other image afk draws below its real size opens in `ImageViewer`: an
Inbox still (`StillPane`), an `asset:` image in markdown (`AssetReference`)
and a sitting slide's still (`Stage`). Each sits in a button with a zoom-in
cursor, `aria-haspopup="dialog"` and the image's alt text as its name, so Tab
reaches it and Enter or Space opens it (AFK-4966, AFK-5021). In prose that
button draws nothing of its own (`.prose-doc .asset-image`): it takes over the
image's margin, so the image looks as it would alone, and only its focus ring
shows. It is `ui/dialog` stretched to the whole screen on
solid black, named by the image's alt text, with a bar holding that name,
*Real size* / *Fit the screen* and Close, 44pt below `lg`. It opens fitted:
as wide as the screen allows, never past real size, scrolling down where the
picture is taller. A click on the picture or the bar's control switches to
real size, which scrolls both ways, and the cursor shows zoom-in or zoom-out
only where the two sizes differ. The picture sits in a `ScrollRegion`, which
takes focus once the picture is in, so the arrow keys move it. Esc, Close or a
click on the black round the picture closes it, and focus returns to what
opened it. Esc is caught in the capture phase and stopped there, as
`ImagePreview` does, so a session panel's interrupt never hears it.

**A card asking consent shows an edit whole** (AFK-2028, 25 Oct 2026).
`PermissionBody.tsx` draws the question and permission cards, and it passes
`whole` to `EditDiff`. So a signed document's edit (the Ops policy, the
Security standard, the Balance standard, the Quality register) and a session's
Edit card show every line of both sides, wrapped, inside the card's own
scroller. A session's Write card scrolls (`max-h-72`) instead of clipping. A
clipped line on a card is one accepted unread. The transcript's Edit rows in
`SessionToolRows.tsx` (at a commit carrying AFK-7847; `SessionPanel.tsx`
before) keep the 60px clip.

**Copy beside a fenced block** (AFK-10864, on the user's call in AFK-10789,
27 Nov 2026). From the `hub` delivery that carried AFK-10864's change at 16:58 UTC on 27 Nov 2026,
`Markdown.tsx` draws `CodeCopy` beside every fenced block but a mermaid fence,
in the transcript as on every other page. The block and its press share one
`.code-block` frame, and the block scrolls under its own edge, never under the
press. The press is 26px tall at desk and fills the block's height at 44pt
below `lg`. It reads Copied for two seconds, or Selected where the clipboard
refuses, and then it has selected the block's text. A message still streaming
draws none, and nor does afk's prompt while its clamp hides some of it
(`copy={false}`). Nothing here claims the extension draws one.

**People's messages left it too** (AFK-1038, on the user's call, 15 Oct 2026).
A session has more than one person in it, so people's messages are
iMessage-style bubbles (`PeopleRun` in `SessionTimelineRows.tsx` at a
commit carrying AFK-7847, `SessionPanel.tsx` before; `.bub*` in
`globals.css`, runs and stamps in `bubbles.ts`), not the extension's bordered
box. Yours sit on the right on `--bubble-mine` (`#403652`) with `--foreground`
ink (7.8:1); everyone else's on the left on `--bubble-theirs` (surface0,
`#313244`), their name above the first of a run in their person colour and their
avatar (`PersonAvatar`, `sm`) beside the last. The last of a run has a tail, in
the bubble's own fill. A centred `text-2xs` time sits above a run after a gap of
ten minutes or more, with the day ("Today 10:12", "Yesterday", "Tue 13 Oct")
only where the day changed since the last. The agent's own work keeps the
extension's timeline, and the rest of the exemption stands.

Until AFK-1323 (18 Oct 2026) yours was solid `--primary` with crust ink, the
brightest thing in the transcript (9.2:1 against the page), and everyone
else's was `--secondary`, 1.1:1 against the ground and barely a shape. Yours is
now mauve mixed solid into crust at 25%. Solid rather than `--primary-soft`,
because the tail overlaps the bubble's edge and a see-through fill shows a seam
there; 25% rather than 20%, which (`#362f47`) sits almost on `--primary-wash`,
the fill that means a session is working on a row. Each has a `-quote` token
(`--bubble-mine-quote` `#2b2539`, `--bubble-theirs-quote` `#232332`), the inset
`.bub-quote` an answer bubble quotes its question in.

**A person's answer to a question card is their bubble** (AFK-1323), in their
run: the question quoted in full in the inset (header 11px medium, question
12px muted), then the answer. A chosen option is italic, with " (recommended)"
after it where it was the recommended one, several joined by commas; words
typed into Other are upright on their own line. Answers given elsewhere say
"In the Inbox" or "At the sitting" beneath the run, and the Questions row they
answer drops its OUT. The fold draws them from `question_answered` (the live
card, written in `SessionManager.answerQuestion`) and `sitting_answered`
(stored cards and sittings), which share one shape. An origin's or a role's
answer is never a bubble: an agent never looks like a person speaking.

**afk's own prompt is no bubble either** (AFK-7380). A prompt afk writes into a session, a Do's opening line or a wake's prompt to a Verify, a pass or a role, folds to a `prompt` row, which `PromptRow` in `SessionTimelineRows.tsx` (at a commit carrying AFK-7847; `SessionPanel.tsx` before) draws at the head of the turn it starts, outside the timeline. It takes the extension's own prompt box, the one every prompt had before people's bubbles (`rounded-[6px] border border-border bg-secondary`), left-aligned, with *afk's prompt* and its time above it in italic muted `text-xs`. Inside, the prompt renders through `Markdown`, muted, clamped at six lines, with *Show all* and *Show less* (44pt below `lg`) wherever the clamp hides some of it, and the clamp opens while a link in it has keyboard focus. While clamped, it lays out only the prompt's first 3,000 characters (`PROMPT_CLAMPED_CHARS`), since a wake's prompt runs to tens of thousands, so the rest, and any link in it, is on the page only after *Show all*.

**The exemption is about components and layout, not colour.** They took the
TODO-79 token rename, and TODO-91 took the last five hardcoded values with it:
the Claude-orange send/stop button (`#c6613f` on `#faf9f5`) in both files and
the context-pie stroke are now `--primary` / `--primary-foreground`, and the
three `.cc-dot-*` transcript dots are `--success` / `--destructive` /
`--warning`. The transcript is the single largest surface in the app; five
warm-tuned colours left behind on a cool ground would have read as bugs rather
than as homage.

**A ref in the transcript is not exempt either.** The transcript renders
through `Markdown.tsx` like every other body, so the refs in it carry the same
preview card the board's own prose does.

**Nor is the floor** (Q8, AFK-2089). Below `lg` a control in the transcript is
at least 44pt in both dimensions, as everywhere else, and from `lg` it keeps
the extension's size. The composer's buttons show how (`h-11 lg:h-[26px]`).
So a question card's answer field, and End and the session switcher in a
session's header, grow on a phone and stay as they are at desk.
