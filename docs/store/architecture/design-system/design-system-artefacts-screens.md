<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Design system: artefacts' screens" (6ba300fb-89e4-4744-bf58-f3de783b2ad4); change it there. -->

# Design system: artefacts' screens

### Artefacts

From the `hub` delivery
that carried AFK-14482's change at 10:47 UTC on 22 Dec 2026, a product's Docs page lists its artefacts
between the tree and the designs, beneath a muted "Artefacts" head, each a row
as a tree document's is (a card's row below `lg`), and the header counts them
apart ("2 docs · 1 artefact · 1 design"); below `lg` the header shows the
docs and artefacts part of that count, without the designs. Where a product
holds artefacts and no tree document, the tree's empty words say the tree is
empty and point to the artefacts below. An artefact's byline reads
`Artefact · updated …` with no writer, and on paper `Artefact · version n ·
d MMM yyyy`. Since 10:47 UTC on 22 Dec 2026 (AFK-14486), a
person who steers at the product has *Send for review…* after *Print or save
as PDF* (below `lg` a 44px icon named *Send for review*), which opens
`ArtefactReviewDialog`, a copy of `DesignShareDialog` with *Print for review*
in its footer; under the byline's row the artefact's facts (`ArtefactFacts`, a
bordered `dl`, each label beside its line at desk and over it below `lg`)
hold the Review row first, on every artefact: the version sent, when, and
until when its link is open, with *Copy link*; a print's version and day; or
"Not sent for review yet."; and each send draws the version's diagrams again
in the print colours (`PRINT_MERMAID_CONFIG` in `diagram-png.ts`, ink on
white, SVG text labels) and sends them as PNGs. Since 10:47 UTC on 22 Dec 2026
(AFK-14487), an Admin of the product has *Publish to
Confluence…* after *Send for review…* (below `lg` a 44px icon named *Publish
to Confluence*), only while a version sent for review (from the `hub`
delivery that carried AFK-14935's change at 00:48 UTC on 24 Dec 2026, the newest, sent or not, and where
afk holds no pictures of its diagrams *Publish* reads *Drawing the diagrams…*
while the browser draws them in the print colours, or says "Diagram n wouldn't
draw in this browser, so nothing was published." as `role="alert"`) is newer
than the one published; its dialog (`ArtefactPublish.tsx`) lists the space, the parent
page, the page title and the version in a `dl`, and *Publish* reads
*Publishing…* or *Checking for secrets…* until afk answers, a refusal in
afk's words or Confluence's as `role="alert"`. From the `hub` delivery that carried AFK-14964's change at 03:34 UTC on 24 Dec 2026, *Create link*, *Print for review*, *Publish* and *Take it in* each read their own word until afk first answers that it is checking the version for secrets, then *Checking for secrets…* until afk answers otherwise, never their own word again, *Publish* reading *Publishing…* once more while afk writes the page; *Drawing the diagrams…* shows only where the version has diagrams to draw; and the review dialog, the publish dialog and *Show the edit* ask nothing more once closed while afk checks (`askedWhileChecking` in `asked-while-checking.ts`). Since 10:47 UTC on 22 Dec 2026 (AFK-14528), the dialog's Parent page line names the parent by the title afk's server reads in Confluence as the dialog opens, by "Page ⟨id⟩" while that read is on its way, and, until the `hub` delivery that carried AFK-14973's change at 03:34 UTC on 24 Dec 2026, by "Page ⟨id⟩. afk couldn't read the title: ⟨why⟩" where it failed. The facts' *Confluence* row (AFK-14487),
after Review on every artefact, reads "Not published yet. It goes under page
⟨id⟩, in space ⟨key⟩." (or that no place is set), and after a publish
"Version n, published on ⟨day⟩ by ⟨person⟩, under page ⟨id⟩, in space ⟨key⟩."
with *Open in Confluence*; since 10:47 UTC on 22 Dec 2026 (AFK-14528), that line names the parent by the title the publish read ("under ⟨title⟩, in space ⟨key⟩"), and by "page ⟨id⟩" only where no publish has read it. Since 10:47 UTC on 22 Dec 2026 (AFK-14487), a newest press that was refused shows above the
facts as a `role="alert"` box on `bg-destructive-soft` with a `CircleAlert`:
"**Version n wasn't published.** ⟨why⟩", until a later press. Since 10:47 UTC on 22 Dec 2026 (AFK-14492), where that refusal read back an edit someone made in Confluence, a *Confluence edit* row follows the Confluence row until a publish writes the page (`ArtefactConfluenceEdit.tsx`): "⟨person⟩'s edit of ⟨day⟩, read back from Confluence." with *Show the edit*, and *Take it in* and *Turn it down* for a person who steers on the product, as links in the line as *Copy link* is, joined by " · "; once decided, "⟨person⟩'s edit of ⟨day⟩, taken in as version n by ⟨person⟩ on ⟨day⟩." (or "turned down by …") "The next Publish writes over the page." *Show the edit* opens a dialog drawing it with History's `Diff`, the presses in its footer. The publish dialog then says in `text-warning` whose edit it writes over and who decided it. Since 10:47 UTC on 22 Dec 2026 (AFK-14485), an
artefact that names sources shows its facts under the byline row and above the
tabs (`ArtefactFacts.tsx`): a bordered `dl` in `text-xs`, each row its muted
label in a `lg:w-28` column beside its line, the label over the line below
`lg`, and off paper. Its *Drawn from* row, only where the artefact names sources (from the
`hub` delivery that carried AFK-14486's change at 10:47 UTC on 22 Dec 2026, below the Review row every
artefact shows), lists each source on a
line, linked to it; a source changed since the version drew on it is followed
by `text-warning` words with a `TriangleAlert`, "Changed since: this version
drew on version n, and it is at version m now.", and a deleted one by
"Deleted since this version drew on version n."

**In line with afk's other dialogs.** From the `hub` delivery that carried AFK-14973's change at 03:34 UTC on 24 Dec 2026, the artefact dialogs open their footers with a ghost dismiss press, live while a write is out, and end with their act, and keep their titles from first draw, *Show the edit* excepted from the `hub` delivery that carried AFK-14994's change at 03:34 UTC on 24 Dec 2026, as below. Send for review is titled *Send for review*, its description naming "version n, the newest," once read, with a ghost *Done* then an outline *Print for review* in its footer, *Create link* the one filled press; a version-less artefact reads "This artefact has no version to send yet. The session writing it writes one." beside its locked presses; each refusal sits beside its press, a live link's under its row and *Print for review*'s just above the footer. Publish's footer is a ghost *Cancel* then *Publish*; its Parent page reads "Page ⟨id⟩. The title couldn't be read. ⟨why⟩", muted, where Confluence refused the title or afk's own read failed; the takeover's lone *Publish* and *Replace* read every stage while afk draws or checks, and its page read that fails is muted in afk's failure words. *Show the edit* is titled "⟨person⟩’s edit of ⟨day⟩ in Confluence", from the `hub` delivery that carried AFK-14994's change at 03:34 UTC on 24 Dec 2026 naming the row's edit until the dialog's read lands and then the edit the read shows, a newer one made in Confluence since the row was read included, which is the page version its decision posts; a person who steers has a ghost *Cancel*, an outline *Turn it down* and a filled *Take it in*, or *Turn it down* alone and filled where afk holds no base version ("afk holds no version n of this artefact to set the edit beside."); a reader who can't decide, or an edit gone ("No edit made in Confluence waits on this artefact now."), has a ghost *Done* alone, the reader with "Only a Member or an Admin of the product decides an edit made in Confluence." From the `hub` delivery that carried AFK-14986's change at 03:34 UTC on 24 Dec 2026, *Turn it down* and *Take it in* there are drawn locked and focusable, dimmed, until the dialog's read lands: while it is out, once it has failed, and while the read draws an answer kept from an earlier edit than the row's. From the `hub` delivery that carried AFK-14994's change at 03:34 UTC on 24 Dec 2026, they go live once the read answers the row's page version or a newer one. *Show the page* is titled "The page in Confluence", with a ghost *Done*. Every refusal and failure in them and the rows is a full sentence through `sentence()` in `artefact-words.ts`, which keeps a leading afk in lower case, and the row, *Show the edit* and Publish's warning name an edit through its `whoseEdit` (’, and *Someone*). From the same delivery, that is the `hub` delivery that carried AFK-14973's change at 03:34 UTC on 24 Dec 2026, the Review and Confluence rows wait with `Loading` and fail as "Review couldn't be read." and "Publishing to Confluence couldn't be read." with afk's failure words; *Open in Confluence* is underlined, carries the new-tab glyph and is 44pt tall below `lg`; a deleted source in Drawn from carries the triangle a changed one does; and the Artefacts head on Docs takes the Designs head's size and spacing at every width.

**A page someone made by hand.** From the `hub` delivery that carried AFK-14937's change at 00:48 UTC on 24 Dec 2026, where the version takes over a page someone made in Confluence by hand, the Confluence row reads "Not published yet. It takes over ⟨page title⟩ in space ⟨KEY⟩." ("page ⟨id⟩" where no Merge first has read the title). The publish dialog widens to `sm:max-w-3xl`, and its description reads "This artefact takes over a page someone made in Confluence. Replace writes version n over it, …". While it reads the page it says *Reading the page in Confluence…*. Its `dl` gains *Page* (by title), *Made by* and *Last edited* ("⟨person⟩, on ⟨day⟩") rows. Under them, `EditDiff` (`EditDiff.tsx`, which *Show the edit* also uses) draws the page set beside the version, in a scroll region named "The page in Confluence, set beside version n". The footer holds Cancel, *Replace* as outline and *Merge first* as primary, as *Turn it down* and *Take it in* sit, so pressing where *Publish* sat never writes over a client's page; the presses read *Replacing…* and *Reading for a merge…* until afk answers. Where the page already reads as the version ("The page in Confluence already reads as version n."), the footer holds *Publish* alone. Where afk couldn't read the page's text, it holds *Replace* alone, beside `text-warning` words: "afk couldn't read the page in Confluence: ⟨why⟩ Replace writes over it unseen, and Confluence keeps the page's earlier versions." Where afk can't take the page over, the reason shows as `role="alert"` and no press is offered. After a *Merge first*, a *Merge* row follows the Confluence row until afk writes the page: "The page in Confluence was read for merging by ⟨person⟩ on ⟨day⟩." with *Show the page*, which opens the page as afk read it set beside the newest version, as *Show the edit* opens an edit.
