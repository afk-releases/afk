<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0050 A demo clip is a file under AFK_HOME, and the slide names it" (fe81b58a-f70b-4f82-9959-5b7f6575f3a5); change it there. -->

# 0050 A demo clip is a file under AFK_HOME, and the slide names it

Status: accepted, 2026-10-05 (AFK-518, part B of AFK-516's plan, Recorded demos: the plan).

## Context

A journey slide is shown at the sitting from a clip its rehearsal recorded, instead of being driven live. Something has to hold the video, and afk has one place it keeps bytes, the `assets` table, served by `/api/assets/[id]`.

## Decision

A clip is a file at `AFK_HOME/clips/<deck id>/<slide id>.mp4`. The journey slide names it, in `demo_slides.clip_file`, beside its length (`clip_duration_ms`), its marks (`clip_marks`, each step's offset into the clip in ms), when it was composed (`clip_recorded_at`) and when it was deleted (`clip_deleted_at`). The path is derived from the deck and the file name and never stored, so `AFK_HOME` can move (`clipPath` in `repo-path.ts`).

- **Written by `attach_recording`**, the product manager's tool that a rehearsal calls (`clip-attach.ts`, `clip-compose.ts`). It composes to a temporary file in the deck's directory and renames it over the slide's file only once the clip is whole. A failed compose therefore leaves the slide's clip, and the raw sources, as they were.
- **Served by `GET /api/slides/[id]/clip`** with `Range`: 206 for a range, 416 for one past the end. The stage's `clipUrl` carries `?v=<recorded at>`, so a clip replaced on a re-rehearsal is a new URL.
- **Never carried.** `createDeck` copies a journey's brief but not its clip, because the next deck's journey is recorded again on its own build.
- **Deleted by the clip retention sweep** (`clip-retention-sweep.ts`, hourly). A held deck's clips go 30 days after it was held. A deck that was never held goes 30 days after the next deck replaced it, and the current deck is never swept. The slide is stamped, and its length and marks stay, so the stage can say the recording is no longer kept.

## Why not an `assets` row

- **Range.** Safari plays no video without it: it opens with `bytes=0-1` and then asks for the rest. The asset route returns the whole blob. A file can be streamed by byte range straight from disk. Doing that from a SQLite blob means either reading the whole row each time or adding incremental blob I/O to a synchronous store on the server's one thread.
- **Media stays out of the database.** `afk.db` was 5.7 GB when this was decided. Each slide's clip is replaced on every rehearsal, and every deck gets a new set. As rows, those writes would grow the WAL and the file, and a deletion would not give the space back without a `VACUUM`. As files, a sweep that unlinks one gives its space back at once.
- **Not the bytes, honestly.** AFK-517 measured about 1.1 MB per minute at 720 px per surface, and run 3's clip was 328 KB. A deck of eight journeys is a few megabytes. Size alone would not have decided this.

## Consequences

- The database and the clips can disagree. A file deleted by hand makes the route answer 404 while the slide still names it. The stage reads `clip.deletedAt` for the sweep's own deletions only.
- Nothing deletes decks or products today (products are archived), so no cascade leaves a directory behind. If a deck deletion is ever added, it owes its `clips/<deck id>` directory a delete too.
- A scratch server's clips are its own, under its own `AFK_HOME`.

## Note, 29 Oct 2026 (AFK-1853)

Decks record no journeys any more. `attach_recording` is not served (AFK-3480), and `clip-attach.ts` is gone, so nothing writes a new clip. A past deck's clips stay where this decision put them: the stage plays them through `/api/slides/[id]/clip`, and the retention sweep deletes them on its 30 days.
