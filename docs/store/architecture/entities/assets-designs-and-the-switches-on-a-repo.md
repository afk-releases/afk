<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Assets, designs and the switches on a repo" (1142437e-5907-406e-8f76-ed52cc1c4081); change it there. -->

# Assets, designs and the switches on a repo

### Assets are not attachments

Two stores hold bytes and they answer different questions, which is why
`assets` is the `session_attachments` pattern rather than a widening of it.

A **session attachment** is what was said in a conversation: it cascades from
a session, is addressed as a `(session_id, id)` pair, and its content reaches
the model because it was in a message. An **asset** is what a piece of prose
points at: it cascades from the todo or document whose markdown names it, is
addressed by its id alone (a reference in a body carries nothing else), and it
reaches a model only when a session asks for it by calling `read_asset`.

**A session reads one on request, never automatically.** No briefing names a
todo's pictures, `read_todo` and `read_doc` return no image blocks, and there
is no per-todo count anywhere — the position of a reference in the prose is
the point, and a session reads it where it sits. `read_asset`'s own
description is the whole of the nudge.

Two consequences worth holding on to. **What is stored is what a session
sees**: an image is downscaled once on the way in, at the single chokepoint
both ways in share, and the original is discarded
([ADR 0009](../../adr/0009-an-image-is-downscaled-on-ingest-and-the-original-is-not-kept.md)) — so the picture in
the body and the picture the model is handed are the same pixels. And **the
store assumes the app and its sessions share a filesystem**, because
`add_asset` takes a path rather than bytes
([ADR 0010](../../adr/0010-add-asset-takes-a-path-on-the-machine-not-bytes.md)).

Nothing collects an asset back up. A reference edited out of a body leaves its
bytes behind, and AFK-52 owns retention for every attachment store.

### Designs are owned as documents are

A **design** (AFK-845, [ADR 0066](../../adr/0066-designs-are-hosted-by-afk-on-an-origin-of-their-own.md)) is
a set of HTML boards with notes, drawn by a session with the `afk:design` skill
and published with `publish_design` (AFK-847).

- **Its owner** is exactly one of a client, a product, an epic, a todo or a
  session, as a document's is. `move_design` moves it.
- **A session's own** is a draft, until the work it is for is filed.
- **Versions:** every publish is a new version, kept, and has a 2× still per
  board and one PDF (`design_pdfs`, AFK-973). The PDF is every board a page at
  its own size, titled with the design's title and bookmarked with the boards'.
  It is printed with the stills, downloaded from the design page and a live
  share's page, and handed to a session by `read_design` with `pdf`. It goes
  with its version. A still or PDF is drawn only from the page it should be:
  where the design origin answers the still page, the print page or the board
  in its frame with anything but a successful HTML page (its plain-text 404 for
  a token it can't read, say), the renderer keeps no still or PDF and says
  what loaded instead (AFK-2820).
- **Links:** prose links one as `design:<id>`, and a Do's briefing names its
  todo's designs and its filer's plan designs that way (AFK-1315).
- **Imports:** `publish_design` also takes a Claude Design canvas folder, as
  the Artifact tool's `read` saved it before AFK-850 took that tool from
  sessions (`project/canvas.json` and its
  `.dc.html` artboards), and converts it (`design-import.ts`, AFK-849). Each
  artboard becomes a standalone board with its holes filled from their
  defaults, and the stickies become notes. An uploaded `/_blob/<id>` asset is
  stored as a file where the session saved it beside `project/`. Anything not
  brought over is named, never refused. The conversion runs no canvas script,
  so an `<sc-for>` or `<sc-if>` shows as written.
- **The design system** a session draws to is the product's `DESIGN.md`
  document, an ordinary document in its tree. afk's own is
  [DESIGN.md](../../DESIGN.md).

### The switches on a repo

They are the only configuration *on an entity* that changes how a session
lands its work, and they belong to the repo rather than to a todo: one session
may land one repo through `land` and another by hand. The remaining kind of configuration that changes
a session hangs off no entity at all — see **Settings, which are not entities**
below.

- **`lander`** — the repo lands through `land` ([ADR 0059](../../adr/0059-landing-is-a-request-to-a-lander-per-repo-which-checks-mains-afk-checks-yaml-in-containers.md)),
  once its product's Ops policy names it; off, sessions land it by hand.
- **`autoPush`** — false and a session (or the lander) commits and
  fast-forwards but stops before pushing, leaving landed work for a human to
  look at.
- **`pushBranch`** — from the `hub` delivery that carried AFK-10294 at 22:33 UTC on 25 Nov 2026, the
  branch on the git of record that every push of the repo's main goes to in
  place of main, on every route ([ADR 0057](../../adr/0057-the-git-of-record-is-reached-through-a-host-adapter-and-afks-github-app-is-the-only-pusher-to-main.md)'s
  *A push branch*); the repo's landing line names it.

Every repo lands straight onto main (AFK-742). The pull-request gate,
`requiresPr`, is gone: `product_repos.requires_pr` stays as history of what a
repo once required, and nothing reads it.
